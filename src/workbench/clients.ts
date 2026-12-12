/**
 * The clients of the project's `clients` registry, made and watched from
 * the clients tile. Each instance lives in the workbench host's container,
 * so the console, the inspector and the tile see the same object.
 *
 * Every instance in the list keeps a call log. A rest client's log is its
 * `request` and `response` events, which arrive already redacted. Any other
 * client logs the events it emits, by name.
 */
import { z } from 'zod'
import { Feature } from '../node/feature.js'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../schemas/base.js'
import { allHelperInstances } from '../container.js'
import { RestClient, isPlainObject, redactRestPayload } from '../clients/rest.js'
import { valueTree, type TreeNode } from './console.js'
import { methodsOf, parseArgs, displayText, type WorkbenchMethod } from './views.js'
import { parseServerOptions } from './servers.js'
import type { Origins } from './views.js'
import { refreshHelperDocs } from './helper-docs.js'
import { applyPlan } from './changes.js'
import { planNewClient, specView, type NewClientRequest } from './openapi-clients.js'

export type ClientOption = { name: string; type: string; description: string }

export type ClientKind = {
	id: string
	/** `clients.rest`. */
	title: string
	summary: string
	options: ClientOption[]
	/** What the create prompt says: how to type the options. */
	optionsHint: string
	/** The class is a rest client, so its calls are logged as HTTP. */
	rest: boolean
	/** The inspector tile of this client class. */
	address: string
	/** How many instances of it are in the list now. */
	instances: number
	origin?: any
}

export type ClientInstance = {
	/** The instance's uuid. */
	key: string
	id: string
	/** `rest api.example.com`. */
	title: string
	baseURL: string | null
	rest: boolean
	/** `workbench`: made from this tile. `project`: the project's own code made it. */
	by: 'workbench' | 'project'
	optionsText: string
	calls: number
	failures: number
	/** Status of the last finished call, when it had one. */
	lastStatus: number | null
	lastAt: number | null
	address: string
}

export type ClientHeader = { name: string; value: string }

/** A body or a query, ready to draw: as text, and as a tree when it is an object. */
export type ClientPayload = { kind: 'json' | 'text' | 'empty'; text: string; tree: TreeNode | null }

export type ClientLogEntry = {
	id: string
	kind: 'http' | 'event'
	at: number
	ok: boolean
	pending: boolean
	/** HTTP only. */
	method?: string
	url?: string
	fullUrl?: string
	status?: number | null
	statusText?: string | null
	/** `2xx` … `5xx`, `cache`, or `error` for a connection failure. */
	statusClass?: string
	ms?: number | null
	cached?: boolean
	error?: string | null
	requestHeaders?: ClientHeader[]
	params?: ClientPayload
	body?: ClientPayload
	responseHeaders?: ClientHeader[]
	response?: ClientPayload
	/**
	 * HTTP only: the request as a line the send prompt reads back
	 * (`POST /bikes {"color":"red"}`). Redacted values stay redacted.
	 */
	line?: string
	/** Event only: the event's name and its arguments as text. */
	name?: string
	text?: string
}

export type ClientsView = { kinds: ClientKind[]; instances: ClientInstance[]; text: string }

export type ClientDetail = {
	instance: ClientInstance
	summary: string
	methods: WorkbenchMethod[]
	log: ClientLogEntry[]
	/** The console scope bound to this instance (`api`). */
	consoleSession: string
}

type Tracked = {
	key: string
	instance: any
	id: string
	by: 'workbench' | 'project'
	log: ClientLogEntry[]
	calls: number
	failures: number
	off: () => void
}

const HOOKS = new Set(['beforeRequest', 'afterInitialize'])
const LOG_SIZE = 200
const TEXT_MAX = 20_000
const CALL_TIMEOUT_MS = 30_000
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

function firstLine(text: unknown, max = 220): string {
	const s = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
	const m = /^(.{20,}?[.!?])(\s|$)/.exec(s)
	const line = m ? m[1]! : s
	return line.length > max ? line.slice(0, max - 1) + '…' : line
}

function short(value: any, max = 80): string {
	if (value === null || value === undefined) return String(value)
	let text: string
	if (typeof value === 'string') text = value
	else { try { text = JSON.stringify(value) } catch { text = String(value) } }
	return text.length > max ? text.slice(0, max - 1) + '…' : text
}

function cap(text: string): string {
	return text.length > TEXT_MAX ? text.slice(0, TEXT_MAX) + `\n… ${text.length - TEXT_MAX} more characters` : text
}

/** A body, query or response, shaped to draw. */
export function clientPayload(value: any): ClientPayload {
	if (value === undefined || value === null || value === '') return { kind: 'empty', text: '', tree: null }
	if (typeof value === 'object' && (Array.isArray(value) || isPlainObject(value))) {
		if (!Array.isArray(value) && Object.keys(value).length === 0) return { kind: 'empty', text: '', tree: null }
		let text = ''
		try { text = JSON.stringify(value, null, 2) } catch { text = String(value) }
		const tree = valueTree(value)
		for (const child of tree.children ?? []) if (child.children) child.open = true
		return { kind: 'json', text: cap(text), tree }
	}
	return { kind: 'text', text: cap(typeof value === 'string' ? value : String(value)), tree: null }
}

function headerList(headers: Record<string, string> | undefined): ClientHeader[] {
	return Object.entries(headers ?? {}).map(([name, value]) => ({ name, value })).sort((a, b) => a.name.localeCompare(b.name))
}

function joinUrl(base: string, url: string): string {
	if (/^https?:\/\//i.test(url)) return url
	if (!base || base === '/') return url
	return base.replace(/\/+$/, '') + '/' + url.replace(/^\/+/, '')
}

/** True when the URL points at this Mac. */
export function isLoopbackUrl(url: string): boolean {
	try {
		const host = new URL(url).hostname.replace(/^\[|\]$/g, '')
		return host === 'localhost' || host === '::1' || /^127\./.test(host) || host.endsWith('.localhost')
	} catch {
		// A relative base URL goes nowhere off this Mac by itself.
		return !/^[a-z]+:\/\//i.test(url)
	}
}

/**
 * A request the tile is about to send that changes something somewhere
 * else: not GET, HEAD or OPTIONS, and not to this Mac. The tile asks first.
 */
export function needsConfirm(method: string, baseURL: string, url: string): boolean {
	if (SAFE_METHODS.has(method.toUpperCase())) return false
	return !isLoopbackUrl(joinUrl(baseURL, url))
}

/**
 * What the user typed to make a client, as options. A URL alone is the
 * base URL. Otherwise as the servers tile reads it: name=value pairs or a
 * JSON object. Throws with a line to show.
 */
export function parseClientOptions(text: unknown): Record<string, any> {
	if (typeof text === 'string' && /^\s*https?:\/\/\S+\s*$/i.test(text)) return { baseURL: text.trim() }
	if (typeof text === 'string' && /^\s*https?:\/\//i.test(text)) {
		const [url, ...rest] = text.trim().split(/\s+/)
		return { baseURL: url, ...parseServerOptions(rest.join(' ')) }
	}
	const options = parseServerOptions(text)
	if ('port' in options && Object.keys(options).length === 1 && typeof text === 'string' && /^\s*\d+\s*$/.test(text)) {
		// A bare number is a local port: a client of a server on this Mac.
		return { baseURL: `http://localhost:${options.port}` }
	}
	return options
}

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
/** Methods whose JSON goes in the query; the rest send it as the body. */
const QUERY_METHODS = new Set(['GET', 'HEAD', 'DELETE', 'OPTIONS'])

export type ParsedRequestLine = { method: string; url: string; params?: any; body?: any }

/**
 * A request as the user typed it: `POST /bikes {"color":"red"}`,
 * `get /bikes {"page":2}`, or `/bikes` (a GET). The JSON goes in the query
 * for GET, HEAD, DELETE and OPTIONS, else in the body. Throws with a line
 * to show.
 */
export function parseRequestLine(line: unknown): ParsedRequestLine {
	const text = typeof line === 'string' ? line.trim() : ''
	if (!text) throw new Error('Type a path, or a method and a path: POST /bikes {"color":"red"}')
	let rest = text
	let method = 'GET'
	const first = /^(\S+)\s*/.exec(text)!
	if (METHODS.includes(first[1]!.toUpperCase())) {
		method = first[1]!.toUpperCase()
		rest = text.slice(first[0].length)
	}
	if (!rest) throw new Error(`${method} needs a path`)
	const space = rest.search(/\s/)
	const url = space < 0 ? rest : rest.slice(0, space)
	const tail = space < 0 ? '' : rest.slice(space).trim()
	const out: ParsedRequestLine = { method, url }
	if (tail) {
		let value: any
		try { value = JSON.parse(tail) } catch { throw new Error(`Not valid JSON: ${tail}`) }
		if (QUERY_METHODS.has(method)) out.params = value
		else out.body = value
	}
	return out
}

export const ClientWorkbenchStateSchema = FeatureStateSchema.extend({
	instances: z.number().default(0).describe('How many client instances the tile lists'),
}).describe('The clients tile of the workbench host')
export type ClientWorkbenchState = z.infer<typeof ClientWorkbenchStateSchema>
export const ClientWorkbenchOptionsSchema = FeatureOptionsSchema.extend({}).describe('Options for the clients tile')
export type ClientWorkbenchOptions = z.infer<typeof ClientWorkbenchOptionsSchema>

/**
 * The clients tile of the workbench host: makes client instances in the
 * host's container, keeps a call log for each, sends raw requests through
 * a rest client, and calls its named methods.
 *
 * Workbench only: registered when the workbench host loads.
 *
 * @example
 * ```typescript
 * const clients = container.feature('clientWorkbench')
 * const made = clients.create('rest', 'https://api.example.com json=true')
 * await clients.send(made.key, { method: 'GET', url: '/bikes' })
 * clients.detail(made.key)?.log[0]?.status
 * ```
 */
export class ClientWorkbench extends Feature<ClientWorkbenchState, ClientWorkbenchOptions> {
	static override shortcut = 'features.clientWorkbench' as const
	static override stability = 'experimental' as const
	static override category = 'networking' as const
	static override stateSchema = ClientWorkbenchStateSchema
	static override optionsSchema = ClientWorkbenchOptionsSchema
	static override eventsSchema = FeatureEventsSchema.extend({
		changed: z.tuple([]).describe('An instance came or went, or its counts changed'),
		entry: z.tuple([z.string().describe('The instance key'), z.any().describe('The log entry, new or updated')]).describe('A call log entry was added or finished'),
	})
	static { Feature.register(this, 'clientWorkbench') }

	override get initialState(): ClientWorkbenchState {
		return { ...super.initialState, instances: 0 }
	}

	private tracked = new Map<string, Tracked>()
	/** Instances taken off the list: the sweep of project-made clients leaves them off. */
	private dismissed = new Set<string>()
	/** Set by the host: where each client class comes from. */
	origins?: () => Origins
	/** Set by the host: the project has a new helper file, so read the origins again. */
	originsChanged?: () => void

	/** Read the JSDoc of the project's own clients. Call it before `view` or `detail`. */
	async refreshDocs(only?: string): Promise<void> {
		const origins = this.origins?.()
		if (!origins) return
		const ids: string[] = only ? [only] : [...((this.container as any).clients?.available ?? [])]
		for (const id of ids) await refreshHelperDocs(this.container, 'clients', origins.of('clients', id) as any)
	}

	/** What an OpenAPI spec offers, for the new client tile. */
	async inspectSpec(url: unknown, again = false): Promise<{ status: number; body: any }> {
		try { return { status: 200, body: await specView(this.container, url, again) } } catch (err: any) { return { status: 400, body: { error: String(err?.message ?? err) } } }
	}

	/** The file a new client would be, and its plan. Writes nothing. */
	async previewNew(req: NewClientRequest): Promise<{ status: number; body: any }> {
		try { return { status: 200, body: (await planNewClient(this.container, this.origins!(), req)).view } } catch (err: any) { return { status: 400, body: { error: String(err?.message ?? err) } } }
	}

	/**
	 * Write a new client's file, load it, and list an instance of it. Takes
	 * the preview's digest. One written over another needs a host restart:
	 * a class that is registered stays until then.
	 */
	async applyNew(req: NewClientRequest): Promise<{ status: number; body: any }> {
		let planned
		try { planned = await planNewClient(this.container, this.origins!(), req) } catch (err: any) { return { status: 400, body: { error: String(err?.message ?? err) } } }
		const { plan, view, file } = planned
		if (req.digest !== view.change.digest) return { status: 409, body: { error: 'The file changed since the preview. Look at it again.', view } }
		if (!view.change.ok) return { status: 409, body: { error: view.change.blocked || 'The file exists. Confirm to write over it', view } }
		const replaces = (this.container as any).clients.has(view.id)
		const fs = this.container.feature('fs')
		const fresh = !fs.exists(file)
		applyPlan(this.container, plan)
		const written = view.change.files.map((f) => f.display)
		if (replaces) return { status: 200, body: { ok: true, id: view.id, key: null, written, restart: true, text: `Wrote ${written[0]}. The host restarts to load it.` } }
		try {
			await this.container.feature('helpers').loadFile('clients', file)
		} catch (err: any) {
			// A file that does not load would fail at every start. Do not leave a new one behind.
			if (fresh) fs.rmSync(file)
			return { status: 422, body: { error: `The client did not load${fresh ? ', so its file was not kept' : ''}: ${err?.message ?? err}` } }
		}
		this.originsChanged?.()
		const made = this.create(view.id, '')
		return { status: 200, body: { ok: true, id: view.id, key: made.body.instance?.key ?? null, written, restart: false, text: `Wrote ${written[0]}` } }
	}

	private introspection(id: string): any {
		try { return (this.container as any).clients.introspect(id) } catch { return undefined }
	}

	private isRestClass(id: string): boolean {
		try {
			const ctor = (this.container as any).clients.lookup(id)
			return ctor === RestClient || ctor?.prototype instanceof RestClient
		} catch { return false }
	}

	private baseURLOf(instance: any): string | null {
		try { return typeof instance?.baseURL === 'string' ? instance.baseURL : null } catch { return null }
	}

	private optionsText(instance: any): string {
		let options: Record<string, any> = {}
		try { options = { ...(instance.options ?? {}) } } catch {}
		for (const key of ['cached', '_cacheKey', 'name', 'baseURL']) delete options[key]
		// A client may take its token as an option, and this line is on screen.
		const pairs = Object.entries(redactRestPayload(options)).filter(([, v]) => v !== undefined)
		return pairs.length ? pairs.map(([k, v]) => `${k}=${short(v)}`).join('  ') : 'default options'
	}

	/** Client instances the project's own code made in this container, by uuid. */
	private others(): Array<{ instance: any; id: string }> {
		const out: Array<{ instance: any; id: string }> = []
		let all: any[] = []
		try { all = allHelperInstances() as any[] } catch {}
		for (const h of all) {
			try {
				const shortcut = String(h?.shortcut ?? '')
				if (!shortcut.startsWith('clients.')) continue
				if (h.context?.container && h.context.container !== this.container) continue
				out.push({ instance: h, id: shortcut.slice('clients.'.length) })
			} catch {}
		}
		return out
	}

	/** Start logging an instance. Safe to call twice. */
	private track(instance: any, id: string, by: Tracked['by']): Tracked {
		const key = String(instance.uuid)
		const known = this.tracked.get(key)
		if (known) return known
		const t: Tracked = { key, instance, id, by, log: [], calls: 0, failures: 0, off: () => {} }
		const rest = instance instanceof RestClient
		const listener = (event: string, ...args: any[]) => {
			try { this.heard(t, rest, event, args) } catch {}
		}
		instance.on('*', listener)
		t.off = () => { try { instance.off('*', listener) } catch {} }
		this.tracked.set(key, t)
		this.setState({ instances: this.tracked.size })
		return t
	}

	private heard(t: Tracked, rest: boolean, event: string, args: any[]) {
		if (event === 'stateChange') return
		if (rest && event === 'request') return this.push(t, this.requestEntry(args[0]))
		if (rest && event === 'response') return this.finish(t, args[0])
		// A rest client's failure is already its response entry.
		if (rest && event === 'failure') return
		let text = ''
		try { text = args.length ? displayText(args.length === 1 ? args[0] : args) : '' } catch {}
		this.push(t, { id: String(this.container.utils.uuid()), kind: 'event', at: Date.now(), ok: event !== 'failure' && event !== 'error', pending: false, name: event, text: cap(text) })
	}

	private requestEntry(r: any): ClientLogEntry {
		const method = String(r.method)
		const sent = QUERY_METHODS.has(method) ? r.params : r.body
		let json = ''
		if (sent !== undefined && sent !== null && !(typeof sent === 'object' && !Array.isArray(sent) && Object.keys(sent).length === 0)) {
			try { json = JSON.stringify(sent) } catch {}
		}
		return {
			line: [method, String(r.url), json].filter(Boolean).join(' '),
			id: String(r.id),
			kind: 'http',
			at: Number(r.startedAt) || Date.now(),
			ok: true,
			pending: true,
			method: String(r.method),
			url: String(r.url),
			fullUrl: joinUrl(String(r.baseURL ?? ''), String(r.url)),
			status: null,
			statusClass: 'pending',
			requestHeaders: headerList(r.headers),
			params: clientPayload(r.params),
			body: clientPayload(r.body),
		}
	}

	private push(t: Tracked, entry: ClientLogEntry) {
		t.log.unshift(entry)
		if (t.log.length > LOG_SIZE) t.log.length = LOG_SIZE
		if (entry.kind === 'event') {
			t.calls++
			if (!entry.ok) t.failures++
			this.emit('changed')
		}
		this.emit('entry', t.key, entry)
	}

	private finish(t: Tracked, r: any) {
		let entry = t.log.find((e) => e.id === String(r.id))
		if (!entry) {
			// The request event came before the tile was watching.
			entry = this.requestEntry(r)
			t.log.unshift(entry)
			if (t.log.length > LOG_SIZE) t.log.length = LOG_SIZE
		}
		const status = typeof r.status === 'number' ? r.status : null
		entry.pending = false
		entry.ok = !!r.ok
		entry.cached = !!r.cached
		entry.status = status
		entry.statusText = r.statusText ?? null
		entry.statusClass = r.cached ? 'cache' : status ? `${Math.floor(status / 100)}xx` : 'error'
		entry.ms = typeof r.durationMs === 'number' ? r.durationMs : null
		entry.error = r.error?.message ?? null
		entry.responseHeaders = headerList(r.responseHeaders)
		entry.response = clientPayload(r.data)
		t.calls++
		if (!entry.ok) t.failures++
		this.emit('entry', t.key, entry)
		this.emit('changed')
	}

	private row(t: Tracked): ClientInstance {
		const baseURL = this.baseURLOf(t.instance)
		let where = ''
		try { where = baseURL && /^[a-z]+:\/\//i.test(baseURL) ? new URL(baseURL).host : baseURL ?? '' } catch { where = baseURL ?? '' }
		const last = t.log.find((e) => e.kind === 'http' && !e.pending)
		return {
			key: t.key,
			id: t.id,
			title: where && where !== '/' ? `${t.id} ${where}` : t.id,
			baseURL,
			rest: t.instance instanceof RestClient,
			by: t.by,
			optionsText: this.optionsText(t.instance),
			calls: t.calls,
			failures: t.failures,
			lastStatus: last?.status ?? null,
			lastAt: t.log[0]?.at ?? null,
			address: `helper/clients/${encodeURIComponent(t.id)}`,
		}
	}

	/** Watch the instances the project made since the last look. */
	private sweep() {
		for (const o of this.others()) {
			const key = String(o.instance.uuid)
			if (!this.tracked.has(key) && !this.dismissed.has(key)) this.track(o.instance, o.id, 'project')
		}
	}

	/** The registry's client classes and the instances in the list. */
	get view(): ClientsView {
		this.sweep()
		const instances = [...this.tracked.values()].map((t) => this.row(t))
		const ids: string[] = [...((this.container as any).clients?.available ?? [])].sort()
		const origins = this.origins?.()
		const kinds: ClientKind[] = ids.map((id) => {
			const docs = this.introspection(id)
			const options: ClientOption[] = Object.entries<any>(docs?.options ?? {})
				.filter(([, raw]) => !['any', 'function'].includes(String(raw?.type ?? '')))
				.map(([name, raw]) => ({ name, type: String(raw?.type ?? 'unknown'), description: firstLine(raw?.description, 160) }))
			const rest = this.isRestClass(id)
			const names = options.map((o) => o.name).filter((n) => n !== 'baseURL')
			return {
				id,
				title: `clients.${id}`,
				summary: firstLine(docs?.description),
				options,
				optionsHint: rest
					? `a base URL, a port on this Mac, or baseURL=… ${names.slice(0, 2).map((n) => `${n}=…`).join(' ')}`.trim()
					: `empty for defaults, or ${names.slice(0, 3).map((n) => `${n}=…`).join(' ') || 'name=value'}`,
				rest,
				address: `helper/clients/${encodeURIComponent(id)}`,
				instances: instances.filter((i) => i.id === id).length,
				...(origins ? { origin: origins.of('clients', id) } : {}),
			}
		})
		const calls = instances.reduce((n, i) => n + i.calls, 0)
		return { kinds, instances, text: instances.length ? `${instances.length} in use · ${calls} calls` : 'none in use' }
	}

	/** One instance: its methods and its call log. */
	detail(key: string): ClientDetail | undefined {
		this.sweep()
		const t = this.tracked.get(key)
		if (!t) return undefined
		let ctor: any
		try { ctor = (this.container as any).clients.lookup(t.id) } catch {}
		const docs = this.introspection(t.id)
		return {
			instance: this.row(t),
			summary: firstLine(docs?.description, 400),
			// Hooks the client calls itself are not for a person to call.
			methods: methodsOf(ctor ?? t.instance.constructor, docs).filter((m) => !HOOKS.has(m.name)),
			log: t.log,
			consoleSession: `client-${key}`,
		}
	}

	/** The live instance behind a key, for the console binding. */
	instanceOf(key: string): any {
		return this.tracked.get(key)?.instance
	}

	/**
	 * Make a client in the host's container and list it. Each create is a
	 * new instance, so two clients of one API with other tokens stay apart.
	 */
	create(id: string, optionsInput: unknown): { status: number; body: any } {
		const reg = (this.container as any).clients
		if (!reg?.has?.(id)) return { status: 404, body: { error: `unknown client: ${id}` } }
		let options: Record<string, any>
		try { options = parseClientOptions(optionsInput) } catch (err: any) { return { status: 400, body: { error: String(err?.message ?? err) } } }
		let instance: any
		try { instance = (this.container as any).client(id, { ...options, cached: false }) } catch (err: any) {
			return { status: 400, body: { error: `could not make ${id}: ${err?.message ?? err}` } }
		}
		const t = this.track(instance, id, 'workbench')
		this.emit('changed')
		return { status: 200, body: { ok: true, instance: this.row(t) } }
	}

	/** Take an instance off the list. One this tile made is also disconnected. */
	async remove(key: string): Promise<{ status: number; body: any }> {
		const t = this.tracked.get(key)
		if (!t) return { status: 404, body: { error: 'no such client instance' } }
		t.off()
		this.tracked.delete(key)
		this.dismissed.add(key)
		if (t.by === 'workbench') {
			try { await t.instance.disconnect?.() } catch {}
		}
		this.setState({ instances: this.tracked.size })
		this.emit('changed')
		return { status: 200, body: { ok: true } }
	}

	/** Empty an instance's call log. */
	clearLog(key: string): boolean {
		const t = this.tracked.get(key)
		if (!t) return false
		t.log = []
		t.calls = 0
		t.failures = 0
		this.emit('changed')
		return true
	}

	/**
	 * Send one raw request through a rest client, so it runs its
	 * beforeRequest() and cache like any call. A request that would change
	 * something off this Mac needs `confirmed: true`.
	 */
	async send(key: string, input: { line?: string; method?: string; url?: string; params?: any; body?: any; headers?: any; confirmed?: boolean }): Promise<{ status: number; body: any }> {
		const t = this.tracked.get(key)
		if (!t) return { status: 404, body: { error: 'no such client instance' } }
		if (!(t.instance instanceof RestClient)) return { status: 400, body: { error: `${t.id} is not a rest client` } }
		let req = input
		if (typeof input.line === 'string') {
			try { req = { ...input, ...parseRequestLine(input.line) } } catch (err: any) { return { status: 400, body: { error: String(err?.message ?? err) } } }
		}
		const method = String(req.method || 'GET').toUpperCase()
		const url = String(req.url ?? '')
		if (!url) return { status: 400, body: { error: 'url is required' } }
		const baseURL = this.baseURLOf(t.instance) ?? ''
		if (needsConfirm(method, baseURL, url) && req.confirmed !== true) {
			return { status: 409, body: { needsConfirm: true, error: `${method} ${joinUrl(baseURL, url)} goes off this Mac and may change data there` } }
		}
		const started = Date.now()
		// The log entry shows a failure, so a client set to throw must not throw here
		const config: any = { method, url, throwOnError: false }
		if (req.params && typeof req.params === 'object') config.params = req.params
		if (req.body !== undefined && req.body !== null && req.body !== '') config.data = req.body
		if (req.headers && typeof req.headers === 'object') config.headers = req.headers
		try {
			await t.instance.request(config)
		} catch (err: any) {
			return { status: 200, body: { ok: false, error: String(err?.message ?? err) } }
		}
		const entry = t.log.find((e) => e.kind === 'http' && e.method === method && e.url === url && e.at >= started - 5)
		return { status: 200, body: { ok: true, line: [method, url].join(' '), entry: entry ?? null } }
	}

	/** Call a named method on an instance, with the inspector's argument rules. */
	async call(key: string, name: string, rawArgs: unknown): Promise<{ status: number; body: any }> {
		const t = this.tracked.get(key)
		if (!t) return { status: 404, body: { error: 'no such client instance' } }
		const fn = t.instance[name]
		if (typeof fn !== 'function') return { status: 404, body: { error: `${t.id} has no method ${name}` } }
		let ctor: any
		try { ctor = (this.container as any).clients.lookup(t.id) } catch {}
		const documented = methodsOf(ctor ?? t.instance.constructor, this.introspection(t.id)).find((m) => m.name === name)
		const args = parseArgs(rawArgs, documented ? documented.params.length : fn.length)
		const started = Date.now()
		try {
			let timer: any
			const result = await Promise.race([
				Promise.resolve(fn.apply(t.instance, args)),
				new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer after ${CALL_TIMEOUT_MS / 1000}s`)), CALL_TIMEOUT_MS) }),
			]).finally(() => clearTimeout(timer))
			return { status: 200, body: { ok: true, call: `${name}(${args.map((a) => short(a, 60)).join(', ')})`, result: clientPayload(result), ms: Date.now() - started } }
		} catch (err: any) {
			return { status: 200, body: { ok: false, call: `${name}(…)`, error: String(err?.message ?? err), ms: Date.now() - started } }
		}
	}

	/** Stop watching everything, and disconnect what this tile made. For the host's close. */
	async closeAll(): Promise<void> {
		const all = [...this.tracked.values()]
		this.tracked.clear()
		for (const t of all) {
			t.off()
			if (t.by === 'workbench') { try { await t.instance.disconnect?.() } catch {} }
		}
	}
}

export default ClientWorkbench
