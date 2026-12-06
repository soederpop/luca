import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { z } from 'zod'
import { connect as tcpConnect } from 'net'
import { AGIContainer } from '../src/agi/container.server'
import type { ChatServiceServer, ChatSession } from '../src/servers/chat-service'
import { pushAssistantMessage } from '../src/servers/chat-service'
import type { ChatServiceClient } from '../src/clients/chat-service'
import { CHAT_PROTOCOL_VERSION, ChatEventSchema, ChatSessionSnapshotSchema, chatProtocolJSONSchema } from '../src/schemas/chat-service'

/**
 * Fake model, a superset of the one in chat-service.test.ts.
 *   "use <tool>"       one tool call, then "tool said <result>"
 *   "both <tool>"      two calls of the same tool in one response (q: a, q: b)
 *   "narrate <tool>"   text first, then a tool call
 *   "slow"             the answer waits 400ms
 *   "boom"             the provider throws while `failing.on` is true
 *   "think"            a reasoning delta before the answer
 */
const failing = { on: true }
const requests: any[] = []

function textOf(content: any): string {
	if (typeof content === 'string') return content
	if (Array.isArray(content)) return content.map((part) => part?.text || '').join('')
	return ''
}

function installTransport(providers: any) {
	providers.registerTransport('openai-chat-completions', {
		apiMode: 'openai-chat-completions',
		async *stream(request: any) {
			requests.push(request)
			const messages = request.messages
			const last = messages[messages.length - 1]
			const users = messages.filter((m: any) => m.role === 'user')
			const userText = textOf(users[users.length - 1]?.content)
			const firstCall = last.role === 'user'

			if (userText.includes('boom') && failing.on) throw Object.assign(new Error('provider exploded'), { name: 'ProviderError' })

			const both = userText.match(/both (\w+)/)?.[1]
			if (firstCall && both) {
				yield { type: 'response', response: { content: '', toolCalls: [
					{ id: `call_${requests.length}_a`, name: both, rawArguments: '{"q":"a"}' },
					{ id: `call_${requests.length}_b`, name: both, rawArguments: '{"q":"b"}' },
				] } } as const
				return
			}
			const narrate = userText.match(/narrate (\w+)/)?.[1]
			if (firstCall && narrate) {
				yield { type: 'chunk', text: 'let me look. ' } as const
				yield { type: 'response', response: { content: '', toolCalls: [{ id: `call_${requests.length}`, name: narrate, rawArguments: '{"q":"hi"}' }] } } as const
				return
			}
			const wanted = userText.match(/use (\w+)/)?.[1]
			if (firstCall && wanted) {
				yield { type: 'response', response: { content: '', toolCalls: [{ id: `call_${requests.length}`, name: wanted, rawArguments: '{"q":"hi"}' }] } } as const
				return
			}
			if (last.role === 'tool') {
				const results = messages.slice(messages.lastIndexOf(users[users.length - 1]) + 1).filter((m: any) => m.role === 'tool').map((m: any) => m.content)
				yield { type: 'chunk', text: `tool said ${results.join(' | ')}` } as const
				yield { type: 'response', response: { content: '', toolCalls: [] } } as const
				return
			}
			if (userText.includes('slow')) await new Promise((r) => setTimeout(r, 400))
			if (userText.includes('think')) yield { type: 'reasoning', text: 'pondering' } as const
			yield { type: 'chunk', text: 'echo: ' } as const
			yield { type: 'chunk', text: userText } as const
			yield { type: 'response', response: { content: '', toolCalls: [] } } as const
		},
	})
}

let container: any
let server: ChatServiceServer
let baseURL: string
let savedProvider: string | undefined
const clients: ChatServiceClient[] = []
const servers: ChatServiceServer[] = []

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(check: () => any, ms = 3000): Promise<void> {
	const until = Date.now() + ms
	while (Date.now() < until) {
		if (check()) return
		await sleep(10)
	}
	throw new Error('waitFor timed out')
}

function clientFor(url: string, options: Record<string, any> = {}) {
	// cached: false — container.client() caches by options, and each test wants its own socket.
	const client = container.client('chatServiceClient', { baseURL: url, assistant: 'tester', cached: false, ...options }) as ChatServiceClient
	clients.push(client)
	return client
}
const makeClient = (options: Record<string, any> = {}) => clientFor(baseURL, options)

let nextPort = 4810
async function makeServer(options: Record<string, any> = {}) {
	const port = await container.feature('networking').findOpenPort(nextPort)
	nextPort = port + 1
	const chat = container.server('chatService', { port, defaultAssistant: 'tester', cached: false, ...options }) as ChatServiceServer
	servers.push(chat)
	await chat.start()
	return { chat, url: `http://localhost:${chat.port}` }
}

/** Record every event a client gets, and check each against the schema. */
function record(chat: ChatServiceClient) {
	const events: any[] = []
	const invalid: any[] = []
	chat.on('event', (e: any) => {
		events.push(e)
		if (!String(e.type).includes('.') && !ChatEventSchema.safeParse(e).success) invalid.push(e)
	})
	return { events, invalid, types: () => events.map((e) => e.type), of: (type: string) => events.filter((e) => e.type === type) }
}

beforeAll(async () => {
	savedProvider = process.env.LUCA_DEFAULT_PROVIDER
	process.env.LUCA_DEFAULT_PROVIDER = 'openai'
	container = new AGIContainer()
	installTransport(container.feature('modelProviders'))
	const manager = container.feature('assistantsManager')
	await manager.discover()
	for (const name of ['tester', 'second']) {
		manager.register(name, (opts: any) => container.feature('assistant', {
			systemPrompt: 'You are a test assistant.',
			model: 'gpt-5',
			api: 'chat',
			...opts,
		}))
	}
	const made = await makeServer()
	server = made.chat
	baseURL = made.url
})

afterAll(async () => {
	// About 50 clients and their threads. One at a time this took 3 of the
	// hook's 5 seconds, and timed out on a busy machine.
	await Promise.all(clients.map(async (client) => {
		if (client.sessionId && client.isConnected) await client.clear().catch(() => {})
		await client.disconnect().catch(() => {})
	}))
	await Promise.all(servers.map(async (chat) => {
		// Leave no test threads behind in the conversation history.
		await Promise.all([...chat.sessions.values()].map((session) => chat.deleteThread(session.id, session.assistantName).catch(() => {})))
		await chat.stop()
	}))
	if (savedProvider === undefined) delete process.env.LUCA_DEFAULT_PROVIDER
	else process.env.LUCA_DEFAULT_PROVIDER = savedProvider
}, 60_000)

describe('chatService protocol version 2', () => {
	it('publishes version 2 with the new requests and events', () => {
		const spec = chatProtocolJSONSchema()
		expect(spec.version).toBe(2)
		expect(CHAT_PROTOCOL_VERSION).toBe(2)
		for (const type of ['unqueue', 'send_now', 'retry_turn', 'delete_thread', 'rename_thread']) expect(Object.keys(spec.requests)).toContain(type)
		const events = JSON.stringify(spec.events)
		for (const type of ['segment_end', 'steer_accepted', 'steer_dropped', 'message_queued', 'message_dequeued', 'thread_deleted', 'thread_renamed']) expect(events).toContain(type)
	})

	it('still sends the version 1 snapshot fields', async () => {
		const chat = makeClient({ autoOpen: false })
		await chat.connect()
		const snapshot = await chat.openSession({ assistant: 'tester' })
		expect(ChatSessionSnapshotSchema.safeParse(snapshot).success).toBe(true)
		expect(snapshot).toMatchObject({ protocolVersion: 2, partial: '', queued: 0, live: [], queue: [], failedTurn: null, status: 'idle' })
	})
})

describe('chatService extension points', () => {
	it('runs a beforeTurn hook that adds a turn-scoped tool', async () => {
		const chat = makeClient()
		await chat.connect()
		const seen: any[] = []
		const off = server.beforeTurn((ctx) => {
			if (ctx.session.id !== chat.sessionId) return
			seen.push({ text: ctx.text, source: ctx.source, hasSignal: typeof ctx.signal?.aborted === 'boolean' })
			ctx.session.useTools({
				schemas: { clock: z.object({ q: z.string().optional() }).describe('Read the time') },
				handlers: { clock: () => 'noon' },
			}, { scope: 'turn' })
			ctx.session.addPromptExtension('today', 'Today is a test day.', { scope: 'turn' })
		})
		const session = server.sessions.get(chat.sessionId!)!
		const answer = await chat.ask('use clock')
		off()

		expect(answer).toBe('tool said noon')
		expect(seen).toEqual([{ text: 'use clock', source: 'user', hasSignal: true }])
		// The system prompt of that turn carried the extension.
		expect(JSON.stringify(requests.at(-1).messages[0])).toContain('Today is a test day.')
		expect(server.snapshot(session).tools).not.toContain('clock')
		expect((session.assistant as any).systemPromptExtensions.today).toBeUndefined()
	})

	it('passes askOptions and a replacement text from beforeTurn to the assistant', async () => {
		const chat = makeClient()
		await chat.connect()
		const off = server.beforeTurn((ctx) => (ctx.session.id === chat.sessionId ? { askOptions: { instructions: 'Be brief.' }, text: `${ctx.text} (rewritten)` } : undefined))
		const starts: any[] = []
		chat.on('turn_start', (e: any) => starts.push(e))
		expect(await chat.ask('original')).toBe('echo: original (rewritten)')
		off()
		// The event keeps what the user typed.
		expect(starts[0].text).toBe('original')
	})

	it('runs one turn on another assistant when beforeTurn returns one', async () => {
		const chat = makeClient()
		await chat.connect()
		const other = container.feature('assistant', { systemPrompt: 'I am the stand-in.', model: 'gpt-5', api: 'chat', cached: false })
		await other.start()
		const off = server.beforeTurn((ctx) => (ctx.session.id === chat.sessionId ? { assistant: other } : undefined))
		const chunks: string[] = []
		chat.on('chunk', (e: any) => chunks.push(e.text))
		expect(await chat.ask('who answers')).toBe('echo: who answers')
		off()
		expect(JSON.stringify(requests.at(-1).messages[0])).toContain('I am the stand-in.')
		expect(chunks.join('')).toBe('echo: who answers')
	})

	it('keeps a turn that ran on another assistant in the session transcript and thread', async () => {
		const chat = makeClient()
		await chat.connect()
		const id = chat.sessionId!
		const session = server.sessions.get(id)!
		const other = container.feature('assistant', { systemPrompt: 'I am the stand-in.', model: 'gpt-5', api: 'chat', cached: false })
		await other.start()
		const off = server.beforeTurn((ctx) => (ctx.session.id === id && ctx.text.includes('stand-in') ? { assistant: other } : undefined))
		const log = record(chat)

		expect(await chat.ask('ask the stand-in', { messageId: 'swap-1' })).toBe('echo: ask the stand-in')
		const done = log.of('turn_complete')[0]
		// The session's own conversation holds the message and the answer, with the ids the events carried.
		expect(session.assistant.messages.filter((m: any) => m.role !== 'system')).toEqual([
			{ role: 'user', content: 'ask the stand-in' },
			{ role: 'assistant', content: 'echo: ask the stand-in' },
		])
		expect((await chat.history()).map((e) => [e.id, e.role, e.text])).toEqual([
			['swap-1', 'user', 'ask the stand-in'],
			[done.assistantMessageId, 'assistant', 'echo: ask the stand-in'],
		])

		// The session's own assistant sees that turn on its next one.
		expect(await chat.ask('and now you')).toBe('echo: and now you')
		expect(requests.at(-1).messages.map((m: any) => textOf(m.content)).slice(1)).toEqual(['ask the stand-in', 'echo: ask the stand-in', 'and now you'])
		off()

		// And the thread on disk has it: a new session object reads it back.
		await chat.disconnect()
		await server.dropSession(id)
		const reopened = await server.openSession(id, 'tester')
		expect(server.snapshot(reopened).transcript.map((e: any) => [e.id, e.text]).slice(0, 2)).toEqual([
			['swap-1', 'ask the stand-in'],
			[done.assistantMessageId, 'echo: ask the stand-in'],
		])
		expect(log.invalid).toEqual([])
		await server.deleteThread(id, 'tester')
	})

	it('retries a failed turn on the other assistant it ran on', async () => {
		failing.on = true
		const chat = makeClient()
		await chat.connect()
		const id = chat.sessionId!
		const other = container.feature('assistant', { systemPrompt: 'I am the stand-in.', model: 'gpt-5', api: 'chat', cached: false })
		await other.start()
		// The hook swaps the first attempt only: the retry has to find the assistant by itself.
		let swaps = 0
		const off = server.beforeTurn((ctx) => (ctx.session.id === id && !ctx.retry && ++swaps ? { assistant: other } : undefined))
		const log = record(chat)

		const error = await chat.ask('boom stand-in', { messageId: 'swap-f' }).then(() => null, (e) => e)
		expect(error?.message).toBe('provider exploded')
		expect(log.of('turn_failed')[0]).toMatchObject({ retryable: true, messageId: 'swap-f' })
		expect((await chat.history()).map((e) => [e.id, e.text])).toEqual([['swap-f', 'boom stand-in']])

		failing.on = false
		expect(await chat.retry()).toBe('echo: boom stand-in')
		failing.on = true
		off()
		expect(swaps).toBe(1)
		expect(JSON.stringify(requests.at(-1).messages[0])).toContain('I am the stand-in.')
		// The user message is in the session's transcript once, with its answer.
		expect((await chat.history()).map((e) => [e.id, e.text])).toEqual([
			['swap-f', 'boom stand-in'],
			[expect.any(String), 'echo: boom stand-in'],
		])
		expect(chat.failedTurn).toBeNull()
		expect(log.invalid).toEqual([])
	})

	it('merges providerOptions from beforeTurn for one turn and keeps the harness session', async () => {
		const providers = container.feature('modelProviders')
		const seen: any[] = []
		providers.registerProfile({ id: 'turn-fake', apiMode: 'turn-fake', auth: 'none', defaultModel: 'turn-model' })
		providers.registerTransport('turn-fake', {
			apiMode: 'turn-fake',
			async *stream(request: any) {
				seen.push(request.providerOptions)
				yield { type: 'response', response: { content: `turn ${seen.length}`, toolCalls: [], providerData: { harnessSession: 'hs-1', turn: seen.length } } } as const
			},
		})
		container.feature('assistantsManager').register('harness', (opts: any) => container.feature('assistant', {
			systemPrompt: 'You drive a harness.',
			provider: 'turn-fake',
			providerOptions: { cwd: '/tmp/repo', permissionMode: 'default' },
			...opts,
		}))
		const chat = makeClient({ assistant: 'harness' })
		await chat.connect()
		const session = server.sessions.get(chat.sessionId!)!
		const stored = () => (session.assistant as any).conversation.options.providerOptions
		const before = { ...stored() }

		const off = server.beforeTurn((ctx) => (ctx.session.id === session.id && ctx.text.includes('plan')
			? { providerOptions: { permissionMode: 'plan', allowedTools: ['Read'] } }
			: undefined))
		// A second hook adds to the first one's options instead of replacing them.
		const off2 = server.beforeTurn((ctx) => (ctx.session.id === session.id && ctx.text.includes('plan') ? { askOptions: { providerOptions: { sandbox: 'read-only' } } } : undefined))
		expect(await chat.ask('first')).toBe('turn 1')
		expect(await chat.ask('plan this')).toBe('turn 2')
		expect(await chat.ask('third')).toBe('turn 3')
		off()
		off2()

		expect(seen[0]).toMatchObject({ cwd: '/tmp/repo', permissionMode: 'default' })
		expect(seen[0].allowedTools).toBeUndefined()
		// One turn: merged over the assistant's own options, with the session of the turn before.
		expect(seen[1]).toMatchObject({ cwd: '/tmp/repo', permissionMode: 'plan', allowedTools: ['Read'], sandbox: 'read-only', previousProviderData: { harnessSession: 'hs-1', turn: 1 } })
		// The next turn has the assistant's own options again, and still the harness session.
		expect(seen[2]).toMatchObject({ cwd: '/tmp/repo', permissionMode: 'default', previousProviderData: { harnessSession: 'hs-1', turn: 2 } })
		expect(seen[2].allowedTools).toBeUndefined()
		expect(seen[2].sandbox).toBeUndefined()
		expect(stored()).toEqual(before)
	})

	it('adds a message to the history with pushAssistantMessage', async () => {
		const chat = makeClient()
		await chat.connect()
		const session = server.sessions.get(chat.sessionId!)!
		pushAssistantMessage(session.assistant, { role: 'user', content: 'Note: the deploy finished.' })
		expect(await chat.ask('anything new')).toBe('echo: anything new')
		expect(requests.at(-1).messages.map((m: any) => textOf(m.content)).slice(1)).toEqual(['Note: the deploy finished.', 'anything new'])
	})

	it('saves metadata in call order when two saves overlap', async () => {
		const chat = makeClient()
		await chat.connect()
		const id = chat.sessionId!
		const session = server.sessions.get(id)!
		await chat.ask('make a thread')
		// The first save is slow, the second is fast: without a queue the older value lands last.
		const assistant = session.assistant as any
		const save = assistant.save.bind(assistant)
		const written: any[] = []
		let calls = 0
		assistant.save = async (options: any) => {
			if (++calls === 1) await sleep(120)
			const result = await save(options)
			written.push(options?.metadata?.step)
			return result
		}
		const first = session.setMetadata({ step: 'one' })
		await sleep(20)
		const second = session.setMetadata({ step: 'two' })
		await Promise.all([first, second])
		assistant.save = save
		expect(written).toEqual(['one', 'two'])

		await chat.disconnect()
		await server.dropSession(id)
		const reopened = await server.openSession(id, 'tester')
		expect(reopened.getMetadata('step')).toBe('two')
		await server.deleteThread(id, 'tester')
	})

	it('rejects a pending askClient with an AbortError when its signal aborts', async () => {
		const chat = makeClient({ capabilities: { approvals: true } })
		await chat.connect()
		const session = server.sessions.get(chat.sessionId!)!
		let asks = 0
		chat.onAsk('slow.ask', () => { asks++; return new Promise<void>(() => {}) })

		const controller = new AbortController()
		const startedAt = Date.now()
		const pending = server.askClient(session, 'slow.ask', {}, { timeoutMs: 20_000, signal: controller.signal }).then(() => null, (e) => e)
		await waitFor(() => asks === 1)
		controller.abort()
		const error = await pending
		expect(error?.name).toBe('AbortError')
		expect(Date.now() - startedAt).toBeLessThan(5000)
		expect((server as any)._asks.size).toBe(0)
		// A signal that already aborted sends nothing.
		const late = await server.askClient(session, 'slow.ask', {}, { signal: controller.signal }).then(() => null, (e) => e)
		expect(late?.name).toBe('AbortError')
		expect(asks).toBe(1)

		// A tool handler passes the turn's signal: aborting the turn ends its ask.
		expect(session.turnSignal).toBeUndefined()
		let toolError: any
		let hookSignal: AbortSignal | undefined
		const off = server.beforeTurn((ctx) => { if (ctx.session.id === session.id) hookSignal = ctx.signal })
		session.useTools({
			schemas: { approve: z.object({ q: z.string().optional() }).describe('Ask the user to approve') },
			handlers: {
				approve: async () => {
					expect(session.turnSignal).toBe(hookSignal)
					try {
						return await server.askClient(session, 'slow.ask', {}, { timeoutMs: 20_000, signal: session.turnSignal })
					} catch (err) {
						toolError = err
						throw err
					}
				},
			},
		})
		const turn = chat.ask('use approve').then(() => null, (e) => e)
		await waitFor(() => asks === 2)
		await chat.abort()
		await waitFor(() => !!toolError)
		expect(toolError.name).toBe('AbortError')
		expect((await turn)?.message).toContain('aborted')
		off()
		expect((server as any)._asks.size).toBe(0)
	})

	it('runs afterTurn when the turn completes and when it is aborted', async () => {
		const chat = makeClient()
		await chat.connect()
		const ended: any[] = []
		const off = server.afterTurn((ctx) => { if (ctx.session.id === chat.sessionId) ended.push({ status: ctx.status, answer: ctx.answer }) })

		await chat.ask('fine')
		const started = new Promise((r) => chat.once('turn_start', r))
		const pending = chat.ask('slow one').then(() => null, (e) => e)
		await started
		await chat.abort()
		expect((await pending)?.message).toContain('aborted')
		await waitFor(() => ended.length === 2)
		off()
		expect(ended).toEqual([{ status: 'complete', answer: 'echo: fine' }, { status: 'aborted', answer: undefined }])
	})

	it('scopes interceptors and keeps metadata with the thread', async () => {
		const chat = makeClient()
		await chat.connect()
		const session = server.sessions.get(chat.sessionId!)!
		session.useTools({ schemas: { vault: z.object({ q: z.string().optional() }).describe('Open the vault') }, handlers: { vault: () => 'gold' } })
		expect(server.snapshot(session).tools).toContain('vault')

		const remove = session.intercept('beforeToolCall', async (ctx, next) => {
			if (ctx.name === 'vault') { ctx.skip = true; ctx.result = JSON.stringify({ error: 'Not allowed' }) }
			await next()
		})
		expect(await chat.ask('use vault')).toContain('Not allowed')
		remove()
		expect(await chat.ask('use vault')).toBe('tool said gold')

		await session.setMetadata({ project: 'apollo', _secret: 'server only' })
		expect(session.getMetadata('project')).toBe('apollo')
		expect(server.snapshot(session).metadata).toEqual({ project: 'apollo' })
		await expect(session.setMetadata({ chatMessages: [] })).rejects.toThrow('chat service owns')

		const mine = await server.listThreads('tester', { metadata: { project: 'apollo' } })
		expect(mine.map((t) => t.sessionId)).toEqual([chat.sessionId!])
		expect(mine[0]!.metadata).toEqual({ project: 'apollo' })
		expect(await server.listThreads('tester', { metadata: { project: 'gemini' } })).toEqual([])
		// The client's REST listing takes the same filter.
		expect((await chat.threads('tester', { metadata: { project: 'apollo' } })).map((t) => t.sessionId)).toEqual([chat.sessionId!])

		// A fresh session object reads the metadata back from the thread.
		const id = chat.sessionId!
		await chat.disconnect()
		await server.dropSession(id)
		const reopened = await server.openSession(id, 'tester')
		expect(reopened).not.toBe(session)
		expect(reopened.getMetadata()).toEqual({ project: 'apollo', _secret: 'server only' })
		await server.deleteThread(id, 'tester')
	})

	it('stores client capabilities and gates reasoning by them', async () => {
		const { chat: gated, url } = await makeServer({ gateReasoning: true })
		const changes: any[] = []
		gated.on('subscribersChanged', (_session: any, change: any) => changes.push(Object.keys(change)[0]))

		const thinker = clientFor(url, { capabilities: { reasoning: true, voice: 'pcm16' } })
		await thinker.connect()
		const plain = clientFor(url, { sessionId: thinker.sessionId })
		await plain.connect()
		const session = gated.sessions.get(thinker.sessionId!)!
		const [first] = session.socketsWith('reasoning')

		expect(session.subscribers.size).toBe(2)
		expect(session.socketsWith('reasoning')).toHaveLength(1)
		expect(session.capabilityOf(first, 'voice')).toBe('pcm16')
		expect(session.everySocketHas('reasoning')).toBe(false)
		expect(changes).toEqual(['joined', 'joined'])

		const got = { thinker: 0, plain: 0 }
		thinker.on('reasoning', () => got.thinker++)
		plain.on('reasoning', () => got.plain++)
		await thinker.ask('think about it')
		await sleep(30)
		expect(got).toEqual({ thinker: 1, plain: 0 })

		await plain.disconnect()
		await waitFor(() => changes.length === 3)
		expect(changes[2]).toBe('left')
		expect(session.everySocketHas('reasoning')).toBe(true)
	})

	it('asks a capable client and rejects when it disconnects', async () => {
		const capable = makeClient({ capabilities: { approvals: true } })
		await capable.connect()
		const other = makeClient({ sessionId: capable.sessionId })
		await other.connect()
		const session = server.sessions.get(capable.sessionId!)!
		const asked: any[] = []
		capable.onAsk('approval.request', (data, ask) => {
			asked.push({ data, ask })
			return { approved: data.action === 'deploy' }
		})
		other.onAsk('approval.request', () => ({ approved: 'wrong socket' }))

		expect(await server.askClient(session, 'approval.request', { action: 'deploy' }, { capability: 'approvals' })).toEqual({ approved: true })
		expect(asked[0].data).toEqual({ sessionId: session.id, action: 'deploy' })
		await expect(server.askClient(session, 'approval.request', {}, { capability: 'teleport' })).rejects.toThrow('capability "teleport"')
		// A client with no handler for the type answers with an error instead of leaving the server waiting.
		// Not expect().rejects: bun's rejects matcher stops socket I/O while it waits.
		const unanswered = await server.askClient(session, 'unknown.ask', {}, { capability: 'approvals' }).then(() => null, (e) => e)
		expect(unanswered?.message).toContain('does not answer')

		let release!: () => void
		capable.onAsk('slow.ask', () => new Promise<void>((r) => { release = r }))
		const pending = server.askClient(session, 'slow.ask', {}, { capability: 'approvals', timeoutMs: 5000 }).then(() => null, (e) => e)
		await sleep(50)
		await capable.disconnect()
		expect((await pending)?.message).toContain('disconnected before answering')
		release?.()
	})

	it('publishes namespaced events to chosen sockets and broadcasts to all', async () => {
		const a = makeClient({ capabilities: { canvas: true } })
		await a.connect()
		const b = makeClient({ sessionId: a.sessionId })
		await b.connect()
		const elsewhere = makeClient()
		await elsewhere.connect()
		const session = server.sessions.get(a.sessionId!)!
		const got: Record<string, any[]> = { a: [], b: [], elsewhere: [], broadcast: [] }
		a.on('canvas.updated', (e: any) => got.a!.push(e))
		b.on('canvas.updated', (e: any) => got.b!.push(e))
		elsewhere.on('canvas.updated', (e: any) => got.elsewhere!.push(e))
		for (const client of [a, b, elsewhere]) client.on('broadcast', (e: any) => got.broadcast!.push(e))

		server.publish(session, { type: 'canvas.updated', sessionId: session.id, docId: 'd1' }, { to: (ws) => !!session.capabilityOf(ws, 'canvas') })
		server.publish(session, { type: 'canvas.updated', sessionId: session.id, docId: 'd2' })
		server.broadcast({ type: 'build.finished', ok: true })
		await sleep(50)

		expect(got.a!.map((e) => e.docId)).toEqual(['d1', 'd2'])
		expect(got.b!.map((e) => e.docId)).toEqual(['d2'])
		expect(got.elsewhere).toEqual([])
		expect(got.broadcast).toHaveLength(3)
		expect(() => server.publish(session, { type: 'made_up', sessionId: session.id } as any)).toThrow('namespaced type')
	})

	it('handles one-way frames and binary frames', async () => {
		const chat = makeClient()
		await chat.connect()
		const events: any[] = []
		const binary: any[] = []
		server.handleEvent('typing', (input, ctx) => { events.push({ input, session: ctx.session?.id }) })
		const off = server.onBinary((ws, data, ctx) => {
			binary.push({ bytes: [...new Uint8Array(data)], sessions: ctx.sessions.map((s) => s.id) })
			server.sendBinary(ws, new Uint8Array([9, 8, 7]))
		})
		const back: any[] = []
		chat.socket.on('message', (msg: any) => { if (!msg?.type && !msg?.replyTo) back.push(msg) })

		await chat.sendEvent('typing', { sessionId: chat.sessionId, on: true })
		await chat.socket.send(new Uint8Array([1, 2, 3]))
		await waitFor(() => events.length === 1 && binary.length === 1 && back.length === 1)
		off()

		expect(events[0]).toEqual({ input: { sessionId: chat.sessionId, on: true }, session: chat.sessionId })
		expect(binary[0]).toEqual({ bytes: [1, 2, 3], sessions: [chat.sessionId] })
		// The socket still works for requests after a binary frame.
		expect(await chat.ask('still here')).toBe('echo: still here')
	})

	it('answers a JSON request that arrives in the same read as a binary frame', async () => {
		const binary: number[][] = []
		const off = server.onBinary((_ws, data) => { binary.push([...new Uint8Array(data)]) })
		server.handle('probe.echo', (input) => ({ got: input.n }))

		// A raw socket, so both frames go out in one write and reach the server in one read.
		const frame = (opcode: number, payload: Buffer) => {
			const mask = Buffer.from([0x11, 0x22, 0x33, 0x44])
			const length = payload.length < 126 ? Buffer.from([0x80 | payload.length]) : Buffer.from([0x80 | 126, payload.length >> 8, payload.length & 0xff])
			return Buffer.concat([Buffer.from([0x80 | opcode]), length, mask, Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]!))])
		}
		const socket = tcpConnect(server.port, '127.0.0.1')
		let received = ''
		let sent = false
		socket.on('data', (chunk: Buffer) => {
			received += chunk.toString('latin1')
			if (sent || !received.includes('\r\n\r\n')) return
			sent = true
			socket.write(Buffer.concat([
				frame(0x2, Buffer.from([1, 2, 3])),
				frame(0x1, Buffer.from(JSON.stringify({ type: 'probe.echo', requestId: 'same-read', data: { n: 7 } }))),
				frame(0x2, Buffer.from([4, 5])),
				frame(0x1, Buffer.from(JSON.stringify({ type: 'probe.echo', requestId: 'same-read-2', data: { n: 8 } }))),
			]))
		})
		socket.write([
			`GET ${server.wsPath} HTTP/1.1`,
			`Host: 127.0.0.1:${server.port}`,
			'Upgrade: websocket',
			'Connection: Upgrade',
			'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
			'Sec-WebSocket-Version: 13',
			'', '',
		].join('\r\n'))
		try {
			await waitFor(() => received.includes('{"replyTo":"same-read-2"'))
		} finally {
			socket.destroy()
			off()
		}
		expect(received).toContain('101 Switching Protocols')
		expect(received).toContain('{"replyTo":"same-read","data":{"got":7}}')
		expect(received).toContain('{"replyTo":"same-read-2","data":{"got":8}}')
		expect(binary).toEqual([[1, 2, 3], [4, 5]])

		// bun hands over the frames of one read in separate ticks. A runtime that
		// hands them over in one tick (the ws package on node) is the case that
		// lost the JSON frame, so deliver two frames to the server socket that way.
		const chat = makeClient()
		await chat.connect()
		const ws = [...server.sessions.get(chat.sessionId!)!.subscribers][0]
		const replies: any[] = []
		chat.socket.on('message', (msg: any) => { if (msg?.replyTo === 'one-tick') replies.push(msg) })
		const off2 = server.onBinary((_ws, data) => { binary.push([...new Uint8Array(data)]) })
		ws.emit('message', Buffer.from([6, 7]), true)
		ws.emit('message', Buffer.from(JSON.stringify({ type: 'probe.echo', requestId: 'one-tick', data: { n: 9 } })), false)
		await waitFor(() => replies.length === 1)
		off2()
		expect(replies[0].data).toEqual({ got: 9 })
		expect(binary.at(-1)).toEqual([6, 7])
	})

	it('merges extra settings, applies sampling, and restores both on a new server', async () => {
		const first = await makeServer()
		const changes: any[] = []
		first.chat.onSettings((session, settings, changed) => changes.push({ id: session.id, settings, changed }))
		const chat = clientFor(first.url)
		await chat.connect()
		const id = chat.sessionId!

		await chat.setSettings({ temperature: 0.3, extra: { accessMode: 'read', theme: 'dark' } })
		const merged = await chat.setSettings({ extra: { theme: null, voice: 'on' } })
		expect(merged).toEqual({ temperature: 0.3, extra: { accessMode: 'read', voice: 'on' } })
		expect(changes.at(-1)).toEqual({ id, settings: merged, changed: ['extra.theme', 'extra.voice'] })
		expect((first.chat.sessions.get(id)!.assistant as any).conversation.state.get('temperature')).toBe(0.3)

		await chat.ask('save me')
		await chat.disconnect()
		await first.chat.stop()

		const second = await makeServer()
		const restored: any[] = []
		second.chat.onSettings((_session, settings) => restored.push(settings))
		const session = await second.chat.openSession(id, 'tester')
		expect(session.settings).toEqual({ temperature: 0.3, extra: { accessMode: 'read', voice: 'on' } })
		expect(restored).toEqual([session.settings])
		expect((session.assistant as any).conversation.state.get('temperature')).toBe(0.3)
		// Null puts the assistant's own value back.
		second.chat.applySettings(session, { temperature: null })
		expect((session.assistant as any).conversation.state.get('temperature')).toBeNull()
		await second.chat.deleteThread(id, 'tester')
	})

	it('a provider switch keeps that provider\'s own model, and the startup model returns with the startup provider', async () => {
		const { chat: server } = await makeServer()
		const session = await server.openSession(`model-${Date.now()}`, 'tester')
		const a = session.assistant as any
		const calls: string[] = []
		a.setProvider = (provider: any) => { calls.push(`provider:${provider}`); return a }
		a.setModel = (model: string) => { calls.push(`model:${model}`); return a }
		session.defaults = { ...session.defaults, model: 'startup-model', provider: 'startup' }

		server.applySettings(session, { provider: 'local' }, { persist: false })
		expect(calls).toEqual(['provider:local'])

		calls.length = 0
		server.applySettings(session, { model: 'picked' }, { persist: false })
		expect(calls).toEqual(['model:picked'])

		calls.length = 0
		server.applySettings(session, { provider: 'startup', model: null }, { persist: false })
		expect(calls).toEqual(['provider:startup', 'model:startup-model'])
		await server.deleteThread(session.id, 'tester').catch(() => {})
	})

	it('rejects an upgrade and a REST call the authorize option refuses', async () => {
		const seen: string[] = []
		const { chat: guarded, url } = await makeServer({
			authorize: (req: any) => {
				seen.push(String(req.url))
				return String(req.url).includes('key=open-sesame') || req.headers?.['x-key'] === 'open-sesame'
			},
		})
		expect((await fetch(`${url}/api/chat/assistants`)).status).toBe(401)
		expect((await fetch(`${url}/api/chat/assistants`, { headers: { 'x-key': 'open-sesame' } })).status).toBe(200)
		expect((await fetch(`${url}/api/chat/info`).then((r) => r.json())).auth).toBe(true)

		const stranger = clientFor(url, { reconnect: false })
		const refused = await stranger.connect().then(() => null, (e) => e ?? new Error('refused'))
		expect(refused).toBeTruthy()
		expect(guarded.state.get('connections')).toBe(0)

		// An accepted socket needs no auth request.
		const friend = clientFor(url, { socketQuery: { key: 'open-sesame' } })
		await friend.connect()
		expect(await friend.ask('hello')).toBe('echo: hello')
		const ws = [...guarded.sessions.get(friend.sessionId!)!.subscribers][0]
		expect(String(guarded.requestFor(ws)?.url)).toContain('key=open-sesame')
		expect(seen.some((path) => path.startsWith('/api/chat/ws'))).toBe(true)
	})

	it('accepts upgrades the host routes itself with noServer', async () => {
		const { chat: manual, url } = await makeServer({ noServer: true })
		const refused = await clientFor(url, { reconnect: false }).connect().then(() => null, (e) => e ?? new Error('refused'))
		expect(refused).toBeTruthy()

		const http = (manual.express as any).httpServer
		const route = (req: any, socket: any, head: any) => { void manual.handleUpgrade(req, socket, head) }
		http.on('upgrade', route)
		const chat = clientFor(url)
		await chat.connect()
		expect(await chat.ask('routed')).toBe('echo: routed')
		http.off('upgrade', route)
	})

	it('uses a custom thread id strategy and lists threads through its inverse', async () => {
		const { chat: custom, url } = await makeServer({
			threadId: (assistant: string, sessionId: string) => `shared:${sessionId}:${assistant}`,
			sessionIdFromThread: (threadId: string) => {
				const match = threadId.match(/^shared:(.+):([^:]+)$/)
				return match ? { sessionId: match[1]!, assistant: match[2]! } : null
			},
		})
		const chat = clientFor(url)
		await chat.connect()
		await chat.ask('persist with my own id')
		expect(chat.state.get('threadId')).toBe(`shared:${chat.sessionId}:tester`)
		expect(custom.threadIdFor('tester', 'abc')).toBe('shared:abc:tester')

		const threads = await custom.listThreads()
		const mine = threads.find((t) => t.sessionId === chat.sessionId)
		expect(mine).toMatchObject({ threadId: `shared:${chat.sessionId}:tester`, assistant: 'tester', turnInProgress: false })
		// Threads the default strategy wrote are not this server's.
		expect(threads.every((t) => t.threadId.startsWith('shared:'))).toBe(true)
		expect((await custom.listThreads('second')).length).toBe(0)
	})

	it('builds session assistants with the createAssistant option', async () => {
		const made: any[] = []
		const { url } = await makeServer({
			createAssistant: async (name: string, sessionId: string, manager: any) => {
				made.push({ name, sessionId, hasManager: typeof manager.create === 'function' })
				return manager.create(name, { historyMode: 'session', cached: false, model: 'gpt-5-custom' })
			},
		})
		const chat = clientFor(url)
		await chat.connect()
		expect(made).toEqual([{ name: 'tester', sessionId: chat.sessionId, hasManager: true }])
		expect(chat.state.get('model')).toBe('gpt-5-custom')
	})

	it('offers only the assistants on the allow-list', async () => {
		const { chat: limited, url } = await makeServer({ assistants: ['second'], defaultAssistant: undefined, isolation: 'inline' })
		expect(limited.assistantNames).toEqual(['second'])
		expect(limited.defaultAssistantName).toBe('second')
		expect(await fetch(`${url}/api/chat/assistants`).then((r) => r.json())).toEqual({ assistants: ['second'], defaultAssistant: 'second' })
		expect(await fetch(`${url}/api/chat/info`).then((r) => r.json())).toMatchObject({
			protocolVersion: 2,
			isolation: 'inline',
			assistants: ['second'],
			allowList: ['second'],
			defaultAssistant: 'second',
			auth: false,
		})

		const chat = clientFor(url, { assistant: undefined })
		await chat.connect()
		expect(chat.state.get('assistant')).toBe('second')
		await chat.ask('listed')
		await expect(chat.openSession({ assistant: 'tester' })).rejects.toThrow('not offered by this chat server')
		expect((await limited.listThreads()).every((t) => t.assistant === 'second')).toBe(true)
		expect(await limited.listThreads('tester')).toEqual([])

		// Without the option every discovered assistant is offered, as before.
		const open = await fetch(`${baseURL}/api/chat/info`).then((r) => r.json())
		expect(open.allowList).toBeNull()
		expect(open.assistants).toEqual(expect.arrayContaining(['tester', 'second']))
	})
})

describe('chatService on a reused port', () => {
	it('applies its own token and allow-list after an earlier service on that port stopped', async () => {
		const port = await container.feature('networking').findOpenPort(4990)
		const url = `http://localhost:${port}`
		const one = container.server('chatService', { port, token: 'first-token', assistants: ['tester'], cached: false }) as ChatServiceServer
		await one.start()
		expect((await fetch(`${url}/api/chat/assistants`, { headers: { Authorization: 'Bearer first-token' } })).status).toBe(200)
		expect((await fetch(`${url}/api/chat/info`).then((r) => r.json())).assistants).toEqual(['tester'])
		await one.stop()

		const two = container.server('chatService', { port, token: 'second-token', assistants: ['second'], cached: false }) as ChatServiceServer
		servers.push(two)
		await two.start()
		expect(two.port).toBe(port)
		expect(two.express).not.toBe(one.express)
		expect((await fetch(`${url}/api/chat/assistants`, { headers: { Authorization: 'Bearer first-token' } })).status).toBe(401)
		const listed = await fetch(`${url}/api/chat/assistants`, { headers: { Authorization: 'Bearer second-token' } }).then((r) => r.json())
		expect(listed).toEqual({ assistants: ['second'], defaultAssistant: 'second' })
		expect(await fetch(`${url}/api/chat/info`).then((r) => r.json())).toMatchObject({ assistants: ['second'], allowList: ['second'], auth: true })

		const chat = clientFor(url, { token: 'second-token', assistant: undefined })
		await chat.connect()
		expect(chat.state.get('assistant')).toBe('second')
		expect(await chat.ask('second service')).toBe('echo: second service')
	})
})

describe('chatService turns', () => {
	it('gives every message an id and runs a repeated messageId once', async () => {
		const chat = makeClient()
		await chat.connect()
		const log = record(chat)

		const first = await chat.send('count me once', { messageId: 'm-1' })
		const again = await chat.send('count me once', { messageId: 'm-1' })
		expect(first).toMatchObject({ queued: false, messageId: 'm-1' })
		expect(again).toMatchObject({ duplicate: true, turnId: first.turnId })
		await waitFor(() => log.of('turn_complete').length === 1)
		await sleep(100)

		expect(log.of('turn_start')).toHaveLength(1)
		const done = log.of('turn_complete')[0]
		expect(done).toMatchObject({ messageId: 'm-1', assistantMessageId: `assistant:${first.turnId}` })
		expect(done.usage).toMatchObject({ turn: expect.any(Object), contextWindow: expect.any(Number), cost: expect.any(Number) })

		// The client view and the server transcript agree, ids included.
		const fromServer = await chat.history()
		expect(fromServer.map((e) => [e.id, e.role, e.text, e.replyTo])).toEqual([
			['m-1', 'user', 'count me once', undefined],
			[`assistant:${first.turnId}`, 'assistant', 'echo: count me once', 'm-1'],
		])
		expect(fromServer.every((e) => !Number.isNaN(Date.parse(e.timestamp!)))).toBe(true)
		expect(fromServer[1]!.parts).toEqual([{ type: 'text', text: 'echo: count me once' }])

		// Still recognised after the turn finished, and by a fresh session object.
		expect(await chat.send('count me once', { messageId: 'm-1' })).toMatchObject({ duplicate: true })
		const id = chat.sessionId!
		await chat.disconnect()
		await server.dropSession(id)
		const reopened = await server.openSession(id, 'tester')
		expect(server.enqueueTurn(reopened, 'count me once', 'm-1')).toMatchObject({ duplicate: true })
		expect(server.transcriptFor(reopened).map((e) => e.id)).toEqual(['m-1', `assistant:${first.turnId}`])
		expect(log.invalid).toEqual([])
		await server.deleteThread(id, 'tester')
	})

	it('replays a running turn, tool call included, to a socket that joins late', async () => {
		const first = makeClient()
		await first.connect()
		const session = server.sessions.get(first.sessionId!)!
		let release!: (value: string) => void
		let entered!: () => void
		const inTool = new Promise<void>((r) => { entered = r })
		session.useTools({
			schemas: { lookup: z.object({ q: z.string().optional() }).describe('Look something up') },
			handlers: { lookup: () => { entered(); return new Promise<string>((r) => { release = r }) } },
		})
		const log = record(first)
		const pending = first.ask('narrate lookup', { messageId: 'u-live' })
		await inTool

		const second = makeClient({ sessionId: first.sessionId, autoOpen: false })
		await second.connect()
		const snapshot = await second.openSession({ sessionId: first.sessionId!, assistant: 'tester' })
		expect(snapshot.status).toBe('running')
		expect(snapshot.partial).toBe('let me look. ')
		expect(snapshot.live!.map((e) => e.type)).toEqual(['chunk', 'segment_end', 'tool_start'])
		// The transcript stops at the running turn's user message.
		expect(snapshot.transcript.at(-1)).toMatchObject({ id: 'u-live', role: 'user', text: 'narrate lookup' })

		const midFirst = first.messages.at(-1)!
		const midSecond = second.messages.at(-1)!
		expect(midSecond).toEqual(midFirst)
		expect(midSecond.parts).toEqual([{ type: 'text', text: 'let me look. ' }, { type: 'tool', id: midSecond.tools![0]!.id }])
		expect(second.messages.map((e) => e.id)).toEqual(first.messages.map((e) => e.id))

		release('found it')
		expect(await pending).toBe('let me look. tool said found it')
		await sleep(50)
		expect(second.messages.at(-1)).toEqual(first.messages.at(-1)!)
		expect(second.state.get('status')).toBe('idle')

		const start = log.of('tool_start')[0]
		const end = log.of('tool_end')[0]
		expect(log.types().indexOf('segment_end')).toBeLessThan(log.types().indexOf('tool_start'))
		expect(start).toMatchObject({ name: 'lookup', argsText: '{"q":"hi"}', startedAt: expect.any(Number) })
		expect(end).toMatchObject({ id: start.id, ok: true, result: 'found it', resultLength: 8, endedAt: expect.any(Number) })
		expect(log.invalid).toEqual([])
	})

	it('matches the results of two calls of the same tool to the right call', async () => {
		const chat = makeClient()
		await chat.connect()
		const session = server.sessions.get(chat.sessionId!)!
		session.useTools({
			schemas: { shout: z.object({ q: z.string() }).describe('Shout a letter') },
			handlers: { shout: ({ q }: { q: string }) => `${q.toUpperCase()}!` },
		})
		const log = record(chat)
		expect(await chat.ask('both shout')).toBe('tool said A! | B!')

		const starts = log.of('tool_start')
		const ends = log.of('tool_end')
		expect(starts.map((e) => e.args.q)).toEqual(['a', 'b'])
		const resultFor = (q: string) => ends.find((e) => e.id === starts.find((s) => s.args.q === q)!.id)!.result
		expect(resultFor('a')).toBe('A!')
		expect(resultFor('b')).toBe('B!')
		expect(chat.messages.at(-1)!.tools!.map((t) => [JSON.parse(t.args!).q, t.result, t.ok])).toEqual([['a', 'A!', true], ['b', 'B!', true]])

		// Each live tool has the provider's call id, and that is the id the transcript keeps.
		expect(starts[0].id).toMatch(/^call_\d+_a$/)
		expect(starts[1].id).toMatch(/^call_\d+_b$/)
		expect(ends.map((e) => e.id)).toEqual(starts.map((e) => e.id))
		const saved = server.transcriptFor(session).at(-1)!
		expect(saved.tools!.map((t) => t.id)).toEqual(starts.map((e) => e.id))
		expect(saved.parts!.filter((p) => p.type === 'tool').map((p: any) => p.id)).toEqual(starts.map((e) => e.id))
		expect(chat.messages.at(-1)!.tools!.map((t) => t.id)).toEqual(starts.map((e) => e.id))
	})

	it('passes the provider call id as the last argument of the assistant tool events', async () => {
		const assistant = container.feature('assistant', { systemPrompt: 'You are a test assistant.', model: 'gpt-5', api: 'chat', cached: false })
		assistant.addTool('shout', ({ q }: { q: string }) => `${q.toUpperCase()}!`, z.object({ q: z.string() }).describe('Shout a letter'))
		assistant.addTool('fail', () => { throw new Error('no luck') }, z.object({ q: z.string() }).describe('Always fails'))
		const seen: any[] = []
		assistant.on('toolCall', (...args: any[]) => seen.push(['call', ...args]))
		assistant.on('toolResult', (...args: any[]) => seen.push(['result', ...args]))
		assistant.on('toolError', (name: string, _error: any, callId?: string) => seen.push(['error', name, callId]))
		await assistant.start()

		await assistant.ask('both shout')
		const ids = assistant.messages.find((m: any) => m.tool_calls?.length)!.tool_calls.map((c: any) => c.id)
		expect(ids).toHaveLength(2)
		expect(seen).toEqual([
			['call', 'shout', { q: 'a' }, ids[0]],
			['result', 'shout', 'A!', ids[0]],
			['call', 'shout', { q: 'b' }, ids[1]],
			['result', 'shout', 'B!', ids[1]],
		])

		seen.length = 0
		await assistant.ask('use fail')
		const failId = assistant.messages.filter((m: any) => m.tool_calls?.length).at(-1)!.tool_calls[0].id
		expect(seen[0]).toEqual(['call', 'fail', { q: 'hi' }, failId])
		expect(seen[1]!.slice(1)).toContain(failId)
	})

	it('matches tool results by call id when the assistant sends one', async () => {
		const chat = makeClient()
		await chat.connect()
		const session = server.sessions.get(chat.sessionId!)!
		const log = record(chat)
		// A stand-in assistant that finishes its two calls in the opposite order and names each one.
		const listeners = new Map<string, Set<(...args: any[]) => void>>()
		const emit = (event: string, ...args: any[]) => { for (const fn of listeners.get(event) || []) fn(...args) }
		const fake: any = {
			on: (event: string, fn: any) => { (listeners.get(event) || listeners.set(event, new Set()).get(event)!).add(fn) },
			off: (event: string, fn: any) => { listeners.get(event)?.delete(fn) },
			ask: async () => {
				emit('toolCall', 'probe', { n: 1 }, 'call-1')
				emit('toolCall', 'probe', { n: 2 }, 'call-2')
				emit('toolResult', 'probe', 'second', 'call-2')
				emit('toolError', 'probe', new Error('first failed'), 'call-1')
				return 'done'
			},
			abort() {},
			steer: () => false,
			failedTurn: null,
			messages: [],
			tools: {},
		}
		const off = server.beforeTurn((ctx) => (ctx.session === session ? { assistant: fake } : undefined))
		expect(await chat.ask('out of order')).toBe('done')
		off()

		const idOf = (n: number) => log.of('tool_start').find((e) => e.args.n === n)!.id
		const endOf = (n: number) => log.of('tool_end').find((e) => e.id === idOf(n))!
		expect(endOf(2)).toMatchObject({ ok: true, result: 'second' })
		expect(endOf(1)).toMatchObject({ ok: false, error: 'first failed' })
	})

	it('lists queued messages, removes one, and steers another with send_now', async () => {
		const chat = makeClient()
		await chat.connect()
		const session = server.sessions.get(chat.sessionId!)!
		let release!: (value: string) => void
		let entered!: () => void
		const inTool = new Promise<void>((r) => { entered = r })
		session.useTools({
			schemas: { wait: z.object({ q: z.string().optional() }).describe('Wait') },
			handlers: { wait: () => { entered(); return new Promise<string>((r) => { release = r }) } },
		})
		const log = record(chat)
		const running = chat.ask('use wait')
		await inTool

		expect(await chat.send('second', { messageId: 'q-2' })).toMatchObject({ queued: true, position: 1 })
		expect(await chat.send('third', { messageId: 'q-3' })).toMatchObject({ queued: true, position: 2 })
		await waitFor(() => chat.queue.length === 2)
		expect(chat.queue.map((m) => [m.messageId, m.position])).toEqual([['q-2', 1], ['q-3', 2]])

		// A socket that joins now sees the queue, not only a count.
		const late = makeClient({ sessionId: chat.sessionId })
		await late.connect()
		expect(late.queue.map((m) => m.text)).toEqual(['second', 'third'])

		expect(await chat.unqueue('q-2')).toBe(true)
		expect(await chat.unqueue('q-2')).toBe(false)
		expect(await chat.sendNow('q-3')).toBe('steered')
		expect(await chat.sendNow('nope')).toBe('missing')
		await waitFor(() => chat.queue.length === 0)
		expect(log.of('message_dequeued').map((e) => [e.messageId, e.reason])).toEqual([['q-2', 'removed'], ['q-3', 'steered']])
		expect(log.of('steer_accepted')).toMatchObject([{ messageId: 'q-3', text: 'third' }])
		expect(chat.state.get('pendingSteers')).toEqual([{ messageId: 'q-3', text: 'third' }])

		release('ok')
		await running
		await waitFor(() => chat.state.get('status') === 'idle')
		// The steer reached the model under the queued message's id, and is a user entry in the transcript.
		expect(log.of('steered')).toMatchObject([{ messageId: 'q-3', text: 'third' }])
		expect(log.of('steer_dropped')).toEqual([])
		const transcript = await chat.history()
		expect(transcript.find((e) => e.id === 'q-3')).toMatchObject({ role: 'user', kind: 'steer', text: 'third' })
		expect(late.queue).toEqual([])
		expect(log.invalid).toEqual([])
	})

	it('moves a queued message with attachments to the front instead of steering it', async () => {
		const chat = makeClient()
		await chat.connect()
		const started = new Promise((r) => chat.once('turn_start', r))
		const running = chat.ask('slow first')
		await started
		await chat.send('plain', { messageId: 'p-1' })
		await chat.send('with file', { messageId: 'p-2', attachments: [{ kind: 'file', path: 'notes.txt' }] })
		expect(await chat.sendNow('p-2')).toBe('front')
		await waitFor(() => chat.queue[0]?.messageId === 'p-2')
		expect(chat.queue.map((m) => m.messageId)).toEqual(['p-2', 'p-1'])
		await running
		await waitFor(() => chat.state.get('status') === 'idle' && chat.messages.filter((m) => m.role === 'user').length === 3)
		expect(chat.messages.filter((m) => m.role === 'user').map((m) => m.id)).toEqual([expect.any(String), 'p-2', 'p-1'])
	})

	it('drops a steer the turn never delivered, and ends an abort sent twice with one turn_failed', async () => {
		const chat = makeClient()
		await chat.connect()
		const log = record(chat)
		const started = new Promise((r) => chat.once('turn_start', r))
		const pending = chat.ask('slow turn').then(() => null, (e) => e)
		await started
		await sleep(30)

		expect(await chat.steer('too late', { messageId: 's-1' })).toBe(true)
		const session = server.sessions.get(chat.sessionId!)!
		expect([server.abort(session), server.abort(session)]).toEqual([true, true])
		expect((await pending)?.message).toContain('aborted')
		await sleep(100)

		expect(log.of('steer_accepted')).toMatchObject([{ messageId: 's-1' }])
		expect(log.of('steer_dropped')).toMatchObject([{ messageId: 's-1' }])
		expect(log.of('steered')).toEqual([])
		expect(log.of('turn_failed')).toMatchObject([{ aborted: true, retryable: false }])
		expect(chat.state.get('pendingSteers')).toEqual([])
		expect(chat.failedTurn).toBeNull()
		expect(await chat.abort()).toBe(false)
		expect(log.invalid).toEqual([])
	})

	it('keeps a failed turn across a new server and retries it, rejecting a stale retryId', async () => {
		failing.on = true
		const first = await makeServer()
		const chat = clientFor(first.url)
		await chat.connect()
		const id = chat.sessionId!
		await chat.ask('before')
		const log = record(chat)

		const error = await chat.ask('boom please', { messageId: 'f-1' }).then(() => null, (e) => e)
		expect(error?.message).toBe('provider exploded')
		const failed = log.of('turn_failed')[0]
		expect(failed).toMatchObject({ aborted: false, retryable: true, errorClass: 'ProviderError', messageId: 'f-1' })
		expect(failed.retryId).toMatch(/^ft_/)
		expect(chat.failedTurn).toMatchObject({ retryId: failed.retryId, retryable: true, error: 'provider exploded' })
		// The input survives; the failed reply does not.
		expect((await chat.history()).map((e) => e.text)).toEqual(['before', 'echo: before', 'boom please'])

		await chat.disconnect()
		await first.chat.stop()

		const second = await makeServer()
		const back = clientFor(second.url, { sessionId: id })
		await back.connect()
		expect(back.failedTurn).toMatchObject({ retryId: failed.retryId, retryable: true, messageId: 'f-1', errorClass: 'ProviderError' })
		expect(back.messages.at(-1)).toMatchObject({ id: 'f-1', role: 'user', text: 'boom please' })

		await expect(back.retry('ft_stale')).rejects.toThrow('no longer current')
		const again = record(back)
		failing.on = false
		expect(await back.retry(failed.retryId)).toBe('echo: boom please')
		expect(again.of('turn_start')).toMatchObject([{ retry: true, messageId: 'f-1', source: 'retry', text: 'boom please' }])
		expect(back.failedTurn).toBeNull()
		// The user message is in the transcript once.
		expect((await back.history()).map((e) => [e.id, e.text])).toEqual([
			[expect.any(String), 'before'],
			[expect.any(String), 'echo: before'],
			['f-1', 'boom please'],
			[expect.any(String), 'echo: boom please'],
		])
		await expect(back.retry()).rejects.toThrow('no failed turn')
		expect(again.invalid).toEqual([])
		failing.on = true
		await second.chat.deleteThread(id, 'tester')
	})

	it('leaves an empty thread when the session is cleared during a running turn', async () => {
		const chat = makeClient()
		await chat.connect()
		const id = chat.sessionId!
		await chat.ask('old history')
		const session = server.sessions.get(id)!
		const log = record(chat)
		const started = new Promise((r) => chat.once('turn_start', r))
		const pending = chat.ask('slow and doomed').then(() => null, (e) => e)
		await started
		await chat.send('queued and doomed', { messageId: 'c-q' })

		await chat.clear()
		expect((await pending)?.message).toContain('aborted')
		await sleep(600)

		expect(session.generation).toBe(1)
		expect(chat.state.get('generation')).toBe(1)
		expect(session.assistant.messages.filter((m: any) => m.role !== 'system')).toEqual([])
		expect(await container.feature('conversationHistory').findByThread(session.threadId)).toBeNull()
		expect((await server.listThreads('tester')).some((t) => t.sessionId === id)).toBe(false)
		expect(chat.messages).toEqual([])
		expect(log.of('message_dequeued')).toMatchObject([{ messageId: 'c-q', reason: 'cleared' }])
		expect(log.types().filter((t) => t === 'turn_failed' || t === 'session_cleared')).toEqual(['turn_failed', 'session_cleared'])
		// The session works again afterwards, on a fresh thread.
		expect(await chat.ask('fresh')).toBe('echo: fresh')
		expect((await chat.history()).map((e) => e.text)).toEqual(['fresh', 'echo: fresh'])
	})

	it('pages 250 messages of history without gaps or repeats', async () => {
		const id = `paged-${container.utils.uuid()}`
		const history = container.feature('conversationHistory')
		const messages: any[] = [{ role: 'system', content: 'You are a test assistant.' }]
		for (let n = 0; n < 125; n++) messages.push({ role: 'user', content: `q${n}` }, { role: 'assistant', content: `a${n}` })
		await history.create({ thread: server.threadIdFor('tester', id), title: 'Long thread', model: 'gpt-5', messages, metadata: {} })

		const chat = makeClient({ sessionId: id, transcriptLimit: 20 })
		await chat.connect()
		expect(chat.messages).toHaveLength(20)
		expect(chat.messages.at(-1)!.text).toBe('a124')

		const seen: any[] = []
		let before: string | undefined
		let pages = 0
		while (true) {
			const page = await chat.historyPage({ before, limit: 100 })
			expect(page.transcript.length).toBeLessThanOrEqual(100)
			expect(page.total).toBe(250)
			seen.unshift(...page.transcript)
			pages++
			if (!page.hasMore) break
			before = page.transcript[0]!.id
		}
		expect(pages).toBe(3)
		expect(seen.map((e) => e.text)).toEqual(messages.slice(1).map((m) => m.content))
		expect(new Set(seen.map((e) => e.id)).size).toBe(250)
		await expect(chat.request('history', { sessionId: id, limit: 101 })).rejects.toThrow('Invalid history request')

		// The REST route pages the same way, also for a session that is not in memory.
		const rest = await fetch(`${baseURL}/api/chat/sessions/${id}/transcript?limit=30&before=${encodeURIComponent(seen[100].id)}`).then((r) => r.json())
		expect(rest.transcript.map((e: any) => e.text)).toEqual(seen.slice(70, 100).map((e) => e.text))
		expect(rest.hasMore).toBe(true)
		await chat.disconnect()
		await server.dropSession(id)
		const cold = await fetch(`${baseURL}/api/chat/sessions/${id}/transcript?limit=5`).then((r) => r.json())
		expect(cold.transcript.map((e: any) => e.id)).toEqual(seen.slice(-5).map((e) => e.id))
		await server.deleteThread(id, 'tester')
	})

	it('drops an idle session after idleTimeoutMs and reopens it from its thread', async () => {
		const { chat: sleepy, url } = await makeServer({ idleTimeoutMs: 150 })
		const closed: any[] = []
		sleepy.on('sessionClosed', (session: ChatSession, reason: string) => closed.push([session.id, reason]))
		const chat = clientFor(url)
		await chat.connect()
		const id = chat.sessionId!
		await chat.ask('remember this')
		const original = sleepy.sessions.get(id)!

		// A subscribed session stays, however long it is quiet.
		await sleep(300)
		expect(sleepy.sessions.has(id)).toBe(true)

		await chat.disconnect()
		await waitFor(() => !sleepy.sessions.has(id), 2000)
		expect(closed).toEqual([[id, 'idle']])
		expect(sleepy.state.get('sessions')).toBe(0)

		const back = clientFor(url, { sessionId: id })
		await back.connect()
		expect(sleepy.sessions.get(id)).not.toBe(original)
		expect(back.messages.map((e) => e.text)).toEqual(['remember this', 'echo: remember this'])
		expect(await back.ask('and this')).toBe('echo: and this')
	})

	it('resolves attachments for the model and keeps only references in history', async () => {
		const pixels = `data:image/png;base64,${'A'.repeat(20_000)}`
		const resolved: any[] = []
		const { chat: host, url } = await makeServer({
			resolveAttachment: async (attachment: any) => {
				resolved.push(attachment.path)
				return attachment.kind === 'image' ? { type: 'image_url', image_url: { url: pixels } } : null
			},
		})
		const chat = clientFor(url)
		await chat.connect()
		const log = record(chat)
		const attachments = [
			{ kind: 'image', path: 'uploads/cat.png', mimeType: 'image/png', alt: 'a cat', bytes: 15000 },
			{ kind: 'file', path: 'uploads/notes.pdf', filename: 'notes.pdf', mimeType: 'application/pdf' },
		]
		await chat.ask('what is this', { messageId: 'a-1', attachments })

		expect(resolved).toEqual(['uploads/cat.png', 'uploads/notes.pdf'])
		// The model saw the pixels and a text reference for each file.
		const sent = requests.at(-1).messages.at(-1).content
		expect(sent.map((part: any) => part.type)).toEqual(['text', 'image_url'])
		expect(sent[0].text).toBe('what is this\n\n![a cat](uploads/cat.png)\n[notes.pdf](uploads/notes.pdf) (application/pdf)')
		// History, in memory and on disk, kept the reference and dropped the pixels.
		const session = host.sessions.get(chat.sessionId!)!
		const stored = session.assistant.messages.find((m: any) => m.role === 'user')
		expect(stored.content).toBe(sent[0].text)
		const record_ = await container.feature('conversationHistory').findByThread(session.threadId)
		expect(JSON.stringify(record_.messages)).not.toContain('AAAAAAAA')

		expect(log.of('turn_start')[0].attachments).toEqual(attachments)
		const entry = (await chat.history())[0]!
		expect(entry).toMatchObject({ id: 'a-1', text: 'what is this', attachments })
		await expect(chat.request('user_message', { sessionId: chat.sessionId, text: '  ' })).rejects.toThrow('send text, attachments, or both')
		expect(log.invalid).toEqual([])
	})

	it('reports wake results and waits for a free session with wakeWhenFree', async () => {
		const chat = makeClient()
		await chat.connect()
		const id = chat.sessionId!
		const log = record(chat)
		expect(server.wake('no-such-session', 'hello')).toBe('missing')
		expect(await server.wakeWhenFree('no-such-session', 'hello')).toBe('missing')

		expect(server.wake(id, 'slow check', 'scheduler')).toBe('started')
		expect(server.wake(id, 'next check', 'scheduler')).toBe('queued')
		expect(await server.wakeWhenFree(id, 'never', 'scheduler', { retryMs: 20, tries: 2 })).toBe('busy')
		expect(await server.wakeWhenFree(id, 'when free', 'scheduler', { retryMs: 50, tries: 40 })).toBe('started')
		await waitFor(() => log.of('turn_complete').length === 3)

		expect(log.of('turn_start').map((e) => [e.text, e.source, e.from])).toEqual([
			['slow check', 'server', 'scheduler'],
			['next check', 'server', 'scheduler'],
			['when free', 'server', 'scheduler'],
		])
		expect((await chat.history()).filter((e) => e.role === 'user').map((e) => [e.kind, e.from])).toEqual([
			['server', 'scheduler'], ['server', 'scheduler'], ['server', 'scheduler'],
		])
		expect(log.invalid).toEqual([])
	})

	it('renames and deletes threads, and tells every connection', async () => {
		const chat = makeClient()
		await chat.connect()
		const id = chat.sessionId!
		const watcher = makeClient()
		await watcher.connect()
		const seen: any[] = []
		watcher.on('thread_renamed', (e: any) => seen.push(e))
		watcher.on('thread_deleted', (e: any) => seen.push(e))

		expect(await chat.renameThread('Too early')).toBe(false)
		await chat.ask('make a thread')
		expect(await chat.renameThread('Quarterly report')).toBe(true)
		// The title survives the next save.
		await chat.ask('another turn')
		const listed = (await server.listThreads('tester')).find((t) => t.sessionId === id)!
		expect(listed).toMatchObject({ title: 'Quarterly report', turnInProgress: false })

		const started = new Promise((r) => chat.once('turn_start', r))
		const pending = chat.ask('slow last words').then(() => null, (e) => e)
		await started
		expect((await server.listThreads('tester')).find((t) => t.sessionId === id)!.turnInProgress).toBe(true)

		expect(await watcher.deleteThread(id, 'tester')).toBe(true)
		expect((await pending)?.message).toContain('aborted')
		await sleep(600)
		expect(server.sessions.has(id)).toBe(false)
		expect((await server.listThreads('tester')).some((t) => t.sessionId === id)).toBe(false)
		expect(seen.map((e) => [e.type, e.sessionId, e.title])).toEqual([
			['thread_renamed', id, 'Quarterly report'],
			['thread_deleted', id, undefined],
		])
		expect(await watcher.deleteThread(id, 'tester')).toBe(false)
		// The client was unsubscribed with the session; it can open the id again as a new thread.
		await chat.closeSession().catch(() => {})
	})
})

describe('browserAssistant on protocol version 2', () => {
	it('surfaces the failed turn and retries it', async () => {
		failing.on = true
		const { BrowserAssistant } = await import('../src/web/features/browser-assistant')
		const assistant = new BrowserAssistant({ baseURL, assistant: 'tester', capabilities: { reasoning: true } } as any, container.context) as any
		const failures: any[] = []
		assistant.on('turnFailed', (error: string, aborted: boolean, event: any) => failures.push({ error, aborted, retryable: event.retryable }))
		await assistant.start()
		clients.push(assistant.client)

		expect(await assistant.ask('boom now').then(() => null, (e: any) => e.message)).toBe('provider exploded')
		expect(failures).toEqual([{ error: 'provider exploded', aborted: false, retryable: true }])
		expect(assistant.failedTurn?.retryable).toBe(true)
		failing.on = false
		expect(await assistant.retry()).toBe('echo: boom now')
		expect(assistant.failedTurn).toBeNull()
		expect(assistant.messages.map((e: any) => e.text)).toEqual(['boom now', 'echo: boom now'])
		expect(assistant.messages.every((e: any) => typeof e.id === 'string')).toBe(true)
		failing.on = true
	})
})
