import { z } from 'zod'

// The chatService wire protocol. The server (src/servers/chat-service.ts) and
// the client (src/clients/chat-service.ts) both import these schemas, and the
// server publishes them as JSON Schema at GET <basePath>/protocol, so the two
// sides cannot drift. Keep this module pure zod: the browser bundle imports it.
//
// Transport: requests ride the luca websocket ask/reply envelope
// ({ type, data, requestId } -> { replyTo, data | error }). Pushed events are
// plain frames ({ type, sessionId, ... }). The server calls a client tool with
// an ask of type 'tool_call'; the client replies with the tool's result. A
// host application can send its own asks the same way (server.askClient).
//
// Version 2 added message ids, attachments, queue control, steer results,
// failed turns with retry, the live replay buffer, richer usage and tool
// events, and thread management. Every version 1 field is still sent; the
// ones version 2 replaces are marked "Deprecated" in their description.

export const CHAT_PROTOCOL_VERSION = 2

export const ChatSettingsSchema = z.object({
	model: z.string().nullable().optional().describe('Model the next turn requests. Null restores the assistant default.'),
	provider: z.string().nullable().optional().describe('Provider id to route through (see modelProviders). Null restores the assistant default.'),
	reasoningEffort: z.enum(['minimal', 'low', 'medium', 'high', 'xhigh']).nullable().optional().describe('How hard a thinking model reasons. Null = model default.'),
	maxTokens: z.number().nullable().optional().describe('Maximum output tokens per completion. Null restores the assistant default.'),
	temperature: z.number().nullable().optional().describe('Sampling temperature (0-2). Null restores the assistant default.'),
	topP: z.number().nullable().optional().describe('Nucleus sampling cutoff (0-1). Null restores the assistant default.'),
	topK: z.number().nullable().optional().describe('Top-K sampling, for local and Anthropic models. Null restores the assistant default.'),
	frequencyPenalty: z.number().nullable().optional().describe('Frequency penalty (-2 to 2). Null restores the assistant default.'),
	presencePenalty: z.number().nullable().optional().describe('Presence penalty (-2 to 2). Null restores the assistant default.'),
	stop: z.array(z.string()).nullable().optional().describe('Stop sequences. Null restores the assistant default.'),
	extra: z.record(z.string(), z.unknown()).optional().describe('Settings the host application defines. Merged key by key; a null value clears that key. The server stores them and tells the host through onSettings.'),
}).describe('Per-session overrides. The server merges the keys you send; null clears one.')
export type ChatSettings = z.infer<typeof ChatSettingsSchema>

/** Setting keys that map to sampling state on the conversation. */
export const CHAT_SAMPLING_KEYS = ['maxTokens', 'temperature', 'topP', 'topK', 'frequencyPenalty', 'presencePenalty', 'stop'] as const

export const ChatRemoteToolSchema = z.object({
	name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).describe('Tool name the model sees. Letters, digits, _ and - only.'),
	description: z.string().describe('What the tool does, for the model.'),
	parameters: z.record(z.string(), z.unknown()).default({ type: 'object', properties: {} }).describe('JSON Schema (type: object) for the arguments.'),
	timeoutMs: z.number().int().positive().optional().describe('How long the server waits for the client to answer a call. Default: the server option toolTimeoutMs.'),
}).describe('A tool that runs in the client. The model calls it on the server, the server forwards the call over the socket.')
export type ChatRemoteTool = z.infer<typeof ChatRemoteToolSchema>

export const ChatAttachmentSchema = z.object({
	kind: z.string().describe('What the file is: "image", "video", "audio" or "file".'),
	path: z.string().describe('Where the host can find the file: a path or URL the host understands. The server never reads it.'),
	mimeType: z.string().optional().describe('MIME type, e.g. "image/png".'),
	alt: z.string().optional().describe('Short description, used as the alt text of the reference kept in history.'),
	filename: z.string().optional().describe('Display name.'),
	bytes: z.number().optional().describe('File size in bytes.'),
}).describe('A file sent with a user message. The server option resolveAttachment turns it into model input.')
export type ChatAttachment = z.infer<typeof ChatAttachmentSchema>

const tokenCounts = {
	prompt: z.number().describe('Input tokens.'),
	completion: z.number().describe('Output tokens.'),
	total: z.number().describe('Input plus output tokens.'),
	cachedTokens: z.number().optional().describe('Input tokens served from the provider cache.'),
	reasoningTokens: z.number().optional().describe('Output tokens spent on reasoning.'),
}

export const ChatTokenUsageSchema = z.object({
	...tokenCounts,
	turn: z.object(tokenCounts).nullable().optional().describe('Counts for the turn that just finished. Null in a snapshot.'),
	cost: z.number().optional().describe('Estimated cost of the session so far, in dollars.'),
	contextTokens: z.number().optional().describe('Tokens the model saw on its last call: the size of the context now.'),
	contextExact: z.boolean().optional().describe('True when contextTokens came from the provider, false when it is an estimate.'),
	contextWindow: z.number().optional().describe('Context window of the current model, in tokens.'),
}).describe('Token counts. The top-level prompt, completion and total cover the whole session.')
export type ChatTokenUsage = z.infer<typeof ChatTokenUsageSchema>

export const ChatTranscriptToolSchema = z.object({
	id: z.string(),
	name: z.string(),
	args: z.string().optional().describe('Arguments as JSON text.'),
	result: z.string().optional().describe('Result text the model saw, capped.'),
	ok: z.boolean().optional().describe('False when the tool failed.'),
})
export type ChatTranscriptTool = z.infer<typeof ChatTranscriptToolSchema>

export const ChatTranscriptPartSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('text'), text: z.string() }).describe('A block of answer text.'),
	z.object({ type: z.literal('tool'), id: z.string().describe('Id of an entry in tools.') }).describe('A tool call, at the place it happened.'),
])
export type ChatTranscriptPart = z.infer<typeof ChatTranscriptPartSchema>

export const ChatTranscriptEntrySchema = z.object({
	id: z.string().optional().describe('Stable message id. For a user message it is the messageId the client sent.'),
	timestamp: z.string().optional().describe('ISO time the message was sent (user) or finished (assistant).'),
	role: z.enum(['user', 'assistant']),
	text: z.string(),
	replyTo: z.string().optional().describe('Assistant entries: id of the user message this answers.'),
	kind: z.enum(['steer', 'server']).optional().describe('User entries only. steer = sent into a running turn. server = put in by the server (wake).'),
	from: z.string().optional().describe('Who sent a server message.'),
	attachments: z.array(ChatAttachmentSchema).optional().describe('Files sent with a user message.'),
	tools: z.array(ChatTranscriptToolSchema).optional().describe('Tool calls the assistant made in this reply, in order.'),
	parts: z.array(ChatTranscriptPartSchema).optional().describe('Assistant entries: text blocks and tool calls in the order they happened.'),
}).describe('One user message, or one assistant reply with the tool calls it made.')
export type ChatTranscriptEntry = z.infer<typeof ChatTranscriptEntrySchema>

export const ChatSessionStatusSchema = z.enum(['idle', 'running']).describe('running = a turn is in progress.')
export type ChatSessionStatus = z.infer<typeof ChatSessionStatusSchema>

export const ChatQueuedMessageSchema = z.object({
	messageId: z.string(),
	turnId: z.string().describe('The turn this message becomes when it starts.'),
	text: z.string(),
	position: z.number().int().describe('1 = next to run.'),
	attachments: z.array(ChatAttachmentSchema).optional(),
}).describe('A user message waiting behind the running turn.')
export type ChatQueuedMessage = z.infer<typeof ChatQueuedMessageSchema>

export const ChatFailedTurnSchema = z.object({
	retryId: z.string().describe('Pass to retry_turn to retry exactly this failure.'),
	turnId: z.string(),
	messageId: z.string().describe('The user message whose turn failed.'),
	error: z.string().describe('Error message to show.'),
	errorClass: z.string().describe('Error name, e.g. "RateLimitError".'),
	retryable: z.boolean().describe('False when the assistant kept no record to retry from.'),
	at: z.string().describe('ISO time of the failure.'),
}).describe('The last turn failed and can be retried. Cleared by the next turn that completes.')
export type ChatFailedTurn = z.infer<typeof ChatFailedTurnSchema>

export const ChatThreadSummarySchema = z.object({
	threadId: z.string(),
	sessionId: z.string().describe('Pass to init to resume this thread.'),
	assistant: z.string(),
	title: z.string(),
	messageCount: z.number().int(),
	updatedAt: z.string(),
	turnInProgress: z.boolean().optional().describe('True when the session is in memory and running a turn.'),
	metadata: z.record(z.string(), z.unknown()).optional().describe('Public metadata the host stored on the thread. Keys that start with "_" are never sent.'),
})
export type ChatThreadSummary = z.infer<typeof ChatThreadSummarySchema>

// ── Requests (client -> server, via ask) ──

const sessionRef = { sessionId: z.string().describe('From the init reply.') }
const threadRef = {
	sessionId: z.string().describe('Session id of the thread, from a thread summary.'),
	assistant: z.string().optional().describe('Assistant the thread belongs to. Default: the open session, or the server default.'),
}

// Declared here, used by the snapshot below and the union further down.
const base = { sessionId: z.string() }
const turn = { ...base, turnId: z.string() }

const turnStartEvent = z.object({
	type: z.literal('turn_start'),
	...turn,
	text: z.string(),
	messageId: z.string().optional().describe('Id of the user message. The id the client sent, or one the server made.'),
	assistantMessageId: z.string().optional().describe('Id the reply will have in the transcript.'),
	timestamp: z.string().optional().describe('ISO time the user message was accepted.'),
	source: z.string().optional().describe('"user", "server" (wake), "retry", or a name the host chose.'),
	from: z.string().optional().describe('Who sent a server message.'),
	retry: z.boolean().optional().describe('True when this turn retries a failed one. No new user message was added.'),
	attachments: z.array(ChatAttachmentSchema).optional(),
}).describe('A turn began for this user message.')

const chunkEvent = z.object({ type: z.literal('chunk'), ...turn, text: z.string() }).describe('Streamed answer text.')
const reasoningEvent = z.object({ type: z.literal('reasoning'), ...turn, text: z.string() }).describe('Streamed thinking text. Never part of the answer. With the server option gateReasoning, only sockets that set capabilities.reasoning get it.')
const segmentEndEvent = z.object({ type: z.literal('segment_end'), ...turn }).describe('Text stopped and a tool call follows. Close the current text block.')

const toolStartEvent = z.object({
	type: z.literal('tool_start'),
	...turn,
	id: z.string(),
	name: z.string(),
	args: z.unknown(),
	remote: z.boolean().describe('True when a client runs this tool.'),
	startedAt: z.number().optional().describe('Epoch milliseconds.'),
	argsText: z.string().optional().describe('Arguments as JSON text, capped.'),
	argsTruncated: z.boolean().optional().describe('True when argsText was cut.'),
})

const toolEndEvent = z.object({
	type: z.literal('tool_end'),
	...turn,
	id: z.string(),
	name: z.string(),
	ok: z.boolean(),
	result: z.string().optional().describe('Capped.'),
	durationMs: z.number(),
	endedAt: z.number().optional().describe('Epoch milliseconds.'),
	error: z.string().optional().describe('Error message, when ok is false.'),
	resultLength: z.number().optional().describe('Length of the result before the cap, so a client can say how much was cut.'),
})

const steeredEvent = z.object({
	type: z.literal('steered'),
	...turn,
	text: z.string(),
	messageId: z.string().optional().describe('Id from the steer request.'),
}).describe('A steer reached the model. It is now a user message in the transcript.')

/** The event frames a running turn keeps for replay. */
export const ChatLiveEventSchema = z.discriminatedUnion('type', [chunkEvent, segmentEndEvent, toolStartEvent, toolEndEvent, steeredEvent])
export type ChatLiveEvent = z.infer<typeof ChatLiveEventSchema>

export const ChatSessionSnapshotSchema = z.object({
	protocolVersion: z.number().optional().describe('CHAT_PROTOCOL_VERSION of the server.'),
	sessionId: z.string(),
	assistant: z.string().describe('Assistant name from assistantsManager.'),
	threadId: z.string().describe('conversationHistory thread the session persists to.'),
	generation: z.number().int().optional().describe('Goes up by one each time the session is cleared.'),
	status: ChatSessionStatusSchema,
	turnId: z.string().nullable().describe('The running turn, when status is running.'),
	messageId: z.string().nullable().optional().describe('User message of the running turn.'),
	assistantMessageId: z.string().nullable().optional().describe('Id the running turn\'s reply will have.'),
	partial: z.string().describe('Deprecated, use live. Text streamed so far by the running turn. Empty when idle.'),
	live: z.array(ChatLiveEventSchema).optional().describe('Event frames of the running turn, in order, with adjacent chunks merged. Replay them after the transcript to rebuild the reply so far, tool calls included. Empty when idle.'),
	liveTruncated: z.boolean().optional().describe('True when the oldest live frames were dropped because the turn outgrew the buffer.'),
	queued: z.number().int().describe('User messages waiting behind the running turn.'),
	queue: z.array(ChatQueuedMessageSchema).optional().describe('The waiting messages, next first.'),
	failedTurn: ChatFailedTurnSchema.nullable().optional().describe('Set when the last turn failed, so a client that reconnects can still offer Retry.'),
	settings: ChatSettingsSchema,
	model: z.string().describe('Model the next turn uses.'),
	tools: z.array(z.string()).describe('Every tool name the assistant has, server and client.'),
	remoteTools: z.array(z.string()).describe('Tool names this connection registered.'),
	usage: ChatTokenUsageSchema,
	metadata: z.record(z.string(), z.unknown()).optional().describe('Public metadata the host stored on the session.'),
	transcript: z.array(ChatTranscriptEntrySchema).describe('The conversation. While a turn runs it stops at that turn\'s user message; live holds the rest.'),
	hasMoreHistory: z.boolean().optional().describe('True when init asked for a transcriptLimit and older entries exist. Page them with history.'),
}).describe('Everything a client needs to render a session. Returned by init.')
export type ChatSessionSnapshot = z.infer<typeof ChatSessionSnapshotSchema>

export const ChatRequestSchemas = {
	auth: {
		input: z.object({ token: z.string() }).describe('Authenticate the socket. Required first when the server has a token.'),
		output: z.object({ ok: z.literal(true) }),
	},
	init: {
		input: z.object({
			sessionId: z.string().optional().describe('Resume this session (or its persisted thread). Omit to start a new one.'),
			assistant: z.string().optional().describe('Assistant name. Default: the server option defaultAssistant.'),
			capabilities: z.record(z.string(), z.unknown()).optional().describe('What this client can do, e.g. { reasoning: true }. The host reads them to decide what to send and which socket to ask.'),
			transcriptLimit: z.number().int().positive().optional().describe('Return only the newest entries in the snapshot. Page the rest with history.'),
		}).describe('Open or resume a session and subscribe this socket to its events.'),
		output: ChatSessionSnapshotSchema,
	},
	user_message: {
		input: z.object({
			...sessionRef,
			text: z.string().describe('The message. May be empty when attachments are sent.'),
			messageId: z.string().optional().describe('Client id for the message. It becomes the transcript entry id. Sending the same id twice runs one turn.'),
			attachments: z.array(ChatAttachmentSchema).optional().describe('Files to send with the message.'),
		}).describe('Send a user message. Starts a turn, or queues behind the running one.'),
		output: z.object({
			turnId: z.string(),
			queued: z.boolean(),
			messageId: z.string().optional().describe('The message id: yours, or one the server made.'),
			position: z.number().int().optional().describe('Place in the queue, when queued.'),
			duplicate: z.boolean().optional().describe('True when this messageId was already accepted. No new turn was started.'),
		}),
	},
	steer: {
		input: z.object({
			...sessionRef,
			text: z.string().min(1),
			messageId: z.string().optional().describe('Client id, echoed on steer_accepted, steered and steer_dropped.'),
		}).describe('Inject a message into the running turn, between tool calls.'),
		output: z.object({
			accepted: z.boolean().describe('False when no turn is running; send user_message instead.'),
			messageId: z.string().optional(),
		}),
	},
	abort: {
		input: z.object(sessionRef).describe('Stop the running turn. Queued messages are dropped. The turn always ends with turn_failed, aborted: true.'),
		output: z.object({ aborted: z.boolean() }),
	},
	unqueue: {
		input: z.object({ ...sessionRef, messageId: z.string() }).describe('Remove a queued message before it starts.'),
		output: z.object({ removed: z.boolean().describe('False when the message is not queued.') }),
	},
	send_now: {
		input: z.object({ ...sessionRef, messageId: z.string() }).describe('Send a queued message into the running turn as a steer. A message with attachments, or one the turn does not accept, moves to the front of the queue.'),
		output: z.object({ result: z.enum(['steered', 'front', 'missing']).describe('missing = the message is not queued.') }),
	},
	retry_turn: {
		input: z.object({ ...sessionRef, retryId: z.string().optional().describe('From the failed turn. When set, the retry is rejected if another failure took its place.') }).describe('Run the failed turn again. The user message is not added twice.'),
		output: z.object({ turnId: z.string(), queued: z.boolean() }),
	},
	set_settings: {
		input: z.object({ ...sessionRef, settings: ChatSettingsSchema }),
		output: ChatSettingsSchema,
	},
	register_tools: {
		input: z.object({ ...sessionRef, tools: z.array(ChatRemoteToolSchema) }).describe('Give the assistant tools that run in this client. Replaces any tool of the same name this socket registered.'),
		output: z.object({ tools: z.array(z.string()) }),
	},
	unregister_tools: {
		input: z.object({ ...sessionRef, names: z.array(z.string()) }),
		output: z.object({ tools: z.array(z.string()) }),
	},
	history: {
		input: z.object({
			...sessionRef,
			before: z.string().optional().describe('Entry id. Return the entries older than this one.'),
			limit: z.number().int().positive().max(100).optional().describe('Page size, at most 100. With neither before nor limit the whole transcript is returned (deprecated; page instead).'),
		}),
		output: z.object({
			transcript: z.array(ChatTranscriptEntrySchema).describe('Oldest first.'),
			hasMore: z.boolean().optional().describe('True when older entries exist. Ask again with before set to the first entry\'s id.'),
			total: z.number().int().optional().describe('Entries in the whole transcript.'),
		}),
	},
	threads: {
		input: z.object({
			assistant: z.string().optional(),
			metadata: z.record(z.string(), z.unknown()).optional().describe('Return only threads whose public metadata has these values.'),
		}),
		output: z.object({ threads: z.array(ChatThreadSummarySchema) }),
	},
	delete_thread: {
		input: z.object(threadRef).describe('Delete a persisted thread. A session in memory for it is stopped and dropped.'),
		output: z.object({ deleted: z.boolean() }),
	},
	rename_thread: {
		input: z.object({ ...threadRef, title: z.string().min(1) }).describe('Give a persisted thread a title.'),
		output: z.object({ renamed: z.boolean().describe('False when the thread has not been saved yet.') }),
	},
	clear_session: {
		input: z.object(sessionRef).describe('Erase the conversation and start the thread fresh.'),
		output: z.object({ cleared: z.literal(true) }),
	},
	close: {
		input: z.object(sessionRef).describe('Unsubscribe this socket from the session and drop the tools it registered there.'),
		output: z.object({ closed: z.literal(true) }),
	},
} as const

export type ChatRequestType = keyof typeof ChatRequestSchemas
export type ChatRequestInput<T extends ChatRequestType> = z.input<(typeof ChatRequestSchemas)[T]['input']>
export type ChatRequestOutput<T extends ChatRequestType> = z.infer<(typeof ChatRequestSchemas)[T]['output']>

// ── Tool calls (server -> client, via ask) ──

export const ChatToolCallSchema = z.object({
	sessionId: z.string(),
	turnId: z.string(),
	id: z.string().describe('Matches the tool_start event.'),
	name: z.string(),
	args: z.record(z.string(), z.unknown()),
}).describe('Sent as an ask of type tool_call. Reply with the result (any JSON), or with an error.')
export type ChatToolCall = z.infer<typeof ChatToolCallSchema>

// ── Events (server -> client, pushed) ──

export const ChatEventSchema = z.discriminatedUnion('type', [
	turnStartEvent,
	chunkEvent,
	reasoningEvent,
	segmentEndEvent,
	toolStartEvent,
	toolEndEvent,
	steeredEvent,
	z.object({ type: z.literal('steer_accepted'), ...turn, messageId: z.string(), text: z.string() }).describe('The running turn took a steer. steered follows when the model sees it, or steer_dropped when the turn ends first.'),
	z.object({ type: z.literal('steer_dropped'), ...turn, messageId: z.string() }).describe('The turn ended before the model saw this steer. Send it again as a user message.'),
	z.object({
		type: z.literal('turn_complete'),
		...turn,
		text: z.string(),
		usage: ChatTokenUsageSchema,
		messageId: z.string().optional().describe('The user message this turn answered.'),
		assistantMessageId: z.string().optional().describe('Id of the reply in the transcript.'),
		timestamp: z.string().optional().describe('ISO time the reply finished.'),
	}),
	z.object({
		type: z.literal('turn_failed'),
		...turn,
		error: z.string(),
		aborted: z.boolean(),
		errorClass: z.string().optional().describe('Error name.'),
		retryable: z.boolean().optional().describe('True when retry_turn can run this turn again.'),
		retryId: z.string().optional().describe('Pass to retry_turn.'),
		messageId: z.string().optional().describe('The user message whose turn failed.'),
		timestamp: z.string().optional(),
	}),
	z.object({ type: z.literal('message_queued'), ...base, messageId: z.string(), turnId: z.string().optional(), text: z.string(), position: z.number().int().describe('1 = next to run.'), attachments: z.array(ChatAttachmentSchema).optional() }).describe('A user message is waiting behind the running turn, or moved in the queue.'),
	z.object({ type: z.literal('message_dequeued'), ...base, messageId: z.string(), reason: z.enum(['started', 'removed', 'steered', 'aborted', 'cleared']) }).describe('A message left the queue.'),
	z.object({ type: z.literal('settings_updated'), ...base, settings: ChatSettingsSchema, model: z.string() }),
	z.object({ type: z.literal('tools_changed'), ...base, tools: z.array(z.string()) }),
	z.object({ type: z.literal('session_cleared'), ...base, generation: z.number().int().optional() }),
	z.object({ type: z.literal('server_message'), ...base, text: z.string(), from: z.string(), messageId: z.string().optional() }).describe('The server put a message into the session (wake). A turn follows.'),
	z.object({ type: z.literal('thread_deleted'), ...base, threadId: z.string(), assistant: z.string() }).describe('A thread was deleted. Sent to every connection.'),
	z.object({ type: z.literal('thread_renamed'), ...base, threadId: z.string(), assistant: z.string(), title: z.string() }).describe('A thread got a new title. Sent to every connection.'),
])
export type ChatEvent = z.infer<typeof ChatEventSchema>
export type ChatEventType = ChatEvent['type']

/** Every event type the protocol defines. A host event must use a namespaced type ("voice.state") instead. */
export const CHAT_EVENT_TYPES: readonly string[] = ChatEventSchema.options.map((option: any) => option.shape.type.value as string)

/** An event a host application defines. Its type has a namespace: it contains a dot. */
export type ChatCustomEvent = { type: `${string}.${string}`; sessionId?: string; [key: string]: unknown }

/** JSON Schema for every request, the tool call, and every event, for docs and non-luca clients. */
export function chatProtocolJSONSchema() {
	const requests: Record<string, any> = {}
	for (const [type, { input, output }] of Object.entries(ChatRequestSchemas)) {
		requests[type] = { input: z.toJSONSchema(input as z.ZodType, { io: 'input' }), output: z.toJSONSchema(output as z.ZodType) }
	}
	return {
		version: CHAT_PROTOCOL_VERSION,
		requests,
		toolCall: z.toJSONSchema(ChatToolCallSchema),
		events: z.toJSONSchema(ChatEventSchema),
	}
}
