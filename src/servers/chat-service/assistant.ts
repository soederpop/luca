import type { z } from 'zod'

// The chat server's whole view of an assistant. It is kept small on purpose:
// a proxy that runs the real assistant somewhere else (another process) only
// has to implement these members. The server reads nested conversation state
// through the helper functions below, one place each, and nowhere else.

/** Handler for an assistant event. */
export type ChatAssistantListener = (...args: any[]) => void

/** Interceptor points the chat server and its session handle use. */
export type ChatInterceptPoint = 'beforeAsk' | 'beforeTurn' | 'beforeToolCall' | 'afterToolCall' | 'beforeResponse'

/** The failed-turn record an assistant keeps after a turn fails. */
export interface ChatAssistantFailedTurn {
	id: string
	error: { name: string; message: string; status?: number }
	at: string
	retryable: boolean
}

/**
 * Every member of an assistant the chat server uses. `session.assistant` has
 * this type. The agi `Assistant` feature satisfies it.
 *
 * Events the server listens to: `chunk(text)`, `reasoning(text)`,
 * `toolCall(name, args, callId?)`, `toolResult(name, result, callId?)`,
 * `toolError(name, error, callId?)`, `turnEnd(info)` and `steered(content)`.
 * The trailing `callId` is optional: when an assistant sends it, tool results
 * are matched to calls by id instead of by name and order.
 */
export interface ChatAssistant {
	/** Listen to an assistant event. */
	on(event: string, listener: ChatAssistantListener): any
	/** Stop listening. */
	off(event: string, listener: ChatAssistantListener): any

	/** Load the assistant and its persisted thread. */
	start(): Promise<any>
	/** Release the assistant. Called when a session is dropped. */
	stop?(): Promise<any>
	/** Name the thread to resume. Called before start(). */
	resumeThread(threadId: string): any
	/** Save the conversation, merging `metadata` into the thread's record. */
	save(options?: { metadata?: Record<string, any> }): Promise<any>

	/** Run one turn. Rejects when the turn fails or is aborted. */
	ask(question: string | any[], options?: Record<string, any>): Promise<string>
	/** Stop the running turn. */
	abort(): any
	/** Inject a user message into the running turn. False when none is running. */
	steer(content: string | any[]): boolean
	/** The record of the last failed turn, or null. */
	readonly failedTurn: ChatAssistantFailedTurn | null
	/** Run the failed turn again. Rejects when `expectId` is not the current failure. */
	retryFailedTurn(options?: Record<string, any> & { expectId?: string }): Promise<string>

	/** The conversation as OpenAI-shaped messages. */
	readonly messages: any[]
	/** Append one OpenAI-shaped message to the history, outside a turn: a note, handoff context. */
	pushMessage(message: any): any
	/** Erase the conversation, keeping the system prompt. */
	clearMessages(): any
	/** Rewrite one message in history. */
	replaceMessage(selector: number | ((message: any, index: number) => boolean), replacement: any | ((message: any, index: number) => any)): any

	/** Tools the model can call now, by name. */
	readonly tools: Record<string, any>
	/** Every tool on the assistant, before per-provider filters. Falls back to `tools`. */
	readonly allTools?: Record<string, any>
	/** Add a tool. */
	addTool(name: string, handler: (...args: any[]) => any, schema?: z.ZodType): any
	/** Remove a tool. */
	removeTool(name: string): any

	/** Add a named block to the system prompt. */
	addSystemPromptExtension(key: string, value: string): any
	/** Remove a named block from the system prompt. */
	removeSystemPromptExtension(key: string): any

	/** Add an interceptor. */
	intercept(point: ChatInterceptPoint, fn: (ctx: any, next: () => Promise<void>) => any): any
	/** The interceptor chains, used to remove one. */
	readonly interceptors: Record<string, { remove(fn: (...args: any[]) => any): void } | undefined>

	/** Use another model from the next turn on. */
	setModel(model: string): any
	/** Use another provider from the next turn on. Null = the container default. */
	setProvider(provider: string | Record<string, any> | null, options?: Record<string, any>): any
	/** Where the next turn goes. */
	readonly routing?: { model?: string; provider?: any }

	/** The live conversation. The server uses these three members and no others. */
	readonly conversation?: {
		setReasoningEffort?(effort: string | null): any
		state?: { get(key: string): any; set(key: string, value: any): any }
	}
}

/** Token counts of a conversation. */
export interface ChatTokenCounts {
	prompt: number
	completion: number
	total: number
	cachedTokens: number
	reasoningTokens: number
}

/** One value from the assistant's conversation state. The only read of `conversation.state`. */
export function conversationValue(assistant: ChatAssistant, key: string): any {
	try {
		return assistant.conversation?.state?.get?.(key)
	} catch {
		return undefined
	}
}

/** Set one value in the assistant's conversation state. The only write to `conversation.state`. */
export function setConversationValue(assistant: ChatAssistant, key: string, value: any): void {
	assistant.conversation?.state?.set?.(key, value)
}

/**
 * Append a message to the assistant's history without running a turn. Hosts
 * use it for notes and handoff context the model must see on its next turn.
 * The message must be JSON, so it also reaches an assistant in another process.
 */
export function pushAssistantMessage(assistant: ChatAssistant, message: { role: string; content?: any } & Record<string, any>): void {
	assistant.pushMessage(message)
}

/** Cumulative token counts of the assistant's conversation. */
export function assistantTokens(assistant: ChatAssistant): ChatTokenCounts {
	const usage = conversationValue(assistant, 'tokenUsage') || {}
	return {
		prompt: usage.prompt || 0,
		completion: usage.completion || 0,
		total: usage.total || 0,
		cachedTokens: usage.cachedTokens || 0,
		reasoningTokens: usage.reasoningTokens || 0,
	}
}

/** Estimated cost of the conversation so far, in dollars. */
export function assistantCost(assistant: ChatAssistant): number {
	return Number(conversationValue(assistant, 'cost')?.totalCost ?? 0)
}

/** Context window of the assistant's current model, in tokens. */
export function assistantContextWindow(assistant: ChatAssistant): number {
	return Number(conversationValue(assistant, 'contextWindow') ?? 0)
}

/** The assistant's estimate of its input size, for when no provider count is known yet. */
export function assistantEstimatedContext(assistant: ChatAssistant): number {
	return Number(conversationValue(assistant, 'estimatedInputTokens') ?? 0)
}

/** Set how hard a thinking model reasons. Null = the model default. */
export function setAssistantReasoningEffort(assistant: ChatAssistant, effort: string | null): void {
	assistant.conversation?.setReasoningEffort?.(effort)
}

/** Model the assistant's next turn uses. */
export function assistantModel(assistant: ChatAssistant): string {
	return assistant.routing?.model || ''
}

/** Provider the assistant's next turn uses, or null. */
export function assistantProvider(assistant: ChatAssistant): any {
	return assistant.routing?.provider ?? null
}

/** Names of every tool on the assistant. */
export function assistantToolNames(assistant: ChatAssistant): string[] {
	return Object.keys(assistant.allTools || assistant.tools || {})
}

/** True when the assistant has a tool of this name. */
export function assistantHasTool(assistant: ChatAssistant, name: string): boolean {
	return !!(assistant.allTools || assistant.tools || {})[name]
}

/** Remove an interceptor added with assistant.intercept(). */
export function removeInterceptor(assistant: ChatAssistant, point: ChatInterceptPoint, fn: (...args: any[]) => any): void {
	assistant.interceptors?.[point]?.remove(fn)
}
