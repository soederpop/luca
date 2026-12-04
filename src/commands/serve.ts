import { z } from 'zod'
import { commands } from '../command.js'
import { CommandOptionsSchema } from '../schemas/base.js'
import type { ContainerContext } from '../container.js'
import type { ExpressServer } from '../servers/express.js'

declare module '../command.js' {
	interface AvailableCommands {
		serve: ReturnType<typeof commands.registerHandler>
	}
}

export const argsSchema = CommandOptionsSchema.extend({
	port: z.number().default(3000).describe('Port to listen on'),
	host: z.string().optional().describe('Address to listen on, e.g. 127.0.0.1 for this machine only (default: 0.0.0.0, every network interface)'),
	endpointsDir: z.string().optional().describe('Directory to load endpoints from'),
	staticDir: z.string().optional().describe('Directory to serve static files from'),
	setup: z.string().optional().describe('Path to a TS module with lifecycle exports: `before(app, server)` (runs ahead of cors/static), `middleware` (handlers mounted before endpoints), `create(app, server)`, `beforeStart(options, server)`, and a default export that receives the server after endpoints mount'),
	cors: z.boolean().default(true).describe('Enable CORS'),
	force: z.boolean().default(false).describe('Kill any process currently using the target port'),
	anyPort: z.boolean().default(false).describe('Find an available port starting above 3000'),
	open: z.boolean().default(true).describe('Open the server URL in Google Chrome'),
	watch: z.boolean().default(false).describe('Watch endpoint files and hot-reload handlers on change'),
	tailnet: z.boolean().default(false).describe('Also expose the server over HTTPS on your tailnet with tailscale serve'),
	funnel: z.boolean().default(false).describe('Expose the server on the public internet with Tailscale Funnel'),
	tailscaleAuth: z.boolean().default(false).describe('Reject requests that did not come over Tailscale, static files included, and put the tailnet user on ctx.request.user (pairs well with --tailnet)'),
	tailnetPort: z.number().optional().describe('HTTPS port on the tailnet side for --tailnet/--funnel (default 443; funnel allows only 443, 8443, 10000)'),
	public: z.boolean().default(false).describe('Put the server on a public https URL with a Cloudflare quick tunnel. Needs cloudflared, no account. For demos: the URL changes every run and Server-Sent Events do not pass'),
})

export default async function serve(options: z.infer<typeof argsSchema>, context: ContainerContext) {
	const container = context.container as any
	const { fs, paths, manifest, networking, proc } = container

	let port = options.port
	const staticDir = options.staticDir ? paths.resolve(options.staticDir) : paths.resolve('public')

	if (options.anyPort) {
		port = await networking.findOpenPort(3001)
	}

	const isPortAvailable = await networking.isPortOpen(port)
	if (!isPortAvailable) {
		if (!options.force) {
			console.error(`Port ${port} is already in use.`)
			console.error(`Use --force to kill the process on this port, or --any-port to find another port.`)
			process.exit(1)
		}

		const pids = proc.findPidsByPort(port)
		if (!pids.length) {
			console.error(`Port ${port} is in use, but no PID could be discovered for termination.`)
			process.exit(1)
		}

		for (const pid of pids) {
			proc.kill(pid)
		}

		let portFreed = false
		for (let i = 0; i < 10; i++) {
			if (await networking.isPortOpen(port)) {
				portFreed = true
				break
			}
			await new Promise((resolve) => setTimeout(resolve, 100))
		}

		if (!portFreed) {
			console.error(`Failed to free port ${port} after terminating process(es): ${pids.join(', ')}`)
			process.exit(1)
		}
	}

	// Discover the endpoints directory from the project root.
	// Checks explicit flag, then common conventions, then skips if absent.
	const endpointsDir = resolveEndpointsDir(options, fs, paths)

	// Resolve static directory: explicit flag > public/ > cwd (if index.html exists)
	let resolvedStaticDir: string | undefined
	if (fs.exists(staticDir)) {
		resolvedStaticDir = staticDir
	} else if (fs.exists(paths.resolve('index.html'))) {
		resolvedStaticDir = paths.resolve('.')
	}

	// If there's nothing to serve at all, bail out.
	if (!endpointsDir && !resolvedStaticDir) {
		console.error(`Can't figure out what to serve in this folder.`)
		console.error(`Expected one of: endpoints/, src/endpoints/, public/, or an index.html in the current directory.`)
		process.exit(1)
	}

	// Load the setup module before the server exists so its `create`/`beforeStart`
	// exports can become constructor options. `create` is the only hook that runs
	// before endpoints mount, which is what auth-style middleware needs: express
	// runs handlers in registration order, so anything added after mounting
	// would never gate the endpoint routes.
	const setup = loadSetupModule(options, container)

	if (options.tailscaleAuth) {
		const tailscale = container.feature('tailscale')
		if (!await tailscale.ensureAvailable()) {
			console.error(`\n--tailscale-auth needs tailscale, and it isn't installed. Get it from https://tailscale.com/download`)
			process.exit(1)
		}
		// The before hook runs ahead of express.static, so public/ is gated too, and
		// ahead of anything the setup file mounts, so setup code can rely on req.user.
		const userBefore = setup.before
		setup.before = (app: any, server: ExpressServer) => {
			app.use(tailscale.authMiddleware())
			return userBefore ? userBefore(app, server) || app : app
		}
	}

	const expressServer = container.server('express', {
		port,
		...(options.host ? { host: options.host } : {}),
		cors: options.cors,
		static: resolvedStaticDir,
		historyFallback: resolvedStaticDir && !options.staticDir,
		before: setup.before,
		create: setup.create,
		beforeStart: setup.beforeStart,
	}) as ExpressServer

	if (endpointsDir) {
		await expressServer.useEndpoints(endpointsDir)

		// A project-level openapi.json wins over package.json for the info block —
		// it's the place to write real API docs (including the 3.1 summary field)
		let info: { title?: string; version?: string; description?: string; summary?: string } = {
			title: manifest.name || 'API',
			version: manifest.version || '0.0.0',
			description: manifest.description || '',
		}
		const localSpecPath = paths.resolve('openapi.json')
		if (fs.exists(localSpecPath)) {
			try {
				const localSpec = JSON.parse(fs.readFile(localSpecPath) as string)
				if (localSpec?.info && typeof localSpec.info === 'object') {
					info = { ...info, ...localSpec.info }
				}
			} catch (error: any) {
				console.warn(`Ignoring ${localSpecPath}: ${error.message}`)
			}
		}

		expressServer.serveOpenAPISpec(info)
	}

	if (setup.afterEndpoints) {
		await setup.afterEndpoints(expressServer)
	}

	try {
		await expressServer.start({ port, ...(options.host ? { host: options.host } : {}) })
	} catch (error: any) {
		if (error?.code === 'EADDRINUSE') {
			console.error(`Port ${port} is already in use.`)
			console.error(`Use --force to kill the process on this port, or --any-port to find another port.`)
			process.exit(1)
		}
		throw error
	}

	const name = manifest.name || 'Server'
	console.log(`\n${name} listening on http://localhost:${port}`)
	if (options.tailscaleAuth) {
		console.log(`Tailscale auth on: only tailnet traffic is accepted, caller is on ctx.request.user`)
	}

	if (endpointsDir) {
		console.log(`OpenAPI spec at http://localhost:${port}/openapi.json`)
	}

	if (options.open) {
		try {
			const opener = container.feature('opener')
			await opener.open(`http://localhost:${port}`)
		} catch (error) {
			console.warn(`Could not open browser automatically: ${(error as Error).message}`)
		}
	}

	if (resolvedStaticDir) {
		console.log(`\nStatic files from ${resolvedStaticDir}`)
	}

	if (endpointsDir) {
		if (expressServer._mountedEndpoints.length) {
			console.log(`\nEndpoints:`)
			for (const ep of expressServer._mountedEndpoints) {
				console.log(`  ${ep.methods.map((m: string) => m.toUpperCase()).join(', ').padEnd(20)} ${ep.path}`)
			}
		} else {
			console.log(`\nNo endpoints found in ${endpointsDir}`)
		}
	}

	if (options.watch && endpointsDir) {
		const fm = container.feature('fileManager')
		await fm.watch({ paths: [endpointsDir] })

		fm.on('file:change', async ({ type, path: filePath }: { type: string; path: string }) => {
			if (!filePath.endsWith('.ts')) return

			if (type === 'change') {
				try {
					const ep = await expressServer.reloadEndpoint(filePath)
					if (ep) {
						console.log(`[watch] Reloaded ${ep.methods.map((m: string) => m.toUpperCase()).join(',')} ${ep.path}`)
					}
				} catch (err: any) {
					console.error(`[watch] Failed to reload ${filePath}: ${err.message}`)
				}
			} else if (type === 'add') {
				console.log(`[watch] New file detected: ${filePath} (restart to mount)`)
			} else if (type === 'delete') {
				console.log(`[watch] File deleted: ${filePath} (restart to unmount)`)
			}
		})

		console.log(`\n[watch] Watching ${endpointsDir} for changes`)
	}

	if (options.public) {
		await publishOnQuickTunnel(container, port)
	}

	if (options.tailnet || options.funnel) {
		await publishOnTailnet(container, port, options)
	}

	console.log()
}

type SetupHooks = {
	before?: (app: any, server: ExpressServer) => any
	create?: (app: any, server: ExpressServer) => any
	beforeStart?: (options: any, server: ExpressServer) => any
	afterEndpoints?: (server: ExpressServer) => any
}

/**
 * Resolve a `--setup` module into the three lifecycle slots serve knows about.
 *
 * - `export function before(app, server)` runs first, ahead of cors, body parsing and
 *   static. Use it for guards that must cover static files.
 * - `export const middleware = [...]` and `export function create(app, server)` both
 *   run when the express app is first built, before endpoints mount. Middleware is
 *   applied first, then `create`, so a file can mix the two.
 * - `export function beforeStart(options, server)` runs inside `start()`, right before listen.
 * - `export default function (server)` keeps its original timing: after endpoints
 *   mount, before start. Use it for routes that should sit alongside endpoints.
 */
function loadSetupModule(options: { setup?: string }, container: any): SetupHooks {
	if (!options.setup) return {}
	const { fs, paths } = container
	const setupPath = paths.resolve(options.setup)
	if (!fs.exists(setupPath)) {
		console.error(`Setup module not found: ${setupPath}`)
		process.exit(1)
	}
	const mod = container.feature('vm').loadModule(setupPath, { container })

	// A bare function module (module.exports = fn) is the legacy default-export form
	const defaultFn = typeof mod === 'function' ? mod : mod.default
	const middleware: any[] = Array.isArray(mod.middleware) ? mod.middleware : mod.middleware ? [mod.middleware] : []
	const userCreate = typeof mod.create === 'function' ? mod.create : undefined

	const hooks: SetupHooks = {}
	if (middleware.length || userCreate) {
		hooks.create = (app: any, server: ExpressServer) => {
			for (const handler of middleware) app.use(handler)
			return userCreate ? userCreate(app, server) || app : app
		}
	}
	if (typeof mod.before === 'function') hooks.before = mod.before
	if (typeof mod.beforeStart === 'function') hooks.beforeStart = mod.beforeStart
	if (typeof defaultFn === 'function') hooks.afterEndpoints = defaultFn
	return hooks
}

/**
 * Map the local port onto this machine's tailnet name, and remove the mapping on shutdown.
 * tailscale keeps the mapping after we exit, so a crash leaves it pointing at a dead port
 * until `tailscale serve reset`.
 */
async function publishOnTailnet(container: any, port: number, options: z.infer<typeof argsSchema>) {
	const tailscale = container.feature('tailscale')
	if (!await tailscale.ensureAvailable()) {
		console.error(`\n--tailnet/--funnel need tailscale, and it isn't installed. Get it from https://tailscale.com/download`)
		return
	}

	const funnel = options.funnel
	const https = options.tailnetPort
	try {
		const url = funnel ? await tailscale.funnel(port, { https }) : await tailscale.serve(port, { https })
		console.log(funnel ? `\nPublic on the internet (Tailscale Funnel) at ${url}` : `\nOn your tailnet at ${url}`)
		console.log(`(The first request can take up to a minute while tailscale issues the HTTPS certificate.)`)
	} catch (error: any) {
		console.error(`\nCould not ${funnel ? 'funnel' : 'serve'} on the tailnet: ${error.message}`)
		return
	}

	await container.runUntilShutdown(async () => {
		try {
			await tailscale.stopServe({ https, funnel })
		} catch (error: any) {
			console.error(`Could not remove the tailnet mapping, run \`tailscale serve reset\`: ${error.message}`)
		}
	})
}

/**
 * Open a Cloudflare quick tunnel to the local port and close it on shutdown.
 * Does not block: the cleanup is registered and the caller carries on.
 */
async function publishOnQuickTunnel(container: any, port: number) {
	const tunnel = container.feature('tunnel')
	if (!await tunnel.ensureAvailable()) {
		console.error(`\n--public needs cloudflared, and it isn't installed. macOS: brew install cloudflared. Others: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/`)
		return
	}

	console.log(`\nOpening a public tunnel...`)
	try {
		const url = await tunnel.open(port)
		console.log(`Public on the internet (Cloudflare quick tunnel) at ${url}`)
		console.log(`(Anyone with the URL can reach this server. It changes every run, and Server-Sent Events do not pass.)`)
	} catch (error: any) {
		console.error(`Could not open the public tunnel: ${error.message}`)
		return
	}

	void container.runUntilShutdown(async () => { await tunnel.close() })
}

function resolveEndpointsDir(options: any, fs: any, paths: any): string | null {
	if (options.endpointsDir) {
		const dir = paths.resolve(options.endpointsDir)
		return fs.exists(dir) ? dir : null
	}

	for (const candidate of ['endpoints', 'src/endpoints']) {
		const dir = paths.resolve(candidate)
		if (fs.exists(dir)) return dir
	}

	return null
}

commands.registerHandler('serve', {
	description: 'Start the API server with file-based endpoints',
	argsSchema,
	handler: serve,
})
