/**
 * Files a person attaches to a chat message: pasted pictures, dropped or
 * picked files, movies. Each one is saved in the project folder, under
 * `.luca/attachments/<conversationId>/`, so the assistant's own file tools
 * can read it. Pictures a model can see also go to the model inline. A note
 * after the person's words names every file and its path; the chat strips
 * it back out and shows the files as attachments.
 *
 * The note is in the saved message, so a reopened chat still knows its
 * attachments with no store of its own.
 */

/** One file as the app sends it: base64 bytes. */
export type ChatAttachmentInput = { name: string; mime?: string; data: string }

/** One file once it is saved, as the chat draws it. `path` is from the project folder. */
export type ChatAttachment = { name: string; mime: string; path: string; size: number; sizeText: string; inline: boolean }

export const ATTACHMENTS_OPEN = '<attachments>'
export const ATTACHMENTS_CLOSE = '</attachments>'

/** Picture types every vision model takes. Others (HEIC, TIFF) the app converts to PNG first. */
const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
/** Bigger pictures are only saved: providers refuse large inline images. */
export const INLINE_MAX = 8 * 1024 * 1024
/** At most this many files per message. */
export const MAX_ATTACHMENTS = 20

const MIME_BY_EXT: Record<string, string> = {
	png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', tiff: 'image/tiff', tif: 'image/tiff',
	mov: 'video/quicktime', mp4: 'video/mp4', m4v: 'video/x-m4v', webm: 'video/webm',
	mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4',
	pdf: 'application/pdf', json: 'application/json', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv',
}

export function sizeText(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** A file name safe to write: no folders, no odd characters, never empty or hidden. */
export function safeName(name: string): string {
	const base = String(name || '').split(/[\\/]/).pop() || ''
	const clean = base.replace(/[^\w.\- ]+/g, '_').replace(/\s+/g, ' ').trim().replace(/^\.+/, '')
	return clean.slice(-120) || 'file'
}

export function mimeOf(name: string, given?: string): string {
	if (given && /^[\w.+-]+\/[\w.+-]+$/.test(given)) return given.toLowerCase()
	const ext = name.split('.').pop()?.toLowerCase() ?? ''
	return MIME_BY_EXT[ext] ?? 'application/octet-stream'
}

/** Check what the app sent. Throws one line for a body that does not fit. */
export function readAttachmentInputs(raw: unknown): ChatAttachmentInput[] {
	if (raw == null) return []
	if (!Array.isArray(raw)) throw new Error('attachments must be a list')
	if (raw.length > MAX_ATTACHMENTS) throw new Error(`at most ${MAX_ATTACHMENTS} attachments per message`)
	return raw.map((a: any, i) => {
		if (!a || typeof a.data !== 'string' || !a.data) throw new Error(`attachment ${i + 1} has no data`)
		return { name: safeName(typeof a.name === 'string' ? a.name : `file-${i + 1}`), mime: typeof a.mime === 'string' ? a.mime : undefined, data: a.data }
	})
}

/** The note that rides after the person's words, for the model and for the chat to read back. */
export function attachmentsNote(saved: ChatAttachment[]): string {
	if (!saved.length) return ''
	return [
		ATTACHMENTS_OPEN,
		'The person attached these files. Each is saved at its path in the project folder; read them with your tools when you need to.',
		...saved.map((a) => `- ${a.name} (${a.mime}, ${a.sizeText}${a.inline ? ', shown to you inline' : ''}): ${a.path}`),
		ATTACHMENTS_CLOSE,
	].join('\n')
}

// Inline pictures read back as `[image]` after the note (contentText).
const NOTE_BLOCK = new RegExp(`\\n*${ATTACHMENTS_OPEN}\\n[\\s\\S]*?\\n${ATTACHMENTS_CLOSE}(?:\\[image\\])*\\s*$`)
const NOTE_LINE = /^- (.+) \(([^,]+), ([^,)]+)(, shown to you inline)?\): (.+)$/

/** A saved user message's text split into the person's words and the files. Pure. */
export function splitAttachments(text: string): { text: string; attachments: ChatAttachment[] } {
	if (typeof text !== 'string' || !text.includes(ATTACHMENTS_OPEN)) return { text, attachments: [] }
	const match = text.match(NOTE_BLOCK)
	if (!match) return { text, attachments: [] }
	const attachments: ChatAttachment[] = []
	for (const line of match[0].split('\n')) {
		const m = line.match(NOTE_LINE)
		if (m) attachments.push({ name: m[1]!, mime: m[2]!, sizeText: m[3]!, inline: !!m[4], path: m[5]!, size: 0 })
	}
	return { text: text.slice(0, match.index).replace(/\s+$/, ''), attachments }
}

/**
 * Save the files in `<cwd>/.luca/attachments/<conversationId>/` and build
 * the message content: the person's words with the note, then one image
 * part per picture a model can see. A `.gitignore` keeps the folder out of git.
 */
export async function saveAttachments(container: any, conversationId: string, inputs: ChatAttachmentInput[]): Promise<ChatAttachment[]> {
	const fs = container.feature('fs')
	const root = container.paths.resolve(container.cwd, '.luca', 'attachments')
	const folder = container.paths.resolve(root, safeName(conversationId))
	await fs.ensureFolderAsync(folder)
	const ignore = container.paths.resolve(root, '.gitignore')
	if (!fs.exists(ignore)) await fs.writeFileAsync(ignore, '*\n')
	const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')
	const saved: ChatAttachment[] = []
	const taken = new Set<string>()
	for (const input of inputs) {
		const bytes = Buffer.from(input.data, 'base64')
		let name = `${stamp}-${input.name}`
		for (let n = 2; taken.has(name) || fs.exists(container.paths.resolve(folder, name)); n++) name = `${stamp}-${n}-${input.name}`
		taken.add(name)
		await fs.writeFileAsync(container.paths.resolve(folder, name), bytes)
		const mime = mimeOf(input.name, input.mime)
		saved.push({
			name: input.name,
			mime,
			path: `.luca/attachments/${safeName(conversationId)}/${name}`,
			size: bytes.length,
			sizeText: sizeText(bytes.length),
			inline: INLINE_TYPES.has(mime) && bytes.length <= INLINE_MAX,
		})
	}
	return saved
}

/** What `ask()` gets: plain text with no files, else text plus inline pictures. */
export function attachmentContent(text: string, saved: ChatAttachment[], inputs: ChatAttachmentInput[]): string | any[] {
	if (!saved.length) return text
	const words = [text.trim(), attachmentsNote(saved)].filter(Boolean).join('\n\n')
	const parts: any[] = [{ type: 'text', text: words }]
	saved.forEach((a, i) => {
		if (a.inline) parts.push({ type: 'image_url', image_url: { url: `data:${a.mime};base64,${inputs[i]!.data}` } })
	})
	return parts.length === 1 ? words : parts
}
