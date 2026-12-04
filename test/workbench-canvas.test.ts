import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canvasCsp, canvasSlug, canvasHtml, canvasNote, stripCanvasNote, parseCanvasTheme, canvasAllowDomains, canvasDomainPatterns, CanvasHost, DesktopCanvas, CANVAS_READ_ROUTES } from '../src/workbench/canvas'
import { messagesView } from '../src/workbench/chat'
import { MapTiles, parseTilePath, tileUrl, tileSourcesForPage, TILE_SOURCES } from '../src/workbench/map-tiles'
import { NodeContainer } from '../src/node/container'

const LUCA_ROOT = join(import.meta.dir, '..')
const CLI = join(LUCA_ROOT, 'src/cli/cli.ts')
const base = realpathSync(process.env.WORKBENCH_TEST_TMP || tmpdir())
const tempDirs: string[] = []
const cacheHome = mkdtempSync(join(base, 'luca-canvas-cache-'))
tempDirs.push(cacheHome)

const STUB_CLI = `export async function main(container: any) {
  const providers = container.feature('modelProviders')
  providers.registerLocal('stub', 'http://127.0.0.1:9/v1', 'stub-model')
}
`

function makeProject(): string {
	const dir = mkdtempSync(join(base, 'luca-canvas-'))
	tempDirs.push(dir)
	writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'wb-canvas-project', version: '0.0.0' }))
	mkdirSync(join(dir, 'assistants', 'helper'), { recursive: true })
	writeFileSync(join(dir, 'assistants', 'helper', 'CORE.md'), '---\nprovider: stub\nmodel: stub-model\n---\n\nYou help.\n')
	writeFileSync(join(dir, 'luca.cli.ts'), STUB_CLI)
	mkdirSync(join(dir, 'components'), { recursive: true })
	writeFileSync(join(dir, 'components', 'Board.tsx'), `import { useState } from 'react'\nimport { useContainer } from 'luca/react'\nimport { label } from './label'\n\n/** A counter board. */\nexport function Board() {\n  const [n, setN] = useState(0)\n  useContainer()\n  return <button onClick={() => setN(n + 1)}>{label(n)}</button>\n}\n`)
	writeFileSync(join(dir, 'components', 'label.ts'), `export const label = (n: number) => 'count ' + n\n`)
	return dir
}

type Proc = ReturnType<typeof Bun.spawn>
interface Running { proc: Proc; port: number; token: string; base: string }

async function readFirstLine(proc: Proc, timeoutMs = 60000): Promise<string> {
	const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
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

async function start(cwd: string, env: Record<string, string> = {}): Promise<Running> {
	const proc = Bun.spawn(['bun', 'run', CLI, 'workbench'], { cwd, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', env: { ...process.env, XDG_CACHE_HOME: cacheHome, ...env } })
	const info = JSON.parse(await readFirstLine(proc))
	return { proc, port: info.port, token: info.token, base: `http://127.0.0.1:${info.port}` }
}

const api = (wb: Running) => {
	const headers = { Authorization: `Bearer ${wb.token}`, 'content-type': 'application/json' }
	return {
		get: (path: string) => fetch(wb.base + path, { headers }),
		post: (path: string, body: any = {}) => fetch(wb.base + path, { method: 'POST', headers, body: JSON.stringify(body) }),
	}
}

/** A stand-in for the canvas page: it answers evals with what it was sent. */
async function fakePage(wb: Running, id: string, key: string, fresh = true) {
	const got: any[] = []
	const ws = new WebSocket(`ws://127.0.0.1:${wb.port}/canvas/${id}/link?key=${key}`)
	await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error('link refused')) })
	ws.onmessage = (e) => {
		const msg = JSON.parse(String(e.data))
		got.push(msg)
		if (msg.type === 'eval') {
			const failing = msg.code.includes('boom')
			ws.send(JSON.stringify(failing
				? { type: 'result', requestId: msg.requestId, ok: false, error: 'boom', logs: [] }
				: { type: 'result', requestId: msg.requestId, ok: true, value: msg.code, kind: 'string', logs: ['log: hi'] }))
		}
		if (msg.type === 'snapshot') ws.send(JSON.stringify({ type: 'snapshot', requestId: msg.requestId, dataUrl: 'data:image/png;base64,AAAA', width: 2, height: 2 }))
	}
	ws.send(JSON.stringify({ type: 'hello', width: 640, height: 480, fresh }))
	return { ws, got }
}

describe('canvas helpers', () => {
	it('locks scripts to the host and unpkg', () => {
		const csp = canvasCsp()
		expect(csp).toContain(`default-src 'none'`)
		expect(csp).toMatch(/script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' https:\/\/unpkg\.com(;|$)/)
		expect(csp).toContain('connect-src')
		expect(csp).toContain('http://127.0.0.1:*')
		expect(csp).toContain('https://*.ts.net')
		expect(csp.split('; ').find((d) => d.startsWith('script-src'))).not.toContain('unsafe-inline')
	})

	it('makes ids from titles', () => {
		expect(canvasSlug('My Sales Chart!')).toBe('my-sales-chart')
		expect(canvasSlug('')).toBe('')
	})

	it('opens no route that writes', () => {
		for (const path of ['/eval', '/console', '/file', '/files', '/docs/save', '/chat/send', '/helper/features/fs/call']) {
			expect(CANVAS_READ_ROUTES.some((r) => r.test(path))).toBe(false)
		}
		expect(CANVAS_READ_ROUTES.some((r) => r.test('/registries'))).toBe(true)
	})
})

describe('canvas theme and stage', () => {
	it('loads the desktop kit, so the page follows the app theme', () => {
		const html = canvasHtml('c', 'C', 'k')
		expect(html).toContain('/_luca/desktop/kit.css')
		expect(html).toContain('/_luca/desktop/kit.js')
		expect(html).toContain('class="al-page"')
	})

	it('takes only --al-* tokens with short string values', () => {
		const t = parseCanvasTheme({ scheme: 'dark', name: 'new-moon', vars: { '--al-accent': '#5b8cff', color: 'red', '--al-x': 3, '--al-long': 'x'.repeat(500) } })
		expect(t).toEqual({ scheme: 'dark', name: 'new-moon', vars: { '--al-accent': '#5b8cff' } })
		expect(parseCanvasTheme({ vars: {} })).toBeUndefined()
		expect(parseCanvasTheme({ scheme: 'sepia', vars: { '--al-text': '#111' } })!.scheme).toBeNull()
	})

	it('hides the canvas note from the transcript, not from the model', () => {
		const note = canvasNote(['Canvas "a" (id a) is now 10×10 CSS px.'])!
		expect(canvasNote([])).toBeNull()
		expect(stripCanvasNote(`${note}\n\nhello`)).toBe('hello')
		expect(stripCanvasNote('hello')).toBe('hello')
		expect(messagesView([{ role: 'user', content: `${note}\n\nmake it blue` }])[0]!.text).toBe('make it blue')
	})

	it('strips the canvas note when another block comes before it', () => {
		const note = canvasNote(['Canvas "a" (id a) is now 10×10 CSS px.'])!
		const recalled = '<recalled-memories>\n- [1] facts: likes blue\n</recalled-memories>'
		// memory's beforeAsk interceptor prepends its block in front of the note
		expect(stripCanvasNote(`${recalled}\n\n${note}\n\nmake it blue`)).toBe(`${recalled}\n\nmake it blue`)
		expect(messagesView([{ role: 'user', content: `${recalled}\n\n${note}\n\nhi` }])[0]!.text).toBe(`${recalled}\n\nhi`)
		// a note with nothing after it
		expect(stripCanvasNote(note)).toBe('')
	})

	it('leaves a user message that only mentions the tag alone', () => {
		const text = 'what does <canvas-update> mean?'
		expect(stripCanvasNote(text)).toBe(text)
	})

	it('tells a chat what changed since it last heard, once', async () => {
		const canvases = hostInTemp()
		const { handlers } = canvases.toTools({ chat: 'conv1' })
		// A stand-in page link: it answers evals and says hello with a size and a theme.
		let onMessage: (raw: string) => void = () => {}
		const ws: any = {
			readyState: 1,
			on: (ev: string, fn: any) => { if (ev === 'message') onMessage = fn },
			send: (raw: string) => { const m = JSON.parse(raw); if (m.type === 'eval') onMessage(JSON.stringify({ type: 'result', requestId: m.requestId, ok: true, value: 1 })) },
			close: () => {},
		}
		canvases.create({ id: 'sales', title: 'Sales', open: false })
		canvases.attachLink('sales', ws)
		onMessage(JSON.stringify({ type: 'hello', width: 640, height: 480, fresh: false, theme: { scheme: 'light', name: 'default', vars: { '--al-accent': '#3a7bd5' } } }))
		await Bun.sleep(10)

		const first: any = await handlers.canvasEval({ id: 'sales', code: '1' })
		expect(first.stage).toEqual({ width: 640, height: 480, scheme: 'light', theme: 'default' })
		expect(first.tokens).toEqual({ '--al-accent': '#3a7bd5' })
		const second: any = await handlers.canvasEval({ id: 'sales', code: '2' })
		expect(second.tokens).toBeUndefined()
		expect(canvases.turnNote('conv1')).toBeNull()

		onMessage(JSON.stringify({ type: 'size', width: 820, height: 540 }))
		onMessage(JSON.stringify({ type: 'theme', scheme: 'dark', name: 'new-moon', vars: { '--al-accent': '#9b7bff' } }))
		const note = canvases.turnNote('conv1')!
		expect(note).toContain('is now 820×540 CSS px (was 640×480)')
		expect(note).toContain('has the theme new-moon (dark)')
		expect(note).toContain('Tokens: --al-accent #9b7bff')
		expect(canvases.turnNote('conv1')).toBeNull()
		// Another chat never used the canvas: it hears nothing.
		expect(canvases.turnNote('conv2')).toBeNull()
		expect(canvases.get('sales')!.theme).toBe('new-moon')
	})

	it('gives each tile a desktopCanvas with live state and events', async () => {
		const canvases = hostInTemp()
		canvases.create({ id: 'board', title: 'Board', open: false })
		const tile = canvases.canvas('board')!
		expect(tile).toBeInstanceOf(DesktopCanvas)
		expect(tile.state.get('title')).toBe('Board')
		expect(tile.state.get('open')).toBe(false)
		expect(canvases.state.get('canvases')).toEqual(['board'])

		const seen: any[] = []
		tile.on('pageEvent', (name: string, data: unknown) => seen.push(['tile', name, data]))
		canvases.on('pageEvent', (id: string, name: string, data: unknown) => seen.push(['host', id, name, data]))
		let ready = 0
		canvases.on('pageReady', () => { ready++ })

		const page = linkStub(canvases, 'board')
		page.say({ type: 'hello', width: 300, height: 200, fresh: false })
		await Bun.sleep(10)
		expect(tile.state.get('open')).toBe(true)
		expect(tile.state.get('width')).toBe(300)
		expect(ready).toBe(1)
		page.say({ type: 'event', name: 'clicked', data: { x: 1 } })
		expect(seen).toEqual([['tile', 'clicked', { x: 1 }], ['host', 'board', 'clicked', { x: 1 }]])

		expect((await tile.eval('1')).ok).toBe(true)
		expect(tile.state.get('evals')).toBe(1)
		page.say({ type: 'size', width: 400, height: 250 })
		expect(tile.state.get('width')).toBe(400)

		expect(canvases.remove('board')).toBe(true)
		expect(canvases.canvas('board')).toBeUndefined()
		expect(canvases.state.get('canvases')).toEqual([])
	})

	it('adds the canvas note to the chat assistant turns through beforeAsk', async () => {
		const canvases = hostInTemp()
		const bundle = canvases.toTools({ chat: 'conv1' })
		expect(typeof bundle.setup).toBe('function')
		expect(canvases.toTools().setup).toBeUndefined()
		const interceptors: any[] = []
		bundle.setup!({ intercept: (point: string, fn: any) => interceptors.push([point, fn]) } as any)
		expect(interceptors.map((i) => i[0])).toEqual(['beforeAsk'])
		const run = async (question: any) => {
			const ctx = { question }
			await interceptors[0][1](ctx, async () => {})
			return ctx.question
		}

		canvases.create({ id: 'sales', title: 'Sales', open: false })
		const page = linkStub(canvases, 'sales')
		page.say({ type: 'hello', width: 640, height: 480, fresh: false })
		await Bun.sleep(10)
		await bundle.handlers.canvasEval({ id: 'sales', code: '1' })
		expect(await run('hi')).toBe('hi')

		page.say({ type: 'size', width: 820, height: 540 })
		const asked = await run('make it bigger')
		expect(asked).toStartWith('<canvas-update>')
		expect(asked).toEndWith('\n\nmake it bigger')
		expect(stripCanvasNote(asked)).toBe('make it bigger')
		// told once; an image question passes through untouched
		page.say({ type: 'size', width: 900, height: 540 })
		const parts = [{ type: 'text', text: 'look' }]
		expect(await run(parts)).toBe(parts)
	})
})

describe('canvas allowDomains', () => {
	it('takes host names and rejects anything that could widen the lockdown', () => {
		const { domains, rejected } = canvasAllowDomains([
			'api.example.com', 'API.Example.com', '*.mapbox.com', ' tiles.stadia.io. ',
			'*', '*.com', 'https://evil.com', 'evil.com/path', 'evil.com:8443', '127.0.0.1', '10.0.0.1', 'localhost', 'a.localhost', 42,
		])
		expect(domains).toEqual(['api.example.com', '*.mapbox.com', 'tiles.stadia.io'])
		expect(rejected).toEqual(['*', '*.com', 'https://evil.com', 'evil.com/path', 'evil.com:8443', '127.0.0.1', '10.0.0.1', 'localhost', 'a.localhost', '42'])
		expect(canvasAllowDomains(undefined)).toEqual({ domains: [], rejected: [] })
		expect(canvasAllowDomains('one.example.com').domains).toEqual(['one.example.com'])
	})

	it('adds them to the page CSP as HTTPS only, and nothing when there are none', () => {
		expect(canvasCsp()).not.toContain('example.com')
		const csp = canvasCsp(['sha256-x'], ['api.example.com', '*.mapbox.com'])
		const connect = csp.split('; ').find((d) => d.startsWith('connect-src'))!
		expect(connect).toContain('https://api.example.com https://*.mapbox.com')
		expect(csp.split('; ').find((d) => d.startsWith('script-src'))).toContain('https://*.mapbox.com')
		expect(csp).not.toContain('http://api.example.com')
		expect(csp).toContain(`default-src 'none'`)
	})

	it('gives Luca Desktop url-filter patterns that match the host and nothing near it', () => {
		// The same strings as CanvasTests.hostPatterns in apps/desktop: the two sides must not drift.
		expect(canvasDomainPatterns(['api.example.com', '*.mapbox.com'])).toEqual(['^https://api\\.example\\.com[:/]', '^https://[^/:]*\\.mapbox\\.com[:/]'])
		const [exact, wild] = canvasDomainPatterns(['api.example.com', '*.mapbox.com']).map((p) => new RegExp(p))
		expect(exact!.test('https://api.example.com/v1')).toBe(true)
		expect(exact!.test('https://api.example.com:8443/')).toBe(true)
		expect(exact!.test('http://api.example.com/')).toBe(false)
		expect(exact!.test('https://api.example.com.evil.net/')).toBe(false)
		expect(exact!.test('https://apixexample.com/')).toBe(false)
		expect(wild!.test('https://a.tiles.mapbox.com/x.png')).toBe(true)
		expect(wild!.test('https://mapbox.com/')).toBe(false)
		expect(wild!.test('https://evilmapbox.com/')).toBe(false)
		expect(wild!.test('https://mapbox.com.evil.net/')).toBe(false)
	})

	it('takes a chat assistant config and gives it to the canvases that chat opens', async () => {
		const host = hostInTemp()
		const bundle = host.toTools({ chat: 'conv1' })
		const assistant: any = { name: 'maps', config: { canvas: { allowDomains: ['*.mapbox.com', 'https://nope.com'] } }, intercept: () => {} }
		const errors: string[] = []
		const original = console.error
		console.error = (...a: any[]) => { errors.push(a.join(' ')) }
		try { bundle.setup!(assistant) } finally { console.error = original }
		expect(errors.join('\n')).toContain('https://nope.com')

		host.create({ id: 'map', title: 'Map', open: false, chat: 'conv1' })
		host.create({ id: 'plain', title: 'Plain', open: false })
		const view = host.get('map')!
		expect(view.allowDomains).toEqual(['*.mapbox.com'])
		expect(view.allowPatterns).toHaveLength(1)
		expect(host.canvas('map')!.state.get('allowDomains')).toEqual(['*.mapbox.com'])
		expect(host.get('plain')!.allowDomains).toEqual([])

		// a person edits the config: the chat's own canvas follows, others keep theirs
		assistant.config.canvas.allowDomains = []
		host.toTools({ chat: 'conv1' }).setup!(assistant)
		expect(host.get('map')!.allowDomains).toEqual([])
	})

	it('serves the page with the allowed domains in its CSP', async () => {
		const host = hostInTemp()
		host.toTools({ chat: 'c' }).setup!({ config: { canvas: { allowDomains: ['api.example.com'] } } })
		const made = host.create({ id: 'p', title: 'P', open: false, chat: 'c' }).body.canvas
		const key = new URL(made.url).searchParams.get('key')!
		let headers: Record<string, string> = {}
		const res: any = { writeHead: (_s: number, h: Record<string, string>) => { headers = h }, end: () => {} }
		host.servePage({ method: 'GET', headers: {} } as any, res, new URL(`http://x/canvas/p/?key=${key}`))
		expect(headers['content-security-policy']).toContain('connect-src')
		expect(headers['content-security-policy']).toContain('https://api.example.com')
	})
})

/** A canvas host whose saved canvases go to a temp folder, not the real cache. */
function hostInTemp(): CanvasHost {
	const dir = mkdtempSync(join(base, 'luca-canvas-host-'))
	tempDirs.push(dir)
	const container = new NodeContainer({ cwd: dir })
	const host = (container.feature('canvasHost') as CanvasHost).configure({ lucaVersion: '0', port: () => 1 })
	Object.defineProperty(host, 'storeDir', { get: () => join(dir, 'store') })
	return host
}

/** A stand-in page link: it answers evals with ok, and `say` sends a page message. */
function linkStub(host: CanvasHost, id: string) {
	let onMessage: (raw: string) => void = () => {}
	const ws: any = {
		readyState: 1,
		on: (ev: string, fn: any) => { if (ev === 'message') onMessage = fn },
		send: (raw: string) => { const m = JSON.parse(raw); if (m.type === 'eval') onMessage(JSON.stringify({ type: 'result', requestId: m.requestId, ok: true, value: 1 })) },
		close: () => {},
	}
	host.attachLink(id, ws)
	return { say: (msg: any) => onMessage(JSON.stringify(msg)) }
}

// A PNG's first bytes are not valid UTF-8: a cache that reads tiles as text would damage them.
const TILE_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28])

describe('map tiles', () => {
	it('reads a tile path, and nothing else', () => {
		expect(parseTilePath(['openstreetmap', '3', '1', '2.png'])).toEqual({ source: 'openstreetmap', z: 3, x: 1, y: 2 })
		expect(parseTilePath(['openstreetmap', '0', '0', '0.png'])).toEqual({ source: 'openstreetmap', z: 0, x: 0, y: 0 })
		// A source that is not in the table, so the host is never a proxy to any address.
		expect(parseTilePath(['evil.example', '3', '1', '2.png'])).toBeUndefined()
		expect(parseTilePath(['constructor', '3', '1', '2.png'])).toBeUndefined()
		// Out of range for the zoom, past the source's last zoom, or not a number.
		expect(parseTilePath(['openstreetmap', '3', '8', '2.png'])).toBeUndefined()
		expect(parseTilePath(['openstreetmap', '3', '1', '8.png'])).toBeUndefined()
		expect(parseTilePath(['openstreetmap', '20', '1', '2.png'])).toBeUndefined()
		expect(parseTilePath(['openstreetmap', '3', '-1', '2.png'])).toBeUndefined()
		expect(parseTilePath(['openstreetmap', '3', '1', '2.jpg'])).toBeUndefined()
		expect(parseTilePath(['openstreetmap', '3', '1'])).toBeUndefined()
		expect(tileUrl('https://t.example/{z}/{x}/{y}.png', 3, 1, 2)).toBe('https://t.example/3/1/2.png')
	})

	it('tells the page a source\'s attribution, never its address', () => {
		const forPage = tileSourcesForPage()
		expect(forPage.openstreetmap!.attribution).toContain('OpenStreetMap')
		expect(JSON.stringify(forPage)).not.toContain('http')
	})

	it('fetches a tile once, keeps it byte for byte, and names the cache folder after the source', async () => {
		const container = new NodeContainer()
		const cacheRoot = mkdtempSync(join(base, 'luca-map-tiles-'))
		tempDirs.push(cacheRoot)
		const asked: Array<{ url: string; agent: string }> = []
		const fetcher = async (url: string, init: any) => {
			asked.push({ url, agent: init.headers['user-agent'] })
			await Bun.sleep(20)
			return new Response(TILE_BYTES, { headers: { 'content-type': 'image/png' } })
		}
		const tiles = new MapTiles(container, { lucaVersion: '1.2.3', cacheRoot, fetch: fetcher as any })
		expect(tiles.cacheDir('openstreetmap')).toBe(join(cacheRoot, 'openstreetmap'))

		// Two requests for one tile at the same time make one fetch.
		const [a, b] = await Promise.all([tiles.get({ source: 'openstreetmap', z: 3, x: 1, y: 2 }), tiles.get({ source: 'openstreetmap', z: 3, x: 1, y: 2 })])
		expect(a.status).toBe(200)
		expect(Buffer.compare(a.body as Buffer, TILE_BYTES)).toBe(0)
		expect(Buffer.compare(b.body as Buffer, TILE_BYTES)).toBe(0)
		expect(asked).toHaveLength(1)
		expect(asked[0]!.url).toBe(tileUrl(TILE_SOURCES.openstreetmap!.url, 3, 1, 2))
		expect(asked[0]!.agent).toContain('luca-workbench/1.2.3')

		// A new MapTiles (a host restart, another project) reads the same folder and asks nobody.
		const later = new MapTiles(container, { lucaVersion: '1.2.3', cacheRoot, fetch: (async () => { throw new Error('must not fetch') }) as any })
		const kept = await later.get({ source: 'openstreetmap', z: 3, x: 1, y: 2 })
		expect(kept.cached).toBe(true)
		expect(Buffer.compare(kept.body as Buffer, TILE_BYTES)).toBe(0)
	})

	it('keeps nothing when the source fails', async () => {
		const container = new NodeContainer()
		const cacheRoot = mkdtempSync(join(base, 'luca-map-tiles-'))
		tempDirs.push(cacheRoot)
		let answer: () => Response = () => new Response('down', { status: 503 })
		let calls = 0
		const tiles = new MapTiles(container, { lucaVersion: '0', cacheRoot, fetch: (async () => { calls++; return answer() }) as any })
		const want = { source: 'openstreetmap', z: 2, x: 1, y: 1 }
		expect((await tiles.get(want)).status).toBe(502)
		answer = () => new Response('<html>blocked</html>', { headers: { 'content-type': 'text/html' } })
		expect((await tiles.get(want)).status).toBe(502)
		answer = () => new Response('gone', { status: 404 })
		expect((await tiles.get(want)).status).toBe(404)
		answer = () => { throw new Error('offline') }
		const offline = await tiles.get(want)
		expect(offline.status).toBe(502)
		expect(String(offline.body)).toContain('offline')
		// Every one of those asked again: a failure was never kept.
		expect(calls).toBe(4)
		answer = () => new Response(TILE_BYTES, { headers: { 'content-type': 'image/png' } })
		expect((await tiles.get(want)).status).toBe(200)
		expect((await tiles.get({ source: 'nowhere', z: 2, x: 1, y: 1 })).status).toBe(404)
	})
})

describe('workbench canvases', () => {
	let wb: Running
	let project: string
	let tileServer: ReturnType<typeof Bun.serve>
	const tileHits: string[] = []

	beforeAll(async () => {
		// A stand-in tile server: the host must never ask a real one in a test.
		tileServer = Bun.serve({
			port: 0,
			hostname: '127.0.0.1',
			fetch(req) {
				tileHits.push(new URL(req.url).pathname)
				return new Response(TILE_BYTES, { headers: { 'content-type': 'image/png' } })
			},
		})
		project = makeProject()
		wb = await start(project, { LUCA_WORKBENCH_TILE_URL: `http://127.0.0.1:${tileServer.port}/{z}/{x}/{y}.png` })
	}, 90_000)

	afterAll(() => {
		try { wb?.proc.kill() } catch {}
		try { tileServer?.stop(true) } catch {}
		for (const d of tempDirs) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
	})

	let id = ''
	let key = ''

	it('creates a canvas and asks the desktop to open it', async () => {
		const frames: any[] = []
		const ws = new WebSocket(`ws://127.0.0.1:${wb.port}/ws?token=${wb.token}`)
		await new Promise<void>((resolve) => { ws.onmessage = (e) => { const f = JSON.parse(String(e.data)); if (f.type === 'hello') resolve(); else frames.push(f) } })
		const answer = await (await api(wb).post('/canvases', { title: 'Sales Chart' })).json()
		expect(answer.ok).toBe(true)
		expect(answer.created).toBe(true)
		id = answer.canvas.id
		expect(id).toBe('sales-chart')
		key = new URL(answer.canvas.url).searchParams.get('key')!
		expect(key).toMatch(/^[a-f0-9]{32}$/)
		await Bun.sleep(100)
		expect(frames.some((f) => f.type === 'canvas-open' && f.id === id)).toBe(true)
		ws.close()

		const again = await (await api(wb).post('/canvases', { title: 'Sales Chart' })).json()
		expect(again.canvas.id).toBe('sales-chart-2')
	})

	it('serves the page with its key and a CSP, and refuses it without', async () => {
		const page = await fetch(`${wb.base}/canvas/${id}/?key=${key}`)
		expect(page.status).toBe(200)
		expect(page.headers.get('content-security-policy')).toContain("script-src 'self'")
		const html = await page.text()
		expect(html).toContain(`/canvas/${id}/boot.js?key=${key}`)
		expect((await fetch(`${wb.base}/canvas/${id}/`)).status).toBe(401)
		expect((await fetch(`${wb.base}/canvas/${id}/?key=${'0'.repeat(32)}`)).status).toBe(401)
		// The host's token does not open a page either: a page never needs it.
		expect((await fetch(`${wb.base}/canvas/${id}/?token=${wb.token}`)).status).toBe(401)
		const boot = await fetch(`${wb.base}/canvas/${id}/boot.js?key=${key}`)
		expect(boot.headers.get('content-type')).toContain('javascript')
		const runtime = await fetch(`${wb.base}/canvas/runtime/luca.mjs?key=${key}`, { redirect: 'manual' })
		expect([200, 302]).toContain(runtime.status)
	})

	it('puts an import map in the page and lets it run by its CSP hash', async () => {
		const page = await fetch(`${wb.base}/canvas/${id}/?key=${key}`)
		const html = await page.text()
		const text = /<script type="importmap">([^<]*)<\/script>/.exec(html)?.[1]
		expect(text).toBeTruthy()
		const map = JSON.parse(text!)
		expect(map.imports['react']).toMatch(/react\.mjs$/)
		expect(map.imports['@project/']).toBe(`/canvas/_components/${key}/`)
		const digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text!))).toString('base64')
		expect(page.headers.get('content-security-policy')).toContain(`'sha256-${digest}'`)
	})

	it('bundles a project component with React left to the page', async () => {
		expect((await fetch(`${wb.base}/canvas/_components/${'0'.repeat(32)}/Board`)).status).toBe(401)
		expect((await fetch(`${wb.base}/canvas/_components/${key}/Nope`)).status).toBe(404)
		const res = await fetch(`${wb.base}/canvas/_components/${key}/Board`)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toContain('javascript')
		const code = await res.text()
		// Its own files are bundled in; React and luca/react stay imports for the import map.
		expect(code).toContain('count ')
		expect(code).toMatch(/from\s*["']react["']/)
		expect(code).toMatch(/from\s*["']luca\/react["']/)
		expect(code).not.toContain('__CLIENT_INTERNALS_DO_NOT_USE')
	})

	it('serves the vendored React without a key, and only .mjs files', async () => {
		const vendored = existsSync(join(LUCA_ROOT, 'dist', 'canvas-vendor', 'react.mjs'))
		const res = await fetch(`${wb.base}/canvas/_vendor/react.mjs`)
		expect(res.status).toBe(vendored ? 200 : 404)
		if (vendored) expect(await res.text()).toContain('useState')
		expect((await fetch(`${wb.base}/canvas/_vendor/..%2Fbrowser.mjs`)).status).toBe(404)
	})

	it('passes map tiles to a page with a canvas key, from its disk cache the second time', async () => {
		const tile = `${wb.base}/canvas/tiles/openstreetmap/3/1/2.png`
		expect((await fetch(tile)).status).toBe(401)
		expect((await fetch(`${tile}?key=${'0'.repeat(32)}`)).status).toBe(401)
		expect((await fetch(`${tile}?token=${wb.token}`)).status).toBe(401)

		const first = await fetch(`${tile}?key=${key}`)
		expect(first.status).toBe(200)
		expect(first.headers.get('content-type')).toBe('image/png')
		expect(first.headers.get('cache-control')).toContain('max-age')
		expect(Buffer.compare(Buffer.from(await first.arrayBuffer()), TILE_BYTES)).toBe(0)
		const second = await fetch(`${tile}?key=${key}`)
		expect(Buffer.compare(Buffer.from(await second.arrayBuffer()), TILE_BYTES)).toBe(0)
		expect(tileHits).toEqual(['/3/1/2.png'])
		// The folder says whose tiles it holds.
		expect(existsSync(join(cacheHome, 'luca', 'map-tiles', 'openstreetmap'))).toBe(true)

		// Not a tile, or not a source the host knows: nothing is fetched.
		expect((await fetch(`${wb.base}/canvas/tiles/openstreetmap/3/9/2.png?key=${key}`)).status).toBe(404)
		expect((await fetch(`${wb.base}/canvas/tiles/elsewhere/3/1/2.png?key=${key}`)).status).toBe(404)
		expect(tileHits).toHaveLength(1)

		// The page gets the address with its key in it.
		const boot = await (await fetch(`${wb.base}/canvas/${id}/boot.js?key=${key}`)).text()
		expect(boot).toContain('window.mapTiles')
		expect(boot).toContain('/canvas/tiles/')
		expect(boot).not.toContain('tile.openstreetmap.org')
	})

	it('serves the Luca Desktop kit to anyone on loopback, with no token or key', async () => {
		const css = await fetch(`${wb.base}/_luca/desktop/kit.css`)
		expect(css.status).toBe(200)
		expect(css.headers.get('content-type')).toContain('text/css')
		expect(await css.text()).toContain('--al-ground')
		const js = await fetch(`${wb.base}/_luca/desktop/kit.js`)
		expect(await js.text()).toContain('window.lucaDesktop')
		// A canvas page may load it under its own CSP: same origin, no inline script.
		expect(canvasCsp()).toContain("script-src 'self'")
	})

	it('lets a canvas key read, and nothing more', async () => {
		const h = { 'x-canvas-key': key }
		expect((await fetch(`${wb.base}/registries`, { headers: h })).status).toBe(200)
		expect((await fetch(`${wb.base}/project`, { headers: h })).status).toBe(200)
		expect((await fetch(`${wb.base}/eval`, { method: 'POST', headers: h, body: '{"code":"1"}' })).status).toBe(401)
		expect((await fetch(`${wb.base}/files`, { headers: h })).status).toBe(401)
		expect((await fetch(`${wb.base}/canvases`, { headers: h })).status).toBe(401)
		const ws = new WebSocket(`ws://127.0.0.1:${wb.port}/ws?key=${key}`)
		const closed = await new Promise<boolean>((resolve) => { ws.onopen = () => resolve(false); ws.onerror = () => resolve(true); ws.onclose = () => resolve(true) })
		expect(closed).toBe(true)
	})

	it('runs code in the page and saves what worked', async () => {
		const page = await fakePage(wb, id, key)
		const ok = await (await api(wb).post(`/canvases/${id}/eval`, { code: 'const n: number = 1; return n' })).json()
		expect(ok.ok).toBe(true)
		// TypeScript reaches the page as JavaScript.
		expect(String(ok.value)).not.toContain(': number')
		expect(ok.logs).toEqual(['log: hi'])
		const bad = await (await api(wb).post(`/canvases/${id}/eval`, { code: 'boom()' })).json()
		expect(bad.ok).toBe(false)
		expect(bad.error).toBe('boom')
		const quiet = await (await api(wb).post(`/canvases/${id}/eval`, { code: '"question"', keep: false })).json()
		expect(quiet.ok).toBe(true)
		const view = await (await api(wb).get(`/canvases/${id}`)).json()
		expect(view.open).toBe(true)
		expect(view.width).toBe(640)
		expect(view.evals).toBe(1)
		page.ws.close()
	})

	it('replays saved code when the page loads again, not when it only reconnects', async () => {
		const reloaded = await fakePage(wb, id, key, true)
		await Bun.sleep(200)
		expect(reloaded.got.filter((m) => m.type === 'eval').length).toBe(1)
		reloaded.ws.close()
		const reconnected = await fakePage(wb, id, key, false)
		await Bun.sleep(200)
		expect(reconnected.got.filter((m) => m.type === 'eval').length).toBe(0)
		reconnected.ws.close()
	})

	it('takes a snapshot from the desktop, else from the page', async () => {
		const page = await fakePage(wb, id, key, false)
		// A desktop that answers.
		const desk = new WebSocket(`ws://127.0.0.1:${wb.port}/ws?token=${wb.token}`)
		desk.onmessage = async (e) => {
			const f = JSON.parse(String(e.data))
			if (f.type === 'canvas-snapshot') await api(wb).post(`/canvases/${f.id}/snapshot`, { requestId: f.requestId, png: 'BBBB', width: 10, height: 10 })
		}
		await new Promise((r) => { desk.onopen = r })
		const shot = await (await api(wb).post(`/canvases/${id}/shot`)).json()
		expect(shot.ok).toBe(true)
		expect(shot.source).toBe('desktop')
		expect(shot.dataUrl).toBe('data:image/png;base64,BBBB')
		desk.close()
		const fallback = await (await api(wb).post(`/canvases/${id}/shot`)).json()
		expect(fallback.source).toBe('page')
		page.ws.close()
	}, 20_000)

	it('keeps page events for the assistant', async () => {
		const page = await fakePage(wb, id, key, false)
		page.ws.send(JSON.stringify({ type: 'event', name: 'clicked', data: { x: 1 } }))
		await Bun.sleep(100)
		const ev = await (await api(wb).get(`/canvases/${id}/events`)).json()
		expect(ev.events.at(-1).name).toBe('clicked')
		expect(ev.events.at(-1).data).toEqual({ x: 1 })
		page.ws.close()
	})

	it('gives chat assistants the canvas tools', async () => {
		const open = await (await api(wb).post('/chat/open', { assistant: 'helper' })).json()
		expect(open.ok).toBe(true)
		for (const t of ['createCanvas', 'canvasEval', 'canvasSnapshot', 'canvasEvents', 'listCanvases', 'resetCanvas', 'replaceCanvas']) expect(open.tools).toContain(t)
	})

	it('replaces the contents of one canvas with another, in place', async () => {
		const make = async (title: string) => (await (await api(wb).post('/canvases', { title, open: false })).json()).canvas
		const post = async (path: string, body: any) => (await api(wb).post(path, body)).json()
		const a = await make('Target'), b = await make('Source')
		const keyOf = (c: any) => new URL(c.url).searchParams.get('key')!
		const evals = (p: any) => p.got.filter((m: any) => m.type === 'eval').map((m: any) => m.code.trim().replace(/;$/, ''))
		const pageA = await fakePage(wb, a.id, keyOf(a))
		await post(`/canvases/${a.id}/eval`, { code: '"old"' })

		// Nothing saved, itself, no such canvas: refused, and the target keeps what it has.
		for (const from of [b.id, a.id, 'nope']) expect((await post(`/canvases/${a.id}/replace`, { from })).ok).toBe(false)
		expect((await (await api(wb).get(`/canvases/${a.id}`)).json()).evals).toBe(1)

		const pageB = await fakePage(wb, b.id, keyOf(b))
		await post(`/canvases/${b.id}/eval`, { code: '"one"' })
		await post(`/canvases/${b.id}/eval`, { code: '"two"' })

		const pending = post(`/canvases/${a.id}/replace`, { from: b.id })
		for (let i = 0; i < 100 && !pageA.got.some((m) => m.type === 'reload'); i++) await Bun.sleep(20)
		expect(pageA.got.some((m) => m.type === 'reload')).toBe(true)
		// It lost the link instead of reloading: the old drawing is sent to reload again.
		pageA.ws.close()
		const stale = await fakePage(wb, a.id, keyOf(a), false)
		for (let i = 0; i < 100 && !stale.got.some((m) => m.type === 'reload'); i++) await Bun.sleep(20)
		expect(stale.got.some((m) => m.type === 'reload')).toBe(true)
		stale.ws.close()

		const fresh = await fakePage(wb, a.id, keyOf(a))
		const done = await pending
		expect(done).toMatchObject({ ok: true, ready: true })
		expect(done.errors).toBeUndefined()
		expect(done.canvas).toMatchObject({ id: a.id, title: 'Source', evals: 2, url: a.url })
		expect(evals(fresh).map((c: string) => c.replace(/["'()]/g, ''))).toEqual(['one', 'two'])

		// The copy is its own: drawing on the target leaves the source alone.
		await post(`/canvases/${a.id}/eval`, { code: '"three"' })
		expect((await (await api(wb).get(`/canvases/${a.id}`)).json()).evals).toBe(3)
		expect((await (await api(wb).get(`/canvases/${b.id}`)).json()).evals).toBe(2)
		expect(pageB.got.some((m) => m.type === 'reload')).toBe(false)
		fresh.ws.close()
		pageB.ws.close()
	}, 30_000)

	it('keeps canvases across a host restart', async () => {
		wb.proc.kill()
		await wb.proc.exited
		wb = await start(project)
		const list = await (await api(wb).get('/canvases')).json()
		const saved = list.canvases.find((c: any) => c.id === id)
		expect(saved.evals).toBe(1)
		expect(new URL(saved.url).searchParams.get('key')).toBe(key)
	}, 90_000)
})
