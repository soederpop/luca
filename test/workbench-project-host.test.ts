import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import '../src/agi/container.server'
import { AGIContainer } from '../src/agi/container.server'

// A project that has a server and a chat app of its own tells the host so
// with `projectHost`. The host uses that server for pages, and lists, opens
// and saves chats under the project's names, without losing a message.

const CLI = join(import.meta.dir, '..', 'src/cli/cli.ts')
const base = realpathSync(process.env.WORKBENCH_TEST_TMP || tmpdir())
const root = mkdtempSync(join(base, 'luca-workbench-ph-'))
const cacheHome = join(root, 'cache')
const proj = join(root, 'project')
const busyFile = join(root, 'busy')
const downFile = join(root, 'down')

const site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => Response.json({ from: 'project', path: new URL(req.url).pathname }) })

const PROJECT_CLI = `import { existsSync } from 'node:fs'
export async function main(container: any) {
  const providers = container.feature('modelProviders')
  providers.registerLocal('stub', 'http://127.0.0.1:9/v1', 'stub-model')
  providers.registerTransport('openai-chat-completions', {
    apiMode: 'openai-chat-completions',
    async *stream(request: any) {
      const reply = 'users so far: ' + (request.messages || []).filter((m: any) => m.role === 'user').length
      yield { type: 'chunk', text: reply }
      yield { type: 'response', response: { content: reply, toolCalls: [] } }
    },
  })
  container.feature('projectHost').provide({
    name: 'test',
    server: () => existsSync(${JSON.stringify(downFile)}) ? null : { url: 'http://127.0.0.1:${site.port}' },
    threads: {
      threadId: ({ assistant, conversationId }: any) => 'team:' + conversationId + ':' + assistant,
      parse: (id: string) => { const m = /^team:(.+):([^:]+)$/.exec(id); return m ? { conversationId: m[1], assistant: m[2] } : null },
      readOnly: ({ startedHere }: any) => existsSync(${JSON.stringify(busyFile)}) && !startedHere ? 'The team app is running.' : null,
    },
  })
}
`

let proc: ReturnType<typeof Bun.spawn>
let url = ''
let headers: Record<string, string> = {}
let history: any
let ownPrefix = ''
const get = async (path: string): Promise<any> => (await fetch(url + path, { headers })).json()
const post = async (path: string, body: any = {}): Promise<any> => {
	const res = await fetch(url + path, { method: 'POST', headers, body: JSON.stringify(body) })
	return { http: res.status, ...(await res.json() as any) }
}
const chat = (conversationId: string, more = {}) => ({ assistant: 'helper', conversationId, ...more })
const until = async (test: () => Promise<boolean>, ms = 20000) => {
	const end = Date.now() + ms
	while (Date.now() < end) { if (await test()) return true; await Bun.sleep(50) }
	return false
}
/** Send, and wait for the saved reply. */
async function turn(id: string, text: string) {
	const sent = await post('/chat/send', chat(id, { text }))
	expect(sent.ok).toBe(true)
	expect(await until(async () => !(await post('/chat/open', chat(id))).busy)).toBe(true)
	return post('/chat/open', chat(id))
}
const seed = (thread: string, texts: string[], title = thread) => history.create({
	title, thread, model: 'stub-model',
	messages: [{ role: 'system', content: 'You help.' }, ...texts.flatMap((t) => [{ role: 'user', content: t }, { role: 'assistant', content: `re ${t}` }])],
})

beforeAll(async () => {
	mkdirSync(join(proj, 'assistants', 'helper'), { recursive: true })
	writeFileSync(join(proj, 'package.json'), JSON.stringify({ name: 'wb-ph-project', version: '0.0.0' }))
	writeFileSync(join(proj, 'assistants', 'helper', 'CORE.md'), '---\nprovider: stub\nmodel: stub-model\n---\n\nYou help.\n')
	writeFileSync(join(proj, 'luca.cli.ts'), PROJECT_CLI)
	proc = Bun.spawn(['bun', 'run', CLI, 'workbench'], {
		cwd: proj, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore',
		env: { ...process.env, XDG_CACHE_HOME: cacheHome, HOME: join(root, 'home') },
	})
	const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
	let line = ''
	while (!line.includes('\n')) {
		const r = await reader.read()
		if (r.done) throw new Error(`the host ended: ${line}`)
		line += new TextDecoder().decode(r.value)
	}
	const info = JSON.parse(line.split('\n')[0]!)
	url = `http://127.0.0.1:${info.port}`
	headers = { Authorization: `Bearer ${info.token}`, 'content-type': 'application/json' }

	// The other app: a second process on the same saved chats.
	const other = new AGIContainer({ cwd: proj } as any) as any
	const hash = other.utils.hashObject(proj)
	ownPrefix = `helper:${hash.slice(0, 8)}:`
	const { assistants } = await get('/assistants')
	expect(assistants.map((a: any) => a.name)).toContain('helper')
	const dir = join(await (async () => (await Array.fromAsync(new Bun.Glob(`**/disk-cache-${hash}`).scan({ cwd: cacheHome, onlyFiles: false, absolute: true })))[0]!)())
	expect(existsSync(dir)).toBe(true)
	history = other.feature('conversationHistory', { cachePath: dir })
}, 120000)

afterAll(() => {
	try { proc?.kill() } catch {}
	site.stop(true)
	rmSync(root, { recursive: true, force: true })
})

describe('the project server', () => {
	it('is used in place of luca serve, and is not stopped', async () => {
		const started = await post('/serve/start')
		expect(started).toMatchObject({ status: 'running', external: true, runId: null, port: site.port, url: `http://127.0.0.1:${site.port}` })
		expect(started.text).toBe(`using the project's server on :${site.port}`)
		expect((await post('/serve/stop')).status).toBe('stopped')
		expect((await fetch(`http://127.0.0.1:${site.port}/x`)).status).toBe(200)
	}, 30000)

	it('is dropped when it goes away', async () => {
		expect((await post('/serve/start')).external).toBe(true)
		writeFileSync(downFile, '')
		expect(await until(async () => (await get('/serve')).status === 'stopped')).toBe(true)
		// With none, the host starts its own, as for any project.
		const own = await post('/serve/start')
		expect(own).toMatchObject({ external: false, status: 'starting' })
		expect(typeof own.runId).toBe('string')
		await post('/serve/stop')
		rmSync(downFile)
	}, 60000)
})

describe('chats the project names', () => {
	it('lists them beside this host\'s own, and opens one with its messages', async () => {
		await seed('team:doc-ideas~one:helper', ['hello'])
		await seed(`${ownPrefix}old`, ['mine'])
		await seed('team:c9:someoneElse', ['no'])
		const { conversations } = await get('/assistants/helper/conversations')
		expect(conversations.map((c: any) => [c.conversationId, c.shared]).sort()).toEqual([['doc-ideas~one', true], ['old', false]])
		const opened = await post('/chat/open', chat('doc-ideas~one'))
		expect(opened.messages.map((m: any) => m.text)).toEqual(['hello', 're hello'])
		expect(opened.readOnly).toBeNull()
		expect((await post('/chat/open', chat('old'))).thread).toBe(`${ownPrefix}old`)
	}, 60000)

	it('saves a new chat under the project\'s name', async () => {
		const { conversationId, thread } = await post('/chat/open', chat('new'))
		expect(thread).toBe(`team:${conversationId}:helper`)
		await turn(conversationId, 'first')
		expect((await history.findByThread(thread)).messages.some((m: any) => m.content === 'first')).toBe(true)
	}, 60000)

	it('keeps a chat about another assistant to itself', async () => {
		const { thread, conversationId } = await post('/chat/open', chat('new', { about: { assistant: 'helper' } }))
		expect(thread).toBe(ownPrefix + conversationId)
		expect((await post('/chat/open', chat(conversationId))).thread).toBe(thread)
	}, 60000)

	it('keeps the messages another process saved after this host read the chat', async () => {
		await seed('team:both:helper', ['one'])
		await turn('both', 'two')
		const record = await history.findByThread('team:both:helper')
		record.messages.push({ role: 'user', content: 'three' }, { role: 'assistant', content: 're three' })
		await history.save(record)
		const after = await turn('both', 'four')
		expect(after.messages.filter((m: any) => m.role === 'user').map((m: any) => m.text)).toEqual(['one', 'two', 'three', 'four'])
		expect(after.messages.at(-1).text).toBe('users so far: 4')
	}, 60000)

	it('does not write a chat the project says is in use', async () => {
		const record = await seed('team:held:helper', ['one'])
		writeFileSync(busyFile, '')
		const opened = await post('/chat/open', chat('held'))
		expect(opened.readOnly).toBe('The team app is running.')
		expect(opened.messages.length).toBe(2)
		for (const [path, body] of [['/chat/send', { text: 'x' }], ['/chat/clear', {}], ['/chat/retry', {}], ['/chat/rename', { title: 'x' }], ['/chat/delete', {}]] as const) {
			expect(await post(path, chat('held', body))).toMatchObject({ http: 409, error: 'The team app is running.' })
		}
		expect((await history.load(record.id)).messages.length).toBe(3)
		// A chat made here is ours to write.
		expect((await post('/chat/open', chat('new'))).readOnly).toBeNull()
		rmSync(busyFile)
		expect((await post('/chat/open', chat('held'))).readOnly).toBeNull()
	}, 60000)
})
