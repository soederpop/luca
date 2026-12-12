/**
 * A new rest client from an OpenAPI spec, for the new client tile: what the
 * spec offers, and the plan that writes `clients/<name>.ts` with the calls
 * the person picked. `openapi.toClient()` writes the code. This reads the
 * spec, checks the name and plans the one file, as every workbench write is
 * planned (`changes.ts`).
 */
import type { EndpointInfo, OpenAPI } from '../agi/features/openapi.js'
import { methodNames, operationId, specBaseURL, type OpenAPIClientMethod } from '../agi/features/openapi-client.js'
import { digestOf, emptyView, finish, plannedFile, type ChangeView, type Plan } from './changes.js'
import { displayPath } from './origins.js'
import type { Origins } from './views.js'

export type SpecCall = {
	/** `GET /pets/{petId}` */
	id: string
	method: string
	path: string
	/** The method it becomes, unless renamed. */
	name: string
	summary: string
	group: string
	deprecated: boolean
}

export type SpecView = {
	/** The spec's address, completed from what was typed. Later requests send this. */
	url: string
	title: string
	version: string
	description: string
	/** Empty when the spec names no server: the person gives one. */
	baseURL: string
	suggestedName: string
	count: number
	/** Calls in group order, so the tile draws the list as sent. */
	calls: SpecCall[]
	text: string
}

export type NewClientRequest = {
	url: string
	name: string
	baseURL?: string
	/** Call ids (`GET /pets`). */
	calls: string[]
	/** Method names by call id, for the ones the person renamed. */
	names?: Record<string, string>
	overwrite?: boolean
	digest?: string
}

export type NewClientView = {
	change: ChangeView
	/** The registry id: `bikeShop`. */
	id: string
	/** The file's text, cut for drawing when it is long. The whole of it is written. */
	code: string
	methods: OpenAPIClientMethod[]
	env: string[]
}

const LOAD_TIMEOUT_MS = 60_000
/** All of GitHub's calls make 32 000 lines. */
const SHOWN_LINES = 800

/**
 * The spec address from what was typed: a URL, a file of the project, or a
 * host with no scheme (`localhost:3000`, `api.example.com/openapi.json`).
 */
export function specAddress(container: any, typed: unknown): string {
	// A URL pasted after a typed scheme: https://https://api.example.com
	const text = typeof typed === 'string' ? typed.trim().replace(/^https?:\/\/(?=https?:\/\/)/i, '') : ''
	if (!text || /^https?:\/\/$/i.test(text)) throw new Error('Give the address of an OpenAPI spec: https://api.example.com/openapi.json')
	if (/^https?:\/\//i.test(text)) return text
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) throw new Error('The address must be http, https or a file of the project')
	const file = container.paths.resolve(text.replace(/^~(?=\/)/, container.feature('os').homedir))
	if (container.feature('fs').exists(file)) return file
	const host = text.split('/')[0]!
	if (/\s/.test(text) || !(/\./.test(host) || /^localhost(:\d+)?$/i.test(host) || /:\d+$/.test(host)) || /^[./]/.test(text)) throw new Error(`No file or address "${text}"`)
	return `${/^(localhost|127\.|\[::1\])/i.test(host) ? 'http' : 'https'}://${text}`
}

async function loaded(container: any, typed: unknown, again = false): Promise<OpenAPI> {
	// One instance per address: the feature cache keeps a spec between the picker and the preview.
	const api = container.feature('openapi', { url: specAddress(container, typed) }) as OpenAPI
	if (!api.spec || again) {
		let timer: any
		await Promise.race([
			api.load(),
			new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`The spec did not arrive in ${LOAD_TIMEOUT_MS / 1000} s`)), LOAD_TIMEOUT_MS) }),
		]).finally(() => clearTimeout(timer))
	}
	return api
}

function groupOf(ep: EndpointInfo): string {
	return ep.tags[0] || ep.path.split('/').filter((p) => p && !p.startsWith('{') && !/^v\d+$/i.test(p))[0] || 'other'
}

/** `Swagger Petstore - OpenAPI 3.0` is `petstore`. A title that says too much gives way to the host's name. */
export function suggestName(title: string, baseURL: string, taken: (id: string) => boolean, camelCase: (s: string) => string): string {
	const words = title
		.replace(/\b(open ?api|swagger|rest(ful)?|http|api|apis|service|server|specification|spec|documentation|docs|the|reference)\b/gi, ' ')
		.replace(/\bv?\d+(\.\d+)*\b/gi, ' ')
		.match(/[A-Za-z][A-Za-z0-9]*/g) ?? []
	let name = words.length && words.length <= 3 ? camelCase(words.join(' ').toLowerCase()) : ''
	if (!name) {
		try {
			const labels = new URL(baseURL).hostname.split('.').filter((l) => !/^(api|www|rest|app|\d+)$/i.test(l))
			name = camelCase(labels.length > 1 ? labels[labels.length - 2]! : labels[0] ?? '')
		} catch {}
	}
	if (!/^[a-z]/i.test(name)) name = 'newClient'
	if (!taken(name)) return name
	for (let n = 1; ; n++) {
		const next = `${name}Api${n > 1 ? n : ''}`
		if (!taken(next)) return next
	}
}

/** What a spec offers: every call with the method it would become, by group. */
export async function specView(container: any, typed: unknown, again = false): Promise<SpecView> {
	const api = await loaded(container, typed, again)
	const url = String(api.options.url)
	const names = methodNames(api.endpoints)
	const groups = new Map<string, SpecCall[]>()
	for (const ep of api.endpoints) {
		const group = groupOf(ep)
		if (!groups.has(group)) groups.set(group, [])
		groups.get(group)!.push({
			id: operationId(ep), method: ep.method.toUpperCase(), path: ep.path, name: names.get(operationId(ep))!,
			summary: (ep.summary || ep.description).replace(/\s+/g, ' ').trim().slice(0, 160), group, deprecated: ep.deprecated,
		})
	}
	const calls = [...groups.values()].flat()
	const title = String(api.info.title || 'Untitled API')
	const baseURL = specBaseURL(api.spec, url)
	return {
		url, title, version: String(api.info.version ?? ''),
		description: String(api.info.summary || api.info.description || '').replace(/\s+/g, ' ').trim().slice(0, 300),
		baseURL,
		suggestedName: suggestName(title, baseURL || url, (id) => !!container.clients.has(id), container.utils.stringUtils.camelCase),
		count: calls.length, calls,
		text: `${calls.length} call${calls.length === 1 ? '' : 's'} in ${groups.size} group${groups.size === 1 ? '' : 's'}`,
	}
}

/** The plan for one new client file. Throws with a line to show when the request makes no client. */
export async function planNewClient(container: any, origins: Origins, req: NewClientRequest): Promise<{ plan: Plan; view: NewClientView; file: string }> {
	const { camelCase, kebabCase } = container.utils.stringUtils
	const id = camelCase(String(req.name ?? ''))
	if (!/^[a-z][A-Za-z0-9]*$/.test(id)) throw new Error('Name the client with letters and numbers: bikeShop')
	if (!Array.isArray(req.calls) || !req.calls.length) throw new Error('Pick at least one call')

	const api = await loaded(container, req.url)
	// The source is written in the file's header: a spec on disk by its place in the project, never this machine's path.
	const address = String(api.options.url)
	const source = /^https?:/i.test(address) ? address : address.startsWith(`${container.cwd}/`) ? address.slice(String(container.cwd).length + 1) : container.paths.basename(address)
	const made = api.toClient({ name: id, source, operations: req.calls, names: req.names ?? {}, ...(req.baseURL ? { baseURL: req.baseURL } : {}) })

	const fs = container.feature('fs')
	const cwd = String(container.cwd)
	const home = String(container.feature('os').homedir)
	const change = emptyView('create', `New client ${id}`)
	const plan: Plan = { view: change, writes: [], allowedRoots: [container.paths.resolve(cwd, 'clients')] }

	let file = container.paths.resolve(cwd, 'clients', `${kebabCase(id)}.ts`)
	if (container.clients.has(id)) {
		const origin = origins.of('clients', id)
		// The same name in another of the project's client files: that one is the client to write over.
		if (origin.kind === 'own' && origin.file) file = origin.file
		else change.blocked = origin.kind === 'builtin' ? `Luca already has a client named ${id}. Pick another name` : `This project already loads a client named ${id}, ${origin.label}. Pick another name`
	}
	let before: string | null = null
	try { before = fs.exists(file) ? String(fs.readFile(file)) : null } catch {}
	if (before !== null && before !== made.code) change.clashes.push(`${displayPath(file, home, cwd)} exists. Your edits in it would be lost`)
	change.summary = `${made.methods.length} method${made.methods.length === 1 ? '' : 's'} from ${api.info.title || api.options.url}`
	change.notes = made.notes
	change.files.push(plannedFile(file, home, before, made.code, undefined, cwd))
	if (!change.blocked && before !== made.code) plan.writes.push({ path: file, content: made.code })
	finish(change, plan.writes, req.overwrite === true)
	change.digest = digestOf(plan.writes, { overwrite: req.overwrite === true, before })
	const lines = made.code.split('\n')
	const code = lines.length > SHOWN_LINES ? [...lines.slice(0, SHOWN_LINES), `// … ${lines.length - SHOWN_LINES} more lines`].join('\n') : made.code
	return { plan, file, view: { change, id, code, methods: made.methods, env: made.env } }
}
