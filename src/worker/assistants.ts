/**
 * The HTTP routes a Worker serves for its bundled assistants.
 *
 *   GET  /api/assistants                               list them
 *   POST /api/assistants/:name/ask                     run one turn
 *   GET  /api/assistants/:name/threads/:threadId       read a thread back
 *
 * A turn streams as Server-Sent Events when the client asks for
 * `text/event-stream` (or sends `stream: true`), and returns JSON otherwise.
 */
import type { WorkerContainer } from './container.js'
import type { WorkerRequest, WorkerResponse } from './http.js'
import { basename } from './paths.js'

const THREAD_ID_RE = /^[A-Za-z0-9_-]{8,64}$/
const MAX_MESSAGE_CHARS = 16000
const MAX_EVENT_CHARS = 4000

export interface AssistantRouteOptions {
	/** URL prefix. Default "/api/assistants". */
	basePath?: string
}

function capped(value: any): any {
	let text: string
	try {
		text = typeof value === 'string' ? value : JSON.stringify(value)
	} catch {
		text = String(value)
	}
	if (text === undefined) return null
	return text.length > MAX_EVENT_CHARS ? text.slice(0, MAX_EVENT_CHARS) + '…' : text
}

/** Text of a stored message, whether its content is a string or a list of parts. */
export function messageText(content: any): string {
	if (typeof content === 'string') return content
	if (!Array.isArray(content)) return ''
	return content
		.map((part: any) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
		.join('')
}

/** True when the request may use the assistant routes. Open unless LUCA_API_TOKEN is set. */
function authorized(container: WorkerContainer, req: WorkerRequest): boolean {
	const token = container.env.LUCA_API_TOKEN
	if (!token) return true
	const header = req.get('authorization') || ''
	return header === `Bearer ${token}`
}

export function mountAssistantRoutes(container: WorkerContainer, folders: string[], options: AssistantRouteOptions = {}): void {
	const base = (options.basePath || '/api/assistants').replace(/\/+$/, '')
	const byName = new Map(folders.map((folder) => [basename(folder), folder]))
	const fs = container.fs

	const guard = (req: WorkerRequest, res: WorkerResponse): string | null => {
		if (!authorized(container, req)) {
			res.status(401).json({ error: 'Unauthorized' })
			return null
		}
		const folder = byName.get(req.params.name!)
		if (!folder) {
			res.status(404).json({ error: `No assistant named "${req.params.name}"` })
			return null
		}
		return folder
	}

	const historyNamespace = (name: string, threadId: string) => `edge:${name}:${threadId}`

	container.router.get(base, (req, res) => {
		if (!authorized(container, req)) return res.status(401).json({ error: 'Unauthorized' })
		return [...byName.entries()].map(([name, folder]) => {
			const aboutPath = ['ABOUT.md', 'about.md'].map((file) => container.paths.resolve(folder, file)).find((path) => fs.exists(path))
			return { name, about: aboutPath ? fs.readFile(aboutPath).trim() : undefined }
		})
	})

	container.router.get(`${base}/:name/threads/:threadId`, async (req, res) => {
		const folder = guard(req, res)
		if (!folder) return
		const { name, threadId } = req.params as { name: string; threadId: string }
		if (!THREAD_ID_RE.test(threadId)) return res.status(400).json({ error: 'threadId must be 8 to 64 letters, digits, "-" or "_"' })

		const history = container.feature('conversationHistory' as any, { namespace: historyNamespace(name, threadId), cached: false }) as any
		try {
			const [meta] = await history.list()
			const record = meta ? await history.load(meta.id) : null
			const messages = (record?.messages || [])
				.filter((message: any) => message.role === 'user' || message.role === 'assistant')
				.map((message: any) => ({ role: message.role, text: messageText(message.content) }))
				.filter((message: any) => message.text)
			return { threadId, messages }
		} finally {
			container.forgetHelper(history)
		}
	})

	container.router.post(`${base}/:name/ask`, async (req, res) => {
		const folder = guard(req, res)
		if (!folder) return
		const name = req.params.name!
		const body = req.body && typeof req.body === 'object' ? req.body : {}
		const message = typeof body.message === 'string' ? body.message.trim() : ''
		if (!message) return res.status(400).json({ error: 'message is required' })
		if (message.length > MAX_MESSAGE_CHARS) return res.status(413).json({ error: `message is longer than ${MAX_MESSAGE_CHARS} characters` })

		const threadId = typeof body.threadId === 'string' && body.threadId ? body.threadId : container.utils.uuid()
		if (!THREAD_ID_RE.test(threadId)) return res.status(400).json({ error: 'threadId must be 8 to 64 letters, digits, "-" or "_"' })

		const stream = body.stream === true || (req.get('accept') || '').includes('text/event-stream')

		// One assistant per request: it holds the thread's messages, so it must not be shared.
		const assistant = container.feature('assistant' as any, {
			folder,
			historyMode: 'persistent',
			historyNamespace: historyNamespace(name, threadId),
			delegationDisabled: true,
			cached: false,
		}) as any

		const release = async () => {
			const conversation = assistant.state.get('conversation')
			try { await assistant.stop() } catch {}
			for (const helper of [assistant, conversation, assistant._scopedHistory, conversation?._scopedHistory]) {
				if (helper) container.forgetHelper(helper)
			}
		}

		if (!stream) {
			try {
				await assistant.start()
				const text = await assistant.ask(message)
				return { threadId, text }
			} finally {
				await release()
			}
		}

		res.set('content-type', 'text/event-stream; charset=utf-8')
		res.set('cache-control', 'no-cache, no-transform')
		const send = (event: string, data: any) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)

		send('start', { threadId, assistant: name })
		assistant.on('chunk', (text: string) => send('chunk', { text }))
		assistant.on('toolCall', (tool: string, args: any, id?: string) => send('toolCall', { name: tool, args: capped(args), id }))
		assistant.on('toolResult', (tool: string, result: any, id?: string) => send('toolResult', { name: tool, result: capped(result), id }))
		assistant.on('toolError', (tool: string, error: any, id?: string) => send('toolError', { name: tool, error: capped(error?.message || error), id }))

		const signal: AbortSignal | undefined = req.raw.signal
		const onAbort = () => { try { assistant.abort() } catch {} }
		signal?.addEventListener?.('abort', onAbort)

		try {
			await assistant.start()
			const text = await assistant.ask(message)
			send('response', { text, threadId })
		} catch (error: any) {
			send('error', { error: error?.message || String(error) })
		} finally {
			signal?.removeEventListener?.('abort', onAbort)
			send('done', {})
			res.end()
			await release()
		}
	})
}
