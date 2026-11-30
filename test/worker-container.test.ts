import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { z } from 'zod'
import { createWorker, WorkerContainer, compilePath, messageText } from '../src/worker/index'
import { createPaths, resolvePath, relativePath, dirname, basename } from '../src/worker/paths'
import { wrapBundledModule } from '../src/node/features/cloudflare'
import { HttpError } from '../src/http-error'

/** A D1 binding backed by an in-memory SQLite, so the feature's real SQL runs. */
function fakeD1() {
	const db = new Database(':memory:')
	let queries = 0
	return {
		get queries() { return queries },
		prepare(sql: string) {
			return {
				bind(...values: any[]) {
					return {
						async first() { queries++; return db.query(sql).get(...values) ?? null },
						async run() { queries++; db.query(sql).run(...values); return { success: true } },
						async all() { queries++; return { results: db.query(sql).all(...values) } },
					}
				},
			}
		},
	}
}

/** Turn source text into the function `luca deploy` would compile it to. */
function moduleFrom(body: string) {
	// eslint-disable-next-line no-new-func
	return new Function(`return ${wrapBundledModule(body)}`)()
}

/**
 * A stand-in OpenAI-compatible server. It answers with a tool call when the
 * last message is from the user and tools are offered, and with text otherwise.
 */
function fakeModelServer() {
	const requests: any[] = []
	const sse = (chunks: any[]) => new Response(
		chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
		{ headers: { 'content-type': 'text/event-stream' } },
	)
	const chunk = (delta: any, finish: string | null = null) => ({
		id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: 'test-model',
		choices: [{ index: 0, delta, finish_reason: finish }],
	})
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			const body = await request.json() as any
			requests.push(body)
			const last = body.messages[body.messages.length - 1]
			const wantsTool = last.role === 'user' && /guestbook/i.test(String(last.content)) && body.tools?.length
			if (wantsTool) {
				return sse([
					chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'sign', arguments: '' } }] }),
					chunk({ tool_calls: [{ index: 0, function: { arguments: '{"name":"Ada"}' } }] }),
					chunk({}, 'tool_calls'),
				])
			}
			const users = body.messages.filter((message: any) => message.role === 'user').length
			const text = last.role === 'tool' ? `tool said ${last.content}` : `reply ${users}`
			return sse([chunk({ role: 'assistant', content: text.slice(0, 5) }), chunk({ content: text.slice(5) }), chunk({}, 'stop')])
		},
	})
	return { requests, url: `http://localhost:${server.port}/v1`, stop: () => server.stop(true) }
}

describe('worker paths', () => {
	it('resolves like node:path', () => {
		expect(resolvePath('/', 'a/b', '../c')).toBe('/a/c')
		expect(resolvePath('/root', 'a', '/abs', 'x')).toBe('/abs/x')
		expect(resolvePath('/root')).toBe('/root')
		expect(resolvePath('/', '..', 'a')).toBe('/a')
		expect(dirname('/a/b/c.md')).toBe('/a/b')
		expect(dirname('c.md')).toBe('.')
		expect(basename('/a/b/c.md')).toBe('c.md')
		expect(basename('/a/b/c.md', '.md')).toBe('c')
		expect(relativePath('/a/b', '/a/c/d')).toBe('../c/d')
	})

	it('scopes container.paths to cwd', () => {
		const paths = createPaths('/app')
		expect(paths.resolve('assistants/x')).toBe('/app/assistants/x')
		expect(paths.join('a', 'b')).toBe('/app/a/b')
		expect(paths.resolve('/elsewhere', 'f')).toBe('/elsewhere/f')
		expect(paths.relative('/app/a/b')).toBe('a/b')
		expect(paths.relative('/app/a', '/app/a/b/c')).toBe('b/c')
		expect(paths.parse('/app/tools.ts')).toEqual({ root: '/', dir: '/app', base: 'tools.ts', ext: '.ts', name: 'tools' })
	})
})

describe('compilePath', () => {
	it('matches params, optional params and wildcards', () => {
		expect(compilePath('/users/:id').regex.exec('/users/42')?.[1]).toBe('42')
		expect(compilePath('/users/:id').regex.test('/users/42/')).toBe(true)
		expect(compilePath('/users/:id').regex.test('/users')).toBe(false)
		expect(compilePath('/users/:id?').regex.test('/users')).toBe(true)
		expect(compilePath('/files/*').regex.exec('/files/a/b.txt')?.[1]).toBe('a/b.txt')
		expect(compilePath('/a.b').regex.test('/aXb')).toBe(false)
		expect(compilePath('/').regex.test('/')).toBe(true)
	})
})

describe('WorkerContainer', () => {
	it('answers fs, vm, diskCache and helpers with the Worker features', () => {
		const container = new WorkerContainer()
		expect(container.isWorker).toBe(true)
		expect(container.cwd).toBe('/')
		expect(container.feature('fs').constructor.name).toBe('BundleFs')
		expect(container.feature('vm').constructor.name).toBe('WorkerVm')
		expect(container.feature('diskCache').constructor.name).toBe('WorkerCache')
		expect(container.feature('helpers').constructor.name).toBe('WorkerHelpers')
		expect(container.fs).toBe(container.feature('fs'))
	})

	it('serves bundled files through the fs method names', () => {
		const fs = new WorkerContainer().fs
		fs.addFiles({
			'assistants/helper/CORE.md': '# core',
			'assistants/helper/docs/a.md': 'a',
			'assistants/helper/docs/deep/b.md': 'b',
			'assistants/options.yml': 'providers: {}',
		})
		expect(fs.exists('assistants/helper/CORE.md')).toBe(true)
		expect(fs.exists('/assistants/helper')).toBe(true)
		expect(fs.exists('assistants/helper/tools.ts')).toBe(false)
		expect(fs.isDirectory('assistants/helper/docs')).toBe(true)
		expect(fs.isDirectory('assistants/helper/CORE.md')).toBe(false)
		expect(fs.readFile('assistants/helper/CORE.md')).toBe('# core')
		expect(fs.readFileSync('/assistants/options.yml', 'utf8')).toBe('providers: {}')
		expect(() => fs.readFile('nope.md')).toThrow('not in this Worker')
		expect(fs.readdirSync('assistants/helper')).toEqual(['CORE.md', 'docs'])
		expect(fs.glob('*.md', { cwd: 'assistants/helper/docs' })).toEqual(['a.md'])
		expect(fs.glob('**/*.md', { cwd: 'assistants/helper/docs', absolute: true })).toEqual(['/assistants/helper/docs/a.md', '/assistants/helper/docs/deep/b.md'])
		expect(fs.findUp('docs', { cwd: 'assistants/helper/docs/deep' })).toBe('/assistants/helper/docs')
		expect(fs.findUp('missing', { cwd: 'assistants/helper' })).toBeNull()
		fs.rm('assistants/helper/docs')
		expect(fs.exists('assistants/helper/docs/a.md')).toBe(false)
		expect(fs.state.get('fileCount')).toBe(2)
	})

	it('runs compiled modules with their own context and the shared zod', () => {
		const container = new WorkerContainer()
		const vm = container.vm
		vm.defineModule('zod', { z })
		vm.addModule('assistants/a/tools.ts', moduleFrom(`
			const { z } = require('zod')
			exports.who = () => assistant.name + ' in ' + container.cwd
			exports.schema = z.object({ n: z.number() })
		`))
		const first = vm.loadModule('assistants/a/tools.ts', { assistant: { name: 'one' } })
		const second = vm.loadModule('/assistants/a/tools.ts', { me: { name: 'two' } })
		expect(first.who()).toBe('one in /')
		expect(second.who()).toBe('two in /')
		expect(first.schema instanceof z.ZodObject).toBe(true)
		expect(vm.hasModule('assistants/a/tools.ts')).toBe(true)
		expect(() => vm.loadModule('other.ts')).toThrow('not in this Worker')
		vm.addModule('bad.ts', moduleFrom(`require('left-pad')`))
		expect(() => vm.loadModule('bad.ts')).toThrow('Cannot require "left-pad"')
	})
})

describe('WorkerCache', () => {
	it('keeps values in memory when no database is bound', async () => {
		const container = new WorkerContainer()
		const cache = container.feature('diskCache')
		expect(await cache.has('a')).toBe(false)
		await cache.set('a', { n: 1 })
		await cache.set('b', 'text')
		expect(await cache.get('a', true)).toEqual({ n: 1 })
		expect(await cache.get('b')).toBe('text')
		expect(await cache.keys()).toEqual(['a', 'b'])
		expect(cache.state.get('backend')).toBe('memory')
		await cache.rm('a')
		expect(await cache.has('a')).toBe(false)
		await expect(cache.get('a')).rejects.toThrow('No cache entry')
	})

	it('reads and writes a D1 database', async () => {
		const container = new WorkerContainer()
		container.bind({ DB: fakeD1() })
		const cache = container.feature('diskCache')
		await cache.set('thread:1', { messages: ['hi'] })
		await cache.set('thread:1', { messages: ['hi', 'again'] })
		await cache.set('thread_2', 'plain')
		await cache.set('other', 'x')
		expect(cache.state.get('backend')).toBe('d1')
		expect(await cache.has('thread:1')).toBe(true)
		expect(await cache.get('thread:1', true)).toEqual({ messages: ['hi', 'again'] })
		expect(await cache.get('thread_2')).toBe('plain')
		expect(await cache.keys()).toEqual(['other', 'thread:1', 'thread_2'])
		// "_" and "%" are plain characters in a prefix, not wildcards
		expect(await cache.keys('thread_')).toEqual(['thread_2'])
		expect(await cache.keys('thread')).toEqual(['thread:1', 'thread_2'])
		await cache.rm('thread:1')
		expect(await cache.has('thread:1')).toBe(false)
		await expect(cache.clearAll()).rejects.toThrow('Must confirm')
		await cache.clearAll(true)
		expect(await cache.keys()).toEqual([])
	})

	it('expires entries with a ttl', async () => {
		const container = new WorkerContainer()
		container.bind({ DB: fakeD1() })
		const cache = container.feature('diskCache')
		await cache.set('gone', 'x', { ttl: -1 })
		await cache.set('kept', 'y', { ttl: 60 })
		expect(await cache.has('gone')).toBe(false)
		expect(await cache.keys()).toEqual(['kept'])
	})
})

describe('createWorker', () => {
	const assets = { fetch: async (request: Request) => new Response(`asset ${new URL(request.url).pathname}`, { headers: { 'content-type': 'text/html' } }) }
	const worker = createWorker({
		modules: {
			'endpoints/users.ts': moduleFrom(`
				const { z } = require('zod')
				exports.path = '/users/:id'
				exports.getSchema = z.object({ verbose: z.coerce.boolean().default(false) })
				exports.get = (params, ctx) => ({ id: params.id, verbose: params.verbose, method: ctx.request.method, worker: ctx.container.isWorker })
				exports.post = (params) => ({ created: params.name })
			`),
		},
		endpoints: ['endpoints/users.ts'],
		endpointModules: [
			{ path: '/boom', get: () => { throw new HttpError(418, 'teapot') } },
			{ path: '/crash', get: () => { throw new Error('kaput') } },
			{ path: '/raw', get: () => new Response('raw body', { status: 201, headers: { 'x-raw': '1' } }) },
			{ path: '/strict', postSchema: z.object({ n: z.number() }), post: (params: any) => ({ n: params.n }) },
			{
				path: '/stream',
				get: async (_params: any, ctx: any) => {
					ctx.response.set('content-type', 'text/plain')
					ctx.response.write('one ')
					await new Promise((resolve) => setTimeout(resolve, 5))
					ctx.response.write('two')
					ctx.response.end()
				},
			},
		],
		info: { title: 'test-api' },
	})
	const call = (path: string, init?: RequestInit, env: Record<string, any> = { ASSETS: assets }) => worker.fetch(new Request(`https://example.test${path}`, init), env)

	it('routes to a compiled endpoint with params, query and schema defaults', async () => {
		const response = await call('/users/42?verbose=1')
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ id: '42', verbose: true, method: 'GET', worker: true })
		expect(response.headers.get('access-control-allow-origin')).toBe('*')
	})

	it('parses a JSON body', async () => {
		const response = await call('/users/7', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Ada' }) })
		expect(await response.json()).toEqual({ created: 'Ada' })
	})

	it('answers 400 for bad JSON and for a failed schema', async () => {
		const bad = await call('/strict', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' })
		expect(bad.status).toBe(400)
		const invalid = await call('/strict', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ n: 'x' }) })
		expect(invalid.status).toBe(400)
		expect((await invalid.json() as any).error).toContain('Validation failed')
	})

	it('maps HttpError to its status and other errors to 500', async () => {
		const teapot = await call('/boom')
		expect(teapot.status).toBe(418)
		expect(await teapot.json()).toEqual({ error: 'teapot' })
		const crash = await call('/crash')
		expect(crash.status).toBe(500)
		expect(await crash.json()).toEqual({ error: 'kaput' })
	})

	it('passes a web Response through', async () => {
		const response = await call('/raw')
		expect(response.status).toBe(201)
		expect(response.headers.get('x-raw')).toBe('1')
		expect(await response.text()).toBe('raw body')
	})

	it('streams what a handler writes', async () => {
		const response = await call('/stream')
		expect(response.headers.get('content-type')).toBe('text/plain')
		expect(await response.text()).toBe('one two')
	})

	it('answers a CORS preflight for a known route', async () => {
		const response = await call('/users/1', { method: 'OPTIONS', headers: { 'access-control-request-method': 'POST' } })
		expect(response.status).toBe(204)
		expect(response.headers.get('access-control-allow-methods')).toContain('POST')
	})

	it('falls back to static assets, then to a JSON 404', async () => {
		expect(await (await call('/index.html')).text()).toBe('asset /index.html')
		const missing = await call('/nothing', undefined, {})
		expect(missing.status).toBe(404)
		expect(await missing.json()).toEqual({ error: 'Not found' })
	})

	it('describes its endpoints as OpenAPI', async () => {
		const spec = await (await call('/openapi.json')).json() as any
		expect(spec.info.title).toBe('test-api')
		expect(spec.servers).toEqual([{ url: 'https://example.test' }])
		expect(Object.keys(spec.paths)).toContain('/users/{id}')
	})

	it('reports a failed boot and tries again on the next request', async () => {
		let attempts = 0
		const flaky = createWorker({ setup: () => { if (++attempts === 1) throw new Error('first boot fails') } })
		const first = await flaky.fetch(new Request('https://example.test/'), {})
		expect(first.status).toBe(500)
		expect((await first.json() as any).error).toContain('first boot fails')
		const second = await flaky.fetch(new Request('https://example.test/'), {})
		expect(second.status).toBe(404)
	})
})

describe('edge assistants', () => {
	let model: ReturnType<typeof fakeModelServer>
	let worker: ReturnType<typeof createWorker>
	const db = fakeD1()
	const env = () => ({ DB: db, LUCA_MODEL_BASE_URL: model.url, LUCA_MODEL: 'test-model' })
	const post = (body: any, headers: Record<string, string> = {}, extraEnv: Record<string, any> = {}) => worker.fetch(
		new Request('https://example.test/api/assistants/concierge/ask', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }),
		{ ...env(), ...extraEnv },
	)

	beforeAll(() => {
		model = fakeModelServer()
		worker = createWorker({
			files: {
				'assistants/concierge/CORE.md': '---\ndescription: test concierge\n---\nYou are the concierge.',
				'assistants/concierge/ABOUT.md': 'Keeps the guestbook.\n',
			},
			modules: {
				'assistants/concierge/tools.ts': moduleFrom(`
					const { z } = require('zod')
					exports.schemas = { sign: z.object({ name: z.string() }).describe('Sign the guestbook') }
					exports.sign = async ({ name }) => {
						await container.feature('diskCache').set('guestbook:' + name, { name, by: assistant.assistantName })
						return { saved: name }
					}
				`),
			},
			assistants: ['assistants/concierge'],
		})
	})
	afterAll(() => model.stop())

	it('lists the bundled assistants', async () => {
		const response = await worker.fetch(new Request('https://example.test/api/assistants'), env())
		expect(await response.json()).toEqual([{ name: 'concierge', about: 'Keeps the guestbook.' }])
	})

	it('runs a turn with the bundled prompt and returns JSON', async () => {
		const response = await post({ message: 'hello', threadId: 'thread-aaaa-0001' })
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ threadId: 'thread-aaaa-0001', text: 'reply 1' })
		const sent = model.requests[model.requests.length - 1]
		expect(sent.model).toBe('test-model')
		expect(sent.messages[0].content).toContain('You are the concierge.')
		expect(sent.tools.map((tool: any) => tool.function.name)).toEqual(['sign'])
	})

	it('remembers the thread across requests, through D1', async () => {
		const response = await post({ message: 'second', threadId: 'thread-aaaa-0001' })
		expect((await response.json() as any).text).toBe('reply 2')
		const sent = model.requests[model.requests.length - 1]
		expect(sent.messages.filter((message: any) => message.role === 'user').map((message: any) => message.content)).toEqual(['hello', 'second'])
		// Another thread starts clean
		expect((await (await post({ message: 'fresh', threadId: 'thread-bbbb-0002' })).json() as any).text).toBe('reply 1')
	})

	it('keeps one request within the D1 free plan query budget', async () => {
		const before = db.queries
		await post({ message: 'third', threadId: 'thread-aaaa-0001' })
		// Cloudflare allows 50 D1 queries per invocation on the free plan.
		expect(db.queries - before).toBeLessThan(30)
	})

	it('streams a turn with a tool call as server-sent events', async () => {
		const response = await post({ message: 'sign the guestbook', threadId: 'thread-cccc-0003' }, { accept: 'text/event-stream' })
		expect(response.headers.get('content-type')).toContain('text/event-stream')
		const events = (await response.text()).trim().split('\n\n').map((block) => {
			const [event, data] = block.split('\n')
			return { event: event!.slice(7), data: JSON.parse(data!.slice(6)) }
		})
		expect(events.map((entry) => entry.event)).toEqual(['start', 'toolCall', 'toolResult', 'chunk', 'chunk', 'response', 'done'])
		expect(events[1]!.data.name).toBe('sign')
		expect(events[5]!.data.text).toBe('tool said {"saved":"Ada"}')
		// The tool ran against the same store an endpoint would read
		const container = await worker.container()
		expect(await container.feature('diskCache').get('guestbook:Ada', true)).toEqual({ name: 'Ada', by: 'concierge' })
	})

	it('reads a thread back as plain messages', async () => {
		const response = await worker.fetch(new Request('https://example.test/api/assistants/concierge/threads/thread-aaaa-0001'), env())
		const { messages } = await response.json() as any
		expect(messages.slice(0, 4)).toEqual([
			{ role: 'user', text: 'hello' },
			{ role: 'assistant', text: 'reply 1' },
			{ role: 'user', text: 'second' },
			{ role: 'assistant', text: 'reply 2' },
		])
	})

	it('rejects bad input', async () => {
		expect((await post({ message: '' })).status).toBe(400)
		expect((await post({ message: 'hi', threadId: 'no' })).status).toBe(400)
		expect((await post({ message: 'x'.repeat(16001), threadId: 'thread-dddd-0004' })).status).toBe(413)
		const unknown = await worker.fetch(new Request('https://example.test/api/assistants/nobody/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"message":"hi"}' }), env())
		expect(unknown.status).toBe(404)
	})

	it('requires the bearer token when LUCA_API_TOKEN is set', async () => {
		expect((await post({ message: 'hi', threadId: 'thread-eeee-0005' }, {}, { LUCA_API_TOKEN: 's3cret' })).status).toBe(401)
		const allowed = await post({ message: 'hi', threadId: 'thread-eeee-0005' }, { authorization: 'Bearer s3cret' }, { LUCA_API_TOKEN: 's3cret' })
		expect(allowed.status).toBe(200)
	})

	it('does not keep per-request helpers alive', async () => {
		const container = await worker.container()
		const tracked = () => (container as any).utils && require('../src/container').allHelperInstances().length
		await post({ message: 'warm', threadId: 'thread-ffff-0006' })
		const before = tracked()
		for (let i = 0; i < 5; i++) await post({ message: `again ${i}`, threadId: 'thread-ffff-0006' })
		expect(tracked()).toBe(before)
	})
})

describe('messageText', () => {
	it('reads strings and content parts', () => {
		expect(messageText('plain')).toBe('plain')
		expect(messageText([{ type: 'text', text: 'a' }, { type: 'image_url', image_url: {} }, { type: 'text', text: 'b' }])).toBe('ab')
		expect(messageText(undefined)).toBe('')
	})
})
