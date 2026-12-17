/**
 * Canvases for the workbench: a blank page an assistant draws on.
 *
 * A canvas is a page the host serves at `/canvas/<id>/`. It loads the Luca
 * web runtime (`dist/browser.mjs`, else the same version from unpkg) and
 * links back to the host over `/canvas/<id>/link`. The host sends code to
 * eval; the page answers with the result. The page can never eval in the
 * host: it can only answer, report events, and read a short list of the
 * host's read-only routes.
 *
 * Each canvas has its own key. The key opens the canvas page, its link and
 * the read-only routes. It never opens the host's own token routes.
 *
 * The page is locked down with a CSP header: scripts come from the host
 * itself and from unpkg only, and it connects only to loopback, `*.ts.net`
 * and unpkg. Luca Desktop adds a content rule list on top. A public map tile
 * server is out of reach for that reason, so the host passes tiles on at
 * `/canvas/tiles/...` (`map-tiles.ts`).
 *
 * Code that ran without an error is kept (in the cache folder), so a page
 * that reloads, or a canvas that opens again after a restart, draws the same.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebSocket } from 'ws'
import { z } from 'zod'
import { findWebBundle } from '../web/runtime-bundle.js'
import { MapTiles, parseTilePath, tileSourcesForPage, DEFAULT_TILE_SOURCE } from './map-tiles.js'
import {
	canvasCodeToJs, canvasImportMap, componentFile, findCanvasVendorDir, importMapScript, listComponents, vendorFile,
	COMPONENT_EXTERNALS, VENDOR_ROUTE, type CanvasComponent,
} from './canvas-react.js'
import { BAKE_FILTERS_JS } from './canvas-bake.js'
import { Feature } from '../node/feature.js'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../schemas/base.js'
import type { ToolsBundle } from '../helper.js'

declare module 'luca/feature' {
	interface AvailableFeatures {
		canvasHost: typeof CanvasHost
		desktopCanvas: typeof DesktopCanvas
	}
}

type Broadcast = (frame: Record<string, unknown>) => void

/** Routes the canvas key opens, GET only. All of them are read-only. */
export const CANVAS_READ_ROUTES: RegExp[] = [
	/^\/project$/,
	/^\/registries$/,
	/^\/registry\/[^/]+$/,
	/^\/helper\/[^/]+\/[^/]+$/,
	/^\/docs$/,
	/^\/docs\/models$/,
	/^\/docs\/item$/,
	/^\/servers$/,
	/^\/endpoints$/,
	/^\/serve$/,
]

/** Hosts a canvas may reach, beside its own origin. */
const LOOPBACK = ['http://127.0.0.1:*', 'ws://127.0.0.1:*', 'http://localhost:*', 'ws://localhost:*']
// CSP matches host names only, so Tailscale is reachable by MagicDNS name, not by 100.x address.
const TAILNET = ['http://*.ts.net:*', 'https://*.ts.net', 'ws://*.ts.net:*', 'wss://*.ts.net']
const UNPKG = 'https://unpkg.com'

// A host name, optionally `*.` for its subdomains. No scheme, port, path, IP or bare `*`.
const DOMAIN_PATTERN = /^(\*\.)?(?=[a-z0-9-]{1,63}\.)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/
const MAX_ALLOW_DOMAINS = 50

/**
 * The domains an assistant's config lets its canvases reach
 * (`config.canvas.allowDomains`), checked. Each is a host name like
 * `api.example.com`, or `*.example.com` for its subdomains (not the name
 * itself). Anything else is rejected and named: a scheme, port or path, an
 * IP address, `localhost`, or a bare `*`. Always HTTPS. Pure.
 */
export function canvasAllowDomains(raw: unknown): { domains: string[]; rejected: string[] } {
	const list = Array.isArray(raw) ? raw : raw == null ? [] : [raw]
	const domains: string[] = []
	const rejected: string[] = []
	for (const item of list) {
		const d = typeof item === 'string' ? item.trim().toLowerCase().replace(/\.$/, '') : ''
		if (d && DOMAIN_PATTERN.test(d) && !/\.localhost$/.test(d)) { if (!domains.includes(d)) domains.push(d) }
		else rejected.push(typeof item === 'string' ? item : JSON.stringify(item))
	}
	return { domains: domains.slice(0, MAX_ALLOW_DOMAINS), rejected: rejected.concat(domains.slice(MAX_ALLOW_DOMAINS)) }
}

/** CSP sources for allowed domains: `https://api.example.com`. Pure. */
export function canvasDomainSources(domains: string[]): string[] {
	return domains.map((d) => `https://${d}`)
}

/**
 * WebKit content-rule `url-filter` patterns for allowed domains, the ones
 * Luca Desktop adds to a tile's lockdown as they are. `*.example.com`
 * matches its subdomains only, as in CSP. Pure.
 */
export function canvasDomainPatterns(domains: string[]): string[] {
	return domains.map((d) => {
		const wild = d.startsWith('*.')
		const name = (wild ? d.slice(2) : d).replace(/[.\-]/g, (ch) => (ch === '.' ? '\\.' : ch))
		return wild ? `^https://[^/:]*\\.${name}[:/]` : `^https://${name}[:/]`
	})
}

/**
 * The Content-Security-Policy of a canvas page. `scriptHashes` lets one
 * inline script run: the page's import map, which can't be a file.
 * `allowDomains` are the extra HTTPS hosts the project allowed. Pure.
 */
export function canvasCsp(scriptHashes: string[] = [], allowDomains: string[] = []): string {
	const local = [...LOOPBACK, ...TAILNET].join(' ')
	const hashes = scriptHashes.length ? ' ' + scriptHashes.join(' ') : ''
	const extra = allowDomains.length ? ' ' + canvasDomainSources(allowDomains).join(' ') : ''
	return [
		`default-src 'none'`,
		`script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' ${UNPKG}${extra}${hashes}`,
		`style-src 'self' 'unsafe-inline' ${UNPKG}${extra}`,
		`img-src 'self' data: blob: ${UNPKG} ${local}${extra}`,
		`media-src 'self' data: blob: ${UNPKG} ${local}${extra}`,
		`font-src 'self' data: ${UNPKG}${extra}`,
		`connect-src 'self' ${UNPKG} ${local}${extra}`,
		`worker-src 'self' blob:`,
		`frame-src 'self' blob: data: ${local}${extra}`,
		`object-src 'none'`,
		`base-uri 'none'`,
		`form-action 'none'`,
	].join('; ')
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/
const MAX_LOG = 200
const MAX_EVENTS = 100
const MAX_CODE = 200_000
const EVAL_TIMEOUT_MS = 30_000
const CONNECT_WAIT_MS = 10_000
const DESKTOP_SNAPSHOT_WAIT_MS = 4_000

export type CanvasEvent = { seq: number; name: string; data: unknown; at: number }

/** The theme the page has: what Luca Desktop pushed, else the kit's defaults. */
export type CanvasTheme = { scheme: 'light' | 'dark' | null; name: string; vars: Record<string, string> }

/** What an assistant needs to lay a drawing out: the stage size and the theme's name. */
export type CanvasStage = { width: number | null; height: number | null; scheme: string | null; theme: string | null }

const MAX_THEME_VARS = 150

/** A `theme` message from the page, checked. Only `--al-*` names and short string values. Pure. */
export function parseCanvasTheme(msg: any): CanvasTheme | undefined {
	if (!msg || typeof msg !== 'object' || !msg.vars || typeof msg.vars !== 'object') return undefined
	const vars: Record<string, string> = {}
	let n = 0
	for (const [name, value] of Object.entries(msg.vars)) {
		if (!/^--al-[a-z0-9-]{1,40}$/.test(name) || typeof value !== 'string') continue
		const v = value.trim()
		if (!v || v.length > 120) continue
		vars[name] = v
		if (++n >= MAX_THEME_VARS) break
	}
	if (!n) return undefined
	const scheme = msg.scheme === 'dark' || msg.scheme === 'light' ? msg.scheme : null
	const name = typeof msg.name === 'string' && msg.name.trim() ? msg.name.trim().slice(0, 60) : 'default'
	return { scheme, name, vars }
}

/** Tokens as one sorted line, `--al-accent #5b8cff, --al-ground #0e1116`. Pure. */
export function canvasTokensText(vars: Record<string, string>): string {
	return Object.keys(vars).sort().map((k) => `${k} ${vars[k]}`).join(', ')
}

export const CANVAS_NOTE_OPEN = '<canvas-update>'
export const CANVAS_NOTE_CLOSE = '</canvas-update>'

/**
 * The note put before a user's message when a canvas of that chat changed
 * size or theme since the model last heard. Pure.
 */
export function canvasNote(lines: string[]): string | null {
	if (!lines.length) return null
	return [CANVAS_NOTE_OPEN, ...lines, CANVAS_NOTE_CLOSE].join('\n')
}

// A note on its own lines, as canvasNote() writes it, with the blank line after it.
const CANVAS_NOTE_BLOCK = new RegExp(`(^|\\n)${CANVAS_NOTE_OPEN}\\n[\\s\\S]*?\\n${CANVAS_NOTE_CLOSE}(?:\\n\\s*|$)`, 'g')

/**
 * A user message without the canvas note the host put in it. The note is
 * not always first: other beforeAsk interceptors (memory's recalled-memories
 * block) can put text in front of it. Pure.
 */
export function stripCanvasNote(text: string): string {
	if (typeof text !== 'string' || !text.includes(CANVAS_NOTE_OPEN)) return text
	return text.replace(CANVAS_NOTE_BLOCK, '$1')
}

type Pending = { resolve: (value: any) => void; timer: ReturnType<typeof setTimeout> }

/** @internal The host's live record of one canvas. */
export type CanvasRecord = {
	id: string
	title: string
	key: string
	createdAt: string
	/** Code that ran without an error, in order. Replayed when the page loads again. */
	log: string[]
	events: CanvasEvent[]
	seq: number
	ws?: WebSocket
	size?: { width: number; height: number }
	theme?: CanvasTheme
	/** Conversations that used this canvas: they hear when its size or theme changes. In memory only. */
	chats: Set<string>
	/** Resolves the waiters for the page's next link. */
	waiters: Array<() => void>
	pending: Map<string, Pending>
	/** The saved code changed under the page (reset, replace): what it shows is old until it loads fresh. */
	stale: boolean
	/** What failed the last time the saved code ran again. */
	replayErrors: string[]
	/** The page said hello and its replay is done: evals may go. */
	ready: boolean
	/** Extra HTTPS hosts this page may reach, from the config of the assistant whose chat opened it. */
	allowDomains: string[]
	/** The conversation that opened the canvas. Its assistant's config sets `allowDomains`. */
	openedBy?: string
}

export type CanvasView = {
	id: string
	title: string
	open: boolean
	width: number | null
	height: number | null
	/** `light` or `dark`, once the page said. */
	scheme: string | null
	/** The theme's name (`default`, `new-moon`), once the page said. */
	theme: string | null
	evals: number
	createdAt: string
	/** The page, with its key. Open it in Luca Desktop or a browser. */
	url: string
	/** Extra HTTPS hosts the page may reach (`*.x.com` = subdomains of x.com). */
	allowDomains: string[]
	/** The same, as WebKit url-filter patterns: Luca Desktop adds these to the tile's lockdown as they are. */
	allowPatterns: string[]
}

/** `My Chart!` -> `my-chart`. Pure. */
export function canvasSlug(text: string): string {
	return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
}

/**
 * The page's HTML. The boot script is a file; the one inline script is the
 * import map, which the CSP lets in by its hash. It must come before any
 * module loads, or the browser ignores it.
 */
export function canvasHtml(id: string, title: string, key: string, importMap?: string): string {
	const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!))
	return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
${importMap ? `<script type="importmap">${importMap}</script>\n` : ''}<link rel="stylesheet" href="/_luca/desktop/kit.css">
<link rel="stylesheet" href="/canvas/${id}/canvas.css?key=${key}">
<script src="/_luca/desktop/kit.js"></script>
</head>
<body class="al-page">
<div id="stage"><canvas id="canvas"></canvas></div>
<script type="module" src="/canvas/${id}/boot.js?key=${key}"></script>
</body>
</html>
`
}

// The kit's tokens color the page, so it follows the app's theme. The fallbacks are for a page whose kit did not load.
// #stage scrolls: content taller than the tile (a long table, stacked charts) must stay reachable by wheel and by the tile's top/bottom keys.
// The canvas stays the stage's visible size; it scrolls away with the content, and a full-stage drawing never overflows.
export const CANVAS_CSS = `html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: auto; background: var(--al-ground, #fff); color: var(--al-text, #111); font: var(--al-text-base, 14px)/1.45 var(--al-font-sans, -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif); }
#stage { position: absolute; inset: 0; overflow: auto; }
#canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
#app { position: relative; z-index: 1; }
#canvas-status { position: fixed; right: 8px; bottom: 6px; font: 11px var(--al-font-mono, ui-monospace, Menlo, monospace); color: var(--al-text-faint, #888); pointer-events: none; }
`

/**
 * The page's boot module. It builds the web container, sets the globals the
 * assistant's code uses, and answers the host over the link.
 */
export function canvasBoot(id: string): string {
	return `// Luca canvas ${id}. The host evals code here; this page never evals in the host.
const params = new URLSearchParams(location.search)
const key = new URL(import.meta.url).searchParams.get('key') || params.get('key') || ''
const runtime = await import('/canvas/runtime/luca.mjs?key=' + encodeURIComponent(key))
const container = runtime.default || window.luca
window.luca = container
window.container = container

const stage = document.getElementById('stage')
const canvas = document.getElementById('canvas')
window.stage = stage
window.canvas = canvas
// The first getContext call decides the kind, so ctx is made on first use: 'webgl' stays possible.
// ctx draws in CSS pixels: it is scaled by devicePixelRatio, so ctx.fillRect(0, 0, stage.clientWidth, stage.clientHeight) fills the stage.
Object.defineProperty(window, 'ctx', { configurable: true, get() {
  const c = canvas.getContext('2d')
  if (!canvas.__scaled) { canvas.__scaled = true; c.setTransform(window.devicePixelRatio || 1, 0, 0, window.devicePixelRatio || 1, 0, 0) }
  return c
} })
window.dpr = window.devicePixelRatio || 1

// The theme. kit.js reads what Luca Desktop pushes (the named theme the person picked);
// in a plain browser, or if the kit did not load, it is the kit's default tokens or nothing.
const kit = window.lucaDesktop || null
const rootStyle = (name) => getComputedStyle(document.documentElement).getPropertyValue(name.indexOf('--') === 0 ? name : '--al-' + name).trim()
window.theme = kit ? kit.theme : { scheme: null, names: [], get: rootStyle, values: () => ({}), onChange: () => () => {} }
/** Colors for chart series, in order: the theme's hues, else its accent and status colors. palette(5) repeats to give five. */
window.palette = (n) => {
  const t = window.theme
  let list = []
  for (let i = 1; i <= 12; i++) { const v = t.get('hue-' + i); if (v) list.push(v) }
  if (!list.length) list = ['accent', 'info', 'good', 'warn', 'bad', 'syntax-function', 'syntax-type', 'syntax-string'].map((k) => t.get(k)).filter(Boolean)
  if (!n || !list.length) return list
  return Array.from({ length: n }, (_, i) => list[i % list.length])
}
function themeMessage() {
  const t = window.theme
  const vars = {}
  for (const name of t.names || []) { const v = t.get(name); if (v) vars[name] = v }
  return { scheme: t.scheme || null, name: (kit && kit.host && kit.host.theme) || 'default', vars }
}
// The host tells the assistant on its next turn.
if (kit) kit.theme.onChange(() => send({ type: 'theme', ...themeMessage() }))

const status = document.createElement('div')
status.id = 'canvas-status'
document.body.appendChild(status)
const setStatus = (text) => { status.textContent = text }

function fit() {
  const dpr = window.devicePixelRatio || 1
  const w = Math.max(1, Math.round(stage.clientWidth * dpr))
  const h = Math.max(1, Math.round(stage.clientHeight * dpr))
  if (canvas.width === w && canvas.height === h) return
  // Resizing a canvas clears it: keep what was drawn.
  let copy = null
  if (canvas.width > 1 && canvas.height > 1 && canvas.__kind !== 'webgl') {
    try { copy = document.createElement('canvas'); copy.width = canvas.width; copy.height = canvas.height; copy.getContext('2d').drawImage(canvas, 0, 0) } catch { copy = null }
  }
  canvas.width = w
  canvas.height = h
  if (canvas.__kind === '2d') {
    const c = canvas.getContext('2d')
    if (copy) { try { c.drawImage(copy, 0, 0) } catch {} }
    if (canvas.__scaled) c.setTransform(dpr, 0, 0, dpr, 0, 0)
  }
}
const getContext = canvas.getContext.bind(canvas)
canvas.getContext = (kind, opts) => { canvas.__kind = kind; return getContext(kind, opts) }
fit()

const assetLoader = container.feature('assetLoader')
window.assetLoader = assetLoader
/** unpkg('d3@7') imports an ES module; unpkg('lodash', '_') loads a script and returns its global. */
window.unpkg = (pkg, globalName) => globalName ? assetLoader.unpkg(pkg, globalName) : assetLoader.importModule(pkg)
window.loadStylesheet = (href) => assetLoader.constructor.loadStylesheet(/^https?:/.test(href) ? href : 'https://unpkg.com/' + href)

/**
 * Street map tiles. The page cannot reach a tile server, so the host fetches each tile and keeps it on disk.
 * const t = mapTiles(); L.tileLayer(t.url, { attribution: t.attribution, maxZoom: t.maxZoom })
 */
const tileSources = ${JSON.stringify(tileSourcesForPage())}
window.mapTiles = (source = ${JSON.stringify(DEFAULT_TILE_SOURCE)}) => {
  const s = Object.prototype.hasOwnProperty.call(tileSources, source) ? tileSources[source] : null
  if (!s) throw new Error('no tile source ' + source + '. There is: ' + Object.keys(tileSources).join(', '))
  return { source, title: s.title, attribution: s.attribution, maxZoom: s.maxZoom, url: location.origin + '/canvas/tiles/' + source + '/{z}/{x}/{y}.png?key=' + encodeURIComponent(key) }
}

/** Read-only routes of the workbench host: workbench.get('/registries'). */
window.workbench = {
  origin: location.origin,
  async get(path, query) {
    const url = new URL(path, location.origin)
    for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, String(v))
    const res = await fetch(url, { headers: { 'x-canvas-key': key } })
    const body = await res.json().catch(() => null)
    if (!res.ok) throw new Error((body && body.error) || ('workbench answered ' + res.status))
    return body
  },
}

/** JSX in canvas code calls this (the host compiles it): React loads on first use. */
window.__lucaJsx = async () => { const R = await import('react'); return { h: R.createElement, F: R.Fragment } }

/**
 * mount(<App />) renders React on the stage, inside luca/react's ContainerProvider,
 * so useContainer(), useFeature() and useStateValue() work. mount(el, '#side') renders into another element.
 * Mounting again into the same element re-renders it.
 */
window.mount = async (element, target) => {
  const [{ createRoot }, R, { ContainerProvider }] = await Promise.all([import('react-dom/client'), import('react'), import('luca/react')])
  let el = typeof target === 'string' ? document.querySelector(target) : target
  if (!el) {
    el = document.getElementById('app')
    if (!el) { el = document.createElement('div'); el.id = 'app'; stage.appendChild(el) }
  }
  if (!el.__root) el.__root = createRoot(el)
  el.__root.render(R.createElement(ContainerProvider, { container }, element))
  return el.__root
}

${BAKE_FILTERS_JS}

/**
 * An editable Excalidraw whiteboard: await excalidraw('#board', scene). scene is Mermaid source
 * (flowchart, sequence and class diagrams become shapes) or element skeletons
 * ({ type: 'rectangle', id, x, y, width, height, label: { text } }, arrows with start: { id } and end: { id }).
 * Resolves to the Excalidraw API (getSceneElements, updateScene, scrollToContent). No target: a 75vh box on the stage.
 */
window.excalidraw = async (target, scene, options) => {
  const url = import.meta.resolve('@excalidraw/excalidraw')
  // Its fonts come from here; its default is a CDN the CSP blocks.
  window.EXCALIDRAW_ASSET_PATH = new URL('excalidraw/', url).href
  if (!document.querySelector('link[data-excalidraw]')) {
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = new URL('excalidraw/excalidraw.css', url).href
    link.setAttribute('data-excalidraw', '')
    document.head.appendChild(link)
  }
  const [X, R, { createRoot }] = await Promise.all([import('@excalidraw/excalidraw'), import('react'), import('react-dom/client')])
  let el = typeof target === 'string' ? document.querySelector(target) : target
  if (!el) { el = document.createElement('div'); el.style.cssText = 'position:relative;z-index:1;height:75vh'; stage.appendChild(el) }
  let skeletons = scene || []
  let files = {}
  if (typeof scene === 'string') { const parsed = await X.parseMermaidToExcalidraw(scene); skeletons = parsed.elements; files = parsed.files || {} }
  const api = await new Promise((resolve) => {
    const props = {
      theme: window.theme.scheme === 'dark' ? 'dark' : 'light',
      ...(options || {}),
      excalidrawAPI: resolve,
      // Transparent lets the page ground show; a real color gets inverted by its dark mode.
      initialData: { elements: [], files, appState: { viewBackgroundColor: 'transparent' } },
    }
    if (el.__root) el.__root.unmount()
    el.__root = createRoot(el)
    el.__root.render(R.createElement(X.Excalidraw, props))
  })
  // Text is measured when elements are made. Made before the hand-drawn font loads, a label is sized
  // to a fallback font and drawn clipped. Excalidraw adds its font faces to document.fonts some time
  // after mount, and document.fonts.load() for a face not added yet resolves at once with nothing:
  // so wait for the face, then load what this scene's text needs (CJK ranges too). Three seconds at most.
  const text = skeletons.map((s) => (s.label && s.label.text) || s.text || '').join(' ') || 'A'
  const deadline = Date.now() + 3000
  const has = (family) => [...document.fonts].some((f) => f.family.replace(/["']/g, '') === family)
  while (!has('Excalifont') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
  await Promise.race([
    Promise.all(['Excalifont', 'Xiaolai', 'Assistant'].filter(has).map((f) => document.fonts.load('20px "' + f + '"', text).catch(() => null))),
    new Promise((r) => setTimeout(r, Math.max(0, deadline - Date.now()))),
  ])
  api.updateScene({ elements: X.convertToExcalidrawElements(skeletons) })
  api.scrollToContent(undefined, { fitToContent: false })
  return api
}

/** Clear the stage now: the default canvas is wiped, everything else on the stage goes. Saved code still runs on reload (resetCanvas drops it). */
window.clear = () => {
  for (const el of stage.querySelectorAll('*')) if (el.__root) { try { el.__root.unmount() } catch {} el.__root = null }
  for (const el of [...stage.children]) if (el !== canvas) el.remove()
  if (canvas.__kind !== 'webgl' && canvas.__kind !== 'webgl2') canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height)
}

let ws = null
const outbox = []
function send(msg) {
  const text = JSON.stringify(msg)
  if (ws && ws.readyState === 1) ws.send(text)
  else outbox.push(text)
}

/** Tell the assistant something happened: emit('clicked', { x, y }). */
window.emit = (name, data) => send({ type: 'event', name: String(name), data: safe(data) })

function safe(value, depth = 0, seen = new WeakSet()) {
  try {
    if (value === undefined) return null
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return typeof value === 'string' && value.length > 20000 ? value.slice(0, 20000) + '…' : value
    if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
    if (typeof value === 'bigint' || typeof value === 'symbol') return String(value)
    if (typeof value === 'function') return '[Function ' + (value.name || 'anonymous') + ']'
    if (typeof Node !== 'undefined' && value instanceof Node) return '[' + (value.constructor && value.constructor.name || 'Node') + (value.id ? ' #' + value.id : '') + ']'
    if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack }
    if (seen.has(value)) return '[Circular]'
    if (depth >= 5) return '[' + (value.constructor && value.constructor.name || 'Object') + ']'
    seen.add(value)
    if (Array.isArray(value)) return value.slice(0, 200).map((v) => safe(v, depth + 1, seen))
    if (ArrayBuffer.isView(value)) return '[' + value.constructor.name + ' ' + value.byteLength + ' bytes]'
    if (value instanceof Map) return { __type: 'Map', entries: [...value.entries()].slice(0, 100).map(([k, v]) => [safe(k, depth + 1, seen), safe(v, depth + 1, seen)]) }
    if (value instanceof Set) return { __type: 'Set', values: [...value].slice(0, 100).map((v) => safe(v, depth + 1, seen)) }
    if (typeof value.shortcut === 'string' && typeof value.emit === 'function') return '[Helper ' + value.shortcut + ']'
    const out = {}
    let n = 0
    for (const k of Object.keys(value)) { if (n++ >= 100) { out['…'] = 'more keys'; break } try { out[k] = safe(value[k], depth + 1, seen) } catch (e) { out[k] = '[threw]' } }
    return out
  } catch (e) { return '[Unserializable]' }
}

const AsyncFunction = (async () => {}).constructor
function compile(code) {
  const trimmed = code.trim().replace(/;+\\s*$/, '')
  // An expression gives its value back; anything else runs as a function body (use return).
  try { return new AsyncFunction('return (\\n' + trimmed + '\\n)') } catch {}
  return new AsyncFunction(code)
}

async function run(code) {
  const logs = []
  const orig = {}
  for (const level of ['log', 'info', 'warn', 'error']) {
    orig[level] = console[level]
    console[level] = (...args) => { logs.push(level + ': ' + args.map((a) => typeof a === 'string' ? a : JSON.stringify(safe(a))).join(' ')); orig[level].apply(console, args) }
  }
  try {
    const value = await compile(code)()
    return { ok: true, value: safe(value), kind: value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value, logs }
  } catch (err) {
    return { ok: false, error: String(err && err.message || err), stack: err && err.stack ? String(err.stack).split('\\n').slice(0, 6).join('\\n') : undefined, logs }
  } finally {
    for (const level of Object.keys(orig)) console[level] = orig[level]
  }
}

function snapshot() {
  // The page alone can only copy canvases. Luca Desktop takes a real screenshot.
  const all = [...document.querySelectorAll('canvas')].filter((c) => c.width > 1 && c.height > 1 && c.id !== '__snap')
  if (!all.length) return { error: 'no canvas to copy' }
  const out = document.createElement('canvas')
  out.id = '__snap'
  out.width = canvas.width
  out.height = canvas.height
  const g = out.getContext('2d')
  g.fillStyle = getComputedStyle(document.body).backgroundColor || '#fff'
  g.fillRect(0, 0, out.width, out.height)
  const box = stage.getBoundingClientRect()
  const dpr = window.devicePixelRatio || 1
  for (const c of all) {
    const r = c.getBoundingClientRect()
    try { g.drawImage(c, (r.left - box.left) * dpr, (r.top - box.top) * dpr, r.width * dpr, r.height * dpr) } catch {}
  }
  return { dataUrl: out.toDataURL('image/png'), width: out.width, height: out.height, partial: document.querySelectorAll('svg, img, div:not(#stage):not(#canvas-status)').length > 0 }
}

window.addEventListener('error', (e) => send({ type: 'event', name: 'error', data: { message: e.message, source: e.filename, line: e.lineno } }))
window.addEventListener('unhandledrejection', (e) => send({ type: 'event', name: 'error', data: { message: String(e.reason && e.reason.message || e.reason) } }))
// The stage can start at 0x0 (a hidden tile) and change any time: follow it, not the window.
let lastSize = ''
new ResizeObserver(() => {
  fit()
  const size = stage.clientWidth + 'x' + stage.clientHeight
  if (size !== lastSize) { lastSize = size; send({ type: 'size', width: stage.clientWidth, height: stage.clientHeight }) }
}).observe(stage)

let attempts = 0
function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  ws = new WebSocket(proto + '//' + location.host + '/canvas/${id}/link?key=' + encodeURIComponent(key))
  ws.onopen = () => {
    attempts = 0
    setStatus('')
    ws.send(JSON.stringify({ type: 'hello', width: stage.clientWidth, height: stage.clientHeight, theme: themeMessage(), fresh: !window.__linked }))
    window.__linked = true
    while (outbox.length) ws.send(outbox.shift())
  }
  ws.onmessage = async (event) => {
    let msg
    try { msg = JSON.parse(event.data) } catch { return }
    if (msg.type === 'eval') {
      const answer = await run(String(msg.code || ''))
      send({ type: 'result', requestId: msg.requestId, ...answer })
    } else if (msg.type === 'snapshot') {
      // drawImage copies a canvas without its CSS filter: bake it in for the copy.
      const baked = window.__bakeFilters()
      try { send({ type: 'snapshot', requestId: msg.requestId, ...snapshot() }) } finally { if (baked) window.__unbakeFilters() }
    } else if (msg.type === 'reload') {
      location.reload()
    } else if (msg.type === 'status') {
      setStatus(String(msg.text || ''))
    }
  }
  ws.onclose = () => {
    setStatus('host gone, reconnecting…')
    setTimeout(connect, Math.min(5000, 300 * Math.pow(2, attempts++)))
  }
}
connect()
`
}

/**
 * A tool's answer as MCP content: text, plus an image part for each data URL
 * in `images` (what `canvasSnapshot` returns). Pure.
 */
export function toMcpContent(result: any): { content: any[]; isError?: boolean } {
	if (typeof result === 'string') return { content: [{ type: 'text', text: result }] }
	const { images, ...rest } = result && typeof result === 'object' && !Array.isArray(result) ? result : { images: undefined, value: result }
	const content: any[] = [{ type: 'text', text: JSON.stringify(Array.isArray(result) ? result : rest) }]
	for (const url of Array.isArray(images) ? images : []) {
		const m = /^data:([^;,]+);base64,(.*)$/s.exec(String(url))
		if (m) content.push({ type: 'image', mimeType: m[1], data: m[2] })
	}
	return { content, ...(result && result.ok === false ? { isError: true } : {}) }
}

export const DesktopCanvasStateSchema = FeatureStateSchema.extend({
	title: z.string().default('Canvas').describe('The tile title'),
	open: z.boolean().default(false).describe('A page is linked to the host right now'),
	width: z.number().nullable().default(null).describe('Stage width in CSS px, once the page said'),
	height: z.number().nullable().default(null).describe('Stage height in CSS px, once the page said'),
	scheme: z.string().nullable().default(null).describe('`light` or `dark`, once the page said'),
	theme: z.string().nullable().default(null).describe('The app theme name, once the page said'),
	evals: z.number().default(0).describe('How many saved code runs the page replays when it loads'),
	createdAt: z.string().default('').describe('When the canvas was made, ISO time'),
	chats: z.array(z.string()).default([]).describe('Conversations that used this canvas'),
	allowDomains: z.array(z.string()).default([]).describe('Extra HTTPS hosts the page may reach, from config.canvas.allowDomains of the assistant whose chat opened it'),
}).describe('One canvas tile')
export type DesktopCanvasState = z.infer<typeof DesktopCanvasStateSchema>

export const DesktopCanvasOptionsSchema = FeatureOptionsSchema.extend({
	id: z.string().describe('The canvas id: lowercase letters, digits and dashes'),
}).describe('Options for one canvas tile')
export type DesktopCanvasOptions = z.infer<typeof DesktopCanvasOptionsSchema>

/**
 * One canvas tile: a page in Luca Desktop that an assistant draws on. There
 * is one instance per tile, `container.feature('desktopCanvas', { id })`,
 * made by `canvasHost`. It holds the tile's state (size, theme, open or not)
 * and emits what its page does.
 *
 * Workbench only: it is registered when the workbench host starts, not in a
 * plain luca process.
 *
 * @example
 * ```typescript
 * const host = container.feature('canvasHost')
 * const tile = host.canvas('sales-chart')
 * tile.on('pageEvent', (name, data) => console.log(name, data))
 * await tile.eval('ctx.fillRect(0, 0, 10, 10)')
 * ```
 */
export class DesktopCanvas extends Feature<DesktopCanvasState, DesktopCanvasOptions> {
	static override shortcut = 'features.desktopCanvas' as const
	static override stability = 'experimental' as const
	static override category = 'ui-output' as const
	static override stateSchema = DesktopCanvasStateSchema
	static override optionsSchema = DesktopCanvasOptionsSchema
	static override eventsSchema = FeatureEventsSchema.extend({
		pageEvent: z.tuple([z.string().describe('The name the page gave emit()'), z.any().describe('The data')]).describe('The page called emit(name, data), or reported an error (name "error")'),
		ready: z.tuple([]).describe('The page linked and drew its saved code again'),
		closed: z.tuple([]).describe('The page went away'),
	})
	static { Feature.register(this, 'desktopCanvas') }

	/** @internal The host's live record of this tile: key, saved code, link socket, waiters. */
	record?: CanvasRecord

	/** The canvas id. */
	get id(): string { return this.options.id }

	/** @internal The host that made this tile. Set by the host, so a second host in one process can't cross wires. */
	hostRef?: CanvasHost

	private get host(): CanvasHost { return this.hostRef ?? (this.container.feature('canvasHost') as CanvasHost) }

	/** Run code in the page. Saved for replay unless `keep` is false. */
	eval(code: string, opts: { timeoutMs?: number; keep?: boolean; chat?: string } = {}): Promise<any> {
		return this.host.eval(this.id, code, opts)
	}

	/** A PNG of the page, as `{ ok, dataUrl }`. */
	snapshot(): Promise<any> { return this.host.snapshot(this.id) }

	/** Drop the saved code and reload the page: blank again. */
	reset(): boolean { return this.host.reset(this.id) }

	/** Show what another canvas shows: take a copy of its saved code and title. The other canvas stays as it is. */
	replaceWith(from: string, opts: { title?: string; chat?: string } = {}): Promise<any> { return this.host.replace(this.id, from, opts) }

	/** @internal Copy the record into observable state. */
	sync() {
		const c = this.record
		if (!c) return
		this.state.setState({
			title: c.title,
			open: !!c.ws && c.ws.readyState === 1,
			width: c.size?.width ?? null,
			height: c.size?.height ?? null,
			scheme: c.theme?.scheme ?? null,
			theme: c.theme?.name ?? null,
			evals: c.log.length,
			createdAt: c.createdAt,
			chats: [...c.chats],
			allowDomains: [...c.allowDomains],
		})
	}
}

export const CanvasHostStateSchema = FeatureStateSchema.extend({
	canvases: z.array(z.string()).default([]).describe('Ids of the canvases this project has, open or not'),
}).describe('The canvas host')
export type CanvasHostState = z.infer<typeof CanvasHostStateSchema>
export const CanvasHostOptionsSchema = FeatureOptionsSchema.extend({}).describe('Options for the canvas host')
export type CanvasHostOptions = z.infer<typeof CanvasHostOptionsSchema>

/**
 * The workbench's canvases: pages an assistant draws on, shown as tiles in
 * Luca Desktop. One per host. It serves the pages and their links, keeps
 * each canvas's saved code, gives the model its canvas tools, and makes one
 * `desktopCanvas` per tile.
 *
 * Use it on an assistant with `assistant.use(host.toTools({ chat }))`: the
 * tools tag new canvases with that chat, and the assistant hears on its next
 * turn when one of them changed size or theme. A coding agent (Claude Code,
 * Codex) gets the same tools over MCP at `/mcp/canvas`.
 *
 * Workbench only: registered when the workbench host starts. Call
 * `configure()` before it serves anything.
 *
 * @example
 * ```typescript
 * const host = container.feature('canvasHost')
 * host.configure({ broadcast, lucaVersion: '3.20.0', port: () => 7700 })
 * host.on('pageEvent', (id, name, data) => console.log(id, name, data))
 * assistant.use(host.toTools({ chat: conversationId }))
 * ```
 */
export class CanvasHost extends Feature<CanvasHostState, CanvasHostOptions> {
	static override shortcut = 'features.canvasHost' as const
	static override stability = 'experimental' as const
	static override category = 'ui-output' as const
	static override stateSchema = CanvasHostStateSchema
	static override optionsSchema = CanvasHostOptionsSchema
	static override eventsSchema = FeatureEventsSchema.extend({
		pageEvent: z.tuple([z.string().describe('Canvas id'), z.string().describe('Event name'), z.any().describe('Data')]).describe('A page called emit(name, data). The guides answer their buttons this way'),
		pageReady: z.tuple([z.string().describe('Canvas id')]).describe('A page linked and finished its replay: what draws with keep: false draws again here'),
	})
	static { Feature.register(this, 'canvasHost') }

	private canvases = new Map<string, DesktopCanvas>()
	private snapshots = new Map<string, Pending>()
	private bundlePath: string | undefined | null = null
	private vendorDir: string | undefined | null = null
	private loaded = false
	private _tiles?: MapTiles
	/** One MCP server per chat (`''` for none), so a canvas it opens is tagged with that chat. */
	private mcpHandles = new Map<string, Promise<(req: any, res: any, body?: any) => Promise<void>>>()
	private broadcast: Broadcast = () => {}
	private lucaVersion = 'latest'
	private port: () => number = () => 0
	private callingChat: () => string | undefined = () => undefined
	private onlyBusyChat: () => string | undefined = () => undefined
	private _mcpToken?: string
	/**
	 * More host tools the `/mcp/canvas` server gives a coding agent, next to
	 * the canvas tools (the run tools). Set before the first MCP request.
	 */
	moreTools?: (chat?: string) => { schemas: Record<string, any>; handlers: Record<string, any> }

	/**
	 * Give the host what it can't take as options: the frame broadcaster, the
	 * luca version, the bound port, and which chat is at work (`callingChat`:
	 * the chat whose turn runs this code; `onlyBusyChat`: the one chat with a
	 * reply running, a guess used for placement only).
	 */
	configure(opts: { broadcast?: Broadcast; lucaVersion?: string; port?: () => number; callingChat?: () => string | undefined; onlyBusyChat?: () => string | undefined }): this {
		if (opts.broadcast) this.broadcast = opts.broadcast
		if (opts.lucaVersion) this.lucaVersion = opts.lucaVersion
		if (opts.port) this.port = opts.port
		if (opts.callingChat) this.callingChat = opts.callingChat
		if (opts.onlyBusyChat) this.onlyBusyChat = opts.onlyBusyChat
		this._tiles = undefined
		return this
	}

	/**
	 * The bearer token of `/mcp/canvas`, the canvas tools for a coding agent
	 * (Claude Code, Codex) an assistant runs on. It opens that route only.
	 */
	get mcpToken(): string {
		if (!this._mcpToken) this._mcpToken = String(this.container.utils.uuid()).replace(/-/g, '')
		return this._mcpToken
	}

	private get tiles(): MapTiles {
		if (!this._tiles) this._tiles = new MapTiles(this.container, { lucaVersion: this.lucaVersion })
		return this._tiles
	}

	/** The `desktopCanvas` for an id, if this project has that canvas. */
	canvas(id: string): DesktopCanvas | undefined {
		this.load()
		return this.canvases.get(id)
	}

	private records(): CanvasRecord[] {
		return [...this.canvases.values()].map((t) => t.record!).filter(Boolean)
	}

	private record(id: string): CanvasRecord | undefined {
		return this.canvases.get(id)?.record
	}

	private publishIds() {
		this.state.set('canvases', [...this.canvases.keys()])
	}

	/**
	 * The MCP server entry a coding-agent session gets, so its model can use
	 * the canvas tools: `{ 'luca-canvas': { type: 'http', url, headers } }`.
	 * `chat` (the conversation id) rides in the URL, so Luca Desktop opens
	 * the canvases it makes beside that chat.
	 */
	agentMcpServers(chat?: string): Record<string, any> {
		const query = chat ? `?chat=${encodeURIComponent(chat)}` : ''
		return {
			'luca-canvas': {
				type: 'http',
				url: `http://127.0.0.1:${this.port()}/mcp/canvas${query}`,
				headers: { Authorization: `Bearer ${this.mcpToken}` },
			},
		}
	}

	/** True when a request carries the MCP token. */
	mcpAuthorized(req: IncomingMessage): boolean {
		const auth = String(req.headers.authorization || '')
		return auth.toLowerCase().startsWith('bearer ') && auth.slice(7).trim() === this.mcpToken
	}

	/** The `/mcp/canvas` request handler: the canvas tools as an MCP server over streamable HTTP. */
	mcpHandler(chat = ''): Promise<(req: any, res: any, body?: any) => Promise<void>> {
		let handle = this.mcpHandles.get(chat)
		if (handle) return handle
		handle = (async () => {
			// Not cached: every chat passes the same options, and a shared server would keep only the newest chat's handlers.
			const mcp = this.container.server('mcp', { serverName: 'luca-canvas', serverVersion: this.lucaVersion, cached: false } as any)
			const own = this.toTools({ chat: chat || undefined })
			const more = this.moreTools?.(chat || undefined)
			const schemas = { ...own.schemas, ...more?.schemas }
			const handlers = { ...own.handlers, ...more?.handlers }
			for (const [name, schema] of Object.entries(schemas)) {
				mcp.tool(name, {
					description: (schema as any).description || name,
					schema: schema as any,
					handler: async (args: any) => toMcpContent(await (handlers as any)[name](args)),
				})
			}
			return mcp.requestHandler()
		})()
		this.mcpHandles.set(chat, handle)
		return handle
	}

	// --- Storage ---

	/** Saved canvases live in the cache folder, one JSON file each, per project. */
	get storeDir(): string {
		const os = this.container.feature('os')
		return this.container.paths.resolve(os.cacheDir, 'luca-canvases', String(this.container.utils.hashObject(this.container.cwd)))
	}

	private load() {
		if (this.loaded) return
		this.loaded = true
		const fs = this.container.feature('fs')
		try {
			if (!fs.exists(this.storeDir)) return
			for (const file of fs.readdirSync(this.storeDir)) {
				if (!file.endsWith('.json')) continue
				try {
					const saved = fs.readJson(this.container.paths.resolve(this.storeDir, file))
					if (!saved?.id || !ID_PATTERN.test(saved.id)) continue
					this.adopt(this.fresh(saved.id, String(saved.title || saved.id), saved.key, saved.createdAt, Array.isArray(saved.log) ? saved.log.map(String) : [], { domains: saved.allowDomains, openedBy: typeof saved.openedBy === 'string' ? saved.openedBy : undefined }))
				} catch {}
			}
		} catch {}
	}

	/** Give a record its `desktopCanvas`. An instance cached from a removed canvas of the same id starts over. */
	private adopt(c: CanvasRecord): DesktopCanvas {
		const tile = this.container.feature('desktopCanvas', { id: c.id }) as DesktopCanvas
		tile.record = c
		tile.hostRef = this
		this.canvases.set(c.id, tile)
		tile.sync()
		this.publishIds()
		return tile
	}

	/** Copy a record into its tile's observable state. */
	private touch(c: CanvasRecord) {
		this.canvases.get(c.id)?.sync()
	}

	private save(c: CanvasRecord) {
		try {
			const fs = this.container.feature('fs')
			fs.ensureFolder(this.storeDir)
			fs.writeJson(this.container.paths.resolve(this.storeDir, `${c.id}.json`), { id: c.id, title: c.title, key: c.key, createdAt: c.createdAt, log: c.log, allowDomains: c.allowDomains, openedBy: c.openedBy })
		} catch (err: any) {
			console.error(`[workbench] could not save canvas ${c.id}: ${err?.message}`)
		}
	}

	private fresh(id: string, title: string, key?: string, createdAt?: string, log: string[] = [], allow: { domains?: string[]; openedBy?: string } = {}): CanvasRecord {
		return {
			id,
			title,
			key: typeof key === 'string' && /^[a-f0-9]{32}$/.test(key) ? key : String(this.container.utils.uuid()).replace(/-/g, ''),
			createdAt: createdAt || new Date().toISOString(),
			log,
			events: [],
			seq: 0,
			chats: new Set(),
			waiters: [],
			pending: new Map(),
			stale: false,
			replayErrors: [],
			ready: false,
			allowDomains: canvasAllowDomains(allow.domains).domains,
			...(allow.openedBy ? { openedBy: allow.openedBy } : {}),
		}
	}

	// --- Views ---

	private view(c: CanvasRecord): CanvasView {
		return {
			id: c.id,
			title: c.title,
			open: !!c.ws && c.ws.readyState === 1,
			width: c.size?.width ?? null,
			height: c.size?.height ?? null,
			scheme: c.theme?.scheme ?? null,
			theme: c.theme?.name ?? null,
			evals: c.log.length,
			createdAt: c.createdAt,
			url: `http://127.0.0.1:${this.port()}/canvas/${c.id}/?key=${c.key}`,
			allowDomains: [...c.allowDomains],
			allowPatterns: canvasDomainPatterns(c.allowDomains),
		}
	}

	list(): CanvasView[] {
		this.load()
		return this.records().sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).map((c) => this.view(c))
	}

	get(id: string): CanvasView | undefined {
		this.load()
		const c = this.record(id)
		return c ? this.view(c) : undefined
	}

	/**
	 * Make a canvas, or give back the one with that id. `open` asks Luca
	 * Desktop to show it (a `canvas-open` frame). `chat` is the conversation
	 * that asked: Desktop groups the canvas with that chat's tile. Without
	 * it, the chat whose turn is calling is used, so a plugin's tool needs
	 * no chat id.
	 */
	create(input: { id?: string; title?: string; open?: boolean; chat?: string } = {}): { status: number; body: any } {
		this.load()
		const chat = input.chat || this.callingChat()
		const title = String(input.title || '').trim() || 'Canvas'
		let id = String(input.id || '').trim() || canvasSlug(title) || 'canvas'
		if (!ID_PATTERN.test(id)) return { status: 400, body: { error: 'a canvas id is lowercase letters, digits and dashes' } }
		if (!input.id) {
			// A new canvas from a title gets a free id: `chart`, `chart-2`.
			let n = 2
			const base = id
			while (this.canvases.has(id)) id = `${base}-${n++}`
		}
		let c = this.record(id)
		const created = !c
		if (!c) {
			c = this.fresh(id, title, undefined, undefined, [], chat ? { domains: this.chatDomains.get(chat), openedBy: chat } : {})
			this.adopt(c)
			this.save(c)
		}
		// A canvas a tile's address made has its id for a title: the first real title names it.
		if (!created && input.title && c.title !== title && (c.title === c.id || c.title === 'Canvas')) {
			c.title = title
			this.save(c)
			this.touch(c)
		}
		if (input.open !== false) this.broadcastOpen(c, chat)
		return { status: 200, body: { ok: true, created, canvas: this.view(c) } }
	}

	private broadcastOpen(c: { id: string; title: string }, asked?: string) {
		const chat = asked || this.callingChat() || this.onlyBusyChat()
		this.broadcast({ type: 'canvas-open', id: c.id, text: c.title, ...(chat ? { conversationId: chat } : {}), at: Date.now() })
	}

	/** Forget a canvas: its saved code too. Its page, if open, is told to reload into nothing. */
	remove(id: string): boolean {
		this.load()
		const c = this.record(id)
		if (!c) return false
		const tile = this.canvases.get(id)
		this.canvases.delete(id)
		this.publishIds()
		if (tile) tile.record = undefined
		try { c.ws?.close() } catch {}
		try {
			const fs = this.container.feature('fs')
			const file = this.container.paths.resolve(this.storeDir, `${id}.json`)
			if (fs.exists(file)) fs.rmSync(file, { force: true })
		} catch {}
		this.broadcast({ type: 'canvas-closed', id, at: Date.now() })
		return true
	}

	/** Drop the saved code and reload the page: a blank canvas with the same id. */
	reset(id: string): boolean {
		this.load()
		const c = this.record(id)
		if (!c) return false
		c.log = []
		c.events = []
		this.save(c)
		this.touch(c)
		this.reload(c)
		return true
	}

	/** Have the page load fresh and run the saved code as it is now. Evals wait until it did. */
	private reload(c: CanvasRecord) {
		c.stale = true
		c.ready = false
		this.sendTo(c, { type: 'reload' })
	}

	/**
	 * Replace what a canvas shows with a copy of another canvas: its saved
	 * code and its title (or `title`). The tile keeps its place, id and key;
	 * the other canvas stays as it is. Only saved code is copied, so what the
	 * page was clicked or typed into, and what drew with `keep: false`, is
	 * not. Allowed domains are not copied either: a person sets those.
	 */
	async replace(id: string, from: string, opts: { title?: string; chat?: string } = {}): Promise<any> {
		this.load()
		const c = this.record(id)
		if (!c) return { ok: false, error: `no canvas ${id}` }
		const source = this.record(from)
		if (!source) return { ok: false, error: `no canvas ${from}` }
		if (c === source) return { ok: false, error: 'a canvas cannot replace itself' }
		if (!source.log.length) return { ok: false, error: `canvas ${from} has no saved code to copy (it is blank, or drew with keep: false). resetCanvas makes a canvas blank.` }
		c.log = [...source.log]
		c.events = []
		c.replayErrors = []
		c.title = String(opts.title || '').trim() || source.title
		this.save(c)
		this.touch(c)
		this.reload(c)
		// Opens the tile if it is closed; an open one takes the new title.
		this.broadcastOpen(c, opts.chat)
		const ready = await this.waitForPage(c, CONNECT_WAIT_MS)
		const missing = source.allowDomains.filter((d) => !c.allowDomains.includes(d))
		return {
			ok: true,
			ready,
			canvas: this.view(c),
			...(c.replayErrors.length ? { errors: [...c.replayErrors] } : {}),
			...(missing.length ? { missingDomains: missing } : {}),
			...(ready ? {} : { note: 'The page has not loaded the new contents yet. canvasEval waits for it.' }),
		}
	}

	events(id: string, since = 0): { status: number; body: any } {
		this.load()
		const c = this.record(id)
		if (!c) return { status: 404, body: { error: `no canvas ${id}` } }
		return { status: 200, body: { id, events: c.events.filter((e) => e.seq > since), last: c.seq } }
	}

	// --- Auth ---

	/** The canvas a key opens, if the key is right for it. */
	private byKey(id: string, key: string): CanvasRecord | undefined {
		this.load()
		const c = this.record(id)
		return c && key && key === c.key ? c : undefined
	}

	/** True when a request carries the key of some canvas. For the read-only routes. */
	keyOpensReadRoute(req: IncomingMessage, url: URL): boolean {
		if ((req.method || 'GET') !== 'GET') return false
		const path = url.pathname.replace(/\/+$/, '') || '/'
		if (!CANVAS_READ_ROUTES.some((r) => r.test(path))) return false
		const key = String(req.headers['x-canvas-key'] || url.searchParams.get('key') || '')
		if (!key) return false
		this.load()
		for (const c of this.records()) if (c.key === key) return true
		return false
	}

	// --- The page ---

	/**
	 * Answer a canvas page request (`/canvas/...`). False when the path is
	 * not a canvas path, so the host goes on to its own routes.
	 */
	servePage(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
		const seg = url.pathname.split('/').filter(Boolean)
		if (seg[0] !== 'canvas') return false
		const key = url.searchParams.get('key') || String(req.headers['x-canvas-key'] || '')
		const send = (status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}) => {
			res.writeHead(status, {
				'content-type': type,
				'cache-control': 'no-store',
				'content-security-policy': canvasCsp(),
				'x-content-type-options': 'nosniff',
				'referrer-policy': 'no-referrer',
				...extra,
			})
			res.end(body)
		}
		if ((req.method || 'GET') !== 'GET') { send(405, 'text/plain', 'GET only'); return true }

		// The runtime: any canvas key opens it.
		if (seg[1] === 'runtime' && seg[2] === 'luca.mjs' && seg.length === 3) {
			this.load()
			if (!this.records().some((c) => c.key === key)) { send(401, 'text/plain', 'unauthorized'); return true }
			if (this.bundlePath === null) this.bundlePath = findWebBundle(this.container)
			if (this.bundlePath) {
				try {
					send(200, 'text/javascript; charset=utf-8', this.container.feature('fs').readFile(this.bundlePath, null) as Buffer)
					return true
				} catch {}
			}
			// No local build: the same version from unpkg, which the CSP allows.
			send(302, 'text/plain', '', { location: `${UNPKG}/luca@${this.lucaVersion}/dist/browser.mjs` })
			return true
		}

		// The vendored React: public library code, no key. Chunks import each other by relative path, which drops a query.
		if (seg[1] === '_vendor' && seg.length >= 3) {
			const want = vendorFile(seg.slice(2).map((s) => { try { return decodeURIComponent(s) } catch { return '' } }))
			if (this.vendorDir === null) this.vendorDir = findCanvasVendorDir(this.container)
			if (!want || !this.vendorDir) { send(404, 'text/plain', 'not found'); return true }
			const path = this.container.paths.resolve(this.vendorDir, want.rel)
			try {
				// Chunk names carry a content hash, so they may stay cached. Entry names (react.mjs) don't change when luca does.
				const cache = /^chunk-[\w]+\.mjs$/.test(want.rel) || want.rel.startsWith('excalidraw/fonts/') ? 'private, max-age=86400' : 'no-cache'
				send(200, want.type, this.container.feature('fs').readFile(path, null) as Buffer, { 'cache-control': cache })
			} catch { send(404, 'text/plain', 'not found') }
			return true
		}

		// A project component, bundled now with React left to the page: /canvas/_components/<key>/<Name>.
		if (seg[1] === '_components' && seg.length === 4) {
			this.load()
			const ck = decodeURIComponent(seg[2]!)
			if (!this.records().some((c) => c.key === ck)) { send(401, 'text/plain', 'unauthorized'); return true }
			const file = componentFile(this.container, decodeURIComponent(seg[3]!))
			if (!file) { send(404, 'text/plain', `no component ${seg[3]} in components/`); return true }
			void this.container.feature('transpiler').bundle(file, COMPONENT_EXTERNALS, { target: 'browser', format: 'esm' })
				.then((code: string) => send(200, 'text/javascript; charset=utf-8', code))
				// A module that fails to load says why in the page's console, so the error is a module that throws.
				.catch((err: any) => send(200, 'text/javascript; charset=utf-8', `throw new Error(${JSON.stringify(`component ${seg[3]}: ${String(err?.message ?? err)}`)})`))
			return true
		}

		// Map tiles: any canvas key opens them. Six segments, so a canvas with the id `tiles` keeps its own paths.
		if (seg[1] === 'tiles' && seg.length === 6) {
			this.load()
			if (!this.records().some((c) => c.key === key)) { send(401, 'text/plain', 'unauthorized'); return true }
			const want = parseTilePath(seg.slice(2))
			if (!want) { send(404, 'text/plain', 'no such map tile'); return true }
			void this.tiles.get(want)
				.catch((err: any) => ({ status: 502, type: 'text/plain', body: String(err?.message ?? err) }))
				// A tile never changes under its address: the page may keep it for the day.
				.then((tile) => send(tile.status, tile.type, tile.body, tile.status === 200 ? { 'cache-control': 'private, max-age=86400' } : {}))
			return true
		}

		const id = seg[1] || ''
		const c = this.byKey(id, key)
		if (!c) { send(401, 'text/plain', 'unauthorized'); return true }
		const file = seg.slice(2).join('/')
		if (file === '' || file === 'index.html') {
			const map = importMapScript(canvasImportMap({ key: c.key, vendorBase: this.vendorBase() }))
			send(200, 'text/html; charset=utf-8', canvasHtml(c.id, c.title, c.key, map.text), { 'content-security-policy': canvasCsp([map.hash], c.allowDomains) })
		}
		else if (file === 'boot.js') send(200, 'text/javascript; charset=utf-8', canvasBoot(c.id))
		else if (file === 'canvas.css') send(200, 'text/css; charset=utf-8', CANVAS_CSS)
		else send(404, 'text/plain', 'not found')
		return true
	}

	/** The canvas a link upgrade is for, if its key is right. Path `/canvas/<id>/link`. */
	linkTarget(url: URL): string | undefined {
		const seg = url.pathname.split('/').filter(Boolean)
		if (seg.length !== 3 || seg[0] !== 'canvas' || seg[2] !== 'link') return undefined
		const c = this.byKey(seg[1]!, url.searchParams.get('key') || '')
		return c?.id
	}

	/** A page linked. A newer link replaces an older one (the page reloaded, or a second window). */
	attachLink(id: string, ws: WebSocket) {
		const c = this.record(id)
		if (!c) { try { ws.close() } catch {} ; return }
		const previous = c.ws
		c.ws = ws
		c.ready = false
		if (previous && previous !== ws) { try { previous.close() } catch {} }
		ws.on('message', (raw) => {
			let msg: any
			try { msg = JSON.parse(String(raw)) } catch { return }
			this.onPageMessage(c, ws, msg)
		})
		const gone = () => {
			if (c.ws !== ws) return
			c.ws = undefined
			c.ready = false
			for (const [rid, p] of c.pending) { clearTimeout(p.timer); p.resolve({ ok: false, error: 'the canvas page closed' }); c.pending.delete(rid) }
			this.broadcast({ type: 'canvas-state', id: c.id, text: 'closed', at: Date.now() })
			this.touch(c)
			this.canvases.get(c.id)?.emit('closed')
		}
		ws.on('close', gone)
		ws.on('error', gone)
	}

	private onPageMessage(c: CanvasRecord, ws: WebSocket, msg: any) {
		if (c.ws !== ws || !msg || typeof msg.type !== 'string') return
		switch (msg.type) {
			case 'hello': {
				c.size = { width: Number(msg.width) || 0, height: Number(msg.height) || 0 }
				c.theme = parseCanvasTheme(msg.theme) ?? c.theme
				this.broadcast({ type: 'canvas-state', id: c.id, text: 'open', at: Date.now() })
				this.touch(c)
				// It lost the host while its saved code changed: what it shows is old.
				if (c.stale && !msg.fresh) { this.reload(c); return }
				c.stale = false
				// A page that just loaded is blank: draw the saved code again, then let waiters in.
				// A page that only lost the host (it restarted) still has its drawing.
				void (msg.fresh ? this.replay(c, ws) : Promise.resolve()).finally(() => {
					if (c.ws !== ws || c.stale) return
					c.ready = true
					const waiters = c.waiters
					c.waiters = []
					waiters.forEach((w) => w())
					this.touch(c)
					this.canvases.get(c.id)?.emit('ready')
					this.emit('pageReady', c.id)
				})
				return
			}
			case 'size':
				c.size = { width: Number(msg.width) || 0, height: Number(msg.height) || 0 }
				this.touch(c)
				return
			case 'theme': {
				const theme = parseCanvasTheme(msg)
				if (theme) c.theme = theme
				this.touch(c)
				return
			}
			case 'result':
			case 'snapshot': {
				const map = msg.type === 'result' ? c.pending : this.snapshots
				const p = map.get(String(msg.requestId || ''))
				if (!p) return
				clearTimeout(p.timer)
				map.delete(String(msg.requestId))
				const { type, requestId, ...rest } = msg
				p.resolve(rest)
				return
			}
			case 'event': {
				const name = String(msg.name || 'event').slice(0, 100)
				const ev: CanvasEvent = { seq: ++c.seq, name, data: msg.data ?? null, at: Date.now() }
				c.events.push(ev)
				if (c.events.length > MAX_EVENTS) c.events.splice(0, c.events.length - MAX_EVENTS)
				this.broadcast({ type: 'canvas-event', id: c.id, name, text: JSON.stringify(ev.data ?? null).slice(0, 500), at: ev.at })
				this.canvases.get(c.id)?.emit('pageEvent', name, ev.data)
				this.emit('pageEvent', c.id, name, ev.data)
				return
			}
		}
	}

	/** Run the saved code in a page that just loaded. Stops when that page is gone or the saved code changed. */
	private async replay(c: CanvasRecord, ws: WebSocket) {
		const log = c.log
		c.replayErrors = []
		for (const code of [...log]) {
			if (c.ws !== ws || c.log !== log) return
			const answer = await this.rawEval(c, code, EVAL_TIMEOUT_MS)
			if (c.ws !== ws || c.log !== log) return
			if (answer.ok) continue
			c.replayErrors.push(String(answer.error))
			console.error(`[workbench] canvas ${c.id}: saved code failed again: ${answer.error}`)
		}
	}

	private sendTo(c: CanvasRecord, msg: Record<string, unknown>): boolean {
		if (!c.ws || c.ws.readyState !== 1) return false
		try { c.ws.send(JSON.stringify(msg)); return true } catch { return false }
	}

	/** Wait for the page to link (and finish its replay). */
	private waitForPage(c: CanvasRecord, ms: number): Promise<boolean> {
		if (c.ws && c.ws.readyState === 1 && c.ready) return Promise.resolve(true)
		return new Promise((resolve) => {
			const timer = setTimeout(() => { c.waiters = c.waiters.filter((w) => w !== done); resolve(false) }, ms)
			const done = () => { clearTimeout(timer); resolve(true) }
			c.waiters.push(done)
		})
	}

	private rawEval(c: CanvasRecord, code: string, timeoutMs: number): Promise<any> {
		const requestId = String(this.container.utils.uuid()).slice(0, 12)
		return new Promise((resolve) => {
			const timer = setTimeout(() => { c.pending.delete(requestId); resolve({ ok: false, error: `no answer after ${Math.round(timeoutMs / 1000)}s` }) }, timeoutMs)
			c.pending.set(requestId, { resolve, timer })
			if (!this.sendTo(c, { type: 'eval', requestId, code })) {
				clearTimeout(timer)
				c.pending.delete(requestId)
				resolve({ ok: false, error: 'the canvas page is not open' })
			}
		})
	}

	/** TypeScript, JSX and static imports in; the JavaScript the page runs out. */
	private toJs(code: string): string {
		return canvasCodeToJs(code, this.container.feature('transpiler'))
	}

	/** Where the page loads React from: this host, else the same luca version on unpkg. */
	private vendorBase(): string {
		if (this.vendorDir === null) this.vendorDir = findCanvasVendorDir(this.container)
		return this.vendorDir ? VENDOR_ROUTE : `${UNPKG}/luca@${this.lucaVersion}/dist/canvas-vendor/`
	}

	/** The project's components a canvas can import as `@project/<name>`. */
	components(): CanvasComponent[] {
		return listComponents(this.container)
	}

	/**
	 * Run code in a canvas page and give back its result. Code that ran
	 * without an error is saved unless `keep` is false.
	 */
	async eval(id: string, code: string, opts: { timeoutMs?: number; keep?: boolean; chat?: string } = {}): Promise<any> {
		this.load()
		const c = this.record(id)
		if (!c) return { ok: false, error: `no canvas ${id}. Make one with createCanvas.` }
		if (typeof code !== 'string' || !code.trim()) return { ok: false, error: 'code is required' }
		if (code.length > MAX_CODE) return { ok: false, error: `code is longer than ${MAX_CODE} characters` }
		if (!(await this.waitForPage(c, CONNECT_WAIT_MS))) {
			this.broadcastOpen(c, opts.chat)
			if (!(await this.waitForPage(c, CONNECT_WAIT_MS))) {
				return { ok: false, error: `the canvas page is not open. Open ${this.view(c).url} in Luca Desktop (or a browser) and try again.` }
			}
		}
		const js = this.toJs(code)
		const started = Date.now()
		const log = c.log
		const answer = await this.rawEval(c, js, Math.min(Math.max(1000, opts.timeoutMs ?? EVAL_TIMEOUT_MS), 120_000))
		// A reset or replace while it ran: the page it drew on is gone.
		if (answer.ok && opts.keep !== false && c.log === log) {
			c.log.push(js)
			if (c.log.length > MAX_LOG) c.log.splice(0, c.log.length - MAX_LOG)
			this.save(c)
			this.touch(c)
		}
		return { ...answer, ms: Date.now() - started }
	}

	/**
	 * A picture of the canvas. Luca Desktop answers with a screenshot of the
	 * whole page; without it the page copies its canvases (SVG and HTML are
	 * left out).
	 */
	async snapshot(id: string): Promise<any> {
		this.load()
		const c = this.record(id)
		if (!c) return { ok: false, error: `no canvas ${id}` }
		if (!(await this.waitForPage(c, CONNECT_WAIT_MS))) return { ok: false, error: 'the canvas page is not open' }
		const ask = (send: (requestId: string) => boolean, ms: number) => new Promise<any>((resolve) => {
			const requestId = String(this.container.utils.uuid()).slice(0, 12)
			const timer = setTimeout(() => { this.snapshots.delete(requestId); resolve(null) }, ms)
			this.snapshots.set(requestId, { resolve, timer })
			if (!send(requestId)) { clearTimeout(timer); this.snapshots.delete(requestId); resolve(null) }
		})
		// The app's snapshot leaves CSS filter out (canvas-bake.ts): the page bakes filters into its canvases first, and puts them back after.
		const baked = await this.rawEval(c, 'return window.__bakeFilters ? window.__bakeFilters() : 0', 3000)
		const desktop = await ask((requestId) => { this.broadcast({ type: 'canvas-snapshot', id: c.id, requestId, at: Date.now() }); return true }, DESKTOP_SNAPSHOT_WAIT_MS)
		if (baked?.ok && baked.value) void this.rawEval(c, 'return window.__unbakeFilters()', 3000)
		if (desktop?.dataUrl) return { ok: true, source: 'desktop', width: desktop.width ?? null, height: desktop.height ?? null, dataUrl: desktop.dataUrl }
		const page = await ask((requestId) => this.sendTo(c, { type: 'snapshot', requestId }), 10_000)
		if (page?.dataUrl) return { ok: true, source: 'page', partial: !!page.partial, width: page.width ?? null, height: page.height ?? null, dataUrl: page.dataUrl }
		return { ok: false, error: page?.error || 'no snapshot came back' }
	}

	/** Luca Desktop's answer to a `canvas-snapshot` frame. */
	answerSnapshot(body: any): { status: number; body: any } {
		const requestId = String(body?.requestId || '')
		const p = this.snapshots.get(requestId)
		if (!p) return { status: 404, body: { error: 'no snapshot was asked for with that id' } }
		const png = typeof body?.png === 'string' ? body.png : ''
		const dataUrl = typeof body?.dataUrl === 'string' && body.dataUrl.startsWith('data:image/') ? body.dataUrl : png ? `data:image/png;base64,${png}` : ''
		clearTimeout(p.timer)
		this.snapshots.delete(requestId)
		p.resolve(dataUrl ? { dataUrl, width: Number(body?.width) || null, height: Number(body?.height) || null } : { error: String(body?.error || 'empty snapshot') })
		return { status: 200, body: { ok: true } }
	}

	closeAll() {
		for (const c of this.records()) {
			for (const p of c.pending.values()) { clearTimeout(p.timer); p.resolve({ ok: false, error: 'the host closed' }) }
			c.pending.clear()
			try { c.ws?.close() } catch {}
			c.ws = undefined
		}
		for (const p of this.snapshots.values()) { clearTimeout(p.timer); p.resolve(null) }
		this.snapshots.clear()
	}

	// --- What the model knows of each canvas ---

	/** Per chat and canvas, the size and theme the model last heard. Key `<chat>\n<id>`. */
	private seen = new Map<string, { size: string; theme: string }>()

	private stageOf(c: CanvasRecord): CanvasStage {
		return { width: c.size?.width ?? null, height: c.size?.height ?? null, scheme: c.theme?.scheme ?? null, theme: c.theme?.name ?? null }
	}

	private signature(c: CanvasRecord): { size: string; theme: string } {
		return {
			size: c.size ? `${c.size.width}x${c.size.height}` : '',
			theme: c.theme ? `${c.theme.name}|${c.theme.scheme}|${canvasTokensText(c.theme.vars)}` : '',
		}
	}

	/**
	 * What a tool result tells the model about a canvas: `stage` always, and
	 * `tokens` (every `--al-*` value) when this chat has not had this theme
	 * yet. Remembers what it told, so the turn note only says what is new.
	 */
	report(id: string, chat?: string): { stage: CanvasStage; tokens?: Record<string, string> } | undefined {
		const c = this.record(id)
		if (!c) return undefined
		const now = this.signature(c)
		const key = `${chat ?? ''}\n${id}`
		const before = this.seen.get(key)
		const tokens = c.theme && (!before || before.theme !== now.theme) ? c.theme.vars : undefined
		if (chat) {
			if (!c.chats.has(chat)) { c.chats.add(chat); this.touch(c) }
			this.seen.set(key, now)
		}
		return { stage: this.stageOf(c), ...(tokens ? { tokens } : {}) }
	}

	/**
	 * A note for the start of a chat's next turn: one line per canvas the chat
	 * used whose size or theme changed since the model last heard, with the
	 * new tokens when the theme changed. Null when nothing changed.
	 */
	turnNote(chat: string): string | null {
		if (!chat) return null
		const lines: string[] = []
		for (const c of this.records()) {
			if (!c.chats.has(chat)) continue
			const key = `${chat}\n${c.id}`
			const before = this.seen.get(key)
			const now = this.signature(c)
			if (!before || (before.size === now.size && before.theme === now.theme)) continue
			this.seen.set(key, now)
			const parts: string[] = []
			if (before.size !== now.size && c.size) parts.push(`is now ${c.size.width}×${c.size.height} CSS px${before.size ? ` (was ${before.size.replace('x', '×')})` : ''}`)
			if (before.theme !== now.theme && c.theme) parts.push(`has the theme ${c.theme.name}${c.theme.scheme ? ` (${c.theme.scheme})` : ''}`)
			if (!parts.length) continue
			lines.push(`Canvas "${c.title}" (id ${c.id}) ${parts.join(' and ')}. Redraw what depends on it.`)
			if (before.theme !== now.theme && c.theme) lines.push(`Tokens: ${canvasTokensText(c.theme.vars)}`)
		}
		return canvasNote(lines)
	}

	// --- Assistant tools ---

	/**
	 * The tools a chat assistant gets: `assistant.use(host.toTools({ chat }))`.
	 * `chat` (the conversation id) tags the canvases they open with that chat,
	 * and the bundle's setup adds the canvas note to that assistant's turns.
	 */
	override toTools(opts: { chat?: string; only?: string[]; except?: string[] } = {}): ToolsBundle {
		const chat = opts.chat
		const schemas = {
			createCanvas: z.object({
				title: z.string().optional().describe('A short title for the canvas tile, like "Sales chart"'),
				id: z.string().optional().describe('Reopen the canvas with this id instead of making a new one'),
			}).describe('Make a canvas: a blank web page in a Luca Desktop tile that you draw on with canvasEval. It opens beside the chat. The page has the Luca web runtime (`container`), a full-size <canvas> (`canvas`, `ctx`), can load packages from unpkg, and has React (JSX works in canvasEval; mount(<App />) renders it with luca/react hooks) and Excalidraw (await excalidraw(target, mermaidOrSkeletons) for an editable whiteboard). Its ground and text follow the app theme. Returns its id, `components` (the project React components, import them as `@project/<name>`), `stage` (width and height in CSS px, scheme, theme name) and `tokens` (every --al-* theme value). Use var(--al-*) in CSS so a theme change restyles the page; use the hex values only where a library needs a real color. `canvas.allowDomains` lists the HTTPS hosts beyond localhost, Tailscale and unpkg the page may load from or call; anything else is blocked. Only a person can add one, in your config (config.canvas.allowDomains): tell them which host you need.'),
			canvasEval: z.object({
				id: z.string().describe('The canvas id from createCanvas'),
				code: z.string().describe('JavaScript, TypeScript or TSX to run in the page. `import` works: react, react-dom/client, luca/react (useContainer, useFeature, useStateValue, useEvent and more), luca, and @project/<Name> for a file in the project\'s components/ folder. mount(<App />) renders React on the stage inside the container provider; mount again to re-render. await excalidraw(target?, scene) makes an editable whiteboard from Mermaid source or element skeletons and resolves to its API: keep it on window. A single expression gives back its value; otherwise use `return`. Top-level await works. Globals: container (Luca web container), stage (the full-page div), canvas and ctx (the default 2d context, made on first use), unpkg(pkg) to import an ES module from unpkg, unpkg(pkg, globalName) for a UMD script, loadStylesheet(href), workbench.get(path) to read the host, mapTiles() for street map tiles ({ url, attribution, maxZoom } for a Leaflet tile layer; public tile servers do not load), emit(name, data) to send events back, theme.get("accent") for one token value, palette(n) for n chart colors from the theme. Local variables do not live past one call: keep what you need on window.'),
				timeoutMs: z.number().optional().describe('How long to wait for the result. Default 30000'),
				keep: z.boolean().optional().describe('Save this code so it runs again when the page reloads. Default true. Pass false for questions that draw nothing'),
			}).describe('Run code in a canvas page and get the result, console output, or the error. The answer has the current `stage`, and `tokens` when the theme is new to you.'),
			canvasSnapshot: z.object({
				id: z.string().describe('The canvas id'),
			}).describe('See the canvas: returns a PNG of the page. Use it after you draw, to check the result.'),
			canvasEvents: z.object({
				id: z.string().describe('The canvas id'),
				since: z.number().optional().describe('Only events after this seq'),
			}).describe('Events the page sent with emit(name, data), and page errors (name "error").'),
			listCanvases: z.object({}).describe('The canvases of this project, open or not.'),
			resetCanvas: z.object({
				id: z.string().describe('The canvas id'),
			}).describe('Make a canvas blank again: drop its saved code and reload the page.'),
			replaceCanvas: z.object({
				id: z.string().describe('The canvas to change. It keeps its id and its place on screen'),
				from: z.string().describe('The canvas to copy. It stays as it is'),
				title: z.string().optional().describe('A new title. Default: the title of the canvas it copies'),
			}).describe('Replace the contents of one canvas with a copy of another, in place. What the first canvas had is lost. Copies the saved code, not what a person typed or clicked since, and not code that ran with keep: false. `errors` lists copied code that failed. `missingDomains` lists hosts the other canvas may reach and this one may not: only a person can allow them. `ready` false: the page has not loaded yet.'),
		}
		const handlers = {
			createCanvas: async (args: { title?: string; id?: string }) => {
				const answer = this.create({ title: args?.title, id: args?.id, chat })
				if (answer.status !== 200) return answer.body
				const c = this.record(answer.body.canvas.id)!
				const open = await this.waitForPage(c, CONNECT_WAIT_MS)
				const components = this.components()
				return { ...answer.body, canvas: this.view(c), ready: open, ...this.report(c.id, chat), ...(components.length ? { components } : {}), note: open ? undefined : 'The page has not linked yet. canvasEval waits for it.' }
			},
			canvasEval: async (args: { id: string; code: string; timeoutMs?: number; keep?: boolean }) => {
				const id = String(args?.id || '')
				const answer = await this.eval(id, String(args?.code || ''), { timeoutMs: args?.timeoutMs, keep: args?.keep, chat })
				return { ...answer, ...this.report(id, chat) }
			},
			canvasSnapshot: async (args: { id: string }) => {
				const id = String(args?.id || '')
				const shot = await this.snapshot(id)
				if (!shot.ok) return shot
				const { dataUrl, ...rest } = shot
				return { ...rest, ...this.report(id, chat), images: [dataUrl] }
			},
			canvasEvents: async (args: { id: string; since?: number }) => this.events(String(args?.id || ''), Number(args?.since) || 0).body,
			listCanvases: async () => ({ canvases: this.list() }),
			resetCanvas: async (args: { id: string }) => (this.reset(String(args?.id || '')) ? { ok: true } : { ok: false, error: `no canvas ${args?.id}` }),
			replaceCanvas: async (args: { id: string; from: string; title?: string }) => {
				const id = String(args?.id || '')
				const answer = await this.replace(id, String(args?.from || ''), { title: args?.title, chat })
				return answer.ok ? { ...answer, ...this.report(id, chat) } : answer
			},
		}
		let names = Object.keys(schemas) as Array<keyof typeof schemas>
		if (opts.only) names = names.filter((n) => opts.only!.includes(n))
		if (opts.except) names = names.filter((n) => !opts.except!.includes(n))
		return {
			schemas: Object.fromEntries(names.map((n) => [n, schemas[n]])),
			handlers: Object.fromEntries(names.map((n) => [n, handlers[n]])),
			provider: { name: 'canvasHost', category: CanvasHost.category, stability: CanvasHost.stability, options: {}, totalToolCount: Object.keys(schemas).length, uuid: this.uuid },
			...(chat ? { setup: (consumer: any) => this.noteTurns(consumer, chat) } : {}),
		}
	}

	/** Domains each chat's assistant allows, from `config.canvas.allowDomains`. In memory; a tile saves its own copy. */
	private chatDomains = new Map<string, string[]>()

	/**
	 * Take a chat's allowed domains from its assistant's config: a person
	 * sets them (CORE.md frontmatter, `assistants/options.yml`, or `config`
	 * passed to `create()`), never the model. Canvases that chat opened
	 * follow a change on the next page load.
	 */
	private readAllowDomains(assistant: any, chat: string) {
		let raw: unknown
		try { raw = assistant?.config?.canvas?.allowDomains } catch {}
		const { domains, rejected } = canvasAllowDomains(raw)
		if (rejected.length) console.error(`[workbench] ${assistant?.name ?? 'assistant'}: config.canvas.allowDomains ignores ${rejected.join(', ')} (use host names like api.example.com or *.example.com)`)
		this.chatDomains.set(chat, domains)
		this.load()
		for (const c of this.records()) {
			if (c.openedBy !== chat || c.allowDomains.join(' ') === domains.join(' ')) continue
			c.allowDomains = domains
			this.save(c)
			this.touch(c)
		}
	}

	/**
	 * Put the canvas note before each user message of this chat, when one of
	 * its canvases changed size or theme since the model last heard. Runs as a
	 * beforeAsk interceptor, so it reaches every assistant, coding agents too.
	 */
	private noteTurns(assistant: any, chat: string) {
		this.readAllowDomains(assistant, chat)
		if (typeof assistant?.intercept !== 'function') return
		assistant.intercept('beforeAsk', async (ctx: { question: string | any[] }, next: () => Promise<void>) => {
			if (typeof ctx.question === 'string') {
				const note = this.turnNote(chat)
				if (note) ctx.question = `${note}\n\n${ctx.question}`
			}
			await next()
		})
	}
}
