import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { AGIContainer } from '../src/agi/container.server'
import type { ChatServiceServer } from '../src/servers/chat-service'
import type { ChatServiceClient } from '../src/clients/chat-service'
import { chatTranscriptFromMessages } from '../src/servers/chat-service'
import { ChatEventSchema, chatProtocolJSONSchema } from '../src/schemas/chat-service'

/**
 * Fake model. A user message containing "use <tool>" makes the first model
 * call ask for that tool; the next call answers with the tool result it saw.
 * "slow" makes the answer wait, so a test can abort or steer mid-turn.
 */
function installTransport(providers: any) {
	const requests: any[] = []
	providers.registerTransport('openai-chat-completions', {
		apiMode: 'openai-chat-completions',
		async *stream(request: any) {
			requests.push(request)
			const messages = request.messages
			const last = messages[messages.length - 1]
			const users = messages.filter((m: any) => m.role === 'user')
			const userText = String(users[users.length - 1]?.content ?? '')
			const wanted = userText.match(/use (\w+)/)?.[1]

			if (last.role === 'user' && wanted) {
				yield { type: 'response', response: { content: '', toolCalls: [{ id: `call_${requests.length}`, name: wanted, rawArguments: '{"q":"hi"}' }] } } as const
				return
			}
			if (last.role === 'tool') {
				yield { type: 'chunk', text: `tool said ${last.content}` } as const
				yield { type: 'response', response: { content: '', toolCalls: [] } } as const
				return
			}
			if (userText.includes('slow')) {
				await new Promise((r) => setTimeout(r, 400))
			}
			yield { type: 'chunk', text: 'echo: ' } as const
			yield { type: 'chunk', text: userText } as const
			yield { type: 'response', response: { content: '', toolCalls: [] } } as const
		},
	})
	return requests
}

let container: any
let server: ChatServiceServer
let baseURL: string
let savedProvider: string | undefined
const clients: ChatServiceClient[] = []

function makeClient(options: Record<string, any> = {}) {
	// cached: false — container.client() caches by options, and each test wants its own socket.
	const client = container.client('chatServiceClient', { baseURL, assistant: 'tester', cached: false, ...options }) as ChatServiceClient
	clients.push(client)
	return client
}

beforeAll(async () => {
	savedProvider = process.env.LUCA_DEFAULT_PROVIDER
	process.env.LUCA_DEFAULT_PROVIDER = 'openai'
	container = new AGIContainer()
	installTransport(container.feature('modelProviders'))
	const manager = container.feature('assistantsManager')
	await manager.discover()
	manager.register('tester', (opts: any) => container.feature('assistant', {
		systemPrompt: 'You are a test assistant.',
		model: 'gpt-5',
		api: 'chat',
		...opts,
	}))
	manager.register('locked', (opts: any) => container.feature('assistant', { systemPrompt: 'x', model: 'gpt-5', api: 'chat', ...opts }))

	const port = await container.feature('networking').findOpenPort(4710)
	server = container.server('chatService', { port, defaultAssistant: 'tester' }) as ChatServiceServer
	server.handle('ping', (input) => ({ pong: input.n + 1 }))
	await server.start()
	baseURL = `http://localhost:${server.port}`
})

afterAll(async () => {
	for (const client of clients) {
		if (client.sessionId && client.isConnected) await client.clear().catch(() => {})
		await client.disconnect()
	}
	await server.stop()
	if (savedProvider === undefined) delete process.env.LUCA_DEFAULT_PROVIDER
	else process.env.LUCA_DEFAULT_PROVIDER = savedProvider
})

describe('chatService protocol', () => {
	it('exports JSON Schema for every request and event', () => {
		const spec = chatProtocolJSONSchema()
		expect(Object.keys(spec.requests)).toContain('register_tools')
		expect(JSON.stringify(spec.events)).toContain('tool_start')
	})

	it('folds messages into transcript entries with their tool calls', () => {
		const transcript = chatTranscriptFromMessages([
			{ role: 'system', content: 'x' },
			{ role: 'user', content: 'hi' },
			{ role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: { name: 'look', arguments: '{}' } }] },
			{ role: 'tool', tool_call_id: 'c1', content: 'found' },
			{ role: 'assistant', content: 'done' },
		])
		expect(transcript).toEqual([
			{ role: 'user', text: 'hi' },
			{ role: 'assistant', text: 'done', tools: [{ id: 'c1', name: 'look', args: '{}', result: 'found' }] },
		])
	})
})

describe('chatService server', () => {
	it('composes express and websocket on one port, and serves REST', async () => {
		expect(server.isListening).toBe(true)
		expect(server.express.isListening).toBe(true)
		expect(server.websocket.isListening).toBe(true)
		const health = await fetch(`${baseURL}/api/chat/health`).then((r) => r.json())
		expect(health).toEqual({ ok: true, wsPath: '/api/chat/ws', auth: false })
		const { assistants } = await fetch(`${baseURL}/api/chat/assistants`).then((r) => r.json())
		expect(assistants).toContain('tester')
	})

	it('streams a turn and keeps client state in step', async () => {
		const chat = makeClient()
		await chat.connect()
		expect(chat.sessionId).toBeTruthy()

		const types: string[] = []
		chat.on('event', (e: any) => types.push(e.type))
		const answer = await chat.ask('hello there')

		expect(answer).toBe('echo: hello there')
		expect(types[0]).toBe('turn_start')
		expect(types).toContain('chunk')
		expect(types.at(-1)).toBe('turn_complete')
		expect(chat.state.get('status')).toBe('idle')
		expect(chat.transcript).toEqual([
			{ role: 'user', text: 'hello there' },
			{ role: 'assistant', text: 'echo: hello there', tools: [] },
		])
		// The server transcript agrees with the one the client built from events.
		const fromServer = await chat.history()
		expect(fromServer.map((e) => e.text)).toEqual(['hello there', 'echo: hello there'])
	})

	it('runs a client tool when the server-side model calls it', async () => {
		const chat = makeClient()
		await chat.connect()
		const calls: any[] = []
		await chat.registerTool('pageTitle', {
			description: 'Read the page title',
			parameters: { type: 'object', properties: { q: { type: 'string' } } },
			handler: (args) => {
				calls.push(args)
				return { title: 'Inbox (3)' }
			},
		})
		expect(chat.state.get('remoteTools')).toEqual(['pageTitle'])
		expect(server.sessions.get(chat.sessionId!)!.assistant.tools.pageTitle).toBeTruthy()

		const ends: any[] = []
		chat.on('tool_end', (e: any) => ends.push(e))
		const answer = await chat.ask('please use pageTitle')

		expect(calls).toEqual([{ q: 'hi' }])
		expect(answer).toBe('tool said {"title":"Inbox (3)"}')
		expect(ends[0]).toMatchObject({ name: 'pageTitle', ok: true })
		expect(chat.transcript.at(-1)!.tools![0]).toMatchObject({ name: 'pageTitle', result: '{"title":"Inbox (3)"}' })
	})

	it('reports a client tool error to the model as a failed tool call', async () => {
		const chat = makeClient()
		await chat.connect()
		await chat.registerTool('explode', { description: 'Always fails', handler: () => { throw new Error('no DOM here') } })
		const ends: any[] = []
		chat.on('tool_end', (e: any) => ends.push(e))
		const answer = await chat.ask('use explode')
		expect(answer).toContain('no DOM here')
		expect(ends[0]).toMatchObject({ name: 'explode', ok: false })
	})

	it('drops a client tool when its socket disconnects', async () => {
		const chat = makeClient()
		await chat.connect()
		await chat.registerTool('ephemeral', { description: 'gone soon', handler: () => 'x' })
		const session = server.sessions.get(chat.sessionId!)!
		expect(session.assistant.tools.ephemeral).toBeTruthy()
		await chat.disconnect()
		await new Promise((r) => setTimeout(r, 100))
		expect(session.assistant.tools.ephemeral).toBeUndefined()
		expect(session.subscribers.size).toBe(0)
	})

	it('resumes a session on a second socket, including its transcript', async () => {
		const first = makeClient()
		await first.connect()
		await first.ask('remember me')

		const second = makeClient({ sessionId: first.sessionId })
		await second.connect()
		expect(second.sessionId).toBe(first.sessionId)
		expect(second.transcript.map((e) => e.text)).toEqual(['remember me', 'echo: remember me'])

		// Both sockets see the next turn.
		const seen: string[] = []
		second.on('turn_complete', (e: any) => seen.push(e.text))
		await first.ask('again')
		await new Promise((r) => setTimeout(r, 50))
		expect(seen).toEqual(['echo: again'])
	})

	it('queues a message sent during a running turn', async () => {
		const chat = makeClient()
		await chat.connect()
		const started = new Promise((r) => chat.once('turn_start', r))
		const slow = chat.ask('slow one')
		await started
		expect(chat.isRunning).toBe(true)
		const sent = await chat.send('second')
		expect(sent.queued).toBe(true)
		expect(await slow).toBe('echo: slow one')
		await new Promise((r) => setTimeout(r, 100))
		expect(chat.transcript.map((e) => e.text)).toEqual(['slow one', 'echo: slow one', 'second', 'echo: second'])
	})

	it('aborts a running turn', async () => {
		const chat = makeClient()
		await chat.connect()
		const started = new Promise((r) => chat.once('turn_start', r))
		const pending = chat.ask('slow please')
		pending.catch(() => {})
		await started
		expect(await chat.abort()).toBe(true)
		// Not expect(pending).rejects: bun's rejects matcher stops socket I/O while it waits, so the turn_failed frame never arrives.
		const error = await pending.then(() => null, (e) => e)
		expect(error?.message).toContain('aborted')
		expect(chat.state.get('status')).toBe('idle')
	})

	it('wakes a session from the server side', async () => {
		const chat = makeClient()
		await chat.connect()
		const messages: any[] = []
		chat.on('server_message', (e: any) => messages.push(e))
		const done = new Promise((resolve) => chat.once('turn_complete', resolve))
		expect(server.wake(chat.sessionId!, 'scheduled check', 'scheduler')).toBeTruthy()
		await done
		expect(messages[0]).toMatchObject({ text: 'scheduled check', from: 'scheduler' })
	})

	it('changes the model and restores the default with null', async () => {
		const chat = makeClient()
		await chat.connect()
		await chat.setSettings({ model: 'gpt-5-mini' })
		await new Promise((r) => setTimeout(r, 20))
		expect(chat.state.get('model')).toBe('gpt-5-mini')
		await chat.setSettings({ model: null })
		await new Promise((r) => setTimeout(r, 20))
		expect(chat.state.get('model')).toBe('gpt-5')
	})

	it('supports custom request types and rejects bad requests', async () => {
		const chat = makeClient()
		await chat.connect()
		expect(await chat.request('ping', { n: 1 })).toEqual({ pong: 2 })
		await expect(chat.request('nope')).rejects.toThrow('Unknown request type')
		await expect(chat.request('user_message', { sessionId: 'not-mine', text: 'x' })).rejects.toThrow('not open on this connection')
	})

	it('lists persisted threads with the session id to resume them', async () => {
		const chat = makeClient()
		await chat.connect()
		await chat.ask('persist this')
		const threads = await chat.threads('tester')
		expect(threads.some((t) => t.sessionId === chat.sessionId)).toBe(true)
	})

	it('validates every pushed frame against the event schema', async () => {
		const chat = makeClient()
		await chat.connect()
		const bad: any[] = []
		chat.on('event', (e: any) => { if (!ChatEventSchema.safeParse(e).success) bad.push(e) })
		await chat.ask('check frames')
		expect(bad).toEqual([])
	})
})

describe('chatService auth', () => {
	let secured: ChatServiceServer
	let url: string

	beforeAll(async () => {
		const port = await container.feature('networking').findOpenPort(4760)
		secured = container.server('chatService', { port, token: 'sekret', defaultAssistant: 'locked' }) as ChatServiceServer
		await secured.start()
		url = `http://localhost:${secured.port}`
	})
	afterAll(async () => { await secured.stop() })

	it('rejects REST calls and socket requests without the token', async () => {
		expect((await fetch(`${url}/api/chat/assistants`)).status).toBe(401)
		const chat = container.client('chatServiceClient', { baseURL: url, cached: false }) as ChatServiceClient
		clients.push(chat)
		await expect(chat.connect()).rejects.toThrow('Not authenticated')
		await chat.disconnect()
	})

	it('accepts a client with the token', async () => {
		const chat = container.client('chatServiceClient', { baseURL: url, token: 'sekret', cached: false }) as ChatServiceClient
		clients.push(chat)
		await chat.connect()
		expect(chat.state.get('authenticated')).toBe(true)
		expect(chat.state.get('assistant')).toBe('locked')
		expect((await chat.assistants()).assistants).toContain('locked')
	})
})

describe('browserAssistant', () => {
	it('registers page tools on the server session and answers through them', async () => {
		const { BrowserAssistant } = await import('../src/web/features/browser-assistant')
		const { z } = await import('zod')
		const assistant = new BrowserAssistant({ baseURL, assistant: 'tester' } as any, container.context) as any
		const page = { title: 'Quarterly report' }
		assistant.addTool('readTitle', () => ({ title: page.title }), z.object({}).describe('Read the page title'))
		assistant.use({
			schemas: { readPath: z.object({ q: z.string().optional() }).describe('Read the page path') },
			handlers: { readPath: () => '/reports/q3' },
		})

		const events: string[] = []
		assistant.on('toolCall', (name: string) => events.push(`call:${name}`))
		assistant.on('toolResult', (name: string) => events.push(`result:${name}`))
		assistant.on('response', () => events.push('response'))

		await assistant.start()
		clients.push(assistant.client)
		expect(assistant.isStarted).toBe(true)
		expect(assistant.client.state.get('remoteTools')).toEqual(['readTitle', 'readPath'])
		const serverTool = server.sessions.get(assistant.sessionId)!.assistant.tools.readTitle
		expect(serverTool.description).toBe('Read the page title')

		expect(await assistant.ask('use readTitle')).toBe('tool said {"title":"Quarterly report"}')
		expect(events).toEqual(['call:readTitle', 'result:readTitle', 'response'])

		// A tool added after start registers right away.
		assistant.addTool(function readLang() { return 'en' })
		await new Promise((r) => setTimeout(r, 50))
		expect(assistant.client.state.get('remoteTools')).toContain('readLang')
		expect(await assistant.ask('use readLang')).toBe('tool said en')
	})
})
