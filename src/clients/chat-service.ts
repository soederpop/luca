import { z } from 'zod'
import { Client } from '../client-base.js'
import type { ContainerContext } from '../container.js'
import { ClientStateSchema, ClientOptionsSchema, ClientEventsSchema } from '../schemas/base.js'
import type { RestClient } from './rest.js'
import type { WebSocketClient } from './websocket.js'
import {
	ChatToolCallSchema,
	type ChatAttachment,
	type ChatEvent,
	type ChatFailedTurn,
	type ChatQueuedMessage,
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
		chatServiceClient: typeof ChatServiceClient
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
	capabilities: z.record(z.string(), z.any()).optional().describe('What this client can do, sent with every init, e.g. { reasoning: true }. The server host reads them to decide what to send and which client to ask.'),
	socketQuery: z.record(z.string(), z.string()).optional().describe('Query parameters added to the socket URL, for a server whose authorize option reads them at the upgrade.'),
	transcriptLimit: z.number().optional().describe('Ask init for only the newest entries. Page older ones with history({ before, limit }).'),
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
	queue: z.array(z.any()).default([]).describe('Messages waiting behind the running turn, next first: { messageId, turnId, text, position }.'),
	pendingSteers: z.array(z.any()).default([]).describe('Steers the running turn accepted and the model has not seen yet: { messageId, text }.'),
	failedTurn: z.any().nullable().default(null).describe('Set when the last turn failed: { retryId, retryable, error, errorClass, messageId }. Pass retryId to retry().'),
	generation: z.number().default(0).describe('Goes up each time the session is cleared.'),
	metadata: z.record(z.string(), z.any()).default({}).describe('Public metadata the server host stored on the session.'),
	model: z.string().default(''),
	settings: z.record(z.string(), z.any()).default({}),
	tools: z.array(z.string()).default([]).describe('Every tool the session assistant has.'),
	remoteTools: z.array(z.string()).default([]).describe('Tools this client provides.'),
	usage: z.record(z.string(), z.any()).default({ prompt: 0, completion: 0, total: 0 }).describe('Token counts: session totals at the top level, plus turn, cost, contextTokens and contextWindow when the server sends them.'),
	transcript: z.array(z.any()).default([]).describe('Deprecated, use messages. The conversation as protocol version 1 entries ({ role, text, tools }), kept current from events.'),
	messages: z.array(z.any()).default([]).describe('The conversation, kept current from events. Every entry has an id and a timestamp; assistant entries have replyTo and parts (text blocks and tool calls in order).'),
	lastError: z.string().nullable().default(null),
})
export type ChatServiceClientState = z.infer<typeof ChatServiceClientStateSchema>

export const ChatServiceClientEventsSchema = ClientEventsSchema.extend({
	event: z.tuple([z.any().describe('The ChatEvent frame')]).describe('Every event frame from the open session. Each frame is also emitted under its own type (chunk, tool_start, turn_complete, ...).'),
	session: z.tuple([z.any().describe('ChatSessionSnapshot')]).describe('A session was opened or re-opened (after a reconnect).'),
	toolCall: z.tuple([z.any().describe('ChatToolCall')]).describe('The server asked this client to run one of its tools.'),
	broadcast: z.tuple([z.any().describe('The frame')]).describe('A frame the server sent to every connection, not tied to the open session (thread_deleted, thread_renamed, host events). Also emitted under its own type.'),
	disconnected: z.tuple([]).describe('The socket closed.'),
	reconnected: z.tuple([]).describe('The socket came back and the session was re-opened.'),
}).describe('chatServiceClient events')

/** A tool this client runs when the server-side assistant calls it. */
export interface ChatClientTool {
	description: string
	/** JSON Schema for the arguments (type: object). */
	parameters?: Record<string, unknown>
	timeoutMs?: number
	handler: (args: any, call: ChatToolCall) => any | Promise<any>
}

/** Answers a server ask registered with onAsk(). The return value is the reply. */
export type ChatAskHandler = (data: any, ask: { type: string; sessionId?: string }) => any | Promise<any>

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
 * const chat = container.client('chatServiceClient', { baseURL: 'http://localhost:4410', assistant: 'default' })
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
	static override shortcut = 'clients.chatServiceClient' as const
	static override stability = 'experimental' as const
	static override category = 'ai-assistants' as const
	static override stateSchema = ChatServiceClientStateSchema
	static override optionsSchema = ChatServiceClientOptionsSchema
	static override eventsSchema = ChatServiceClientEventsSchema

	static { Client.register(this, 'chatServiceClient') }

	/** Tools this client provides, by name. Survive reconnects and session switches. */
	localTools = new Map<string, ChatClientTool>()

	private _rest?: RestClient
	private _socket?: WebSocketClient
	private _waiters = new Map<string, TurnWaiter>()
	private _finished = new Map<string, { text?: string; error?: string }>()
	private _openedOnce = false
	private _askHandlers = new Map<string, ChatAskHandler>()
	/** Whether the running reply's last text block is still open. Not state: only the reducer needs it. */
	private _segmentOpen = false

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
			queue: [],
			pendingSteers: [],
			failedTurn: null,
			generation: 0,
			metadata: {},
			model: '',
			settings: {},
			tools: [],
			remoteTools: [],
			usage: { prompt: 0, completion: 0, total: 0 },
			transcript: [],
			messages: [],
			lastError: null,
		} as unknown as T
	}

	/** Server origin, defaulting to the page origin in a browser. */
	override get baseURL(): string {
		const given = this.options.baseURL
		if (given) return given.replace(/\/+$/, '')
		const origin = (globalThis as any).location?.origin
		if (origin) return origin
		throw new Error('chatServiceClient needs a baseURL outside a browser')
	}

	get basePath(): string {
		return (this.options.basePath || '/api/chat').replace(/\/+$/, '')
	}

	/** The WebSocket URL: baseURL with ws(s):// and <basePath>/ws. */
	get socketURL(): string {
		const query = Object.entries(this.options.socketQuery || {})
			.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
			.join('&')
		return `${this.baseURL.replace(/^http/, 'ws')}${this.basePath}/ws${query ? `?${query}` : ''}`
	}

	get sessionId(): string | null {
		return this.state.get('sessionId') as string | null
	}

	get isRunning(): boolean {
		return this.state.get('status') === 'running'
	}

	/** Deprecated, use messages. The conversation as protocol version 1 entries. */
	get transcript(): ChatTranscriptEntry[] {
		return (this.state.get('transcript') as ChatTranscriptEntry[]) || []
	}

	/** The conversation: entries with id, timestamp, and for replies replyTo and parts. */
	get messages(): ChatTranscriptEntry[] {
		return (this.state.get('messages') as ChatTranscriptEntry[]) || []
	}

	/** Messages waiting behind the running turn, next first. */
	get queue(): ChatQueuedMessage[] {
		return (this.state.get('queue') as ChatQueuedMessage[]) || []
	}

	/** The failed turn a retry() would run again, or null. */
	get failedTurn(): ChatFailedTurn | null {
		return (this.state.get('failedTurn') as ChatFailedTurn | null) ?? null
	}

	/** The REST side, pointed at <baseURL><basePath>. Sends the token as a Bearer header. */
	get rest(): RestClient {
		if (this._rest) return this._rest
		this._rest = (this.container as any).client('rest', { baseURL: `${this.baseURL}${this.basePath}`, json: true, cached: false }) as RestClient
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
			// container.client() caches by options: without this, two chat clients for one server would share a socket.
			cached: false,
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
		const snapshot = await this._call('init', {
			sessionId: options.sessionId,
			assistant: options.assistant,
			...(this.options.capabilities ? { capabilities: this.options.capabilities } : {}),
			...(this.options.transcriptLimit ? { transcriptLimit: this.options.transcriptLimit } : {}),
		}, 60_000)
		this._applySnapshot(snapshot)
		if (this.localTools.size) await this._syncTools()
		this.emit('session', snapshot)
		return snapshot
	}

	private _applySnapshot(s: ChatSessionSnapshot) {
		const running = s.status === 'running'
		this._segmentOpen = false
		this.state.setState({
			sessionId: s.sessionId,
			assistant: s.assistant,
			threadId: s.threadId,
			status: s.status,
			turnId: s.turnId,
			partial: '',
			queued: s.queued,
			queue: s.queue || [],
			pendingSteers: [],
			failedTurn: s.failedTurn ?? null,
			generation: s.generation ?? 0,
			metadata: s.metadata || {},
			model: s.model,
			settings: s.settings,
			tools: s.tools,
			remoteTools: s.remoteTools,
			usage: s.usage,
		} as any)
		const messages: ChatTranscriptEntry[] = [...s.transcript]
		if (running) {
			messages.push({
				...(s.assistantMessageId ? { id: s.assistantMessageId } : {}),
				...(s.messageId ? { replyTo: s.messageId } : {}),
				role: 'assistant',
				text: '',
				tools: [],
				parts: [],
			})
		}
		this._setMessages(messages)
		if (!running) return
		// Replay the running turn so far. A version 1 server sends only the text.
		const live: ChatEvent[] = s.live?.length || !s.partial
			? (s.live || [])
			: [{ type: 'chunk', sessionId: s.sessionId, turnId: s.turnId || '', text: s.partial }]
		for (const frame of live) this._reduce(frame)
	}

	/** Set the conversation, and the version 1 view of it. */
	private _setMessages(messages: ChatTranscriptEntry[], extra: Record<string, unknown> = {}) {
		this.state.setState({ ...extra, messages, transcript: messages.map(toVersion1Entry) } as any)
	}

	/**
	 * Send a user message. Resolves once the server accepted it, with the turn
	 * id. Give it a `messageId` to match the transcript entry to your own
	 * message; sending the same id twice runs one turn.
	 *
	 * @example
	 * ```typescript
	 * await chat.send('What is in this picture?', {
	 *   messageId: crypto.randomUUID(),
	 *   attachments: [{ kind: 'image', path: 'uploads/cat.png', mimeType: 'image/png' }],
	 * })
	 * ```
	 */
	async send(text: string, options: { messageId?: string; attachments?: ChatAttachment[] } = {}): Promise<{ turnId: string; queued: boolean; messageId?: string; position?: number; duplicate?: boolean }> {
		return this._call('user_message', {
			sessionId: this._requireSession(),
			text,
			messageId: options.messageId,
			...(options.attachments?.length ? { attachments: options.attachments } : {}),
		})
	}

	/** Send a user message and wait for the full answer. Rejects when the turn fails or is aborted. */
	async ask(text: string, options: { messageId?: string; attachments?: ChatAttachment[] } = {}): Promise<string> {
		const { turnId } = await this.send(text, options)
		return this._waitForTurn(turnId)
	}

	private _waitForTurn(turnId: string): Promise<string> {
		const done = this._finished.get(turnId)
		if (done) {
			this._finished.delete(turnId)
			if (done.error !== undefined) return Promise.reject(new Error(done.error))
			return Promise.resolve(done.text || '')
		}
		return new Promise<string>((resolve, reject) => this._waiters.set(turnId, { resolve, reject }))
	}

	/**
	 * Add a message to the running turn. Returns false when no turn is
	 * running. The server then sends steer_accepted, and later steered (the
	 * model saw it) or steer_dropped (the turn ended first), each with the
	 * `messageId`.
	 */
	async steer(text: string, options: { messageId?: string } = {}): Promise<boolean> {
		return (await this._call('steer', { sessionId: this._requireSession(), text, messageId: options.messageId })).accepted
	}

	/** Stop the running turn and drop queued messages. */
	async abort(): Promise<boolean> {
		return (await this._call('abort', { sessionId: this._requireSession() })).aborted
	}

	/** Remove a queued message before it starts. Returns false when it is not queued. */
	async unqueue(messageId: string): Promise<boolean> {
		return (await this._call('unqueue', { sessionId: this._requireSession(), messageId })).removed
	}

	/**
	 * Send a queued message into the running turn now. Returns "steered",
	 * "front" (it moved to the front of the queue instead), or "missing".
	 */
	async sendNow(messageId: string): Promise<'steered' | 'front' | 'missing'> {
		return (await this._call('send_now', { sessionId: this._requireSession(), messageId })).result
	}

	/**
	 * Run the failed turn again and wait for the answer. Pass the retryId from
	 * `state.failedTurn` so a stale retry is rejected.
	 *
	 * @example
	 * ```typescript
	 * if (chat.failedTurn?.retryable) await chat.retry(chat.failedTurn.retryId)
	 * ```
	 */
	async retry(retryId?: string): Promise<string> {
		const { turnId } = await this._call('retry_turn', { sessionId: this._requireSession(), retryId })
		return this._waitForTurn(turnId)
	}

	/** Change model, provider, reasoning effort, sampling or host settings (extra) for this session. Null restores the default. */
	async setSettings(settings: ChatSettings): Promise<ChatSettings> {
		return this._call('set_settings', { sessionId: this._requireSession(), settings })
	}

	/**
	 * Read the session transcript from the server. With no options it reads
	 * the whole transcript and replaces `state.messages`. With `before` or
	 * `limit` it returns one page (at most 100 entries, oldest first) and
	 * leaves state alone.
	 *
	 * @example
	 * ```typescript
	 * const older = await chat.history({ before: chat.messages[0].id, limit: 50 })
	 * ```
	 */
	async history(options: { before?: string; limit?: number } = {}): Promise<ChatTranscriptEntry[]> {
		const paged = options.before !== undefined || options.limit !== undefined
		const { transcript } = await this._call('history', { sessionId: this._requireSession(), ...options })
		if (!paged) this._setMessages(transcript)
		return transcript
	}

	/** One page of the transcript plus whether older entries exist. */
	async historyPage(options: { before?: string; limit?: number } = {}): Promise<{ transcript: ChatTranscriptEntry[]; hasMore: boolean; total?: number }> {
		const page = await this._call('history', { sessionId: this._requireSession(), limit: 50, ...options })
		return { transcript: page.transcript, hasMore: !!page.hasMore, total: page.total }
	}

	/** Delete a persisted thread on the server. Default: the open session's thread. */
	async deleteThread(sessionId?: string, assistant?: string): Promise<boolean> {
		return (await this._call('delete_thread', { sessionId: sessionId || this._requireSession(), assistant })).deleted
	}

	/** Give a persisted thread a title. Default: the open session's thread. */
	async renameThread(title: string, sessionId?: string, assistant?: string): Promise<boolean> {
		return (await this._call('rename_thread', { sessionId: sessionId || this._requireSession(), assistant, title })).renamed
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
		this.state.setState({ sessionId: null, threadId: null, status: 'idle', transcript: [], messages: [], queue: [], queued: 0, pendingSteers: [], failedTurn: null, remoteTools: [] } as any)
	}

	// ── REST ──

	/** Persisted threads, newest first. Pass a thread's sessionId to openSession() to resume it. */
	async threads(assistant?: string, options: { metadata?: Record<string, unknown> } = {}): Promise<ChatThreadSummary[]> {
		const res = await this.rest.get('/threads', {
			...(assistant ? { assistant } : {}),
			...(options.metadata ? { metadata: JSON.stringify(options.metadata) } : {}),
		})
		if (res?.error) throw new Error(res.error)
		return res.threads
	}

	/** Assistant names the server can open. */
	async assistants(): Promise<{ assistants: string[]; defaultAssistant: string | null }> {
		const res = await this.rest.get('/assistants')
		if (res?.error) throw new Error(res.error)
		return res
	}

	/** What the server is: protocol version, isolation mode, the assistants it offers and its default. */
	async info(): Promise<{ protocolVersion: number; isolation: string; assistants: string[]; allowList: string[] | null; defaultAssistant: string | null; auth: boolean; wsPath: string }> {
		const res = await this.rest.get('/info')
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

	// ── Asks and one-way frames ──

	/**
	 * Answer an ask the server host sends with `askClient(session, type,
	 * data)`. The handler's return value is the reply; a throw is sent back
	 * as an error.
	 *
	 * @example
	 * ```typescript
	 * chat.onAsk('approval.request', async ({ action }) => ({ approved: await confirmWithUser(action) }))
	 * ```
	 */
	onAsk(type: string, handler: ChatAskHandler): this {
		this._askHandlers.set(type, handler)
		return this
	}

	/**
	 * Send a one-way frame, for a type the server host registered with
	 * `handleEvent(type, fn)`. Nothing comes back.
	 *
	 * @example
	 * ```typescript
	 * await chat.sendEvent('typing', { sessionId: chat.sessionId })
	 * ```
	 */
	async sendEvent(type: string, data: Record<string, unknown> = {}): Promise<void> {
		await this.socket.send({ type, data })
	}

	private async _answerAsk(msg: any, handler: ChatAskHandler) {
		const reply = (body: Record<string, unknown>) => this.socket.send({ replyTo: msg.requestId, ...body })
		try {
			const result = await handler(msg.data ?? {}, { type: msg.type, sessionId: msg.data?.sessionId })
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
		if (msg.type && msg.requestId) {
			const handler = this._askHandlers.get(msg.type)
			if (handler) void this._answerAsk(msg, handler)
			else void this.socket.send({ replyTo: msg.requestId, error: `This client does not answer "${msg.type}"` })
			return
		}
		if (!msg.type) return
		const global = msg.type === 'thread_deleted' || msg.type === 'thread_renamed'
		if (msg.sessionId === undefined || (global && msg.sessionId !== this.sessionId)) {
			// Not tied to the open session: a frame the server sent to every connection.
			this.emit('broadcast', msg)
			this.emit(msg.type, msg)
			return
		}
		if (msg.sessionId !== this.sessionId) return
		this._reduce(msg as ChatEvent)
		this.emit('event', msg)
		this.emit(msg.type, msg)
	}

	/** Keep state in step with the event stream. */
	private _reduce(event: ChatEvent) {
		const messages = [...this.messages]
		/** The reply being written: the last entry, copied so state changes are seen. */
		const reply = () => {
			const last = messages[messages.length - 1]
			if (last?.role === 'assistant') {
				return (messages[messages.length - 1] = { ...last, tools: [...(last.tools || [])], parts: [...(last.parts || [])] })
			}
			const fresh: ChatTranscriptEntry = { role: 'assistant', text: '', tools: [], parts: [] }
			messages.push(fresh)
			return fresh
		}

		switch (event.type) {
			case 'turn_start': {
				const known = event.messageId ? messages.some((entry) => entry.role === 'user' && entry.id === event.messageId) : false
				// A retry writes its reply where the failed one stood.
				if (event.retry) while (messages.length && messages[messages.length - 1]!.role === 'assistant') messages.pop()
				if (!event.retry && !known) {
					messages.push({
						...(event.messageId ? { id: event.messageId } : {}),
						...(event.timestamp ? { timestamp: event.timestamp } : {}),
						role: 'user',
						text: event.text,
						...(event.source === 'server' ? { kind: 'server' as const } : {}),
						...(event.from ? { from: event.from } : {}),
						...(event.attachments?.length ? { attachments: event.attachments } : {}),
					})
				}
				messages.push({
					...(event.assistantMessageId ? { id: event.assistantMessageId } : {}),
					...(event.messageId ? { replyTo: event.messageId } : {}),
					role: 'assistant',
					text: '',
					tools: [],
					parts: [],
				})
				this._segmentOpen = false
				const queue = this.queue.filter((entry) => entry.messageId !== event.messageId)
				this._setMessages(messages, { status: 'running', turnId: event.turnId, partial: '', failedTurn: null, queue, queued: queue.length })
				return
			}
			case 'chunk': {
				const partial = (this.state.get('partial') as string) + event.text
				const entry = reply()
				entry.text += event.text
				const last = entry.parts![entry.parts!.length - 1]
				if (this._segmentOpen && last?.type === 'text') entry.parts![entry.parts!.length - 1] = { type: 'text', text: last.text + event.text }
				else entry.parts!.push({ type: 'text', text: event.text })
				this._segmentOpen = true
				this._setMessages(messages, { partial })
				return
			}
			case 'segment_end':
				this._segmentOpen = false
				return
			case 'tool_start': {
				const entry = reply()
				entry.tools!.push({ id: event.id, name: event.name, args: JSON.stringify(event.args ?? {}) })
				entry.parts!.push({ type: 'tool', id: event.id })
				this._segmentOpen = false
				this._setMessages(messages)
				return
			}
			case 'tool_end': {
				const entry = reply()
				entry.tools = entry.tools!.map((t) => (t.id === event.id ? { ...t, result: event.result, ok: event.ok } : t))
				this._setMessages(messages)
				return
			}
			case 'steer_accepted': {
				const queue = this.queue.filter((entry) => entry.messageId !== event.messageId)
				this.state.setState({
					pendingSteers: [...((this.state.get('pendingSteers') as any[]) || []), { messageId: event.messageId, text: event.text }],
					queue,
					queued: queue.length,
				} as any)
				return
			}
			case 'steer_dropped':
				this.state.set('pendingSteers', ((this.state.get('pendingSteers') as any[]) || []).filter((steer) => steer.messageId !== event.messageId) as any)
				return
			case 'steered': {
				// The steer is a user message now, and what the model writes next is a new reply.
				const current = messages[messages.length - 1]
				const replyId = current?.role === 'assistant' ? current.id : undefined
				const replyTo = current?.role === 'assistant' ? current.replyTo : undefined
				if (current?.role === 'assistant' && replyId) {
					const earlier = messages.filter((entry) => entry.id?.startsWith(`${replyId}:pre`)).length
					messages[messages.length - 1] = { ...current, id: `${replyId}:pre${earlier}` }
				}
				messages.push({
					...(event.messageId ? { id: event.messageId } : {}),
					timestamp: new Date().toISOString(),
					role: 'user',
					text: event.text,
					kind: 'steer',
				})
				messages.push({
					...(replyId ? { id: replyId } : {}),
					...(replyTo ? { replyTo } : {}),
					role: 'assistant',
					text: '',
					tools: [],
					parts: [],
				})
				this._segmentOpen = false
				this._setMessages(messages, {
					partial: '',
					pendingSteers: ((this.state.get('pendingSteers') as any[]) || []).filter((steer) => steer.messageId !== event.messageId),
				})
				return
			}
			case 'turn_complete': {
				const entry = reply()
				entry.text = event.text
				if (event.timestamp) entry.timestamp = event.timestamp
				if (!entry.parts!.some((part) => part.type === 'text') && event.text) entry.parts!.push({ type: 'text', text: event.text })
				this._segmentOpen = false
				this._setMessages(messages, { status: 'idle', turnId: null, partial: '', usage: event.usage, failedTurn: null, pendingSteers: [] })
				this._settle(event.turnId, { text: event.text })
				return
			}
			case 'turn_failed': {
				this._segmentOpen = false
				const failedTurn = event.aborted || !event.retryId ? null : {
					retryId: event.retryId,
					turnId: event.turnId,
					messageId: event.messageId || '',
					error: event.error,
					errorClass: event.errorClass || 'Error',
					retryable: !!event.retryable,
					at: event.timestamp || new Date().toISOString(),
				}
				// A reply that never got a word or a tool call is not in the server's history either.
				const last = messages[messages.length - 1]
				if (last?.role === 'assistant' && !last.text && !last.tools?.length) messages.pop()
				this._setMessages(messages, { status: 'idle', turnId: null, partial: '', lastError: event.error, failedTurn, pendingSteers: [] })
				this._settle(event.turnId, { error: event.error })
				return
			}
			case 'message_queued': {
				const rest = this.queue.filter((entry) => entry.messageId !== event.messageId)
				const item = { messageId: event.messageId, turnId: event.turnId || '', text: event.text, position: event.position, ...(event.attachments?.length ? { attachments: event.attachments } : {}) }
				rest.splice(Math.max(0, Math.min(rest.length, event.position - 1)), 0, item)
				const queue = rest.map((entry, index) => ({ ...entry, position: index + 1 }))
				this.state.setState({ queue, queued: queue.length } as any)
				return
			}
			case 'message_dequeued': {
				const queue = this.queue.filter((entry) => entry.messageId !== event.messageId).map((entry, index) => ({ ...entry, position: index + 1 }))
				this.state.setState({ queue, queued: queue.length } as any)
				return
			}
			case 'settings_updated':
				this.state.setState({ settings: event.settings, model: event.model } as any)
				return
			case 'tools_changed':
				this.state.set('tools', event.tools as any)
				return
			case 'session_cleared':
				this._segmentOpen = false
				this.state.setState({
					transcript: [],
					messages: [],
					partial: '',
					queue: [],
					queued: 0,
					pendingSteers: [],
					failedTurn: null,
					...(event.generation !== undefined ? { generation: event.generation } : {}),
				} as any)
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

/** The protocol version 1 shape of a transcript entry: role, text, and for replies the tool calls. */
function toVersion1Entry(entry: ChatTranscriptEntry): ChatTranscriptEntry {
	if (entry.role === 'user') return { role: 'user', text: entry.text }
	return {
		role: 'assistant',
		text: entry.text,
		...(entry.tools ? { tools: entry.tools.map((tool) => ({ id: tool.id, name: tool.name, args: tool.args, ...(tool.result !== undefined ? { result: tool.result } : {}) })) } : {}),
	}
}

export default ChatServiceClient
