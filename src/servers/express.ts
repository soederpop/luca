import express from 'express'
import type { Express } from 'express'
import cors from 'cors'
import { z } from 'zod'
import { ServerStateSchema, ServerOptionsSchema } from '../schemas/base.js'
import { type StartOptions, Server, type ServerState } from '../server.js'
import { Endpoint, type EndpointModule, warnUnknownExports } from '../endpoint.js'
import { desktopKitMiddleware } from '../web/desktop/index.js'

declare module '../server' {
  interface AvailableServers {
    express: typeof ExpressServer
  }
}

export const ExpressServerOptionsSchema = ServerOptionsSchema.extend({
  cors: z.boolean().optional().describe('Whether to enable CORS middleware'),
  static: z.string().optional().describe('Path to serve static files from'),
  historyFallback: z.boolean().optional().describe('Serve index.html for unmatched routes (SPA history fallback)'),
  before: z.any().optional().describe('(app: Express, server: Server) => Express — runs first, before cors, body parsing and static. For guards that must gate static files too'),
  create: z.any().optional().describe('(app: Express, server: Server) => Express — runs after cors, body parsing and static, before endpoints mount'),
  beforeStart: z.any().optional().describe('(options: StartOptions, server: Server) => Promise<any>'),
})
export type ExpressServerOptions = z.infer<typeof ExpressServerOptionsSchema>

const defaultCreate = (app: Express, server: Server) => app
const defaultBefore = (app: Express, server: Server) => app

/** Document-level overrides for the generated OpenAPI spec. */
export interface OpenAPISpecOptions {
  title?: string
  version?: string
  description?: string
  summary?: string
  /** Public URLs for the API. Defaults to the local address the server bound to. */
  servers?: Array<{ url: string; description?: string }>
  /** OpenAPI `components.securitySchemes` — e.g. `{ bearerAuth: { type: 'http', scheme: 'bearer' } }` */
  securitySchemes?: Record<string, any>
  /** Root security requirement applied to every endpoint that does not export its own */
  security?: any[]
}

/**
 * Express.js HTTP server with automatic endpoint mounting, CORS, and SPA history fallback.
 *
 * Wraps an Express application with convention-based endpoint discovery. Endpoint
 * modules (files exporting `path` plus `get`/`post`/`put`/`patch`/`delete` handlers)
 * are mounted as routes — this is what `luca serve` does with your project's
 * `endpoints/` folder via `useEndpoints(dir)`. Supports static file serving, CORS,
 * and single-page app history fallback out of the box.
 *
 * @extends Server
 *
 * Behavioral contracts worth knowing:
 * - **CORS is ON by default** — pass `cors: false` to disable it, not just omit the option.
 * - JSON and urlencoded body parsers are pre-installed (500mb limit).
 * - **File uploads are opt-in per endpoint** — export `<method>Upload` (e.g.
 *   `postUpload = { fields: { file: { accept: ['application/pdf'], maxSize: '25mb' } } }`)
 *   and multipart bodies are parsed into `{ filename, mimeType, size, buffer }`
 *   handed to the handler under the field name. Files are buffered in memory and
 *   capped (25mb per file, 10 files by default), so oversized uploads fail with a
 *   413 rather than exhausting the process — route genuinely large files to object
 *   storage instead. Oversized/unaccepted/undeclared fields become 413/415/400.
 * - The generated OpenAPI spec follows those same declarations: `<method>Upload`
 *   is described as `multipart/form-data`, `<method>Response` (a zod schema) types
 *   the 200 body, `<method>Responses` merges raw status entries like 202, and route
 *   params are templated (`/things/{id}`) and marked `in: path`.
 * - Endpoint handlers receive `(params, ctx)` where `params` merges query + body +
 *   route params; the return value is sent as JSON. Thrown ZodErrors become 400s,
 *   other errors become 500s.
 * - Endpoint modules can declare built-in IP-keyed sliding-window rate limiting by
 *   exporting `rateLimit: { maxRequests, windowSeconds }` (all methods) or per-method
 *   variants like `getRateLimit` — no need to hand-roll one. Over-limit requests get 429.
 * - `historyFallback: true` (requires `static`) serves `index.html` for unmatched
 *   GET routes, wired up during `start()`.
 * - Every express server also serves the Luca Desktop kit at `/_luca/desktop/kit.css`
 *   and `kit.js` (see `luca/web/desktop`), so a page it serves can open as a tile of
 *   Luca Desktop with the app's look, keys and palette.
 *
 * For raw custom routes there are three doors: the `create: (app, server) => app`
 * option hook (runs after cors, body parsing and static, before endpoints mount;
 * a `before` hook with the same signature runs ahead of all of those, for auth
 * guards that must cover static files too),
 * `server.app.use(...)` after creation, or `luca serve --setup setup.ts` from the
 * CLI. A setup file can export `middleware` (an array mounted before endpoints),
 * `create`, `beforeStart`, and a default function that receives the server after
 * endpoints mount — see docs/examples/serve-setup-tailscale-auth.ts.
 *
 * @example
 * ```typescript
 * const server = container.server('express', { static: './public' })
 *
 * // custom routes on the underlying Express app, before or after start
 * server.app.get('/health', (req, res) => res.json({ ok: true }))
 *
 * // mount endpoint modules — useEndpoints(dir) does the same for a folder
 * // of endpoint files (that's what `luca serve` does with endpoints/)
 * await server.useEndpointModules([
 *   { path: '/status', get: async () => ({ ok: true }) },
 * ])
 *
 * // grab a free port so the example runs anywhere; a fixed port works too
 * const port = await container.feature('networking').findOpenPort(3400)
 * await server.start({ port })
 * console.log(server.port === port)       // true
 *
 * const api = container.client('rest', { baseURL: `http://localhost:${server.port}` })
 * console.log(await api.get('/health'))   // { ok: true }
 * await server.stop()
 * ```
 *
 * @example
 * ```typescript
 * // endpoints/status.ts — a rate-limited endpoint module, mounted by `luca serve`:
 * //   export const path = '/status'
 * //   export const rateLimit = { maxRequests: 10, windowSeconds: 60 } // all methods
 * //   export async function get() { return { ok: true } }
 *
 * // Custom middleware via the create hook (runs before endpoints mount)
 * const seen = []
 * const server = container.server('express', {
 *   create: (app, server) => {
 *     app.use((req, res, next) => { seen.push(req.path); next() })
 *     return app
 *   },
 * })
 * server.app.get('/ping', (req, res) => res.json({ pong: true }))
 *
 * const port = await container.feature('networking').findOpenPort(3410)
 * await server.start({ port })
 * const api = container.client('rest', { baseURL: `http://localhost:${port}` })
 * console.log(await api.get('/ping'))   // { pong: true }
 * console.log(seen)                     // ['/ping']
 * await server.stop()
 * ```
 *
 * @example
 * ```typescript
 * // Serve a project's endpoints/ folder. One file is one route.
 * const fs = container.feature('fs')
 * await fs.ensureFolder('endpoints')
 * await fs.writeFileAsync('endpoints/bikes.ts', `
 * // \`path\` is required. A handler is an exported function named after its
 * // HTTP method: get, post, put, patch. \`params\` merges the route params (:id),
 * // the query string and the JSON body. The return value is sent as JSON.
 * export const path = '/bikes/:id'
 * export async function get(params) { return { id: params.id, color: params.color ?? null } }
 * export async function put(params) { return { replaced: params.id, model: params.model } }
 *
 * // DELETE: \`delete\` is a reserved word, so name the function \`del\` and
 * // export it as \`delete\`. An export named \`destroy\` is NOT mounted (404).
 * async function del(params) { return { deleted: params.id } }
 * export { del as delete }
 * `)
 *
 * const server = container.server('express')
 * await server.useEndpoints(container.paths.resolve('endpoints'))
 * const port = await container.feature('networking').findOpenPort(3000)
 * await server.start({ port })
 *
 * const api = container.client('rest', { baseURL: `http://localhost:${port}`, json: true })
 * console.log(await api.get('/bikes/7', { color: 'red' }))   // { id: '7', color: 'red' }
 * console.log(await api.put('/bikes/7', { model: 'Racer' })) // { replaced: '7', model: 'Racer' }
 * console.log(await api.delete('/bikes/7'))                  // { deleted: '7' }
 * await server.stop()
 * ```
 */
export class ExpressServer<T extends ServerState = ServerState, K extends ExpressServerOptions = ExpressServerOptions> extends Server<T,K> {
    static override shortcut = 'servers.express' as const
    static override stability = 'core' as const
    static override category = 'networking' as const
    static override stateSchema = ServerStateSchema
    static override optionsSchema = ExpressServerOptionsSchema

    static { Server.register(this, 'express') }
  
    _app?: Express
    _listener?: any
    _mountedEndpoints: Endpoint[] = []

    /** The raw express module itself — handy for `server.express.static(...)`, `server.express.Router()`, etc. */
    get express(): typeof express {
      return express
    }

    /**
     * The underlying Node http.Server, available once the app is listening
     * (`undefined` before `start()`). Pass it — or this express server itself —
     * to `container.server('websocket', { server })` to run a WebSocket on the
     * same port via the Upgrade handshake.
     */
    get httpServer(): any {
      return this._listener
    }

    /** The lifecycle hooks resolved from options: `before(app, server)` runs first, ahead of cors/body parsing/static (for guards that must cover static files); `create(app, server)` runs after those, before endpoints mount; `beforeStart(startOptions, server)` runs inside start() before listening. All default to no-ops. */
    get hooks(): { before: (app: Express, server: Server) => Express; create: (app: Express, server: Server) => Express; beforeStart: (options: any, server: Server) => any } {
      const { before = defaultBefore, create = defaultCreate, beforeStart = () => {} } = this.options

      return {
        before,
        create,
        beforeStart
      }
    }

    /**
     * The underlying Express application, built lazily on first access:
     * CORS (unless `cors: false`), JSON + urlencoded body parsers, optional
     * static file serving, then the `create` hook. Use it to register raw
     * routes and middleware directly.
     *
     * @example
     * ```typescript
     * const server = container.server('express')
     * server.app.use((req, res, next) => { console.log(req.method, req.path); next() })
     * server.app.get('/health', (req, res) => res.json({ ok: true }))
     *
     * const port = await container.feature('networking').findOpenPort(3420)
     * await server.start({ port })
     * const api = container.client('rest', { baseURL: `http://localhost:${port}` })
     * console.log(await api.get('/health'))   // { ok: true }
     * await server.stop()
     * ```
     */
    get app(): Express {
      if(this._app) {
        return this._app
      }
      
      let app = express()

      // @ts-ignore-next-line
      const server : Server = this
      app = this.hooks.before(app, server) || app

      if (this.options.cors !== false) {
        app.use(cors())
      }
      
      app.use(express.json({ limit: "500mb" }))
      app.use(express.urlencoded({ extended: true, limit: "500mb", parameterLimit: 50000 }))

      // A body the parsers reject answers JSON like every endpoint error does.
      // Express would answer an HTML page with a stack trace from this process.
      app.use((err: any, _req: any, res: any, next: any) => {
        // body-parser marks its errors with a `type` and a status. Anything else is not ours.
        if (typeof err?.type !== 'string' || typeof err.status !== 'number') return next(err)
        const status = err.status
        const error = err.type === 'entity.parse.failed' ? 'The request body is not valid JSON' : String(err.message || 'The request body could not be read')
        res.status(status).json({ error })
      })

      // The Luca Desktop kit (/_luca/desktop/kit.css, kit.js): a page on any Luca server can be a tile.
      app.use(desktopKitMiddleware())
      
      if (this.options.static) {
        app.use(express.static(this.options.static))
      }
      
      this._app = this.hooks.create(app, server) || app

      return this._app
    }
  
    /**
     * Start the Express HTTP server. A runtime `port` overrides the constructor
     * option and is written to state so `server.port` always reflects reality.
     * Runs the `beforeStart` hook, wires the SPA history fallback (when
     * `historyFallback` + `static` are set), then listens. Resolves once the
     * server is accepting connections; calling start() while already listening
     * is a no-op. Rejects with the listen error (e.g. `code: 'EADDRINUSE'`
     * when the port is busy) instead of hanging — so `await start()` is
     * try/catch-able.
     *
     * @param options - Optional runtime overrides for port and host (host defaults to '0.0.0.0')
     *
     * @example
     * ```typescript
     * const server = container.server('express')
     * server.app.get('/ping', (req, res) => res.json({ pong: true }))
     *
     * // findOpenPort keeps the example collision-free; start({ port: 3000 }) works the same
     * const port = await container.feature('networking').findOpenPort(3430)
     * await server.start({ port })
     * console.log(server.isListening)    // true
     * console.log(server.port === port)  // true — runtime port wins over options
     * await server.stop()
     * ```
     */
    override async start(options?: StartOptions): Promise<this> {
      if (this.isListening) {
        return this
      }

      await this._drainPendingPlugins()

      // Apply runtime port to state so this.port reflects the override
      if (options?.port) {
        this.state.set('port', options.port)
      }

      const startOptions = {
        port: this.port,
        host: options?.host || this.options.host || '0.0.0.0',
      }

      // @ts-ignore-next-line
      await this.hooks.beforeStart(startOptions, this)

      // SPA history fallback: serve index.html for unmatched GET routes
      if (this.options.historyFallback && this.options.static) {
        const indexPath = `${this.options.static}/index.html`
        this.app.get('*', (_req: any, res: any) => {
          res.sendFile(indexPath)
        })
      }

      // Reject on listen errors (EADDRINUSE etc.) — without the error handler
      // the failure surfaces as an uncatchable async emit and start() hangs forever.
      await new Promise((res, rej) => {
        const listener = this.app.listen(startOptions.port, startOptions.host, () => {
          listener.removeListener('error', onError)
          this.state.set('listening', true)
          res(null)
        })
        const onError = (err: any) => {
          this._listener = undefined
          rej(err)
        }
        this._listener = listener
        listener.once('error', onError)
      })

      return this
    }

    /**
     * Stop the HTTP listener. Waits up to 500ms for the underlying server to
     * close (open keep-alive connections can hold it), then marks the server
     * stopped either way — so stop() never hangs a CLI command.
     *
     * @example
     * ```typescript
     * const server = container.server('express')
     * const port = await container.feature('networking').findOpenPort(3440)
     * await server.start({ port })
     * // ... handle requests ...
     * await server.stop()
     * console.log(server.isListening)   // false
     * ```
     */
    override async stop(): Promise<this> {
      if (this.isStopped) {
        return this
      }

      await Promise.race([
        new Promise<void>((resolve) => {
          if (!this._listener) {
            resolve()
            return
          }

          try {
            this._listener.close(() => {
              this._listener = undefined
              resolve()
            })
          } catch {
            this._listener = undefined
            resolve()
          }
        }),
        new Promise<void>((resolve) => setTimeout(resolve, 500)),
      ])

      this.state.set('listening', false)
      this.state.set('stopped', true)
      return this
    }
    
    /**
     * Mark the server as configured. For express this only sets
     * `state.configured` to true: it does not pick a port and it does not
     * build the app. You do not need to call it. Pass the port to
     * `start({ port })`; for a free port use
     * `container.feature('networking').findOpenPort(3000)`.
     *
     * @returns This server
     *
     * @example
     * ```typescript
     * const server = container.server('express')
     * await server.configure()
     * console.log(server.state.get('configured')) // true
     * console.log(server.port)                    // 3000 (the default; nothing was probed)
     * ```
     */
    override async configure(): Promise<this> {
      this.state.set('configured', true)
      return this
    }

    /**
     * Mount an already-constructed Endpoint instance onto the Express app and
     * track it (mounted endpoints power reloadEndpoint and the OpenAPI spec).
     * Most callers want useEndpoints(dir) or useEndpointModules(mods) instead,
     * which build the Endpoint for you.
     *
     * @param endpoint - A loaded Endpoint instance
     *
     * @example
     * ```typescript
     * // The Endpoint class is on the endpoints registry — no import needed
     * const Endpoint = container.endpoints.baseClass
     *
     * const server = container.server('express')
     * const endpoint = new Endpoint({ path: '/hello' }, container.context)
     * await endpoint.load({
     *   path: '/hello',
     *   get: async (params) => ({ hello: params.name || 'world' }),
     * })
     * server.useEndpoint(endpoint)
     *
     * const port = await container.feature('networking').findOpenPort(3450)
     * await server.start({ port })
     * const api = container.client('rest', { baseURL: `http://localhost:${port}` })
     * console.log(await api.get('/hello', { name: 'luca' }))   // { hello: 'luca' }
     * await server.stop()
     * ```
     */
    useEndpoint(endpoint: Endpoint): this {
      endpoint.mount(this.app)
      this._mountedEndpoints.push(endpoint)
      return this
    }

    /**
     * Discover and mount every endpoint module in a directory (recursive
     * `**\/*.ts` scan). This is how `luca serve` wires up a project's
     * `endpoints/` folder. Each file must export a `path` string (a file
     * without one is skipped, with a warning when it exports handlers) plus handler functions named after
     * HTTP methods. Modules are loaded through the helpers feature's VM-aware
     * loader, so this works from the compiled binary too. A file that fails
     * to load logs an error and is skipped — it does not abort the others.
     *
     * @param dir - Absolute path to the directory containing endpoint modules
     *
     * @example
     * ```typescript
     * // Given an endpoints/users.ts file like this (written here so the example runs):
     * const fs = container.feature('fs')
     * fs.ensureFile(container.paths.join('endpoints', 'users.ts'), [
     *   "export const path = '/users/:id'",
     *   "export async function get(params) { return { id: params.id } }",
     * ].join('\n'))
     *
     * const server = container.server('express')
     * await server.useEndpoints(container.paths.join('endpoints'))
     *
     * const port = await container.feature('networking').findOpenPort(3460)
     * await server.start({ port })
     * const api = container.client('rest', { baseURL: `http://localhost:${port}` })
     * console.log(await api.get('/users/42'))   // { id: '42' } — params merges query + body + route params
     * await server.stop()
     * ```
     */
    async useEndpoints(dir: string): Promise<this> {
      const { Glob } = globalThis.Bun || (await import('bun'))
      const glob = new Glob('**/*.ts')

      // Use the helpers feature's VM-aware loader so endpoints can resolve
      // packages like zod and luca even from the compiled binary
      const helpers = this.container.feature('helpers') as any

      for await (const file of glob.scan({ cwd: dir, absolute: true })) {
        try {
          const mod = await helpers.loadModuleExports(file)
          const endpointModule: EndpointModule = mod.default || mod

          if (!endpointModule.path) {
            // A support module is fine. A file with handlers and no path is a
            // mistake, and its routes would be missing with nothing to say why.
            const handlers = ['get', 'post', 'put', 'patch', 'delete'].filter((method) => typeof (endpointModule as any)[method] === 'function')
            if (handlers.length) {
              console.warn(`[endpoints] ${file} exports ${handlers.join(', ')} but no \`path\`, so it is not mounted. Add: export const path = '/api/...'`)
            }
            continue
          }

          warnUnknownExports(mod, file)

          const endpoint = new Endpoint(
            { path: endpointModule.path, filePath: file },
            this.container.context
          )
          await endpoint.load(endpointModule)
          this.useEndpoint(endpoint)
        } catch (err) {
          console.error(`Failed to load endpoint from ${file}:`, err)
        }
      }

      return this
    }

    /**
     * Reload a mounted endpoint by its file path. Re-reads the module through
     * the helpers VM loader so the next request picks up the new handlers.
     *
     * @param filePath - Absolute path to the endpoint file
     * @returns The reloaded Endpoint, or null if no mounted endpoint matches
     *
     * @example
     * ```typescript
     * const fs = container.feature('fs')
     * const file = container.paths.join('endpoints', 'users.ts')
     * fs.ensureFile(file, "export const path = '/users/:id'\nexport async function get(params) { return { id: params.id } }")
     *
     * const server = container.server('express')
     * await server.useEndpoints(container.paths.join('endpoints'))
     *
     * // after editing endpoints/users.ts on disk (e.g. from a file watcher):
     * fs.ensureFile(file, "export const path = '/users/:id'\nexport async function get(params) { return { id: params.id, v: 2 } }", true)
     * const reloaded = await server.reloadEndpoint(file)
     * console.log(reloaded ? 'hot-reloaded' : 'not a mounted endpoint')
     * ```
     */
    async reloadEndpoint(filePath: string): Promise<Endpoint | null> {
      const endpoint = this._mountedEndpoints.find(ep => (ep.options as any).filePath === filePath)
      if (!endpoint) return null

      const helpers = this.container.feature('helpers') as any
      const mod = await helpers.loadModuleExports(filePath, { cacheBust: true })
      const endpointModule: EndpointModule = mod.default || mod
      await endpoint.load(endpointModule)
      return endpoint
    }

    /**
     * Mount endpoint modules you already have in memory (imported or inline
     * objects) instead of scanning a directory. Same module contract as
     * useEndpoints: each needs a `path` plus HTTP-method handlers; modules
     * without a `path` are skipped, and a module that fails to load logs an
     * error without aborting the rest.
     *
     * @param modules - Array of endpoint modules (or their `import()` results)
     *
     * @example
     * ```typescript
     * const server = container.server('express')
     * await server.useEndpointModules([
     *   {
     *     path: '/status',
     *     get: async () => ({ ok: true }),
     *   },
     *   {
     *     path: '/echo',
     *     post: async (params) => ({ received: params }),
     *   },
     * ])
     *
     * const port = await container.feature('networking').findOpenPort(3480)
     * await server.start({ port })
     * const api = container.client('rest', { baseURL: `http://localhost:${port}` })
     * console.log(await api.post('/echo', { hello: 'world' }))   // { received: { hello: 'world' } }
     * await server.stop()
     * ```
     */
    async useEndpointModules(modules: EndpointModule[]): Promise<this> {
      for (const mod of modules) {
        try {
          const endpointModule: EndpointModule = (mod as any).default || mod

          if (!endpointModule.path) {
            continue
          }

          const endpoint = new Endpoint(
            { path: endpointModule.path },
            this.container.context
          )
          await endpoint.load(endpointModule)
          this.useEndpoint(endpoint)
        } catch (err) {
          console.error(`Failed to load endpoint module (${(mod as any).path || 'unknown'}):`, err)
        }
      }

      return this
    }

    /**
     * Register a GET /openapi.json route that serves the OpenAPI 3.1 spec
     * generated from all mounted endpoints (regenerated per request, so
     * endpoints mounted later still show up).
     *
     * @param options - Optional info-block overrides (title, version, description)
     *
     * @example
     * ```typescript
     * const server = container.server('express')
     * await server.useEndpointModules([
     *   { path: '/status', get: async () => ({ ok: true }) },
     * ])
     * server.serveOpenAPISpec({ title: 'My API', version: '2.0.0' })
     *
     * const port = await container.feature('networking').findOpenPort(3470)
     * await server.start({ port })
     * const api = container.client('rest', { baseURL: `http://localhost:${port}` })
     * const spec = await api.get('/openapi.json')
     * console.log(spec.info.title, Object.keys(spec.paths))   // My API [ '/status' ]
     * await server.stop()
     * ```
     */
    serveOpenAPISpec(options: OpenAPISpecOptions = {}): this {
      const server = this
      this.app.get('/openapi.json', (_req: any, res: any) => {
        res.json(server.generateOpenAPISpec(options))
      })
      return this
    }

    /**
     * Build an OpenAPI 3.1 document describing every mounted endpoint —
     * paths come from the endpoint modules, parameter schemas from their
     * zod method schemas (e.g. `getSchema`), and the server URL from the
     * current port.
     *
     * @param options - Info-block overrides (title, version, description), plus
     *   `servers` for the public URL and `securitySchemes` / `security` to
     *   document authentication
     * @returns The OpenAPI spec as a plain object
     *
     * @example
     * ```typescript
     * const server = container.server('express')
     * await server.useEndpointModules([
     *   { path: '/status', get: async () => ({ ok: true }) },
     * ])
     * const spec = server.generateOpenAPISpec({ title: 'My API' })
     * console.log(spec.info.title)          // 'My API'
     * console.log(Object.keys(spec.paths))  // ['/status']
     * ```
     */
    generateOpenAPISpec(options: OpenAPISpecOptions = {}): Record<string, any> {
      const paths: Record<string, any> = {}

      for (const ep of this._mountedEndpoints) {
        // Keyed by the OpenAPI-templated path (`/things/{id}`), not the express
        // one (`/things/:id`) — generated clients build broken URLs otherwise.
        paths[ep.openAPIPath] = ep.toOpenAPIPathItem()
      }

      const { securitySchemes, security, servers } = options

      return {
        openapi: '3.1.0',
        info: {
          title: options.title || 'Luca API',
          version: options.version || '1.0.0',
          description: options.description || 'Auto-generated from Luca endpoints',
          // info.summary is an OpenAPI 3.1 field — only include it when provided
          ...(options.summary ? { summary: options.summary } : {}),
        },
        servers: servers || [{ url: `http://localhost:${this.port}` }],
        ...(securitySchemes ? { components: { securitySchemes } } : {}),
        ...(security ? { security } : {}),
        paths,
      }
    }
}

export default ExpressServer
