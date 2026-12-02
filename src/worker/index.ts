/**
 * `luca/worker`: the luca runtime for Cloudflare Workers.
 *
 * `luca deploy` builds this file into one module and uploads it next to the
 * project's own code, so most projects never import it by hand.
 */
import * as zod from 'zod'
import { WorkerContainer, type WorkerContainerOptions, type WorkerExecutionContext, type WorkerOpenAPIInfo } from './container.js'
import { mountAssistantRoutes } from './assistants.js'
import type { BundledModuleFactory } from './features/worker-vm.js'
import type { EndpointModule } from '../endpoint.js'
import { HttpError } from '../http-error.js'

export { WorkerContainer, WORKER_FEATURE_ALIASES } from './container.js'
export type { WorkerContainerOptions, WorkerExecutionContext, WorkerFeatures, WorkerOpenAPIInfo } from './container.js'
export { WorkerRouter, WorkerResponse, compilePath } from './http.js'
export type { WorkerRequest, RouteHandler } from './http.js'
export { BundleFs } from './features/bundle-fs.js'
export { WorkerVm } from './features/worker-vm.js'
export type { BundledModuleFactory } from './features/worker-vm.js'
export { WorkerCache } from './features/worker-cache.js'
export type { D1Like } from './features/worker-cache.js'
export { mountAssistantRoutes, messageText } from './assistants.js'
export { HttpError } from '../http-error.js'
export type { EndpointModule, EndpointContext, EndpointHandler } from '../endpoint.js'
export { z } from 'zod'

export interface WorkerConfig extends WorkerContainerOptions {
	/** Text files to bundle, keyed by project-relative path: CORE.md, docs, options.yml. */
	files?: Record<string, string>
	/** Project modules compiled at deploy time, keyed by project-relative source path. */
	modules?: Record<string, BundledModuleFactory>
	/** Paths in `modules` to mount as endpoints. */
	endpoints?: string[]
	/** Endpoint modules given directly, for a hand-written Worker. */
	endpointModules?: EndpointModule[]
	/** Assistant folders in `files` to serve under /api/assistants. */
	assistants?: string[]
	/** Title, version and description for /openapi.json. */
	info?: WorkerOpenAPIInfo
	/** Runs once, after the bundle is loaded and before the first request is routed. */
	setup?: (container: WorkerContainer) => void | Promise<void>
}

export interface WorkerHandler {
	fetch(request: Request, env?: Record<string, any>, ctx?: WorkerExecutionContext): Promise<Response>
	/** Resolves to the container, building it on first use. For tests and custom handlers. */
	container(env?: Record<string, any>, ctx?: WorkerExecutionContext): Promise<WorkerContainer>
}

/**
 * Build the object a Worker module exports as its default.
 *
 * The container is created on the first request and reused for the life of
 * the isolate. It cannot be created earlier: Cloudflare forbids random values
 * and I/O in global scope.
 *
 * @example
 * ```ts
 * import { createWorker } from 'luca/worker'
 *
 * export default createWorker({
 *   endpointModules: [{ path: '/time', get: () => ({ now: new Date().toISOString() }) }],
 * })
 * ```
 */
export function createWorker(config: WorkerConfig = {}): WorkerHandler {
	const { files, modules, endpoints, endpointModules, assistants, info, setup, ...containerOptions } = config
	let ready: Promise<WorkerContainer> | undefined

	const boot = async (env?: Record<string, any>, ctx?: WorkerExecutionContext): Promise<WorkerContainer> => {
		const container = new WorkerContainer(containerOptions)
		container.bind(env, ctx)

		if (files) container.fs.addFiles(files)

		const vm = container.vm
		const lucaModule = { default: container, container, z: zod.z, createWorker, WorkerContainer, HttpError }
		vm.defineModule('zod', zod)
		vm.defineModule('luca', lucaModule)
		vm.defineModule('luca/worker', lucaModule)
		if (modules) {
			vm.addModules(modules)
			// Shared code checks fs.exists('…/tools.ts') before it asks the vm for the
			// module. The source is not shipped, so give each module a stub file.
			for (const path of Object.keys(modules)) {
				if (!container.fs.isFile(path)) container.fs.addFile(path, '// Compiled into this Worker at deploy time. Load it with container.feature("vm").loadModule(path).\n')
			}
		}

		registerEnvProvider(container)

		for (const path of endpoints || []) {
			const mod = vm.loadModule(path, { container }) as any
			const endpointModule = mod?.default?.path ? mod.default : mod
			if (!endpointModule?.path) continue
			await container.mountEndpoint(endpointModule)
		}
		if (endpointModules?.length) await container.mountEndpoints(endpointModules)

		if (assistants?.length) mountAssistantRoutes(container, assistants)

		// Only with endpoints: a project with none may ship its own /openapi.json as a static file.
		if (container.mountedEndpoints.length) {
			container.router.get('/openapi.json', (req) => {
				const origin = (() => { try { return new URL(req.raw.url).origin } catch { return undefined } })()
				return container.generateOpenAPISpec(info, origin)
			})
		}

		if (setup) await setup(container)
		return container
	}

	const getContainer = (env?: Record<string, any>, ctx?: WorkerExecutionContext) => {
		if (!ready) {
			ready = boot(env, ctx)
			// A failed boot must not poison the isolate: let the next request try again.
			ready.catch(() => { ready = undefined })
		}
		return ready
	}

	return {
		container: getContainer,
		async fetch(request, env, ctx) {
			let container: WorkerContainer
			try {
				container = await getContainer(env, ctx)
			} catch (error: any) {
				console.error('[luca] worker failed to start:', error?.stack || error)
				return Response.json({ error: `Worker failed to start: ${error?.message || error}` }, { status: 500 })
			}
			return container.fetch(request, env, ctx)
		},
	}
}

/**
 * Register a model provider from environment variables, and make it the default.
 *
 * - `LUCA_MODEL_BASE_URL`, `LUCA_MODEL` and optionally `LUCA_MODEL_API_KEY`
 *   name any OpenAI-compatible chat completions endpoint.
 * - `WORKERS_AI_MODEL` with `CLOUDFLARE_ACCOUNT_ID` and `WORKERS_AI_API_TOKEN`
 *   names a Workers AI model, through its OpenAI-compatible endpoint.
 *
 * With neither set this does nothing, and the usual rules apply: providers in
 * the bundled `assistants/options.yml`, then OPENAI_API_KEY.
 *
 * @returns The provider id registered, or undefined
 */
export function registerEnvProvider(container: WorkerContainer): string | undefined {
	const env = container.env
	const text = (key: string) => (typeof env[key] === 'string' && env[key] ? (env[key] as string) : undefined)

	let id: string | undefined
	let baseURL: string | undefined
	let model: string | undefined
	let apiKey: string | undefined

	if (text('LUCA_MODEL_BASE_URL') && text('LUCA_MODEL')) {
		id = 'edge'
		baseURL = text('LUCA_MODEL_BASE_URL')
		model = text('LUCA_MODEL')
		apiKey = text('LUCA_MODEL_API_KEY')
	} else if (text('WORKERS_AI_MODEL') && text('CLOUDFLARE_ACCOUNT_ID') && text('WORKERS_AI_API_TOKEN')) {
		id = 'workers-ai'
		baseURL = `https://api.cloudflare.com/client/v4/accounts/${text('CLOUDFLARE_ACCOUNT_ID')}/ai/v1`
		model = text('WORKERS_AI_MODEL')
		apiKey = text('WORKERS_AI_API_TOKEN')
	}
	if (!id || !baseURL || !model) return undefined

	const providers = container.feature('modelProviders' as any) as any
	providers.registerLocal(id, baseURL, model, apiKey ? { apiKey } : {})
	providers.setDefault(id)
	return id
}

export default createWorker
