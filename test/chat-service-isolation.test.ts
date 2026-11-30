import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { z } from 'zod'
import { realpathSync } from 'fs'
import { AGIContainer } from '../src/agi/container.server'
import type { ChatServiceServer, ChatSession } from '../src/servers/chat-service'
import type { ChatServiceClient } from '../src/clients/chat-service'
import { ChatEventSchema } from '../src/schemas/chat-service'

/**
 * The chat server with `isolation: 'process'`: every session's assistant is a
 * real child process (`bun src/cli/cli.ts assistant-host`, cwd = a temp
 * project). The project's luca.cli.ts registers a fake model transport, the
 * same way test/remote-assistant.test.ts does, so the child answers without a
 * network.
 *
 * The fake model:
 *   "use <tool> [json]"   one tool call, then "tool said <result>"
 *   "both <tool>"         two calls of the same tool in one response (q: a, q: b)
 *   "narrate <tool>"      text first, then a tool call
 *   "show settings"       answers with the model, temperature and reasoning effort of the request
 *   "show system"         answers with the system prompt
 *   "show provider"       answers with the permissionMode and sandbox provider options of the request
 *   "slow"                one chunk, then a long wait
 *   "linger"              the answer waits 1.2 seconds
 *   anything else         echoed, with the number of user messages in history
 */
const CLI_TS = `
export async function main(container) {
	const providers = container.feature('modelProviders')
	let calls = 0
	providers.registerTransport('openai-chat-completions', {
		apiMode: 'openai-chat-completions',
		async *stream(request, provider) {
			calls++
			const usage = { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 }
			const messages = request.messages
			const last = messages[messages.length - 1]
			const users = messages.filter((m) => m.role === 'user')
			const lastUser = users[users.length - 1]
			const userText = String(lastUser?.content ?? '')
			const first = last.role === 'user'
			const both = userText.match(/both (\\w+)/)
			if (first && both) {
				yield { type: 'response', response: { content: '', usage, toolCalls: [
					{ id: 'call_' + calls + '_a', name: both[1], rawArguments: '{"q":"a"}' },
					{ id: 'call_' + calls + '_b', name: both[1], rawArguments: '{"q":"b"}' },
				] } }
				return
			}
			const narrate = userText.match(/narrate (\\w+)/)
			if (first && narrate) {
				yield { type: 'chunk', text: 'let me look. ' }
				yield { type: 'response', response: { content: '', usage, toolCalls: [{ id: 'call_' + calls, name: narrate[1], rawArguments: '{"q":"hi"}' }] } }
				return
			}
			const wanted = userText.match(/use (\\w+)(?: (\\{.*\\}))?/)
			if (first && wanted) {
				yield { type: 'response', response: { content: '', usage, toolCalls: [{ id: 'call_' + calls, name: wanted[1], rawArguments: wanted[2] || '{"q":"hi"}' }] } }
				return
			}
			if (last.role === 'tool') {
				const results = messages.slice(messages.lastIndexOf(lastUser) + 1).filter((m) => m.role === 'tool').map((m) => m.content)
				yield { type: 'chunk', text: 'tool said ' + results.join(' | ') }
				yield { type: 'response', response: { content: '', usage, toolCalls: [] } }
				return
			}
			if (userText.includes('show settings')) {
				yield { type: 'chunk', text: JSON.stringify({ model: request.model, temperature: request.temperature ?? null, reasoningEffort: request.reasoningEffort ?? null }) }
				yield { type: 'response', response: { content: '', usage, toolCalls: [] } }
				return
			}
			if (userText.includes('show provider')) {
				const options = (provider && provider.providerOptions) || {}
				yield { type: 'chunk', text: JSON.stringify({ permissionMode: options.permissionMode ?? null, sandbox: options.sandbox ?? null }) }
				yield { type: 'response', response: { content: '', usage, toolCalls: [] } }
				return
			}
			if (userText.includes('show system')) {
				yield { type: 'chunk', text: String(messages[0]?.content ?? '') }
				yield { type: 'response', response: { content: '', usage, toolCalls: [] } }
				return
			}
			if (userText.includes('linger')) await new Promise((r) => setTimeout(r, 1200))
			if (userText.includes('slow')) {
				yield { type: 'chunk', text: 'starting ' }
				await new Promise((r) => setTimeout(r, 20000))
			}
			yield { type: 'chunk', text: 'echo: ' }
			yield { type: 'chunk', text: userText }
			yield { type: 'chunk', text: ' [users=' + users.length + ']' }
			yield { type: 'response', response: { content: '', usage, toolCalls: [] } }
		},
	})
}
`

/** These run in the child process. `dieOnce` kills it the first time only. */
const TOOLS_TS = `
import { z } from 'zod'
import { existsSync, writeFileSync } from 'fs'

export const schemas = {
	childEcho: z.object({ q: z.string() }).describe('Echo from inside the child process'),
	blockFor: z.object({ ms: z.number() }).describe('Block the event loop with a busy loop'),
	dieOnce: z.object({ flag: z.string() }).describe('Exit the process the first time it is called'),
	callParent: z.object({ q: z.string() }).describe('Call a service the parent process exposed'),
	holdFor: z.object({ ms: z.number() }).describe('Start background work that holds the process for a while'),
}

export async function callParent({ q }) {
	const host = container.context.assistantHost
	const about = { isolated: host.isIsolated, name: host.assistantName, threadId: host.threadId, pid: process.pid }
	try {
		return JSON.stringify({ ...about, result: await host.call(q, 'from the child', 2) })
	} catch (err) {
		return JSON.stringify({ ...about, failed: err.message })
	}
}

export function holdFor({ ms }) {
	const release = container.context.assistantHost.hold('background job')
	setTimeout(release, ms)
	return 'holding'
}

export function childEcho({ q }) {
	return 'child:' + q + ':' + process.pid
}

export function blockFor({ ms }) {
	const end = Date.now() + ms
	while (Date.now() < end) {}
	return 'unblocked'
}

export function dieOnce({ flag }) {
	if (existsSync(flag)) return 'alive:' + process.pid
	writeFileSync(flag, 'died once')
	process.exit(7)
}
`

const CHILD_ENV = {
	LUCA_DEFAULT_PROVIDER: 'openai',
	OPENAI_API_KEY: 'test-key',
	LUCA_COMMAND_DISCOVERY: 'no-home',
	LUCA_PLUGINS: '',
}

/** A blocked child is declared hung after this long. Short, so the test is quick. */
const HANG_MS = 2000

let container: any
let server: ChatServiceServer
let baseURL: string
let projectDir: string
const clients: ChatServiceClient[] = []
const servers: ChatServiceServer[] = []
/** Every child pid any server here started, to prove none is left at the end. */
const everyPid = new Set<number>()
/** How long each child took from spawn to ready, in ms. */
const spawnTimes: number[] = []
/** The same, for children started again after an idle stop. */
const respawnTimes: number[] = []

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(check: () => any, ms = 8000): Promise<void> {
	const until = Date.now() + ms
	while (Date.now() < until) {
		if (check()) return
		await sleep(15)
	}
	throw new Error('waitFor timed out')
}

function alive(pid: number | undefined): boolean {
	if (!pid) return false
	try { process.kill(pid, 0); return true } catch { return false }
}

function clientFor(url: string, options: Record<string, any> = {}) {
	const client = container.client('chatServiceClient', { baseURL: url, assistant: 'tester', cached: false, ...options }) as ChatServiceClient
	clients.push(client)
	return client
}
const makeClient = (options: Record<string, any> = {}) => clientFor(baseURL, options)

let nextPort = 4960
async function makeServer(options: Record<string, any> = {}) {
	const port = await container.feature('networking').findOpenPort(nextPort)
	nextPort = port + 1
	const chat = container.server('chatService', {
		port,
		defaultAssistant: 'tester',
		cached: false,
		isolation: 'process',
		assistantOptions: { model: 'gpt-5' },
		isolationOptions: { env: CHILD_ENV, forwardOutput: false, hangTimeoutMs: HANG_MS },
		...options,
	}) as ChatServiceServer
	servers.push(chat)
	chat.on('sessionCreated', (session: ChatSession) => {
		const assistant = session.assistant as any
		assistant.on('processSpawn', ({ pid }: { pid: number }) => everyPid.add(pid))
		assistant.on('processReady', ({ ms }: { ms: number }) => spawnTimes.push(ms))
		if (assistant.pid) everyPid.add(assistant.pid)
	})
	await chat.start()
	return { chat, url: `http://localhost:${chat.port}` }
}

/** Record every event a client gets, and check each against the protocol schema. */
function record(chat: ChatServiceClient) {
	const events: any[] = []
	const invalid: any[] = []
	chat.on('event', (e: any) => {
		events.push(e)
		if (!String(e.type).includes('.') && !ChatEventSchema.safeParse(e).success) invalid.push(e)
	})
	return { events, invalid, types: () => events.map((e) => e.type), of: (type: string) => events.filter((e) => e.type === type) }
}

const sessionOf = (chat: ChatServiceClient, on: ChatServiceServer = server) => on.sessions.get(chat.sessionId!)!
const pidOf = (chat: ChatServiceClient, on: ChatServiceServer = server) => (sessionOf(chat, on).assistant as any).pid as number

beforeAll(async () => {
	const boot = new AGIContainer()
	const fs = boot.feature('fs')
	projectDir = boot.paths.resolve(boot.feature('os').tmpdir, `luca-chat-isolation-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
	fs.ensureFolder(boot.paths.resolve(projectDir, 'assistants', 'tester'))
	// The child's cwd is the real path. The disk cache that holds threads is keyed
	// by cwd, so the parent must use the same spelling (/private/var, not /var).
	projectDir = realpathSync(projectDir)
	fs.writeFile(boot.paths.resolve(projectDir, 'luca.cli.ts'), CLI_TS)
	fs.writeFile(boot.paths.resolve(projectDir, 'assistants', 'tester', 'CORE.md'), 'You are a test assistant.\n')
	fs.writeFile(boot.paths.resolve(projectDir, 'assistants', 'tester', 'tools.ts'), TOOLS_TS)

	container = new AGIContainer({ cwd: projectDir })
	await container.feature('assistantsManager').discover()
	const made = await makeServer()
	server = made.chat
	baseURL = made.url
}, 60_000)

afterAll(async () => {
	for (const client of clients) await client.disconnect().catch(() => {})
	for (const chat of servers) {
		// Leave no test threads behind in the conversation history.
		for (const session of [...chat.sessions.values()]) await chat.deleteThread(session.id, session.assistantName).catch(() => {})
		await chat.stop().catch(() => {})
	}
	for (const pid of everyPid) if (alive(pid)) process.kill(pid, 'SIGKILL')
	try { container.feature('fs').rmdirSync?.(projectDir) } catch {}
	if (process.env.LUCA_TEST_TIMINGS && spawnTimes.length) {
		const sorted = [...spawnTimes].sort((a, b) => a - b)
		console.log(`[chat-service-isolation] ${sorted.length} child starts, median ${sorted[Math.floor(sorted.length / 2)]}ms, slowest ${sorted.at(-1)}ms; after an idle stop: ${respawnTimes.join(', ')}ms`)
	}
}, 60_000)

describe('chatService with isolation: "process"', () => {
	it('opens a session whose assistant is a child process, and streams a turn', async () => {
		const chat = makeClient()
		await chat.connect()
		const log = record(chat)

		const assistant = sessionOf(chat).assistant as any
		expect(assistant.isRemote).toBe(true)
		expect(assistant.pid).toBeGreaterThan(0)
		expect(assistant.pid).not.toBe(process.pid)
		expect(alive(assistant.pid)).toBe(true)
		expect((await chat.info()).isolation).toBe('process')

		const answer = await chat.ask('hello')
		expect(answer).toBe('echo: hello [users=1]')
		expect(log.of('chunk').length).toBeGreaterThanOrEqual(2)
		expect(log.of('chunk').map((e) => e.text).join('')).toBe(answer)
		expect(log.types()[0]).toBe('turn_start')

		const done = log.of('turn_complete')[0]
		expect(done.text).toBe(answer)
		expect(done.usage.turn).toMatchObject({ prompt: 12, completion: 5, total: 17 })
		expect(done.usage.total).toBe(17)
		expect(done.usage.contextTokens).toBe(17)
		expect(log.invalid).toEqual([])
		expect(chat.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
		expect(server.snapshot(sessionOf(chat)).model).toBe('gpt-5')
	}, 30_000)

	it('shows a tool that runs in the child, with the provider call id', async () => {
		const chat = makeClient()
		await chat.connect()
		const log = record(chat)
		const pid = pidOf(chat)

		expect(await chat.ask('use childEcho')).toBe(`tool said child:hi:${pid}`)

		const start = log.of('tool_start')[0]
		const end = log.of('tool_end')[0]
		expect(start).toMatchObject({ name: 'childEcho', args: { q: 'hi' }, remote: false })
		expect(end).toMatchObject({ id: start.id, name: 'childEcho', ok: true, result: `child:hi:${pid}` })
		// The id came across the process boundary, and it is the one the transcript keeps.
		expect(start.id).toMatch(/^call_\d+$/)
		expect(server.transcriptFor(sessionOf(chat)).at(-1)!.tools!.map((t) => t.id)).toEqual([start.id])
		expect(log.invalid).toEqual([])
	}, 30_000)

	it('tells two calls of the same child tool apart by call id', async () => {
		const chat = makeClient()
		await chat.connect()
		const log = record(chat)
		const pid = pidOf(chat)

		expect(await chat.ask('both childEcho')).toBe(`tool said child:a:${pid} | child:b:${pid}`)

		const starts = log.of('tool_start')
		const ends = log.of('tool_end')
		expect(starts.map((e) => e.args.q)).toEqual(['a', 'b'])
		expect(starts[0].id).toMatch(/^call_\d+_a$/)
		expect(starts[1].id).toMatch(/^call_\d+_b$/)
		expect(ends.map((e) => [e.id, e.result])).toEqual([[starts[0].id, `child:a:${pid}`], [starts[1].id, `child:b:${pid}`]])
		expect(chat.messages.at(-1)!.tools!.map((t) => t.id)).toEqual(starts.map((e) => e.id))
		expect(server.transcriptFor(sessionOf(chat)).at(-1)!.tools!.map((t) => t.id)).toEqual(starts.map((e) => e.id))
	}, 30_000)

	it('calls a tool the client registered: child asks the server, the server asks the client', async () => {
		const chat = makeClient()
		await chat.connect()
		const log = record(chat)
		const seen: any[] = []
		await chat.registerTool('pageTitle', {
			description: 'Read the page title',
			parameters: { type: 'object', properties: { q: { type: 'string' } } },
			handler: (args: any) => { seen.push(args); return `title from the client ${process.pid}` },
		})
		expect(server.snapshot(sessionOf(chat)).tools).toContain('pageTitle')

		expect(await chat.ask('use pageTitle')).toBe(`tool said title from the client ${process.pid}`)
		expect(seen).toEqual([{ q: 'hi' }])
		expect(log.of('tool_start')[0]).toMatchObject({ name: 'pageTitle', remote: true })
		expect(log.of('tool_end')[0]).toMatchObject({ id: log.of('tool_start')[0].id, ok: true })

		await chat.unregisterTool('pageTitle')
		expect(server.snapshot(sessionOf(chat)).tools).not.toContain('pageTitle')
		expect(await chat.ask('use pageTitle')).toContain('Unknown tool')
	}, 30_000)

	it('runs a turn-scoped tool from a beforeTurn hook, and removes it after the turn', async () => {
		const chat = makeClient()
		await chat.connect()
		let ran = 0
		const off = server.beforeTurn((ctx) => {
			if (ctx.session.id !== chat.sessionId) return
			ctx.session.useTools({
				schemas: { clock: z.object({ q: z.string().optional() }).describe('Read the time') },
				handlers: { clock: () => { ran++; return `noon in ${process.pid}` } },
			}, { scope: 'turn' })
		})
		expect(await chat.ask('use clock')).toBe(`tool said noon in ${process.pid}`)
		off()

		expect(ran).toBe(1)
		const session = sessionOf(chat)
		expect(server.snapshot(session).tools).not.toContain('clock')
		// Gone in the child too, not only in the server's list.
		expect(await chat.ask('use clock')).toContain('Unknown tool')
		expect(ran).toBe(1)
		expect(server.snapshot(session).tools).toContain('childEcho')
	}, 30_000)

	it('lets a session interceptor skip a tool call that would run in the child', async () => {
		const chat = makeClient()
		await chat.connect()
		const session = sessionOf(chat)
		const seen: string[] = []
		const remove = session.intercept('beforeToolCall', async (ctx, next) => {
			seen.push(ctx.name)
			if (ctx.name === 'childEcho') { ctx.skip = true; ctx.result = 'denied by the server'; return }
			await next()
		})
		expect(await chat.ask('use childEcho')).toBe('tool said denied by the server')
		remove()
		expect(await chat.ask('use childEcho')).toBe(`tool said child:hi:${pidOf(chat)}`)
		expect(seen).toEqual(['childEcho'])
	}, 30_000)

	it('applies set_settings in the child: model, reasoning effort and a sampling key', async () => {
		const chat = makeClient()
		await chat.connect()
		expect(JSON.parse(await chat.ask('show settings'))).toEqual({ model: 'gpt-5', temperature: null, reasoningEffort: null })

		const merged = await chat.setSettings({ model: 'gpt-5-mini', reasoningEffort: 'high', temperature: 0.3 })
		expect(merged).toMatchObject({ model: 'gpt-5-mini', reasoningEffort: 'high', temperature: 0.3 })
		expect(JSON.parse(await chat.ask('show settings'))).toEqual({ model: 'gpt-5-mini', temperature: 0.3, reasoningEffort: 'high' })
		expect(server.snapshot(sessionOf(chat)).model).toBe('gpt-5-mini')

		// Null goes back to what the assistant started with.
		await chat.setSettings({ model: null, reasoningEffort: null, temperature: null })
		expect(JSON.parse(await chat.ask('show settings'))).toEqual({ model: 'gpt-5', temperature: null, reasoningEffort: null })
	}, 30_000)

	it('aborts a running turn with one turn_failed, and the session answers again', async () => {
		const chat = makeClient()
		await chat.connect()
		const log = record(chat)
		const pid = pidOf(chat)
		await chat.ask('first')

		const pending = chat.ask('slow one').then(() => null, (e) => e)
		await waitFor(() => log.of('chunk').some((e) => e.text === 'starting '))
		expect(await chat.abort()).toBe(true)
		expect((await pending)?.message).toContain('aborted')

		const failed = log.of('turn_failed')
		expect(failed).toHaveLength(1)
		expect(failed[0]).toMatchObject({ aborted: true, retryable: false })
		// The abort stopped the turn, not the process.
		expect(pidOf(chat)).toBe(pid)
		expect(await chat.ask('after the abort')).toContain('echo: after the abort')
	}, 30_000)

	it('fails the turn of a child that blocks, while another session keeps answering', async () => {
		const blocked = makeClient()
		const other = makeClient()
		await blocked.connect()
		await other.connect()
		const log = record(blocked)
		expect(await blocked.ask('remember me')).toBe('echo: remember me [users=1]')
		expect(await other.ask('warm up')).toBe('echo: warm up [users=1]')
		const firstPid = pidOf(blocked)

		// A sync busy loop in tools.ts: the child cannot answer its heartbeat.
		const pending = blocked.ask('use blockFor {"ms":60000}').then(() => null, (e) => e)
		await waitFor(() => log.of('tool_start').length === 1)
		const blockedAt = Date.now()

		// The server and the other session are not blocked with it.
		expect(await other.ask('still here')).toBe('echo: still here [users=2]')
		expect((await other.info()).isolation).toBe('process')
		expect(log.of('turn_failed')).toHaveLength(0)
		expect(Date.now() - blockedAt).toBeLessThan(HANG_MS)

		const error = await pending
		expect(error?.message).toMatch(/did not respond for \d+ms and was killed/)
		const failed = log.of('turn_failed')[0]
		expect(failed).toMatchObject({ aborted: false, errorClass: 'AssistantProcessHangError', retryable: true })
		expect(failed.retryId).toBeTruthy()
		expect(failed.error).toContain('blocked its event loop')
		expect(Date.now() - blockedAt).toBeLessThan(HANG_MS + 5000)
		expect(blocked.failedTurn).toMatchObject({ retryId: failed.retryId, retryable: true, errorClass: 'AssistantProcessHangError' })
		await waitFor(() => !alive(firstPid))
		expect(log.invalid).toEqual([])

		// The next message starts a new child that has the history from before the block.
		expect(await blocked.ask('are you back')).toBe('echo: are you back [users=2]')
		expect(pidOf(blocked)).not.toBe(firstPid)
		expect(blocked.failedTurn).toBeNull()
		// The message that hung never reached the history: the child died with it.
		expect(server.transcriptFor(sessionOf(blocked)).map((m) => m.text)).toEqual([
			'remember me', 'echo: remember me [users=1]', 'are you back', 'echo: are you back [users=2]',
		])
		// Tools from tools.ts are there again in the new child.
		expect(await blocked.ask('use childEcho')).toBe(`tool said child:hi:${pidOf(blocked)}`)
	}, 60_000)

	it('reports a child that dies as a retryable failure, and retry sends the message again', async () => {
		const chat = makeClient()
		await chat.connect()
		const log = record(chat)
		expect(await chat.ask('before the crash')).toBe('echo: before the crash [users=1]')
		const firstPid = pidOf(chat)
		const flag = container.paths.resolve(projectDir, `died-${Date.now()}.flag`)

		const error = await chat.ask(`use dieOnce {"flag":${JSON.stringify(flag)}}`, { messageId: 'u-crash' }).then(() => null, (e) => e)
		expect(error?.message).toContain('exited unexpectedly')
		const failed = log.of('turn_failed')[0]
		expect(failed).toMatchObject({ aborted: false, errorClass: 'AssistantProcessExitError', retryable: true, messageId: 'u-crash' })
		expect(alive(firstPid)).toBe(false)

		// A stale id is refused; the real one runs the same message on a new child.
		expect(await chat.retry('ft:not-this-one').then(() => null, (e) => e?.message)).toContain('no longer current')
		const answer = await chat.retry(failed.retryId)
		const secondPid = pidOf(chat)
		expect(answer).toBe(`tool said alive:${secondPid}`)
		expect(secondPid).not.toBe(firstPid)
		expect(log.of('turn_start').at(-1)).toMatchObject({ retry: true, messageId: 'u-crash' })
		// One user message for the crashed turn, not two.
		expect(chat.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
		expect(chat.messages[2]!.id).toBe('u-crash')
		expect(chat.failedTurn).toBeNull()
		expect(log.invalid).toEqual([])
	}, 60_000)

	it('replays the running turn to a client that connects in the middle of it', async () => {
		const first = makeClient()
		await first.connect()
		const session = sessionOf(first)
		let release!: (value: string) => void
		let entered!: () => void
		const inTool = new Promise<void>((r) => { entered = r })
		session.useTools({
			schemas: { lookup: z.object({ q: z.string().optional() }).describe('Look something up') },
			handlers: { lookup: () => { entered(); return new Promise<string>((r) => { release = r }) } },
		})
		const pending = first.ask('narrate lookup', { messageId: 'u-live' })
		await inTool

		const second = makeClient({ sessionId: first.sessionId, autoOpen: false })
		await second.connect()
		const snapshot = await second.openSession({ sessionId: first.sessionId!, assistant: 'tester' })
		expect(snapshot.status).toBe('running')
		expect(snapshot.partial).toBe('let me look. ')
		expect(snapshot.live!.map((e) => e.type)).toEqual(['chunk', 'segment_end', 'tool_start'])
		expect(snapshot.transcript.at(-1)).toMatchObject({ id: 'u-live', role: 'user', text: 'narrate lookup' })
		expect(second.messages.at(-1)).toEqual(first.messages.at(-1)!)

		release('found it')
		expect(await pending).toBe('let me look. tool said found it')
		await waitFor(() => second.messages.at(-1)?.text === first.messages.at(-1)?.text && !second.isRunning)
		expect(second.messages.map((e) => e.id)).toEqual(first.messages.map((e) => e.id))
	}, 30_000)

	it('clears a session: the child forgets the conversation too', async () => {
		const chat = makeClient()
		await chat.connect()
		const pid = pidOf(chat)
		await chat.ask('one')
		expect(await chat.ask('two')).toBe('echo: two [users=2]')

		await chat.clear()
		expect(chat.messages).toEqual([])
		expect(server.transcriptFor(sessionOf(chat))).toEqual([])
		expect(await chat.ask('fresh')).toBe('echo: fresh [users=1]')
		// Same process: a clear does not need a new one.
		expect(pidOf(chat)).toBe(pid)
	}, 30_000)

	it('ends the child of an idle session, and resumes the thread when it is opened again', async () => {
		const { chat: idle, url } = await makeServer({ idleTimeoutMs: 300 })
		const closed: string[] = []
		idle.on('sessionClosed', (_session: ChatSession, reason: string) => closed.push(reason))

		const chat = clientFor(url, { reconnect: false })
		await chat.connect()
		const sessionId = chat.sessionId!
		expect(await chat.ask('remember this')).toBe('echo: remember this [users=1]')
		const pid = pidOf(chat, idle)
		expect(alive(pid)).toBe(true)

		await chat.disconnect()
		await waitFor(() => !idle.sessions.has(sessionId))
		await waitFor(() => !alive(pid))
		expect(closed).toEqual(['idle'])

		const again = clientFor(url, { sessionId, reconnect: false })
		await again.connect()
		expect(again.messages.map((m) => m.text)).toEqual(['remember this', 'echo: remember this [users=1]'])
		expect(await again.ask('and this')).toBe('echo: and this [users=2]')
		const newPid = pidOf(again, idle)
		expect(newPid).not.toBe(pid)

		await idle.deleteThread(sessionId, 'tester')
		await waitFor(() => !alive(newPid))
		await idle.stop()
	}, 60_000)

	it('stops the child of a quiet chat while a client has it open, and starts it again for the next message', async () => {
		const { chat: quiet, url } = await makeServer({ isolationOptions: { env: CHILD_ENV, forwardOutput: false, hangTimeoutMs: HANG_MS, idleStopMs: 400 } })
		const chat = clientFor(url, { reconnect: false })
		await chat.connect()
		const session = sessionOf(chat, quiet)
		const assistant = session.assistant as any
		const spawned: number[] = [assistant.pid]
		const exits: string[] = []
		assistant.on('processSpawn', ({ pid }: { pid: number }) => spawned.push(pid))
		assistant.on('processExit', ({ reason }: { reason: string }) => exits.push(reason))
		assistant.on('processReady', ({ ms }: { ms: number }) => respawnTimes.push(ms))

		expect(await chat.ask('remember this')).toBe('echo: remember this [users=1]')
		const firstPid = assistant.pid as number

		// Nothing happens: the child goes, the session and its subscriber stay.
		await waitFor(() => !alive(firstPid))
		await waitFor(() => assistant.processState === 'exited')
		expect(exits).toEqual(['idle'])
		expect(quiet.sessions.get(session.id)).toBe(session)
		expect(session.subscribers.size).toBe(1)
		expect(assistant.isStarted).toBe(true)

		// A second socket gets the whole snapshot from the proxy alone.
		const second = clientFor(url, { sessionId: session.id, autoOpen: false, reconnect: false })
		await second.connect()
		const snapshot = await second.openSession({ sessionId: session.id, assistant: 'tester' })
		expect(snapshot.transcript.map((m) => m.text)).toEqual(['remember this', 'echo: remember this [users=1]'])
		expect(snapshot.tools).toEqual(expect.arrayContaining(['childEcho', 'blockFor']))
		expect(snapshot.model).toBe('gpt-5')
		expect(snapshot.usage!.total).toBe(17)
		expect(snapshot.status).toBe('idle')

		// Settings, a tool and a prompt extension added while it is down wait for the next child.
		await chat.setSettings({ temperature: 0.2 })
		session.useTools({
			schemas: { later: z.object({ q: z.string().optional() }).describe('Added while the child was down') },
			handlers: { later: () => 'later ran' },
		})
		session.addPromptExtension('note', 'REMEMBER THE NOTE')
		await second.registerTool('fromSecond', { description: 'A client tool', handler: () => 'second' })
		expect(quiet.snapshot(session).tools).toEqual(expect.arrayContaining(['later', 'fromSecond', 'childEcho']))
		await second.disconnect()
		await sleep(300)
		expect(spawned).toEqual([firstPid])
		expect(assistant.processState).toBe('exited')
		// The setting was saved with the thread without a process.
		const record = await container.feature('conversationHistory').findByThread(session.threadId)
		expect(record.metadata.chatSettings).toMatchObject({ temperature: 0.2 })

		// The next message starts a child that has all of it.
		expect(await chat.ask('use later')).toBe('tool said later ran')
		const secondPid = assistant.pid as number
		expect(secondPid).not.toBe(firstPid)
		expect(spawned).toEqual([firstPid, secondPid])
		expect(await chat.ask('and now')).toBe('echo: and now [users=3]')
		expect(await chat.ask('show system')).toContain('REMEMBER THE NOTE')
		expect(JSON.parse(await chat.ask('show settings')).temperature).toBe(0.2)
		expect(quiet.snapshot(session).tools).not.toContain('fromSecond')

		await quiet.deleteThread(session.id, 'tester')
		await quiet.stop()
	}, 60_000)

	it('never stops an idle child in the middle of a turn or of a client tool call', async () => {
		const { chat: quiet, url } = await makeServer({ isolationOptions: { env: CHILD_ENV, forwardOutput: false, hangTimeoutMs: 10_000, idleStopMs: 300 } })
		const chat = clientFor(url, { reconnect: false })
		await chat.connect()
		const session = sessionOf(chat, quiet)
		const assistant = session.assistant as any
		const exits: string[] = []
		assistant.on('processExit', ({ reason }: { reason: string }) => exits.push(reason))
		await chat.registerTool('slowTool', {
			description: 'Takes four times the idle limit',
			handler: async () => { await sleep(1200); return 'done at last' },
		})

		// The model takes 1.2s to answer; the child only waits.
		const pid = assistant.pid as number
		expect(await chat.ask('linger a bit')).toBe('echo: linger a bit [users=1]')
		expect(assistant.pid).toBe(pid)
		// The child waits 1.2s for the client to answer a tool call.
		expect(await chat.ask('use slowTool')).toBe('tool said done at last')
		expect(assistant.pid).toBe(pid)
		expect(exits).toEqual([])

		await waitFor(() => exits.length === 1)
		expect(exits).toEqual(['idle'])
		await quiet.deleteThread(session.id, 'tester')
		await quiet.stop()
	}, 60_000)

	it('sends providerOptions from beforeTurn to the child for one turn', async () => {
		const chat = makeClient()
		await chat.connect()
		const session = sessionOf(chat)
		const pid = pidOf(chat)
		const off = server.beforeTurn((ctx) => (ctx.session.id === session.id && ctx.text.includes('planned')
			? { providerOptions: { permissionMode: 'plan', sandbox: 'read-only' } }
			: undefined))
		expect(JSON.parse(await chat.ask('show provider'))).toEqual({ permissionMode: null, sandbox: null })
		expect(JSON.parse(await chat.ask('show provider, planned'))).toEqual({ permissionMode: 'plan', sandbox: 'read-only' })
		// The turn after it has the assistant's own options again, in the same process.
		expect(JSON.parse(await chat.ask('show provider'))).toEqual({ permissionMode: null, sandbox: null })
		expect(pidOf(chat)).toBe(pid)

		// Options that are not JSON cannot reach the child: the turn fails and says which one.
		const offBad = server.beforeTurn((ctx) => (ctx.session.id === session.id && ctx.text.includes('bad options') ? { providerOptions: { canUseTool: () => true } } : undefined))
		const error = await chat.ask('bad options').then(() => null, (e) => e)
		expect(error?.message).toContain('providerOptions.canUseTool')
		off()
		offBad()
		expect(await chat.ask('still fine')).toContain('echo: still fine')
	}, 30_000)

	it('lets a tool in the child call a service the parent exposed', async () => {
		const chat = makeClient()
		await chat.connect()
		const session = sessionOf(chat)
		const calls: any[] = []
		// For every isolated assistant of this manager, and for this one alone.
		container.feature('assistantsManager').exposeToIsolated('greet', async (...args: any[]) => { calls.push(args); return { hello: `from parent ${process.pid}` } })
		;(session.assistant as any).expose('mine', (text: string, n: number) => `${text} x${n}`)

		const viaManager = JSON.parse((await chat.ask('use callParent {"q":"greet"}')).replace('tool said ', ''))
		expect(viaManager).toEqual({ isolated: true, name: 'tester', threadId: session.threadId, pid: pidOf(chat), result: { hello: `from parent ${process.pid}` } })
		expect(calls).toEqual([['from the child', 2]])

		const viaAssistant = JSON.parse((await chat.ask('use callParent {"q":"mine"}')).replace('tool said ', ''))
		expect(viaAssistant.result).toBe('from the child x2')

		const missing = JSON.parse((await chat.ask('use callParent {"q":"nope"}')).replace('tool said ', ''))
		expect(missing.failed).toContain('exposes no service "nope"')
		expect(missing.failed).toContain('mine')

		// A service the manager no longer exposes is refused like one it never had.
		expect(container.feature('assistantsManager').unexposeToIsolated('greet')).toBe(true)
		expect(container.feature('assistantsManager').unexposeToIsolated('greet')).toBe(false)
		const removed = JSON.parse((await chat.ask('use callParent {"q":"greet"}')).replace('tool said ', ''))
		expect(removed.failed).toContain('exposes no service "greet"')
		expect(calls).toHaveLength(1)
		// The parent process itself has no such context.
		expect(container.context.assistantHost).toBeUndefined()
	}, 30_000)

	it('keeps a child that holds for background work alive past idleStopMs, then stops it', async () => {
		const { chat: quiet, url } = await makeServer({ isolationOptions: { env: CHILD_ENV, forwardOutput: false, hangTimeoutMs: HANG_MS, idleStopMs: 300 } })
		const chat = clientFor(url, { reconnect: false })
		await chat.connect()
		const session = sessionOf(chat, quiet)
		const assistant = session.assistant as any
		const exits: string[] = []
		const holds: string[][] = []
		let exitAt = 0
		assistant.on('processExit', ({ reason }: { reason: string }) => { exits.push(reason); exitAt = Date.now() })
		// Timed from the events the parent gets, not from when ask() returns: the
		// hold starts in the child before the turn ends, and under a loaded test
		// run the rest of the turn can take longer than idleStopMs.
		let release: { at: number, exits: string[], alive: boolean, state: string } | null = null
		assistant.on('holdsChanged', (list: string[]) => {
			holds.push(list)
			if (!list.length && !release) release = { at: Date.now(), exits: [...exits], alive: alive(pid), state: assistant.processState }
		})

		const pid = assistant.pid as number
		expect(await chat.ask('use holdFor {"ms":2000}')).toBe('tool said holding')
		const turnDoneAt = Date.now()
		expect(assistant.holds).toEqual(['background job'])

		await waitFor(() => exits.length === 1)
		expect(exits).toEqual(['idle'])
		// When the hold let go, the child was still up, though the turn had ended
		// more than idleStopMs before: the hold, not activity, kept it alive.
		expect(release).not.toBeNull()
		expect(release!).toMatchObject({ exits: [], alive: true, state: 'ready' })
		expect(release!.at - turnDoneAt).toBeGreaterThan(300)
		// The idle clock starts again when the hold lets go.
		expect(exitAt - release!.at).toBeGreaterThanOrEqual(290)
		expect(assistant.holds).toEqual([])
		expect(holds).toEqual([['background job'], []])
		await waitFor(() => !alive(pid))

		// A hold does not stand in the way of a real stop.
		expect(await chat.ask('use holdFor {"ms":60000}')).toBe('tool said holding')
		const held = assistant.pid as number
		expect(assistant.holds).toEqual(['background job'])
		const lost: any[] = []
		assistant.on('processExit', (info: any) => lost.push(info))
		await quiet.deleteThread(session.id, 'tester')
		await waitFor(() => !alive(held))
		expect(assistant.holds).toEqual([])
		// The exit event names what the process was still holding for.
		await waitFor(() => lost.length === 1)
		expect(lost[0]).toMatchObject({ pid: held, holds: ['background job'] })
		await quiet.stop()
	}, 60_000)

	it('hands the isolation options to a createAssistant hook, and manager.create() keeps them from the assistant', async () => {
		const seen: any[] = []
		const isolationOptions = { env: CHILD_ENV, forwardOutput: false, hangTimeoutMs: HANG_MS, idleStopMs: 250 }
		const { chat: hosted, url } = await makeServer({
			isolationOptions,
			createAssistant: (name: string, _sessionId: string, manager: any, isolation: any) => {
				seen.push(isolation)
				return manager.create(name, { model: 'gpt-5', historyMode: 'session', cached: false, ...isolation })
			},
		})
		const chat = clientFor(url, { reconnect: false })
		await chat.connect()
		const assistant = sessionOf(chat, hosted).assistant as any
		expect(seen).toEqual([{ isolation: 'process', ...isolationOptions }])
		expect(assistant.isRemote).toBe(true)
		// A process setting, not an option of the assistant in the child.
		expect(assistant.options.idleStopMs).toBeUndefined()
		expect(assistant.options.hangTimeoutMs).toBeUndefined()

		expect(await chat.ask('hello')).toBe('echo: hello [users=1]')
		const pid = assistant.pid as number
		await waitFor(() => !alive(pid))
		expect(assistant.processState).toBe('exited')
		await hosted.deleteThread(chat.sessionId!, 'tester')
		await hosted.stop()
	}, 60_000)

	it('stop() leaves no child process behind', async () => {
		const { chat: doomed, url } = await makeServer()
		const one = clientFor(url, { reconnect: false })
		const two = clientFor(url, { reconnect: false })
		await one.connect()
		await two.connect()
		const log = record(two)
		await one.ask('hello')
		// One session is in the middle of a turn when the server stops.
		void two.ask('slow one').catch(() => {})
		await waitFor(() => log.of('chunk').length > 0)

		const sessions = [...doomed.sessions.values()]
		const pids = sessions.map((session) => (session.assistant as any).pid as number)
		expect(pids).toHaveLength(2)
		expect(pids.every(alive)).toBe(true)
		const threads = sessions.map((session) => session.threadId)

		await doomed.stop()
		await waitFor(() => !pids.some(alive))
		expect(doomed.sessions.size).toBe(0)
		// A turn that ends after the stop must not start a child again to save.
		await sleep(500)
		expect(sessions.every((session) => (session.assistant as any).processState === 'exited')).toBe(true)

		const history = container.feature('conversationHistory')
		for (const thread of threads) await history.deleteThread(thread).catch(() => 0)
	}, 60_000)

	it('left no child process running in any of the tests above', async () => {
		await server.stop()
		await waitFor(() => ![...everyPid].some(alive))
		expect(everyPid.size).toBeGreaterThan(8)
	}, 30_000)
})
