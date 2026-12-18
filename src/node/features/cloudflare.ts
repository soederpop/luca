import { z } from 'zod'
import { FeatureEventsSchema, FeatureStateSchema, FeatureOptionsSchema } from '../../schemas/base.js'
import { Feature } from '../feature.js'
import { PROJECT_FILE } from '../project-manifest.js'
import { WORKER_RUNTIME_MODULE, buildWorkerRuntime, downloadWorkerBundle, findWorkerBundle, workerSourceDir } from '../../worker/runtime-bundle.js'

// ─── Schemas ────────────────────────────────────────────────────────────────

export const CloudflareStateSchema = FeatureStateSchema.extend({
  accountId: z.string().optional().describe('The account id in use, once resolved'),
  lastDeployment: z.any().optional().describe('The result of the last deploy() in this process'),
})
export type CloudflareState = z.infer<typeof CloudflareStateSchema>

export const CloudflareOptionsSchema = FeatureOptionsSchema.extend({
  apiToken: z.string().optional().describe('Cloudflare API token. Default: the CLOUDFLARE_API_TOKEN environment variable'),
  accountId: z.string().optional().describe('Cloudflare account id. Default: CLOUDFLARE_ACCOUNT_ID, or the only account the token can see'),
  baseURL: z.string().default('https://api.cloudflare.com/client/v4').describe('Cloudflare API root. Change it only to point at a test double'),
})
export type CloudflareOptions = z.infer<typeof CloudflareOptionsSchema>

export const CloudflareEventsSchema = FeatureEventsSchema.extend({
  progress: z.tuple([z.string().describe('What the deploy is doing now')]).describe('Emitted for each step of a build or deploy'),
  deployed: z.tuple([z.any().describe('The deployment result')]).describe('Emitted when a Worker is live'),
}).describe('Cloudflare events')

/** One module of a Worker upload. */
export interface CloudflareWorkerModule {
  /** File name the module is uploaded under, e.g. main.mjs */
  name: string
  /** ES module source text */
  content: string
}

/** A Worker binding, in the shape of Cloudflare's upload metadata. */
export type CloudflareBinding = { type: string; name: string } & Record<string, any>

export interface CloudflareAssetsConfig {
  /** What a path with no matching file gets. "single-page-application" serves index.html */
  not_found_handling?: 'none' | '404-page' | 'single-page-application'
  html_handling?: 'auto-trailing-slash' | 'force-trailing-slash' | 'drop-trailing-slash' | 'none'
  /** Send every request (true) or these path patterns to the Worker before static files */
  run_worker_first?: boolean | string[]
}

export interface CloudflareDeployWorkerOptions {
  /** Worker name. Becomes the first label of its workers.dev hostname */
  name: string
  modules: CloudflareWorkerModule[]
  /** Name of the entry module. Default: the first module */
  mainModule?: string
  /** Folder of static files to serve */
  assetsDirectory?: string
  assetsConfig?: CloudflareAssetsConfig
  bindings?: CloudflareBinding[]
  compatibilityDate?: string
  compatibilityFlags?: string[]
  /** Turn on the workers.dev URL. Default true */
  workersDev?: boolean
}

export interface CloudflareDeployResult {
  name: string
  accountId: string
  /** The public URL, when the account has a workers.dev subdomain */
  url?: string
  /** Why there is no URL, when there is none */
  urlHint?: string
  assets?: { files: number; uploaded: number }
  modules: string[]
  database?: { name: string; uuid: string; created: boolean }
  endpoints?: Array<{ path: string; file: string }>
  assistants?: string[]
}

/** What `luca.deploy.yml` may hold. Every key is optional. */
export interface CloudflareProjectConfig {
  /** Worker name. Default: the name in luca.yml or package.json, or the folder name */
  name?: string
  /** Folder of static files. Default: public/ */
  staticDir?: string
  /** Serve index.html for unknown paths. Default: true when staticDir is not set, as `luca serve` does */
  spa?: boolean
  /** D1 database for conversation history. true names it `<name>-db`. Default: true when the project has assistants */
  database?: boolean | string
  /** Bind Workers AI as env.AI */
  ai?: boolean
  /** Plain environment variables */
  vars?: Record<string, string>
  /** Names of secrets. Each value is read from this process's environment at deploy time. A trailing "?" makes one optional */
  secrets?: string[]
  compatibilityDate?: string
  compatibilityFlags?: string[]
}

export interface CloudflareBuildOptions extends CloudflareProjectConfig {
  /** Project root. Default: the container cwd */
  cwd?: string
  /** Folder of endpoint files. Default: endpoints/ or src/endpoints/ */
  endpointsDir?: string
  /** Folder that holds assistant folders. Default: assistants/ */
  assistantsDir?: string
}

export interface CloudflareWorkerBuild {
  name: string
  cwd: string
  modules: CloudflareWorkerModule[]
  mainModule: string
  /** Absolute path of the static folder, when the project has one */
  assetsDirectory?: string
  assetsConfig?: CloudflareAssetsConfig
  endpoints: Array<{ path: string; file: string }>
  assistants: string[]
  /** Project-relative paths of the text files bundled into the Worker */
  files: string[]
  /** True when the Worker carries luca's runtime: it has endpoints or assistants */
  usesRuntime: boolean
  config: CloudflareProjectConfig
  /** Things the author should know: skipped files, inline keys, and so on */
  warnings: string[]
}

/** An error response from the Cloudflare API. */
export class CloudflareApiError extends Error {
  constructor(message: string, public status: number, public errors: Array<{ code?: number; message?: string }> = []) {
    super(message)
    this.name = 'CloudflareApiError'
  }
}

export const DEFAULT_COMPATIBILITY_DATE = '2026-03-01'
const ASSET_FILE_LIMIT_BYTES = 25 * 1024 * 1024
const BUNDLED_TEXT_LIMIT_BYTES = 512 * 1024
const BUNDLED_TEXT_EXTENSIONS = new Set(['.md', '.mdx', '.txt', '.yml', '.yaml', '.json'])
const MODULE_EXTENSIONS = ['.ts', '.tsx', '.js', '.mjs', '.jsx']
const ASSISTANT_MODULE_FILES = ['tools.ts', 'hooks.ts']
const CONFIG_FILE = 'luca.deploy.yml'

const MIME_TYPES: Record<string, string> = {
  html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript',
  json: 'application/json', map: 'application/json', webmanifest: 'application/manifest+json',
  txt: 'text/plain', md: 'text/markdown', xml: 'application/xml', csv: 'text/csv',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', mp4: 'video/mp4', webm: 'video/webm',
  pdf: 'application/pdf', wasm: 'application/wasm', zip: 'application/zip',
}

/** The content type Cloudflare should serve a static file with. */
export function assetContentType(path: string): string {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  return MIME_TYPES[ext] || 'application/octet-stream'
}

/**
 * Turn any text into a legal Worker name: lower case letters, digits and
 * dashes, at most 63 characters, no dash at either end.
 */
export function workerNameFrom(text: string): string {
  const slug = text.toLowerCase().replace(/^@/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63).replace(/-+$/, '')
  return slug || 'luca-worker'
}

/**
 * The hash Cloudflare's asset manifest wants: 32 hex characters. This is the
 * recipe from Cloudflare's own upload example, SHA-256 over the base64 content
 * plus the file extension.
 */
export async function assetHash(base64Content: string, path: string): Promise<string> {
  const dot = path.lastIndexOf('.')
  const extension = dot > path.lastIndexOf('/') ? path.slice(dot + 1) : ''
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(base64Content + extension))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 32)
}

/** Wrap CommonJS output of `bun build` as the function the Worker's vm feature runs. */
export function wrapBundledModule(cjs: string): string {
  return `function (module, exports, require, container, me, my, assistant, console) {\n${cjs}\n}`
}

// ─── Cloudflare ─────────────────────────────────────────────────────────────

/**
 * Deploys luca projects to Cloudflare with nothing but an API token.
 *
 * `deploy()` looks at a project folder the way `luca serve` does and puts it
 * on a `workers.dev` URL:
 *
 * - `public/` becomes static assets. Requests for them are free and do not
 *   run the Worker.
 * - `endpoints/` files become routes. The same files run under `luca serve`.
 * - `assistants/<name>/` folders become assistants at `/api/assistants`, with
 *   their history in a D1 database.
 *
 * Code runs on luca's Worker runtime (`luca/worker`), which is uploaded next
 * to the project's code. A static-only project uploads no runtime at all.
 * Compiling project code needs `bun` on PATH; a static-only deploy does not.
 *
 * The token comes from the `apiToken` option or `CLOUDFLARE_API_TOKEN`. It
 * needs Workers Scripts: Edit, and D1: Edit when the project has assistants.
 *
 * @example
 * ```ts
 * // (no-run) needs CLOUDFLARE_API_TOKEN and puts a Worker on the public internet
 * const cf = container.feature('cloudflare')
 * if (!cf.hasToken) throw new Error('Set CLOUDFLARE_API_TOKEN first')
 * const result = await cf.deploy()
 * console.log(result.url)   // https://my-project.my-subdomain.workers.dev
 * // result: { name, accountId, url, assets: { files, uploaded }, modules, endpoints, assistants }
 * // When the account has no workers.dev subdomain, url is missing and urlHint says why.
 * ```
 */
export class Cloudflare extends Feature<CloudflareState, CloudflareOptions> {
  static override shortcut = 'features.cloudflare' as const
  static override stability = 'experimental' as const
  static override category = 'networking' as const
  static override stateSchema = CloudflareStateSchema
  static override optionsSchema = CloudflareOptionsSchema
  static override eventsSchema = CloudflareEventsSchema
  static { Feature.register(this, 'cloudflare') }

  /** The API token in use, or undefined when none is configured. */
  get apiToken(): string | undefined {
    return this.options.apiToken || process.env.CLOUDFLARE_API_TOKEN || undefined
  }

  /** Whether a token is configured. Says nothing about whether it is valid. */
  get hasToken(): boolean {
    return !!this.apiToken
  }

  private get _baseURL(): string {
    return (this.options.baseURL || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '')
  }

  /**
   * Call the Cloudflare API and return the `result` field of its envelope.
   *
   * @param method - HTTP method
   * @param path - Path under the API root, e.g. `/accounts`
   * @param options.body - A plain object is sent as JSON. A FormData is sent as is
   * @param options.token - Bearer token for this call, when it is not the API token (asset uploads use a session token)
   * @param options.full - Return the whole envelope and the HTTP status instead of `result`
   * @throws CloudflareApiError with the API's own messages
   *
   * @example
   * ```ts
   * const accounts = await cf.request('GET', '/accounts')
   * ```
   */
  async request(method: string, path: string, options: { body?: any; token?: string; query?: Record<string, string | number | undefined>; full?: boolean } = {}): Promise<any> {
    const token = options.token || this.apiToken
    if (!token) {
      throw new Error('No Cloudflare API token. Set CLOUDFLARE_API_TOKEN, or pass apiToken. Create one at https://dash.cloudflare.com/profile/api-tokens with the "Edit Cloudflare Workers" template, and add D1: Edit if the project has assistants.')
    }

    const url = new URL(this._baseURL + path)
    for (const [key, value] of Object.entries(options.query || {})) {
      if (value !== undefined) url.searchParams.set(key, String(value))
    }

    const headers: Record<string, string> = { authorization: `Bearer ${token}` }
    let body: any
    if (options.body instanceof FormData) body = options.body
    else if (options.body !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(options.body)
    }

    const response = await fetch(url, { method, headers, body })
    const text = await response.text()
    let envelope: any
    try {
      envelope = text ? JSON.parse(text) : {}
    } catch {
      envelope = { success: response.ok, errors: [{ message: text.slice(0, 500) }] }
    }

    if (!response.ok || envelope.success === false) {
      const errors: Array<{ code?: number; message?: string }> = Array.isArray(envelope.errors) ? envelope.errors : []
      const detail = errors.map((error) => (error.code ? `[${error.code}] ` : '') + (error.message || '')).filter(Boolean).join('; ')
      const hint = response.status === 401 || response.status === 403
        ? ' Check the token: it needs Workers Scripts: Edit, plus D1: Edit for assistants.'
        : ''
      throw new CloudflareApiError(`Cloudflare API ${method} ${path} failed (${response.status})${detail ? `: ${detail}` : ''}.${hint}`, response.status, errors)
    }

    return options.full ? { status: response.status, ...envelope } : envelope.result
  }

  /**
   * Check that the token is active.
   *
   * @returns `{ id, status }` from Cloudflare
   *
   * @example
   * ```ts
   * // (no-run) needs CLOUDFLARE_API_TOKEN
   * const cf = container.feature('cloudflare')
   * const { status } = await cf.verifyToken()   // 'active'
   * // A bad token throws CloudflareApiError: error.status is 401 or 403,
   * // error.errors is [{ code, message }].
   * ```
   */
  async verifyToken(): Promise<{ id: string; status: string }> {
    return this.request('GET', '/user/tokens/verify')
  }

  /**
   * The accounts the token can see. At most the first 50.
   *
   * @example
   * ```ts
   * // (no-run) needs CLOUDFLARE_API_TOKEN
   * const accounts = await container.feature('cloudflare').listAccounts()
   * // [{ id: '0123456789abcdef0123456789abcdef', name: 'Bicycle Shop' }]
   * // With more than one, pass { accountId } or set CLOUDFLARE_ACCOUNT_ID before a deploy.
   * ```
   */
  async listAccounts(): Promise<Array<{ id: string; name: string }>> {
    const accounts = await this.request('GET', '/accounts', { query: { per_page: 50 } })
    return (accounts || []).map((account: any) => ({ id: account.id, name: account.name }))
  }

  /**
   * The account to deploy to: the `accountId` option, then CLOUDFLARE_ACCOUNT_ID,
   * then the only account the token can see.
   *
   * @throws When the token sees no account, or more than one and none was chosen
   */
  async resolveAccountId(): Promise<string> {
    const known = this.options.accountId || this.state.get('accountId') || process.env.CLOUDFLARE_ACCOUNT_ID
    if (known) {
      this.state.set('accountId', known)
      return known
    }
    const accounts = await this.listAccounts()
    if (accounts.length === 1) {
      this.state.set('accountId', accounts[0]!.id)
      return accounts[0]!.id
    }
    if (!accounts.length) {
      throw new Error('This Cloudflare token cannot see any account. Add Account Settings: Read to it, or set CLOUDFLARE_ACCOUNT_ID.')
    }
    throw new Error(`This Cloudflare token can see ${accounts.length} accounts. Set CLOUDFLARE_ACCOUNT_ID to one of: ${accounts.map((account) => `${account.id} (${account.name})`).join(', ')}`)
  }

  /** The account's workers.dev subdomain, or null when it has never picked one. */
  async workersSubdomain(): Promise<string | null> {
    const accountId = await this.resolveAccountId()
    try {
      const result = await this.request('GET', `/accounts/${accountId}/workers/subdomain`)
      return result?.subdomain || null
    } catch (error) {
      if (error instanceof CloudflareApiError && error.status === 404) return null
      throw error
    }
  }

  /**
   * Find a D1 database by name, or create it.
   *
   * @returns Its `uuid`, and whether this call created it
   *
   * @example
   * ```ts
   * const { uuid } = await cf.ensureD1Database('my-project-db')
   * ```
   */
  async ensureD1Database(name: string): Promise<{ name: string; uuid: string; created: boolean }> {
    const accountId = await this.resolveAccountId()
    const found = await this.request('GET', `/accounts/${accountId}/d1/database`, { query: { name, per_page: 50 } })
    const existing = (found || []).find((database: any) => database.name === name)
    if (existing) return { name, uuid: existing.uuid, created: false }
    const created = await this.request('POST', `/accounts/${accountId}/d1/database`, { body: { name } })
    return { name, uuid: created.uuid, created: true }
  }

  /**
   * Upload a folder of static files for a Worker. Cloudflare stores files by
   * content hash, so only files it has not seen are sent.
   *
   * Dotfiles and node_modules are never uploaded.
   *
   * @returns The token to attach to the Worker upload, and the file counts
   * @throws When a file is over Cloudflare's 25 MiB limit
   */
  async uploadAssets(scriptName: string, directory: string): Promise<{ jwt: string; files: number; uploaded: number }> {
    const accountId = await this.resolveAccountId()
    const fs = this.container.feature('fs')
    const root = this.container.paths.resolve(directory)

    const manifest: Record<string, { hash: string; size: number }> = {}
    const byHash = new Map<string, { base64: string; path: string }>()
    for (const file of this.listAssetFiles(root)) {
      const bytes = fs.readFile(file, null) as Buffer
      if (bytes.length > ASSET_FILE_LIMIT_BYTES) {
        throw new Error(`${file} is ${(bytes.length / 1024 / 1024).toFixed(1)} MiB. Cloudflare static assets are limited to 25 MiB per file.`)
      }
      const key = '/' + this.container.paths.relative(root, file).split(/[\\/]/).join('/')
      const base64 = bytes.toString('base64')
      const hash = await assetHash(base64, key)
      manifest[key] = { hash, size: bytes.length }
      byHash.set(hash, { base64, path: key })
    }

    const session = await this.request('POST', `/accounts/${accountId}/workers/scripts/${scriptName}/assets-upload-session`, { body: { manifest } })
    const buckets: string[][] = session?.buckets || []
    let jwt: string = session?.jwt
    let uploaded = 0

    for (const bucket of buckets) {
      const form = new FormData()
      for (const hash of bucket) {
        const file = byHash.get(hash)
        if (!file) continue
        form.append(hash, new File([file.base64], hash, { type: assetContentType(file.path) }), hash)
        uploaded++
      }
      const result = await this.request('POST', `/accounts/${accountId}/workers/assets/upload`, { body: form, token: session.jwt, query: { base64: 'true' } })
      // The response to the last bucket carries the completion token.
      if (result?.jwt) jwt = result.jwt
    }

    return { jwt, files: Object.keys(manifest).length, uploaded }
  }

  /** The files `uploadAssets` would send from a folder: everything except dotfiles and node_modules. */
  listAssetFiles(directory: string): string[] {
    const fs = this.container.feature('fs')
    const root = this.container.paths.resolve(directory)
    const { files } = fs.walk(root, { directories: false } as any)
    return files
      .filter((file: string) => {
        const segments = this.container.paths.relative(root, file).split(/[\\/]/)
        return !segments.some((segment: string) => segment.startsWith('.') || segment === 'node_modules')
      })
      .sort()
  }

  /**
   * Upload a Worker from modules you already have, and turn on its workers.dev URL.
   * `deploy()` calls this after it builds a project; use it directly for a
   * hand-written Worker.
   *
   * @example
   * ```ts
   * const { url } = await cf.deployWorker({
   *   name: 'hello',
   *   modules: [{ name: 'main.mjs', content: 'export default { fetch: () => new Response("hi") }' }],
   * })
   * ```
   */
  async deployWorker(options: CloudflareDeployWorkerOptions): Promise<CloudflareDeployResult> {
    const accountId = await this.resolveAccountId()
    const { name, modules } = options
    if (!modules.length) throw new Error('deployWorker needs at least one module')
    if (name !== workerNameFrom(name)) {
      throw new Error(`"${name}" is not a legal Worker name. Use lower case letters, digits and dashes, e.g. "${workerNameFrom(name)}".`)
    }

    const metadata: Record<string, any> = {
      main_module: options.mainModule || modules[0]!.name,
      compatibility_date: options.compatibilityDate || DEFAULT_COMPATIBILITY_DATE,
      compatibility_flags: options.compatibilityFlags || ['nodejs_compat'],
      bindings: [...(options.bindings || [])],
    }

    let assets: { files: number; uploaded: number } | undefined
    if (options.assetsDirectory) {
      this.emit('progress', `Uploading static files from ${options.assetsDirectory}`)
      const upload = await this.uploadAssets(name, options.assetsDirectory)
      assets = { files: upload.files, uploaded: upload.uploaded }
      metadata.assets = { jwt: upload.jwt, config: options.assetsConfig || {} }
      if (!metadata.bindings.some((binding: CloudflareBinding) => binding.type === 'assets')) {
        metadata.bindings.push({ type: 'assets', name: 'ASSETS' })
      }
    }

    const form = new FormData()
    // A plain form field, the way wrangler sends it.
    form.append('metadata', JSON.stringify(metadata))
    for (const module of modules) {
      form.append(module.name, new File([module.content], module.name, { type: 'application/javascript+module' }), module.name)
    }

    this.emit('progress', `Uploading Worker "${name}"`)
    await this.request('PUT', `/accounts/${accountId}/workers/scripts/${name}`, { body: form })

    const result: CloudflareDeployResult = { name, accountId, assets, modules: modules.map((module) => module.name) }

    if (options.workersDev !== false) {
      await this.request('POST', `/accounts/${accountId}/workers/scripts/${name}/subdomain`, { body: { enabled: true } })
      const subdomain = await this.workersSubdomain()
      if (subdomain) result.url = `https://${name}.${subdomain}.workers.dev`
      else result.urlHint = 'This account has no workers.dev subdomain yet. Open Workers & Pages in the Cloudflare dashboard once to pick one, then deploy again.'
    }

    this.state.set('lastDeployment', result)
    this.emit('deployed', result)
    return result
  }

  /**
   * Delete a Worker. Its workers.dev URL stops answering at once.
   *
   * @example
   * ```ts
   * await cf.deleteWorker('my-project')
   * ```
   */
  async deleteWorker(name: string): Promise<void> {
    const accountId = await this.resolveAccountId()
    await this.request('DELETE', `/accounts/${accountId}/workers/scripts/${name}`)
  }

  /**
   * Read `luca.deploy.yml` from a project root. Returns `{}` when there is none.
   *
   * @example
   * ```ts
   * const config = container.feature('cloudflare').readProjectConfig()
   * // {} with no file. With one, its keys as written:
   * // { name: 'bike-shop', staticDir: 'public', ai: true, secrets: ['OPENAI_API_KEY'] }
   * ```
   */
  readProjectConfig(cwd: string = this.container.cwd): CloudflareProjectConfig {
    const fs = this.container.feature('fs')
    const path = this.container.paths.resolve(cwd, CONFIG_FILE)
    if (!fs.exists(path)) return {}
    const doc = this.container.feature('yaml').parse(String(fs.readFile(path)))
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error(`${CONFIG_FILE} must be a YAML map`)
    return doc as CloudflareProjectConfig
  }

  /**
   * Turn a project folder into the modules of a Worker, without touching
   * Cloudflare. Reads `luca.deploy.yml`, then finds `public/`, `endpoints/`
   * and `assistants/` the way `luca serve` does.
   *
   * @throws When the folder has nothing to deploy, or project code fails to compile
   *
   * @example
   * ```ts
   * // Needs no token. Run in a folder that holds only public/index.html:
   * const cf = container.feature('cloudflare')
   * const build = await cf.buildWorker()
   * // { name: 'site', cwd: '/path/to/site', mainModule: 'main.mjs',
   * //   modules: [{ name: 'main.mjs', content: '...' }],
   * //   assetsDirectory: '/path/to/site/public',
   * //   assetsConfig: { html_handling: 'auto-trailing-slash', not_found_handling: 'single-page-application' },
   * //   endpoints: [], assistants: [], files: [], usesRuntime: false, config: {}, warnings: [] }
   * console.log(build.endpoints, build.assistants, build.warnings)
   * ```
   */
  async buildWorker(options: CloudflareBuildOptions = {}): Promise<CloudflareWorkerBuild> {
    const fs = this.container.feature('fs')
    const paths = this.container.paths
    const cwd = paths.resolve(options.cwd || this.container.cwd)
    const { cwd: _cwd, endpointsDir: endpointsOption, assistantsDir: assistantsOption, ...overrides } = options
    const definedOverrides = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined))
    const config: CloudflareProjectConfig = { ...this.readProjectConfig(cwd), ...definedOverrides }
    const warnings: string[] = []
    const relative = (file: string) => paths.relative(cwd, file).split(/[\\/]/).join('/')

    // Name
    const manifest = this.container.readManifest(cwd)
    const name = workerNameFrom(config.name || manifest?.name || paths.basename(cwd))

    // Static files. Unlike `luca serve`, the project root is never used as a
    // fallback: uploading it would publish source files and .env.
    let assetsDirectory: string | undefined
    if (config.staticDir) {
      assetsDirectory = paths.resolve(cwd, config.staticDir)
      if (!fs.exists(assetsDirectory)) throw new Error(`staticDir ${assetsDirectory} does not exist`)
    } else if (fs.exists(paths.resolve(cwd, 'public'))) {
      assetsDirectory = paths.resolve(cwd, 'public')
    }
    const spa = config.spa ?? !config.staticDir
    const assetsConfig: CloudflareAssetsConfig | undefined = assetsDirectory
      ? { html_handling: 'auto-trailing-slash', not_found_handling: spa ? 'single-page-application' : 'none' }
      : undefined

    // Endpoints
    const endpointsDir = [endpointsOption, 'endpoints', 'src/endpoints']
      .filter((dir): dir is string => !!dir)
      .map((dir) => paths.resolve(cwd, dir))
      .find((dir) => fs.exists(dir))
    const endpointFiles = endpointsDir
      ? (fs.walk(endpointsDir, { directories: false } as any).files as string[])
          .filter((file) => MODULE_EXTENSIONS.some((ext) => file.endsWith(ext)) && !file.endsWith('.d.ts') && !/\.test\.[a-z]+$/.test(file))
          .sort()
      : []

    // Assistants: every folder under assistants/ that has a CORE.md
    const assistantsDir = paths.resolve(cwd, assistantsOption || 'assistants')
    const assistantFolders = fs.exists(assistantsDir)
      ? (fs.readdirSync(assistantsDir) as string[])
          .map((entry) => paths.resolve(assistantsDir, entry))
          .filter((folder) => fs.isDirectory(folder) && fs.exists(paths.resolve(folder, 'CORE.md')))
          .sort()
      : []

    if (!assetsDirectory && !endpointFiles.length && !assistantFolders.length) {
      throw new Error(`Nothing to deploy in ${cwd}. Expected at least one of: public/, endpoints/, assistants/<name>/CORE.md.`)
    }

    const usesRuntime = endpointFiles.length > 0 || assistantFolders.length > 0

    // A static site needs no runtime: one tiny module hands every request to the assets.
    if (!usesRuntime) {
      return {
        name, cwd, mainModule: 'main.mjs', assetsDirectory, assetsConfig, endpoints: [], assistants: [], files: [], usesRuntime, config, warnings,
        modules: [{ name: 'main.mjs', content: 'export default { fetch: (request, env) => env.ASSETS.fetch(request) }\n' }],
      }
    }

    // Text files the assistants read at run time
    const files: Record<string, string> = {}
    const bundleText = (file: string) => {
      const size = fs.stat(file).size
      if (size > BUNDLED_TEXT_LIMIT_BYTES) {
        warnings.push(`${relative(file)} is ${(size / 1024).toFixed(0)} KB and was left out of the Worker (limit ${BUNDLED_TEXT_LIMIT_BYTES / 1024} KB per file)`)
        return
      }
      const content = String(fs.readFile(file))
      if (/^\s*(apiKey|api_key|token|secret)\s*:\s*(?!['"]?\$\{)\S+/im.test(content) && /\.ya?ml$/.test(file)) {
        warnings.push(`${relative(file)} looks like it holds a key in plain text, and it is bundled into the Worker. Prefer apiKeyEnv with a secret.`)
      }
      files[relative(file)] = content
    }

    const moduleFiles: string[] = [...endpointFiles]
    for (const folder of assistantFolders) {
      for (const file of fs.walk(folder, { directories: false } as any).files as string[]) {
        const rel = paths.relative(folder, file).split(/[\\/]/)
        if (rel.some((segment) => segment.startsWith('.') || segment === 'node_modules')) continue
        const base = rel[rel.length - 1]!
        if (rel.length === 1 && ASSISTANT_MODULE_FILES.includes(base)) { moduleFiles.push(file); continue }
        const dot = base.lastIndexOf('.')
        if (dot > 0 && BUNDLED_TEXT_EXTENSIONS.has(base.slice(dot).toLowerCase())) bundleText(file)
      }
    }
    const sharedOptions = paths.resolve(assistantsDir, 'options.yml')
    if (assistantFolders.length && fs.exists(sharedOptions)) bundleText(sharedOptions)
    // luca.yml can hold the same options under `assistants:`
    const projectFile = paths.resolve(cwd, PROJECT_FILE)
    if (assistantFolders.length && fs.exists(projectFile)) bundleText(projectFile)

    // Compile project modules, one function each
    this.emit('progress', `Compiling ${moduleFiles.length} project module${moduleFiles.length === 1 ? '' : 's'}`)
    const compiled: Array<{ file: string; code: string }> = []
    for (const file of moduleFiles) compiled.push({ file, code: await this.compileProjectModule(file, cwd) })

    // Read each endpoint's `path` for the summary. The Worker reads it again at boot.
    const endpoints = endpointFiles.map((file) => {
      const source = String(fs.readFile(file))
      const found = source.match(/export\s+const\s+path\s*=\s*(['"`])([^'"`]+)\1/)
      return { path: found?.[2] || '(set at run time)', file: relative(file) }
    })

    const assistants = assistantFolders.map(relative)
    const description: string | undefined = manifest?.description
    const version: string | undefined = manifest?.version

    const main = [
      `// Generated by \`luca deploy\`. Do not edit: change the project and deploy again.`,
      `import { createWorker } from './${WORKER_RUNTIME_MODULE}'`,
      ``,
      `const files = ${JSON.stringify(files, null, 2)}`,
      ``,
      `const modules = {`,
      ...compiled.map(({ file, code }) => `${JSON.stringify(relative(file))}: ${wrapBundledModule(code)},`),
      `}`,
      ``,
      `const config = ${JSON.stringify({
        name,
        endpoints: endpointFiles.map(relative),
        assistants,
        info: { title: name, ...(version ? { version } : {}), ...(description ? { description } : {}) },
      }, null, 2)}`,
      ``,
      `export default createWorker({ ...config, files, modules })`,
      ``,
    ].join('\n')

    return {
      name, cwd, mainModule: 'main.mjs', assetsDirectory, assetsConfig, endpoints, assistants, usesRuntime, config, warnings,
      files: Object.keys(files).sort(),
      modules: [
        { name: 'main.mjs', content: main },
        { name: WORKER_RUNTIME_MODULE, content: await this.workerRuntime() },
      ],
    }
  }

  /**
   * Compile one project file to CommonJS with `bun build`. `luca` and `zod`
   * stay as `require()` calls, which the Worker answers with its own copies.
   *
   * @throws When bun is missing, or the file does not compile
   */
  async compileProjectModule(file: string, cwd: string = this.container.cwd): Promise<string> {
    const proc = this.container.feature('proc')
    let result: { stdout: string; stderr: string; exitCode: number; error: any }
    try {
      result = await proc.spawnAndCapture('bun', [
        'build', file, '--target=browser', '--format=cjs',
        '--external', 'luca', '--external', 'luca/*', '--external', 'zod',
      ], { cwd } as any)
    } catch (error: any) {
      result = { stdout: '', stderr: String(error?.message || error), exitCode: 1, error }
    }
    const missing = /ENOENT|not found|No such file/i.test(`${result.error?.code || ''} ${result.error?.message || ''}`)
    if (missing || (result.exitCode !== 0 && !result.stdout && !result.stderr)) {
      throw new Error(`Could not run \`bun build\` for ${file}. Deploying project code needs bun on PATH (https://bun.sh). A project with only public/ needs no bun.`)
    }
    if (result.exitCode !== 0) throw new Error(`Could not compile ${file}:\n${result.stderr || result.stdout}`)
    return result.stdout
  }

  private _runtime?: Promise<string>

  /**
   * The Worker runtime as ES module text. From a checkout it is built fresh.
   * Otherwise it is the `worker.mjs` beside the luca binary or under
   * `~/.luca/worker/`, and failing that it is downloaded once from unpkg for
   * this exact luca version.
   */
  workerRuntime(): Promise<string> {
    this._runtime ??= (async () => {
      const source = workerSourceDir(this.container)
      // From a checkout, always build: a stale dist/worker.mjs would deploy old code.
      if (source && typeof (globalThis as any).Bun?.build === 'function') {
        this.emit('progress', 'Building the luca Worker runtime')
        return buildWorkerRuntime(source)
      }
      const prebuilt = findWorkerBundle(this.container)
      if (prebuilt) return String(this.container.feature('fs').readFile(prebuilt))
      this.emit('progress', 'Downloading the luca Worker runtime')
      return downloadWorkerBundle(this.container)
    })()
    this._runtime.catch(() => { this._runtime = undefined })
    return this._runtime
  }

  /** The bindings a build needs, given the database it should use. Secret values are read from the environment here. */
  bindingsFor(build: CloudflareWorkerBuild, database?: { uuid: string }): CloudflareBinding[] {
    const bindings: CloudflareBinding[] = []
    if (database) bindings.push({ type: 'd1', name: 'DB', id: database.uuid })
    if (build.config.ai) bindings.push({ type: 'ai', name: 'AI' })
    for (const [name, text] of Object.entries(build.config.vars || {})) bindings.push({ type: 'plain_text', name, text: String(text) })
    const missing: string[] = []
    for (const secret of this.secretsFor(build)) {
      if (secret.value) bindings.push({ type: 'secret_text', name: secret.name, text: secret.value })
      else if (!secret.optional) missing.push(secret.name)
    }
    if (missing.length) {
      throw new Error(`${CONFIG_FILE} lists secrets that are not set in this shell: ${missing.join(', ')}. Export them, then deploy again.`)
    }
    return bindings
  }

  /**
   * The secrets a build lists, with the value each has in this shell.
   * A name written with a trailing "?" in luca.deploy.yml is optional.
   */
  secretsFor(build: CloudflareWorkerBuild): Array<{ name: string; optional: boolean; value?: string }> {
    return (build.config.secrets || []).map((entry) => {
      const optional = String(entry).endsWith('?')
      const name = optional ? String(entry).slice(0, -1) : String(entry)
      return { name, optional, value: process.env[name] || undefined }
    })
  }

  /** The D1 database name a build should use, or undefined when it needs none. */
  databaseNameFor(build: CloudflareWorkerBuild): string | undefined {
    const setting = build.config.database ?? build.assistants.length > 0
    if (!setting) return undefined
    return typeof setting === 'string' ? setting : `${build.name}-db`
  }

  /**
   * Build a project folder and put it on Cloudflare.
   *
   * @param options - Overrides for `luca.deploy.yml`, plus `cwd`
   * @returns The Worker's name and URL, and what was uploaded
   *
   * @example
   * ```ts
   * // (no-run) needs CLOUDFLARE_API_TOKEN and puts a Worker on the public internet
   * const cf = container.feature('cloudflare')
   * cf.on('progress', (step) => console.log(step))
   * const result = await cf.deploy({ name: 'my-site' })
   * console.log(result.url) // 'https://my-site.my-subdomain.workers.dev'
   * ```
   */
  async deploy(options: CloudflareBuildOptions = {}): Promise<CloudflareDeployResult> {
    const build = await this.buildWorker(options)
    await this.resolveAccountId()

    let database: { name: string; uuid: string; created: boolean } | undefined
    const databaseName = this.databaseNameFor(build)
    if (databaseName) {
      this.emit('progress', `Preparing D1 database "${databaseName}"`)
      database = await this.ensureD1Database(databaseName)
    }

    const result = await this.deployWorker({
      name: build.name,
      modules: build.modules,
      mainModule: build.mainModule,
      assetsDirectory: build.assetsDirectory,
      assetsConfig: build.assetsConfig,
      bindings: this.bindingsFor(build, database),
      compatibilityDate: build.config.compatibilityDate,
      compatibilityFlags: build.config.compatibilityFlags,
    })

    Object.assign(result, { database, endpoints: build.endpoints, assistants: build.assistants })
    this.state.set('lastDeployment', result)
    return result
  }

  /**
   * Write a build to a folder that `wrangler dev` can run: the modules, a
   * `wrangler.jsonc`, and a `.dev.vars` with the project's vars and secrets.
   * This is how to try a Worker on this machine before it goes live.
   *
   * The folder gets a `.gitignore` that ignores everything in it, because
   * `.dev.vars` holds secret values.
   *
   * @returns The folder path
   *
   * @example
   * ```ts
   * const build = await cf.buildWorker()
   * const dir = cf.writeWorkerProject(build, '.luca/worker-preview')
   * // then: cd .luca/worker-preview && wrangler dev
   * ```
   */
  writeWorkerProject(build: CloudflareWorkerBuild, outDir: string): string {
    const fs = this.container.feature('fs')
    const paths = this.container.paths
    const dir = paths.resolve(build.cwd, outDir)
    fs.ensureFolder(dir)
    fs.writeFile(paths.resolve(dir, '.gitignore'), '*\n')
    for (const module of build.modules) fs.writeFile(paths.resolve(dir, module.name), module.content)

    const databaseName = this.databaseNameFor(build)
    const wrangler: Record<string, any> = {
      name: build.name,
      main: build.mainModule,
      compatibility_date: build.config.compatibilityDate || DEFAULT_COMPATIBILITY_DATE,
      compatibility_flags: build.config.compatibilityFlags || ['nodejs_compat'],
      // The modules are already built. Wrangler must not bundle them again.
      no_bundle: true,
      rules: [{ type: 'ESModule', globs: ['**/*.mjs'] }],
      ...(build.assetsDirectory ? { assets: { directory: build.assetsDirectory, binding: 'ASSETS', ...(build.assetsConfig || {}) } } : {}),
      ...(databaseName ? { d1_databases: [{ binding: 'DB', database_name: databaseName, database_id: '00000000-0000-0000-0000-000000000000' }] } : {}),
      ...(build.config.ai ? { ai: { binding: 'AI' } } : {}),
    }
    fs.writeFile(paths.resolve(dir, 'wrangler.jsonc'), JSON.stringify(wrangler, null, 2) + '\n')

    const vars: Record<string, string> = { ...(build.config.vars || {}) }
    for (const secret of this.secretsFor(build)) {
      if (secret.value) vars[secret.name] = secret.value
    }
    const devVars = Object.entries(vars).map(([name, value]) => `${name}=${JSON.stringify(String(value))}`).join('\n')
    fs.writeFile(paths.resolve(dir, '.dev.vars'), devVars ? devVars + '\n' : '', { mode: 0o600 })
    return dir
  }
}

export default Cloudflare
