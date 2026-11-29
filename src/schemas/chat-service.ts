import { z } from 'zod'

// The chatService wire protocol. The server (src/servers/chat-service.ts) and
// the client (src/clients/chat-service.ts) both import these schemas, and the
// server publishes them as JSON Schema at GET <basePath>/protocol, so the two
// sides cannot drift. Keep this module pure zod: the browser bundle imports it.
//
// Transport: requests ride the luca websocket ask/reply envelope
// ({ type, data, requestId } -> { replyTo, data | error }). Pushed events are
// plain frames ({ type, sessionId, ... }). The server calls a client tool with
// an ask of type 'tool_call'; the client replies with the tool's result.

export const CHAT_PROTOCOL_VERSION = 1

export const ChatSettingsSchema = z.object({
	model: z.string().nullable().optional().describe('Model the next turn requests. Null restores the assistant default.'),
	provider: z.string().nullable().optional().describe('Provider id to route through (see modelProviders). Null restores the assistant default.'),
	reasoningEffort: z.enum(['minimal', 'low', 'medium', 'high', 'xhigh']).nullable().optional().describe('How hard a thinking model reasons. Null = model default.'),
}).describe('Per-session overrides. The server merges the keys you send; null clears one.')
export type ChatSettings = z.infer<typeof ChatSettingsSchema>

export const ChatRemoteToolSchema = z.object({
	name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).describe('Tool name the model sees. Letters, digits, _ and - only.'),
	description: z.string().describe('What the tool does, for the model.'),
	parameters: z.record(z.string(), z.unknown()).default({ type: 'object', properties: {} }).describe('JSON Schema (type: object) for the arguments.'),
	timeoutMs: z.number().int().positive().optional().describe('How long the server waits for the client to answer a call. Default: the server option toolTimeoutMs.'),
}).describe('A tool that runs in the client. The model calls it on the server, the server forwards the call over the socket.')
export type ChatRemoteTool = z.infer<typeof ChatRemoteToolSchema>

export const ChatTokenUsageSchema = z.object({
	prompt: z.number(),
	completion: z.number(),
	total: z.number(),
}).describe('Token counts for the conversation so far.')
export type ChatTokenUsage = z.infer<typeof ChatTokenUsageSchema>

export const ChatTranscriptToolSchema = z.object({
	id: z.string(),
	name: z.string(),
	args: z.string().optional().describe('Arguments as JSON text.'),
	result: z.string().optional().describe('Result text the model saw, capped.'),
})

export const ChatTranscriptEntrySchema = z.object({
	role: z.enum(['user', 'assistant']),
	text: z.string(),
	tools: z.array(ChatTranscriptToolSchema).optional().describe('Tool calls the assistant made in this reply, in order.'),
}).describe('One user message, or one assistant reply with the tool calls it made.')
export type ChatTranscriptEntry = z.infer<typeof ChatTranscriptEntrySchema>

export const ChatSessionStatusSchema = z.enum(['idle', 'running']).describe('running = a turn is in progress.')
export type ChatSessionStatus = z.infer<typeof ChatSessionStatusSchema>

export const ChatSessionSnapshotSchema = z.object({
	sessionId: z.string(),
	assistant: z.string().describe('Assistant name from assistantsManager.'),
	threadId: z.string().describe('conversationHistory thread the session persists to.'),
	status: ChatSessionStatusSchema,
	turnId: z.string().nullable().describe('The running turn, when status is running.'),
	partial: z.string().describe('Text streamed so far by the running turn. Empty when idle. Lets a client that reconnects mid-turn catch up.'),
	queued: z.number().int().describe('User messages waiting behind the running turn.'),
	settings: ChatSettingsSchema,
	model: z.string().describe('Model the next turn uses.'),
	tools: z.array(z.string()).describe('Every tool name the assistant has, server and client.'),
	remoteTools: z.array(z.string()).describe('Tool names this connection registered.'),
	usage: ChatTokenUsageSchema,
	transcript: z.array(ChatTranscriptEntrySchema),
}).describe('Everything a client needs to render a session. Returned by init.')
export type ChatSessionSnapshot = z.infer<typeof ChatSessionSnapshotSchema>

export const ChatThreadSummarySchema = z.object({
	threadId: z.string(),
	sessionId: z.string().describe('Pass to init to resume this thread.'),
	assistant: z.string(),
	title: z.string(),
	messageCount: z.number().int(),
	updatedAt: z.string(),
})
export type ChatThreadSummary = z.infer<typeof ChatThreadSummarySchema>

// ── Requests (client -> server, via ask) ──

const sessionRef = { sessionId: z.string().describe('From the init reply.') }

export const ChatRequestSchemas = {
	auth: {
		input: z.object({ token: z.string() }).describe('Authenticate the socket. Required first when the server has a token.'),
		output: z.object({ ok: z.literal(true) }),
	},
	init: {
		input: z.object({
			sessionId: z.string().optional().describe('Resume this session (or its persisted thread). Omit to start a new one.'),
			assistant: z.string().optional().describe('Assistant name. Default: the server option defaultAssistant.'),
		}).describe('Open or resume a session and subscribe this socket to its events.'),
		output: ChatSessionSnapshotSchema,
	},
	user_message: {
		input: z.object({
			...sessionRef,
			text: z.string().min(1),
			messageId: z.string().optional().describe('Client id, echoed on turn_start so the client can match its optimistic message.'),
		}).describe('Send a user message. Starts a turn, or queues behind the running one.'),
		output: z.object({ turnId: z.string(), queued: z.boolean() }),
	},
	steer: {
		input: z.object({ ...sessionRef, text: z.string().min(1) }).describe('Inject a message into the running turn, between tool calls.'),
		output: z.object({ accepted: z.boolean().describe('False when no turn is running; send user_message instead.') }),
	},
	abort: {
		input: z.object(sessionRef).describe('Stop the running turn. Queued messages are dropped.'),
		output: z.object({ aborted: z.boolean() }),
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
		input: z.object(sessionRef),
		output: z.object({ transcript: z.array(ChatTranscriptEntrySchema) }),
	},
	threads: {
		input: z.object({ assistant: z.string().optional() }),
		output: z.object({ threads: z.array(ChatThreadSummarySchema) }),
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

const base = { sessionId: z.string() }
const turn = { ...base, turnId: z.string() }

export const ChatEventSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('turn_start'), ...turn, text: z.string(), messageId: z.string().optional() }).describe('A turn began for this user message.'),
	z.object({ type: z.literal('chunk'), ...turn, text: z.string() }).describe('Streamed answer text.'),
	z.object({ type: z.literal('reasoning'), ...turn, text: z.string() }).describe('Streamed thinking text. Never part of the answer.'),
	z.object({ type: z.literal('tool_start'), ...turn, id: z.string(), name: z.string(), args: z.unknown(), remote: z.boolean().describe('True when a client runs this tool.') }),
	z.object({ type: z.literal('tool_end'), ...turn, id: z.string(), name: z.string(), ok: z.boolean(), result: z.string().optional().describe('Capped.'), durationMs: z.number() }),
	z.object({ type: z.literal('steered'), ...turn, text: z.string() }).describe('A steer reached the model.'),
	z.object({ type: z.literal('turn_complete'), ...turn, text: z.string(), usage: ChatTokenUsageSchema }),
	z.object({ type: z.literal('turn_failed'), ...turn, error: z.string(), aborted: z.boolean() }),
	z.object({ type: z.literal('settings_updated'), ...base, settings: ChatSettingsSchema, model: z.string() }),
	z.object({ type: z.literal('tools_changed'), ...base, tools: z.array(z.string()) }),
	z.object({ type: z.literal('session_cleared'), ...base }),
	z.object({ type: z.literal('server_message'), ...base, text: z.string(), from: z.string() }).describe('The server put a message into the session (wake). A turn follows.'),
])
export type ChatEvent = z.infer<typeof ChatEventSchema>
export type ChatEventType = ChatEvent['type']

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
