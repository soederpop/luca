import { Feature } from '../feature.js'
import type { Helper } from '../../helper.js'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import { z } from 'zod'
import { camelCase } from 'lodash-es'
import { generateOpenAPIClient, resolveSpecRef, type OpenAPIClientOptions, type OpenAPIClientSource } from './openapi-client.js'

declare module '../../feature.js' {
  interface AvailableFeatures {
    openapi: typeof OpenAPI
  }
}

export const OpenAPIStateSchema = FeatureStateSchema.extend({
  loaded: z.boolean().default(false).describe('Whether the OpenAPI spec has been fetched and parsed'),
  title: z.string().default('').describe('The API title from the spec info block'),
  version: z.string().default('').describe('The API version from the spec info block'),
  endpointCount: z.number().default(0).describe('Number of parsed endpoints in the spec'),
})

/**
 * Request details passed to the beforeRequest hook. Mutate in place, or
 * return a replacement object — a returned url/init wins over mutation.
 */
export interface OpenAPIRequest {
  /** Fully assembled request URL including query string */
  url: string
  /** The fetch init — method, headers, and body are already set */
  init: RequestInit
  /** Friendly name of the endpoint being called, or "load" for the spec fetch */
  endpoint: string
  /** The flat argument object the caller passed (empty for the spec fetch) */
  args: Record<string, any>
}

export type OpenAPIBeforeRequestHook = (request: OpenAPIRequest) => void | Partial<Pick<OpenAPIRequest, 'url' | 'init'>> | Promise<void | Partial<Pick<OpenAPIRequest, 'url' | 'init'>>>

export const OpenAPIOptionsSchema = FeatureOptionsSchema.extend({
  url: z.string().optional().describe('URL to the OpenAPI/Swagger spec or the API server base URL'),
  headers: z.record(z.string(), z.string()).optional().describe('Default headers sent with every request — the spec fetch and every call(). Spec-declared header params passed as call args override these per request.'),
  beforeRequest: z.custom<OpenAPIBeforeRequestHook>().optional().describe('Hook invoked with { url, init, endpoint, args } before every fetch. Mutate the request in place or return { url?, init? } to replace either. Awaited, so it can fetch tokens.'),
  info: z.object({
    title: z.string().optional().describe('Override the spec info.title'),
    version: z.string().optional().describe('Override the spec info.version'),
    description: z.string().optional().describe('Override the spec info.description'),
    summary: z.string().optional().describe('Override the spec info.summary'),
  }).optional().describe('Overrides for the spec info block — used by state and toSystemPrompt'),
})

export const OpenAPIEventsSchema = FeatureEventsSchema.extend({
	loaded: z.tuple([z.any().describe('The parsed OpenAPI spec object')]).describe('Fired after the spec is fetched and parsed'),
}).describe('OpenAPI events')

export type OpenAPIOptions = z.infer<typeof OpenAPIOptionsSchema>
export type OpenAPIState = z.infer<typeof OpenAPIStateSchema>



export interface EndpointInfo {
  /** Human-friendly camelCase name derived from operationId */
  name: string
  /** Original operationId from the spec */
  operationId: string
  /** HTTP method (get, post, put, delete, patch, etc.) */
  method: string
  /** URL path template, e.g. /pets/{petId} */
  path: string
  /** Summary from the spec */
  summary: string
  /** Longer description from the spec */
  description: string
  /** Tags for grouping */
  tags: string[]
  /** Parameter definitions from the spec */
  parameters: OpenAPIParameter[]
  /** Request body schema if present */
  requestBody: any
  /** Response definitions keyed by status code */
  responses: Record<string, any>
  /** Whether the endpoint is deprecated */
  deprecated: boolean
  /** The operation's own security requirements, when it overrides the spec's */
  security?: Array<Record<string, string[]>>
}

export interface OpenAPIParameter {
  name: string
  in: 'query' | 'path' | 'header' | 'cookie'
  description: string
  required: boolean
  schema: any
  /** False when an array goes as one comma list (`ids=1,2`) instead of a repeated key */
  explode?: boolean
}

export interface OpenAIFunctionDef {
  name: string
  description: string
  parameters: {
    type: 'object'
    properties: Record<string, any>
    required: string[]
  }
}

export interface OpenAIToolDef {
  type: 'function'
  function: OpenAIFunctionDef
}

/**
 * The OpenAPI feature loads an OpenAPI/Swagger spec from a URL and provides
 * inspection and conversion utilities.
 *
 * Works in both browser and node environments since it uses fetch.
 *
 * @example
 * ```typescript
 * const api = container.feature('openapi', { url: 'https://petstore.swagger.io/v2' })
 * await api.load()
 *
 * // Authenticated APIs: default headers ride on every request (spec fetch included),
 * // and beforeRequest can rewrite the url/init just before fetch executes
 * container.feature('openapi', {
 *   url: 'https://api.example.com',
 *   headers: { Authorization: `Bearer ${token}` },
 *   beforeRequest: ({ init }) => { (init.headers as any)['X-Trace-Id'] = crypto.randomUUID() },
 * })
 *
 * // Inspect all endpoints
 * api.endpoints
 *
 * // Get a single endpoint by its friendly name
 * api.endpoint('getPetById')
 *
 * // Convert to OpenAI tool definitions
 * api.toOpenAITools()
 *
 * // Convert a single endpoint to a function definition
 * api.toFunction('getPetById')
 *
 * // Call an endpoint directly
 * await api.call('getPetById', { petId: 42 })
 *
 * // Give an assistant the whole API as callable tools — the spec is loaded
 * // and the tools registered before the assistant starts
 * assistant.use(container.feature('openapi', { url: 'https://petstore.swagger.io/v2' }))
 * ```
 */
export class OpenAPI extends Feature<OpenAPIState, OpenAPIOptions> {
  static override shortcut = 'features.openapi' as const
  static override description = 'Load and inspect OpenAPI specs, convert endpoints to OpenAI tool/function definitions'
  static override stability = 'stable' as const
  static override category = 'ai-assistants' as const
  static override stateSchema = OpenAPIStateSchema
  static override optionsSchema = OpenAPIOptionsSchema
  static override eventsSchema = OpenAPIEventsSchema

  static { Feature.register(this, 'openapi') }

  /** Raw parsed spec document */
  private _spec: any = null

  /** Parsed endpoint map keyed by friendly name */
  private _endpoints: Map<string, EndpointInfo> = new Map()

  /** @returns Default state with loaded=false and empty metadata fields. */
  override get initialState(): OpenAPIState {
    return { enabled: false, loaded: false, title: '', version: '', endpointCount: 0 }
  }

  /** The base server URL derived from options, normalizing the openapi.json suffix */
  get serverUrl(): string {
    const url = this.options.url || ''
    // Spec loaded from a local file — the only callable base URL is the one the spec declares
    if (!/^https?:\/\//.test(url)) {
      return String(this._spec?.servers?.[0]?.url || '').replace(/\/$/, '')
    }
    return url.replace(/\/openapi\.json\/?$/, '').replace(/\/swagger\.json\/?$/, '').replace(/\/$/, '')
  }

  /** The URL that will be fetched for the spec document */
  get specUrl(): string {
    const url = this.options.url!
    if (/\.(json|yaml|yml)(\?.*)?$/.test(url)) return url
    return `${this.serverUrl}/openapi.json`
  }

  /** The raw spec object. Null before load() is called. */
  get spec() {
    return this._spec
  }

  /** The spec's info block with any options.info overrides applied */
  get info(): { title?: string; version?: string; description?: string; summary?: string } {
    const overrides: Record<string, string> = {}
    for (const [key, value] of Object.entries(this.options.info || {})) {
      if (value !== undefined) overrides[key] = value
    }
    return { ...(this._spec?.info || {}), ...overrides }
  }

  /**
   * Runs a fetch through the request pipeline: applies the beforeRequest
   * hook (which may mutate or replace url/init), then executes.
   * Default headers are expected to already be present on init.headers.
   */
  private async executeFetch(request: OpenAPIRequest): Promise<Response> {
    const hook = this.options.beforeRequest
    if (hook) {
      const replacement = await hook(request)
      if (replacement?.url) request.url = replacement.url
      if (replacement?.init) request.init = replacement.init
    }
    return fetch(request.url, request.init)
  }

  /**
   * Fetches and parses the OpenAPI spec from the configured URL.
   * Populates `endpoints`, updates state with spec metadata.
   *
   * The `url` option is one of: a spec URL that ends in `.json`, `.yaml` or
   * `.yml`; an API base URL (then `<url>/openapi.json` is fetched); or a local
   * spec file path. A YAML spec is parsed too. The endpoint lists are empty
   * until this has run. The event it emits is `started`, not `loaded`.
   *
   * @returns {Promise<this>} This instance, for chaining
   * @example
   * ```typescript
   * // A local spec file works with no network. It must end in .json, .yaml or .yml.
   * const api = container.feature('openapi', { url: 'shop.json' })
   * await api.load()
   * console.log(api.state.get('title'), api.state.get('endpointCount')) // Bicycle Shop API 3
   * console.log(api.endpointNames) // ['listBikes', 'createBike', 'getBikeById']
   * console.log(api.serverUrl)     // 'https://api.example.com/v1' (servers[0].url of the spec)
   * ```
   */
  async load(): Promise<this> {
    const raw = await this.fetchSpec()

    const spec = this.parseSpec(raw)
    if (!spec || typeof spec !== 'object' || !spec.paths || typeof spec.paths !== 'object') {
      throw new Error(`No OpenAPI spec at ${this.options.url}: the document has no "paths"`)
    }
    this._spec = spec
    this._endpoints = buildEndpointMap(this._spec)

    this.setState({
      loaded: true,
      title: this.info.title || '',
      version: this.info.version || '',
      endpointCount: this._endpoints.size,
    })

    this.emit('started', this._spec)
    return this
  }

  /**
   * The spec document's text. A URL with no spec extension is read as an API
   * base first (`<url>/openapi.json`), then as the spec itself, since many
   * servers publish it at a path like `/v3/api-docs`.
   */
  private async fetchSpec(): Promise<string> {
    const specUrl = this.specUrl
    const fsAvailable = (this.container as any).features?.available?.includes?.('fs')
    if (!/^https?:\/\//.test(specUrl) && fsAvailable) {
      return String((this.container as any).feature('fs').readFile(specUrl))
    }
    const read = (url: string) => this.executeFetch({ url, init: { headers: { ...this.options.headers } }, endpoint: 'load', args: {} })
    let response = await read(specUrl)
    if (!response.ok && this.options.url && this.options.url !== specUrl) {
      const direct = await read(this.options.url)
      if (direct.ok) response = direct
    }
    if (!response.ok) {
      throw new Error(`Failed to load OpenAPI spec from ${specUrl}: ${response.status} ${response.statusText}`)
    }
    return response.text()
  }

  /** JSON, or YAML when the yaml feature is around. */
  private parseSpec(raw: string): any {
    try {
      return JSON.parse(raw)
    } catch (jsonErr) {
      const yamlAvailable = (this.container as any).features?.available?.includes?.('yaml')
      if (!yamlAvailable) throw jsonErr
      try {
        return (this.container as any).feature('yaml').parse(raw)
      } catch {
        throw new Error(`No OpenAPI spec at ${this.options.url}: the document is neither JSON nor YAML`)
      }
    }
  }

  /** All parsed endpoints as an array */
  get endpoints(): EndpointInfo[] {
    return Array.from(this._endpoints.values())
  }

  /** All endpoint friendly names */
  get endpointNames(): string[] {
    return Array.from(this._endpoints.keys())
  }

  /** Map of endpoints grouped by tag */
  get endpointsByTag(): Record<string, EndpointInfo[]> {
    const result: Record<string, EndpointInfo[]> = {}
    for (const ep of this._endpoints.values()) {
      const tags = ep.tags.length ? ep.tags : ['untagged']
      for (const tag of tags) {
        if (!result[tag]) result[tag] = []
        result[tag].push(ep)
      }
    }
    return result
  }

  /**
   * Get a single endpoint by its friendly name or operationId.
   *
   * @param {string} name - The friendly name or operationId to look up
   * @returns {EndpointInfo | undefined} The endpoint info, or undefined if not found
   * @example
   * ```typescript
   * const api = container.feature('openapi', { url: 'shop.json' })
   * await api.load()
   * const ep = api.endpoint('getBikeById')
   * // {
   * //   name: 'getBikeById', operationId: 'getBikeById', method: 'get', path: '/bikes/{bikeId}',
   * //   summary: 'Get one bike', description: '', tags: ['bikes'],
   * //   parameters: [{ name: 'bikeId', in: 'path', description: '', required: true, schema: { type: 'integer' } }],
   * //   requestBody: null, responses: {}, deprecated: false,
   * // }
   * api.endpoint('nope') // undefined
   * ```
   */
  endpoint(name: string): EndpointInfo | undefined {
    return this._endpoints.get(name)
      || this.endpoints.find((ep) => ep.operationId === name)
  }

  /**
   * Convert all endpoints into OpenAI-compatible tool definitions.
   *
   * @param {Function} [filter] - Optional predicate to select which endpoints to include
   * @returns {OpenAIToolDef[]} Array of tool definitions ready for the OpenAI tools parameter
   * @example
   * ```typescript
   * const api = container.feature('openapi', { url: 'shop.json' })
   * await api.load()
   * const tools = api.toOpenAITools((ep) => ep.method === 'get')
   * // [{
   * //   type: 'function',
   * //   function: {
   * //     name: 'listBikes',
   * //     description: 'List bikes',
   * //     parameters: {
   * //       type: 'object',
   * //       properties: { color: { type: 'string', description: 'query parameter' } },
   * //       required: [],
   * //     },
   * //   },
   * // }, ...]
   * // These are definitions only. To run one, use api.call(name, args).
   * ```
   */
  toOpenAITools(filter?: (ep: EndpointInfo) => boolean): OpenAIToolDef[] {
    const eps = filter ? this.endpoints.filter(filter) : this.endpoints
    return eps.map((ep) => ({
      type: 'function' as const,
      function: endpointToFunction(ep),
    }))
  }

  /**
   * Convert a single endpoint (by name) to an OpenAI-compatible tool definition.
   *
   * @param {string} name - The endpoint friendly name or operationId
   * @returns {OpenAIToolDef | undefined} The tool definition, or undefined if not found
   * @example
   * ```typescript
   * const api = container.feature('openapi', { url: 'shop.json' })
   * await api.load()
   * const tool = api.toTool('createBike')
   * // { type: 'function', function: { name: 'createBike', description: 'Add a bike',
   * //   parameters: { type: 'object', properties: { model: { type: 'string' }, price: { type: 'number' } }, required: ['model'] } } }
   * // The JSON body fields (model, price) are flattened into the same object as path and query parameters.
   * ```
   */
  toTool(name: string): OpenAIToolDef | undefined {
    const ep = this.endpoint(name)
    if (!ep) return undefined
    return { type: 'function', function: endpointToFunction(ep) }
  }

  /**
   * Convert all endpoints into OpenAI-compatible function definitions.
   *
   * @param {Function} [filter] - Optional predicate to select which endpoints to include
   * @returns {OpenAIFunctionDef[]} Array of function definitions
   * @example
   * ```typescript
   * const api = container.feature('openapi', { url: 'shop.json' })
   * await api.load()
   * const fns = api.toFunctions()
   * console.log(fns.map((f) => f.name)) // ['listBikes', 'createBike', 'getBikeById']
   * // Each entry is { name, description, parameters }: the same as toOpenAITools() without the { type: 'function', function } wrapper.
   * ```
   */
  toFunctions(filter?: (ep: EndpointInfo) => boolean): OpenAIFunctionDef[] {
    const eps = filter ? this.endpoints.filter(filter) : this.endpoints
    return eps.map(endpointToFunction)
  }

  /**
   * Convert a single endpoint (by name) to an OpenAI function definition.
   *
   * @param {string} name - The endpoint friendly name or operationId
   * @returns {OpenAIFunctionDef | undefined} The function definition, or undefined if not found
   * @example
   * ```typescript
   * const api = container.feature('openapi', { url: 'shop.json' })
   * await api.load()
   * api.toFunction('getBikeById')
   * // { name: 'getBikeById', description: 'Get one bike',
   * //   parameters: { type: 'object', properties: { bikeId: { type: 'integer', description: 'path parameter' } }, required: ['bikeId'] } }
   * ```
   */
  toFunction(name: string): OpenAIFunctionDef | undefined {
    const ep = this.endpoint(name)
    if (!ep) return undefined
    return endpointToFunction(ep)
  }

  /**
   * Execute an endpoint against the live API.
   *
   * Splits the flat args object back into path, query, and header parameters
   * (mirroring how `toOpenAITools` flattened them) and sends whatever remains
   * as the JSON request body. Loads the spec first if it hasn't been loaded.
   *
   * @param {string} name - The endpoint friendly name or operationId
   * @param {Record<string, any>} [args] - Flat argument object matching the tool schema
   * @returns {Promise<any>} Parsed JSON response body (or raw text if not JSON). HTTP errors return { error, status, statusText, data } instead of throwing.
   *
   * @example
   * ```typescript
   * // (no-run) calls the live API
   * const pet = await api.call('getPetById', { petId: 42 })
   * // One flat object: path, query and header parameters by name, the other keys become the JSON body
   * const bike = await api.call('createBike', { model: 'Roadster', price: 450 })
   * if (bike?.error) console.log(bike.status, bike.data) // HTTP errors are returned, not thrown
   * ```
   */
  async call(name: string, args: Record<string, any> = {}): Promise<any> {
    if (!this.state.get('loaded')) await this.load()

    const ep = this.endpoint(name)
    if (!ep) throw new Error(`Unknown endpoint "${name}". Available: ${this.endpointNames.join(', ')}`)

    const base = this.serverUrl
    if (!base) throw new Error(`No server URL to call for "${name}" — pass an http(s) url in options, or declare servers[] in the spec`)

    let path = ep.path
    const query = new URLSearchParams()
    const headers: Record<string, string> = { ...this.options.headers }
    const consumed = new Set<string>()

    for (const param of ep.parameters) {
      const value = args[param.name]
      if (value === undefined || value === null) continue
      if (param.in === 'path') {
        path = path.replace(`{${param.name}}`, encodeURIComponent(String(value)))
        consumed.add(param.name)
      } else if (param.in === 'query') {
        query.set(param.name, String(value))
        consumed.add(param.name)
      } else if (param.in === 'header') {
        headers[param.name] = String(value)
        consumed.add(param.name)
      }
    }

    let body: any
    const bodySchema = ep.requestBody?.content?.['application/json']?.schema
    if (bodySchema) {
      if (!bodySchema.properties && args.body !== undefined) {
        // Single-schema bodies are exposed as a "body" arg by endpointToFunction
        body = args.body
      } else {
        const rest: Record<string, any> = {}
        for (const [key, value] of Object.entries(args)) {
          if (!consumed.has(key) && value !== undefined) rest[key] = value
        }
        if (Object.keys(rest).length) body = rest
      }
    }

    const qs = query.toString()
    const url = `${base}${path}${qs ? `?${qs}` : ''}`
    const init: RequestInit = { method: ep.method.toUpperCase(), headers }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }

    const response = await this.executeFetch({ url, init, endpoint: ep.name, args })
    const text = await response.text()
    let data: any = text
    try { data = text ? JSON.parse(text) : null } catch { /* leave as text */ }

    if (!response.ok) {
      // Returned, not thrown, so the model can read the failure and adjust
      return { error: true, status: response.status, statusText: response.statusText, data }
    }
    return data
  }

  /**
   * Expose every endpoint as an assistant tool, satisfying the standard
   * `toTools()` contract so `assistant.use(container.feature('openapi', { url }))`
   * just works. Each handler executes the live HTTP call via `call()`.
   *
   * If the spec hasn't loaded yet this returns no tools — `setupToolsConsumer`
   * defers loading and registers the real tools before the assistant starts.
   *
   * @param {{ only?: string[], except?: string[] }} [options] - Filter tools by endpoint name
   * @returns Tools bundle consumable by `assistant.use()`
   * @example
   * ```typescript
   * const api = container.feature('openapi', { url: 'shop.json' })
   * await api.load()
   * const tools = api.toTools({ only: ['listBikes'] })
   * console.log(Object.keys(tools.schemas))  // ['listBikes']
   * console.log(Object.keys(tools.handlers)) // ['listBikes']
   * // A handler does the live HTTP call: await tools.handlers.listBikes({ color: 'red' })
   * // The usual way: assistant.use(api), or assistant.use(api.toTools({ except: ['createBike'] }))
   * ```
   */
  override toTools(options?: { only?: string[], except?: string[] }): ReturnType<Helper['toTools']> {
    let eps = this.endpoints
    if (options?.only) eps = eps.filter((ep) => options.only!.includes(ep.name))
    if (options?.except) eps = eps.filter((ep) => !options.except!.includes(ep.name))

    const schemas: Record<string, any> = {}
    const handlers: Record<string, Function> = {}

    for (const ep of eps) {
      const def = endpointToFunction(ep)
      // addTool() only needs a .toJSONSchema() duck type (same trick as mcpBridge)
      schemas[ep.name] = {
        description: def.description,
        toJSONSchema: () => ({ ...def.parameters, description: def.description }),
      }
      handlers[ep.name] = (toolArgs: any) => this.call(ep.name, toolArgs || {})
    }

    return { schemas, handlers, setup: (consumer: Helper) => this.setupToolsConsumer(consumer) } as any
  }

  /**
   * When an assistant consumes this feature before the spec is loaded, queue an
   * async plugin that loads the spec and registers the real tools — assistants
   * await these before starting. Once loaded, adds a system prompt extension
   * describing the API.
   */
  override setupToolsConsumer(consumer: Helper): void {
    const assistant = consumer as any
    if (typeof assistant.use !== 'function') return

    if (!this.state.get('loaded')) {
      assistant.use(async () => {
        await this.load()
        assistant.use(this.toTools())
      })
      return
    }

    if (typeof assistant.addSystemPromptExtension === 'function') {
      const title = this.state.get('title') || this.serverUrl || 'OpenAPI'
      assistant.addSystemPromptExtension(`openapi:${title}`, this.toSystemPrompt())
    }
  }

  /**
   * Build a system prompt brief for this API from the spec's info block:
   * title, summary (OpenAPI 3.1), and description. This is what
   * `assistant.use(api)` injects so the model knows what the API is,
   * not just what its tools are.
   *
   * @returns {string} Text suitable for a system prompt extension
   * @example
   * ```typescript
   * const api = container.feature('openapi', { url: 'shop.json' })
   * await api.load()
   * console.log(api.toSystemPrompt())
   * // You have tools for the "Bicycle Shop API" API (3 endpoints). Each tool calls the live API and returns its response.
   * //
   * // Stock and orders for a bicycle shop.
   * ```
   */
  toSystemPrompt(): string {
    const info = this.info
    const title = info.title || this.serverUrl || 'OpenAPI'
    const lines: string[] = [
      `You have tools for the "${title}" API (${this._endpoints.size} endpoints). Each tool calls the live API and returns its response.`,
    ]

    // info.summary is OpenAPI 3.1; description is the long-form markdown docs
    if (info.summary) lines.push(info.summary)
    if (info.description) lines.push(info.description)

    return lines.join('\n\n')
  }

  /**
   * Write the source of a Luca rest client for this API: one class with a
   * typed, documented method per chosen endpoint, types for the schemas
   * those endpoints use, and options for the auth the spec declares. Call
   * `load()` first. It writes nothing to disk.
   *
   * @param {OpenAPIClientOptions} options - The client's `name`, and optionally which `operations` to include (`'GET /pets'` or endpoint names; all by default), `names` for the methods, and a `baseURL`
   * @returns {OpenAPIClientSource} The TypeScript `code`, the `methods` it has, the `env` variables it reads, and `notes`
   * @example
   * ```typescript
   * const api = container.feature('openapi', { url: 'shop.json' })
   * await api.load()
   * const made = api.toClient({ name: 'shop', operations: ['listBikes', 'GET /bikes/{bikeId}'] })
   * console.log(made.methods.map((m) => m.signature))
   * container.feature('fs').writeFile('clients/shop.ts', made.code)
   * ```
   */
  toClient(options: OpenAPIClientOptions): OpenAPIClientSource {
    if (!this._spec) throw new Error('Load the spec first: await api.load()')
    return generateOpenAPIClient(this._spec, this.endpoints, { source: this.options.url, ...options })
  }

  /**
   * Return a compact JSON summary of all endpoints, useful for logging or REPL inspection.
   *
   * @returns {{ title: string, version: string, serverUrl: string, endpointCount: number, endpoints: object[] }} Serializable summary
   * @example
   * ```typescript
   * const api = container.feature('openapi', { url: 'shop.json' })
   * await api.load()
   * console.log(api.toJSON())
   * // {
   * //   title: 'Bicycle Shop API',
   * //   version: '1.0.0',
   * //   serverUrl: 'https://api.example.com/v1',
   * //   endpointCount: 3,
   * //   endpoints: [
   * //     { name: 'listBikes', method: 'GET', path: '/bikes', summary: 'List bikes', tags: ['bikes'], deprecated: false },
   * //     ...
   * //   ],
   * // }
   * ```
   */
  toJSON() {
    return {
      title: this.state.get('title'),
      version: this.state.get('version'),
      serverUrl: this.serverUrl,
      endpointCount: this._endpoints.size,
      endpoints: this.endpoints.map((ep) => ({
        name: ep.name,
        method: ep.method.toUpperCase(),
        path: ep.path,
        summary: ep.summary,
        tags: ep.tags,
        deprecated: ep.deprecated,
      })),
    }
  }
}

/**
 * Derive a human-friendly camelCase name from an operationId, or synthesize one from method + path.
 */
function friendlyName(operationId: string | undefined, method: string, path: string): string {
  if (operationId) return camelCase(operationId)

  // Synthesize: GET /pets/{petId} -> getPetsPetId
  const cleaned = path
    .replace(/\{(\w+)\}/g, '$1')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()

  return camelCase(`${method} ${cleaned}`)
}

/**
 * Walk the spec paths and build a Map<friendlyName, EndpointInfo>.
 */
function buildEndpointMap(spec: any): Map<string, EndpointInfo> {
  const map = new Map<string, EndpointInfo>()

  for (const [path, rawItem] of Object.entries<any>(spec.paths || {})) {
    const pathItem = resolveSpecRef(spec, rawItem) || {}
    // Shared parameters at the path level
    const shared: any[] = (pathItem.parameters || []).map((p: any) => resolveSpecRef(spec, p))

    for (const method of ['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'trace']) {
      const operation = pathItem[method]
      if (!operation) continue

      // Two operations can make one name (no operationId, or ids that differ
      // only in punctuation). Number the later ones instead of losing them.
      const base = friendlyName(operation.operationId, method, path)
      let name = base
      for (let n = 2; map.has(name); n++) name = `${base}${n}`

      // Merge path-level params with operation-level (operation overrides by name+in)
      const merged = new Map<string, any>()
      for (const p of [...shared, ...(operation.parameters || []).map((p: any) => resolveSpecRef(spec, p))]) {
        if (p?.name) merged.set(`${p.in}:${p.name}`, p)
      }
      const params = [...merged.values()]

      map.set(name, {
        name,
        operationId: operation.operationId || '',
        method,
        path,
        summary: operation.summary || '',
        description: operation.description || '',
        tags: operation.tags || [],
        parameters: params.filter((p) => p.in !== 'body' && p.in !== 'formData').map(normalizeParam),
        requestBody: operation.requestBody ? resolveSpecRef(spec, operation.requestBody) : swagger2Body(spec, operation, params),
        responses: operation.responses || {},
        deprecated: !!operation.deprecated,
        ...(operation.security ? { security: operation.security } : {}),
      })
    }
  }

  return map
}

/** Swagger 2 sends the body as a parameter. Give it the OpenAPI 3 shape, so nothing after this has to know. */
function swagger2Body(spec: any, operation: any, params: any[]): any {
  const body = params.find((p) => p.in === 'body')
  if (body) return { description: body.description || '', required: !!body.required, content: { 'application/json': { schema: body.schema || {} } } }
  const fields = params.filter((p) => p.in === 'formData')
  if (!fields.length) return null
  const consumes: string[] = operation.consumes || spec.consumes || []
  const multipart = consumes.includes('multipart/form-data') || fields.some((p) => p.type === 'file')
  const schema = {
    type: 'object',
    properties: Object.fromEntries(fields.map((p) => [p.name, p.type === 'file' ? { type: 'string', format: 'binary', description: p.description } : { ...swagger2Schema(p), description: p.description }])),
    required: fields.filter((p) => p.required).map((p) => p.name),
  }
  return { required: schema.required.length > 0, content: { [multipart ? 'multipart/form-data' : 'application/x-www-form-urlencoded']: { schema } } }
}

/** A Swagger 2 parameter carries its schema fields itself. */
function swagger2Schema(raw: any): any {
  const schema: any = {}
  for (const key of ['type', 'format', 'enum', 'items', 'default', 'minimum', 'maximum']) if (raw[key] !== undefined) schema[key] = raw[key]
  return schema
}

function normalizeParam(raw: any): OpenAPIParameter {
  return {
    name: raw.name || '',
    in: raw.in || 'query',
    description: raw.description || '',
    required: !!raw.required,
    schema: raw.schema || raw.content?.['application/json']?.schema || swagger2Schema(raw),
    ...(raw.explode === false || (raw.type === 'array' && raw.collectionFormat !== 'multi') ? { explode: false } : {}),
  }
}

/**
 * Convert an EndpointInfo into an OpenAI-compatible function definition.
 *
 * Merges path, query, and header params + requestBody properties into a single
 * flat `parameters` object, which is the format OpenAI expects.
 */
function endpointToFunction(ep: EndpointInfo): OpenAIFunctionDef {
  const properties: Record<string, any> = {}
  const required: string[] = []

  for (const param of ep.parameters) {
    properties[param.name] = {
      ...schemaToJsonSchema(param.schema),
      description: param.description || `${param.in} parameter`,
    }
    if (param.required) required.push(param.name)
  }

  // Merge requestBody properties (for application/json)
  const bodySchema = ep.requestBody?.content?.['application/json']?.schema
  if (bodySchema) {
    if (bodySchema.properties) {
      for (const [key, val] of Object.entries<any>(bodySchema.properties)) {
        properties[key] = schemaToJsonSchema(val)
      }
      if (bodySchema.required) {
        for (const r of bodySchema.required) {
          if (!required.includes(r)) required.push(r)
        }
      }
    } else {
      // If the body is a single schema without properties, expose it as "body"
      properties['body'] = {
        ...schemaToJsonSchema(bodySchema),
        description: 'Request body',
      }
    }
  }

  const description = [ep.summary, ep.description]
    .filter(Boolean)
    .join(' — ')
    || `${ep.method.toUpperCase()} ${ep.path}`

  return {
    name: ep.name,
    description,
    parameters: {
      type: 'object',
      properties,
      required,
    },
  }
}

/**
 * Lightweight conversion of an OpenAPI schema fragment to a JSON Schema-compatible
 * fragment suitable for OpenAI function calling.
 *
 * Handles the common cases: primitives, arrays, objects, enums, $ref (as opaque string).
 */
function schemaToJsonSchema(schema: any): any {
  if (!schema) return { type: 'string' }

  // Pass through $ref as a string description since we don't resolve refs here
  if (schema.$ref) {
    return { type: 'string', description: `Reference: ${schema.$ref}` }
  }

  const result: any = {}

  if (schema.type) result.type = schema.type
  if (schema.description) result.description = schema.description
  if (schema.enum) result.enum = schema.enum
  if (schema.default !== undefined) result.default = schema.default

  if (schema.type === 'array' && schema.items) {
    result.items = schemaToJsonSchema(schema.items)
  }

  if (schema.type === 'object' && schema.properties) {
    result.properties = {}
    for (const [key, val] of Object.entries<any>(schema.properties)) {
      result.properties[key] = schemaToJsonSchema(val)
    }
    if (schema.required) result.required = schema.required
  }

  // oneOf / anyOf / allOf pass-through
  if (schema.oneOf) result.oneOf = schema.oneOf.map(schemaToJsonSchema)
  if (schema.anyOf) result.anyOf = schema.anyOf.map(schemaToJsonSchema)
  if (schema.allOf) result.allOf = schema.allOf.map(schemaToJsonSchema)

  // Default to string if nothing was set
  if (!result.type && !result.oneOf && !result.anyOf && !result.allOf) {
    result.type = 'string'
  }

  return result
}

export default OpenAPI
