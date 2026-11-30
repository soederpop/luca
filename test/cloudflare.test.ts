import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { NodeContainer } from '../src/node/container'
import { assetContentType, assetHash, workerNameFrom, CloudflareApiError, type Cloudflare } from '../src/node/features/cloudflare'

const container = new NodeContainer()
const fs = container.feature('fs')
const os = container.feature('os')
const paths = container.paths

/**
 * Split a multipart body into its parts, keeping each part's own Content-Type.
 * request.formData() cannot be used for this: bun guesses a parsed file's type
 * from its file name and drops the header the client sent.
 */
function parseMultipartText(body: string, contentType: string): Record<string, { type: string; text: string }> {
	const boundary = contentType.match(/boundary=([^;]+)/)![1]!
	const parts: Record<string, { type: string; text: string }> = {}
	for (const raw of body.split(`--${boundary}`).slice(1, -1)) {
		const split = raw.indexOf('\r\n\r\n')
		const head = raw.slice(0, split)
		const name = head.match(/name="([^"]*)"/)![1]!
		parts[name] = { type: head.match(/content-type:\s*(.+)/i)?.[1]?.trim() || '', text: raw.slice(split + 4).replace(/\r\n$/, '') }
	}
	return parts
}

/** A stand-in for api.cloudflare.com that records every call. */
function fakeCloudflare() {
	const calls: Array<{ method: string; path: string; query: Record<string, string>; auth: string | null; json?: any; parts?: Record<string, { type: string; text: string }> }> = []
	const state = {
		accounts: [{ id: 'acct1', name: 'Test Account' }] as Array<{ id: string; name: string }>,
		databases: [] as Array<{ uuid: string; name: string }>,
		subdomain: 'testers' as string | null,
		knownHashes: new Set<string>(),
		scripts: new Map<string, { metadata: any; modules: Record<string, { type: string; text: string }> }>(),
		failScriptUpload: false,
	}
	const ok = (result: any, status = 200) => Response.json({ success: true, errors: [], messages: [], result }, { status })
	const fail = (status: number, code: number, message: string) => Response.json({ success: false, errors: [{ code, message }], result: null }, { status })

	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			const url = new URL(request.url)
			const path = url.pathname.replace(/^\/client\/v4/, '')
			const type = request.headers.get('content-type') || ''
			const call: (typeof calls)[number] = { method: request.method, path, query: Object.fromEntries(url.searchParams), auth: request.headers.get('authorization') }
			if (type.includes('application/json')) call.json = await request.json()
			else if (type.includes('multipart/form-data')) call.parts = parseMultipartText(await request.text(), type)
			calls.push(call)

			if (call.auth === 'Bearer bad-token') return fail(403, 10000, 'Authentication error')
			if (path === '/user/tokens/verify') return ok({ id: 'tok1', status: 'active' })
			if (path === '/accounts') return ok(state.accounts)

			const scoped = path.match(/^\/accounts\/([^/]+)(\/.*)$/)
			if (!scoped) return fail(404, 7003, 'No route')
			const rest = scoped[2]!

			if (rest === '/d1/database' && request.method === 'GET') return ok(state.databases.filter((db) => db.name.includes(url.searchParams.get('name') || '')))
			if (rest === '/d1/database' && request.method === 'POST') {
				const db = { uuid: `uuid-${state.databases.length + 1}`, name: call.json.name }
				state.databases.push(db)
				return ok(db)
			}
			if (rest === '/workers/subdomain') return state.subdomain ? ok({ subdomain: state.subdomain }) : fail(404, 10007, 'There is no workers.dev subdomain')
			if (rest === '/workers/assets/upload') {
				for (const hash of Object.keys(call.parts!)) state.knownHashes.add(hash)
				return ok({ jwt: 'completion-jwt' }, 201)
			}
			const script = rest.match(/^\/workers\/scripts\/([^/]+)(\/.*)?$/)
			if (script) {
				const [, name, sub] = script
				if (sub === '/assets-upload-session') {
					const missing = Object.values(call.json.manifest as Record<string, { hash: string }>).map((entry) => entry.hash).filter((hash) => !state.knownHashes.has(hash))
					return ok({ jwt: 'session-jwt', buckets: missing.length ? [missing] : [] })
				}
				if (sub === '/subdomain') return ok({ enabled: true, previews_enabled: false })
				if (!sub && request.method === 'PUT') {
					if (state.failScriptUpload) return fail(400, 10021, 'Uncaught SyntaxError: bad module')
					const { metadata: rawMetadata, ...modules } = call.parts!
					const metadata = JSON.parse(rawMetadata!.text)
					state.scripts.set(name!, { metadata, modules })
					return ok({ id: name })
				}
				if (!sub && request.method === 'DELETE') { state.scripts.delete(name!); return ok(null) }
			}
			return fail(404, 7003, `No route for ${request.method} ${path}`)
		},
	})
	return { calls, state, baseURL: `http://localhost:${server.port}/client/v4`, stop: () => server.stop(true) }
}

let api: ReturnType<typeof fakeCloudflare>
const projects: string[] = []

/** Write a project folder from a `{ path: content }` map and return its path. */
function project(files: Record<string, string>): string {
	const root = paths.resolve(os.tmpdir, `luca-cloudflare-test-${container.utils.uuid()}`)
	for (const [file, content] of Object.entries(files)) fs.ensureFile(paths.resolve(root, file), content)
	projects.push(root)
	return root
}

const cloudflare = (extra: Record<string, any> = {}) =>
	container.feature('cloudflare', { baseURL: api.baseURL, apiToken: 'good-token', cached: false, ...extra } as any) as Cloudflare

beforeAll(() => { api = fakeCloudflare() })
afterAll(() => api.stop())
afterEach(() => {
	api.calls.length = 0
	api.state.accounts = [{ id: 'acct1', name: 'Test Account' }]
	api.state.subdomain = 'testers'
	api.state.failScriptUpload = false
	for (const root of projects.splice(0)) fs.rm(root, { recursive: true, force: true } as any)
})

describe('cloudflare helpers', () => {
	it('makes legal worker names', () => {
		expect(workerNameFrom('@scope/My Cool_App')).toBe('scope-my-cool-app')
		expect(workerNameFrom('--x--')).toBe('x')
		expect(workerNameFrom('')).toBe('luca-worker')
		expect(workerNameFrom('a'.repeat(80)).length).toBe(63)
	})

	it('hashes assets to 32 hex characters that depend on content and extension', async () => {
		const a = await assetHash('aGVsbG8=', '/index.html')
		expect(a).toMatch(/^[0-9a-f]{32}$/)
		expect(await assetHash('aGVsbG8=', '/other/page.html')).toBe(a)
		expect(await assetHash('aGVsbG8=', '/index.txt')).not.toBe(a)
		expect(await assetHash('d29ybGQ=', '/index.html')).not.toBe(a)
	})

	it('knows common content types', () => {
		expect(assetContentType('/index.html')).toBe('text/html')
		expect(assetContentType('/app.JS')).toBe('text/javascript')
		expect(assetContentType('/data.bin')).toBe('application/octet-stream')
	})
})

describe('Cloudflare API access', () => {
	it('refuses to call the API with no token', async () => {
		const saved = process.env.CLOUDFLARE_API_TOKEN
		delete process.env.CLOUDFLARE_API_TOKEN
		try {
			const cf = container.feature('cloudflare', { baseURL: api.baseURL, cached: false } as any) as Cloudflare
			expect(cf.hasToken).toBe(false)
			await expect(cf.verifyToken()).rejects.toThrow('No Cloudflare API token')
			expect(api.calls.length).toBe(0)
		} finally {
			if (saved !== undefined) process.env.CLOUDFLARE_API_TOKEN = saved
		}
	})

	it('sends the bearer token and unwraps the result', async () => {
		expect(await cloudflare().verifyToken()).toEqual({ id: 'tok1', status: 'active' })
		expect(api.calls[0]!.auth).toBe('Bearer good-token')
	})

	it('raises the API error message, with a permission hint on 403', async () => {
		const error = await cloudflare({ apiToken: 'bad-token' }).verifyToken().catch((e) => e)
		expect(error).toBeInstanceOf(CloudflareApiError)
		expect(error.status).toBe(403)
		expect(error.message).toContain('[10000] Authentication error')
		expect(error.message).toContain('Workers Scripts: Edit')
	})

	it('uses the only account, and asks which one when there are several', async () => {
		expect(await cloudflare().resolveAccountId()).toBe('acct1')
		api.state.accounts = [{ id: 'a', name: 'One' }, { id: 'b', name: 'Two' }]
		await expect(cloudflare().resolveAccountId()).rejects.toThrow('a (One), b (Two)')
		expect(await cloudflare({ accountId: 'b' }).resolveAccountId()).toBe('b')
	})

	it('reuses a D1 database with the exact name, and creates it otherwise', async () => {
		const cf = cloudflare()
		api.state.databases.push({ uuid: 'uuid-other', name: 'guestbook-db-old' })
		const created = await cf.ensureD1Database('guestbook-db')
		expect(created).toEqual({ name: 'guestbook-db', uuid: created.uuid, created: true })
		expect(created.uuid).not.toBe('uuid-other')
		expect(await cf.ensureD1Database('guestbook-db')).toEqual({ ...created, created: false })
	})
})

describe('deployWorker', () => {
	it('uploads assets once, then the modules, then turns on workers.dev', async () => {
		const root = project({
			'public/index.html': '<h1>hi</h1>',
			'public/css/site.css': 'body{}',
			'public/.env': 'SECRET=1',
			'public/node_modules/pkg/index.js': 'x',
		})
		const cf = cloudflare()
		const options = {
			name: 'my-site',
			modules: [{ name: 'main.mjs', content: 'export default { fetch: () => new Response("hi") }' }],
			assetsDirectory: paths.resolve(root, 'public'),
			assetsConfig: { not_found_handling: 'single-page-application' as const },
			bindings: [{ type: 'plain_text', name: 'GREETING', text: 'hello' }],
		}
		const result = await cf.deployWorker(options)

		expect(result.url).toBe('https://my-site.testers.workers.dev')
		expect(result.assets).toEqual({ files: 2, uploaded: 2 })

		const session = api.calls.find((call) => call.path.endsWith('/assets-upload-session'))!
		expect(Object.keys(session.json.manifest).sort()).toEqual(['/css/site.css', '/index.html'])
		expect(session.json.manifest['/index.html']).toEqual({ hash: await assetHash(Buffer.from('<h1>hi</h1>').toString('base64'), '/index.html'), size: 11 })

		const upload = api.calls.find((call) => call.path.endsWith('/workers/assets/upload'))!
		expect(upload.auth).toBe('Bearer session-jwt')
		expect(upload.query.base64).toBe('true')
		const part = upload.parts![session.json.manifest['/index.html'].hash]!
		expect(part.type).toStartWith('text/html')
		expect(Buffer.from(part.text, 'base64').toString()).toBe('<h1>hi</h1>')

		const script = api.state.scripts.get('my-site')!
		expect(script.metadata.main_module).toBe('main.mjs')
		expect(script.metadata.compatibility_flags).toEqual(['nodejs_compat'])
		expect(script.metadata.assets).toEqual({ jwt: 'completion-jwt', config: { not_found_handling: 'single-page-application' } })
		expect(script.metadata.bindings).toEqual([{ type: 'plain_text', name: 'GREETING', text: 'hello' }, { type: 'assets', name: 'ASSETS' }])
		expect(script.modules['main.mjs']!.type).toStartWith('application/javascript+module')

		expect(api.calls.some((call) => call.path.endsWith('/workers/scripts/my-site/subdomain') && call.json.enabled === true)).toBe(true)

		// A second deploy sends no file again, and uses the session token as the completion token
		api.calls.length = 0
		const again = await cf.deployWorker(options)
		expect(again.assets).toEqual({ files: 2, uploaded: 0 })
		expect(api.calls.some((call) => call.path.endsWith('/workers/assets/upload'))).toBe(false)
		expect(api.state.scripts.get('my-site')!.metadata.assets.jwt).toBe('session-jwt')
	})

	it('explains a missing workers.dev subdomain instead of failing', async () => {
		api.state.subdomain = null
		const result = await cloudflare().deployWorker({ name: 'no-url', modules: [{ name: 'main.mjs', content: 'export default {}' }] })
		expect(result.url).toBeUndefined()
		expect(result.urlHint).toContain('workers.dev subdomain')
	})

	it('rejects an illegal name before it calls the API', async () => {
		await expect(cloudflare({ accountId: 'acct1' }).deployWorker({ name: 'My Site', modules: [{ name: 'main.mjs', content: '' }] })).rejects.toThrow('not a legal Worker name')
		expect(api.calls.length).toBe(0)
	})

	it('surfaces a rejected upload', async () => {
		api.state.failScriptUpload = true
		await expect(cloudflare().deployWorker({ name: 'broken', modules: [{ name: 'main.mjs', content: 'x' }] })).rejects.toThrow('bad module')
	})
})

describe('buildWorker', () => {
	it('builds a static site with no runtime and no compile step', async () => {
		const root = project({ 'public/index.html': '<h1>site</h1>', 'package.json': JSON.stringify({ name: '@me/My Site' }) })
		const build = await cloudflare().buildWorker({ cwd: root })
		expect(build.name).toBe('me-my-site')
		expect(build.usesRuntime).toBe(false)
		expect(build.modules.map((module) => module.name)).toEqual(['main.mjs'])
		expect(build.modules[0]!.content).toContain('env.ASSETS.fetch(request)')
		expect(build.assetsConfig?.not_found_handling).toBe('single-page-application')
	})

	it('never treats the project root as the static folder', async () => {
		const root = project({ 'index.html': '<h1>root</h1>', '.env': 'SECRET=1' })
		await expect(cloudflare().buildWorker({ cwd: root })).rejects.toThrow('Nothing to deploy')
	})

	it('reads luca.deploy.yml, and lets options override it', async () => {
		const root = project({
			'site/index.html': 'x',
			'luca.deploy.yml': 'name: from-config\nstaticDir: site\nspa: false\nsecrets:\n  - LUCA_TEST_REQUIRED_SECRET\n  - LUCA_TEST_OPTIONAL_SECRET?\n',
		})
		const cf = cloudflare()
		const build = await cf.buildWorker({ cwd: root })
		expect(build.name).toBe('from-config')
		expect(build.assetsDirectory).toBe(paths.resolve(root, 'site'))
		expect(build.assetsConfig?.not_found_handling).toBe('none')
		expect((await cf.buildWorker({ cwd: root, name: 'From Flag' })).name).toBe('from-flag')

		expect(() => cf.bindingsFor(build)).toThrow('LUCA_TEST_REQUIRED_SECRET')
		process.env.LUCA_TEST_REQUIRED_SECRET = 'shh'
		try {
			expect(cf.bindingsFor(build, { uuid: 'db-1' })).toEqual([
				{ type: 'd1', name: 'DB', id: 'db-1' },
				{ type: 'secret_text', name: 'LUCA_TEST_REQUIRED_SECRET', text: 'shh' },
			])
			expect(cf.secretsFor(build)).toEqual([
				{ name: 'LUCA_TEST_REQUIRED_SECRET', optional: false, value: 'shh' },
				{ name: 'LUCA_TEST_OPTIONAL_SECRET', optional: true, value: undefined },
			])
		} finally {
			delete process.env.LUCA_TEST_REQUIRED_SECRET
		}
	})

	it('compiles endpoints and assistants into a Worker that runs', async () => {
		const root = project({
			'public/index.html': '<h1>site</h1>',
			'endpoints/hello.ts': [
				`import { z } from 'zod'`,
				`import { shout } from './lib/shout'`,
				`export const path = '/api/hello/:name'`,
				`export const getSchema = z.object({ loud: z.coerce.boolean().default(false) })`,
				`export async function get(params: any, ctx: any) {`,
				`  return { hello: params.loud ? shout(params.name) : params.name, worker: ctx.container.isWorker }`,
				`}`,
			].join('\n'),
			'endpoints/lib/shout.ts': `export const shout = (text: string) => text.toUpperCase() + '!'\n`,
			'assistants/helper/CORE.md': '---\ndescription: test\n---\nYou help.',
			'assistants/helper/docs/facts.md': 'The sky is blue.',
			'assistants/helper/tools.ts': [
				`import { z } from 'zod'`,
				`declare const assistant: any`,
				`export const schemas = { whoAmI: z.object({}).describe('Say who you are') }`,
				`export function whoAmI() { return { name: assistant.assistantName } }`,
			].join('\n'),
			'assistants/options.yml': 'providers:\n  box:\n    baseURL: http://box/v1\n    apiKey: sk-inline-key\n',
		})
		const cf = cloudflare()
		const build = await cf.buildWorker({ cwd: root, name: 'edge-test' })

		expect(build.usesRuntime).toBe(true)
		expect(build.modules.map((module) => module.name)).toEqual(['main.mjs', 'luca-worker.mjs'])
		expect(build.endpoints).toEqual([
			{ path: '/api/hello/:name', file: 'endpoints/hello.ts' },
			{ path: '(set at run time)', file: 'endpoints/lib/shout.ts' },
		])
		expect(build.assistants).toEqual(['assistants/helper'])
		expect(build.files).toEqual(['assistants/helper/CORE.md', 'assistants/helper/docs/facts.md', 'assistants/options.yml'])
		expect(build.warnings.join('\n')).toContain('assistants/options.yml looks like it holds a key')
		expect(cf.databaseNameFor(build)).toBe('edge-test-db')

		// The runtime must stand alone: Cloudflare cannot resolve a bare import.
		const runtime = build.modules[1]!.content
		expect(runtime).not.toMatch(/^import\s.*from\s*["'][^."']/m)
		expect(runtime).not.toMatch(/\bfrom\s*["']node:/)

		// Run what was built: write it out and import the entry.
		const out = cf.writeWorkerProject(build, 'out')
		expect(String(fs.readFile(paths.resolve(out, '.gitignore')))).toBe('*\n')
		const wrangler = fs.readJson(paths.resolve(out, 'wrangler.jsonc'))
		expect(wrangler.no_bundle).toBe(true)
		expect(wrangler.d1_databases[0].binding).toBe('DB')
		expect(wrangler.assets.directory).toBe(paths.resolve(root, 'public'))

		const worker = (await import(paths.resolve(out, 'main.mjs'))).default
		const hello = await worker.fetch(new Request('https://example.test/api/hello/ada?loud=1'), {})
		expect(await hello.json()).toEqual({ hello: 'ADA!', worker: true })
		const assistants = await worker.fetch(new Request('https://example.test/api/assistants'), {})
		expect(await assistants.json()).toEqual([{ name: 'helper' }])
	}, 60000)

	it('deploys a built project end to end against the API', async () => {
		const root = project({
			'public/index.html': '<h1>site</h1>',
			'assistants/helper/CORE.md': 'You help.',
			'luca.deploy.yml': 'name: full-deploy\nvars:\n  MODE: demo\n',
		})
		const cf = cloudflare()
		const steps: string[] = []
		cf.on('progress', (message: string) => steps.push(message))
		const result = await cf.deploy({ cwd: root })

		expect(result.url).toBe('https://full-deploy.testers.workers.dev')
		expect(result.database).toMatchObject({ name: 'full-deploy-db', created: true })
		expect(result.assistants).toEqual(['assistants/helper'])
		const script = api.state.scripts.get('full-deploy')!
		expect(script.metadata.bindings).toEqual([
			{ type: 'd1', name: 'DB', id: result.database!.uuid },
			{ type: 'plain_text', name: 'MODE', text: 'demo' },
			{ type: 'assets', name: 'ASSETS' },
		])
		expect(Object.keys(script.modules).sort()).toEqual(['luca-worker.mjs', 'main.mjs'])
		expect(steps.some((step) => step.includes('D1 database'))).toBe(true)
	}, 60000)
})
