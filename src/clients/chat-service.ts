import { z } from 'zod'
import { Client } from '../client-base.js'
import type { ContainerContext } from '../container.js'
import { ClientStateSchema, ClientOptionsSchema, ClientEventsSchema } from '../schemas/base.js'
import type { RestClient } from './rest.js'
import type { WebSocketClient } from './websocket.js'
import {
	ChatToolCallSchema,
	type ChatEvent,
	type ChatRemoteTool,
	type ChatRequestInput,
	type ChatRequestOutput,
	type ChatRequestType,
	type ChatSessionSnapshot,
	type ChatSettings,
	type ChatThreadSummary,
	type ChatToolCall,
	type ChatTranscriptEntry,
} from '../schemas/chat-service.js'

declare module '../client' {
	interface AvailableClients {
		chatService: typeof ChatServiceClient
	}
}

export const ChatServiceClientOptionsSchema = ClientOptionsSchema.extend({
	baseURL: z.string().optional().describe('The chat server origin, e.g. "http://localhost:4410". In a browser, defaults to the page origin.'),
	basePath: z.string().optional().describe('REST prefix the server uses. Default "/api/chat". The socket connects to <basePath>/ws.'),
	token: z.string().optional().describe('Server token. Sent as a Bearer header on REST calls and as an auth request on the socket.'),
	assistant: z.string().optional().describe('Assistant to open on connect(). Omit to use the server default.'),
	sessionId: z.string().optional().describe('Session to resume on connect(). Omit to start a new one.'),
	autoOpen: z.boolean().optional().describe('Open a session on connect(). Default true.'),
	reconnect: z.boolean().optional().describe('Reconnect the socket after a drop, then re-open the session and re-register tools. Default true.'),
	requestTimeoutMs: z.number().optional().describe('How long a request waits for the server reply. Default 30000.'),
})
export type ChatServiceClientOptions = z.infer<typeof ChatServiceClientOptionsSchema>

export const ChatServiceClientStateSchema = ClientStateSchema.extend({
	authenticated: z.boolean().default(false).describe('The server accepted this socket (always true when the server has no token).'),
	sessionId: z.string().nullable().default(null).describe('The open session.'),
	assistant: z.string().nullable().default(null),
	threadId: z.string().nullable().default(null),
	status: z.enum(['idle', 'running']).default('idle').describe('running = a turn is in progress on the server.'),
	turnId: z.string().nullable().default(null),
	partial: z.string().default('').describe('Text streamed so far by the running turn.'),
	queued: z.number().default(0),
	model: z.string().default(''),
	settings: z.record(z.string(), z.any()).default({}),
	tools: z.array(z.string()).default([]).describe('Every tool the session assistant has.'),
	remoteTools: z.array(z.string()).default([]).describe('Tools this client provides.'),
	usage: z.object({ prompt: z.number(), completion: z.number(), total: z.number() }).default({ prompt: 0, completion: 0, total: 0 }),
	transcript: z.array(z.any()).default([]).describe('The conversation, kept current from events.'),
	lastError: z.string().nullable().default(null),
})
export type ChatServiceClientState = z.infer<typeof ChatServiceClientStateSchema>

export const ChatServiceClientEventsSchema = ClientEventsSchema.extend({
	event: z.tuple([z.any().describe('The ChatEvent frame')]).describe('Every event frame from the open session. Each frame is also emitted under its own type (chunk, tool_start, turn_complete, ...).'),
	session: z.tuple([z.any().describe('ChatSessionSnapshot')]).describe('A session was opened or re-opened (after a reconnect).'),
	toolCall: z.tuple([z.any().describe('ChatToolCall')]).describe('The server asked this client to run one of its tools.'),
	disconnected: z.tuple([]).describe('The socket closed.'),
	reconnected: z.tuple([]).describe('The socket came back and the session was re-opened.'),
}).describe('chatService client events')

/** A tool this client runs when the server-side assistant calls it. */
export interface ChatClientTool {
	description: string
	/** JSON Schema for the arguments (type: object). */
	parameters?: Record<string, unknown>
	timeoutMs?: number
	handler: (args: any, call: ChatToolCall) => any | Promise<any>
}

type TurnWaiter = { resolve: (text: string) => void; reject: (err: Error) => void }

/**
 * Client for the `chatService` server. Works in node and the browser.
 *
 * It composes a `rest` client (thread lists, transcripts) and a `websocket`
 * client (the live session), and gives one interface over both: open a
 * session, send messages, watch the turn stream in `state` and events, and
 * provide tools that run here when the server-side assistant calls them.
 *
 * `state` always mirrors the open session (status, partial text, transcript,
 * usage, tools), so a UI can render from `state.observe()` alone.
 *
 * @extends Client
 *
 * @example
 * ```typescript
 * const chat = container.client('chatService', { baseURL: 'http://localhost:4410', assistant: 'default' })
 * await chat.connect()
 *
 * chat.registerTool('pageTitle', {
 *   description: 'Read the title of the page the user is looking at',
 *   handler: () => ({ title: document.title }),
 * })
 *
 * chat.on('chunk', (e) => process.stdout.write(e.text))
 * const answer = await chat.ask('What page am I on?')
 * ```
 */
export class ChatServiceClient<
	T extends ChatServiceClientState = ChatServiceClientState,
	K extends ChatServiceClientOptions = ChatServiceClientOptions,
> extends Client<T, K> {
	static override shortcut = 'clients.chatService' as const
	static override stability = 'experimental' as const
	static override category = 'ai-assistants' as const
	static override stateSchema = ChatServiceClientStateSchema
	static override optionsSchema = ChatServiceClientOptionsSchema
	static override eventsSchema = ChatServiceClientEventsSchema

	static { Client.register(this, 'chatService') }

	/** Tools this client provides, by name. Survive reconnects and session switches. */
	localTools = new Map<string, ChatClientTool>()

	private _rest?: RestClient
	private _socket?: WebSocketClient
	private _waiters = new Map<string, TurnWaiter>()
	private _finished = new Map<string, { text?: string; error?: string }>()
	private _openedOnce = false

	constructor(options?: K, context?: ContainerContext) {
		super(options, context)
	}

	override get initialState(): T {
		return {
			connected: false,
			authenticated: false,
			sessionId: null,
			assistant: null,
			threadId: null,
			status: 'idle',
			turnId: null,
			partial: '',
			queued: 0,
			model: '',
			settings: {},
			tools: [],
			remoteTools: [],
			usage: { prompt: 0, completion: 0, total: 0 },
			transcript: [],
			lastError: null,
		} as unknown as T
	}

	/** Server origin, defaulting to the page origin in a browser. */
	override get baseURL(): string {
		const given = this.options.baseURL
		if (given) return given.replace(/\/+$/, '')
		const origin = (globalThis as any).location?.origin
		if (origin) return origin
		throw new Error('chatService client needs a baseURL outside a browser')
	}

	get basePath(): string {
		return (this.options.basePath || '/api/chat').replace(/\/+$/, '')
	}

	/** The WebSocket URL: baseURL with ws(s):// and <basePath>/ws. */
	get socketURL(): string {
		return `${this.baseURL.replace(/^http/, 'ws')}${this.basePath}/ws`
	}

	get sessionId(): string | null {
		return this.state.get('sessionId') as string | null
	}

	get isRunning(): boolean {
		return this.state.get('status') === 'running'
	}

	get transcript(): ChatTranscriptEntry[] {
		return (this.state.get('transcript') as ChatTranscriptEntry[]) || []
	}

	/** The REST side, pointed at <baseURL><basePath>. Sends the token as a Bearer header. */
	get rest(): RestClient {
		if (this._rest) return this._rest
		this._rest = (this.container as any).client('rest', { baseURL: `${this.baseURL}${this.basePath}`, json: true }) as RestClient
		if (this.options.token) {
			this._rest.axios.defaults.headers.common.Authorization = `Bearer ${this.options.token}`
		}
		return this._rest
	}

	/** The WebSocket side. Requests use its ask/reply envelope. */
	get socket(): WebSocketClient {
		if (this._socket) return this._socket
		const socket = (this.container as any).client('websocket', {
			baseURL: this.socketURL,
			reconnect: this.options.reconnect !== false,
		}) as WebSocketClient
		socket.on('message', (msg: any) => this._onFrame(msg))
		socket.on('close', () => {
			this.state.set('connected', false)
			this.state.set('authenticated', false)
			this.emit('disconnected')
		})
		socket.on('open', () => {
			if (!this._openedOnce) return
			this._resume().catch((err) => this.state.set('lastError', err?.message || String(err)))
		})
		this._socket = socket
		return socket
	}

	/**
	 * Open the socket, authenticate, and (unless autoOpen is false) open the
	 * session named in the options, or a new one.
	 */
	override async connect(): Promise<this> {
		if (this.isConnected) return this
		await this.socket.connect()
		this.state.set('connected', true)
		await this._handshake()
		this._openedOnce = true
		return this
	}

	private async _handshake() {
		if (this.options.token) await this.authenticate(this.options.token)
		else this.state.set('authenticated', true)
		if (this.options.autoOpen !== false) {
			await this.openSession({ sessionId: this.sessionId || this.options.sessionId, assistant: this.options.assistant })
		}
	}

	/** After a reconnect: re-auth, re-open the session, re-register tools. */
	private async _resume() {
		this.state.set('connected', true)
		if (this.options.token) await this.authenticate(this.options.token)
		else this.state.set('authenticated', true)
		if (this.sessionId) await this.openSession({ sessionId: this.sessionId, assistant: (this.state.get('assistant') as string) || undefined })
		this.emit('reconnected')
	}

	/** Prove the token to the server. connect() does this for you when the token option is set. */
	async authenticate(token: string): Promise<this> {
		await this.request('auth', { token })
		this.state.set('authenticated', true)
		return this
	}

	/** Close the socket. Pending ask() calls reject. */
	async disconnect(): Promise<this> {
		this._openedOnce = false
		await this._socket?.disconnect()
		this.state.set('connected', false)
		for (const waiter of this._waiters.values()) waiter.reject(new Error('Disconnected'))
		this._waiters.clear()
		return this
	}

	/** Send any request type, including ones a server added with handle(). */
	async request<R = any>(type: string, data: any = {}, timeout?: number): Promise<R> {
		return this.socket.ask<R>(type, data, timeout ?? this.options.requestTimeoutMs ?? 30_000)
	}

	private async _call<T extends ChatRequestType>(type: T, data: ChatRequestInput<T>, timeout?: number): Promise<ChatRequestOutput<T>> {
		return this.request(type, data, timeout)
	}

	private _requireSession(): string {
		const id = this.sessionId
		if (!id) throw new Error('No session is open. Call openSession() first.')
		return id
	}

	/**
	 * Open or resume a session and make it this client's current one. Tools
	 * registered with registerTool() are mounted on it.
	 */
	async openSession(options: { sessionId?: string; assistant?: string } = {}): Promise<ChatSessionSnapshot> {
		// A session start can take a while (assistant start, history load).
		const snapshot = await this._call('init', { sessionId: options.sessionId, assistant: options.assistant }, 60_000)
		this._applySnapshot(snapshot)
		if (this.localTools.size) await this._syncTools()
		this.emit('session', snapshot)
		return snapshot
	}

	private _applySnapshot(s: ChatSessionSnapshot) {
		this.state.setState({
			sessionId: s.sessionId,
			assistant: s.assistant,
			threadId: s.threadId,
			status: s.status,
			turnId: s.turnId,
			partial: s.partial,
			queued: s.queued,
			model: s.model,
			settings: s.settings,
			tools: s.tools,
			remoteTools: s.remoteTools,
			usage: s.usage,
			transcript: s.status === 'running'
				? [...s.transcript, { role: 'assistant', text: s.partial, tools: [] }]
				: s.transcript,
		} as any)
	}

	/** Send a user message. Resolves once the server accepted it, with the turn id. */
	async send(text: string, options: { messageId?: string } = {}): Promise<{ turnId: string; queued: boolean }> {
		return this._call('user_message', { sessionId: this._requireSession(), text, messageId: options.messageId })
	}

	/** Send a user message and wait for the full answer. Rejects when the turn fails or is aborted. */
	async ask(text: string): Promise<string> {
		const { turnId } = await this.send(text)
		const done = this._finished.get(turnId)
		if (done) {
			this._finished.delete(turnId)
			if (done.error !== undefined) throw new Error(done.error)
			return done.text || ''
		}
		return new Promise<string>((resolve, reject) => this._waiters.set(turnId, { resolve, reject }))
	}

	/** Add a message to the running turn. Returns false when no turn is running. */
	async steer(text: string): Promise<boolean> {
		return (await this._call('steer', { sessionId: this._requireSession(), text })).accepted
	}

	/** Stop the running turn and drop queued messages. */
	async abort(): Promise<boolean> {
		return (await this._call('abort', { sessionId: this._requireSession() })).aborted
	}

	/** Change model, provider or reasoning effort for this session. Null restores the default. */
	async setSettings(settings: ChatSettings): Promise<ChatSettings> {
		return this._call('set_settings', { sessionId: this._requireSession(), settings })
	}

	/** Re-read the session transcript from the server. */
	async history(): Promise<ChatTranscriptEntry[]> {
		const { transcript } = await this._call('history', { sessionId: this._requireSession() })
		this.state.set('transcript', transcript as any)
		return transcript
	}

	/** Erase the session conversation on the server. */
	async clear(): Promise<void> {
		await this._call('clear_session', { sessionId: this._requireSession() })
	}

	/** Leave the session: the server drops this client's tools from it. */
	async closeSession(): Promise<void> {
		const id = this.sessionId
		if (!id) return
		await this._call('close', { sessionId: id })
		this.state.setState({ sessionId: null, threadId: null, status: 'idle', transcript: [], remoteTools: [] } as any)
	}

	// ── REST ──

	/** Persisted threads, newest first. Pass a thread's sessionId to openSession() to resume it. */
	async threads(assistant?: string): Promise<ChatThreadSummary[]> {
		const res = await this.rest.get('/threads', assistant ? { assistant } : {})
		if (res?.error) throw new Error(res.error)
		return res.threads
	}

	/** Assistant names the server can open. */
	async assistants(): Promise<{ assistants: string[]; defaultAssistant: string | null }> {
		const res = await this.rest.get('/assistants')
		if (res?.error) throw new Error(res.error)
		return res
	}

	/** The protocol as JSON Schema, straight from the server. */
	async protocol(): Promise<any> {
		return this.rest.get('/protocol')
	}

	// ── Client tools ──

	/**
	 * Provide a tool that runs in this client. The server-side assistant sees
	 * it like any other tool; each call comes here, and the handler's return
	 * value goes back to the model. Registers on the open session right away,
	 * and on every session opened later.
	 *
	 * @example
	 * ```typescript
	 * chat.registerTool('readSelection', {
	 *   description: 'Read the text the user has selected on the page',
	 *   handler: () => ({ text: String(window.getSelection()) }),
	 * })
	 * ```
	 */
	async registerTool(name: string, tool: ChatClientTool): Promise<this> {
		this.localTools.set(name, tool)
		if (this.sessionId && this.isConnected) await this._syncTools([name])
		return this
	}

	/** Stop providing a tool. */
	async unregisterTool(name: string): Promise<this> {
		this.localTools.delete(name)
		if (this.sessionId && this.isConnected) {
			const { tools } = await this._call('unregister_tools', { sessionId: this.sessionId, names: [name] })
			this.state.set('remoteTools', tools as any)
		}
		return this
	}

	private async _syncTools(names?: string[]) {
		const list: ChatRemoteTool[] = [...this.localTools.entries()]
			.filter(([name]) => !names || names.includes(name))
			.map(([name, tool]) => ({
				name,
				description: tool.description,
				parameters: tool.parameters || { type: 'object', properties: {} },
				timeoutMs: tool.timeoutMs,
			}))
		if (!list.length) return
		const { tools } = await this._call('register_tools', { sessionId: this._requireSession(), tools: list })
		this.state.set('remoteTools', tools as any)
	}

	private async _runTool(msg: any) {
		const parsed = ChatToolCallSchema.safeParse(msg.data)
		const reply = (body: Record<string, unknown>) => this.socket.send({ replyTo: msg.requestId, ...body })
		if (!parsed.success) return reply({ error: `Bad tool_call: ${parsed.error.message}` })
		const call = parsed.data
		const tool = this.localTools.get(call.name)
		if (!tool) return reply({ error: `This client has no tool named "${call.name}"` })
		this.emit('toolCall', call)
		try {
			const result = await tool.handler(call.args, call)
			await reply({ data: result === undefined ? null : result })
		} catch (err: any) {
			await reply({ error: err?.message || String(err) })
		}
	}

	// ── Events ──

	private _onFrame(msg: any) {
		if (!msg || typeof msg !== 'object') return
		if (msg.type === 'tool_call' && msg.requestId) {
			if (msg.data?.sessionId === this.sessionId) void this._runTool(msg)
			return
		}
		if (!msg.type || msg.sessionId !== this.sessionId) return
		this._reduce(msg as ChatEvent)
		this.emit('event', msg)
		this.emit(msg.type, msg)
	}

	/** Keep state in step with the event stream. */
	private _reduce(event: ChatEvent) {
		const transcript = [...this.transcript]
		const reply = () => {
			const last = transcript[transcript.length - 1]
			if (last?.role === 'assistant') return (transcript[transcript.length - 1] = { ...last, tools: [...(last.tools || [])] })
			const fresh: ChatTranscriptEntry = { role: 'assistant', text: '', tools: [] }
			transcript.push(fresh)
			return fresh
		}

		switch (event.type) {
			case 'turn_start':
				transcript.push({ role: 'user', text: event.text }, { role: 'assistant', text: '', tools: [] })
				this.state.setState({ status: 'running', turnId: event.turnId, partial: '', transcript } as any)
				return
			case 'chunk': {
				const partial = (this.state.get('partial') as string) + event.text
				reply().text = partial
				this.state.setState({ partial, transcript } as any)
				return
			}
			case 'tool_start':
				reply().tools!.push({ id: event.id, name: event.name, args: JSON.stringify(event.args ?? {}) })
				this.state.set('transcript', transcript as any)
				return
			case 'tool_end': {
				const entry = reply()
				entry.tools = entry.tools!.map((t) => (t.id === event.id ? { ...t, result: event.result } : t))
				this.state.set('transcript', transcript as any)
				return
			}
			case 'turn_complete': {
				reply().text = event.text
				this.state.setState({ status: 'idle', turnId: null, partial: '', usage: event.usage, transcript } as any)
				this._settle(event.turnId, { text: event.text })
				return
			}
			case 'turn_failed':
				this.state.setState({ status: 'idle', turnId: null, partial: '', lastError: event.error } as any)
				this._settle(event.turnId, { error: event.error })
				return
			case 'settings_updated':
				this.state.setState({ settings: event.settings, model: event.model } as any)
				return
			case 'tools_changed':
				this.state.set('tools', event.tools as any)
				return
			case 'session_cleared':
				this.state.setState({ transcript: [], partial: '' } as any)
				return
		}
	}

	private _settle(turnId: string, outcome: { text?: string; error?: string }) {
		const waiter = this._waiters.get(turnId)
		if (!waiter) {
			// The turn finished before send() resolved; ask() picks it up from here.
			this._finished.set(turnId, outcome)
			if (this._finished.size > 50) this._finished.delete(this._finished.keys().next().value!)
			return
		}
		this._waiters.delete(turnId)
		if (outcome.error !== undefined) waiter.reject(new Error(outcome.error))
		else waiter.resolve(outcome.text || '')
	}
}

export default ChatServiceClient
