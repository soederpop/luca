import type { Assistant } from '../features/assistant.js'
import {
	BRIDGED_POINTS,
	LineDecoder,
	encodeWire,
	toWireError,
	fromWireError,
	type BridgedPoint,
	type WireError,
	type WireState,
} from './assistant-wire.js'

/** Byte streams the host talks over. The command passes fd 3 and fd 4. */
export interface AssistantHostStreams {
	/** Requests from the parent. Its end means the parent is gone. */
	input: { on(event: string, listener: (...args: any[]) => void): any }
	/** Replies, events and state pushes to the parent. */
	output: { write(chunk: string): any }
}

/** A tool the parent asked the child to register. */
export interface HostToolSpec {
	name: string
	description?: string
	parameters?: Record<string, any>
	/** Absolute path of a module to load in the child. Without it the handler runs in the parent. */
	module?: string
	/** Export to use from `module`. Defaults to the tool name. */
	export?: string
}

/** A `use()` entry the child resolves itself. */
export interface HostUseSpec {
	/** Absolute path of a module to load in the child. */
	module?: string
	/** Export to pass to `assistant.use()`. Defaults to `default`, else the whole module as a tools bundle. */
	export?: string
	/** A registered feature id to pass to `assistant.use()` instead of a module. */
	feature?: string
	/** Options for the feature. */
	options?: Record<string, any>
}

/** Everything the parent replays into a fresh child. Sent with `init`. */
export interface HostJournal {
	tools: HostToolSpec[]
	uses: HostUseSpec[]
	extensions: Record<string, string>
	interceptPoints: BridgedPoint[]
	/** Model switch made with setModel(), if any. */
	model?: string
	/** Provider switch made with setProvider(), if any. */
	provider?: { provider: any; options?: Record<string, any> }
	/** Reasoning effort; `undefined` means never set. */
	reasoningEffort?: string | null
	/** Conversation state keys set through the facade. */
	conversationState: Record<string, any>
	/** Thread to resume on start. */
	resumeThreadId?: string
	/** Messages to seed when there is no persisted thread to resume (lifecycle mode). */
	restoreMessages?: any[]
	/** Timeout for an interceptor reverse request. 0 means wait as long as the parent lives. */
	bridgeTimeoutMs: number
	/** Events the parent does not want forwarded. */
	muteEvents: string[]
}

/**
 * What tool and hook code inside an isolated assistant's process finds at
 * `container.context.assistantHost`. It is absent in a normal process, so
 * `container.context.assistantHost?.isIsolated` tells the two apart.
 *
 * @example
 * ```typescript
 * // assistants/builder/tools.ts, running in the child process
 * export async function startBuild({ target }) {
 *   const host = container.context.assistantHost
 *   // Keep this process up while the job runs, also when the chat is idle.
 *   const release = host?.hold(`build ${target}`)
 *   runBuild(target).then(async (result) => {
 *     // A service the parent process exposed with assistant.expose('notify', fn)
 *     await host?.call('notify', { threadId: host.threadId, text: `Build ${result.status}` })
 *   }).finally(() => release?.())
 *   return 'Build started'
 * }
 * ```
 */
export interface AssistantHostContext {
	/** Always true here. */
	readonly isIsolated: true
	/** Name of the assistant this process serves. Empty until the parent sent it. */
	readonly assistantName: string
	/** The assistant's thread id, or undefined when it keeps no thread. */
	readonly threadId: string | undefined
	/**
	 * Call a service the parent process exposed with `assistant.expose(name, fn)`
	 * or `assistantsManager.exposeToIsolated(name, fn)`. Arguments and result
	 * are JSON. Rejects when the parent has no service of that name.
	 */
	call(name: string, ...args: any[]): Promise<any>
	/**
	 * Say that this process has work in progress (a background job, a spawned
	 * agent). While a hold is active the parent does not stop the process for
	 * being idle. Call the returned function when the work is done.
	 */
	hold(reason: string): () => void
}

/** Events after which the child pushes a fresh state snapshot before forwarding the event. */
const SNAPSHOT_EVENTS = new Set([
	'started', 'stopped', 'turnStart', 'turnEnd', 'toolResult', 'toolError', 'steered',
	'answered', 'response', 'reloaded', 'toolsChanged', 'systemPromptExtensionsChanged',
])

/** Conversation state keys that are pushed separately or cannot cross the wire. */
const CONVERSATION_STATE_SKIP = new Set(['messages', 'tools'])

/**
 * Child half of a process-isolated assistant. Owns one real Assistant, serves
 * the parent's requests, forwards every assistant event, pushes state
 * snapshots, and calls back into the parent for tools and interceptors that
 * live there.
 */
export class AssistantHost {
	/** The real assistant, once `init` has run. */
	assistant?: Assistant

	private streams: AssistantHostStreams
	private container: any
	private journal?: HostJournal
	private chain: Promise<void> = Promise.resolve()
	private nextReverseId = 1
	private pendingReverse = new Map<number, { resolve: (value: any) => void; reject: (err: Error) => void; timer?: any }>()
	private bridges = new Map<BridgedPoint, (ctx: any, next: () => Promise<void>) => Promise<void>>()
	private lastSections: Record<string, string> = {}
	private lastMessages: any[] = []
	private lastMessagesVersion = -1
	private closed = false
	private assistantName = ''
	private holds = new Map<number, string>()
	private nextHoldId = 1

	/** The object published as `container.context.assistantHost`. */
	readonly context: AssistantHostContext

	constructor(container: any, streams: AssistantHostStreams) {
		this.container = container
		this.streams = streams
		const host = this
		this.context = {
			isIsolated: true,
			get assistantName() { return host.assistant?.assistantName ?? host.assistantName },
			get threadId() { return host.assistant?.currentThreadId },
			call: (name: string, ...args: any[]) => this.reverse('service', { name, args: this.jsonOrNull(args) ?? [] }, 0),
			hold: (reason: string) => {
				const id = this.nextHoldId++
				this.holds.set(id, String(reason || 'working'))
				this.sendHolds()
				return () => { if (this.holds.delete(id)) this.sendHolds() }
			},
		}
		container.addContext?.('assistantHost', this.context)
	}

	private sendHolds() {
		this.send({ holds: [...this.holds.values()] })
	}

	/** Start reading requests. Resolves when the parent closes the channel. */
	run(): Promise<void> {
		return new Promise((resolve) => {
			const decoder = new LineDecoder()
			const done = () => {
				if (this.closed) return
				this.closed = true
				for (const pending of this.pendingReverse.values()) {
					clearTimeout(pending.timer)
					pending.reject(new Error('The parent process closed the assistant channel'))
				}
				this.pendingReverse.clear()
				resolve()
			}
			this.streams.input.on('data', (chunk: Uint8Array) => {
				for (const line of decoder.push(chunk)) {
					let message: any
					try { message = JSON.parse(line) } catch { continue }
					this.receive(message)
				}
			})
			this.streams.input.on('end', done)
			this.streams.input.on('close', done)
			this.streams.input.on('error', done)
		})
	}

	private send(message: any) {
		if (this.closed) return
		try { this.streams.output.write(encodeWire(message)) } catch {}
	}

	private receive(message: any) {
		if (typeof message?.ping === 'number') return this.send({ pong: message.ping })

		// Reply to one of our reverse requests
		if (typeof message?.id === 'number' && !message.method && ('result' in message || 'error' in message)) {
			const pending = this.pendingReverse.get(message.id)
			if (!pending) return
			this.pendingReverse.delete(message.id)
			clearTimeout(pending.timer)
			if (message.error) pending.reject(fromWireError(message.error as WireError))
			else pending.resolve(message.result)
			return
		}

		if (typeof message?.id !== 'number' || typeof message.method !== 'string') return
		const { id, method, params } = message

		// Must work while a turn is running, so they skip the ordered queue.
		if (method === 'abort') {
			try { this.assistant?.abort(); this.send({ id, result: true }) } catch (err) { this.send({ id, error: toWireError(err) }) }
			return
		}
		if (method === 'steer') {
			try { this.send({ id, result: this.assistant?.steer(params?.content) ?? false }) } catch (err) { this.send({ id, error: toWireError(err) }) }
			return
		}

		// Turns start in order with everything else but do not hold the queue:
		// the parent must be able to add a tool, save, or stop mid-turn.
		if (method === 'ask' || method === 'retryFailedTurn') {
			this.chain = this.chain.then(() => { void this.runTurn(id, method, params) })
			return
		}

		this.chain = this.chain.then(async () => {
			try {
				const result = await this.handle(method, params ?? {})
				this.pushState()
				this.send({ id, result })
			} catch (err) {
				this.pushState()
				this.send({ id, error: toWireError(err) })
			}
		})
	}

	private async runTurn(id: number, method: string, params: any) {
		try {
			const assistant = this.requireAssistant()
			const result = method === 'ask'
				? await assistant.ask(params?.question, params?.options)
				: await assistant.retryFailedTurn(params?.options)
			this.pushState()
			this.send({ id, result })
		} catch (err) {
			this.pushState()
			this.send({ id, error: toWireError(err) })
		}
	}

	private requireAssistant(): Assistant {
		if (!this.assistant) throw new Error('assistant-host: no assistant yet — the parent must send init first')
		return this.assistant
	}

	private async handle(method: string, params: any): Promise<any> {
		if (method === 'init') return this.init(params)
		if (method === 'shutdown') {
			try { if (this.assistant?.isStarted) await this.assistant.stop() } catch {}
			return true
		}

		const assistant = this.requireAssistant()
		const conversation = () => assistant.conversation as any

		switch (method) {
			case 'start':
				await assistant.start()
				// A conversation created before start() holds an older tool list.
				conversation().updateTools?.(assistant.tools)
				return true
			case 'stop':
				await assistant.stop()
				return true
			case 'save': {
				const record = await assistant.save(params.opts)
				return record ? { id: (record as any).id, thread: (record as any).thread, title: (record as any).title } : null
			}
			case 'resumeThread':
				assistant.resumeThread(params.threadId)
				return true
			case 'switchThread':
				await assistant.switchThread(params.threadId)
				return true
			case 'addTool':
				await this.addTool(params as HostToolSpec)
				return true
			case 'removeTool':
				assistant.removeTool(params.name)
				return true
			case 'use':
				await this.use(params as HostUseSpec)
				return true
			case 'addSystemPromptExtension':
				assistant.addSystemPromptExtension(params.key, params.value)
				return true
			case 'removeSystemPromptExtension':
				assistant.removeSystemPromptExtension(params.key)
				return true
			case 'setModel':
				assistant.setModel(params.model)
				return true
			case 'setProvider':
				assistant.setProvider(params.provider, params.options ?? {})
				return true
			case 'setReasoningEffort':
				return this.whenStarted(() => { conversation().setReasoningEffort(params.effort); return true })
			case 'setConversationState':
				return this.whenStarted(() => { conversation().state.set(params.key, params.value); return true })
			case 'setInterceptPoints':
				this.setInterceptPoints(params.points ?? [])
				return true
			case 'clearMessages':
				return this.whenStarted(() => assistant.clearMessages(params.options))
			case 'replaceMessage':
				return this.whenStarted(() => assistant.replaceMessage(params.index, params.message))
			case 'pushMessage':
				return this.whenStarted(() => { conversation().pushMessage(params.message); return true })
			case 'callTool': {
				const tool = (assistant.tools as Record<string, any>)[params.name]
				if (!tool) throw new Error(`Assistant "${assistant.name}" has no tool "${params.name}"`)
				return this.jsonOrNull(await tool.handler(params.args ?? {}))
			}
			case 'snapshot':
				return true
			case 'invoke': {
				// Escape hatch for JSON-in/JSON-out members the proxy has no typed method for.
				const target = (assistant as any)[params.method]
				if (typeof target !== 'function') {
					if (params.method in (assistant as any)) return this.jsonOrNull((assistant as any)[params.method])
					throw new Error(`Assistant has no member "${params.method}"`)
				}
				const value = await target.apply(assistant, params.args ?? [])
				return value === assistant ? null : this.jsonOrNull(value)
			}
			default:
				throw new Error(`assistant-host: unknown method "${method}"`)
		}
	}

	/**
	 * Run something that needs the conversation. Reading `assistant.conversation`
	 * creates it, and before start() that would freeze the unformatted system
	 * prompt, so until then the work waits for the `started` event.
	 */
	private whenStarted<T>(work: () => T): T | null {
		const assistant = this.requireAssistant()
		if (assistant.isStarted || assistant.state.get('conversation')) return work()
		assistant.once('started' as any, () => {
			try { work() } catch (err: any) { console.error(`[assistant-host] deferred change failed: ${err?.message || err}`) }
			this.pushState()
		})
		return null
	}

	private jsonOrNull(value: any) {
		if (value === undefined) return null
		try { return JSON.parse(encodeWire({ event: '', args: [value] })).args[0] } catch { return null }
	}

	private async init(params: { name: string; options: Record<string, any>; journal: HostJournal }) {
		if (this.assistant) throw new Error('assistant-host: init was already called')
		const { name, options, journal } = params
		this.journal = journal
		this.assistantName = name

		const manager = this.container.feature('assistantsManager')
		await manager.discover()
		// The parent already merged workspace overrides and ran its creation
		// hooks, and it applies manager interceptors through the bridge. Running
		// them here too would apply every one of them twice.
		const assistant: Assistant = manager.createUnmanaged(name, options)
		this.assistant = assistant

		assistant.on('*' as any, (event: string, ...args: any[]) => {
			if (SNAPSHOT_EVENTS.has(event)) this.pushState()
			if (journal.muteEvents?.includes(event)) return
			this.send({ event, args })
		})

		for (const [key, value] of Object.entries(journal.extensions ?? {})) assistant.addSystemPromptExtension(key, value)
		for (const tool of journal.tools ?? []) await this.addTool(tool)
		for (const spec of journal.uses ?? []) await this.use(spec)
		this.setInterceptPoints(journal.interceptPoints ?? [])
		if (journal.provider) assistant.setProvider(journal.provider.provider, journal.provider.options ?? {})
		if (journal.model) assistant.setModel(journal.model)
		if (journal.resumeThreadId) assistant.resumeThread(journal.resumeThreadId)

		const needsConversation = journal.reasoningEffort !== undefined
			|| Object.keys(journal.conversationState ?? {}).length > 0
			|| !!journal.restoreMessages?.length
		if (needsConversation) {
			// These settings live on the conversation, which only has its final
			// system prompt and history once the assistant has started.
			assistant.once('started' as any, () => {
				const conversation = assistant.conversation as any
				if (journal.restoreMessages?.length && !assistant.currentThreadId) {
					const restored = [...journal.restoreMessages]
					const current = conversation.messages
					if (current[0] && restored[0] && (restored[0].role === 'system' || restored[0].role === 'developer')) restored[0] = current[0]
					conversation._setMessages(restored)
				}
				if (journal.reasoningEffort !== undefined) conversation.setReasoningEffort(journal.reasoningEffort)
				for (const [key, value] of Object.entries(journal.conversationState ?? {})) conversation.state.set(key, value)
			})
		}

		return { pid: process.pid }
	}

	/** Register a tool: a stub that calls the parent, or a handler loaded from a module here. */
	private async addTool(spec: HostToolSpec) {
		const assistant = this.requireAssistant()
		let handler: (...args: any[]) => any
		let description = spec.description
		let parameters = spec.parameters

		if (spec.module) {
			const mod = await this.loadModule(spec.module)
			const exportName = spec.export || spec.name
			const fn = mod[exportName] ?? (exportName === spec.name ? mod.default : undefined)
			if (typeof fn !== 'function') {
				throw new Error(`Tool "${spec.name}": module ${spec.module} has no function export "${exportName}"`)
			}
			handler = fn
			const schema = mod.schemas?.[exportName] ?? mod.schemas?.[spec.name]
			if (schema && typeof schema.toJSONSchema === 'function' && !parameters) {
				assistant.addTool(spec.name, handler, schema)
				return
			}
		} else {
			const name = spec.name
			handler = (args: any) => this.reverse('tool', { name, args }, 0)
		}

		assistant.addTool(spec.name, handler)
		if (description || parameters) {
			// addTool() takes a zod schema; the parent already converted its own to
			// JSON schema, so write that onto the registered tool directly.
			const tools = { ...(assistant.allTools as Record<string, any>) }
			tools[spec.name] = {
				...tools[spec.name],
				description: description || spec.name,
				parameters: parameters || { type: 'object', properties: {} },
			}
			assistant.state.set('tools', tools)
			assistant.emit('toolsChanged' as any)
		}
	}

	private async use(spec: HostUseSpec) {
		const assistant = this.requireAssistant()
		if (spec.feature) {
			assistant.use(this.container.feature(spec.feature, spec.options ?? {}))
		} else if (spec.module) {
			const mod = await this.loadModule(spec.module)
			let target = spec.export ? mod[spec.export] : mod.default
			if (target === undefined && !spec.export) {
				// A tools.ts-shaped module: `schemas` plus one function per tool.
				const handlers: Record<string, any> = {}
				for (const [key, value] of Object.entries(mod)) if (typeof value === 'function') handlers[key] = value
				target = { schemas: mod.schemas ?? {}, handlers }
			}
			if (target === undefined) throw new Error(`use(): module ${spec.module} has no export "${spec.export}"`)
			assistant.use(target)
		} else {
			throw new Error('use(): expected { module } or { feature }')
		}
		const pending = assistant.state.get('pendingPlugins') as Promise<void>[] | undefined
		if (pending?.length && assistant.isStarted) {
			await Promise.all(pending)
			assistant.state.set('pendingPlugins', [])
		}
	}

	private async loadModule(path: string): Promise<Record<string, any>> {
		const helpers = this.container.feature('helpers') as any
		return (await helpers.loadModuleExports(path)) ?? {}
	}

	/** Install or remove the bridging interceptor for each point the parent watches. */
	private setInterceptPoints(points: BridgedPoint[]) {
		const assistant = this.requireAssistant()
		const wanted = new Set(points.filter((point) => (BRIDGED_POINTS as readonly string[]).includes(point)))
		for (const [point, fn] of this.bridges) {
			if (wanted.has(point)) continue
			;(assistant.interceptors as any)[point].remove(fn)
			this.bridges.delete(point)
		}
		for (const point of wanted) {
			if (this.bridges.has(point)) continue
			const fn = this.makeBridge(point)
			this.bridges.set(point, fn)
			assistant.intercept(point as any, fn as any)
		}
	}

	/**
	 * The interceptor that stands in for the parent's chain. It sends the ctx to
	 * the parent and copies the answer back. When the parent cannot be reached,
	 * it fails closed: a tool call is refused, a tool result is withheld, and
	 * every other point throws.
	 */
	private makeBridge(point: BridgedPoint) {
		return async (ctx: any, next: () => Promise<void>) => {
			let answer: { ctx: Record<string, any>; next: boolean }
			try {
				answer = await this.reverse('intercept', { point, ctx: this.jsonOrNull(ctx) }, this.journal?.bridgeTimeoutMs ?? 0)
				if (!answer || typeof answer !== 'object' || !answer.ctx) throw new Error('malformed interceptor reply')
			} catch (err: any) {
				const reason = err?.message || String(err)
				if (point === 'beforeToolCall') {
					ctx.skip = true
					ctx.result = JSON.stringify({ error: `Tool call refused: the beforeToolCall check could not complete (${reason})` })
					return
				}
				if (point === 'afterToolCall') {
					ctx.result = JSON.stringify({ error: `Tool result withheld: the afterToolCall check could not complete (${reason})` })
					return
				}
				throw new Error(`${point} interceptor failed in the parent process: ${reason}`)
			}

			for (const [key, value] of Object.entries(answer.ctx)) {
				// The serialized form of an Error must not replace the real one.
				if (key === 'error' && ctx.error && value) continue
				ctx[key] = value
			}
			for (const key of Object.keys(ctx)) {
				if (!(key in answer.ctx) && key !== 'error') delete ctx[key]
			}
			if (answer.next) await next()
		}
	}

	/** Ask the parent to run something. Rejects when the channel closes or the timeout passes. */
	private reverse(call: string, params: any, timeoutMs: number): Promise<any> {
		return new Promise((resolve, reject) => {
			if (this.closed) return reject(new Error('The parent process closed the assistant channel'))
			const id = this.nextReverseId++
			const entry: { resolve: (value: any) => void; reject: (err: Error) => void; timer?: any } = { resolve, reject }
			if (timeoutMs > 0) {
				entry.timer = setTimeout(() => {
					this.pendingReverse.delete(id)
					reject(new Error(`no answer from the parent process within ${timeoutMs}ms`))
				}, timeoutMs)
			}
			this.pendingReverse.set(id, entry)
			this.send({ id, call, params })
		})
	}

	/** Send the sections of the snapshot that changed since the last push. */
	pushState() {
		const assistant = this.assistant
		if (!assistant || this.closed) return
		const delta: WireState = {}
		const section = (key: keyof WireState, value: any) => {
			let json: string
			try { json = encodeWire({ event: '', args: [value ?? null] }) } catch { return }
			if (this.lastSections[key] === json) return
			this.lastSections[key] = json
			;(delta as any)[key] = JSON.parse(json).args[0]
		}

		try {
			// Reading `assistant.conversation` creates it. Before start() that
			// would freeze the unformatted system prompt, so only look at one
			// that already exists.
			const conversation = assistant.state.get('conversation') as any
			const describe = (tools: Record<string, any>) => Object.fromEntries(
				Object.entries(tools).map(([name, tool]) => [name, { description: tool.description, parameters: tool.parameters }]),
			)

			section('assistant', {
				name: assistant.name,
				assistantName: assistant.assistantName,
				folder: assistant.resolvedFolder,
				about: assistant.about,
				meta: assistant.meta,
				config: assistant.config,
				started: assistant.isStarted,
				threadId: assistant.currentThreadId,
				threadPrefix: assistant.threadPrefix,
				conversationId: assistant.state.get('conversationId'),
				conversationCount: assistant.state.get('conversationCount') ?? 0,
				lastResponse: assistant.state.get('lastResponse') ?? '',
				systemPrompt: assistant.systemPrompt,
				systemPromptExtensions: assistant.systemPromptExtensions,
				effectiveSystemPrompt: assistant.effectiveSystemPrompt,
				toolSources: assistant.toolSources,
				isTurnActive: assistant.isTurnActive,
				queueDepth: assistant.queueDepth,
				historyMode: assistant.effectiveOptions.historyMode || 'lifecycle',
			})
			section('tools', describe(assistant.tools))
			section('allTools', describe(assistant.allTools))

			if (conversation) {
				section('routing', conversation.routing)
				const state: Record<string, any> = {}
				for (const [key, value] of Object.entries(conversation.state.current as Record<string, any>)) {
					if (!CONVERSATION_STATE_SKIP.has(key)) state[key] = value
				}
				section('conversation', state)

				const version = conversation.state.get('messagesVersion') ?? 0
				if (version !== this.lastMessagesVersion) {
					const messages = conversation.messages as any[]
					let from = 0
					const limit = Math.min(messages.length, this.lastMessages.length)
					while (from < limit && messages[from] === this.lastMessages[from]) from++
					if (from < messages.length || messages.length !== this.lastMessages.length) {
						delta.messages = { from, items: messages.slice(from), length: messages.length }
					}
					this.lastMessages = [...messages]
					this.lastMessagesVersion = version
				}
			}
		} catch (err: any) {
			console.error(`[assistant-host] could not build a state snapshot: ${err?.message || err}`)
		}

		if (Object.keys(delta).length) this.send({ state: delta })
	}
}

/**
 * Serve one assistant over the given streams until the parent closes them.
 * Used by the `assistant-host` command.
 */
export async function runAssistantHost(container: any, streams: AssistantHostStreams): Promise<void> {
	const host = new AssistantHost(container, streams)
	await host.run()
	try { if (host.assistant?.isStarted) await host.assistant.stop() } catch {}
}
