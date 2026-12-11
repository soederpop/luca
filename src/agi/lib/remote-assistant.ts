// proc.spawn() gives a child stdin, stdout and stderr only. The protocol needs
// two more pipes (fd 3 and fd 4), which only node's spawn can open.
import { spawn, type ChildProcess } from 'child_process'
import { subprocessEnv } from '../../node/subprocess-env.js'
import type { z } from 'zod'
import { Bus } from '../../bus.js'
import { State } from '../../state.js'
import { InterceptorChain, type InterceptorFn, type InterceptorPoint, type InterceptorPoints } from './interceptor-chain.js'
import { ConversationAbortError } from '../features/conversation.js'
import { parseSamplePrompts, type SamplePrompt } from './sample-prompts.js'
import type { AskOptions, ClearMessagesOptions, ContentPart, ConversationRouting, FailedTurnRecord, Message, MessageEdit, MessageSelector, SetProviderOptions } from '../features/conversation.js'
import type { HostJournal, HostToolSpec, HostUseSpec } from './assistant-host.js'
import type { Assistant } from '../features/assistant.js'
import type { ChatAssistant } from '../../servers/chat-service/assistant.js'
import {
	BRIDGED_POINTS,
	HOST_ENV_FLAG,
	HOST_READ_FD,
	HOST_WRITE_FD,
	LineDecoder,
	encodeWire,
	fromWireError,
	reviveEventArgs,
	toWireError,
	wireSafe,
	AssistantIsolationOptionError,
	findUnserializable,
	type BridgedPoint,
	type WireError,
	type WireState,
} from './assistant-wire.js'

export { AssistantIsolationOptionError }

/** Where an assistant created by `assistantsManager.create()` runs. */
export type AssistantIsolation = 'inline' | 'process'

/** Lifecycle of the child process behind a RemoteAssistant. */
export type RemoteProcessState = 'starting' | 'ready' | 'exited'

/** Process-level settings for an isolated assistant. All optional. */
export interface RemoteAssistantProcessOptions {
	/** Kill the child when a request is pending and it has been silent this long. Default 30000. */
	hangTimeoutMs?: number
	/** Give up on a child that has not finished booting after this long. Default 60000. */
	spawnTimeoutMs?: number
	/** How often the parent pings the child. Default: a quarter of hangTimeoutMs, between 50 and 2000. */
	heartbeatIntervalMs?: number
	/** How long the child waits for the parent to run an interceptor. Default 0: as long as the parent lives. */
	bridgeTimeoutMs?: number
	/**
	 * Stop the child after this many ms with no pending request, no running
	 * turn and no tool or interceptor call from the child. Default 0: never.
	 * The proxy keeps answering its getters from the last snapshot, and the
	 * next call that needs the child starts one again with the same thread,
	 * tools, prompt extensions, interceptors and model settings.
	 */
	idleStopMs?: number
	/** How long stop() waits for a clean exit before SIGKILL. Default 2000. */
	stopTimeoutMs?: number
	/** Copy the child's stdout/stderr to this process's stderr with a prefix. Default true. They are always emitted as `stdout` / `stderr` events. */
	forwardOutput?: boolean
	/** Assistant events the child should not send (for example `rawEvent`, `preview`). Default none. */
	muteEvents?: string[]
	/** Command that starts the luca CLI, without the `assistant-host` argument. Default: how this process was started. */
	launcher?: string[]
	/** Extra environment variables for the child. */
	env?: Record<string, string>
}

/** Create-option keys that configure the process, not the assistant. The manager strips them before use. */
export const ISOLATION_OPTION_KEYS = [
	'isolation', 'hangTimeoutMs', 'spawnTimeoutMs', 'heartbeatIntervalMs', 'bridgeTimeoutMs',
	'stopTimeoutMs', 'idleStopMs', 'forwardOutput', 'muteEvents', 'launcher', 'env',
] as const

export interface RemoteAssistantOptions extends RemoteAssistantProcessOptions {
	/** The assistant name the child resolves through its own assistantsManager. */
	name: string
	/** Assistant options. JSON values only. */
	options?: Record<string, any>
}

/** A tool whose handler is loaded and run in the child process. */
export interface RemoteToolModule {
	/** Absolute path of the module to load in the child. */
	module: string
	/** Export to use. Defaults to the tool name. */
	export?: string
	/** Tool description. Defaults to the module's `schemas[export]` description. */
	description?: string
	/** JSON schema of the arguments. Defaults to the module's `schemas[export]`. */
	parameters?: Record<string, any>
}

/** A snapshot entry of `tools` / `allTools`. */
export interface RemoteTool {
	description: string
	parameters: Record<string, any>
	/** Runs the tool: directly for a parent tool, in the child otherwise. */
	handler: (args?: Record<string, any>) => Promise<any>
}

/** The child stopped answering while a request was pending, and was killed. */
export class AssistantProcessHangError extends Error {
	readonly pid: number | undefined
	readonly silentMs: number
	constructor(name: string, pid: number | undefined, silentMs: number) {
		super(`Assistant "${name}" (pid ${pid}) did not respond for ${silentMs}ms and was killed. A tool or hook most likely blocked its event loop.`)
		this.name = 'AssistantProcessHangError'
		this.pid = pid
		this.silentMs = silentMs
	}
}

/** The child exited while a request was pending, or could not be started. */
export class AssistantProcessExitError extends Error {
	readonly pid: number | undefined
	readonly code: number | null
	readonly signal: string | null
	constructor(message: string, pid: number | undefined, code: number | null, signal: string | null) {
		super(message)
		this.name = 'AssistantProcessExitError'
		this.pid = pid
		this.code = code
		this.signal = signal
	}
}

/**
 * How to start the luca CLI the way this process was started: the compiled
 * binary alone, or `bun <cli.ts>` in dev. A process that is not the CLI (a
 * test file, a script that imports luca) gets this package's own cli.ts.
 * `LUCA_ASSISTANT_HOST_LAUNCHER` (a JSON array) overrides all of it.
 *
 * @param container - The container whose `fs` and `paths` are used to find the CLI entry
 */
export function assistantHostLauncher(container: any): string[] {
	const override = process.env.LUCA_ASSISTANT_HOST_LAUNCHER
	if (override) {
		try {
			const parsed = JSON.parse(override)
			if (Array.isArray(parsed) && parsed.length && parsed.every((part) => typeof part === 'string')) return parsed
		} catch {}
		throw new Error('LUCA_ASSISTANT_HOST_LAUNCHER must be a JSON array of strings, e.g. ["/usr/local/bin/luca"]')
	}
	// A compiled binary carries its entry inside itself ($bunfs on posix, ~BUN on windows).
	if (import.meta.url.includes('$bunfs') || import.meta.url.includes('~BUN')) return [process.execPath]
	const script = process.argv[1]
	if (script && /[\\/]cli\.ts$/.test(script) && container.feature('fs').exists(script)) return [process.execPath, container.paths.resolve(script)]
	// import.meta.dir is this file's folder on disk when it runs from source.
	return [process.execPath, container.paths.resolve(import.meta.dir, '..', '..', 'cli', 'cli.ts')]
}

/** An InterceptorChain that reports when it gains or loses interceptors. */
class WatchedChain<T> extends InterceptorChain<T> {
	constructor(private onChange: () => void) { super() }
	override add(fn: InterceptorFn<T>): void { super.add(fn); this.onChange() }
	override remove(fn: InterceptorFn<T>): void { super.remove(fn); this.onChange() }
	override clear(): void { super.clear(); this.onChange() }
}

const liveChildren = new Set<ChildProcess>()
let exitHookInstalled = false
function trackChild(child: ChildProcess) {
	liveChildren.add(child)
	if (exitHookInstalled) return
	exitHookInstalled = true
	// The child also exits by itself when its channel closes; this covers a
	// child whose event loop is blocked at the moment the parent goes away.
	process.on('exit', () => {
		for (const live of liveChildren) { try { live.kill('SIGKILL') } catch {} }
	})
}

const REASONING_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh']

/**
 * An assistant that runs in its own child process, with the working surface
 * of a normal Assistant. Create one with
 * `assistantsManager.create(name, { isolation: 'process' })`.
 *
 * A blocked or crashed assistant cannot freeze the process that holds this
 * object: the child is watched by a heartbeat, killed when it hangs, and
 * started again (with its thread, tools, prompt extensions, interceptors and
 * model settings) the next time it is needed.
 *
 * Getters such as `messages`, `tools`, `routing` and `failedTurn` are
 * snapshots the child pushes at turn boundaries and after every change.
 * `await assistant.sync()` waits until the snapshot reflects every call made
 * so far.
 *
 * @example
 * ```typescript
 * const assistant = manager.create('researcher', { isolation: 'process', hangTimeoutMs: 15000 })
 * assistant.addTool('lookup', async ({ id }) => db.find(id), z.object({ id: z.string() }).describe('Find a record'))
 * assistant.on('chunk', (text) => process.stdout.write(text))
 * const answer = await assistant.ask('What is record 42?')
 * await assistant.stop()
 * ```
 */
export class RemoteAssistant {
	/** True on every process-isolated assistant; absent on an in-process one. */
	readonly isRemote = true
	/** Unique id of this proxy. */
	readonly uuid: string
	/** The container that created this proxy. */
	readonly container: any
	/** Snapshot of the assistant's lifecycle state (started, threadId, conversationId, lastResponse, ...), plus `processState` and `pid`. */
	readonly state = new State<Record<string, any>>()
	/** Free slot for callers to attach their own methods, like `Assistant#ext`. Lives in the parent only. */
	readonly ext: Record<string, (...args: any[]) => any> = {}
	/** Interceptor chains that run in this process. The child calls them over the wire. */
	readonly interceptors: { [K in InterceptorPoint]: InterceptorChain<InterceptorPoints[K]> }
	/** The assistant options sent to the child. */
	readonly options: Record<string, any>

	private readonly _name: string
	private readonly _process: Required<Omit<RemoteAssistantProcessOptions, 'launcher' | 'env' | 'heartbeatIntervalMs'>> & Pick<RemoteAssistantProcessOptions, 'launcher' | 'env' | 'heartbeatIntervalMs'>
	private readonly _bus = new Bus<any>()

	private _child: ChildProcess | null = null
	private _processState: RemoteProcessState = 'exited'
	private _ready: Promise<void> | null = null
	private _nextId = 1
	private _pending = new Map<number, { resolve: (value: any) => void; reject: (err: Error) => void; method: string }>()
	private _heartbeat: ReturnType<typeof setInterval> | null = null
	private _lastHeardAt = 0
	private _lastTickAt = 0
	private _pingSeq = 0
	private _exitReason: { reason: 'hang' | 'stop' | 'spawn' | 'idle'; error?: Error } | null = null
	private _idleTimer: ReturnType<typeof setTimeout> | null = null
	private _ending: Promise<void> | null = null
	/** True while _spawn() runs its synchronous part, before the process state says "starting". */
	private _spawning = false
	private _reverseActive = 0
	private _holds: string[] = []
	private _exposed = new Map<string, (...args: any[]) => any>()
	/** Looks up a service this proxy has not exposed itself. The manager sets it for `exposeToIsolated()`. */
	serviceResolver?: (name: string) => ((...args: any[]) => any) | undefined

	private _started = false
	private _holding = true
	private _stopping = false
	private _spawnOnCreate = true
	private _activeTurns = 0
	private _turnBaseLength: number | null = null
	private _pendingPlugins: Promise<any>[] = []

	// Journal: what a fresh child needs to become this assistant again.
	private _toolSpecs = new Map<string, HostToolSpec>()
	private _parentHandlers = new Map<string, (...args: any[]) => any>()
	private _uses: HostUseSpec[] = []
	private _extensions: Record<string, string> = {}
	private _model: string | undefined
	private _provider: { provider: any; options?: Record<string, any> } | undefined
	private _reasoningEffort: string | null | undefined
	private _conversationState: Record<string, any> = {}
	private _resumeThreadId: string | undefined
	private _sentPoints = ''

	// Snapshot pushed by the child.
	private _assistant: Record<string, any> = {}
	private _tools: Record<string, { description: string; parameters: Record<string, any> }> = {}
	private _allTools: Record<string, { description: string; parameters: Record<string, any> }> = {}
	private _routing: Record<string, any> | null = null
	private _conversation: Record<string, any> = {}
	private _messages: any[] = []

	constructor(container: any, options: RemoteAssistantOptions) {
		this.container = container
		this._name = options.name
		this.options = { ...(options.options ?? {}) }
		this.uuid = container?.utils?.uuid?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`

		const bad = findUnserializable(this.options)
		if (bad) throw new AssistantIsolationOptionError(options.name, bad.path, bad.kind)

		this._process = {
			hangTimeoutMs: options.hangTimeoutMs ?? 30_000,
			spawnTimeoutMs: options.spawnTimeoutMs ?? 60_000,
			heartbeatIntervalMs: options.heartbeatIntervalMs,
			bridgeTimeoutMs: options.bridgeTimeoutMs ?? 0,
			stopTimeoutMs: options.stopTimeoutMs ?? 2_000,
			idleStopMs: options.idleStopMs ?? 0,
			forwardOutput: options.forwardOutput ?? true,
			muteEvents: options.muteEvents ?? [],
			launcher: options.launcher,
			env: options.env,
		}

		const changed = () => this._syncInterceptPoints()
		this.interceptors = {
			beforeAsk: new WatchedChain<InterceptorPoints['beforeAsk']>(changed),
			beforeTurn: new WatchedChain<InterceptorPoints['beforeTurn']>(changed),
			beforeToolCall: new WatchedChain<InterceptorPoints['beforeToolCall']>(changed),
			afterToolCall: new WatchedChain<InterceptorPoints['afterToolCall']>(changed),
			beforeResponse: new WatchedChain<InterceptorPoints['beforeResponse']>(changed),
		}

		this.state.setState({ started: false, processState: 'exited', pid: undefined, systemPromptExtensions: {} })

		// Start the child right away so it is warm for the first ask, but only
		// after the caller's synchronous setup (tools, interceptors, manager
		// hooks) has run, so that setup travels with the first message.
		queueMicrotask(() => { if (this._spawnOnCreate) this._ensureChild().catch(() => {}) })
	}

	// ── Events ──────────────────────────────────────────────────────

	/**
	 * Listen for an assistant event. Every event the real assistant emits is
	 * forwarded (`chunk`, `reasoning`, `toolCall`, `toolResult`, `toolError`,
	 * `turnStart`, `turnEnd`, `steered`, `started`, `answered`, ...), and `'*'`
	 * receives all of them. Process events are added: `processSpawn`,
	 * `processReady`, `processExit`, `unresponsive`, `holdsChanged`, `stdout`,
	 * `stderr`, `remoteError`.
	 */
	on(event: string, listener: (...args: any[]) => void): this {
		this._bus.on(event as any, listener)
		return this
	}

	/** Listen for one occurrence of an event. */
	once(event: string, listener: (...args: any[]) => void): this {
		this._bus.once(event as any, listener)
		return this
	}

	/** Remove a listener, or every listener of an event when none is given. */
	off(event: string, listener?: (...args: any[]) => void): this {
		this._bus.off(event as any, listener as any)
		return this
	}

	/** Emit an event on this proxy only. It does not reach the child. */
	emit(event: string, ...args: any[]): this {
		try {
			this._bus.emit(event as any, ...args)
		} catch (err: any) {
			console.error(`[assistant:${this._name}] a "${event}" listener threw: ${err?.stack || err}`)
		}
		return this
	}

	/** Resolve with the arguments of the next occurrence of an event. */
	waitFor(event: string): Promise<any> {
		return this._bus.waitFor(event as any)
	}

	// ── Identity and snapshots ──────────────────────────────────────

	/** The assistant's name. */
	get name(): string { return this._assistant.name ?? this.options.name ?? this._name }
	/** The assistant folder's name, as used in thread ids. */
	get assistantName(): string { return this._assistant.assistantName ?? this._name }
	/** Absolute path of the assistant folder (snapshot; empty until the child is ready). */
	get resolvedFolder(): string { return this._assistant.folder ?? this.options.folder ?? '' }
	/** The assistant's description (snapshot). */
	get about(): string | undefined { return this._assistant.about ?? this.options.about }
	/** Sample prompts parsed from the `## Sample Prompts` section of the description. */
	get samplePrompts(): SamplePrompt[] { return parseSamplePrompts(this.about) }
	/** CORE.md frontmatter (snapshot). */
	get meta(): Record<string, any> { return this._assistant.meta ?? {} }
	/** Free-form assistant settings (snapshot). */
	get config(): Record<string, any> { return this._assistant.config ?? this.options.config ?? {} }
	/** The options this assistant was created with. */
	get effectiveOptions(): Record<string, any> { return { ...this.meta, ...this.options } }

	/** The child's process id, or undefined when no child is running. */
	get pid(): number | undefined { return this._child?.pid }
	/** `starting` while the child boots, `ready` when it serves requests, `exited` when there is none. */
	get processState(): RemoteProcessState { return this._processState }

	/** Whether start() has run. Stays true across a crash: the next call restarts the child. */
	get isStarted(): boolean { return this._started }
	/** Whether an ask() or retry from this proxy is running. */
	get isTurnActive(): boolean { return this._activeTurns > 0 }
	/** ask() calls waiting behind the active turn (snapshot). */
	get queueDepth(): number { return this._assistant.queueDepth ?? 0 }
	/** Always false: a process-isolated assistant is never a conversation fork. */
	get isFork(): boolean { return false }

	/** The active thread id (snapshot; undefined in lifecycle mode or before start). */
	get currentThreadId(): string | undefined { return this._assistant.threadId ?? this._resumeThreadId }
	/** The thread prefix for this assistant and project (snapshot). */
	get threadPrefix(): string { return this._assistant.threadPrefix ?? '' }

	/** The message history (snapshot, refreshed at turn boundaries, after tool calls, and after every change). */
	get messages(): Message[] { return this._messages }

	/** The most recent failed turn, or null (snapshot). */
	get failedTurn(): FailedTurnRecord | null { return (this._conversation.failedTurn as FailedTurnRecord | null) ?? null }

	/** Where the next turn goes (snapshot). Before start() only what was set through this proxy is known. */
	get routing(): ConversationRouting {
		const known = (this._routing ?? {}) as Record<string, any>
		return {
			provider: this._provider ? (this._provider.provider ?? null) : (known.provider ?? this.options.provider ?? null),
			model: this._model ?? known.model ?? this.options.model,
			apiMode: known.apiMode,
			transport: known.transport,
			reasoningEffort: this._reasoningEffort !== undefined ? this._reasoningEffort : (known.reasoningEffort ?? null),
		} as ConversationRouting
	}

	/** The base system prompt (snapshot). */
	get systemPrompt(): string { return this._assistant.systemPrompt ?? this.options.systemPrompt ?? '' }
	/** Named system prompt extensions (snapshot, with this proxy's own additions applied). */
	get systemPromptExtensions(): Record<string, string> {
		return { ...(this._assistant.systemPromptExtensions ?? {}), ...this._extensions }
	}
	/** The system prompt with all extensions appended (snapshot). */
	get effectiveSystemPrompt(): string {
		if (this._assistant.effectiveSystemPrompt !== undefined && this.processState === 'ready') return this._assistant.effectiveSystemPrompt
		return [this.systemPrompt, ...Object.values(this.systemPromptExtensions)].filter(Boolean).join('\n\n')
	}

	/** The tools the model can call (snapshot): name -> { description, parameters, handler }. */
	get tools(): Record<string, RemoteTool> { return this._describeTools(this._tools, true) }
	/** Every registered tool before allow/forbid filters (snapshot). */
	get allTools(): Record<string, RemoteTool> { return this._describeTools(this._allTools, false) }
	/** Names of the tools the model can call (snapshot). */
	get availableTools(): string[] { return Object.keys(this.tools) }
	/** Where each tool came from (snapshot). */
	get toolSources(): Record<string, string> { return this._assistant.toolSources ?? {} }

	private _describeTools(snapshot: Record<string, { description: string; parameters: Record<string, any> }>, filtered: boolean): Record<string, RemoteTool> {
		const out: Record<string, RemoteTool> = {}
		const add = (name: string, description: string, parameters: Record<string, any>) => {
			const local = this._parentHandlers.get(name)
			out[name] = {
				description,
				parameters,
				handler: local ? async (args?: Record<string, any>) => local(args ?? {}) : (args?: Record<string, any>) => this._call('callTool', { name, args: args ?? {} }),
			}
		}
		for (const [name, tool] of Object.entries(snapshot)) add(name, tool.description, tool.parameters)
		// Tools registered here that the child has not reported yet. Once the
		// child is ready its filtered list is the truth for `tools`.
		if (!filtered || this.processState !== 'ready') {
			for (const spec of this._toolSpecs.values()) {
				if (!out[spec.name]) add(spec.name, spec.description ?? spec.name, spec.parameters ?? { type: 'object', properties: {} })
			}
		}
		return out
	}

	/**
	 * A narrow stand-in for `assistant.conversation`. Only what works across
	 * the process boundary: reasoning effort, JSON state keys, routing, model,
	 * messages, abort, steer and pushMessage.
	 */
	get conversation() {
		const self = this
		return {
			/** Set how hard a thinking model reasons from the next turn on. Null restores the model default. */
			setReasoningEffort(effort: string | null) {
				if (effort !== null && !REASONING_EFFORTS.includes(effort)) {
					throw new Error(`setReasoningEffort(effort) expects one of ${REASONING_EFFORTS.join(', ')} or null, got ${String(effort)}`)
				}
				self._reasoningEffort = effort
				self._conversation = { ...self._conversation, reasoningEffort: effort }
				self._post('setReasoningEffort', { effort })
				return this
			},
			state: {
				/** Read a conversation state key from the snapshot (tokenUsage, cost, contextWindow, reasoningEffort, failedTurn, estimatedInputTokens, id, ...). */
				get(key: string): any {
					if (key === 'messages') return self._messages
					return self._conversation[key]
				},
				/** Set a JSON conversation state key in the child. */
				set(key: string, value: any) {
					const bad = findUnserializable(value)
					if (bad) throw new Error(`conversation.state.set("${key}") needs a JSON value; ${bad.path || 'the value'} is ${bad.kind}`)
					if (key === 'reasoningEffort') self._reasoningEffort = value
					else self._conversationState[key] = value
					self._conversation = { ...self._conversation, [key]: value }
					self._post('setConversationState', { key, value })
					return this
				},
				/** The whole snapshot of conversation state, without messages and tools. */
				get current(): Record<string, any> { return { ...self._conversation } },
			},
			get routing() { return self.routing },
			get model(): string { return self.routing.model },
			get messages(): Message[] { return self._messages },
			get isTurnActive(): boolean { return self.isTurnActive },
			abort() { self.abort() },
			steer(content: string | ContentPart[]) { return self.steer(content) },
			pushMessage(message: Message) { self.pushMessage(message) },
		}
	}

	// ── Lifecycle ───────────────────────────────────────────────────

	/** Start the assistant in the child. Starts the child first when there is none. */
	async start(): Promise<this> {
		await this._settlePlugins()
		const wasStarted = this._started
		this._started = true
		try {
			await this._ensureChild()
			// A child spawned while _started was already true starts on its own.
			if (!this._assistant.started) await this._request('start')
		} catch (err) {
			this._started = wasStarted
			throw err
		}
		return this
	}

	/**
	 * Stop the assistant and end its child process. The child gets a short
	 * time to run its `stopped` hook and exit, then it is killed.
	 */
	async stop(): Promise<this> {
		this._started = false
		this._spawnOnCreate = false
		this._clearIdleTimer()
		if (this._ending) await this._ending
		await this._endChild('stop')
		return this
	}

	/** Ask the child to shut down, close its channel, and kill it if it does not exit in time. */
	private async _endChild(reason: 'stop' | 'idle'): Promise<void> {
		const child = this._child
		if (!child) return
		this._exitReason = { reason }
		this._stopping = true
		this._holdProcessOpen()
		const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
		const wait = (ms: number) => new Promise<'timeout'>((resolve) => { const t = setTimeout(() => resolve('timeout'), ms); (t as any).unref?.() })

		if (this._processState === 'ready') {
			await Promise.race([this._request('shutdown').catch(() => {}), exited, wait(this._process.stopTimeoutMs)])
		}
		// The child exits when its request pipe closes.
		try { (child.stdio[HOST_READ_FD] as any)?.end() } catch {}
		if (await Promise.race([exited, wait(this._process.stopTimeoutMs)]) === 'timeout') {
			try { child.kill('SIGKILL') } catch {}
			await exited
		}
		this._stopping = false
	}

	// ── Idle stop ───────────────────────────────────────────────────

	private _clearIdleTimer() {
		if (this._idleTimer) clearTimeout(this._idleTimer)
		this._idleTimer = null
	}

	/** Something used the child: start the idle clock again. Heartbeats do not come through here. */
	private _touch() {
		const ms = this._process.idleStopMs
		if (!(ms > 0)) return
		this._clearIdleTimer()
		if (!this._child || this._processState === 'exited') return
		this._idleTimer = setTimeout(() => {
			this._idleTimer = null
			const busy = this._pending.size > 0 || this._activeTurns > 0 || this._reverseActive > 0 || this._holds.length > 0
			if (busy || this._processState !== 'ready' || this._stopping || this._ending) return this._touch()
			this._ending = this._endChild('idle').finally(() => { this._ending = null })
		}, ms)
		;(this._idleTimer as any).unref?.()
	}

	/**
	 * Send a change that is not in the journal (a message edit). A child that
	 * was stopped for being idle is started again for it, because the next
	 * child would otherwise load the thread without the change.
	 */
	private _postOrWake(method: string, params?: any) {
		const down = !this._child || this._processState === 'exited' || !!this._ending
		if (!down || !this._started) return this._post(method, params)
		this._call(method, params).catch((err: any) => {
			console.error(`[assistant:${this._name}] ${method} failed in the child process: ${err?.message || err}`)
			this.emit('remoteError', err, method)
		})
	}

	/** Resume a saved thread. Call before start(); it is also applied when the child restarts. */
	resumeThread(threadId: string): this {
		this._resumeThreadId = threadId
		this._post('resumeThread', { threadId })
		return this
	}

	/** Load another saved thread into the live conversation. */
	async switchThread(threadId: string): Promise<this> {
		this._resumeThreadId = threadId
		await this._call('switchThread', { threadId })
		return this
	}

	/** Save the conversation. The child is the only writer of the thread; this asks it to write. */
	async save(opts?: { title?: string; tags?: string[]; thread?: string; metadata?: Record<string, any> }): Promise<{ id: string; thread?: string; title?: string } | null> {
		return this._call('save', { opts })
	}

	/** Reload tools, hooks and system prompt from disk in the child. */
	reload(): this {
		this._post('invoke', { method: 'reload', args: [] })
		return this
	}

	/** Resolve once the child has processed every call made so far and the snapshot reflects it. */
	async sync(): Promise<this> {
		await this._call('snapshot')
		return this
	}

	/**
	 * Call any method of the real assistant by name with JSON arguments and get
	 * its JSON result (for example `invoke('listHistory', { limit: 5 })`). A
	 * property name returns its value.
	 */
	invoke(method: string, ...args: any[]): Promise<any> {
		return this._call('invoke', { method, args })
	}

	/** List saved conversations for this assistant and project. */
	listHistory(opts?: { limit?: number }): Promise<any[]> { return this.invoke('listHistory', opts) }
	/** Delete all saved history for this assistant and project. */
	clearHistory(): Promise<number> { return this.invoke('clearHistory') }

	// ── Turns ───────────────────────────────────────────────────────

	/**
	 * Ask a question. Events stream to this proxy while the turn runs. Rejects
	 * with AssistantProcessHangError when the child stops responding, and with
	 * AssistantProcessExitError when it dies.
	 */
	async ask(question: string | ContentPart[], options?: AskOptions): Promise<string> {
		this._checkAskOptions(options)
		return this._turn('ask', { question, options })
	}

	/** Retry the recorded failed turn. */
	async retryFailedTurn(options?: AskOptions & { expectId?: string }): Promise<string> {
		this._checkAskOptions(options)
		return this._turn('retryFailedTurn', { options })
	}

	private _checkAskOptions(options?: Record<string, any>) {
		if (options && 'schema' in options && options.schema) {
			throw new Error('ask({ schema }) is not supported on a process-isolated assistant: a zod schema cannot be sent to the child process.')
		}
		const bad = findUnserializable(options)
		if (bad) throw new Error(`ask() options must be JSON on a process-isolated assistant; "${bad.path}" is ${bad.kind}`)
	}

	private async _turn(method: string, params: any): Promise<string> {
		if (this._activeTurns === 0) this._turnBaseLength = this._messages.length
		this._activeTurns++
		try {
			await this._settlePlugins()
			await this._ensureChild()
			const reply = this._request(method, params)
			// ask() starts the assistant in the child when it is not started.
			this._started = true
			return await reply
		} finally {
			this._activeTurns--
			if (this._activeTurns === 0) this._turnBaseLength = null
		}
	}

	/** Abort the running turn. The pending ask() rejects with ConversationAbortError. */
	abort(): this {
		if (this._child && this._processState !== 'exited') this._post('abort')
		return this
	}

	/** Inject a user message into the running turn. Returns false when no turn is running. */
	steer(content: string | ContentPart[]): boolean {
		if (!this.isTurnActive || !this._child || this._processState !== 'ready') return false
		this._post('steer', { content })
		return true
	}

	// ── Messages ────────────────────────────────────────────────────

	/** Wipe the transcript, keeping the system prompt. `continuationInvalidated` is not known here and is reported false. */
	clearMessages(options: ClearMessagesOptions = {}): MessageEdit {
		const keepSystemPrompt = (options as any).keepSystemPrompt ?? true
		const messages = this._messages
		const firstTurn = messages.findIndex((message: any) => message.role !== 'system' && message.role !== 'developer')
		const retained = !keepSystemPrompt ? [] : firstTurn >= 0 ? messages.slice(0, firstTurn) : [...messages]
		const edit = this._localEdit(retained, messages.length - retained.length)
		this._postOrWake('clearMessages', { options })
		return edit
	}

	/** Rewrite one message. The selector and the replacement function run here, against the snapshot. */
	replaceMessage(selector: MessageSelector, replacement: Message | ((message: Message, index: number) => Message)): MessageEdit {
		const messages = this._messages
		let index: number
		if (typeof selector === 'number') {
			index = selector < 0 ? messages.length + selector : selector
			if (!Number.isInteger(index) || index < 0 || index >= messages.length) {
				throw new Error(`replaceMessage(${selector}) is out of range — this conversation has ${messages.length} message(s).`)
			}
		} else {
			index = -1
			for (let position = messages.length - 1; position >= 0; position--) {
				if (selector(messages[position]!, position)) { index = position; break }
			}
			if (index < 0) return { changed: 0, messageCount: messages.length, continuationInvalidated: false, version: this._conversation.messagesVersion ?? 0 }
		}
		const next = typeof replacement === 'function' ? replacement(messages[index]!, index) : replacement
		if (!next || typeof next !== 'object' || Array.isArray(next)) {
			throw new Error('replaceMessage() needs a message object, or a function that returns one')
		}
		const message = wireSafe(next)
		const revised = [...messages]
		revised[index] = message
		const edit = this._localEdit(revised, 1)
		this._postOrWake('replaceMessage', { index, message })
		return edit
	}

	/** Append a message to the history. */
	pushMessage(message: Message): this {
		const safe = wireSafe(message)
		this._localEdit([...this._messages, safe], 1)
		this._postOrWake('pushMessage', { message: safe })
		return this
	}

	private _localEdit(messages: any[], changed: number): MessageEdit {
		this._messages = messages
		const version = (this._conversation.messagesVersion ?? 0) + 1
		this._conversation = { ...this._conversation, messagesVersion: version }
		return { changed, messageCount: messages.length, continuationInvalidated: false, version }
	}

	// ── Tools ───────────────────────────────────────────────────────

	/**
	 * Add a tool. A function handler runs in THIS process: the child registers
	 * a stub and calls back when the model uses it. `{ module, export }` loads
	 * the handler in the child instead.
	 *
	 * @example
	 * ```typescript
	 * assistant.addTool('lookup', async ({ id }) => db.find(id), z.object({ id: z.string() }).describe('Find a record'))
	 * assistant.addTool('grep', { module: '/abs/tools/grep.ts', export: 'grep' })
	 * ```
	 */
	addTool(name: string, handler: (...args: any[]) => any, schema?: z.ZodType): this
	addTool(name: string, source: RemoteToolModule): this
	addTool(handler: (...args: any[]) => any, schema?: z.ZodType): this
	addTool(nameOrHandler: string | ((...args: any[]) => any), second?: any, third?: z.ZodType): this {
		let name: string
		let spec: HostToolSpec

		if (typeof nameOrHandler === 'string' && second && typeof second === 'object' && typeof second.module === 'string') {
			name = nameOrHandler
			const source = second as RemoteToolModule
			spec = { name, module: source.module, export: source.export, description: source.description, parameters: source.parameters }
			this._parentHandlers.delete(name)
		} else {
			const handler = (typeof nameOrHandler === 'function' ? nameOrHandler : second) as (...args: any[]) => any
			const schema = (typeof nameOrHandler === 'function' ? second : third) as z.ZodType | undefined
			name = typeof nameOrHandler === 'function' ? handler.name : nameOrHandler
			if (!name) throw new Error('addTool handler must be a named function')
			if (typeof handler !== 'function') throw new Error(`addTool("${name}") needs a handler function or { module, export }`)
			spec = { name, description: name, parameters: { type: 'object', properties: {} } }
			if (schema) {
				const json = (schema as any).toJSONSchema() as Record<string, any>
				const properties = json.properties || {}
				// Same rule as Assistant#addTool: OpenAI wants every key listed as required.
				spec = { name, description: json.description || name, parameters: { type: json.type || 'object', properties, required: Object.keys(properties) } }
			}
			this._parentHandlers.set(name, handler)
		}

		this._toolSpecs.set(name, spec)
		this._post('addTool', spec)
		return this
	}

	/** Remove a tool by name, or by the handler function given to addTool(). */
	removeTool(nameOrHandler: string | ((...args: any[]) => any)): this {
		let name: string | undefined
		if (typeof nameOrHandler === 'string') name = nameOrHandler
		else for (const [key, handler] of this._parentHandlers) if (handler === nameOrHandler) { name = key; break }
		if (!name) return this
		this._toolSpecs.delete(name)
		this._parentHandlers.delete(name)
		const { [name]: _a, ...tools } = this._tools
		const { [name]: _b, ...allTools } = this._allTools
		this._tools = tools
		this._allTools = allTools
		this._post('removeTool', { name })
		return this
	}

	/**
	 * Apply a setup function or a tools provider.
	 *
	 * - a function: called here with this proxy
	 * - a helper with `toTools()` or a `{ schemas, handlers }` bundle: its tools are added here and run in this process
	 * - `{ module, export? }`: the child loads the module and passes the export to its own `assistant.use()`
	 * - `{ feature, options? }`: the child passes its own instance of that feature to `assistant.use()`
	 */
	use(entry: ((assistant: any) => void | Promise<void>) | HostUseSpec | { toTools: () => any } | { schemas: Record<string, any>; handlers: Record<string, any> }): this {
		if (typeof entry === 'function') {
			const result = entry(this)
			if (result && typeof (result as any).then === 'function') this._pendingPlugins.push(result as Promise<void>)
			return this
		}
		const anyEntry = entry as any
		if (anyEntry && (typeof anyEntry.module === 'string' || typeof anyEntry.feature === 'string') && typeof anyEntry.toTools !== 'function') {
			const spec: HostUseSpec = { module: anyEntry.module, export: anyEntry.export, feature: anyEntry.feature, options: anyEntry.options }
			const bad = findUnserializable(spec)
			if (bad) throw new Error(`use(): "${bad.path}" is ${bad.kind}; a child-side use() entry must be JSON`)
			this._uses.push(spec)
			this._post('use', spec)
			return this
		}
		const bundle = typeof anyEntry?.toTools === 'function' ? anyEntry.toTools() : anyEntry
		if (!bundle || typeof bundle.schemas !== 'object' || typeof bundle.handlers !== 'object') {
			throw new Error('use() expects a function, a helper with toTools(), a { schemas, handlers } bundle, { module } or { feature }')
		}
		for (const name of Object.keys(bundle.schemas)) {
			if (typeof bundle.handlers[name] === 'function') this.addTool(name, bundle.handlers[name], bundle.schemas[name])
		}
		if (typeof bundle.setup === 'function') bundle.setup(this)
		else if (typeof anyEntry.setupToolsConsumer === 'function') anyEntry.setupToolsConsumer(this)
		return this
	}

	private async _settlePlugins() {
		while (this._pendingPlugins.length) {
			const pending = this._pendingPlugins
			this._pendingPlugins = []
			await Promise.all(pending)
		}
	}

	// ── Prompt and model ────────────────────────────────────────────

	/** Add or update a named system prompt extension. */
	addSystemPromptExtension(key: string, value: string): this {
		this._extensions[key] = value
		this._post('addSystemPromptExtension', { key, value })
		return this
	}

	/** Remove a named system prompt extension. */
	removeSystemPromptExtension(key: string): this {
		delete this._extensions[key]
		if (this._assistant.systemPromptExtensions) {
			const { [key]: _removed, ...rest } = this._assistant.systemPromptExtensions
			this._assistant = { ...this._assistant, systemPromptExtensions: rest }
		}
		this._post('removeSystemPromptExtension', { key })
		return this
	}

	/** Switch the model for every later turn. */
	setModel(model: string): this {
		if (!model || typeof model !== 'string') {
			throw new Error('setModel(model) requires a model name, e.g. assistant.setModel("gpt-5.4")')
		}
		this._model = model
		this._post('setModel', { model })
		return this
	}

	/** Switch the backend for every later turn. An unregistered provider id throws here. */
	setProvider(provider: string | Record<string, any> | null, options: SetProviderOptions = {}): this {
		const bad = findUnserializable({ provider, options })
		if (bad) throw new Error(`setProvider(): "${bad.path}" is ${bad.kind}; it must be JSON on a process-isolated assistant`)
		if (typeof provider === 'string') {
			let known = true
			try { known = !!this.container.feature('modelProviders').get(provider) } catch {}
			if (!known) throw new Error(`Unknown model provider: "${provider}". It is not registered in modelProviders.`)
		}
		this._provider = { provider, options }
		// A model tied to the old provider does not follow the switch.
		this._model = (options as any).model
		this._post('setProvider', { provider, options })
		return this
	}

	// ── Services for the child ──────────────────────────────────────

	/**
	 * Give code in the child process a function that runs in THIS process.
	 * Tool and hook code in the child calls it with
	 * `container.context.assistantHost.call(name, ...args)`. Arguments and the
	 * result must be JSON. It stays exposed when the child is started again.
	 *
	 * @example
	 * ```typescript
	 * assistant.expose('notify', async ({ threadId, text }) => {
	 *   chat.wake(sessionFor(threadId), text, 'background-job')
	 *   return { ok: true }
	 * })
	 * // in the child: await container.context.assistantHost.call('notify', { threadId, text })
	 * ```
	 */
	expose(name: string, fn: (...args: any[]) => any): this {
		if (!name || typeof fn !== 'function') throw new Error('expose(name, fn) needs a name and a function')
		this._exposed.set(name, fn)
		return this
	}

	/** Take back a service given with expose(). */
	unexpose(name: string): this {
		this._exposed.delete(name)
		return this
	}

	/**
	 * Reasons the child gave for staying up (`assistantHost.hold(reason)` in
	 * the child). While there is one, `idleStopMs` does not stop the child.
	 * Empty when no child is running.
	 */
	get holds(): string[] { return [...this._holds] }

	// ── Interceptors ────────────────────────────────────────────────

	/**
	 * Register an interceptor. It runs in this process: the child sends the
	 * ctx here and applies what comes back. If this process cannot answer, a
	 * `beforeToolCall` is refused and an `afterToolCall` result is withheld.
	 * Remove one with `assistant.interceptors.<point>.remove(fn)`.
	 */
	intercept<K extends InterceptorPoint>(point: K, fn: InterceptorFn<InterceptorPoints[K]>): this {
		if (!(point in this.interceptors)) {
			throw new Error(`Unknown intercept point "${point}". Available points: ${Object.keys(this.interceptors).join(', ')}`)
		}
		this.interceptors[point].add(fn as any)
		return this
	}

	private _activePoints(): BridgedPoint[] {
		return BRIDGED_POINTS.filter((point) => (this.interceptors as any)[point]?.hasInterceptors)
	}

	private _syncInterceptPoints() {
		// The constructor builds the chains before `interceptors` is assigned.
		if (!this.interceptors) return
		const points = this._activePoints()
		const key = points.join(',')
		if (key === this._sentPoints) return
		this._sentPoints = key
		this._post('setInterceptPoints', { points })
	}

	// ── Not available across a process boundary ─────────────────────

	/** Not supported: a conversation fork shares in-process state with its parent. */
	async fork(): Promise<never> {
		throw new Error('fork() is not supported on a process-isolated assistant. Create a second assistant with assistantsManager.create() instead.')
	}

	/** Not supported on a process-isolated assistant. */
	async subagent(): Promise<never> {
		throw new Error('subagent() is not supported on a process-isolated assistant. Subagents the assistant creates for itself still work inside its process.')
	}

	// ── Process plumbing ────────────────────────────────────────────

	private _journal(): HostJournal {
		const threadId = this._assistant.threadId ?? this._resumeThreadId
		let restoreMessages: any[] | undefined
		if (!threadId && this._messages.length > 1) {
			// No persisted thread to resume: hand back what the last child had.
			// A killed turn's half-finished messages were already rolled back.
			restoreMessages = this._messages
		}
		this._sentPoints = this._activePoints().join(',')
		return {
			tools: [...this._toolSpecs.values()],
			uses: [...this._uses],
			extensions: { ...this._extensions },
			interceptPoints: this._activePoints(),
			model: this._model,
			provider: this._provider,
			reasoningEffort: this._reasoningEffort,
			conversationState: { ...this._conversationState },
			resumeThreadId: threadId,
			restoreMessages,
			bridgeTimeoutMs: this._process.bridgeTimeoutMs,
			muteEvents: this._process.muteEvents,
		}
	}

	private _ensureChild(): Promise<void> {
		// A child that is on its way out for being idle cannot take a request.
		if (this._ending) return this._ending.then(() => this._ensureChild())
		if (this._ready && (this._spawning || this._processState !== 'exited')) return this._ready
		// `_ready` must be set before _spawn() runs. The runtime can run queued
		// microtasks inside child_process.spawn() (bun does when it opens the
		// first extra pipe of a process). A call that waits there, for example
		// the ask() made right after create(), then gets here while the first
		// call is still inside _spawn(). Without the promise in place it would
		// start a second child, the first child would be forgotten, and the
		// caller that waits for it would wait until the spawn timeout.
		let settle!: { resolve: () => void; reject: (err: any) => void }
		const ready = new Promise<void>((resolve, reject) => { settle = { resolve, reject } })
		this._ready = ready
		this._spawning = true
		let spawned: Promise<void>
		try {
			spawned = this._spawn()
		} finally {
			this._spawning = false
		}
		spawned.then(settle.resolve, settle.reject)
		// A failed start must not poison the next attempt.
		ready.catch(() => { if (this._processState === 'exited' && this._ready === ready) this._ready = null })
		return ready
	}

	private async _spawn(): Promise<void> {
		const launcher = this._process.launcher ?? assistantHostLauncher(this.container)
		const startedAt = Date.now()
		// The kernel hands the child the real path of its working folder, so a
		// parent whose cwd goes through a symlink (/var -> /private/var, a linked
		// project folder) would get a child with a different container.cwd.
		// Thread ids and the history cache key hash that string: the two
		// processes would read and write different thread stores. `--cwd` makes
		// the child's container use the parent's exact string.
		const cwd = this.container.cwd
		const child = spawn(launcher[0]!, [...launcher.slice(1), 'assistant-host', '--cwd', cwd], {
			cwd,
			env: subprocessEnv({ ...(this._process.env ?? {}), [HOST_ENV_FLAG]: '1' }),
			stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
		})
		this._child = child
		this._holding = true
		this._exitReason = null
		this._setProcessState('starting')
		trackChild(child)
		this._lastHeardAt = Date.now()

		// The snapshot belongs to the previous child. Messages are kept until
		// the new child reports its own, so history stays readable meanwhile.
		this._assistant = { ...this._assistant, started: false, isTurnActive: false, queueDepth: 0 }

		const spawnFailed = new Promise<never>((_resolve, reject) => {
			child.once('error', (err: any) => {
				reject(new AssistantProcessExitError(`Could not start the child process for assistant "${this._name}" (${launcher.join(' ')}): ${err?.message || err}`, undefined, null, null))
				this._onExit(child, null, null)
			})
		})
		spawnFailed.catch(() => {})

		this._pipeOutput(child, 'stdout')
		this._pipeOutput(child, 'stderr')

		const decoder = new LineDecoder()
		const fromChild = child.stdio[HOST_WRITE_FD] as any
		fromChild?.on('data', (chunk: Uint8Array) => {
			for (const line of decoder.push(chunk)) {
				let message: any
				try { message = JSON.parse(line) } catch { continue }
				if (this._child === child) this._onMessage(message)
			}
		})
		fromChild?.on('error', () => {})
		;(child.stdio[HOST_READ_FD] as any)?.on('error', () => {})
		child.once('exit', (code, signal) => this._onExit(child, code, signal))

		this.emit('processSpawn', { pid: child.pid })
		this._startHeartbeat()

		let timer: any
		const timedOut = new Promise<never>((_resolve, reject) => {
			if (!(this._process.spawnTimeoutMs > 0)) return
			timer = setTimeout(() => {
				const error = new AssistantProcessExitError(`Assistant "${this._name}" (pid ${child.pid}) was not ready within ${this._process.spawnTimeoutMs}ms and was killed.`, child.pid, null, 'SIGKILL')
				this._exitReason = { reason: 'spawn', error }
				try { child.kill('SIGKILL') } catch {}
				reject(error)
			}, this._process.spawnTimeoutMs)
		})
		timedOut.catch(() => {})

		try {
			const boot = (async () => {
				await this._request('init', { name: this._name, options: this.options, journal: this._journal() })
				if (this._started) await this._request('start')
			})()
			await Promise.race([boot, timedOut, spawnFailed])
		} catch (err) {
			// A child that could not become this assistant is of no use.
			if (this._child === child) { try { child.kill('SIGKILL') } catch {} }
			throw err
		} finally {
			clearTimeout(timer)
		}

		if (this._child !== child) throw new AssistantProcessExitError(`Assistant "${this._name}" exited while starting`, child.pid, null, null)
		this._setProcessState('ready')
		this._touch()
		this.emit('processReady', { pid: child.pid, ms: Date.now() - startedAt })
	}

	private _setProcessState(state: RemoteProcessState) {
		this._processState = state
		this.state.setState({ processState: state, pid: this._child?.pid })
	}

	private _pipeOutput(child: ChildProcess, stream: 'stdout' | 'stderr') {
		const decoder = new LineDecoder()
		const prefix = `[${this._name}:${child.pid}] `
		child[stream]?.on('data', (chunk: Uint8Array) => {
			for (const line of decoder.push(chunk)) {
				this.emit(stream, line)
				if (this._process.forwardOutput) process.stderr.write(prefix + line + '\n')
			}
		})
		child[stream]?.on('error', () => {})
	}

	private _startHeartbeat() {
		if (this._heartbeat) clearInterval(this._heartbeat)
		const hang = this._process.hangTimeoutMs
		const interval = this._process.heartbeatIntervalMs ?? Math.max(50, Math.min(2000, Math.floor((hang > 0 ? hang : 30_000) / 4)))
		this._lastTickAt = Date.now()
		this._heartbeat = setInterval(() => {
			const now = Date.now()
			// A late tick means this process was the one that stalled. Pongs may be
			// sitting unread in the pipe, so the child gets a fresh window.
			if (now - this._lastTickAt > interval * 3) this._lastHeardAt = now
			this._lastTickAt = now
			if (!this._child || this._processState === 'exited') return
			this._write({ ping: ++this._pingSeq })
			const silentMs = now - this._lastHeardAt
			if (hang > 0 && this._processState === 'ready' && this._pending.size > 0 && silentMs > hang) this._declareHang(silentMs)
		}, interval)
		;(this._heartbeat as any).unref?.()
	}

	private _declareHang(silentMs: number) {
		const child = this._child
		if (!child) return
		const error = new AssistantProcessHangError(this._name, child.pid, silentMs)
		this._exitReason = { reason: 'hang', error }
		this.emit('unresponsive', { pid: child.pid, silentMs })
		try { child.kill('SIGKILL') } catch {}
		// Do not wait for the exit event to free the callers.
		this._rollbackTurn()
		this._rejectPending(error)
	}

	/** Drop what a turn that will never finish added to the message snapshot. */
	private _rollbackTurn() {
		if (this._turnBaseLength === null) return
		this._messages = this._messages.slice(0, this._turnBaseLength)
		this._turnBaseLength = null
	}

	private _rejectPending(error: Error) {
		const pending = [...this._pending.values()]
		this._pending.clear()
		this._holdProcessOpen()
		for (const entry of pending) entry.reject(error)
	}

	/**
	 * An idle child must not keep this process alive: a script that forgets
	 * stop() should still exit, as it does with an in-process assistant. The
	 * child and its pipes hold the event loop only while a request is pending.
	 */
	private _holdProcessOpen() {
		const child = this._child
		if (!child) return
		const hold = this._pending.size > 0 || this._stopping
		if (hold === this._holding) return
		this._holding = hold
		const handles: any[] = [child, child.stdout, child.stderr, child.stdio[HOST_READ_FD], child.stdio[HOST_WRITE_FD]]
		for (const handle of handles) {
			try { hold ? handle?.ref?.() : handle?.unref?.() } catch {}
		}
	}

	private _onExit(child: ChildProcess, code: number | null, signal: string | null) {
		liveChildren.delete(child)
		if (this._child !== child) return
		const pid = child.pid
		this._child = null
		if (this._heartbeat) { clearInterval(this._heartbeat); this._heartbeat = null }
		this._clearIdleTimer()
		// Whatever the child was holding for died with it. `processExit` below
		// still names those holds, so a listener can tell what was lost.
		const holds = this._holds
		if (holds.length) {
			this._holds = []
			this.emit('holdsChanged', [])
		}
		const cause = this._exitReason
		this._exitReason = null
		this._setProcessState('exited')
		this._assistant = { ...this._assistant, started: false, isTurnActive: false, queueDepth: 0 }
		// An idle stop is not a stop of the assistant: its state stays as it was.
		if (cause?.reason !== 'idle') this.state.setState({ started: false })

		const error = cause?.error ?? new AssistantProcessExitError(
			cause?.reason === 'stop'
				? `Assistant "${this._name}" was stopped`
				: cause?.reason === 'idle'
				? `Assistant "${this._name}" (pid ${pid}) was stopped because it was idle. It starts again on the next call.`
				: `Assistant "${this._name}" (pid ${pid}) exited unexpectedly (${signal ? `signal ${signal}` : `code ${code}`}). It starts again on the next call.`,
			pid, code, signal,
		)
		this._rollbackTurn()
		this._rejectPending(error)
		this.emit('processExit', { pid, code, signal, reason: cause?.reason ?? 'crash', holds })
	}

	private _write(message: any): boolean {
		const pipe = this._child?.stdio[HOST_READ_FD] as any
		if (!pipe || pipe.destroyed || pipe.writableEnded) return false
		try { pipe.write(encodeWire(message)); return true } catch { return false }
	}

	/** Send a request to the current child and wait for its reply. */
	private _request(method: string, params?: any): Promise<any> {
		return new Promise((resolve, reject) => {
			const id = this._nextId++
			this._pending.set(id, { resolve, reject, method })
			this._touch()
			this._holdProcessOpen()
			if (!this._write({ id, method, params })) {
				this._pending.delete(id)
				this._holdProcessOpen()
				reject(new AssistantProcessExitError(`Assistant "${this._name}" has no running process to receive "${method}"`, this.pid, null, null))
			}
		})
	}

	/** Make sure a child is running, then send a request. */
	private async _call(method: string, params?: any): Promise<any> {
		await this._ensureChild()
		return this._request(method, params)
	}

	/**
	 * Send a change that is already recorded in the journal. With no child it
	 * is a no-op: the next child gets it from the journal.
	 */
	private _post(method: string, params?: any) {
		if (!this._child || this._processState === 'exited') return
		this._request(method, params).catch((err: any) => {
			if (err instanceof AssistantProcessExitError || err instanceof AssistantProcessHangError) return
			console.error(`[assistant:${this._name}] ${method} failed in the child process: ${err?.message || err}`)
			this.emit('remoteError', err, method)
		})
	}

	private _onMessage(message: any) {
		this._lastHeardAt = Date.now()
		if (typeof message?.pong === 'number') return
		if (Array.isArray(message?.holds)) {
			this._holds = message.holds.map(String)
			this._touch()
			this.emit('holdsChanged', this.holds)
			return
		}
		// While an idle child shuts down, its `stopped` event and its last state
		// are about the process, not the assistant: the snapshot stays frozen.
		const idling = this._exitReason?.reason === 'idle'
		if (message?.state) { if (!idling) this._applyState(message.state as WireState); return }
		if (typeof message?.event === 'string') {
			if (idling) return
			this.emit(message.event, ...reviveEventArgs(message.args ?? []))
			return
		}
		if (typeof message?.id !== 'number') return
		if (typeof message.call === 'string') {
			void this._answerReverse(message.id, message.call, message.params ?? {})
			return
		}
		const pending = this._pending.get(message.id)
		if (!pending) return
		this._pending.delete(message.id)
		this._touch()
		this._holdProcessOpen()
		if (message.error) {
			pending.reject(fromWireError(message.error as WireError, {
				ConversationAbortError: (wire) => new ConversationAbortError(String(wire.props?.partial ?? '')),
			}))
		} else {
			pending.resolve(message.result)
		}
	}

	private _applyState(delta: WireState) {
		if (delta.assistant) {
			this._assistant = delta.assistant
			this.state.setState({ ...delta.assistant, processState: this._processState, pid: this.pid })
		}
		if (delta.tools) this._tools = delta.tools
		if (delta.allTools) this._allTools = delta.allTools
		if (delta.routing !== undefined) this._routing = delta.routing
		if (delta.conversation) this._conversation = delta.conversation
		if (delta.messages) {
			const { from, items, length } = delta.messages
			this._messages = [...this._messages.slice(0, from), ...items].slice(0, length)
		}
	}

	/** Run a tool or an interceptor chain for the child and send back the result. */
	private async _answerReverse(id: number, call: string, params: any) {
		const child = this._child
		const reply = (message: any) => { if (this._child === child) this._write(message) }
		this._reverseActive++
		try {
			if (call === 'tool') {
				const handler = this._parentHandlers.get(params.name)
				if (!handler) throw new Error(`Tool "${params.name}" has no handler in the parent process`)
				reply({ id, result: wireSafe(await handler(params.args ?? {})) ?? null })
				return
			}
			if (call === 'intercept') {
				const chain = (this.interceptors as any)[params.point] as InterceptorChain<any> | undefined
				const ctx = params.ctx ?? {}
				if (ctx.error?.$error) ctx.error = fromWireError(ctx.error.$error)
				let reachedEnd = false
				if (chain?.hasInterceptors) await chain.run(ctx, async () => { reachedEnd = true })
				else reachedEnd = true
				reply({ id, result: { ctx: wireSafe(ctx) ?? {}, next: reachedEnd } })
				return
			}
			if (call === 'service') {
				const fn = this._exposed.get(params.name) ?? this.serviceResolver?.(params.name)
				if (typeof fn !== 'function') {
					const known = [...this._exposed.keys()]
					throw new Error(`The parent process exposes no service "${params.name}" to assistant "${this._name}". Exposed: ${known.join(', ') || '(none)'}. Add it with assistant.expose(name, fn) or assistantsManager.exposeToIsolated(name, fn).`)
				}
				reply({ id, result: wireSafe(await fn(...(Array.isArray(params.args) ? params.args : []))) ?? null })
				return
			}
			throw new Error(`Unknown reverse call "${call}"`)
		} catch (err) {
			reply({ id, error: toWireError(err) })
		} finally {
			this._reverseActive--
			this._touch()
		}
	}
}

// Compile-time check: the chat server (`isolation: 'process'`) uses a
// RemoteAssistant through the ChatAssistant interface, and an in-process
// Assistant the same way. A member that drifts fails the typecheck here.
type _AssignableTo<Wide, _Narrow extends Wide> = true
type _RemoteAssistantIsAChatAssistant = _AssignableTo<ChatAssistant, RemoteAssistant>
type _AssistantIsAChatAssistant = _AssignableTo<ChatAssistant, Assistant>

export default RemoteAssistant
