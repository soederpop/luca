/**
 * A small HTTP router for the Worker container, with request and response
 * objects shaped like the express ones luca endpoints are written against.
 *
 * It exists so the shared `Endpoint` class can mount itself here exactly as it
 * mounts on express: `app.get(path, (req, res) => ...)`. Endpoint files then
 * run unchanged under `luca serve` and in a Worker.
 */

export type RouteHandler = (req: WorkerRequest, res: WorkerResponse) => any

export interface CompiledPath {
	regex: RegExp
	keys: string[]
}

/**
 * Compile an express 4 style path. Supports `:name`, `:name?` and `*`.
 * A trailing slash is optional, as it is on express.
 */
export function compilePath(path: string): CompiledPath {
	const keys: string[] = []
	let wildcard = 0
	let source = ''
	for (const segment of path.split('/').filter(Boolean)) {
		if (segment === '*') {
			keys.push(String(wildcard++))
			source += '/(.*)'
		} else if (segment.startsWith(':')) {
			const optional = segment.endsWith('?')
			keys.push(segment.slice(1, optional ? -1 : undefined))
			source += optional ? '(?:/([^/]+))?' : '/([^/]+)'
		} else {
			source += '/' + segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
		}
	}
	return { regex: new RegExp(`^${source || '/'}/?$`), keys }
}

/** The express-like request an endpoint handler receives as `ctx.request`. */
export interface WorkerRequest {
	method: string
	url: string
	originalUrl: string
	path: string
	query: Record<string, any>
	params: Record<string, string>
	body: any
	/** Header names are lower case, as on node. */
	headers: Record<string, string>
	ip: string
	socket: { remoteAddress: string }
	/** The web Request this was built from. Its body has been read already. */
	raw: Request
	get(name: string): string | undefined
	header(name: string): string | undefined
	[key: string]: any
}

function parseQuery(params: URLSearchParams): Record<string, any> {
	const query: Record<string, any> = {}
	for (const key of new Set(params.keys())) {
		const values = params.getAll(key)
		query[key] = values.length > 1 ? values : values[0]
	}
	return query
}

/** An HTTP failure raised while a request is read, before any handler runs. */
export class RequestError extends Error {
	constructor(public statusCode: number, message: string) {
		super(message)
		this.name = 'RequestError'
	}
}

async function readBody(request: Request): Promise<any> {
	if (request.method === 'GET' || request.method === 'HEAD') return {}
	const type = (request.headers.get('content-type') || '').toLowerCase()
	if (type.includes('application/json')) {
		const text = await request.text()
		if (!text.trim()) return {}
		try {
			return JSON.parse(text)
		} catch {
			throw new RequestError(400, 'Request body is not valid JSON')
		}
	}
	if (type.includes('application/x-www-form-urlencoded')) {
		return parseQuery(new URLSearchParams(await request.text()))
	}
	if (type.startsWith('text/')) return await request.text()
	return {}
}

export async function createWorkerRequest(request: Request, params: Record<string, string>): Promise<WorkerRequest> {
	const url = new URL(request.url)
	const headers: Record<string, string> = {}
	request.headers.forEach((value, name) => { headers[name.toLowerCase()] = value })
	const ip = headers['cf-connecting-ip'] || headers['x-forwarded-for']?.split(',')[0]?.trim() || 'unknown'
	const get = (name: string) => headers[name.toLowerCase()]
	return {
		method: request.method,
		url: url.pathname + url.search,
		originalUrl: url.pathname + url.search,
		path: url.pathname,
		query: parseQuery(url.searchParams),
		params,
		body: await readBody(request),
		headers,
		ip,
		socket: { remoteAddress: ip },
		raw: request,
		get,
		header: get,
	}
}

/**
 * The express-like response an endpoint handler receives as `ctx.response`.
 *
 * `json()`, `send()` and `end()` finish the response. `write()` starts a
 * streamed response and may be called many times before `end()`. A handler
 * can also pass a web `Response` to `json()` or return one, and it is sent as is.
 */
export class WorkerResponse {
	statusCode = 200
	headersSent = false
	readonly headers = new Headers()

	private _resolve!: (response: Response) => void
	/** Resolves when the status and headers are fixed: on json/send/end, or on the first write. */
	readonly ready: Promise<Response> = new Promise((resolve) => { this._resolve = resolve })
	private _writer?: WritableStreamDefaultWriter<Uint8Array>
	private _encoder = new TextEncoder()
	private _ended = false

	status(code: number): this {
		this.statusCode = code
		return this
	}

	set(name: string, value: string): this {
		this.headers.set(name, value)
		return this
	}

	setHeader(name: string, value: string): this {
		return this.set(name, value)
	}

	header(name: string, value: string): this {
		return this.set(name, value)
	}

	getHeader(name: string): string | undefined {
		return this.headers.get(name) ?? undefined
	}

	type(contentType: string): this {
		return this.set('content-type', contentType)
	}

	private _finish(response: Response): this {
		if (this.headersSent) return this
		this.headersSent = true
		this._ended = true
		this._resolve(response)
		return this
	}

	/** Send a JSON body. A web Response passed here is sent unchanged. */
	json(body: any): this {
		if (body instanceof Response) return this._finish(body)
		if (!this.headers.has('content-type')) this.headers.set('content-type', 'application/json; charset=utf-8')
		return this._finish(new Response(body === undefined ? '' : JSON.stringify(body), { status: this.statusCode, headers: this.headers }))
	}

	/** Send text, bytes, or an object (as JSON). */
	send(body?: any): this {
		if (body instanceof Response) return this._finish(body)
		if (body !== null && typeof body === 'object' && !(body instanceof Uint8Array) && !(body instanceof ArrayBuffer) && !(body instanceof ReadableStream)) {
			return this.json(body)
		}
		if (typeof body === 'string' && !this.headers.has('content-type')) this.headers.set('content-type', 'text/html; charset=utf-8')
		return this._finish(new Response(body ?? null, { status: this.statusCode, headers: this.headers }))
	}

	redirect(statusOrUrl: number | string, maybeUrl?: string): this {
		const status = typeof statusOrUrl === 'number' ? statusOrUrl : 302
		const url = typeof statusOrUrl === 'number' ? maybeUrl! : statusOrUrl
		this.headers.set('location', url)
		return this._finish(new Response(null, { status, headers: this.headers }))
	}

	/** Start the stream, if it has not started. Called for you on the first write(). */
	flushHeaders(): this {
		if (this.headersSent) return this
		const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
		this._writer = writable.getWriter()
		this.headersSent = true
		this._resolve(new Response(readable, { status: this.statusCode, headers: this.headers }))
		return this
	}

	/** Write a chunk of a streamed response. Returns false after the stream ended or the client left. */
	write(chunk: string | Uint8Array): boolean {
		if (this._ended) return false
		this.flushHeaders()
		if (!this._writer) return false
		this._writer.write(typeof chunk === 'string' ? this._encoder.encode(chunk) : chunk).catch(() => { this._ended = true })
		return true
	}

	/** Finish the response, with an optional last chunk. */
	end(chunk?: string | Uint8Array): this {
		if (this._ended) return this
		if (!this.headersSent) return this.send(chunk ?? '')
		if (chunk !== undefined) this.write(chunk)
		this._ended = true
		this._writer?.close().catch(() => {})
		return this
	}

	/** True once the response is complete or the client disconnected. */
	get writableEnded(): boolean {
		return this._ended
	}
}

interface Route {
	method: string
	path: string
	compiled: CompiledPath
	handler: RouteHandler
}

/**
 * Holds routes and turns a web Request into a web Response.
 * Has the `get`/`post`/... methods the `Endpoint` class calls to mount itself.
 */
export class WorkerRouter {
	readonly routes: Route[] = []

	add(method: string, path: string, handler: RouteHandler): this {
		this.routes.push({ method: method.toUpperCase(), path, compiled: compilePath(path), handler })
		return this
	}

	get(path: string, handler: RouteHandler): this { return this.add('GET', path, handler) }
	post(path: string, handler: RouteHandler): this { return this.add('POST', path, handler) }
	put(path: string, handler: RouteHandler): this { return this.add('PUT', path, handler) }
	patch(path: string, handler: RouteHandler): this { return this.add('PATCH', path, handler) }
	delete(path: string, handler: RouteHandler): this { return this.add('DELETE', path, handler) }

	/** Find the first route for a method and path. HEAD falls back to GET. */
	match(method: string, pathname: string): { route: Route; params: Record<string, string> } | null {
		const wanted = method.toUpperCase()
		for (const candidate of wanted === 'HEAD' ? ['HEAD', 'GET'] : [wanted]) {
			for (const route of this.routes) {
				if (route.method !== candidate) continue
				const found = route.compiled.regex.exec(pathname)
				if (!found) continue
				const params: Record<string, string> = {}
				route.compiled.keys.forEach((key, index) => {
					const value = found[index + 1]
					if (value !== undefined) params[key] = decodeURIComponent(value)
				})
				return { route, params }
			}
		}
		return null
	}

	/** The methods that have a route for this path. Used to answer CORS preflights. */
	methodsFor(pathname: string): string[] {
		return [...new Set(this.routes.filter((route) => route.compiled.regex.test(pathname)).map((route) => route.method))]
	}

	/**
	 * Run the matching route. Resolves as soon as the handler has fixed the
	 * status and headers, so a streamed body keeps flowing after this returns.
	 *
	 * @returns The response, or null when no route matches
	 */
	async handle(request: Request): Promise<Response | null> {
		const url = new URL(request.url)
		const found = this.match(request.method, url.pathname)
		if (!found) return null

		let req: WorkerRequest
		try {
			req = await createWorkerRequest(request, found.params)
		} catch (error: any) {
			const status = error instanceof RequestError ? error.statusCode : 400
			return Response.json({ error: error?.message || 'Bad request' }, { status })
		}

		const res = new WorkerResponse()
		const run = (async () => {
			try {
				const result = await found.route.handler(req, res)
				if (!res.headersSent) res.json(result)
			} catch (error: any) {
				if (!res.headersSent) res.status(500).json({ error: error?.message || String(error) })
				else res.end()
			}
		})()
		// The handler may keep writing after the headers are out. Do not await it here.
		run.catch(() => {})
		return res.ready
	}
}
