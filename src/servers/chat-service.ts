import { z } from 'zod'
import { ServerStateSchema, ServerOptionsSchema, ServerEventsSchema } from '../schemas/base.js'
import { type StartOptions, Server } from '../server.js'
import type { ExpressServer } from './express.js'
import type { WebsocketServer } from './socket.js'
import {
	ChatRequestSchemas,
	ChatSettingsSchema,
	chatProtocolJSONSchema,
	type ChatEvent,
	type ChatRemoteTool,
	type ChatRequestType,
	type ChatSessionSnapshot,
	type ChatSettings,
	type ChatThreadSummary,
	type ChatTokenUsage,
	type ChatTranscriptEntry,
} from '../schemas/chat-service.js'

declare module '../server' {
	interface AvailableServers {
		chatService: typeof ChatServiceServer
	}
}

/** Tool results quoted back to clients (tool_end, transcripts) are capped at this many characters. */
const RESULT_PREVIEW_LIMIT = 4000

export const ChatServiceOptionsSchema = ServerOptionsSchema.extend({
	basePath: z.string().default('/api/chat').describe('URL prefix for the REST routes. The WebSocket listens at <basePath>/ws.'),
	defaultAssistant: z.string().optional().describe('Assistant an init without an assistant name opens. Default: the first one assistantsManager discovered.'),
	token: z.string().optional().describe('Shared secret. When set, REST calls need "Authorization: Bearer <token>" and each socket must send an auth request before anything else.'),
	cors: z.boolean().optional().describe('Enable CORS on the REST routes, for browser apps served from another origin.'),
	toolTimeoutMs: z.number().default(120_000).describe('How long a client tool call may take before the model gets a timeout error.'),
	assistantOptions: z.record(z.string(), z.any()).optional().describe('Extra options passed to assistantsManager.create() for every session assistant.'),
	express: z.any().optional().describe('An existing luca express server to mount on, instead of creating one. The chat service then shares its port, and start()/stop() leave its lifecycle to you.'),
})
export type ChatServiceOptions = z.infer<typeof ChatServiceOptionsSchema>

export const ChatServiceStateSchema = ServerStateSchema.extend({
	sessions: z.number().default(0).describe('Sessions held in memory.'),
	connections: z.number().default(0).describe('Open WebSocket connections.'),
	runningTurns: z.number().default(0).describe('Sessions with a turn in progress.'),
})
export type ChatServiceState = z.infer<typeof ChatServiceStateSchema>

export const ChatServiceEventsSchema = ServerEventsSchema.extend({
	sessionCreated: z.tuple([z.any().describe('The ChatSession, its assistant created but not started')]).describe('A session was created. Configure session.assistant here (add tools, prompt extensions) before its first turn.'),
	turnStart: z.tuple([z.any().describe('The ChatSession'), z.string().describe('turnId'), z.string().describe('User text')]).describe('A turn began.'),
	turnComplete: z.tuple([z.any().describe('The ChatSession'), z.string().describe('turnId'), z.string().describe('Answer text')]).describe('A turn finished.'),
	turnFailed: z.tuple([z.any().describe('The ChatSession'), z.string().describe('turnId'), z.any().describe('The error')]).describe('A turn failed or was aborted.'),
	chatEvent: z.tuple([z.any().describe('The ChatEvent frame')]).describe('Every event frame the service pushes to subscribed sockets, for logging or mirroring.'),
}).describe('chatService events')

/** A tool a connected client registered on one session. */
interface RemoteToolEntry {
	tool: ChatRemoteTool
	ws: any
}

/** One conversation held by the service: an assistant instance plus the sockets watching it. */
export interface ChatSession {
	id: string
	assistantName: string
	assistant: any
	threadId: string
	settings: ChatSettings
	/** Model and provider the assistant started with, restored when a setting is set to null. */
	defaults: { model: string; provider: any }
	subscribers: Set<any>
	remoteTools: Map<string, RemoteToolEntry>
	turn: { id: string; partial: string } | null
	queue: Array<{ turnId: string; text: string; messageId?: string }>
	/** Tool ids waiting for their result, per tool name, oldest first. */
	pendingToolIds: Map<string, string[]>
	toolStartedAt: Map<string, number>
	started: Promise<void>
}

/** Custom request handler registered with handle(). Return value becomes the reply. */
export type ChatRequestHandler = (input: any, ctx: { ws: any; server: ChatServiceServer; session?: ChatSession }) => any | Promise<any>

/**
 * A chat server for luca assistants, composed of two smaller servers: an
 * `express` server for REST routes and a `websocket` server attached to the
 * same port. `start()` starts both, `stop()` stops both.
 *
 * Clients open sessions over the WebSocket. Each session is one assistant
 * instance with its own persisted conversation thread. The service streams
 * the turn as events (`chunk`, `tool_start`, `turn_complete`, ...), and lets
 * a client register tools that run on the client side: the model calls them
 * on the server, and the service forwards each call over the socket and
 * waits for the answer. That is how a browser page gives an assistant
 * native browser tools.
 *
 * The protocol is defined by zod schemas in `luca/schemas/chat-service` and
 * published as JSON Schema at `GET <basePath>/protocol`. The matching client
 * is `container.client('chatService')`, which works in node and the browser.
 *
 * Extend the protocol with `handle(type, fn)`. Configure each session's
 * assistant on the `sessionCreated` event.
 *
 * @extends Server
 *
 * @example
 * ```typescript
 * const chat = container.server('chatService', { port: 4410, defaultAssistant: 'default' })
 * chat.on('sessionCreated', (session) => {
 *   session.assistant.addSystemPromptExtension('house-style', 'Answer in one paragraph.')
 * })
 * await chat.start()
 * // browser: container.client('chatService', { baseURL: 'http://localhost:4410' })
 * ```
 */
export class ChatServiceServer extends Server<ChatServiceState, ChatServiceOptions> {
	static override shortcut = 'servers.chatService' as const
	static override stability = 'experimental' as const
	static override category = 'ai-assistants' as const
	static override stateSchema = ChatServiceStateSchema
	static override optionsSchema = ChatServiceOptionsSchema
	static override eventsSchema = ChatServiceEventsSchema

	static { Server.register(this, 'chatService') }

	/** Sessions in memory, by session id. */
	sessions = new Map<string, ChatSession>()

	private _express?: ExpressServer
	private _websocket?: WebsocketServer
	private _authed = new WeakSet<any>()
	private _socketSessions = new Map<any, Set<string>>()
	private _handlers = new Map<string, ChatRequestHandler>()
	private _routesMounted = false

	override get initialState(): ChatServiceState {
		return { ...super.initialState, sessions: 0, connections: 0, runningTurns: 0 }
	}

	/** The REST path prefix, without a trailing slash. */
	get basePath(): string {
		return (this.options.basePath || '/api/chat').replace(/\/+$/, '')
	}

	/** The path the WebSocket accepts connections on. */
	get wsPath(): string {
		return `${this.basePath}/ws`
	}

	/** True when the express server was passed in, so its lifecycle belongs to the caller. */
	get ownsExpress(): boolean {
		return !this.options.express
	}

	/** The express server carrying the REST routes. Created on first access unless one was passed in. */
	get express(): ExpressServer {
		if (this._express) return this._express
		this._express = (this.options.express as ExpressServer) || (this.container.server('express', {
			port: this.port,
			host: this.options.host,
			cors: this.options.cors,
		}) as ExpressServer)
		return this._express
	}

	/** The WebSocket server, attached to the express server's port at wsPath. */
	get websocket(): WebsocketServer {
		if (this._websocket) return this._websocket
		this._websocket = this.container.server('websocket', {
			server: this.express,
			path: this.wsPath,
			json: true,
			// The cache key cannot tell two express servers apart, so two chat services would share one socket server.
			cached: false,
		} as any) as WebsocketServer
		this._websocket.on('connection', (ws: any) => this._onConnection(ws))
		this._websocket.on('message', (data: any, ws: any) => {
			this._onMessage(data, ws).catch((err) => this._replyError(ws, data, err))
		})
		return this._websocket
	}

	get assistantsManager(): any {
		return (this.container as any).feature('assistantsManager')
	}

	/**
	 * Add or replace a request type. The handler gets the request's `data` and
	 * returns the reply. When the input has a `sessionId`, ctx.session is the
	 * session (the socket must have opened it with init).
	 *
	 * @example
	 * ```typescript
	 * chat.handle('ping', () => ({ pong: true }))
	 * // client: await chatClient.request('ping')
	 * ```
	 */
	handle(type: string, handler: ChatRequestHandler): this {
		this._handlers.set(type, handler)
		return this
	}

	/**
	 * Start the express server (when this service owns it), mount the REST
	 * routes, and attach the WebSocket server to the same port.
	 */
	override async start(options?: StartOptions): Promise<this> {
		if (this.isListening) return this
		await this._drainPendingPlugins()

		if (options?.port) {
			this._runtimePort = options.port
			this.state.set('port', options.port)
		}

		const manager = this.assistantsManager
		if (!manager.state.get('discovered')) {
			await manager.discover()
		}

		if (this.ownsExpress) {
			await this.configure()
			// configure() may have moved the port; build express on the final one.
			this._express = undefined
		}

		this._mountRoutes()
		const ws = this.websocket

		if (this.ownsExpress) {
			await this.express.start({ port: this.port, host: options?.host })
		} else {
			this.state.set('port', this.express.port)
		}
		await ws.start()

		this.state.set('listening', true)
		this.state.set('stopped', false)
		return this
	}

	/** Abort running turns, close sockets, and stop the composed servers this service owns. */
	override async stop(): Promise<this> {
		if (this.isStopped || !this.isListening) {
			this.state.set('stopped', true)
			return this
		}
		for (const session of this.sessions.values()) {
			session.queue.length = 0
			if (session.turn) session.assistant.abort?.()
		}
		await this._websocket?.stop()
		if (this.ownsExpress) await this._express?.stop()
		this.state.set('listening', false)
		this.state.set('stopped', true)
		return this
	}

	// ── Sessions ──

	/** Thread id a session persists to: the assistant's thread prefix plus the session id. */
	threadIdFor(assistantName: string, sessionId: string): string {
		return `${this.assistantsManager.threadPrefixFor(assistantName)}${sessionId}`
	}

	/**
	 * Get a session from memory, or create it: a fresh assistant instance that
	 * resumes the session's persisted thread. Emits sessionCreated before the
	 * assistant starts.
	 */
	async openSession(sessionId: string | undefined, assistantName?: string): Promise<ChatSession> {
		const id = sessionId || this.container.utils.uuid()
		const existing = this.sessions.get(id)
		if (existing) {
			if (assistantName && assistantName !== existing.assistantName) {
				throw new Error(`Session ${id} belongs to assistant "${existing.assistantName}", not "${assistantName}"`)
			}
			await existing.started
			return existing
		}

		const manager = this.assistantsManager
		const name = assistantName || this.options.defaultAssistant || manager.available?.[0]
		if (!name) throw new Error('No assistant name given and no assistants are available')
		if (!manager.available.includes(name)) {
			throw new Error(`Unknown assistant "${name}". Available: ${manager.available.join(', ') || '(none)'}`)
		}

		const assistant = manager.create(name, {
			...(this.options.assistantOptions || {}),
			historyMode: 'session',
			cached: false,
		})
		const threadId = this.threadIdFor(name, id)
		assistant.resumeThread(threadId)

		const session: ChatSession = {
			id,
			assistantName: name,
			assistant,
			threadId,
			settings: {},
			defaults: { model: '', provider: null },
			subscribers: new Set(),
			remoteTools: new Map(),
			turn: null,
			queue: [],
			pendingToolIds: new Map(),
			toolStartedAt: new Map(),
			started: Promise.resolve(),
		}
		this.sessions.set(id, session)
		this.state.set('sessions', this.sessions.size)

		session.started = (async () => {
			this.emit('sessionCreated', session)
			await assistant.start()
			session.defaults = { model: assistant.routing?.model || '', provider: assistant.routing?.provider ?? null }
			this._bindAssistantEvents(session)
		})()

		try {
			await session.started
		} catch (err) {
			this.sessions.delete(id)
			this.state.set('sessions', this.sessions.size)
			throw err
		}
		return session
	}

	/** A session's current state, in the shape init returns. */
	snapshot(session: ChatSession, ws?: any): ChatSessionSnapshot {
		return {
			sessionId: session.id,
			assistant: session.assistantName,
			threadId: session.threadId,
			status: session.turn ? 'running' : 'idle',
			turnId: session.turn?.id ?? null,
			partial: session.turn?.partial ?? '',
			queued: session.queue.length,
			settings: session.settings,
			model: session.assistant.routing?.model || '',
			tools: Object.keys(session.assistant.allTools || session.assistant.tools || {}),
			remoteTools: [...session.remoteTools.values()].filter((entry) => !ws || entry.ws === ws).map((entry) => entry.tool.name),
			usage: this.usageFor(session),
			transcript: this.transcriptFor(session),
		}
	}

	usageFor(session: ChatSession): ChatTokenUsage {
		const usage = session.assistant.conversation?.state?.get?.('tokenUsage') || {}
		return { prompt: usage.prompt || 0, completion: usage.completion || 0, total: usage.total || 0 }
	}

	/** The session's messages as user entries and assistant replies (with their tool calls). */
	transcriptFor(session: ChatSession): ChatTranscriptEntry[] {
		return chatTranscriptFromMessages(session.assistant.messages || [])
	}

	/**
	 * Put a message into a session from the server side (a scheduler, a
	 * webhook) and run a turn on it, as if a user had sent it. Subscribers get
	 * a server_message event first. Queues behind a running turn.
	 *
	 * @returns The turn id, or null when the session is not in memory
	 */
	wake(sessionId: string, text: string, from = 'server'): string | null {
		const session = this.sessions.get(sessionId)
		if (!session) return null
		this.publish(session, { type: 'server_message', sessionId, text, from })
		return this.enqueueTurn(session, text).turnId
	}

	/** Send an event frame to every socket subscribed to the session. */
	publish(session: ChatSession, event: ChatEvent): void {
		if (session.turn && event.type === 'chunk') session.turn.partial += event.text
		this.emit('chatEvent', event)
		for (const ws of session.subscribers) this.sendFrame(ws, event)
	}

	/** Send one frame to one socket, if it is still open. Events and replies both go through here. */
	sendFrame(ws: any, frame: any): void {
		if (ws.readyState === 1) void this.websocket.send(ws, frame)
	}

	/** Start a turn now, or queue it behind the running one. */
	enqueueTurn(session: ChatSession, text: string, messageId?: string): { turnId: string; queued: boolean } {
		const turnId = this.container.utils.uuid()
		if (session.turn) {
			session.queue.push({ turnId, text, messageId })
			return { turnId, queued: true }
		}
		void this._runTurn(session, turnId, text, messageId)
		return { turnId, queued: false }
	}

	private async _runTurn(session: ChatSession, turnId: string, text: string, messageId?: string): Promise<void> {
		session.turn = { id: turnId, partial: '' }
		this._countRunning()
		this.publish(session, { type: 'turn_start', sessionId: session.id, turnId, text, messageId })
		this.emit('turnStart', session, turnId, text)

		try {
			const answer = await session.assistant.ask(text)
			this.publish(session, { type: 'turn_complete', sessionId: session.id, turnId, text: answer ?? '', usage: this.usageFor(session) })
			this.emit('turnComplete', session, turnId, answer ?? '')
		} catch (err: any) {
			const aborted = err?.name === 'ConversationAbortError' || err?.name === 'AbortError'
			this.publish(session, { type: 'turn_failed', sessionId: session.id, turnId, error: err?.message || String(err), aborted })
			this.emit('turnFailed', session, turnId, err)
		} finally {
			session.turn = null
			session.pendingToolIds.clear()
			this._countRunning()
		}

		const next = session.queue.shift()
		if (next) void this._runTurn(session, next.turnId, next.text, next.messageId)
	}

	private _countRunning() {
		let running = 0
		for (const session of this.sessions.values()) if (session.turn) running++
		this.state.set('runningTurns', running)
	}

	/** Turn assistant events into protocol frames for the running turn. */
	private _bindAssistantEvents(session: ChatSession): void {
		const a = session.assistant
		const turnId = () => session.turn?.id
		a.on('chunk', (text: string) => {
			const id = turnId()
			if (id) this.publish(session, { type: 'chunk', sessionId: session.id, turnId: id, text })
		})
		a.on('reasoning', (text: string) => {
			const id = turnId()
			if (id) this.publish(session, { type: 'reasoning', sessionId: session.id, turnId: id, text })
		})
		a.on('steered', (content: any) => {
			const id = turnId()
			if (id) this.publish(session, { type: 'steered', sessionId: session.id, turnId: id, text: typeof content === 'string' ? content : JSON.stringify(content) })
		})
		a.on('toolCall', (name: string, args: any) => {
			const id = turnId()
			if (!id) return
			const toolId = this.container.utils.uuid()
			const queue = session.pendingToolIds.get(name) || []
			queue.push(toolId)
			session.pendingToolIds.set(name, queue)
			session.toolStartedAt.set(toolId, Date.now())
			this.publish(session, { type: 'tool_start', sessionId: session.id, turnId: id, id: toolId, name, args, remote: session.remoteTools.has(name) })
		})
		const finish = (name: string, result: any, failed: boolean) => {
			const id = turnId()
			const toolId = session.pendingToolIds.get(name)?.shift()
			if (!id || !toolId) return
			const text = typeof result === 'string' ? result : (result?.message || JSON.stringify(result))
			const startedAt = session.toolStartedAt.get(toolId) || Date.now()
			session.toolStartedAt.delete(toolId)
			const ok = !failed && !looksLikeToolError(text)
			this.publish(session, { type: 'tool_end', sessionId: session.id, turnId: id, id: toolId, name, ok, result: cap(text), durationMs: Date.now() - startedAt })
		}
		a.on('toolResult', (name: string, result: any) => finish(name, result, false))
		a.on('toolError', (name: string, error: any) => finish(name, error, true))
	}

	// ── Settings ──

	applySettings(session: ChatSession, incoming: ChatSettings): ChatSettings {
		const a = session.assistant
		const merged: ChatSettings = { ...session.settings }
		for (const [key, value] of Object.entries(incoming)) {
			if (value === undefined) continue
			if (value === null) delete (merged as any)[key]
			else (merged as any)[key] = value
		}

		if ('provider' in incoming) a.setProvider(incoming.provider ?? session.defaults.provider ?? null)
		if ('model' in incoming || 'provider' in incoming) {
			const model = merged.model || session.defaults.model
			if (model) a.setModel(model)
		}
		if ('reasoningEffort' in incoming) a.conversation.setReasoningEffort(incoming.reasoningEffort ?? null)

		session.settings = merged
		this.publish(session, { type: 'settings_updated', sessionId: session.id, settings: merged, model: a.routing?.model || '' })
		return merged
	}

	// ── Client tools ──

	/** Mount tools a socket provides onto the session's assistant. Each call is forwarded to that socket. */
	registerRemoteTools(session: ChatSession, ws: any, tools: ChatRemoteTool[]): string[] {
		for (const tool of tools) {
			const owner = session.remoteTools.get(tool.name)
			const serverTool = !owner && (session.assistant.allTools || {})[tool.name]
			if (serverTool) throw new Error(`Tool "${tool.name}" already exists on the server side of this assistant`)

			session.remoteTools.set(tool.name, { tool, ws })
			const schema = (z as any).fromJSONSchema({ type: 'object', properties: {}, ...tool.parameters }).describe(tool.description)
			const handler = (args: Record<string, unknown>) => this._callRemoteTool(session, tool.name, args)
			session.assistant.addTool(tool.name, handler, schema)
		}
		this._toolsChanged(session)
		return this._remoteToolNames(session, ws)
	}

	unregisterRemoteTools(session: ChatSession, ws: any, names?: string[]): string[] {
		let changed = false
		for (const [name, entry] of session.remoteTools) {
			if (entry.ws !== ws || (names && !names.includes(name))) continue
			session.remoteTools.delete(name)
			session.assistant.removeTool(name)
			changed = true
		}
		if (changed) this._toolsChanged(session)
		return this._remoteToolNames(session, ws)
	}

	private _remoteToolNames(session: ChatSession, ws: any): string[] {
		return [...session.remoteTools.values()].filter((entry) => entry.ws === ws).map((entry) => entry.tool.name)
	}

	private _toolsChanged(session: ChatSession) {
		this.publish(session, { type: 'tools_changed', sessionId: session.id, tools: Object.keys(session.assistant.allTools || {}) })
	}

	private async _callRemoteTool(session: ChatSession, name: string, args: Record<string, unknown>): Promise<any> {
		const entry = session.remoteTools.get(name)
		if (!entry || entry.ws.readyState !== 1) {
			return { error: `The client that provides "${name}" is not connected` }
		}
		// toolCall fires right before the handler runs, so the newest pending id is this call's.
		const id = session.pendingToolIds.get(name)?.at(-1) || this.container.utils.uuid()
		const timeout = entry.tool.timeoutMs || this.options.toolTimeoutMs || 120_000
		return this.websocket.ask(entry.ws, 'tool_call', {
			sessionId: session.id,
			turnId: session.turn?.id || '',
			id,
			name,
			args,
		}, timeout)
	}

	// ── Threads ──

	/** Persisted threads, newest first. Each carries the sessionId to resume it with init. */
	async listThreads(assistantName?: string): Promise<ChatThreadSummary[]> {
		const manager = this.assistantsManager
		const names: string[] = assistantName ? [assistantName] : manager.available
		const out: ChatThreadSummary[] = []
		for (const name of names) {
			const prefix = manager.threadPrefixFor(name)
			const metas = await manager.loadAssistantHistory(name).catch(() => [])
			for (const meta of metas as any[]) {
				if (!meta?.thread?.startsWith(prefix)) continue
				out.push({
					threadId: meta.thread,
					sessionId: meta.thread.slice(prefix.length),
					assistant: name,
					title: meta.title || 'Untitled',
					messageCount: meta.messageCount || 0,
					updatedAt: meta.updatedAt || meta.createdAt || '',
				})
			}
		}
		return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
	}

	async clearSession(session: ChatSession): Promise<void> {
		session.queue.length = 0
		if (session.turn) session.assistant.abort()
		session.assistant.clearMessages()
		await (this.container as any).feature('conversationHistory').deleteThread(session.threadId).catch(() => 0)
		this.publish(session, { type: 'session_cleared', sessionId: session.id })
	}

	// ── Sockets ──

	private _onConnection(ws: any) {
		this._socketSessions.set(ws, new Set())
		this.state.set('connections', this._socketSessions.size)
		ws.on?.('close', () => this._onDisconnect(ws))
	}

	private _onDisconnect(ws: any) {
		for (const sessionId of this._socketSessions.get(ws) || []) {
			const session = this.sessions.get(sessionId)
			if (!session) continue
			session.subscribers.delete(ws)
			this.unregisterRemoteTools(session, ws)
		}
		this._socketSessions.delete(ws)
		this.websocket.connections.delete(ws)
		this.state.set('connections', this._socketSessions.size)
	}

	private _subscribe(ws: any, session: ChatSession) {
		session.subscribers.add(ws)
		this._socketSessions.get(ws)?.add(session.id)
	}

	private _sessionFor(ws: any, sessionId: string): ChatSession {
		const session = this.sessions.get(sessionId)
		if (!session || !session.subscribers.has(ws)) {
			throw new Error(`Session ${sessionId} is not open on this connection. Send init first.`)
		}
		return session
	}

	private _reply(ws: any, data: any, result: any) {
		this.sendFrame(ws, { replyTo: data.requestId, data: result })
	}

	private _replyError(ws: any, data: any, err: any) {
		if (data?.requestId) this.sendFrame(ws, { replyTo: data.requestId, error: err?.message || String(err) })
	}

	private async _onMessage(data: any, ws: any): Promise<void> {
		if (!data || typeof data !== 'object' || !data.type || !data.requestId) return
		const type = String(data.type)

		if (this.options.token && !this._authed.has(ws) && type !== 'auth') {
			this._replyError(ws, data, 'Not authenticated. Send an auth request with the server token first.')
			return
		}

		const custom = this._handlers.get(type)
		if (custom) {
			const input = data.data ?? {}
			const session = input?.sessionId ? this._sessionFor(ws, input.sessionId) : undefined
			this._reply(ws, data, await custom(input, { ws, server: this, session }))
			return
		}

		const spec = (ChatRequestSchemas as any)[type]
		if (!spec) {
			this._replyError(ws, data, `Unknown request type "${type}"`)
			return
		}
		const parsed = spec.input.safeParse(data.data ?? {})
		if (!parsed.success) {
			this._replyError(ws, data, `Invalid ${type} request: ${parsed.error.message}`)
			return
		}
		this._reply(ws, data, await this._dispatch(type as ChatRequestType, parsed.data, ws))
	}

	private async _dispatch(type: ChatRequestType, input: any, ws: any): Promise<any> {
		switch (type) {
			case 'auth': {
				if (this.options.token && input.token !== this.options.token) throw new Error('Invalid token')
				this._authed.add(ws)
				return { ok: true }
			}
			case 'init': {
				const session = await this.openSession(input.sessionId, input.assistant)
				this._subscribe(ws, session)
				return this.snapshot(session, ws)
			}
			case 'user_message':
				return this.enqueueTurn(this._sessionFor(ws, input.sessionId), input.text, input.messageId)
			case 'steer': {
				const session = this._sessionFor(ws, input.sessionId)
				return { accepted: !!session.turn && session.assistant.steer(input.text) }
			}
			case 'abort': {
				const session = this._sessionFor(ws, input.sessionId)
				session.queue.length = 0
				if (!session.turn) return { aborted: false }
				session.assistant.abort()
				return { aborted: true }
			}
			case 'set_settings':
				return this.applySettings(this._sessionFor(ws, input.sessionId), ChatSettingsSchema.parse(input.settings))
			case 'register_tools':
				return { tools: this.registerRemoteTools(this._sessionFor(ws, input.sessionId), ws, input.tools) }
			case 'unregister_tools':
				return { tools: this.unregisterRemoteTools(this._sessionFor(ws, input.sessionId), ws, input.names) }
			case 'history':
				return { transcript: this.transcriptFor(this._sessionFor(ws, input.sessionId)) }
			case 'threads':
				return { threads: await this.listThreads(input.assistant) }
			case 'clear_session':
				await this.clearSession(this._sessionFor(ws, input.sessionId))
				return { cleared: true }
			case 'close': {
				const session = this._sessionFor(ws, input.sessionId)
				this.unregisterRemoteTools(session, ws)
				session.subscribers.delete(ws)
				this._socketSessions.get(ws)?.delete(session.id)
				return { closed: true }
			}
		}
	}

	// ── REST ──

	private _mountRoutes() {
		if (this._routesMounted) return
		this._routesMounted = true
		const app: any = this.express.app
		const base = this.basePath

		const guard = (req: any, res: any, next: any) => {
			const token = this.options.token
			if (!token) return next()
			const header = String(req.headers?.authorization || '')
			if (header === `Bearer ${token}`) return next()
			res.status(401).json({ error: 'Unauthorized' })
		}
		const wrap = (fn: (req: any) => any) => async (req: any, res: any) => {
			try {
				res.json(await fn(req))
			} catch (err: any) {
				res.status(err?.status || 400).json({ error: err?.message || String(err) })
			}
		}

		app.get(`${base}/health`, wrap(() => ({ ok: true, wsPath: this.wsPath, auth: !!this.options.token })))
		app.get(`${base}/protocol`, wrap(() => chatProtocolJSONSchema()))
		app.get(`${base}/assistants`, guard, wrap(() => ({
			assistants: this.assistantsManager.available,
			defaultAssistant: this.options.defaultAssistant || this.assistantsManager.available[0] || null,
		})))
		app.get(`${base}/threads`, guard, wrap(async (req) => ({ threads: await this.listThreads(req.query?.assistant) })))
		app.get(`${base}/sessions`, guard, wrap(() => ({
			sessions: [...this.sessions.values()].map((s) => ({
				sessionId: s.id,
				assistant: s.assistantName,
				status: s.turn ? 'running' : 'idle',
				subscribers: s.subscribers.size,
			})),
		})))
		app.get(`${base}/sessions/:sessionId/transcript`, guard, wrap(async (req) => {
			const session = this.sessions.get(req.params.sessionId)
			if (session) return { transcript: this.transcriptFor(session) }
			const assistant = req.query?.assistant || this.options.defaultAssistant || this.assistantsManager.available[0]
			const record = await (this.container as any).feature('conversationHistory').findByThread(this.threadIdFor(assistant, req.params.sessionId))
			if (!record) throw Object.assign(new Error('No such session'), { status: 404 })
			return { transcript: chatTranscriptFromMessages(record.messages || []) }
		}))
	}
}

function cap(text: string): string {
	return text.length > RESULT_PREVIEW_LIMIT ? `${text.slice(0, RESULT_PREVIEW_LIMIT)}…` : text
}

function looksLikeToolError(text: string): boolean {
	if (!text.startsWith('{"error"')) return false
	try {
		return typeof JSON.parse(text)?.error === 'string'
	} catch {
		return false
	}
}

function textOf(content: any): string {
	if (typeof content === 'string') return content
	if (Array.isArray(content)) return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
	return ''
}

/**
 * Fold OpenAI-shaped messages into transcript entries: one per user message,
 * one per assistant reply (its text plus every tool call it made, with results).
 */
export function chatTranscriptFromMessages(messages: any[]): ChatTranscriptEntry[] {
	const out: ChatTranscriptEntry[] = []
	let reply: ChatTranscriptEntry | null = null
	const byCallId = new Map<string, { id: string; name: string; args?: string; result?: string }>()

	for (const message of messages) {
		const role = message?.role
		if (role === 'user') {
			reply = null
			out.push({ role: 'user', text: textOf(message.content) })
		} else if (role === 'assistant') {
			if (!reply) {
				reply = { role: 'assistant', text: '', tools: [] }
				out.push(reply)
			}
			const text = textOf(message.content)
			if (text) reply.text = reply.text ? `${reply.text}\n\n${text}` : text
			for (const call of message.tool_calls || []) {
				const tool = { id: call.id, name: call.function?.name || call.name || '', args: call.function?.arguments }
				byCallId.set(call.id, tool)
				reply.tools!.push(tool)
			}
		} else if (role === 'tool') {
			const tool = byCallId.get(message.tool_call_id)
			if (tool) tool.result = cap(textOf(message.content))
		}
	}
	for (const entry of out) if (entry.tools && !entry.tools.length) delete entry.tools
	return out
}

export default ChatServiceServer
