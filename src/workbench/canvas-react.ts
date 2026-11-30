/**
 * React on a canvas page: one React for the page, the project's own
 * components, and canvas code that may use JSX and `import`.
 *
 * React ships CommonJS only, so unpkg can't give a page an ES module of it,
 * and two copies of React on one page break hooks. So luca builds its own
 * (`scripts/build-canvas-vendor.ts` -> `dist/canvas-vendor`), the host
 * serves it, and the page's import map points every bare `react` at it.
 *
 * Project components are the files in `<project>/components`. The page
 * imports `@project/Board`; the host bundles `components/Board.tsx` on the
 * spot with React left external, so a component shares the page's React and
 * the `luca/react` container context.
 */
import { findWebBundle } from '../web/runtime-bundle.js'

/** Bare specifier -> file in dist/canvas-vendor. Keep in step with scripts/build-canvas-vendor.ts. */
export const CANVAS_VENDOR: Record<string, string> = {
	'react': 'react.mjs',
	'react/jsx-runtime': 'react-jsx-runtime.mjs',
	'react/jsx-dev-runtime': 'react-jsx-dev-runtime.mjs',
	'react-dom': 'react-dom.mjs',
	'react-dom/client': 'react-dom-client.mjs',
	'luca/react': 'luca-react.mjs',
	'@excalidraw/excalidraw': 'excalidraw.mjs',
}

const VENDOR_TYPES: Record<string, string> = {
	'.mjs': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.woff2': 'font/woff2',
	'.woff': 'font/woff',
	'.ttf': 'font/ttf',
}

/**
 * A request path under the vendor route, checked: plain segments only, and a
 * file type the vendor folder has. Gives the relative path and its type. Pure.
 */
export function vendorFile(segments: string[]): { rel: string; type: string } | undefined {
	if (!segments.length || segments.some((s) => !/^[\w][\w.-]*$/.test(s) || s.includes('..'))) return undefined
	const last = segments[segments.length - 1]!
	const ext = last.slice(last.lastIndexOf('.'))
	const type = VENDOR_TYPES[ext]
	return type ? { rel: segments.join('/'), type } : undefined
}

/** What a component bundle leaves to the page's import map. */
export const COMPONENT_EXTERNALS = [...Object.keys(CANVAS_VENDOR), 'luca', 'luca/web', '@project/*']

/** The path the host serves the vendor files at. `_` can't start a canvas id, so no canvas shadows it. */
export const VENDOR_ROUTE = '/canvas/_vendor/'
/** The path the host serves project components at: `/canvas/_components/<key>/<Name>`. */
export const COMPONENTS_ROUTE = '/canvas/_components/'

/** The folder of vendor files on this machine: beside the web runtime. */
export function findCanvasVendorDir(container: any): string | undefined {
	const bundle = findWebBundle(container)
	if (!bundle) return undefined
	const dir = container.paths.resolve(container.paths.dirname(bundle), 'canvas-vendor')
	const fs = container.feature('fs')
	try { return fs.exists(container.paths.resolve(dir, 'react.mjs')) ? dir : undefined } catch { return undefined }
}

/**
 * The page's import map. `vendorBase` is the local route, or unpkg when this
 * machine has no build. The key goes in the component path, since a prefix
 * mapping can't add a query string. Pure.
 */
export function canvasImportMap(opts: { key: string; vendorBase: string }): { imports: Record<string, string> } {
	const k = encodeURIComponent(opts.key)
	const imports: Record<string, string> = {}
	for (const [spec, file] of Object.entries(CANVAS_VENDOR)) imports[spec] = opts.vendorBase + file
	imports['luca'] = `/canvas/runtime/luca.mjs?key=${k}`
	imports['luca/web'] = imports['luca']
	imports['@project/'] = `${COMPONENTS_ROUTE}${k}/`
	return { imports }
}

/** The `<script type="importmap">` text, and the CSP hash that lets it run. */
export function importMapScript(map: { imports: Record<string, string> }): { text: string; hash: string } {
	const text = JSON.stringify(map)
	const hasher = new Bun.CryptoHasher('sha256')
	hasher.update(text)
	return { text, hash: `'sha256-${hasher.digest('base64')}'` }
}

// --- Canvas code ---

/** `a, b as c, type T` -> `a, b: c`. Pure. */
function namedToDestructure(names: string): string {
	return names.split(',').map((s) => s.trim()).filter((s) => s && !/^type\s/.test(s))
		.map((s) => s.replace(/^(\S+)\s+as\s+(\S+)$/, '$1: $2')).join(', ')
}

/**
 * Static imports become dynamic ones, so canvas code can `import` like a
 * module although it runs as a function body. The page's import map
 * resolves the names. `import type` lines go. Pure.
 *
 * - `import X from 'm'` -> `const { default: X } = await import('m')`
 * - `import * as N from 'm'` -> `const N = await import('m')`
 * - `import X, { a, b as c } from 'm'` -> `const { default: X, a, b: c } = await import('m')`
 * - `import 'm'` -> `await import('m')`
 */
export function rewriteStaticImports(code: string): string {
	let out = code.replace(/^([ \t]*)import\s+(?!\()(type\s+)?([^;'"]*?)\s+from\s+(['"])([^'"\n]+)\4[ \t]*;?/gm, (_all, indent: string, isType: string | undefined, clause: string, _q: string, spec: string) => {
		if (isType) return indent
		const from = `await import(${JSON.stringify(spec)})`
		const clean = clause.trim()
		const star = /^(?:([\w$]+)\s*,\s*)?\*\s+as\s+([\w$]+)$/.exec(clean)
		if (star) return `${indent}const ${star[2]} = ${from}` + (star[1] ? `; const ${star[1]} = ${star[2]}.default` : '')
		const m = /^([\w$]+)?\s*,?\s*(?:\{([\s\S]*)\})?$/.exec(clean)
		if (!m) return _all
		const parts: string[] = []
		if (m[1]) parts.push(`default: ${m[1]}`)
		if (m[2] !== undefined) { const named = namedToDestructure(m[2]); if (named) parts.push(named) }
		if (!parts.length) return `${indent}${from}`
		return `${indent}const { ${parts.join(', ')} } = ${from}`
	})
	out = out.replace(/^([ \t]*)import\s+(['"])([^'"\n]+)\2[ \t]*;?/gm, (_all, indent: string, _q: string, spec: string) => `${indent}await import(${JSON.stringify(spec)})`)
	return out
}

const WRAP_OPEN = 'async function __canvas__() {\n'
/** `boot.js` defines it: it loads React and gives `{ h, F }`. */
const JSX_FACTORY = '__lucaJsx'

/**
 * Canvas code in, the JavaScript the page runs out. TypeScript and JSX are
 * compiled; JSX calls the page's React, loaded on first use. The code is
 * wrapped in a function to compile it, so a top-level `return` is fine.
 * Code that doesn't compile goes through as it is: the page reports the error.
 */
export function canvasCodeToJs(code: string, transpiler: { transformSync(code: string, opts: any): { code: string } }): string {
	const source = rewriteStaticImports(code)
	const wrapped = `${WRAP_OPEN}${source}\n}`
	for (const loader of ['tsx', 'ts'] as const) {
		let out: string
		try {
			out = transpiler.transformSync(wrapped, { loader, jsxFactory: `${JSX_FACTORY}.h`, jsxFragmentFactory: `${JSX_FACTORY}.F` }).code
		} catch { continue }
		const m = /^\s*async function __canvas__\(\) \{\n?([\s\S]*)\}\s*$/.exec(out)
		if (!m) continue
		let body = m[1]!
		if (new RegExp(`\\b${JSX_FACTORY}\\.`).test(body)) body = `const ${JSX_FACTORY} = await window.${JSX_FACTORY}();\n${body}`
		return body
	}
	return source
}

// --- Project components ---

export type CanvasComponent = { name: string; import: string; description?: string }

const COMPONENT_EXT = ['.tsx', '.jsx', '.ts', '.js']
const COMPONENT_NAME = /^[A-Za-z][\w-]{0,79}$/

/** The first JSDoc block of a file, as plain text. Pure. */
export function leadingJsdoc(source: string): string | undefined {
	const m = /^\s*(?:(?:import|export)\b[^\n]*\n|\/\/[^\n]*\n|\s)*?\/\*\*([\s\S]*?)\*\//.exec(source) || /\/\*\*([\s\S]*?)\*\//.exec(source)
	if (!m) return undefined
	const text = m[1]!.split('\n').map((l) => l.replace(/^\s*\*\s?/, '')).filter((l) => !/^@/.test(l.trim())).join(' ').replace(/\s+/g, ' ').trim()
	return text ? text.slice(0, 300) : undefined
}

/** The project's components folder. */
export function componentsDir(container: any): string {
	return container.paths.resolve(container.cwd, 'components')
}

/** The file for a component name: `Board.tsx`, or `Board/index.tsx`. */
export function componentFile(container: any, name: string): string | undefined {
	const bare = name.replace(/\.m?js$/, '')
	if (!COMPONENT_NAME.test(bare)) return undefined
	const fs = container.feature('fs')
	const dir = componentsDir(container)
	for (const base of [bare, `${bare}/index`]) {
		for (const ext of COMPONENT_EXT) {
			const file = container.paths.resolve(dir, base + ext)
			try { if (fs.exists(file) && !fs.isDirectory(file)) return file } catch {}
		}
	}
	return undefined
}

/** The components a canvas can import, with what each file's JSDoc says. */
export function listComponents(container: any): CanvasComponent[] {
	const fs = container.feature('fs')
	const dir = componentsDir(container)
	let entries: string[] = []
	try { if (!fs.exists(dir)) return [] ; entries = fs.readdirSync(dir) } catch { return [] }
	const out: CanvasComponent[] = []
	const seen = new Set<string>()
	for (const entry of entries.sort()) {
		const name = entry.replace(/\.(tsx|jsx|ts|js)$/, '')
		if (seen.has(name) || /\.(test|spec|d)$/.test(name)) continue
		const file = componentFile(container, name)
		if (!file) continue
		seen.add(name)
		let description: string | undefined
		try { description = leadingJsdoc(String(fs.readFile(file))) } catch {}
		out.push({ name, import: `@project/${name}`, ...(description ? { description } : {}) })
	}
	return out
}
