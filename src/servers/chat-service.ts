import { z } from 'zod'
import { ServerStateSchema, ServerOptionsSchema, ServerEventsSchema } from '../schemas/base.js'
import { type StartOptions, Server } from '../server.js'
import type { ExpressServer } from './express.js'
import type { WebsocketServer } from './socket.js'
import { chatUiPath, mountChatUi } from './chat-service/ui.js'
import {
	CHAT_EVENT_TYPES,
	CHAT_PROTOCOL_VERSION,
	CHAT_SAMPLING_KEYS,
	ChatRequestSchemas,
	ChatSettingsSchema,
	chatProtocolJSONSchema,
	type ChatAttachment,
	type ChatCustomEvent,
	type ChatEvent,
	type ChatFailedTurn,
	type ChatLiveEvent,
	type ChatQueuedMessage,
	type ChatRemoteTool,
	type ChatRequestType,
	type ChatSessionSnapshot,
	type ChatSettings,
	type ChatThreadSummary,
	type ChatTokenUsage,
	type ChatTranscriptEntry,
} from '../schemas/chat-service.js'
import {
	assistantContextWindow,
	assistantCost,
	assistantEstimatedContext,
	assistantHasTool,
	assistantModel,
	assistantProvider,
	assistantTokens,
	assistantToolNames,
	conversationValue,
	removeInterceptor,
	setAssistantReasoningEffort,
	setConversationValue,
	type ChatAssistant,
	pushAssistantMessage,
	type ChatInterceptPoint,
	type ChatTokenCounts,
} from './chat-service/assistant.js'
import {
	RESULT_PREVIEW_LIMIT,
	applyMessageIdentity,
	capValue,
	chatEntriesFromMessages,
	chatTranscriptFromMessages,
	looksLikeToolError,
	pageTranscript,
	promptWithAttachments,
	steerText,
	type ChatMessageMeta,
} from './chat-service/transcript.js'

export { chatTranscriptFromMessages, chatEntriesFromMessages } from './chat-service/transcript.js'
export type { ChatMessageMeta } from './chat-service/transcript.js'
export type { ChatAssistant, ChatAssistantFailedTurn, ChatInterceptPoint } from './chat-service/assistant.js'
export { pushAssistantMessage } from './chat-service/assistant.js'

declare module '../server' {
	interface AvailableServers {
		chatService: typeof ChatServiceServer
	}
}

/** Thread metadata keys the chat service and the conversation own. A host cannot set them through session.setMetadata(). */
const RESERVED_METADATA_KEYS = new Set([
	'chatMessages',
	'chatSettings',
	'failedChatTurn',
	'lastContextTokens',
	'failedTurn',
	'lastResponseId',
	'lastResponseMessageCount',
	'lastProviderData',
])

/** How many accepted message ids a session remembers, to recognise a message sent twice. */
const RECEIPT_LIMIT = 500

/** How long clearSession and deleteThread wait for an aborted turn to stop. */
const SETTLE_WAIT_MS = 5000

export const ChatServiceOptionsSchema = ServerOptionsSchema.extend({
	basePath: z.string().default('/api/chat').describe('URL prefix for the REST routes. The WebSocket listens at <basePath>/ws.'),
	defaultAssistant: z.string().optional().describe('Assistant an init without an assistant name opens. Default: the first entry of the assistants option, or the first one assistantsManager discovered.'),
	assistants: z.array(z.string()).optional().describe('Allow-list of assistant names. When set, only these can be opened, and the assistants route and thread lists show only these. Default: every assistant assistantsManager discovered.'),
	isolation: z.enum(['inline', 'process']).default('inline').describe('Where each session assistant runs. "inline" runs it in this process. "process" asks assistantsManager.create() for an assistant that runs in a child process.'),
	isolationOptions: z.record(z.string(), z.any()).optional().describe('Process settings for isolation "process", passed to assistantsManager.create(): hangTimeoutMs (kill a child that is silent this long while a turn runs, default 30000), idleStopMs (stop the child of a chat that has done nothing this long, also while clients have it open; the next message starts it again; default off), spawnTimeoutMs, heartbeatIntervalMs, bridgeTimeoutMs, stopTimeoutMs, forwardOutput, muteEvents, launcher, env. Ignored for "inline".'),
	token: z.string().optional().describe('Shared secret. When set, REST calls need "Authorization: Bearer <token>" and each socket must send an auth request before anything else.'),
	authorize: z.any().optional().describe('Function (req) => boolean | Promise<boolean>. Checked at the WebSocket upgrade and on the REST routes. A socket it accepted does not need the auth request.'),
	noServer: z.boolean().optional().describe('Do not listen for WebSocket upgrades. The host routes them itself and passes each one to handleUpgrade(req, socket, head).'),
	cors: z.boolean().optional().describe('Enable CORS on the REST routes, for browser apps served from another origin.'),
	toolTimeoutMs: z.number().default(120_000).describe('How long a client tool call may take before the model gets a timeout error.'),
	assistantOptions: z.record(z.string(), z.any()).optional().describe('Extra options passed to assistantsManager.create() for every session assistant.'),
	createAssistant: z.any().optional().describe('Function (name, sessionId, manager, isolation) => assistant. Builds the assistant for a new session, so a host can pass a model or a display name per session. The fourth argument is this server\'s isolation and isolationOptions as one object ({ isolation: "process", hangTimeoutMs, ... } or { isolation: "inline" }), ready to spread into manager.create(). May return a promise. Default: assistantsManager.create(name, ...).'),
	threadId: z.any().optional().describe('Function (assistantName, sessionId) => string. The conversationHistory thread a session persists to. Default: the assistant thread prefix plus the session id.'),
	sessionIdFromThread: z.any().optional().describe('Function (threadId) => sessionId | { assistant, sessionId } | null. The inverse of threadId, used to list threads. Return null for a thread that is not a chat session. Required when threadId is set.'),
	resolveAttachment: z.any().optional().describe('Function (attachment) => content part | content parts | null. Turns one attachment of a user message into model input, e.g. an image_url part. May return a promise. Without it the model gets a text reference only.'),
	gateReasoning: z.boolean().optional().describe('Send reasoning events only to sockets whose init set capabilities.reasoning. Default: every subscriber gets them.'),
	idleTimeoutMs: z.number().optional().describe('Stop and drop a session that has had no subscribers, no running turn and no queue for this long. It reopens from its thread on the next init. Default: sessions stay in memory.'),
	resultLimit: z.number().default(RESULT_PREVIEW_LIMIT).describe('Tool arguments and results sent to clients are cut to this many characters.'),
	liveBufferLimit: z.number().default(2000).describe('Most event frames a running turn keeps for replay to a client that connects mid-turn. The oldest are dropped first.'),
	inlineDataLimit: z.number().default(4096).describe('After a turn, a non-text content part of the user message larger than this many characters (an inline image) is removed from history. The text reference stays.'),
	express: z.any().optional().describe('An existing luca express server to mount on, instead of creating one. The chat service then shares its port, and start()/stop() leave its lifecycle to you.'),
	ui: z.union([z.boolean(), z.string()]).optional().describe('Serve the built-in chat page: a one-file frontend for this service, with conversations, streaming replies, tool calls and a canvas the assistant draws on through tools that run in the page. true serves it at "/", a string at that path (e.g. "/chat"). It also serves the Luca web runtime the page imports at /_luca/web.mjs. Both are public: with a token set, the page asks the visitor for it. The source is src/servers/chat-service/ui.html, written to be copied.'),
})

/** A request the server's HTTP layer received: an upgrade request or an express request. */
export type ChatAuthorizeFn = (req: any) => boolean | Promise<boolean>

export type ChatServiceOptions = Omit<
	z.infer<typeof ChatServiceOptionsSchema>,
	'authorize' | 'createAssistant' | 'threadId' | 'sessionIdFromThread' | 'resolveAttachment' | 'isolation' | 'resultLimit' | 'liveBufferLimit' | 'inlineDataLimit'
> & {
	authorize?: ChatAuthorizeFn
	createAssistant?: (name: string, sessionId: string, manager: any, isolation: { isolation: 'inline' | 'process' } & Record<string, any>) => ChatAssistant | Promise<ChatAssistant>
	threadId?: (assistantName: string, sessionId: string) => string
	sessionIdFromThread?: (threadId: string) => string | { assistant?: string; sessionId: string } | null | undefined
	resolveAttachment?: (attachment: ChatAttachment) => any | Promise<any>
	isolation?: 'inline' | 'process'
	resultLimit?: number
	liveBufferLimit?: number
	inlineDataLimit?: number
}

export const ChatServiceStateSchema = ServerStateSchema.extend({
	sessions: z.number().default(0).describe('Sessions held in memory.'),
	connections: z.number().default(0).describe('Open WebSocket connections.'),
	runningTurns: z.number().default(0).describe('Sessions with a turn in progress.'),
})
export type ChatServiceState = z.infer<typeof ChatServiceStateSchema>

export const ChatServiceEventsSchema = ServerEventsSchema.extend({
	sessionCreated: z.tuple([z.any().describe('The ChatSession, its assistant created but not started')]).describe('A session was created. Configure it here (add tools, prompt extensions) before its first turn.'),
	sessionClosed: z.tuple([z.any().describe('The ChatSession'), z.string().describe('Why: "idle", "deleted", "dropped" or "stopped" (the server stopped)')]).describe('A session left memory. Its thread stays on disk unless it was deleted.'),
	subscribersChanged: z.tuple([z.any().describe('The ChatSession'), z.any().describe('{ joined?: socket, left?: socket }')]).describe('A socket subscribed to a session or left it.'),
	turnStart: z.tuple([z.any().describe('The ChatSession'), z.string().describe('turnId'), z.string().describe('User text')]).describe('A turn began.'),
	turnComplete: z.tuple([z.any().describe('The ChatSession'), z.string().describe('turnId'), z.string().describe('Answer text')]).describe('A turn finished.'),
	turnFailed: z.tuple([z.any().describe('The ChatSession'), z.string().describe('turnId'), z.any().describe('The error')]).describe('A turn failed or was aborted.'),
	chatEvent: z.tuple([z.any().describe('The ChatEvent frame')]).describe('Every event frame the service pushes to sockets, for logging or mirroring.'),
	hookError: z.tuple([z.any().describe('The error'), z.string().describe('Which hook: "afterTurn", "onSettings", "onBinary" or "handleEvent"')]).describe('A host hook threw. The turn or request it belonged to carried on.'),
	persistError: z.tuple([z.any().describe('The ChatSession'), z.any().describe('The error')]).describe('Saving a session thread failed.'),
}).describe('chatService events')

/** A tool a connected client registered on one session. */
interface RemoteToolEntry {
	tool: ChatRemoteTool
	ws: any
}

/** How long a tool, prompt extension or interceptor added through the session handle stays. */
export type ChatScope = 'turn' | 'session'

/** A bundle of tools: zod schemas plus a handler per key. The shape assistants accept in use(). */
export interface ChatToolsBundle {
	schemas: Record<string, z.ZodType>
	handlers: Record<string, (...args: any[]) => any>
}

/** A steer the running turn accepted and the model has not seen yet. */
export interface ChatPendingSteer {
	messageId: string
	text: string
	acceptedAt: string
}

/** A user message waiting to run, or running. */
export interface ChatTurnRequest {
	turnId: string
	text: string
	messageId: string
	/** ISO time the message was accepted. */
	timestamp: string
	/** "user", "server", "retry", or a name the host chose. */
	source: string
	/** Who sent a server message. */
	from?: string
	attachments?: ChatAttachment[]
	/** Options passed to assistant.ask() for this turn. */
	askOptions?: Record<string, any>
	/** True when the turn retries the failed one. */
	retry?: boolean
	retryId?: string
	/**
	 * True when the message is sent to the assistant again because its first
	 * turn was lost with the assistant's process. Clients see a retry.
	 */
	resend?: boolean
}

/** What enqueueTurn() accepts besides the text. */
export interface ChatEnqueueOptions {
	messageId?: string
	attachments?: ChatAttachment[]
	source?: string
	from?: string
	askOptions?: Record<string, any>
}

/** The turn a session is running. */
export interface ChatTurn {
	id: string
	/** Deprecated: text streamed so far. `live` holds the full picture. */
	partial: string
	/** Id of the user message. */
	messageId: string
	/** Id the reply gets in the transcript. */
	assistantMessageId: string
	request: ChatTurnRequest
	startedAt: string
	/** The assistant running this turn. session.assistant unless a beforeTurn hook swapped it. */
	assistant: ChatAssistant
	/** Aborts when the turn is aborted. */
	controller: AbortController
	aborted: boolean
	/** Replay buffer: the turn's event frames, adjacent chunks merged. */
	live: ChatLiveEvent[]
	liveTruncated: boolean
	/** Text has streamed since the last tool call or steer. */
	segmentOpen: boolean
	/** Transcript entries the session had before this turn. */
	baseCount: number
	/** Conversation messages the session had before this turn. */
	baseMessages: number
	/** Session generation the turn started in. A clear moves the session on. */
	generation: number
	tokensBefore: ChatTokenCounts
	deliveredSteers: Array<{ messageId: string; text: string; timestamp: string }>
	/** Resolves when the turn has fully ended, afterTurn hooks included. */
	done: Promise<void>
}

/** What a beforeTurn or afterTurn hook gets. */
export interface ChatTurnContext {
	session: ChatSession
	turnId: string
	text: string
	/** "user", "server", "retry", or a name the host chose. */
	source: string
	/** Aborts when the turn is aborted. */
	signal: AbortSignal
	messageId: string
	attachments: ChatAttachment[]
	retry: boolean
}

/** What a beforeTurn hook may return. */
export interface ChatBeforeTurnResult {
	/** Options merged into the assistant.ask() call. */
	askOptions?: Record<string, any>
	/**
	 * Provider options for this one turn. They are merged over the assistant's
	 * own provider options for the turn and gone when it ends: the provider,
	 * its other options and a harness session all stay as they are. Must be
	 * JSON. Shorthand for `askOptions.providerOptions`.
	 */
	providerOptions?: Record<string, any>
	/**
	 * Run this one turn on another assistant. The turn's user message and its
	 * final answer are also added to the session's own conversation, so they
	 * show in the session's transcript and are saved with its thread. Tool
	 * calls and steers of that turn stay in the other assistant's history.
	 */
	assistant?: ChatAssistant
	/** Replace the text the model gets. The transcript event keeps the original. */
	text?: string
}

/** What an afterTurn hook gets: the turn context plus how the turn ended. */
export interface ChatAfterTurnContext extends ChatTurnContext {
	status: 'complete' | 'failed' | 'aborted'
	answer?: string
	error?: any
}

export type ChatBeforeTurnHook = (ctx: ChatTurnContext) => ChatBeforeTurnResult | void | Promise<ChatBeforeTurnResult | void>
export type ChatAfterTurnHook = (ctx: ChatAfterTurnContext) => void | Promise<void>
export type ChatSettingsHandler = (session: ChatSession, settings: ChatSettings, changedKeys: string[]) => void
export type ChatBinaryHandler = (ws: any, data: any, ctx: { server: ChatServiceServer; sessions: ChatSession[] }) => void

/** Which sockets a published event goes to: a filter, one socket, or a list of sockets. */
export type ChatSocketFilter = ((ws: any) => boolean) | any | any[]

/**
 * One conversation held by the service: an assistant instance plus the
 * sockets watching it. It is also the handle a host extension works through:
 * add tools, prompt extensions and interceptors with a scope, keep metadata
 * that is saved with the thread, and read what each connected client can do.
 * Use these methods instead of `session.assistant`.
 */
export class ChatSession {
	id: string
	assistantName: string
	/**
	 * The session's assistant. This is the escape hatch: prefer useTools(),
	 * addPromptExtension(), intercept() and setMetadata(), which also work
	 * when the assistant runs somewhere else.
	 */
	assistant: ChatAssistant
	threadId: string
	settings: ChatSettings = {}
	/** What the assistant started with, restored when a setting is set to null. */
	defaults: { model: string; provider: any; sampling: Record<string, any> } = { model: '', provider: null, sampling: {} }
	subscribers = new Set<any>()
	/** What each subscribed socket said it can do, from its init request. */
	capabilities = new Map<any, Record<string, unknown>>()
	remoteTools = new Map<string, RemoteToolEntry>()
	turn: ChatTurn | null = null
	queue: ChatTurnRequest[] = []
	/** Tool ids waiting for their result, per tool name, oldest first. */
	pendingToolIds = new Map<string, string[]>()
	toolStartedAt = new Map<string, number>()
	started: Promise<void> = Promise.resolve()
	/** Goes up by one each time the session is cleared. */
	generation = 0
	/** Host data saved with the thread. Change it with setMetadata(). */
	metadata: Record<string, unknown> = {}
	/** Ids and timestamps of transcript entries, saved with the thread. */
	messageMeta: ChatMessageMeta[] = []
	/** The last turn's failure, until a turn completes. */
	failedTurn: ChatFailedTurn | null = null
	pendingSteers: ChatPendingSteer[] = []
	/** Message ids already accepted, so the same message sent twice runs once. */
	receipts = new Map<string, { turnId: string; timestamp: string }>()
	/** Tokens the model saw on its last call. */
	lastContextTokens?: number
	/** Epoch ms the thread was created (or the session, for a new thread). */
	createdAt = Date.now()
	/** True once the thread has a record on disk. */
	persisted = false
	/** True while afterTurn hooks run. New messages queue behind them. */
	busy = false

	/** @internal */
	_turnCleanups: Array<() => void> = []
	/** @internal */
	_clearedMetadata = new Set<string>()
	/** @internal */
	_idleTimer: any = null
	/** @internal The turn that was lost when the assistant's process hung or died, kept to run it again. */
	_lostTurn: { retryId: string; request: ChatTurnRequest } | null = null
	/** @internal The other assistant a failed turn ran on (a beforeTurn swap). A retry runs on it again. */
	_failedOn: ChatAssistant | null = null
	/** @internal Saves of this session run one after another, in call order. */
	_saving: Promise<void> = Promise.resolve()
	/** @internal True once the session left memory. Nothing is saved after that. */
	_closed = false

	private _server: ChatServiceServer

	constructor(server: ChatServiceServer, init: { id: string; assistantName: string; assistant: ChatAssistant; threadId: string }) {
		this._server = server
		this.id = init.id
		this.assistantName = init.assistantName
		this.assistant = init.assistant
		this.threadId = init.threadId
	}

	/** The assistant the running turn uses, or the session's own when idle. */
	get activeAssistant(): ChatAssistant {
		return this.turn?.assistant ?? this.assistant
	}

	/**
	 * The running turn's abort signal, or undefined when no turn runs. It is
	 * the same signal the beforeTurn and afterTurn hooks get as `ctx.signal`.
	 * A tool handler passes it on, so its work stops with the turn.
	 *
	 * @example
	 * ```typescript
	 * const answer = await chat.askClient(session, 'approval.request', { action }, { signal: session.turnSignal })
	 * ```
	 */
	get turnSignal(): AbortSignal | undefined {
		return this.turn?.controller.signal
	}

	private _scoped(scope: ChatScope | undefined, undo: () => void): () => void {
		let done = false
		const once = () => {
			if (done) return
			done = true
			undo()
		}
		if (scope === 'turn') this._turnCleanups.push(once)
		return once
	}

	/**
	 * Give the assistant tools. With scope "turn" they are removed when the
	 * current (or next) turn ends; with "session" (the default) they stay.
	 *
	 * @param spec - `{ schemas, handlers }`, or any helper with `toTools()`
	 * @returns A function that removes the tools
	 *
	 * @example
	 * ```typescript
	 * chat.beforeTurn(({ session }) => {
	 *   session.useTools({
	 *     schemas: { clock: z.object({}).describe('Read the time') },
	 *     handlers: { clock: () => new Date().toISOString() },
	 *   }, { scope: 'turn' })
	 * })
	 * ```
	 */
	useTools(spec: ChatToolsBundle | { toTools: () => ChatToolsBundle }, options: { scope?: ChatScope } = {}): () => void {
		const bundle = typeof (spec as any)?.toTools === 'function' ? (spec as any).toTools() as ChatToolsBundle : (spec as ChatToolsBundle)
		const assistant = options.scope === 'turn' ? this.activeAssistant : this.assistant
		const names: string[] = []
		for (const [name, schema] of Object.entries(bundle?.schemas || {})) {
			const handler = bundle.handlers?.[name]
			if (!handler) continue
			assistant.addTool(name, handler, schema)
			names.push(name)
		}
		if (options.scope !== 'turn') this._server._toolsChanged(this)
		return this._scoped(options.scope, () => {
			for (const name of names) assistant.removeTool(name)
			if (options.scope !== 'turn') this._server._toolsChanged(this)
		})
	}

	/**
	 * Add a named block to the assistant's system prompt. With scope "turn"
	 * it is removed when the turn ends.
	 *
	 * @returns A function that removes the block
	 *
	 * @example
	 * ```typescript
	 * session.addPromptExtension('house-style', 'Answer in one paragraph.')
	 * ```
	 */
	addPromptExtension(key: string, text: string, options: { scope?: ChatScope } = {}): () => void {
		const assistant = options.scope === 'turn' ? this.activeAssistant : this.assistant
		assistant.addSystemPromptExtension(key, text)
		return this._scoped(options.scope, () => assistant.removeSystemPromptExtension(key))
	}

	/**
	 * Remove a block added with addPromptExtension().
	 *
	 * @example
	 * ```typescript
	 * session.removePromptExtension('house-style')
	 * ```
	 */
	removePromptExtension(key: string): void {
		this.assistant.removeSystemPromptExtension(key)
	}

	/**
	 * Add an interceptor to the assistant (beforeAsk, beforeTurn,
	 * beforeToolCall, afterToolCall, beforeResponse). With scope "turn" it is
	 * removed when the turn ends.
	 *
	 * @returns A function that removes the interceptor
	 *
	 * @example
	 * ```typescript
	 * const remove = session.intercept('beforeToolCall', async (ctx, next) => {
	 *   if (ctx.name === 'deleteFile') { ctx.skip = true; ctx.result = '{"error":"Not allowed"}' }
	 *   await next()
	 * })
	 * ```
	 */
	intercept(point: ChatInterceptPoint, fn: (ctx: any, next: () => Promise<void>) => any, options: { scope?: ChatScope } = {}): () => void {
		const assistant = options.scope === 'turn' ? this.activeAssistant : this.assistant
		assistant.intercept(point, fn)
		return this._scoped(options.scope, () => removeInterceptor(assistant, point, fn))
	}

	/**
	 * Read one metadata value, or all of them.
	 *
	 * @example
	 * ```typescript
	 * const docId = session.getMetadata('docId')
	 * ```
	 */
	getMetadata(key?: string): any {
		return key === undefined ? { ...this.metadata } : this.metadata[key]
	}

	/**
	 * Merge values into the session metadata and save them with the thread.
	 * A null value removes its key. Keys that start with "_" stay on the
	 * server; the rest are sent to clients in snapshots and thread lists.
	 * A thread that has no record yet is saved when its first turn ends.
	 *
	 * @example
	 * ```typescript
	 * await session.setMetadata({ docId: 'plan-7', _internalNote: 'not sent to clients' })
	 * ```
	 */
	async setMetadata(patch: Record<string, unknown>): Promise<void> {
		for (const [key, value] of Object.entries(patch || {})) {
			if (RESERVED_METADATA_KEYS.has(key)) throw new Error(`"${key}" is a metadata key the chat service owns`)
			if (value === null || value === undefined) {
				delete this.metadata[key]
				this._clearedMetadata.add(key)
			} else {
				this.metadata[key] = value
				this._clearedMetadata.delete(key)
			}
		}
		await this._server._persistSoon(this)
	}

	/** Metadata a client may see: every key that does not start with "_". */
	get publicMetadata(): Record<string, unknown> {
		return publicMetadataOf(this.metadata)
	}

	/**
	 * One capability a subscribed socket declared in its init request.
	 *
	 * @example
	 * ```typescript
	 * if (session.capabilityOf(ws, 'previews')) openPreviewOn(ws)
	 * ```
	 */
	capabilityOf(ws: any, name: string): unknown {
		return this.capabilities.get(ws)?.[name]
	}

	/**
	 * The subscribed, open sockets that declared a capability.
	 *
	 * @example
	 * ```typescript
	 * for (const ws of session.socketsWith('voice')) chat.sendBinary(ws, audio)
	 * ```
	 */
	socketsWith(name: string): any[] {
		return [...this.subscribers].filter((ws) => ws.readyState === 1 && !!this.capabilityOf(ws, name))
	}

	/**
	 * True when at least one socket is subscribed and every one declared the capability.
	 *
	 * @example
	 * ```typescript
	 * const rich = session.everySocketHas('markdownTables')
	 * ```
	 */
	everySocketHas(name: string): boolean {
		if (!this.subscribers.size) return false
		for (const ws of this.subscribers) if (!this.capabilityOf(ws, name)) return false
		return true
	}
}

/** Custom request handler registered with handle(). Return value becomes the reply. */
export type ChatRequestHandler = (input: any, ctx: { ws: any; server: ChatServiceServer; session?: ChatSession }) => any | Promise<any>

/** Handler for a one-way frame registered with handleEvent(). Nothing is sent back. */
export type ChatEventHandler = (input: any, ctx: { ws: any; server: ChatServiceServer; session?: ChatSession }) => void | Promise<void>

interface PendingAsk {
	ws: any
	type: string
	resolve: (value: any) => void
	reject: (err: Error) => void
	timer: any
}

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
 * is `container.client('chatServiceClient')`, which works in node and the browser.
 *
 * A host application builds its own chat features on top without touching
 * the assistant: `beforeTurn` and `afterTurn` hooks, the session handle
 * (`session.useTools`, `session.setMetadata`, ...), `askClient`, `publish`
 * with namespaced events, `handle` and `handleEvent` for its own frames,
 * `onBinary`, `onSettings`, and the `authorize`, `threadId`,
 * `createAssistant` and `resolveAttachment` options.
 *
 * @extends Server
 *
 * @example
 * ```typescript
 * // A folder with a CORE.md is an assistant. This one is enough to open a session.
 * const fs = container.feature('fs')
 * await fs.ensureFolder('assistants/default')
 * await fs.writeFileAsync('assistants/default/CORE.md', 'You answer questions for a bicycle shop.\n')
 *
 * const port = await container.feature('networking').findOpenPort(4410)
 * const chat = container.server('chatService', { port, defaultAssistant: 'default' })
 * chat.on('sessionCreated', (session) => {
 *   session.addPromptExtension('house-style', 'Answer in one paragraph.')
 * })
 * await chat.start()
 * // browser: container.client('chatServiceClient', { baseURL: 'http://localhost:<port>' })
 * await chat.stop() // a real service stays up: skip this line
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
	private _upgradeRequests = new WeakMap<any, any>()
	private _socketSessions = new Map<any, Set<string>>()
	private _handlers = new Map<string, ChatRequestHandler>()
	private _eventHandlers = new Map<string, ChatEventHandler>()
	private _beforeTurn: ChatBeforeTurnHook[] = []
	private _afterTurn: ChatAfterTurnHook[] = []
	private _settingsHandlers: ChatSettingsHandler[] = []
	private _binaryHandlers: ChatBinaryHandler[] = []
	private _binaryFrame = new WeakSet<any>()
	private _asks = new Map<string, PendingAsk>()
	private _opening = new Map<string, Promise<ChatSession>>()
	private _routesMounted = false
	private _upgradeTarget: any = null
	private _upgradeListener: ((req: any, socket: any, head: any) => void) | null = null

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

	/** The path the built-in chat page is served at, or undefined when the ui option is off. */
	get uiPath(): string | undefined {
		return chatUiPath(this.options.ui)
	}

	/** True when the express server was passed in, so its lifecycle belongs to the caller. */
	get ownsExpress(): boolean {
		return !this.options.express
	}

	/** True when this service handles WebSocket upgrades itself (authorize or noServer), instead of letting the websocket server attach to the port. */
	get manualUpgrade(): boolean {
		return !!this.options.noServer || typeof this.options.authorize === 'function'
	}

	/** The express server carrying the REST routes. Created on first access unless one was passed in. */
	get express(): ExpressServer {
		if (this._express) return this._express
		this._express = (this.options.express as ExpressServer) || (this.container.server('express', {
			port: this.port,
			host: this.options.host,
			cors: this.options.cors,
			// container.server() caches by options: without this, a second chat service on the
			// same port would get the first one's express, with its routes and its auth check.
			cached: false,
		} as any) as ExpressServer)
		return this._express
	}

	/** The WebSocket server, attached to the express server's port at wsPath. */
	get websocket(): WebsocketServer {
		if (this._websocket) return this._websocket
		this._websocket = this.container.server('websocket', {
			...(this.manualUpgrade ? { noServer: true } : { server: this.express, path: this.wsPath }),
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

	private get _history(): any {
		return (this.container as any).feature('conversationHistory')
	}

	/** Assistant names this server opens: the assistants option, or everything assistantsManager discovered. */
	get assistantNames(): string[] {
		const available: string[] = this.assistantsManager.available || []
		const allowed = this.options.assistants
		if (!allowed?.length) return available
		return allowed.filter((name) => available.includes(name))
	}

	/** The assistant an init without a name opens. */
	get defaultAssistantName(): string | null {
		return this.options.defaultAssistant || this.options.assistants?.[0] || this.assistantNames[0] || null
	}

	/** Where session assistants run: "inline" or "process". */
	get isolation(): 'inline' | 'process' {
		return this.options.isolation === 'process' ? 'process' : 'inline'
	}

	// ── Extension points ──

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
	 * Handle a one-way frame: one a client sends with a `type` and no
	 * `requestId`, so nothing is sent back. The handler gets the frame's
	 * `data` (or the frame itself when it has none). ctx.session is set when
	 * the input names a session this socket has open.
	 *
	 * @example
	 * ```typescript
	 * chat.handleEvent('typing', (input, { session }) => {
	 *   if (session) chat.publish(session, { type: 'presence.typing', sessionId: session.id })
	 * })
	 * // client: chatClient.sendEvent('typing', { sessionId })
	 * ```
	 */
	handleEvent(type: string, handler: ChatEventHandler): this {
		this._eventHandlers.set(type, handler)
		return this
	}

	/**
	 * Run a function before every turn, awaited before the assistant is
	 * asked. It may return `{ askOptions }` to pass options to ask(),
	 * `{ providerOptions }` to change provider options for this turn only,
	 * `{ assistant }` to run this one turn on another assistant, or
	 * `{ text }` to change what the model gets. A hook that throws fails the
	 * turn.
	 *
	 * `providerOptions` are merged over the assistant's provider options for
	 * the one turn. Use them, not setProvider(), for the per-turn options of
	 * a harness provider (permission mode, sandbox, allowed tools):
	 * setProvider() replaces every provider option. They must be JSON.
	 *
	 * A turn on another assistant still belongs to the session: its user
	 * message and final answer are added to the session's own conversation
	 * and saved with its thread. The other assistant keeps the full turn
	 * (tool calls, steers) in its own history. A retry of such a turn runs
	 * on that same assistant. Adding messages to the session's conversation
	 * ends a provider-side session of the session's own assistant (a harness
	 * session, a stored response chain): its next turn sends the history again.
	 *
	 * @returns A function that removes the hook
	 *
	 * @example
	 * ```typescript
	 * chat.beforeTurn(({ session, source }) => {
	 *   session.addPromptExtension('today', `Today is ${new Date().toDateString()}.`, { scope: 'turn' })
	 *   if (source === 'voice') return { askOptions: { maxTokens: 64 } }
	 * })
	 * ```
	 */
	beforeTurn(fn: ChatBeforeTurnHook): () => void {
		this._beforeTurn.push(fn)
		return () => removeFrom(this._beforeTurn, fn)
	}

	/**
	 * Run a function after every turn, also when the turn failed or was
	 * aborted. It is awaited before the next queued message starts. `status`
	 * says how the turn ended.
	 *
	 * @returns A function that removes the hook
	 *
	 * @example
	 * ```typescript
	 * chat.afterTurn(async ({ session, status, answer }) => {
	 *   if (status === 'complete') await auditLog.write(session.id, answer)
	 * })
	 * ```
	 */
	afterTurn(fn: ChatAfterTurnHook): () => void {
		this._afterTurn.push(fn)
		return () => removeFrom(this._afterTurn, fn)
	}

	/**
	 * Run a function after a session's settings change, with the merged
	 * settings and the keys that changed (a key inside `extra` is reported as
	 * "extra.<key>"). Also called when a resumed session restores its saved
	 * settings.
	 *
	 * @returns A function that removes the handler
	 *
	 * @example
	 * ```typescript
	 * chat.onSettings((session, settings, changed) => {
	 *   if (changed.includes('extra.accessMode')) applyAccessMode(session, settings.extra?.accessMode)
	 * })
	 * ```
	 */
	onSettings(fn: ChatSettingsHandler): () => void {
		this._settingsHandlers.push(fn)
		return () => removeFrom(this._settingsHandlers, fn)
	}

	/**
	 * Receive binary frames (audio, for example). The handler gets the socket
	 * and the raw data. ctx.sessions lists the sessions that socket has open.
	 *
	 * @returns A function that removes the handler
	 *
	 * @example
	 * ```typescript
	 * chat.onBinary((ws, data, { sessions }) => voice.feed(sessions[0], data))
	 * ```
	 */
	onBinary(fn: ChatBinaryHandler): () => void {
		this._binaryHandlers.push(fn)
		return () => removeFrom(this._binaryHandlers, fn)
	}

	/**
	 * Send a binary frame to one socket.
	 *
	 * @example
	 * ```typescript
	 * chat.sendBinary(ws, new Uint8Array([1, 2, 3]))
	 * ```
	 */
	sendBinary(ws: any, data: ArrayBuffer | ArrayBufferView): void {
		if (ws.readyState === 1) void this.websocket.send(ws, data)
	}

	/**
	 * Ask one connected client of a session something and wait for its
	 * reply. This is what client tools use. The ask goes to one subscribed
	 * socket that declared `capability` in its init request (any subscribed
	 * socket when no capability is named). Rejects when no such socket is
	 * connected, when it disconnects before answering, or after `timeoutMs`.
	 * With `signal`, it also rejects with an error named "AbortError" as soon
	 * as the signal aborts: pass the turn's signal (`session.turnSignal` in a
	 * tool handler, `ctx.signal` in a hook) so an aborted turn does not leave
	 * the ask waiting for its timeout.
	 *
	 * The client answers with `chatClient.onAsk(type, fn)`.
	 *
	 * @example
	 * ```typescript
	 * const { approved } = await chat.askClient(session, 'approval.request', { action: 'deploy' }, { capability: 'approvals' })
	 * ```
	 */
	askClient<R = any>(
		session: ChatSession,
		type: string,
		data: Record<string, unknown> = {},
		options: { capability?: string; timeoutMs?: number; to?: any; signal?: AbortSignal } = {},
	): Promise<R> {
		if (options.signal?.aborted) return Promise.reject(askAbortError(type))
		const candidates = [...session.subscribers].filter((ws) => ws.readyState === 1
			&& (!options.to || options.to === ws)
			&& (!options.capability || !!session.capabilityOf(ws, options.capability)))
		const ws = candidates[0]
		if (!ws) {
			const what = options.capability ? ` with the capability "${options.capability}"` : ''
			return Promise.reject(new Error(`No connected client of session ${session.id}${what} can answer "${type}"`))
		}
		return this._askSocket<R>(ws, type, { sessionId: session.id, ...data }, options.timeoutMs ?? this.options.toolTimeoutMs ?? 120_000, options.signal)
	}

	/**
	 * Send an event frame to the sockets subscribed to a session. `to`
	 * narrows that to some of them: a filter function, one socket, or a list.
	 * The event is one of the protocol's types, or a host event whose type
	 * has a namespace (it contains a dot, like "voice.state").
	 *
	 * @example
	 * ```typescript
	 * chat.publish(session, { type: 'canvas.updated', sessionId: session.id, docId })
	 * chat.publish(session, { type: 'voice.level', sessionId: session.id, level }, { to: (ws) => !!session.capabilityOf(ws, 'voice') })
	 * ```
	 */
	publish(session: ChatSession, event: ChatEvent | ChatCustomEvent, options: { to?: ChatSocketFilter } = {}): void {
		const type = String((event as any)?.type || '')
		if (!type.includes('.') && !CHAT_EVENT_TYPES.includes(type)) {
			throw new Error(`"${type}" is not a chat event type. A host event needs a namespaced type, e.g. "myapp.${type || 'event'}".`)
		}
		this._recordLive(session, event as ChatEvent)
		this.emit('chatEvent', event)
		const gated = type === 'reasoning' && !!this.options.gateReasoning
		for (const ws of session.subscribers) {
			if (gated && !session.capabilityOf(ws, 'reasoning')) continue
			if (!matchesSocket(options.to, ws)) continue
			this.sendFrame(ws, event)
		}
	}

	/**
	 * Send a frame to every open, authenticated socket, whatever sessions it
	 * has open.
	 *
	 * @example
	 * ```typescript
	 * chat.broadcast({ type: 'build.finished', ok: true })
	 * ```
	 */
	broadcast(frame: Record<string, unknown>): void {
		this.emit('chatEvent', frame)
		for (const ws of this._socketSessions.keys()) {
			if (this._isAuthed(ws)) this.sendFrame(ws, frame)
		}
	}

	/**
	 * Accept (or refuse) one WebSocket upgrade. A host that routes upgrades
	 * itself (the `noServer` option) calls this from its HTTP server's
	 * "upgrade" event. The `authorize` option is checked here: a refused
	 * request gets a 401 and its socket is closed.
	 *
	 * @returns True when the upgrade was accepted
	 *
	 * @example
	 * ```typescript
	 * const chat = container.server('chatService', { express: app, noServer: true })
	 * httpServer.on('upgrade', (req, socket, head) => {
	 *   if (req.url.startsWith('/api/chat/ws')) chat.handleUpgrade(req, socket, head)
	 * })
	 * ```
	 */
	async handleUpgrade(req: any, socket: any, head: any): Promise<boolean> {
		const authorize = this.options.authorize
		let allowed = true
		if (typeof authorize === 'function') {
			try {
				allowed = !!(await authorize(req))
			} catch {
				allowed = false
			}
		}
		if (!allowed) {
			try {
				socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
			} catch {}
			socket.destroy?.()
			return false
		}
		const wss: any = this.websocket.wss
		wss.handleUpgrade(req, socket, head, (ws: any) => {
			if (typeof authorize === 'function') this._authed.add(ws)
			this._upgradeRequests.set(ws, req)
			wss.emit('connection', ws, req)
		})
		return true
	}

	/**
	 * The HTTP request a socket was upgraded from, when the service handled
	 * the upgrade (the `authorize` or `noServer` options).
	 *
	 * @example
	 * ```typescript
	 * const user = chat.requestFor(ws)?.headers['x-user']
	 * ```
	 */
	requestFor(ws: any): any {
		return this._upgradeRequests.get(ws)
	}

	// ── Lifecycle ──

	/**
	 * Start the express server (when this service owns it), mount the REST
	 * routes, and attach the WebSocket server to the same port.
	 * It discovers the project's assistants first (the `assistants/` folder). No
	 * model is called until a client sends a message, so it starts with no API key.
	 *
	 * @param options.port - Overrides the `port` option
	 * @returns This server
	 * @example
	 * ```typescript
	 * // A folder with a CORE.md is an assistant. This one is enough to open a session.
	 * const fs = container.feature('fs')
	 * await fs.ensureFolder('assistants/default')
	 * await fs.writeFileAsync('assistants/default/CORE.md', 'You answer questions for a bicycle shop.\n')
	 *
	 * const port = await container.feature('networking').findOpenPort(4410)
	 * const chat = container.server('chatService', { port, defaultAssistant: 'default' })
	 * await chat.start()
	 * console.log(chat.isListening, chat.port === port) // true true
	 * console.log(chat.assistantNames)         // ['default', ...] the assistants a client can open
	 * // REST:      http://localhost:<port>/api/chat/info, /assistants, /threads, /protocol
	 * // WebSocket: ws://localhost:<port>/api/chat/ws
	 * // Client:    container.client('chatServiceClient', { baseURL: 'http://localhost:<port>' })
	 * await chat.stop()
	 * ```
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
		if (this.manualUpgrade && !this.options.noServer) this._attachUpgrade()

		this.state.set('listening', true)
		this.state.set('stopped', false)
		return this
	}

	/**
	 * Abort running turns, close sockets, stop the composed servers this
	 * service owns, and stop every session's assistant (which ends its child
	 * process when it has one). Threads stay on disk.
	 * @returns This server
	 * @example
	 * ```typescript
	 * const port = await container.feature('networking').findOpenPort(4410)
	 * const chat = container.server('chatService', { port, defaultAssistant: 'default' })
	 * await chat.start()
	 * await chat.stop()
	 * console.log(chat.isListening) // false
	 * ```
	 */
	override async stop(): Promise<this> {
		if (this.isStopped || !this.isListening) {
			this.state.set('stopped', true)
			return this
		}
		for (const session of this.sessions.values()) {
			session.queue.length = 0
			this._clearIdle(session)
			if (session.turn) {
				session.turn.aborted = true
				session.turn.controller.abort()
				session.turn.assistant.abort?.()
			}
		}
		for (const [id, ask] of this._asks) {
			clearTimeout(ask.timer)
			ask.reject(new Error('The chat server stopped'))
			this._asks.delete(id)
		}
		if (this._upgradeTarget && this._upgradeListener) {
			this._upgradeTarget.off?.('upgrade', this._upgradeListener)
			this._upgradeTarget = null
			this._upgradeListener = null
		}
		await this._websocket?.stop()
		if (this.ownsExpress) await this._express?.stop()
		// Release every session's assistant. One that runs in a child process
		// would otherwise outlive the server.
		const sessions = [...this.sessions.values()]
		this.sessions.clear()
		this.state.set('sessions', 0)
		this.state.set('runningTurns', 0)
		await Promise.all(sessions.map(async (session) => {
			session._closed = true
			session.subscribers.clear()
			session.capabilities.clear()
			try {
				await session.assistant.stop?.()
			} catch {}
			this.emit('sessionClosed', session, 'stopped')
		}))
		this._socketSessions.clear()
		this.state.set('connections', 0)
		this.state.set('listening', false)
		this.state.set('stopped', true)
		return this
	}

	/** Route upgrades for wsPath on the express server's HTTP server through handleUpgrade(). */
	private _attachUpgrade(): void {
		const attach = () => {
			const http = (this.express as any).httpServer
			if (!http || this._upgradeListener) return
			const listener = (req: any, socket: any, head: any) => {
				const path = String(req.url || '').split('?')[0]
				if (path !== this.wsPath) {
					// Leave it to another listener. With none, nobody would ever answer.
					if (http.listenerCount('upgrade') === 1) socket.destroy?.()
					return
				}
				void this.handleUpgrade(req, socket, head)
			}
			http.on('upgrade', listener)
			this._upgradeTarget = http
			this._upgradeListener = listener
		}
		if ((this.express as any).httpServer) return attach()
		const off = (this.express as any).state.observe((_type: any, key: any, value: any) => {
			if (key === 'listening' && value) {
				off?.()
				attach()
			}
		})
	}

	// ── Sessions ──

	/**
	 * Thread id a session persists to. Default: the assistant's thread prefix
	 * plus the session id. The `threadId` option replaces it.
	 * @example
	 * ```typescript
	 * const chat = container.server('chatService', { port: 4410, defaultAssistant: 'default' })
	 * console.log(chat.threadIdFor('default', 'abc'))
	 * // 'default:1aoab2k:abc' (assistant name, a hash of the project folder, the session id)
	 * ```
	 */
	threadIdFor(assistantName: string, sessionId: string): string {
		if (typeof this.options.threadId === 'function') return this.options.threadId(assistantName, sessionId)
		return `${this.assistantsManager.threadPrefixFor(assistantName)}${sessionId}`
	}

	/**
	 * Get a session from memory, or create it: a fresh assistant instance that
	 * resumes the session's persisted thread, with the settings, metadata and
	 * failed turn the thread saved. Emits sessionCreated before the assistant
	 * starts.
	 * Clients do this over the socket; call it on the server to start or reach a
	 * session from host code (a scheduler, a webhook). Throws when the session id
	 * belongs to another assistant.
	 *
	 * @param sessionId - The session to get or resume. Pass undefined for a new one with a fresh uuid
	 * @param assistantName - The assistant to open (default: the `defaultAssistant`)
	 * @returns The ChatSession: `id`, `assistantName`, `threadId`, `assistant` (the live assistant), `queue`, `settings`, plus `useTools`, `addPromptExtension`, `setMetadata`
	 * @example
	 * ```typescript
	 * // A folder with a CORE.md is an assistant. This one is enough to open a session.
	 * const fs = container.feature('fs')
	 * await fs.ensureFolder('assistants/default')
	 * await fs.writeFileAsync('assistants/default/CORE.md', 'You answer questions for a bicycle shop.\n')
	 *
	 * const port = await container.feature('networking').findOpenPort(4410)
	 * const chat = container.server('chatService', { port, defaultAssistant: 'default' })
	 * await chat.start()
	 * const session = await chat.openSession(undefined, 'default')
	 * console.log(session.id, session.assistantName, session.threadId)
	 * // '083244dc-0020-41bd-b9e5-85e43b301f36' 'default' 'default:1aoab2k:083244dc-...'
	 * console.log((await chat.openSession(session.id)) === session) // true, the same session from memory
	 * await chat.stop()
	 * ```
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
		const opening = this._opening.get(id)
		if (opening) {
			const session = await opening
			if (assistantName && assistantName !== session.assistantName) {
				throw new Error(`Session ${id} belongs to assistant "${session.assistantName}", not "${assistantName}"`)
			}
			return session
		}

		const promise = this._createSession(id, assistantName).finally(() => this._opening.delete(id))
		this._opening.set(id, promise)
		return promise
	}

	private async _createSession(id: string, assistantName?: string): Promise<ChatSession> {
		const manager = this.assistantsManager
		const names = this.assistantNames
		const name = assistantName || this.defaultAssistantName
		if (!name) throw new Error('No assistant name given and no assistants are available')
		if (this.options.assistants?.length && !this.options.assistants.includes(name)) {
			throw new Error(`Assistant "${name}" is not offered by this chat server. Available: ${names.join(', ') || '(none)'}`)
		}
		if (!manager.available.includes(name)) {
			throw new Error(`Unknown assistant "${name}". Available: ${names.join(', ') || '(none)'}`)
		}

		// Process settings only mean something to an isolated assistant.
		const isolation = {
			...(this.isolation === 'process' ? (this.options.isolationOptions || {}) : {}),
			isolation: this.isolation,
		}
		const assistant: ChatAssistant = typeof this.options.createAssistant === 'function'
			? await this.options.createAssistant(name, id, manager, isolation)
			: manager.create(name, {
				...(this.options.assistantOptions || {}),
				...isolation,
				historyMode: 'session',
				cached: false,
			})
		const threadId = this.threadIdFor(name, id)
		assistant.resumeThread(threadId)

		const session = new ChatSession(this, { id, assistantName: name, assistant, threadId })
		this.sessions.set(id, session)
		this.state.set('sessions', this.sessions.size)

		session.started = (async () => {
			const record = await this._history.findByThread(threadId).catch(() => null)
			const saved = record?.metadata || {}
			session.persisted = !!record
			session.createdAt = Date.parse(record?.createdAt || '') || Date.now()
			session.messageMeta = Array.isArray(saved.chatMessages) ? saved.chatMessages : []
			if (typeof saved.lastContextTokens === 'number') session.lastContextTokens = saved.lastContextTokens
			for (const [key, value] of Object.entries(saved)) {
				if (!RESERVED_METADATA_KEYS.has(key) && value !== undefined) session.metadata[key] = value
			}

			this.emit('sessionCreated', session)
			await assistant.start()
			session.defaults = {
				model: assistantModel(assistant),
				provider: assistantProvider(assistant),
				sampling: Object.fromEntries(CHAT_SAMPLING_KEYS.map((key) => [key, conversationValue(assistant, key) ?? null])),
			}

			const settings = ChatSettingsSchema.safeParse(saved.chatSettings || {})
			if (settings.success && Object.keys(settings.data).length) {
				this.applySettings(session, settings.data, { persist: false })
			}
			// A saved failure is only offered again while the assistant still holds the record to retry it from.
			const failed = saved.failedChatTurn as ChatFailedTurn | undefined
			if (failed?.retryId && assistant.failedTurn?.id === failed.retryId) session.failedTurn = failed
		})()

		try {
			await session.started
		} catch (err) {
			this.sessions.delete(id)
			this.state.set('sessions', this.sessions.size)
			throw err
		}
		this._scheduleIdle(session)
		return session
	}

	/**
	 * Stop a session's assistant and take the session out of memory. Its
	 * thread stays on disk, so the next init with the same session id resumes
	 * it. A running turn is aborted first.
	 *
	 * @returns False when the session is not in memory
	 *
	 * @example
	 * ```typescript
	 * await chat.dropSession(sessionId)
	 * ```
	 */
	async dropSession(sessionId: string, reason = 'dropped'): Promise<boolean> {
		const session = this.sessions.get(sessionId)
		if (!session) return false
		this._clearIdle(session)
		this._dropQueue(session, 'aborted')
		await this._abortAndWait(session)
		for (const ws of [...session.subscribers]) this._unsubscribe(ws, session, { quiet: true })
		this.sessions.delete(sessionId)
		session._closed = true
		this.state.set('sessions', this.sessions.size)
		this._countRunning()
		try {
			await session.assistant.stop?.()
		} catch {}
		this.emit('sessionClosed', session, reason)
		return true
	}

	/**
	 * A session's current state, in the shape init returns.
	 *
	 *
	 * @param session - The session, from `openSession()` or `chat.sessions.get(id)`
	 * @param ws - A client socket: `remoteTools` then lists only that socket's tools
	 * @param options.transcriptLimit - Only the newest entries of the transcript
	 * @example
	 * ```typescript
	 * // A folder with a CORE.md is an assistant. This one is enough to open a session.
	 * const fs = container.feature('fs')
	 * await fs.ensureFolder('assistants/default')
	 * await fs.writeFileAsync('assistants/default/CORE.md', 'You answer questions for a bicycle shop.\n')
	 *
	 * const port = await container.feature('networking').findOpenPort(4410)
	 * const chat = container.server('chatService', { port, defaultAssistant: 'default' })
	 * await chat.start()
	 * const session = await chat.openSession(undefined, 'default')
	 * const snapshot = chat.snapshot(session)
	 * console.log(snapshot.status, snapshot.model, snapshot.transcript.length) // 'idle' 'gpt-5' 0 (model: your default)
	 * console.log(Object.keys(snapshot))
	 * // ['protocolVersion', 'sessionId', 'assistant', 'threadId', 'generation', 'status', 'turnId',
	 * //  'messageId', 'assistantMessageId', 'partial', 'live', 'queued', 'queue', 'failedTurn',
	 * //  'settings', 'model', 'tools', 'remoteTools', 'usage', 'metadata', 'transcript']
	 * await chat.stop()
	 * ```
	 */
	snapshot(session: ChatSession, ws?: any, options: { transcriptLimit?: number } = {}): ChatSessionSnapshot {
		const turn = session.turn
		let transcript = this.transcriptFor(session)
		if (turn) {
			// The transcript stops at the running turn's user message. `live` holds what came after.
			const request = turn.request
			transcript = transcript.slice(0, request.retry ? turn.baseCount : turn.baseCount + 1)
			if (!request.retry && transcript.length <= turn.baseCount) {
				transcript.push({
					id: request.messageId,
					timestamp: request.timestamp,
					role: 'user',
					text: request.text,
					...(request.attachments?.length ? { attachments: request.attachments } : {}),
				})
			}
		}
		let hasMoreHistory = false
		if (options.transcriptLimit && transcript.length > options.transcriptLimit) {
			transcript = transcript.slice(-options.transcriptLimit)
			hasMoreHistory = true
		}
		return {
			protocolVersion: CHAT_PROTOCOL_VERSION,
			sessionId: session.id,
			assistant: session.assistantName,
			threadId: session.threadId,
			generation: session.generation,
			status: turn ? 'running' : 'idle',
			turnId: turn?.id ?? null,
			messageId: turn?.messageId ?? null,
			assistantMessageId: turn?.assistantMessageId ?? null,
			partial: turn?.partial ?? '',
			live: turn ? [...turn.live] : [],
			...(turn?.liveTruncated ? { liveTruncated: true } : {}),
			queued: session.queue.length,
			queue: this.queuedMessages(session),
			failedTurn: session.failedTurn,
			settings: session.settings,
			model: assistantModel(session.assistant),
			tools: assistantToolNames(session.assistant),
			remoteTools: [...session.remoteTools.values()].filter((entry) => !ws || entry.ws === ws).map((entry) => entry.tool.name),
			usage: this.usageFor(session),
			metadata: session.publicMetadata,
			transcript,
			...(hasMoreHistory ? { hasMoreHistory } : {}),
		}
	}

	/**
	 * Token accounting for a session. Pass the counts taken at the start of a
	 * turn as `before` to get that turn's own counts in `turn`.
	 * @example
	 * ```typescript
	 * // A folder with a CORE.md is an assistant. This one is enough to open a session.
	 * const fs = container.feature('fs')
	 * await fs.ensureFolder('assistants/default')
	 * await fs.writeFileAsync('assistants/default/CORE.md', 'You answer questions for a bicycle shop.\n')
	 *
	 * const port = await container.feature('networking').findOpenPort(4410)
	 * const chat = container.server('chatService', { port, defaultAssistant: 'default' })
	 * await chat.start()
	 * const session = await chat.openSession(undefined, 'default')
	 * console.log(chat.usageFor(session))
	 * // {
	 * //   prompt: 0, completion: 0, total: 0, cachedTokens: 0, reasoningTokens: 0, // session totals
	 * //   turn: null,           // set only when you pass `before`
	 * //   cost: 0,
	 * //   contextTokens: 0,
	 * //   contextExact: false,  // false = contextTokens is an estimate
	 * //   contextWindow: 1000000,
	 * // }
	 * await chat.stop()
	 * ```
	 */
	usageFor(session: ChatSession, before?: ChatTokenCounts, assistant: ChatAssistant = session.assistant): ChatTokenUsage {
		const now = assistantTokens(assistant)
		return {
			...now,
			turn: before ? {
				prompt: now.prompt - before.prompt,
				completion: now.completion - before.completion,
				total: now.total - before.total,
				cachedTokens: now.cachedTokens - before.cachedTokens,
				reasoningTokens: now.reasoningTokens - before.reasoningTokens,
			} : null,
			cost: assistantCost(assistant),
			contextTokens: session.lastContextTokens ?? assistantEstimatedContext(assistant),
			contextExact: session.lastContextTokens !== undefined,
			contextWindow: assistantContextWindow(assistant),
		}
	}

	/**
	 * The session's messages as user entries and assistant replies (with their
	 * tool calls). Every entry has an id and a timestamp.
	 * @example
	 * ```typescript
	 * // (no-run) the session needs one finished turn, which needs a model
	 * const session = chat.sessions.get(sessionId)
	 * console.log(chat.transcriptFor(session))
	 * // [
	 * //   { id: 'user:28be3d3a-...', timestamp: '2026-01-15T10:00:00.000Z', role: 'user', text: 'When do you close?' },
	 * //   { id: 'assistant:09f47b05-...', timestamp: '2026-01-15T10:00:01.000Z', role: 'assistant', text: 'At five.',
	 * //     parts: [{ type: 'text', text: 'At five.' }], replyTo: 'user:28be3d3a-...' },
	 * // ]
	 * // A reply that called tools also has tools: [{ id, name, args, result, ok }]
	 * ```
	 */
	transcriptFor(session: ChatSession): ChatTranscriptEntry[] {
		const meta = [...session.messageMeta]
		const turn = session.turn
		if (turn && !turn.request.retry) meta.push(this._userMeta(turn.baseCount, turn.request))
		return applyMessageIdentity(
			chatEntriesFromMessages(session.assistant.messages || [], this._resultLimit),
			meta,
			{ sessionId: session.id, baseMs: session.createdAt },
		)
	}

	/**
	 * One page of a session's transcript: the `limit` entries (at most 100)
	 * older than the entry with id `before`, oldest first. With neither, the
	 * whole transcript.
	 *
	 * @example
	 * ```typescript
	 * let page = chat.historyPage(session, { limit: 50 })
	 * while (page.hasMore) page = chat.historyPage(session, { before: page.transcript[0].id, limit: 50 })
	 * ```
	 */
	historyPage(session: ChatSession, options: { before?: string; limit?: number } = {}) {
		return pageTranscript(this.transcriptFor(session), options)
	}

	/**
	 * The messages waiting behind a session's running turn, next first.
	 *
	 *
	 * @example
	 * ```typescript
	 * // (no-run) needs a turn in progress
	 * const session = chat.sessions.get(sessionId)
	 * console.log(chat.queuedMessages(session))
	 * // [{ messageId: 'm-2', turnId: '9c00dd61-...', text: 'And what about pumps?', position: 1 }]
	 * // [] when nothing waits
	 * ```
	 */
	queuedMessages(session: ChatSession): ChatQueuedMessage[] {
		return session.queue.map((entry, index) => ({
			messageId: entry.messageId,
			turnId: entry.turnId,
			text: entry.text,
			position: index + 1,
			...(entry.attachments?.length ? { attachments: entry.attachments } : {}),
		}))
	}

	/**
	 * Put a message into a session from the server side (a scheduler, a
	 * webhook) and run a turn on it, as if a user had sent it. Subscribers get
	 * a server_message event first. Queues behind a running turn.
	 *
	 * @returns "started", "queued" behind the running turn, or "missing" when the session is not in memory
	 *
	 * @example
	 * ```typescript
	 * if (chat.wake(sessionId, 'The nightly build failed.', 'ci') === 'missing') {
	 *   await chat.openSession(sessionId)
	 * }
	 * ```
	 */
	wake(sessionId: string, text: string, from = 'server'): 'started' | 'queued' | 'missing' {
		const session = this.sessions.get(sessionId)
		if (!session) return 'missing'
		const messageId = `server:${this.container.utils.uuid()}`
		this.publish(session, { type: 'server_message', sessionId, text, from, messageId })
		return this.enqueueTurn(session, text, { messageId, source: 'server', from }).queued ? 'queued' : 'started'
	}

	/**
	 * Like wake(), but waits for the session to be free instead of queueing:
	 * it checks every `retryMs` (default 1000), at most `tries` times
	 * (default 30), and starts the turn the first time no turn is running and
	 * nothing is queued.
	 *
	 * @returns "started", "busy" when it gave up, or "missing" when the session is not in memory
	 *
	 * @example
	 * ```typescript
	 * await chat.wakeWhenFree(sessionId, 'Reminder: stand-up in 5 minutes.', 'scheduler', { retryMs: 2000, tries: 10 })
	 * ```
	 */
	async wakeWhenFree(sessionId: string, text: string, from = 'server', options: { retryMs?: number; tries?: number } = {}): Promise<'started' | 'busy' | 'missing'> {
		const retryMs = options.retryMs ?? 1000
		const tries = Math.max(1, options.tries ?? 30)
		for (let attempt = 0; attempt < tries; attempt++) {
			const session = this.sessions.get(sessionId)
			if (!session) return 'missing'
			if (!session.turn && !session.busy && !session.queue.length) {
				this.wake(sessionId, text, from)
				return 'started'
			}
			if (attempt < tries - 1) await new Promise((resolve) => setTimeout(resolve, retryMs))
		}
		return 'busy'
	}

	/**
	 * Send one frame to one socket, if it is still open. Events and replies both go through here.
	 *
	 * A closed socket is skipped without an error. To reach every subscriber of a
	 * session use `publish(session, event)`; for every connection use `broadcast(frame)`.
	 *
	 * @param ws - A client socket, for example `ctx.ws` in a `handle()` handler
	 * @param frame - Any JSON object. The client emits it under `frame.type`
	 * @example
	 * ```typescript
	 * const chat = container.server('chatService', { port: 4410, defaultAssistant: 'default' })
	 * chat.handle('shop.status', (input, ctx) => {
	 *   chat.sendFrame(ctx.ws, { type: 'shop.notice', text: 'We close early today' })
	 *   return { open: true } // the reply to the request itself
	 * })
	 * ```
	 */
	sendFrame(ws: any, frame: any): void {
		if (ws.readyState === 1) void this.websocket.send(ws, frame)
	}

	// ── Turns ──

	/**
	 * Start a turn now, or queue it behind the running one. The third
	 * argument is the client's message id, or options (messageId,
	 * attachments, source, from, askOptions). A message id that was already
	 * accepted does not run again: the result has `duplicate: true`.
	 * It returns at once: the turn runs in the background and its text goes to
	 * the session's subscribers as events. Read the result later with
	 * `transcriptFor(session)` or the `afterTurn` hook.
	 *
	 * @returns `{ turnId, queued, messageId }`, plus `position` when queued and `duplicate: true` for a repeated message id
	 * @example
	 * ```typescript
	 * // (no-run) the turn calls the model
	 * const chat = container.server('chatService', { port: 4410, defaultAssistant: 'default' })
	 * await chat.start()
	 * const session = await chat.openSession(undefined, 'default')
	 * const first = chat.enqueueTurn(session, 'Summarize the open repair orders', { messageId: 'job-1', from: 'scheduler' })
	 * console.log(first)  // { turnId: '3ed0f7cc-...', queued: false, messageId: 'job-1' }
	 * const again = chat.enqueueTurn(session, 'Summarize the open repair orders', 'job-1')
	 * console.log(again)  // { turnId: '3ed0f7cc-...', queued: false, messageId: 'job-1', duplicate: true }
	 * ```
	 */
	enqueueTurn(
		session: ChatSession,
		text: string,
		messageIdOrOptions?: string | ChatEnqueueOptions,
	): { turnId: string; queued: boolean; messageId: string; position?: number; duplicate?: boolean } {
		const options: ChatEnqueueOptions = typeof messageIdOrOptions === 'string' ? { messageId: messageIdOrOptions } : (messageIdOrOptions || {})
		if (options.messageId) {
			const receipt = session.receipts.get(options.messageId)
			if (receipt) return { turnId: receipt.turnId, queued: false, messageId: options.messageId, duplicate: true }
			if (session.messageMeta.some((entry) => entry.id === options.messageId)) {
				return { turnId: '', queued: false, messageId: options.messageId, duplicate: true }
			}
		}
		const request: ChatTurnRequest = {
			turnId: this.container.utils.uuid(),
			text,
			messageId: options.messageId || `user:${this.container.utils.uuid()}`,
			timestamp: new Date().toISOString(),
			source: options.source || 'user',
			...(options.from ? { from: options.from } : {}),
			...(options.attachments?.length ? { attachments: options.attachments } : {}),
			...(options.askOptions ? { askOptions: options.askOptions } : {}),
		}
		session.receipts.set(request.messageId, { turnId: request.turnId, timestamp: request.timestamp })
		while (session.receipts.size > RECEIPT_LIMIT) session.receipts.delete(session.receipts.keys().next().value!)
		return this._submit(session, request)
	}

	private _submit(session: ChatSession, request: ChatTurnRequest) {
		this._clearIdle(session)
		if (session.turn || session.busy) {
			session.queue.push(request)
			const position = session.queue.length
			this.publish(session, {
				type: 'message_queued',
				sessionId: session.id,
				messageId: request.messageId,
				turnId: request.turnId,
				text: request.text,
				position,
				...(request.attachments?.length ? { attachments: request.attachments } : {}),
			})
			return { turnId: request.turnId, queued: true, messageId: request.messageId, position }
		}
		void this._runTurn(session, request)
		return { turnId: request.turnId, queued: false, messageId: request.messageId }
	}

	/**
	 * Run the session's failed turn again. The user message is not added a
	 * second time. Throws when there is nothing to retry, when `retryId`
	 * names a failure that is no longer the current one, or while a turn is
	 * running.
	 *
	 * @example
	 * ```typescript
	 * if (session.failedTurn?.retryable) chat.retryTurn(session, session.failedTurn.retryId)
	 * ```
	 */
	retryTurn(session: ChatSession, retryId?: string): { turnId: string; queued: boolean } {
		const lost = session._lostTurn
		if (lost && session.failedTurn?.retryId === lost.retryId) {
			// The assistant's process died with the turn, and its history went back
			// to before the message. There is no failed-turn record to retry from:
			// the same message is sent again.
			if (retryId && retryId !== lost.retryId) throw new Error('That failed turn is no longer current. Refresh and try again.')
			if (session.turn || session.busy || session.queue.length) throw new Error('A turn is running. Retry when it has finished.')
			session._lostTurn = null
			const again: ChatTurnRequest = { ...lost.request, turnId: this.container.utils.uuid() }
			if (!again.retry) again.resend = true
			const { turnId, queued } = this._submit(session, again)
			return { turnId, queued }
		}
		const record = (session._failedOn ?? session.assistant).failedTurn
		if (!record) throw new Error('There is no failed turn to retry')
		if (retryId && retryId !== record.id) throw new Error('That failed turn is no longer current. Refresh and try again.')
		if (!record.retryable) throw new Error('That failed turn cannot be retried')
		if (session.turn || session.busy || session.queue.length) throw new Error('A turn is running. Retry when it has finished.')
		const last = chatTranscriptFromMessages(session.assistant.messages || []).at(-1)
		const request: ChatTurnRequest = {
			turnId: this.container.utils.uuid(),
			text: last?.role === 'user' ? last.text : '',
			messageId: session.failedTurn?.retryId === record.id ? session.failedTurn.messageId : `user:${record.id}`,
			timestamp: new Date().toISOString(),
			source: 'retry',
			retry: true,
			retryId: record.id,
		}
		const { turnId, queued } = this._submit(session, request)
		return { turnId, queued }
	}

	/**
	 * Inject a message into the session's running turn. Publishes
	 * steer_accepted; steered follows when the model sees it, or
	 * steer_dropped when the turn ends first.
	 *
	 * @returns The accepted steer, or null when no turn is running
	 *
	 * @example
	 * ```typescript
	 * if (!chat.steer(session, 'Only look at src/')) chat.enqueueTurn(session, 'Only look at src/')
	 * ```
	 */
	steer(session: ChatSession, text: string, messageId?: string): ChatPendingSteer | null {
		const turn = session.turn
		if (!turn || turn.aborted) return null
		if (!turn.assistant.steer(text)) return null
		const steer: ChatPendingSteer = {
			messageId: messageId || `steer:${this.container.utils.uuid()}`,
			text,
			acceptedAt: new Date().toISOString(),
		}
		session.pendingSteers.push(steer)
		this.publish(session, { type: 'steer_accepted', sessionId: session.id, turnId: turn.id, messageId: steer.messageId, text })
		return steer
	}

	/**
	 * Stop the session's running turn and drop its queued messages. The turn
	 * ends with one turn_failed event (aborted: true), however many times
	 * abort is called.
	 *
	 * @returns False when no turn was running
	 *
	 * @example
	 * ```typescript
	 * chat.abort(session)
	 * ```
	 */
	abort(session: ChatSession): boolean {
		this._dropQueue(session, 'aborted')
		const turn = session.turn
		if (!turn) return false
		if (!turn.aborted) {
			turn.aborted = true
			turn.controller.abort()
			try {
				turn.assistant.abort()
			} catch {}
		}
		return true
	}

	/**
	 * Remove a queued message before it starts.
	 *
	 * @returns False when the message is not queued
	 *
	 * @example
	 * ```typescript
	 * chat.unqueue(session, messageId)
	 * ```
	 */
	unqueue(session: ChatSession, messageId: string): boolean {
		const index = session.queue.findIndex((entry) => entry.messageId === messageId)
		if (index < 0) return false
		session.queue.splice(index, 1)
		session.receipts.delete(messageId)
		this.publish(session, { type: 'message_dequeued', sessionId: session.id, messageId, reason: 'removed' })
		if (!session.turn) this._scheduleIdle(session)
		return true
	}

	/**
	 * Send a queued message into the running turn now, as a steer with the
	 * same message id. A message with attachments, or one the turn does not
	 * accept, moves to the front of the queue instead.
	 *
	 * @returns "steered", "front", or "missing" when the message is not queued
	 *
	 * @example
	 * ```typescript
	 * chat.sendNow(session, messageId)
	 * ```
	 */
	sendNow(session: ChatSession, messageId: string): 'steered' | 'front' | 'missing' {
		const index = session.queue.findIndex((entry) => entry.messageId === messageId)
		if (index < 0) return 'missing'
		const [entry] = session.queue.splice(index, 1) as [ChatTurnRequest]
		if (!entry.attachments?.length && !entry.retry && this.steer(session, entry.text, messageId)) {
			this.publish(session, { type: 'message_dequeued', sessionId: session.id, messageId, reason: 'steered' })
			return 'steered'
		}
		session.queue.unshift(entry)
		this.publish(session, {
			type: 'message_queued',
			sessionId: session.id,
			messageId,
			turnId: entry.turnId,
			text: entry.text,
			position: 1,
			...(entry.attachments?.length ? { attachments: entry.attachments } : {}),
		})
		return 'front'
	}

	private _dropQueue(session: ChatSession, reason: 'aborted' | 'cleared') {
		for (const entry of session.queue.splice(0)) {
			session.receipts.delete(entry.messageId)
			this.publish(session, { type: 'message_dequeued', sessionId: session.id, messageId: entry.messageId, reason })
		}
	}

	/** Abort the running turn, if any, and wait (a bounded time) for it to end. */
	private async _abortAndWait(session: ChatSession): Promise<void> {
		const turn = session.turn
		if (!turn) return
		this.abort(session)
		await Promise.race([turn.done, new Promise((resolve) => setTimeout(resolve, SETTLE_WAIT_MS))])
	}

	private get _resultLimit(): number {
		return this.options.resultLimit || RESULT_PREVIEW_LIMIT
	}

	private _userMeta(index: number, request: ChatTurnRequest): ChatMessageMeta {
		return {
			index,
			id: request.messageId,
			timestamp: request.timestamp,
			source: request.source,
			...(request.source === 'server' ? { kind: 'server' as const } : {}),
			...(request.from ? { from: request.from } : {}),
			...(request.attachments?.length ? { attachments: request.attachments } : {}),
		}
	}

	private async _runTurn(session: ChatSession, request: ChatTurnRequest): Promise<void> {
		let settle!: () => void
		const done = new Promise<void>((resolve) => { settle = resolve })
		const turn: ChatTurn = {
			id: request.turnId,
			partial: '',
			messageId: request.messageId,
			assistantMessageId: `assistant:${request.turnId}`,
			request,
			startedAt: new Date().toISOString(),
			// A retry runs where the failed turn ran: that assistant holds the failed-turn record.
			assistant: (request.retry && session._failedOn) || session.assistant,
			controller: new AbortController(),
			aborted: false,
			live: [],
			liveTruncated: false,
			segmentOpen: false,
			baseCount: chatTranscriptFromMessages(session.assistant.messages || []).length,
			baseMessages: (session.assistant.messages || []).length,
			generation: session.generation,
			tokensBefore: assistantTokens(session.assistant),
			deliveredSteers: [],
			done,
		}
		session.turn = turn
		this._clearIdle(session)
		this._countRunning()
		this.publish(session, {
			type: 'turn_start',
			sessionId: session.id,
			turnId: turn.id,
			text: request.text,
			messageId: request.messageId,
			assistantMessageId: turn.assistantMessageId,
			timestamp: request.timestamp,
			source: request.source,
			...(request.from ? { from: request.from } : {}),
			...(request.retry || request.resend ? { retry: true } : {}),
			...(request.attachments?.length ? { attachments: request.attachments } : {}),
		})
		this.emit('turnStart', session, turn.id, request.text)

		const ctx: ChatTurnContext = {
			session,
			turnId: turn.id,
			text: request.text,
			source: request.source,
			signal: turn.controller.signal,
			messageId: request.messageId,
			attachments: request.attachments || [],
			retry: !!(request.retry || request.resend),
		}
		let status: 'complete' | 'failed' | 'aborted' = 'complete'
		let answer = ''
		let error: any
		let unbind = () => {}
		let text = request.text
		let asked = false

		try {
			let askOptions = request.askOptions
			for (const hook of [...this._beforeTurn]) {
				const result = await hook(ctx)
				if (!result) continue
				if (result.askOptions) {
					askOptions = {
						...(askOptions || {}),
						...result.askOptions,
						...(askOptions?.providerOptions && result.askOptions.providerOptions
							? { providerOptions: { ...askOptions.providerOptions, ...result.askOptions.providerOptions } }
							: {}),
					}
				}
				if (result.providerOptions) {
					askOptions = { ...(askOptions || {}), providerOptions: { ...(askOptions?.providerOptions || {}), ...result.providerOptions } }
				}
				if (result.assistant) turn.assistant = result.assistant
				if (typeof result.text === 'string') text = result.text
			}
			if (turn.aborted) throw abortError()

			const assistant = turn.assistant
			turn.tokensBefore = assistantTokens(assistant)
			unbind = this._bindTurnEvents(session, turn, assistant)
			asked = true
			const reply = request.retry
				? await assistant.retryFailedTurn({ ...(askOptions || {}), expectId: request.retryId })
				: await assistant.ask(await this._questionFor(text, request.attachments), askOptions)
			if (turn.aborted) throw abortError()
			answer = typeof reply === 'string' ? reply : reply == null ? '' : JSON.stringify(reply)
		} catch (err: any) {
			error = err
			status = turn.aborted || isAbortError(err) ? 'aborted' : 'failed'
		}
		unbind()

		// Whatever the turn did not get to see is gone with it.
		for (const steer of session.pendingSteers.splice(0)) {
			this.publish(session, { type: 'steer_dropped', sessionId: session.id, turnId: turn.id, messageId: steer.messageId })
		}

		const assistant = turn.assistant
		const stale = turn.generation !== session.generation
		let terminal: ChatEvent
		try {
			// Inline file data was for the model, not for the record. Also on the error and abort paths.
			if (request.attachments?.length) this._stripInlineData(assistant, request.retry ? turn.baseMessages - 1 : turn.baseMessages)
			if (stale) {
				// The session was cleared while this turn ran. Nothing of it may reach the new thread.
				status = 'aborted'
				session.assistant.clearMessages()
				await this._history.deleteThread(session.threadId).catch(() => 0)
				session.persisted = false
				terminal = this._failedEvent(session, turn, error, true)
			} else if (status === 'complete') {
				if (assistant !== session.assistant) this._mirrorTurn(session, turn, text, answer)
				terminal = await this._completeTurn(session, turn, answer, assistant)
			} else {
				// A turn that never reached the model, or whose process died, left nothing behind.
				if (assistant !== session.assistant && asked && !isProcessFailure(error)) this._mirrorTurn(session, turn, text)
				terminal = await this._failTurn(session, turn, error, status === 'aborted', assistant)
			}
		} catch (err: any) {
			status = 'failed'
			error = err
			terminal = this._failedEvent(session, turn, err, false)
		}

		for (const cleanup of session._turnCleanups.splice(0)) {
			try {
				cleanup()
			} catch {}
		}
		session.turn = null
		session.pendingToolIds.clear()
		session.toolStartedAt.clear()
		session.busy = this._afterTurn.length > 0
		this._countRunning()

		this.publish(session, terminal)
		if (status === 'complete') this.emit('turnComplete', session, turn.id, answer)
		else this.emit('turnFailed', session, turn.id, error)

		for (const hook of [...this._afterTurn]) {
			try {
				await hook({ ...ctx, status, ...(status === 'complete' ? { answer } : { error }) })
			} catch (err) {
				this.emit('hookError', err, 'afterTurn')
			}
		}
		session.busy = false
		settle()

		const next = session.queue.shift()
		if (next) {
			this.publish(session, { type: 'message_dequeued', sessionId: session.id, messageId: next.messageId, reason: 'started' })
			void this._runTurn(session, next)
		} else {
			this._scheduleIdle(session)
		}
	}

	private async _completeTurn(session: ChatSession, turn: ChatTurn, answer: string, assistant: ChatAssistant): Promise<ChatEvent> {
		const completedAt = new Date().toISOString()
		this._recordTurnMeta(session, turn, completedAt, true)
		session.failedTurn = null
		session._lostTurn = null
		session._failedOn = null
		await this._persist(session)
		return {
			type: 'turn_complete',
			sessionId: session.id,
			turnId: turn.id,
			text: answer,
			usage: this.usageFor(session, turn.tokensBefore, assistant),
			messageId: turn.messageId,
			assistantMessageId: turn.assistantMessageId,
			timestamp: completedAt,
		}
	}

	private async _failTurn(session: ChatSession, turn: ChatTurn, error: any, aborted: boolean, assistant: ChatAssistant): Promise<ChatEvent> {
		this._recordTurnMeta(session, turn, new Date().toISOString(), false)
		if (aborted) return this._failedEvent(session, turn, error, true)
		session._failedOn = assistant !== session.assistant && !isProcessFailure(error) ? assistant : null

		if (isProcessFailure(error)) {
			// The assistant's process hung or died. The turn left nothing behind
			// (history is back to before the message), so there is nothing to
			// save, and the message can be sent again once a new process is up.
			const failure: ChatFailedTurn = {
				retryId: `ft:${turn.id}`,
				turnId: turn.id,
				messageId: turn.messageId,
				error: error?.message || String(error),
				errorClass: error.name,
				retryable: true,
				at: new Date().toISOString(),
			}
			session.failedTurn = failure
			session._lostTurn = { retryId: failure.retryId, request: turn.request }
			return {
				type: 'turn_failed',
				sessionId: session.id,
				turnId: turn.id,
				error: failure.error,
				aborted: false,
				errorClass: failure.errorClass,
				retryable: true,
				retryId: failure.retryId,
				messageId: turn.messageId,
				timestamp: failure.at,
			}
		}

		const record = assistant.failedTurn
		const failure: ChatFailedTurn = {
			retryId: record?.id || `ft:${turn.id}`,
			turnId: turn.id,
			messageId: turn.messageId,
			error: error?.message || String(error ?? 'Assistant error'),
			errorClass: record?.error?.name || error?.name || 'Error',
			// Only a failure the assistant recorded can be retried: anything else has no input to run again.
			retryable: record?.retryable === true,
			at: record?.at || new Date().toISOString(),
		}
		session.failedTurn = failure
		await this._persist(session)
		return {
			type: 'turn_failed',
			sessionId: session.id,
			turnId: turn.id,
			error: failure.error,
			aborted: false,
			errorClass: failure.errorClass,
			retryable: failure.retryable,
			retryId: failure.retryId,
			messageId: turn.messageId,
			timestamp: failure.at,
		}
	}

	private _failedEvent(session: ChatSession, turn: ChatTurn, error: any, aborted: boolean): ChatEvent {
		const message = aborted && !isAbortError(error) ? 'The turn was aborted' : (error?.message || String(error ?? 'The turn was aborted'))
		return {
			type: 'turn_failed',
			sessionId: session.id,
			turnId: turn.id,
			error: message,
			aborted,
			errorClass: aborted ? 'ConversationAbortError' : (error?.name || 'Error'),
			retryable: false,
			messageId: turn.messageId,
			timestamp: new Date().toISOString(),
		}
	}

	/**
	 * Copy a turn that ran on another assistant (a beforeTurn swap) into the
	 * session's own conversation: the user message and, when the turn
	 * completed, the final answer. Clients show the turn in the session, so
	 * it has to be in the session's transcript and saved with its thread.
	 */
	private _mirrorTurn(session: ChatSession, turn: ChatTurn, text: string, answer?: string): void {
		const request = turn.request
		// A retry answers the user message its failed turn already left here.
		if (!request.retry) {
			pushAssistantMessage(session.assistant, { role: 'user', content: request.attachments?.length ? promptWithAttachments(text, request.attachments) : text })
		}
		if (answer !== undefined) pushAssistantMessage(session.assistant, { role: 'assistant', content: answer })
	}

	/** Give this turn's transcript entries their ids: the user message, delivered steers, and (when complete) the reply. */
	private _recordTurnMeta(session: ChatSession, turn: ChatTurn, completedAt: string, complete: boolean): void {
		const request = turn.request
		const entries = chatTranscriptFromMessages(session.assistant.messages || [])
		if (entries.length < turn.baseCount) {
			// History was rewritten under the turn (compaction). Positions no longer mean anything.
			session.messageMeta = []
			return
		}
		const start = request.retry ? turn.baseCount - 1 : turn.baseCount
		if (start < 0 || entries[start]?.role !== 'user') return

		const byIndex = new Map<number, ChatMessageMeta>()
		for (const item of session.messageMeta) {
			if (Number.isInteger(item?.index) && item.index <= (request.retry ? start : start - 1)) byIndex.set(item.index, item)
		}
		if (!byIndex.has(start)) byIndex.set(start, this._userMeta(start, request))
		const userId = byIndex.get(start)!.id

		if (complete) {
			let lastAssistant = -1
			for (let index = entries.length - 1; index > start; index--) {
				if (entries[index]!.role === 'assistant') { lastAssistant = index; break }
			}
			const steers = turn.deliveredSteers
			let cursor = 0
			let earlier = 0
			for (let index = start + 1; index < entries.length; index++) {
				const entry = entries[index]!
				if (entry.role === 'assistant') {
					byIndex.set(index, {
						index,
						id: index === lastAssistant ? turn.assistantMessageId : `${turn.assistantMessageId}:pre${earlier++}`,
						timestamp: completedAt,
						replyTo: userId,
					})
					continue
				}
				// Steers flushed together land in one user message.
				let joined = ''
				for (let count = 1; cursor + count <= steers.length; count++) {
					joined += steers[cursor + count - 1]!.text
					if (joined !== entry.text) continue
					const steer = steers[cursor]!
					byIndex.set(index, { index, id: steer.messageId, timestamp: steer.timestamp, replyTo: userId, kind: 'steer' })
					cursor += count
					break
				}
			}
		}
		session.messageMeta = [...byIndex.values()].sort((a, b) => a.index - b.index)
	}

	/** Save the conversation and the chat metadata (message ids, settings, failed turn, host metadata) to the thread. */
	private _persist(session: ChatSession): Promise<void> {
		// One save at a time per session, in call order. Each save reads the
		// session when it runs, so the last one to finish holds the newest values.
		const run = session._saving.then(() => this._persistNow(session))
		session._saving = run
		return run
	}

	private async _persistNow(session: ChatSession): Promise<void> {
		const metadata: Record<string, any> = { ...session.metadata }
		// Explicitly undefined, not left out: save() merges over the stored metadata, and only an own key wins.
		for (const key of session._clearedMetadata) metadata[key] = undefined
		metadata.chatMessages = session.messageMeta
		metadata.chatSettings = Object.keys(session.settings).length ? session.settings : undefined
		metadata.failedChatTurn = session.failedTurn ?? undefined
		if (session.lastContextTokens !== undefined) metadata.lastContextTokens = session.lastContextTokens
		const generation = session.generation
		// A session that left memory has stopped its assistant. Asking it to save
		// would start it again.
		if (session._closed) return
		try {
			if (!(await this._saveMetadataOnly(session, metadata))) await session.assistant.save({ metadata })
			if (generation !== session.generation) {
				// Cleared while saving: the write must not bring the old thread back.
				await this._history.deleteThread(session.threadId).catch(() => 0)
				return
			}
			session.persisted = true
			session._clearedMetadata.clear()
		} catch (err) {
			this.emit('persistError', session, err)
		}
	}

	/**
	 * An isolated assistant whose child process is down (stopped for being
	 * idle) has nothing new to save but this metadata. Write it to the thread
	 * record here, so a settings change does not start a process.
	 */
	private async _saveMetadataOnly(session: ChatSession, metadata: Record<string, any>): Promise<boolean> {
		const assistant = session.assistant as any
		if (!assistant?.isRemote || assistant.processState !== 'exited' || !session.persisted || session.turn) return false
		const record = await this._history.findByThread(session.threadId).catch(() => null)
		if (!record) return false
		return !!(await this._history.updateMeta(record.id, { metadata }))
	}

	/** @internal Save now when the thread already has a record and no turn is running. Otherwise the next turn end saves. */
	async _persistSoon(session: ChatSession): Promise<void> {
		if (!session.persisted || session.turn) return
		await this._persist(session)
	}

	/** Build what the model gets for a user message: text, or content parts when attachments resolve to model input. */
	private async _questionFor(text: string, attachments?: ChatAttachment[]): Promise<string | any[]> {
		if (!attachments?.length) return text
		const prompt = promptWithAttachments(text, attachments)
		const resolve = this.options.resolveAttachment
		if (typeof resolve !== 'function') return prompt
		const parts: any[] = [{ type: 'text', text: prompt }]
		for (const attachment of attachments) {
			try {
				const part = await resolve(attachment)
				if (Array.isArray(part)) parts.push(...part.filter(Boolean))
				else if (part) parts.push(part)
			} catch (err: any) {
				parts.push({ type: 'text', text: `(The attachment ${attachment.path} could not be read: ${err?.message || err})` })
			}
		}
		return parts.length === 1 ? prompt : parts
	}

	/** Remove large non-text content parts from the user messages of the turn that just ran. */
	private _stripInlineData(assistant: ChatAssistant, fromIndex: number): void {
		const limit = this.options.inlineDataLimit || 4096
		const isLarge = (part: any) => part?.type !== 'text' && JSON.stringify(part ?? null).length > limit
		const messages = assistant.messages || []
		for (let index = messages.length - 1; index >= Math.max(0, fromIndex); index--) {
			const message = messages[index]
			if (message?.role !== 'user' || !Array.isArray(message.content) || !message.content.some(isLarge)) continue
			assistant.replaceMessage(index, (current: any) => {
				const kept = (current.content as any[]).filter((part) => !isLarge(part))
				return { ...current, content: kept.length === 1 && kept[0]?.type === 'text' ? kept[0].text : kept }
			})
		}
	}

	/** Keep the frames a client needs to rebuild the running turn. */
	private _recordLive(session: ChatSession, event: ChatEvent): void {
		const turn = session.turn
		if (!turn || (event as any).turnId !== turn.id) return
		switch (event.type) {
			case 'chunk': {
				turn.partial += event.text
				const last = turn.live[turn.live.length - 1]
				if (last?.type === 'chunk') {
					turn.live[turn.live.length - 1] = { ...last, text: last.text + event.text }
					return
				}
				break
			}
			case 'segment_end':
			case 'tool_start':
			case 'tool_end':
			case 'steered':
				break
			default:
				return
		}
		turn.live.push(event as ChatLiveEvent)
		const limit = this.options.liveBufferLimit || 2000
		while (turn.live.length > limit) {
			turn.live.shift()
			turn.liveTruncated = true
		}
	}

	private _countRunning() {
		let running = 0
		for (const session of this.sessions.values()) if (session.turn) running++
		this.state.set('runningTurns', running)
	}

	/** Turn the assistant's events into protocol frames for one turn. Returns the function that stops listening. */
	private _bindTurnEvents(session: ChatSession, turn: ChatTurn, a: ChatAssistant): () => void {
		const sessionId = session.id
		const turnId = turn.id
		const live = () => session.turn === turn
		const byCallId = new Map<string, string>()
		let callBaseline = turn.tokensBefore

		const onChunk = (text: string) => {
			if (!live()) return
			turn.segmentOpen = true
			this.publish(session, { type: 'chunk', sessionId, turnId, text })
		}
		const onReasoning = (text: string) => {
			if (live()) this.publish(session, { type: 'reasoning', sessionId, turnId, text })
		}
		const onSteered = (content: any) => {
			if (!live()) return
			const text = steerText(content)
			const index = session.pendingSteers.findIndex((steer) => steer.text === text)
			const steer = index >= 0 ? session.pendingSteers.splice(index, 1)[0]! : { messageId: `steer:${this.container.utils.uuid()}`, text }
			turn.deliveredSteers.push({ messageId: steer.messageId, text, timestamp: new Date().toISOString() })
			turn.segmentOpen = false
			this.publish(session, { type: 'steered', sessionId, turnId, text, messageId: steer.messageId })
		}
		const onToolCall = (name: string, args: any, callId?: string) => {
			if (!live()) return
			if (turn.segmentOpen) {
				turn.segmentOpen = false
				this.publish(session, { type: 'segment_end', sessionId, turnId })
			}
			// The provider's call id is the id the transcript shows for this call
			// later, so a client can match the live tool to the saved one.
			const named = typeof callId === 'string' && !!callId && !byCallId.has(callId)
			const toolId = named ? callId! : this.container.utils.uuid()
			if (named) byCallId.set(callId!, toolId)
			const queue = session.pendingToolIds.get(name) || []
			queue.push(toolId)
			session.pendingToolIds.set(name, queue)
			const startedAt = Date.now()
			session.toolStartedAt.set(toolId, startedAt)
			const argsText = capValue(args ?? {}, this._resultLimit)
			this.publish(session, {
				type: 'tool_start',
				sessionId,
				turnId,
				id: toolId,
				name,
				args,
				remote: session.remoteTools.has(name),
				startedAt,
				argsText: argsText.text,
				...(argsText.truncated ? { argsTruncated: true } : {}),
			})
		}
		const finish = (name: string, result: any, failed: boolean, callId?: string) => {
			if (!live()) return
			const queue = session.pendingToolIds.get(name) || []
			let toolId: string | undefined
			if (typeof callId === 'string' && byCallId.has(callId)) {
				// The assistant named the call: match by id, whatever order results arrive in.
				toolId = byCallId.get(callId)
				byCallId.delete(callId)
				const at = queue.indexOf(toolId!)
				if (at >= 0) queue.splice(at, 1)
			} else {
				toolId = queue.shift()
			}
			if (!toolId) return
			const raw = typeof result === 'string' ? result : (result?.message || JSON.stringify(result))
			const text = String(raw ?? '')
			const startedAt = session.toolStartedAt.get(toolId) || Date.now()
			session.toolStartedAt.delete(toolId)
			const endedAt = Date.now()
			const ok = !failed && !looksLikeToolError(text)
			const capped = capValue(text, this._resultLimit)
			this.publish(session, {
				type: 'tool_end',
				sessionId,
				turnId,
				id: toolId,
				name,
				ok,
				result: capped.text,
				durationMs: endedAt - startedAt,
				endedAt,
				...(ok ? {} : { error: toolErrorMessage(text) }),
				resultLength: capped.length,
			})
		}
		const onToolResult = (name: string, result: any, callId?: string) => finish(name, result, false, callId)
		const onToolError = (name: string, err: any, callId?: string) => finish(name, err, true, callId)
		// Each model call inside the turn ends with turnEnd, after its usage was
		// applied. The change since the last call is what one request cost: its
		// input is the context the model really saw.
		const onTurnEnd = () => {
			const now = assistantTokens(a)
			const prompt = now.prompt - callBaseline.prompt
			const completion = now.completion - callBaseline.completion
			callBaseline = now
			if (prompt > 0) session.lastContextTokens = prompt + completion
		}

		a.on('chunk', onChunk)
		a.on('reasoning', onReasoning)
		a.on('steered', onSteered)
		a.on('toolCall', onToolCall)
		a.on('toolResult', onToolResult)
		a.on('toolError', onToolError)
		a.on('turnEnd', onTurnEnd)
		return () => {
			a.off('chunk', onChunk)
			a.off('reasoning', onReasoning)
			a.off('steered', onSteered)
			a.off('toolCall', onToolCall)
			a.off('toolResult', onToolResult)
			a.off('toolError', onToolError)
			a.off('turnEnd', onTurnEnd)
		}
	}

	// ── Settings ──

	/**
	 * Merge settings into a session, apply them to its assistant, tell the
	 * subscribers (settings_updated) and the host (onSettings), and save them
	 * with the thread. A null value restores the assistant's default; inside
	 * `extra`, a null value removes that key.
	 * @param session - The session to change
	 * @param incoming - For example `{ model: 'gpt-5-mini' }` or `{ extra: { tone: 'short' } }`. Keys you leave out keep their value
	 * @param options.persist - Pass false to skip saving with the thread
	 * @returns The session's merged settings
	 * @example
	 * ```typescript
	 * // A folder with a CORE.md is an assistant. This one is enough to open a session.
	 * const fs = container.feature('fs')
	 * await fs.ensureFolder('assistants/default')
	 * await fs.writeFileAsync('assistants/default/CORE.md', 'You answer questions for a bicycle shop.\n')
	 *
	 * const port = await container.feature('networking').findOpenPort(4410)
	 * const chat = container.server('chatService', { port, defaultAssistant: 'default' })
	 * await chat.start()
	 * const session = await chat.openSession(undefined, 'default')
	 * console.log(chat.applySettings(session, { model: 'gpt-5-mini' })) // { model: 'gpt-5-mini' }
	 * console.log(chat.applySettings(session, { model: null }))         // {} (back to the assistant's default)
	 * await chat.stop()
	 * ```
	 */
	applySettings(session: ChatSession, incoming: ChatSettings, options: { persist?: boolean } = {}): ChatSettings {
		const a = session.assistant
		const merged: ChatSettings = { ...session.settings }
		const changed: string[] = []
		for (const [key, value] of Object.entries(incoming)) {
			if (value === undefined) continue
			if (key === 'extra') {
				const extra: Record<string, unknown> = { ...(merged.extra || {}) }
				for (const [name, item] of Object.entries(value as Record<string, unknown>)) {
					if (item === null) delete extra[name]
					else extra[name] = item
					changed.push(`extra.${name}`)
				}
				if (Object.keys(extra).length) merged.extra = extra
				else delete merged.extra
				continue
			}
			if (value === null) delete (merged as any)[key]
			else (merged as any)[key] = value
			changed.push(key)
		}

		const providerChanged = 'provider' in incoming && incoming.provider !== undefined
		const modelGiven = 'model' in incoming && incoming.model !== undefined
		if (providerChanged) a.setProvider(incoming.provider ?? session.defaults.provider ?? null)
		if (modelGiven || providerChanged) {
			// setProvider() already drops a model that belongs to the old provider.
			// The startup model only comes back when the session returns to the
			// startup provider; on any other provider it would name the wrong model.
			const onStartupProvider = (merged.provider ?? null) === (session.defaults.provider ?? null)
			const model = merged.model || (onStartupProvider ? session.defaults.model : '')
			if (model) a.setModel(model)
		}
		if ('reasoningEffort' in incoming && incoming.reasoningEffort !== undefined) setAssistantReasoningEffort(a, incoming.reasoningEffort ?? null)
		for (const key of CHAT_SAMPLING_KEYS) {
			const value = (incoming as any)[key]
			if (value === undefined) continue
			setConversationValue(a, key, value ?? session.defaults.sampling[key] ?? null)
		}

		session.settings = merged
		this.publish(session, { type: 'settings_updated', sessionId: session.id, settings: merged, model: assistantModel(a) })
		for (const handler of [...this._settingsHandlers]) {
			try {
				handler(session, merged, changed)
			} catch (err) {
				this.emit('hookError', err, 'onSettings')
			}
		}
		if (options.persist !== false) void this._persistSoon(session)
		return merged
	}

	// ── Client tools ──

	/**
	 * Mount tools a socket provides onto the session's assistant. Each call is
	 * forwarded to that socket. The service does this itself when a client calls
	 * `chat.registerTool(...)` on `chatServiceClient`; call it directly only from
	 * your own `handle()` handler. Throws when a server-side tool already has the name.
	 *
	 * @param session - The session whose assistant gets the tools
	 * @param ws - The socket that runs the tools
	 * @param tools - `{ name, description, parameters, timeoutMs? }` each. `parameters` is JSON Schema, not zod
	 * @returns The names of the tools this socket now provides on the session
	 * @example
	 * ```typescript
	 * const chat = container.server('chatService', { port: 4410, defaultAssistant: 'default' })
	 * // ctx.session is set when the request data has a sessionId:
	 * // client side: await client.request('shop.addTools', { sessionId: client.sessionId })
	 * chat.handle('shop.addTools', (input, ctx) => {
	 *   const names = chat.registerRemoteTools(ctx.session, ctx.ws, [{
	 *     name: 'readSelection',
	 *     description: 'Read the text the user has selected',
	 *     parameters: { type: 'object', properties: {} },
	 *   }])
	 *   return { names } // ['readSelection']
	 * })
	 * ```
	 */
	registerRemoteTools(session: ChatSession, ws: any, tools: ChatRemoteTool[]): string[] {
		for (const tool of tools) {
			const owner = session.remoteTools.get(tool.name)
			const serverTool = !owner && assistantHasTool(session.assistant, tool.name)
			if (serverTool) throw new Error(`Tool "${tool.name}" already exists on the server side of this assistant`)

			session.remoteTools.set(tool.name, { tool, ws })
			const schema = (z as any).fromJSONSchema({ type: 'object', properties: {}, ...tool.parameters }).describe(tool.description)
			const handler = (args: Record<string, unknown>) => this._callRemoteTool(session, tool.name, args)
			session.assistant.addTool(tool.name, handler, schema)
		}
		this._toolsChanged(session)
		return this._remoteToolNames(session, ws)
	}

	/**
	 * Remove tools a socket provides from the session's assistant.
	 *
	 * @param session - The session
	 * @param ws - The socket that provided the tools. Tools of other sockets are not touched
	 * @param names - The tools to remove. Leave it out to remove all of this socket's tools
	 * @returns The names of the tools this socket still provides
	 * @example
	 * ```typescript
	 * const chat = container.server('chatService', { port: 4410, defaultAssistant: 'default' })
	 * chat.handle('shop.dropTools', (input, ctx) => {
	 *   return { left: chat.unregisterRemoteTools(ctx.session, ctx.ws, ['readSelection']) } // { left: [] }
	 * })
	 * ```
	 */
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

	/** @internal Tell subscribers the assistant's tool list changed. */
	_toolsChanged(session: ChatSession) {
		this.publish(session, { type: 'tools_changed', sessionId: session.id, tools: assistantToolNames(session.assistant) })
	}

	private async _callRemoteTool(session: ChatSession, name: string, args: Record<string, unknown>): Promise<any> {
		const entry = session.remoteTools.get(name)
		if (!entry || entry.ws.readyState !== 1) {
			return { error: `The client that provides "${name}" is not connected` }
		}
		// toolCall fires right before the handler runs, so the newest pending id is this call's.
		const id = session.pendingToolIds.get(name)?.at(-1) || this.container.utils.uuid()
		const timeout = entry.tool.timeoutMs || this.options.toolTimeoutMs || 120_000
		return this._askSocket(entry.ws, 'tool_call', {
			sessionId: session.id,
			turnId: session.turn?.id || '',
			id,
			name,
			args,
		}, timeout)
	}

	/** Send an ask to one socket and wait for the frame that replies to it. */
	private _askSocket<R = any>(ws: any, type: string, data: any, timeoutMs: number, signal?: AbortSignal): Promise<R> {
		if (ws.readyState !== 1) return Promise.reject(new Error(`The client is not connected, so "${type}" was not sent`))
		const requestId = this.container.utils.uuid()
		return new Promise<R>((resolve, reject) => {
			const onAbort = () => {
				if (!this._asks.delete(requestId)) return
				clearTimeout(timer)
				reject(askAbortError(type))
			}
			// Every way an ask ends goes through one of these two, so the abort listener never outlives it.
			const settle = <T>(fn: (value: T) => void) => (value: T) => {
				signal?.removeEventListener('abort', onAbort)
				fn(value)
			}
			const timer = setTimeout(() => {
				this._asks.delete(requestId)
				settle(reject)(new Error(`ask("${type}") timed out after ${timeoutMs}ms: the client sent no reply`))
			}, timeoutMs)
			this._asks.set(requestId, { ws, type, resolve: settle(resolve), reject: settle(reject), timer })
			signal?.addEventListener('abort', onAbort, { once: true })
			this.sendFrame(ws, { type, data, requestId })
		})
	}

	private _settleAsk(message: any): void {
		const ask = this._asks.get(message.replyTo)
		if (!ask) return
		this._asks.delete(message.replyTo)
		clearTimeout(ask.timer)
		if (message.error) ask.reject(new Error(typeof message.error === 'string' ? message.error : JSON.stringify(message.error)))
		else ask.resolve(message.data)
	}

	// ── Threads ──

	/**
	 * Persisted threads, newest first. Each carries the sessionId to resume it
	 * with init, whether a turn is running on it, and its public metadata.
	 * `metadata` keeps only threads whose public metadata has those values (or
	 * for which the function returns true).
	 *
	 * @example
	 * ```typescript
	 * const threads = await chat.listThreads('default', { metadata: { project: 'apollo' } })
	 * ```
	 */
	async listThreads(
		assistantName?: string,
		options: { metadata?: Record<string, unknown> | ((metadata: Record<string, unknown>, thread: ChatThreadSummary) => boolean) } = {},
	): Promise<ChatThreadSummary[]> {
		const manager = this.assistantsManager
		const allowed = this.assistantNames
		const names: string[] = assistantName ? (allowed.includes(assistantName) ? [assistantName] : []) : allowed
		const out: ChatThreadSummary[] = []
		const add = (name: string, sessionId: string, meta: any) => {
			const session = this.sessions.get(sessionId)
			const live = session && session.threadId === meta.thread ? session : undefined
			out.push({
				threadId: meta.thread,
				sessionId,
				assistant: name,
				title: meta.title || 'Untitled',
				messageCount: meta.messageCount || 0,
				updatedAt: meta.updatedAt || meta.createdAt || '',
				turnInProgress: !!live?.turn,
				metadata: publicMetadataOf(live ? live.metadata : (meta.metadata || {})),
			})
		}

		if (typeof this.options.threadId === 'function') {
			const parse = this.options.sessionIdFromThread
			if (typeof parse !== 'function') throw new Error('The threadId option needs its inverse, sessionIdFromThread, to list threads')
			const metas = await this._history.list().catch(() => [])
			for (const meta of metas as any[]) {
				if (!meta?.thread) continue
				const parsed = parse(meta.thread)
				if (!parsed) continue
				const sessionId = typeof parsed === 'string' ? parsed : parsed.sessionId
				const name = (typeof parsed === 'object' && parsed.assistant) || names.find((candidate) => this.threadIdFor(candidate, sessionId) === meta.thread)
				if (!sessionId || !name || !names.includes(name)) continue
				add(name, sessionId, meta)
			}
		} else {
			for (const name of names) {
				const prefix = manager.threadPrefixFor(name)
				const metas = await manager.loadAssistantHistory(name).catch(() => [])
				for (const meta of metas as any[]) {
					if (!meta?.thread?.startsWith(prefix)) continue
					add(name, meta.thread.slice(prefix.length), meta)
				}
			}
		}

		const filter = options.metadata
		const kept = !filter ? out : out.filter((thread) => {
			const metadata = thread.metadata || {}
			if (typeof filter === 'function') return filter(metadata, thread)
			return Object.entries(filter).every(([key, value]) => metadata[key] === value)
		})
		return kept.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
	}

	private _threadTarget(sessionId: string, assistantName?: string): { name: string; threadId: string; session?: ChatSession } {
		const inMemory = this.sessions.get(sessionId)
		const name = assistantName || inMemory?.assistantName || this.defaultAssistantName
		if (!name) throw new Error('No assistant name given and no assistants are available')
		if (!this.assistantNames.includes(name)) throw new Error(`Unknown assistant "${name}". Available: ${this.assistantNames.join(', ') || '(none)'}`)
		const session = inMemory && inMemory.assistantName === name ? inMemory : undefined
		return { name, threadId: session?.threadId || this.threadIdFor(name, sessionId), session }
	}

	/**
	 * Delete a persisted thread. A session in memory for it is aborted,
	 * stopped and dropped. Every connection gets a thread_deleted event.
	 *
	 * @returns False when there was nothing to delete
	 *
	 * @example
	 * ```typescript
	 * await chat.deleteThread(sessionId, 'default')
	 * ```
	 */
	async deleteThread(sessionId: string, assistantName?: string): Promise<boolean> {
		const { name, threadId, session } = this._threadTarget(sessionId, assistantName)
		if (session) {
			// A new generation, so nothing the old turn still writes can bring the thread back.
			session.generation++
			await this.dropSession(session.id, 'deleted')
		}
		const removed = await this._history.deleteThread(threadId).catch(() => 0)
		this.broadcast({ type: 'thread_deleted', sessionId, threadId, assistant: name })
		return !!session || removed > 0
	}

	/**
	 * Give a persisted thread a title. Every connection gets a
	 * thread_renamed event.
	 *
	 * @returns False when the thread has no record yet
	 *
	 * @example
	 * ```typescript
	 * await chat.renameThread(sessionId, 'Quarterly report draft')
	 * ```
	 */
	async renameThread(sessionId: string, title: string, assistantName?: string): Promise<boolean> {
		const { name, threadId } = this._threadTarget(sessionId, assistantName)
		const record = await this._history.findByThread(threadId).catch(() => null)
		if (!record) return false
		await this._history.updateMeta(record.id, { title })
		this.broadcast({ type: 'thread_renamed', sessionId, threadId, assistant: name, title })
		return true
	}

	/**
	 * Erase a session's conversation and its thread. The session gets a new
	 * generation: a turn that was running is aborted, and nothing it still
	 * writes can land in the cleared thread.
	 * The session itself stays in memory with the same id. Subscribers get a
	 * `session_cleared` event. To remove the session from memory use `dropSession(id)`.
	 *
	 * @example
	 * ```typescript
	 * // A folder with a CORE.md is an assistant. This one is enough to open a session.
	 * const fs = container.feature('fs')
	 * await fs.ensureFolder('assistants/default')
	 * await fs.writeFileAsync('assistants/default/CORE.md', 'You answer questions for a bicycle shop.\n')
	 *
	 * const port = await container.feature('networking').findOpenPort(4410)
	 * const chat = container.server('chatService', { port, defaultAssistant: 'default' })
	 * await chat.start()
	 * const session = await chat.openSession(undefined, 'default')
	 * await chat.clearSession(session)
	 * console.log(session.generation, chat.transcriptFor(session)) // 1 []
	 * await chat.stop()
	 * ```
	 */
	async clearSession(session: ChatSession): Promise<void> {
		session.generation++
		this._dropQueue(session, 'cleared')
		await this._abortAndWait(session)
		session.assistant.clearMessages()
		session.messageMeta = []
		session.failedTurn = null
		session._lostTurn = null
		session._failedOn = null
		session.pendingSteers = []
		session.receipts.clear()
		session.lastContextTokens = undefined
		await this._history.deleteThread(session.threadId).catch(() => 0)
		session.persisted = false
		this.publish(session, { type: 'session_cleared', sessionId: session.id, generation: session.generation })
	}

	// ── Idle sessions ──

	private _clearIdle(session: ChatSession) {
		if (session._idleTimer) clearTimeout(session._idleTimer)
		session._idleTimer = null
	}

	private _isIdle(session: ChatSession): boolean {
		return !session.subscribers.size && !session.turn && !session.busy && !session.queue.length
	}

	/** Start the idle clock for a session nobody is using. */
	private _scheduleIdle(session: ChatSession) {
		this._clearIdle(session)
		const ms = this.options.idleTimeoutMs
		if (!ms || ms <= 0 || !this._isIdle(session) || this.sessions.get(session.id) !== session) return
		session._idleTimer = setTimeout(() => {
			session._idleTimer = null
			if (this._isIdle(session) && this.sessions.get(session.id) === session) void this.dropSession(session.id, 'idle')
		}, ms)
		session._idleTimer?.unref?.()
	}

	// ── Sockets ──

	private _isAuthed(ws: any): boolean {
		return !this.options.token || this._authed.has(ws)
	}

	private _onConnection(ws: any) {
		this._socketSessions.set(ws, new Set())
		this.state.set('connections', this._socketSessions.size)
		ws.on?.('close', () => this._onDisconnect(ws))
		// Registered before the websocket server's own listener, so a binary
		// frame is marked before that listener tries to read it as JSON.
		// The mark belongs to one frame. It is set or cleared here for every
		// frame, never on a timer or a microtask: two frames that arrive in one
		// read are handled in the same tick, so a mark that outlives its frame
		// would drop the JSON frame behind a binary one.
		ws.on?.('message', (raw: any, isBinary?: boolean) => {
			if (isBinary !== true) {
				this._binaryFrame.delete(ws)
				return
			}
			this._binaryFrame.add(ws)
			this._onBinary(ws, raw)
		})
	}

	private _onBinary(ws: any, data: any) {
		if (!this._binaryHandlers.length || !this._isAuthed(ws)) return
		const sessions = [...(this._socketSessions.get(ws) || [])].map((id) => this.sessions.get(id)).filter(Boolean) as ChatSession[]
		for (const handler of [...this._binaryHandlers]) {
			try {
				handler(ws, data, { server: this, sessions })
			} catch (err) {
				this.emit('hookError', err, 'onBinary')
			}
		}
	}

	private _onDisconnect(ws: any) {
		for (const [id, ask] of this._asks) {
			if (ask.ws !== ws) continue
			this._asks.delete(id)
			clearTimeout(ask.timer)
			ask.reject(new Error(`The client disconnected before answering "${ask.type}"`))
		}
		for (const sessionId of [...(this._socketSessions.get(ws) || [])]) {
			const session = this.sessions.get(sessionId)
			if (session) this._unsubscribe(ws, session)
		}
		this._socketSessions.delete(ws)
		this.websocket.connections.delete(ws)
		this.state.set('connections', this._socketSessions.size)
	}

	private _subscribe(ws: any, session: ChatSession, capabilities?: Record<string, unknown>) {
		const joined = !session.subscribers.has(ws)
		session.subscribers.add(ws)
		session.capabilities.set(ws, capabilities || session.capabilities.get(ws) || {})
		this._socketSessions.get(ws)?.add(session.id)
		this._clearIdle(session)
		if (joined) this.emit('subscribersChanged', session, { joined: ws })
	}

	private _unsubscribe(ws: any, session: ChatSession, options: { quiet?: boolean } = {}) {
		if (!session.subscribers.has(ws)) return
		this.unregisterRemoteTools(session, ws)
		session.subscribers.delete(ws)
		session.capabilities.delete(ws)
		this._socketSessions.get(ws)?.delete(session.id)
		this.emit('subscribersChanged', session, { left: ws })
		if (!options.quiet) this._scheduleIdle(session)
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
		// delete(), not has(): the mark is used once, by the frame that set it.
		if (this._binaryFrame.delete(ws)) return
		if (!data || typeof data !== 'object' || ArrayBuffer.isView(data) || data instanceof ArrayBuffer) return
		if (data.replyTo) {
			this._settleAsk(data)
			return
		}
		if (!data.type) return
		const type = String(data.type)

		if (!data.requestId) {
			// A one-way frame: nothing to reply to.
			const handler = this._eventHandlers.get(type)
			if (!handler || !this._isAuthed(ws)) return
			const input = data.data ?? data
			const candidate = typeof input?.sessionId === 'string' ? this.sessions.get(input.sessionId) : undefined
			const session = candidate?.subscribers.has(ws) ? candidate : undefined
			try {
				await handler(input, { ws, server: this, session })
			} catch (err) {
				this.emit('hookError', err, 'handleEvent')
			}
			return
		}

		if (!this._isAuthed(ws) && type !== 'auth') {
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
				this._subscribe(ws, session, input.capabilities)
				return this.snapshot(session, ws, { transcriptLimit: input.transcriptLimit })
			}
			case 'user_message': {
				const session = this._sessionFor(ws, input.sessionId)
				const attachments: ChatAttachment[] = input.attachments || []
				if (!String(input.text || '').trim() && !attachments.length) throw new Error('Invalid user_message request: send text, attachments, or both')
				return this.enqueueTurn(session, input.text, { messageId: input.messageId, attachments })
			}
			case 'steer': {
				const steer = this.steer(this._sessionFor(ws, input.sessionId), input.text, input.messageId)
				return { accepted: !!steer, ...(steer ? { messageId: steer.messageId } : input.messageId ? { messageId: input.messageId } : {}) }
			}
			case 'abort':
				return { aborted: this.abort(this._sessionFor(ws, input.sessionId)) }
			case 'unqueue':
				return { removed: this.unqueue(this._sessionFor(ws, input.sessionId), input.messageId) }
			case 'send_now':
				return { result: this.sendNow(this._sessionFor(ws, input.sessionId), input.messageId) }
			case 'retry_turn':
				return this.retryTurn(this._sessionFor(ws, input.sessionId), input.retryId)
			case 'set_settings':
				return this.applySettings(this._sessionFor(ws, input.sessionId), ChatSettingsSchema.parse(input.settings))
			case 'register_tools':
				return { tools: this.registerRemoteTools(this._sessionFor(ws, input.sessionId), ws, input.tools) }
			case 'unregister_tools':
				return { tools: this.unregisterRemoteTools(this._sessionFor(ws, input.sessionId), ws, input.names) }
			case 'history':
				return this.historyPage(this._sessionFor(ws, input.sessionId), { before: input.before, limit: input.limit })
			case 'threads':
				return { threads: await this.listThreads(input.assistant, { metadata: input.metadata }) }
			case 'delete_thread':
				return { deleted: await this.deleteThread(input.sessionId, input.assistant) }
			case 'rename_thread':
				return { renamed: await this.renameThread(input.sessionId, input.title, input.assistant) }
			case 'clear_session':
				await this.clearSession(this._sessionFor(ws, input.sessionId))
				return { cleared: true }
			case 'close': {
				this._unsubscribe(ws, this._sessionFor(ws, input.sessionId))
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

		const uiPath = this.uiPath
		if (uiPath) mountChatUi(app, this.container, { path: uiPath, basePath: base })

		const guard = async (req: any, res: any, next: any) => {
			const authorize = this.options.authorize
			const token = this.options.token
			if (typeof authorize === 'function') {
				let allowed = false
				try {
					allowed = !!(await authorize(req))
				} catch {}
				if (allowed) return next()
				if (!token) return res.status(401).json({ error: 'Unauthorized' })
			}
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
		const pageOptions = (req: any) => ({
			before: typeof req.query?.before === 'string' && req.query.before ? req.query.before : undefined,
			limit: req.query?.limit !== undefined && req.query.limit !== '' ? Number(req.query.limit) : undefined,
		})

		app.get(`${base}/health`, wrap(() => ({ ok: true, wsPath: this.wsPath, auth: !!this.options.token })))
		app.get(`${base}/info`, wrap(() => ({
			ok: true,
			protocolVersion: CHAT_PROTOCOL_VERSION,
			wsPath: this.wsPath,
			auth: !!this.options.token || typeof this.options.authorize === 'function',
			isolation: this.isolation,
			assistants: this.assistantNames,
			allowList: this.options.assistants?.length ? [...this.options.assistants] : null,
			defaultAssistant: this.defaultAssistantName,
		})))
		app.get(`${base}/protocol`, wrap(() => chatProtocolJSONSchema()))
		app.get(`${base}/assistants`, guard, wrap(() => ({
			assistants: this.assistantNames,
			defaultAssistant: this.defaultAssistantName,
		})))
		app.get(`${base}/threads`, guard, wrap(async (req) => {
			let metadata: Record<string, unknown> | undefined
			if (typeof req.query?.metadata === 'string' && req.query.metadata) {
				try {
					metadata = JSON.parse(req.query.metadata)
				} catch {
					throw new Error('The metadata query parameter must be JSON')
				}
			}
			return { threads: await this.listThreads(req.query?.assistant, { metadata }) }
		}))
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
			if (session) return this.historyPage(session, pageOptions(req))
			const assistant = req.query?.assistant || this.defaultAssistantName
			if (!assistant || !this.assistantNames.includes(assistant)) throw Object.assign(new Error('No such session'), { status: 404 })
			const record = await this._history.findByThread(this.threadIdFor(assistant, req.params.sessionId))
			if (!record) throw Object.assign(new Error('No such session'), { status: 404 })
			const entries = applyMessageIdentity(
				chatEntriesFromMessages(record.messages || [], this._resultLimit),
				Array.isArray(record.metadata?.chatMessages) ? record.metadata.chatMessages : [],
				{ sessionId: req.params.sessionId, baseMs: Date.parse(record.createdAt || '') || 0 },
			)
			return pageTranscript(entries, pageOptions(req))
		}))
	}
}

function removeFrom<T>(list: T[], item: T): void {
	const index = list.indexOf(item)
	if (index >= 0) list.splice(index, 1)
}

function matchesSocket(filter: ChatSocketFilter | undefined, ws: any): boolean {
	if (filter === undefined || filter === null) return true
	if (typeof filter === 'function') return !!filter(ws)
	if (Array.isArray(filter)) return filter.includes(ws)
	return filter === ws
}

function isAbortError(err: any): boolean {
	return err?.name === 'ConversationAbortError' || err?.name === 'AbortError'
}

/** True for the errors a process-isolated assistant rejects with when its child process hung or died. */
function isProcessFailure(err: any): boolean {
	return err?.name === 'AssistantProcessHangError' || err?.name === 'AssistantProcessExitError'
}

/** What askClient() rejects with when its signal aborts. */
function askAbortError(type: string): Error {
	return Object.assign(new Error(`ask("${type}") was aborted`), { name: 'AbortError' })
}

function abortError(): Error {
	return Object.assign(new Error('The turn was aborted'), { name: 'ConversationAbortError' })
}

/** The message inside a tool error envelope, or the text itself. */
function toolErrorMessage(text: string): string {
	if (text.startsWith('{"error"')) {
		try {
			const parsed = JSON.parse(text)
			if (typeof parsed?.error === 'string') return parsed.error
		} catch {}
	}
	return text.length > 500 ? `${text.slice(0, 500)}…` : text
}

/** Metadata a client may see: every key that does not start with "_". */
function publicMetadataOf(metadata: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(metadata || {})) {
		if (key.startsWith('_') || RESERVED_METADATA_KEYS.has(key) || value === undefined) continue
		out[key] = value
	}
	return out
}

export default ChatServiceServer
