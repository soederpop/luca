import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CanvasHost } from '../src/workbench/canvas'
import { ChatSessions } from '../src/workbench/chat'
import { NodeContainer } from '../src/node/container'

// Luca Desktop puts a canvas beside the chat its `canvas-open` frame names.
// These tests check that name when more than one chat is at work.

const CLI = join(import.meta.dir, '..', 'src/cli/cli.ts')
const base = realpathSync(process.env.WORKBENCH_TEST_TMP || tmpdir())
const tempDirs: string[] = []
const temp = (prefix: string) => {
	const dir = mkdtempSync(join(base, prefix))
	tempDirs.push(dir)
	return dir
}

afterAll(() => {
	for (const d of tempDirs) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
})

/** Serve one MCP handler on a port and connect to it, as a coding agent does. */
async function connect(handle: (req: any, res: any) => Promise<void>) {
	const server = createServer((req, res) => { void handle(req, res) })
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
	const client = new Client({ name: 'test-agent', version: '1.0.0' })
	await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as any).port}/mcp`)))
	return {
		call: async (name: string, args: any) => JSON.stringify(await client.callTool({ name, arguments: args })),
		close: async () => { await client.close(); server.close() },
	}
}

describe('coding agent chats over MCP', () => {
	it('each chat opens canvases under its own name, not the newest chat\'s', async () => {
		const dir = temp('luca-canvas-mcp-')
		const container = new NodeContainer({ cwd: dir })
		const frames: any[] = []
		const host = (container.feature('canvasHost') as CanvasHost).configure({ broadcast: (f) => { frames.push(f) } })
		Object.defineProperty(host, 'storeDir', { get: () => join(dir, 'store') })
		// createCanvas waits for a page that never links here.
		;(host as any).waitForPage = async () => false
		const first = await connect(await host.mcpHandler('chat-a'))
		const second = await connect(await host.mcpHandler('chat-b'))
		await first.call('createCanvas', { title: 'From A' })
		await second.call('createCanvas', { title: 'From B' })
		await first.close()
		await second.close()
		expect(frames.filter((f) => f.type === 'canvas-open').map((f) => [f.text, f.conversationId])).toEqual([['From A', 'chat-a'], ['From B', 'chat-b']])
	})

	it('each chat keeps its own host tools', async () => {
		const container = new NodeContainer({ cwd: temp('luca-chat-mcp-') })
		const chats = new ChatSessions(container as any, () => {})
		const { z } = container as any
		const session = (id: string) => ({
			conversationId: id,
			instance: { emit() {} },
			served: { schemas: { whoAmI: z.object({}).describe('Which chat') }, handlers: { whoAmI: async () => `this is ${id}` } },
		}) as any
		const a = session('chat-a'), b = session('chat-b')
		const first = await connect(await chats.mcpHandler(a, '1.0.0'))
		const second = await connect(await chats.mcpHandler(b, '1.0.0'))
		expect(await first.call('whoAmI', {})).toContain('this is chat-a')
		expect(await second.call('whoAmI', {})).toContain('this is chat-b')
		await first.close()
		await second.close()
	})
})

describe('a canvas opened by a feature that does not know its chat', () => {
	let model: ReturnType<typeof Bun.serve>
	let proc: ReturnType<typeof Bun.spawn>
	let url = '', token = ''

	const post = async (path: string, body: any) => (await fetch(url + path, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json() as Promise<any>

	beforeAll(async () => {
		// A model that calls `show` with the user's words as the title, then says "done".
		model = Bun.serve({
			port: 0,
			hostname: '127.0.0.1',
			idleTimeout: 60,
			async fetch(req) {
				if (req.method !== 'POST') return Response.json({ data: [{ id: 'stub-model' }] })
				const body: any = await req.json()
				const last = body.messages.at(-1)
				const said = typeof last.content === 'string' ? last.content : last.content?.map((p: any) => p.text ?? '').join('')
				const delta = last.role === 'tool'
					? { role: 'assistant', content: 'done' }
					: { role: 'assistant', tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'show', arguments: JSON.stringify({ title: said }) } }] }
				const chunk = (d: any, finish: string | null) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'stub-model', choices: [{ index: 0, delta: d, finish_reason: finish }] })}\n\n`
				return new Response(chunk(delta, null) + chunk({}, last.role === 'tool' ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
			},
		})
		const dir = temp('luca-canvas-chat-')
		writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'canvas-chat', version: '0.0.0' }))
		writeFileSync(join(dir, 'luca.cli.ts'), `export async function main(container: any) {\n  container.feature('modelProviders').registerLocal('stub', 'http://127.0.0.1:${model.port}/v1', 'stub-model')\n}\n`)
		mkdirSync(join(dir, 'assistants', 'artist'), { recursive: true })
		writeFileSync(join(dir, 'assistants', 'artist', 'CORE.md'), '---\nprovider: stub\nmodel: stub-model\n---\n\nYou draw.\n')
		// Like a plugin's feature: it opens a canvas and has no chat id to pass. The wait lets the two turns overlap.
		writeFileSync(join(dir, 'assistants', 'artist', 'tools.ts'), `import { z } from 'zod'
export const schemas = { show: z.object({ title: z.string() }).describe('Show a picture') }
export async function show({ title }: { title: string }) {
  await new Promise((r) => setTimeout(r, 400))
  const answer = container.feature('canvasHost').create({ title })
  return { id: answer.body.canvas.id }
}
`)
		proc = Bun.spawn(['bun', 'run', CLI, 'workbench'], { cwd: dir, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', env: { ...process.env, XDG_CACHE_HOME: temp('luca-canvas-chat-cache-'), LUCA_PLUGINS: '' } })
		const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
		let line = ''
		while (!line.includes('\n')) {
			const r = await reader.read()
			if (r.done) throw new Error('the host stopped: ' + line)
			line += new TextDecoder().decode(r.value)
		}
		const info = JSON.parse(line.split('\n')[0]!)
		url = `http://127.0.0.1:${info.port}`
		token = info.token
	}, 90_000)

	afterAll(() => {
		try { proc?.kill() } catch {}
		try { model?.stop(true) } catch {}
	})

	it('names the chat whose turn opened it, with two chats at work', async () => {
		const frames: any[] = []
		const ws = new WebSocket(`${url.replace('http', 'ws')}/ws?token=${token}`)
		await new Promise<void>((resolve) => { ws.onmessage = (e) => { const f = JSON.parse(String(e.data)); if (f.type === 'hello') resolve(); else frames.push(f) } })
		const a = await post('/chat/open', { assistant: 'artist' })
		const b = await post('/chat/open', { assistant: 'artist' })
		await Promise.all([
			post('/chat/send', { assistant: 'artist', conversationId: a.conversationId, text: 'alpha' }),
			post('/chat/send', { assistant: 'artist', conversationId: b.conversationId, text: 'beta' }),
		])
		const deadline = Date.now() + 20_000
		while (frames.filter((f) => f.type === 'chat-done' || f.type === 'chat-error').length < 2 && Date.now() < deadline) await Bun.sleep(50)
		ws.close()
		expect(frames.filter((f) => f.type === 'chat-error')).toEqual([])
		// Both turns ran at once, or this test proves nothing.
		expect(frames.filter((f) => f.type === 'chat-start' || f.type === 'chat-done').slice(0, 2).map((f) => f.type)).toEqual(['chat-start', 'chat-start'])
		const opened = Object.fromEntries(frames.filter((f) => f.type === 'canvas-open').map((f) => [f.text, f.conversationId]))
		expect(opened).toEqual({ alpha: a.conversationId, beta: b.conversationId })
	}, 40_000)
})
