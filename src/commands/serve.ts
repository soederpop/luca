import { z } from 'zod'
import { commands, schemaShape, zodBaseType } from '../command.js'
import { CommandOptionsSchema } from '../schemas/base.js'
import type { ContainerContext } from '../container.js'
import type { ExpressServer } from '../servers/express.js'

declare module '../command.js' {
	interface AvailableCommands {
		serve: ReturnType<typeof commands.registerHandler>
	}
}

/** The setup file `luca serve` loads on its own when it exists and --setup is not passed. */
const SETUP_CONVENTION = 'luca.serve.ts'

/** Servers that have their own command and must not start through serve. */
const EXCLUDED_SERVERS: Record<string, string> = {
	mcp: 'Start MCP servers with `luca mcp` instead.',
}

/** Flags that only mean something to the default express app. */
const EXPRESS_ONLY_FLAGS = ['endpointsDir', 'staticDir', 'watch', 'tailscaleAuth', 'cors'] as const

/** Flags serve owns. They are never passed on to a named server as options. */
const SERVE_FLAGS = new Set(['_', '_cacheKey', 'server', 'setup', 'force', 'anyPort', 'open', 'tailnet', 'funnel', 'tailnetPort', 'public', 'port', 'host', ...EXPRESS_ONLY_FLAGS])

export const positionals = ['server']

export const examples = [
	'luca serve',
	{ command: 'luca serve websocket --port 9000', description: 'Start any registered server by name' },
	{ command: 'luca serve chatService --ui --tailnet', description: 'Server options are flags, and --tailnet/--public work for any server with a port' },
]

export const argsSchema = CommandOptionsSchema.extend({
	server: z.string().optional().describe('Name of a registered server to start, e.g. websocket or chatService. Default: the express app with endpoints and static files. Any other flag the server declares in its options is passed to it'),
	port: z.number().optional().describe('Port to listen on (default: 3000 for express, else the server\'s own default)'),
	host: z.string().optional().describe('Address to listen on, e.g. 127.0.0.1 for this machine only (default: 0.0.0.0, every network interface)'),
	endpointsDir: z.string().optional().describe('Directory to load endpoints from'),
	staticDir: z.string().optional().describe('Directory to serve static files from'),
	setup: z.string().optional().describe(`Path to a TS module that customizes the server. Default: ${SETUP_CONVENTION} in the project folder, when it exists. Any server: \`export const options\` (constructor options, flags win) and a default export that receives the server before start. Express also gets \`before(app, server)\` (runs ahead of cors/static), \`middleware\` and \`create(app, server)\` (before endpoints mount), \`beforeStart(options, server)\`, and its default export runs after endpoints mount`),
	cors: z.boolean().default(true).describe('Enable CORS'),
	force: z.boolean().default(false).describe('Kill any process currently using the target port'),
	anyPort: z.boolean().default(false).describe('Find an available port starting above 3000'),
	open: z.boolean().default(true).describe('Open the server URL in Google Chrome (named servers: only when --open is passed)'),
	watch: z.boolean().default(false).describe('Watch endpoint files and hot-reload handlers on change'),
	tailnet: z.boolean().default(false).describe('Also expose the server over HTTPS on your tailnet with tailscale serve'),
	funnel: z.boolean().default(false).describe('Expose the server on the public internet with Tailscale Funnel'),
	tailscaleAuth: z.boolean().default(false).describe('Reject requests that did not come over Tailscale, static files included, and put the tailnet user on ctx.request.user (pairs well with --tailnet)'),
	tailnetPort: z.number().optional().describe('HTTPS port on the tailnet side for --tailnet/--funnel (default 443; funnel allows only 443, 8443, 10000)'),
	public: z.boolean().default(false).describe('Put the server on a public https URL with a Cloudflare quick tunnel. Needs cloudflared, no account. For demos: the URL changes every run and Server-Sent Events do not pass'),
})

type ServeOptions = z.infer<typeof argsSchema>

export default async function serve(options: ServeOptions, context: ContainerContext) {
	const container = context.container as any

	if (options.server && options.server !== 'express') {
		return serveNamedServer(options.server, options, container)
	}

	return serveExpress(options, container)
}

async function serveExpress(options: ServeOptions, container: any) {
	const { fs, paths, manifest } = container

	const port = await claimPort(options.port ?? 3000, options, container)
	const staticDir = options.staticDir ? paths.resolve(options.staticDir) : paths.resolve('public')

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
		...setup.options,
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
	options?: Record<string, any>
	before?: (app: any, server: ExpressServer) => any
	create?: (app: any, server: ExpressServer) => any
	beforeStart?: (options: any, server: ExpressServer) => any
	afterEndpoints?: (server: ExpressServer) => any
}

/**
 * Resolve the setup module (`--setup`, else `luca.serve.ts` when it exists) into
 * the lifecycle slots serve knows about.
 *
 * - `export const options = {...}` become constructor options. Flags win over them.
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
	const { fs, paths } = container
	let setupPath: string
	if (options.setup) {
		setupPath = paths.resolve(options.setup)
		if (!fs.exists(setupPath)) {
			console.error(`Setup module not found: ${setupPath}`)
			process.exit(1)
		}
	} else {
		setupPath = paths.resolve(SETUP_CONVENTION)
		if (!fs.exists(setupPath)) return {}
		// Loading a file the user did not name changes what the server does, so say so.
		console.log(`Using setup from ${SETUP_CONVENTION}`)
	}
	const mod = container.feature('vm').loadModule(setupPath, { container })

	// A bare function module (module.exports = fn) is the legacy default-export form
	const defaultFn = typeof mod === 'function' ? mod : mod.default
	const middleware: any[] = Array.isArray(mod.middleware) ? mod.middleware : mod.middleware ? [mod.middleware] : []
	const userCreate = typeof mod.create === 'function' ? mod.create : undefined

	const hooks: SetupHooks = {}
	if (mod.options && typeof mod.options === 'object') hooks.options = mod.options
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
 * Start any registered server by name. Flags the server declares in its optionsSchema
 * become constructor options; the setup module's `options` export fills in what a
 * flag cannot carry (functions, nested objects).
 */
async function serveNamedServer(name: string, options: ServeOptions, container: any) {
	const { servers } = container

	if (EXCLUDED_SERVERS[name]) {
		console.error(`luca serve can't start the ${name} server. ${EXCLUDED_SERVERS[name]}`)
		process.exit(1)
	}

	if (!servers.has(name)) {
		const available = servers.available.filter((id: string) => !EXCLUDED_SERVERS[id])
		console.error(`No server named "${name}". Available: ${available.join(', ')}`)
		process.exit(1)
	}

	const ServerClass: any = servers.lookup(name)
	const shape = schemaShape(ServerClass.optionsSchema) || {}
	const argv = container.argv || {}

	const misplaced = EXPRESS_ONLY_FLAGS.filter((flag) => flagPassed(flag, container) && !(flag in shape))
	if (misplaced.length) {
		const flags = misplaced.map((f) => `--${container.utils.stringUtils.kebabCase(f)}`).join(', ')
		console.error(`${flags} ${misplaced.length > 1 ? "only work" : "only works"} with the default express server, not ${name}.`)
		process.exit(1)
	}

	const serverOptions: Record<string, any> = {}
	for (const [key, value] of Object.entries(argv)) {
		if (key in shape && (!SERVE_FLAGS.has(key) || (EXPRESS_ONLY_FLAGS.includes(key as any) && flagPassed(key, container)))) {
			serverOptions[key] = coerceFlag(shape[key], value)
		}
	}

	// No --port means the server picks its own default (and drifts off a busy one).
	let port = options.port
	if (port !== undefined || options.anyPort) port = await claimPort(port ?? 3001, options, container)

	const setup = loadSetupModule(options, container)
	const server = container.server(name, {
		...setup.options,
		...serverOptions,
		...(port !== undefined ? { port } : {}),
		...(options.host ? { host: options.host } : {}),
	})

	if (setup.afterEndpoints) await setup.afterEndpoints(server)

	try {
		await server.start({ ...(port !== undefined ? { port } : {}), ...(options.host ? { host: options.host } : {}) })
	} catch (error: any) {
		if (error?.code === 'EADDRINUSE') {
			console.error(`Port ${error.port ?? port} is already in use.`)
			console.error(`Use --force to kill the process on this port, or --any-port to find another port.`)
			process.exit(1)
		}
		throw error
	}

	// Register before any tunnel so the server stops last (cleanups run LIFO).
	void container.runUntilShutdown(async () => { await server.stop() })

	// A websocket in noServer mode binds nothing, so there is no port to share.
	const listeningPort = serverOptions.noServer ? undefined : server.port
	console.log(listeningPort ? `\n${name} listening on http://localhost:${listeningPort}` : `\n${name} started`)

	if (options.open && flagPassed('open', container) && listeningPort) {
		try {
			await container.feature('opener').open(`http://localhost:${listeningPort}`)
		} catch (error) {
			console.warn(`Could not open browser automatically: ${(error as Error).message}`)
		}
	}

	if ((options.public || options.tailnet || options.funnel) && !listeningPort) {
		console.error(`\n--public/--tailnet/--funnel need a port, and ${name} is not listening on one.`)
	} else {
		if (options.public) await publishOnQuickTunnel(container, listeningPort!)
		if (options.tailnet || options.funnel) await publishOnTailnet(container, listeningPort!, options)
	}

	console.log()
	await container.runUntilShutdown()
}

/**
 * Make sure the port is free. With --force, kill whatever holds it.
 * Exits the process when the port stays busy.
 */
async function claimPort(port: number, options: ServeOptions, container: any): Promise<number> {
	const { networking, proc } = container

	if (options.anyPort) {
		port = await networking.findOpenPort(3001)
	}

	if (await networking.isPortOpen(port)) return port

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

	for (let i = 0; i < 10; i++) {
		if (await networking.isPortOpen(port)) return port
		await new Promise((resolve) => setTimeout(resolve, 100))
	}

	console.error(`Failed to free port ${port} after terminating process(es): ${pids.join(', ')}`)
	process.exit(1)
}

/**
 * Whether the user typed this flag. argv cannot tell: the parser fills every boolean
 * flag with false, and the schema fills defaults, so look at the raw command line.
 */
function flagPassed(key: string, container: any): boolean {
	const kebab = container.utils.stringUtils.kebabCase(key)
	const names = new Set([key, kebab, `no-${kebab}`, `no${key[0]!.toUpperCase()}${key.slice(1)}`])
	return process.argv.some((arg) => arg.startsWith('--') && names.has(arg.slice(2).split('=')[0]!))
}

/**
 * Fit a minimist value to the server option's schema type. minimist turns `--token 1234`
 * into a number and a single `--assistants a,b` into one string.
 */
function coerceFlag(field: any, value: any): any {
	const type = zodBaseType(field)
	if (type === 'string' && typeof value === 'number') return String(value)
	if (type === 'array' && !Array.isArray(value)) return String(value).split(',').map((v) => v.trim()).filter(Boolean)
	return value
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
	description: 'Start the API server with file-based endpoints, or any registered server by name',
	argsSchema,
	positionals,
	examples,
	handler: serve,
})
