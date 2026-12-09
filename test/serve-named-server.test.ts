import { describe, it, expect, afterEach } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeContainer } from '../src/node/container'

// `luca serve <name>` starts any registered server. These spawn the real CLI,
// because the behavior under test is flag parsing and the luca.serve.ts convention.

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'cli.ts')
const procs: any[] = []
const dirs: string[] = []

function tempProject() {
	const dir = mkdtempSync(join(tmpdir(), 'luca-serve-'))
	dirs.push(dir)
	return dir
}

function spawnServe(cwd: string, args: string[]) {
	const proc = Bun.spawn(['bun', 'run', CLI, 'serve', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
	procs.push(proc)
	return proc
}

async function waitForOutput(proc: any, pattern: RegExp, timeoutMs = 20000): Promise<string> {
	const decoder = new TextDecoder()
	let text = ''
	const reader = proc.stdout.getReader()
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		const { value, done } = await Promise.race([
			reader.read(),
			new Promise<any>((resolve) => setTimeout(() => resolve({ value: undefined, done: false }), deadline - Date.now())),
		])
		if (value) text += decoder.decode(value)
		if (pattern.test(text)) break
		if (done) break
	}
	reader.releaseLock()
	return text
}

afterEach(() => {
	for (const proc of procs.splice(0)) {
		try { proc.kill('SIGINT') } catch {}
	}
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('luca serve <server>', () => {
	it('starts the websocket server and loads luca.serve.ts', async () => {
		const dir = tempProject()
		writeFileSync(join(dir, 'luca.serve.ts'), `export const options = { path: '/ws' }\nexport default function (server) { console.log('setup path=' + server.options.path) }\n`)
		const port = await new NodeContainer().networking.findOpenPort(9400)

		const proc = spawnServe(dir, ['websocket', '--port', String(port)])
		const out = await waitForOutput(proc, /listening/)

		expect(out).toContain('Using setup from luca.serve.ts')
		expect(out).toContain('setup path=/ws')
		expect(out).toContain(`websocket listening on http://localhost:${port}`)

		const connected = await new Promise<boolean>((resolve) => {
			const ws = new WebSocket(`ws://localhost:${port}/ws`)
			ws.onopen = () => { ws.close(); resolve(true) }
			ws.onerror = () => resolve(false)
		})
		expect(connected).toBe(true)
	}, 30000)

	it('refuses mcp and points at luca mcp', async () => {
		const proc = spawnServe(tempProject(), ['mcp'])
		const code = await proc.exited
		const err = await new Response(proc.stderr).text()
		expect(code).toBe(1)
		expect(err).toContain('luca mcp')
	}, 30000)

	it('rejects express-only flags on other servers', async () => {
		const proc = spawnServe(tempProject(), ['websocket', '--watch'])
		const code = await proc.exited
		const err = await new Response(proc.stderr).text()
		expect(code).toBe(1)
		expect(err).toContain('--watch only works with the default express server')
	}, 30000)
})
