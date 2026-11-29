import type {
	ChatAttachment,
	ChatTranscriptEntry,
	ChatTranscriptPart,
} from '../../schemas/chat-service.js'

// Pure helpers that turn conversation messages into the transcript a client
// draws. No container, no assistant: only data in, data out.

/** Tool results quoted back to clients (tool_end, transcripts) are capped at this many characters by default. */
export const RESULT_PREVIEW_LIMIT = 4000

/** A text value after the cap, with the length it had before. */
export interface CappedText {
	text: string
	length: number
	truncated: boolean
}

/** Cut a string to `limit` characters and add an ellipsis when it was longer. */
export function cap(text: string, limit = RESULT_PREVIEW_LIMIT): string {
	return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/** Turn any value into text and cap it, keeping the uncapped length. */
export function capValue(value: unknown, limit = RESULT_PREVIEW_LIMIT): CappedText {
	let text: string
	if (typeof value === 'string') text = value
	else {
		try {
			text = JSON.stringify(value) ?? String(value)
		} catch {
			text = String(value)
		}
	}
	const length = text.length
	return length > limit ? { text: `${text.slice(0, limit)}…`, length, truncated: true } : { text, length, truncated: false }
}

/** Luca reports a failed tool handler as a JSON envelope with an `error` string. */
export function looksLikeToolError(text: string): boolean {
	if (!text.startsWith('{"error"')) return false
	try {
		return typeof JSON.parse(text)?.error === 'string'
	} catch {
		return false
	}
}

/** The text of a message's content: a string, or the text parts of a content array. */
export function textOf(content: any): string {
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

/**
 * The same fold as chatTranscriptFromMessages, with the same entry order and
 * count, plus what version 2 clients draw: `parts` (text blocks and tool
 * calls in the order they happened) and `ok` on each tool.
 */
export function chatEntriesFromMessages(messages: any[], resultLimit = RESULT_PREVIEW_LIMIT): ChatTranscriptEntry[] {
	const out: ChatTranscriptEntry[] = []
	let reply: ChatTranscriptEntry | null = null
	const byCallId = new Map<string, { id: string; name: string; args?: string; result?: string; ok?: boolean }>()

	for (const message of messages) {
		const role = message?.role
		if (role === 'user') {
			reply = null
			out.push({ role: 'user', text: textOf(message.content) })
		} else if (role === 'assistant') {
			if (!reply) {
				reply = { role: 'assistant', text: '', tools: [], parts: [] }
				out.push(reply)
			}
			const text = textOf(message.content)
			if (text) {
				reply.text = reply.text ? `${reply.text}\n\n${text}` : text
				reply.parts!.push({ type: 'text', text })
			}
			for (const call of message.tool_calls || []) {
				const tool = { id: call.id, name: call.function?.name || call.name || '', args: call.function?.arguments }
				byCallId.set(call.id, tool)
				reply.tools!.push(tool)
				reply.parts!.push({ type: 'tool', id: call.id })
			}
		} else if (role === 'tool') {
			const tool = byCallId.get(message.tool_call_id)
			if (tool) {
				const text = textOf(message.content)
				tool.result = cap(text, resultLimit)
				tool.ok = !looksLikeToolError(text)
			}
		}
	}
	for (const entry of out) {
		if (entry.tools && !entry.tools.length) delete entry.tools
		if (entry.parts && !entry.parts.length) delete entry.parts
	}
	return out
}

/** What the thread metadata keeps for one transcript entry, by its position. */
export interface ChatMessageMeta {
	/** Position of the entry in the folded transcript. */
	index: number
	id: string
	timestamp: string
	replyTo?: string
	kind?: 'steer' | 'server'
	from?: string
	source?: string
	attachments?: ChatAttachment[]
}

/**
 * Give every entry an id and a timestamp. Entries with a metadata record use
 * it. Older entries get an id from their position and a timestamp that only
 * goes up, starting at `baseMs`.
 */
export function applyMessageIdentity(
	entries: ChatTranscriptEntry[],
	meta: ChatMessageMeta[],
	options: { sessionId: string; baseMs: number },
): ChatTranscriptEntry[] {
	const byIndex = new Map<number, ChatMessageMeta>()
	for (const item of meta) if (Number.isInteger(item?.index)) byIndex.set(item.index, item)

	let lastUserId: string | undefined
	return entries.map((entry, index) => {
		const known = byIndex.get(index)
		const id = known?.id || `${options.sessionId}:m${index}`
		const out: ChatTranscriptEntry = {
			id,
			timestamp: known?.timestamp || new Date(options.baseMs + index).toISOString(),
			...entry,
		}
		if (entry.role === 'user') {
			if (known?.kind) out.kind = known.kind
			if (known?.from) out.from = known.from
			if (known?.attachments?.length) {
				out.attachments = known.attachments
				out.text = stripAttachmentReferences(entry.text, known.attachments)
			}
			if (known?.kind !== 'steer') lastUserId = id
		} else {
			const replyTo = known?.replyTo || lastUserId
			if (replyTo) out.replyTo = replyTo
		}
		return out
	})
}

/** One markdown reference per attachment: an image link for images, a plain link for the rest. */
export function attachmentReferences(attachments: ChatAttachment[]): string {
	return attachments.map((attachment) => {
		const label = attachment.alt || attachment.filename || attachment.path.split('/').pop() || attachment.kind
		if (attachment.kind === 'image') return `![${label}](${attachment.path})`
		const details = [attachment.mimeType, typeof attachment.bytes === 'number' ? `${attachment.bytes} bytes` : ''].filter(Boolean).join(', ')
		return `[${label}](${attachment.path})${details ? ` (${details})` : ''}`
	}).join('\n')
}

/** The user message as history keeps it: the text, then a reference per attachment. No file contents. */
export function promptWithAttachments(text: string, attachments?: ChatAttachment[]): string {
	if (!attachments?.length) return text
	return [text, attachmentReferences(attachments)].filter(Boolean).join('\n\n')
}

/** Remove the reference block promptWithAttachments added, so a client shows the attachments once. */
export function stripAttachmentReferences(text: string, attachments: ChatAttachment[]): string {
	const references = attachmentReferences(attachments)
	if (!references) return text
	const at = text.indexOf(references)
	if (at < 0) return text
	return (text.slice(0, at) + text.slice(at + references.length)).trim()
}

/** The text of a steer payload (a string or content parts). */
export function steerText(content: any): string {
	return typeof content === 'string' ? content : textOf(content) || JSON.stringify(content)
}

/** A page of the transcript: the `limit` entries before the entry with id `before`, oldest first. */
export function pageTranscript(
	entries: ChatTranscriptEntry[],
	options: { before?: string; limit?: number; maxLimit?: number } = {},
): { transcript: ChatTranscriptEntry[]; hasMore: boolean; total: number } {
	const total = entries.length
	if (options.before === undefined && options.limit === undefined) return { transcript: entries, hasMore: false, total }
	const max = options.maxLimit ?? 100
	const limit = Math.max(1, Math.min(max, Math.floor(Number(options.limit) || 50)))
	let end = total
	if (options.before !== undefined) {
		const at = entries.findIndex((entry) => entry.id === options.before)
		if (at < 0) throw new Error(`No transcript entry has the id "${options.before}"`)
		end = at
	}
	const start = Math.max(0, end - limit)
	return { transcript: entries.slice(start, end), hasMore: start > 0, total }
}

/** Order-preserving copy of the parts of a reply, for callers that build entries from events. */
export function copyParts(parts: ChatTranscriptPart[] | undefined): ChatTranscriptPart[] {
	return (parts || []).map((part) => ({ ...part }))
}
