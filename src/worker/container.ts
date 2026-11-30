import { Container, type ContainerState } from '../container.js'
import { Client } from '../client.js'
import { features, type AvailableFeatures } from '../feature.js'
import { Endpoint, type EndpointModule } from '../endpoint.js'
import { createPaths, type WorkerPaths } from './paths.js'
import { WorkerRouter } from './http.js'
import { BundleFs } from './features/bundle-fs.js'
import { WorkerVm } from './features/worker-vm.js'
import { WorkerCache } from './features/worker-cache.js'
import { WorkerHelpers } from './features/worker-helpers.js'
import { YAML } from '../node/features/yaml.js'
import { Conversation } from '../agi/features/conversation.js'
import { ConversationHistory } from '../agi/features/conversation-history.js'
import { ModelProviders } from '../agi/features/model-providers.js'
import { Assistant } from '../agi/features/assistant.js'
import '../clients/openai/index.js'

/**
 * Ids that shared luca code asks for, mapped to the Worker's own implementation.
 * The Worker features keep distinct registry ids so that importing this module
 * next to the node container (in tests, for example) replaces nothing.
 */
export const WORKER_FEATURE_ALIASES: Record<string, string> = {
	fs: 'bundleFs',
	vm: 'workerVm',
	diskCache: 'workerCache',
	helpers: 'workerHelpers',
}

/** Every feature a Worker container needs. Referencing the classes keeps the bundler from dropping them. */
const WORKER_FEATURE_CLASSES: Record<string, any> = {
	bundleFs: BundleFs,
	workerVm: WorkerVm,
	workerCache: WorkerCache,
	workerHelpers: WorkerHelpers,
	yaml: YAML,
	conversation: Conversation,
	conversationHistory: ConversationHistory,
	modelProviders: ModelProviders,
	assistant: Assistant,
}

export interface WorkerFeatures extends AvailableFeatures {
	bundleFs: typeof BundleFs
	workerVm: typeof WorkerVm
	workerCache: typeof WorkerCache
	workerHelpers: typeof WorkerHelpers
}

/** The part of Cloudflare's ExecutionContext the container uses. */
export interface WorkerExecutionContext {
	waitUntil(promise: Promise<any>): void
	passThroughOnException?(): void
}

export interface WorkerContainerOptions {
	/** Root that relative paths resolve against. Default "/". Bundled files live under it. */
	cwd?: string
	/** Add `access-control-allow-origin: *` and answer preflights. Default true, as `luca serve` does. */
	cors?: boolean
	[key: string]: any
}

export interface WorkerOpenAPIInfo {
	title?: string
	version?: string
	description?: string
}

/**
 * The luca container for a Cloudflare Worker.
 *
 * A Worker is a V8 isolate: no disk, no child processes, no Node. This
 * container keeps the parts of luca that need none of that and stands in for
 * the rest:
 *
 * - `fs` is the set of text files bundled at deploy time (read-only in effect).
 * - `vm` runs project modules that were compiled at deploy time.
 * - `diskCache` is a key/value store in a D1 database.
 * - `assistant`, `conversation`, `conversationHistory`, `modelProviders` and
 *   `yaml` are the same classes the node container uses.
 *
 * `fetch(request, env, ctx)` is the Worker entry point. It routes to mounted
 * endpoints, then to the static assets binding when there is one.
 *
 * Create it inside a request handler, never at module scope: Cloudflare
 * forbids random values in global scope and the container makes a uuid.
 * `createWorker()` does this for you.
 *
 * @example
 * ```ts
 * import { createWorker } from 'luca/worker'
 *
 * export default createWorker({
 *   endpointModules: [{ path: '/hello', get: () => ({ hello: 'world' }) }],
 * })
 * ```
 */
export class WorkerContainer<
	Features extends WorkerFeatures = WorkerFeatures,
	K extends ContainerState = ContainerState,
> extends Container<Features, K> {
	/** The bindings of the request being served: vars, secrets, D1, assets. */
	env: Record<string, any> = {}

	/** The execution context of the request being served. */
	executionContext?: WorkerExecutionContext

	/** The routes this Worker answers before it falls back to static assets. */
	readonly router = new WorkerRouter()

	private _mountedEndpoints: Endpoint[] = []

	constructor(options: WorkerContainerOptions = {}) {
		super({ cwd: '/', ...options } as any)
		for (const [id, FeatureClass] of Object.entries(WORKER_FEATURE_CLASSES)) {
			if (!features.has(id)) features.register(id, FeatureClass)
		}
		this.use(Client as any)
	}

	/** Always true: this container only makes sense in a Worker, and tests run it elsewhere on purpose. */
	override get isWorker(): boolean {
		return true
	}

	/** The root that relative paths resolve against. */
	get cwd(): string {
		return (this.options as any).cwd || '/'
	}

	/** Path functions scoped to cwd. Same shape as the node container's `paths`. */
	get paths(): WorkerPaths {
		return createPaths(this.cwd)
	}

	/** The bundled files. */
	get fs(): BundleFs {
		return this.feature('bundleFs' as any) as unknown as BundleFs
	}

	/** The loader for modules compiled at deploy time. */
	get vm(): WorkerVm {
		return this.feature('workerVm' as any) as unknown as WorkerVm
	}

	/** Facts shared code reads from the node `os` feature. A Worker has no home folder. */
	get os(): { homedir: string; tmpdir: string; platform: string; isWindows: boolean } {
		return { homedir: '/', tmpdir: '/tmp', platform: 'cloudflare-worker', isWindows: false }
	}

	/**
	 * Same as the base `feature()`, except that `fs`, `vm`, `diskCache` and
	 * `helpers` return the Worker's implementation. Shared code that asks for
	 * those ids therefore runs unchanged.
	 */
	override feature(id: any, options?: any): any {
		return super.feature((WORKER_FEATURE_ALIASES[id] ?? id) as any, options)
	}

	/**
	 * Attach a request's bindings. String vars and secrets are also copied to
	 * `process.env` when they are not there yet, because shared luca code reads
	 * keys such as OPENAI_API_KEY from it.
	 */
	bind(env: Record<string, any> = {}, ctx?: WorkerExecutionContext): this {
		this.env = env
		this.executionContext = ctx
		// Only in a real Worker: under bun or node this would leak one test's
		// bindings into the whole process.
		const inWorker = typeof navigator !== 'undefined' && (navigator as any)?.userAgent === 'Cloudflare-Workers'
		const processEnv = inWorker ? (globalThis as any).process?.env : undefined
		if (processEnv) {
			for (const [key, value] of Object.entries(env)) {
				if (typeof value === 'string' && processEnv[key] === undefined) {
					try { processEnv[key] = value } catch {}
				}
			}
		}
		return this
	}

	/** The endpoints mounted so far. */
	get mountedEndpoints(): Endpoint[] {
		return [...this._mountedEndpoints]
	}

	/**
	 * Mount one endpoint module: an object with a `path` and handlers named
	 * after HTTP methods, the same shape as a file in a project's `endpoints/`.
	 *
	 * @example
	 * ```ts
	 * await container.mountEndpoint({ path: '/users/:id', get: (params) => ({ id: params.id }) })
	 * ```
	 */
	async mountEndpoint(mod: EndpointModule): Promise<Endpoint> {
		const endpointModule: EndpointModule = (mod as any).default?.path ? (mod as any).default : mod
		if (!endpointModule.path) throw new Error('An endpoint module must export a `path`')
		const endpoint = new Endpoint({ path: endpointModule.path } as any, this.context as any)
		await endpoint.load(endpointModule)
		endpoint.mount(this.router)
		this._mountedEndpoints.push(endpoint)
		return endpoint
	}

	/** Mount several endpoint modules. A module with no `path` is skipped. */
	async mountEndpoints(mods: EndpointModule[]): Promise<this> {
		for (const mod of mods) {
			const endpointModule: any = (mod as any).default?.path ? (mod as any).default : mod
			if (!endpointModule?.path) continue
			await this.mountEndpoint(endpointModule)
		}
		return this
	}

	/** The OpenAPI 3.1 document for the mounted endpoints. */
	generateOpenAPISpec(info: WorkerOpenAPIInfo = {}, serverUrl?: string): Record<string, any> {
		const paths: Record<string, any> = {}
		for (const endpoint of this._mountedEndpoints) paths[endpoint.openAPIPath] = endpoint.toOpenAPIPathItem()
		return {
			openapi: '3.1.0',
			info: {
				title: info.title || 'Luca API',
				version: info.version || '1.0.0',
				description: info.description || 'Auto-generated from Luca endpoints',
			},
			...(serverUrl ? { servers: [{ url: serverUrl }] } : {}),
			paths,
		}
	}

	private _withCors(response: Response): Response {
		if ((this.options as any).cors === false) return response
		if (response.headers.has('access-control-allow-origin')) return response
		// Responses from fetch() or the assets binding have immutable headers.
		const copy = new Response(response.body, response)
		copy.headers.set('access-control-allow-origin', '*')
		return copy
	}

	/**
	 * Answer one request: a mounted route first, then the static assets
	 * binding (`env.ASSETS`), then a JSON 404.
	 *
	 * @example
	 * ```ts
	 * export default { fetch: (request, env, ctx) => container.fetch(request, env, ctx) }
	 * ```
	 */
	async fetch(request: Request, env?: Record<string, any>, ctx?: WorkerExecutionContext): Promise<Response> {
		if (env) this.bind(env, ctx)
		const url = new URL(request.url)
		const cors = (this.options as any).cors !== false

		if (cors && request.method === 'OPTIONS' && request.headers.has('access-control-request-method')) {
			const methods = this.router.methodsFor(url.pathname)
			if (methods.length) {
				return new Response(null, {
					status: 204,
					headers: {
						'access-control-allow-origin': '*',
						'access-control-allow-methods': [...methods, 'OPTIONS'].join(', '),
						'access-control-allow-headers': request.headers.get('access-control-request-headers') || 'content-type, authorization',
						'access-control-max-age': '86400',
					},
				})
			}
		}

		const routed = await this.router.handle(request)
		if (routed) return this._withCors(routed)

		const assets = this.env.ASSETS
		if (assets && typeof assets.fetch === 'function') return assets.fetch(request)

		return this._withCors(Response.json({ error: 'Not found' }, { status: 404 }))
	}
}

export default WorkerContainer
