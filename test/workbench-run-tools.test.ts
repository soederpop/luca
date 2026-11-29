import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { CommandRuns } from '../src/workbench/runs'
import { runTools, readChunks } from '../src/workbench/run-tools'

const LUCA_ROOT = join(import.meta.dir, '..')
const CLI = join(LUCA_ROOT, 'src/cli/cli.ts')
const base = realpathSync(process.env.WORKBENCH_TEST_TMP || tmpdir())
const tempDirs: string[] = []

function tmp(prefix: string) {
	const dir = mkdtempSync(join(base, prefix))
	tempDirs.push(dir)
	return dir
}

afterAll(() => {
	for (const d of tempDirs) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
})

const isDirectory = (p: string) => { try { return statSync(p).isDirectory() } catch { return false } }

function setup(chat?: string) {
	const dir = tmp('luca-run-tools-')
	const frames: any[] = []
	const emit = (f: any) => frames.push(f)
	const runs = new CommandRuns(dir, emit)
	const { schemas, handlers } = runTools(runs, emit, { chat, projectDir: dir, isDirectory, resolve })
	return { dir, frames, runs, schemas, handlers }
}

describe('readChunks', () => {
	const chunks = [
		{ seq: 3, stream: 'stdout' as const, text: 'aaa' },
		{ seq: 4, stream: 'note' as const, text: 'gone\n' },
		{ seq: 5, stream: 'stderr' as const, text: 'bbbb' },
	]

	it('gives text after since, and the seq to pass next', () => {
		expect(readChunks({ chunks, dropped: 3 }, 5)).toEqual({ output: 'bbbb', next: 6, more: false })
		expect(readChunks({ chunks, dropped: 3 }, 6)).toEqual({ output: '', next: 6, more: false })
	})

	it('marks notes, and says how much was dropped before it', () => {
		const all = readChunks({ chunks, dropped: 3 }, 0)
		expect(all.output).toBe('aaa[luca] gone\nbbbb')
		expect(all.missed).toBe(3)
	})

	it('stops at the budget and says there is more', () => {
		const part = readChunks({ chunks, dropped: 3 }, 3, 5)
		expect(part).toEqual({ output: 'aaa', next: 4, more: true })
	})
})

describe('run tools', () => {
	it('tell the model the tile rule', () => {
		const { schemas } = setup()
		expect(Object.keys(schemas)).toEqual(['startRun', 'readRun', 'stopRun', 'listRuns'])
		const text = JSON.stringify(schemas.startRun.toJSONSchema?.() ?? schemas.startRun.description)
		expect(schemas.startRun.description).toContain('ONLY when show or longRunning')
		expect(text).toContain('longRunning')
	})

	it('start a short command headless, and read it to the end', async () => {
		const { handlers, frames, dir } = setup('conv1')
		const started = await handlers.startRun({ command: 'echo hello; echo oops >&2; exit 3' })
		expect(started.ok).toBe(true)
		expect(started.tile).toBe(false)
		expect(started.cwd).toBe(dir)
		const read = await handlers.readRun({ runId: started.runId, waitMs: 10_000 })
		expect(read.status).toBe('exited')
		expect(read.code).toBe(3)
		expect(read.output).toContain('hello')
		expect(read.output).toContain('oops')
		expect(read.next).toBeGreaterThan(0)
		const again = await handlers.readRun({ runId: started.runId, since: read.next })
		expect(again.output).toBe('')
		expect(frames.some((f) => f.type === 'run-open')).toBe(false)
		expect(frames.some((f) => f.type === 'run-start' && f.runId === started.runId && f.display.startsWith('echo hello'))).toBe(true)
	})

	it('return at once for a server, open its tile beside the chat, and stop it', async () => {
		const { handlers, frames } = setup('conv1')
		const t0 = Date.now()
		const started = await handlers.startRun({ command: 'echo up; while true; do sleep 1; done', longRunning: true })
		expect(Date.now() - t0).toBeLessThan(1000)
		expect(started.tile).toBe(true)
		const open = frames.find((f) => f.type === 'run-open')
		expect(open).toMatchObject({ runId: started.runId, conversationId: 'conv1' })
		expect(open.display).toContain('while true')

		await Bun.sleep(300)
		const live = await handlers.readRun({ runId: started.runId })
		expect(live.status).toBe('running')
		expect(live.output).toContain('up')
		expect(live.longRunning).toBe(true)

		const listed = await handlers.listRuns()
		expect(listed.runs[0]).toMatchObject({ runId: started.runId, status: 'running', shown: true })

		expect(await handlers.stopRun({ runId: started.runId })).toEqual({ ok: true, runId: started.runId })
		const done = await handlers.readRun({ runId: started.runId, since: live.next, waitMs: 10_000 })
		expect(done.status).toBe('exited')
		expect(done.stopped).toBe(true)
		expect(frames.some((f) => f.type === 'run-exit' && f.runId === started.runId && f.stopped)).toBe(true)
	})

	it('open a tile when the human asked to see it, with no chat tag when there is no chat', async () => {
		const { handlers, frames } = setup()
		const started = await handlers.startRun({ command: 'echo shown', show: true })
		const open = frames.find((f) => f.type === 'run-open')
		expect(open.runId).toBe(started.runId)
		expect('conversationId' in open).toBe(false)
		await handlers.readRun({ runId: started.runId, waitMs: 10_000 })
	})

	it('run in a folder of the project, and refuse one that is not there', async () => {
		const { handlers, dir } = setup()
		mkdirSync(join(dir, 'sub'))
		const started = await handlers.startRun({ command: 'pwd', cwd: 'sub' })
		const read = await handlers.readRun({ runId: started.runId, waitMs: 10_000 })
		expect(realpathSync(read.output.trim())).toBe(realpathSync(join(dir, 'sub')))
		expect((await handlers.startRun({ command: 'pwd', cwd: 'nope' })).ok).toBe(false)
		expect((await handlers.startRun({ command: '  ' })).ok).toBe(false)
	})

	it('say so for an unknown run', async () => {
		const { handlers } = setup()
		expect((await handlers.readRun({ runId: 'run-x' })).ok).toBe(false)
		expect((await handlers.stopRun({ runId: 'run-x' })).ok).toBe(false)
	})
})

// The host gives every chat the run tools, and a run it starts is the
// host's own: `GET /runs/<id>` reads it and the frame names the chat.
const STUB_CLI = `export async function main(container: any) {
  const providers = container.feature('modelProviders')
  providers.registerLocal('stub', 'http://127.0.0.1:9/v1', 'stub-model')
}
`

describe('workbench host run tools', () => {
	type Proc = ReturnType<typeof Bun.spawn>
	let proc: Proc
	let port = 0
	let token = ''

	async function readFirstLine(p: Proc, timeoutMs = 60000): Promise<string> {
		const reader = (p.stdout as ReadableStream<Uint8Array>).getReader()
		const dec = new TextDecoder()
		let buf = ''
		const deadline = Date.now() + timeoutMs
		while (Date.now() < deadline) {
			const r = await Promise.race([reader.read(), new Promise<null>((res) => setTimeout(() => res(null), Math.max(1, deadline - Date.now())))])
			if (r === null || r.done) break
			buf += dec.decode(r.value)
			const i = buf.indexOf('\n')
			if (i >= 0) { reader.releaseLock(); return buf.slice(0, i) }
		}
		throw new Error('no first line on stdout; got: ' + JSON.stringify(buf))
	}

	const headers = () => ({ Authorization: `Bearer ${token}`, 'content-type': 'application/json' })
	const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`, { headers: headers() })
	const post = (path: string, body: any = {}) => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: headers(), body: JSON.stringify(body) })

	beforeAll(async () => {
		const dir = tmp('luca-run-host-')
		writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'wb-run-project', version: '0.0.0' }))
		mkdirSync(join(dir, 'assistants', 'helper'), { recursive: true })
		writeFileSync(join(dir, 'assistants', 'helper', 'CORE.md'), '---\nprovider: stub\nmodel: stub-model\n---\n\nYou help.\n')
		writeFileSync(join(dir, 'luca.cli.ts'), STUB_CLI)
		const cacheHome = tmp('luca-run-cache-')
		proc = Bun.spawn(['bun', 'run', CLI, 'workbench'], { cwd: dir, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', env: { ...process.env, XDG_CACHE_HOME: cacheHome } })
		const info = JSON.parse(await readFirstLine(proc))
		port = info.port
		token = info.token
	}, 90_000)

	afterAll(() => { try { proc?.kill() } catch {} })

	it('gives a chat the run tools, and its runs are host runs tagged with the chat', async () => {
		const open = await (await post('/chat/open', { assistant: 'helper' })).json()
		expect(open.ok).toBe(true)
		for (const t of ['startRun', 'readRun', 'stopRun', 'listRuns', 'createCanvas']) expect(open.tools).toContain(t)

		const frames: any[] = []
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`)
		await new Promise<void>((done) => { ws.onmessage = (e) => { const f = JSON.parse(String(e.data)); if (f.type === 'hello') done(); else frames.push(f) } })

		// The chat's console has its live assistant: call the tool the way the model would.
		const code = `(await assistant.tools.startRun.handler({ command: 'echo from-chat; sleep 30', longRunning: true })).runId`
		const ran = await (await post('/console', { code, session: `chat-${open.conversationId}` })).json()
		expect(ran.ok).toBe(true)
		const runId = JSON.stringify(ran).match(/run-[a-z0-9]+-\d+/)?.[0]
		expect(runId).toBeTruthy()

		await Bun.sleep(400)
		expect(frames.find((f) => f.type === 'run-open' && f.runId === runId)?.conversationId).toBe(open.conversationId)
		const view = await (await get(`/runs/${runId}`)).json()
		expect(view.status).toBe('running')
		expect(view.chunks.map((c: any) => c.text).join('')).toContain('from-chat')
		const list = await (await get('/runs')).json()
		expect(list.runs.some((r: any) => r.runId === runId && !('chunks' in r))).toBe(true)

		expect((await post(`/runs/${runId}/stop`)).status).toBe(200)
		const deadline = Date.now() + 10_000
		while (Date.now() < deadline && !frames.some((f) => f.type === 'run-exit' && f.runId === runId)) await Bun.sleep(100)
		expect(frames.some((f) => f.type === 'run-exit' && f.runId === runId && f.stopped)).toBe(true)
		ws.close()
	}, 60_000)
})
