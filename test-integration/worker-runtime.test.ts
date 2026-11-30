/**
 * Boots the edge-assistant example in Cloudflare's local Workers runtime
 * (`wrangler dev`) and talks to it over HTTP.
 *
 * The unit tests run the Worker container under bun. Only this test catches
 * what the real runtime forbids: a Node import in the bundle, random values in
 * global scope, code generated from text.
 */
import { afterAll, beforeAll, expect, it } from 'bun:test'
import { requireBinary, describeWithRequirements, CLI_TIMEOUT } from './helpers'
import { NodeContainer } from '../src/node/container'
import type { Cloudflare } from '../src/node/features/cloudflare'

const wrangler = requireBinary('wrangler')
const MODEL_ENV = ['LUCA_MODEL_BASE_URL', 'LUCA_MODEL', 'LUCA_MODEL_API_KEY', 'WORKERS_AI_MODEL', 'WORKERS_AI_API_TOKEN', 'LUCA_API_TOKEN']

describeWithRequirements('Worker runtime in workerd', [wrangler], () => {
	const container = new NodeContainer()
	const fs = container.feature('fs')
	const paths = container.paths
	const example = paths.resolve(import.meta.dir, '..', 'docs', 'examples', 'edge-assistant')
	const outDir = paths.resolve(container.feature('os').tmpdir, `luca-workerd-test-${container.utils.uuid()}`)
	const saved: Record<string, string | undefined> = {}
	const requests: any[] = []
	let model: ReturnType<typeof Bun.serve>
	let child: any
	let origin = ''

	const sse = (chunks: any[]) => new Response(
		chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
		{ headers: { 'content-type': 'text/event-stream' } },
	)
	const chunk = (delta: any, finish: string | null = null) => ({
		id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: 'test-model',
		choices: [{ index: 0, delta, finish_reason: finish }],
	})

	beforeAll(async () => {
		model = Bun.serve({
			port: 0,
			async fetch(request) {
				const body = await request.json() as any
				requests.push(body)
				const last = body.messages[body.messages.length - 1]
				if (last.role === 'user' && /sign/i.test(String(last.content))) {
					return sse([
						chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'signGuestbook', arguments: '{"name":"Ada","message":"Hello from workerd"}' } }] }),
						chunk({}, 'tool_calls'),
					])
				}
				const users = body.messages.filter((message: any) => message.role === 'user').length
				return sse([chunk({ role: 'assistant', content: last.role === 'tool' ? 'Signed.' : `reply ${users}` }), chunk({}, 'stop')])
			},
		})

		for (const name of MODEL_ENV) { saved[name] = process.env[name]; delete process.env[name] }
		process.env.LUCA_MODEL_BASE_URL = `http://localhost:${model.port}/v1`
		process.env.LUCA_MODEL = 'test-model'

		const cloudflare = container.feature('cloudflare', { cached: false } as any) as Cloudflare
		const build = await cloudflare.buildWorker({ cwd: example })
		cloudflare.writeWorkerProject(build, outDir)

		const port = await container.feature('networking').findOpenPort(8850)
		origin = `http://127.0.0.1:${port}`
		child = container.feature('proc').spawn('wrangler', ['dev', '--port', String(port), '--local'], { cwd: outDir })
		let log = ''
		child.stdout?.on('data', (data: any) => { log += String(data) })
		child.stderr?.on('data', (data: any) => { log += String(data) })

		const deadline = Date.now() + 45_000
		for (;;) {
			try {
				if ((await fetch(`${origin}/api/assistants`)).ok) break
			} catch {}
			if (Date.now() > deadline) throw new Error(`wrangler dev did not come up:\n${log.slice(-2000)}`)
			await new Promise((resolve) => setTimeout(resolve, 500))
		}
	}, CLI_TIMEOUT)

	afterAll(() => {
		try { child?.kill() } catch {}
		model?.stop(true)
		for (const name of MODEL_ENV) {
			if (saved[name] === undefined) delete process.env[name]
			else process.env[name] = saved[name]
		}
		try { fs.rm(outDir, { recursive: true, force: true } as any) } catch {}
	})

	const ask = (message: string, threadId: string, headers: Record<string, string> = {}) => fetch(`${origin}/api/assistants/concierge/ask`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', ...headers },
		body: JSON.stringify({ message, threadId }),
	})

	it('serves the static page without the Worker', async () => {
		const response = await fetch(`${origin}/`)
		expect(response.headers.get('content-type')).toContain('text/html')
		expect(await response.text()).toContain('Luca Edge Assistant')
	})

	it('runs a luca endpoint against D1', async () => {
		expect(await (await fetch(`${origin}/api/guestbook`)).json()).toEqual({ entries: [] })
	})

	it('runs an assistant turn and remembers the thread', async () => {
		expect(await (await ask('hello', 'workerd-thread-0001')).json()).toEqual({ threadId: 'workerd-thread-0001', text: 'reply 1' })
		expect((await (await ask('again', 'workerd-thread-0001')).json() as any).text).toBe('reply 2')
		const sent = requests[requests.length - 1]
		expect(sent.messages[0].content).toContain('You are the concierge')
		expect(sent.tools.map((tool: any) => tool.function.name).sort()).toEqual(['aboutThisWorker', 'readGuestbook', 'signGuestbook'])
	}, CLI_TIMEOUT)

	it('streams a tool call that writes to D1, and the endpoint reads it back', async () => {
		const response = await ask('please sign the guestbook', 'workerd-thread-0002', { accept: 'text/event-stream' })
		const body = await response.text()
		expect(body).toContain('event: toolCall')
		expect(body).toContain('event: toolResult')
		expect(body).toContain('"text":"Signed."')
		const { entries } = await (await fetch(`${origin}/api/guestbook`)).json() as any
		expect(entries.map((entry: any) => [entry.name, entry.message])).toEqual([['Ada', 'Hello from workerd']])
	}, CLI_TIMEOUT)
})
