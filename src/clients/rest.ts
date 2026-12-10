import type { AxiosError, AxiosInstance, AxiosRequestConfig, AxiosStatic } from "axios";
import { Client, type ClientOptions, type ClientState } from '../client-base.js'
import type { HelperStability, HelperCategory } from '../introspection/index.js'
import type { ContainerContext } from '../container.js'
import { ClientEventsSchema, ClientOptionsSchema } from '../schemas/base.js'
import { z } from 'zod'

// Loaded on first use: axios pulls in form-data, node:crypto and the stream modules,
// about 40% of CLI boot time, and most commands never make a REST call.
const loadAxios = (): AxiosStatic => {
  const mod = require('axios')
  return mod.default ?? mod
}

/** One request as the client is about to send it, with secrets redacted. */
export const RestRequestRecordSchema = z.object({
  id: z.string().describe('Unique id that pairs this request with its response event'),
  method: z.string().describe('HTTP method, uppercased'),
  url: z.string().describe('Request path as passed, relative to baseURL'),
  baseURL: z.string().describe('The base URL the path is sent against'),
  params: z.any().optional().describe('Query parameters, sensitive keys redacted'),
  body: z.any().optional().describe('Request body, sensitive keys redacted'),
  headers: z.record(z.string(), z.string()).describe('Merged request headers, auth and cookie values redacted'),
  startedAt: z.number().describe('Epoch milliseconds when the request started'),
}).describe('A REST request, redacted for logs and inspectors')

/** One finished request: the request record plus what came back. */
export const RestResponseRecordSchema = RestRequestRecordSchema.extend({
  ok: z.boolean().describe('True for a 2xx response or a cache hit'),
  status: z.number().optional().describe('HTTP status; absent for a cache hit or a connection failure'),
  statusText: z.string().optional().describe('HTTP status text'),
  responseHeaders: z.record(z.string(), z.string()).optional().describe('Response headers, cookie values redacted'),
  data: z.any().optional().describe('Parsed response body, sensitive keys redacted'),
  durationMs: z.number().describe('Milliseconds from start to finish'),
  cached: z.boolean().describe('True when the response came from the response cache'),
  error: z.object({
    message: z.string(),
    code: z.string().optional(),
  }).optional().describe('Set when the request failed'),
}).describe('A finished REST request, redacted for logs and inspectors')

export type RestRequestRecord = z.infer<typeof RestRequestRecordSchema>
export type RestResponseRecord = z.infer<typeof RestResponseRecordSchema>

export const RestClientEventsSchema = ClientEventsSchema.extend({
  request: z.tuple([RestRequestRecordSchema]).describe('Emitted before each request is sent, after beforeRequest() has run'),
  response: z.tuple([RestResponseRecordSchema]).describe('Emitted when each request finishes: success, HTTP error, connection failure, or cache hit'),
}).describe('REST client events')

// Header, query and body keys whose values never go into request/response events.
const SENSITIVE_KEY = /authorization|cookie|token|secret|api[-_]?key|password|passwd|session|credential|signature/i
const REDACTED = '[redacted]'

/**
 * Copy a value with the values of sensitive keys replaced. Walks plain
 * objects and arrays only; anything else (strings, buffers, FormData) is
 * kept by reference. Depth is capped so a huge response stays cheap.
 */
export function redactRestPayload(value: any, depth = 0): any {
  if (depth > 6 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => redactRestPayload(v, depth + 1))
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value
  const out: Record<string, any> = {}
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEY.test(k) ? REDACTED : redactRestPayload(v, depth + 1)
  }
  return out
}

/** Flatten axios headers to strings, with sensitive values replaced. */
function redactHeaders(headers: any): Record<string, string> {
  const plain = typeof headers?.toJSON === 'function' ? headers.toJSON() : (headers ?? {})
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(plain)) {
    if (v === undefined || v === null || typeof v === 'object') continue
    out[k] = SENSITIVE_KEY.test(k) ? REDACTED : String(v)
  }
  return out
}

export const RestClientCacheSchema = z.object({
  ttl: z.number().optional().describe('Time-to-live in seconds for cached responses (default 300)'),
  methods: z.array(z.string()).optional().describe("HTTP methods to cache (default ['GET'])"),
  path: z.string().optional().describe('Custom directory for the disk cache (defaults to the shared diskCache location, so all processes in the project share entries)'),
}).describe('Response cache configuration')

export const RestClientOptionsSchema = ClientOptionsSchema.extend({
  cache: z.union([z.boolean(), RestClientCacheSchema]).optional().describe(
    'Shared TTL response cache backed by the diskCache feature. `true` enables defaults (GET only, 300s TTL); an object configures ttl/methods/path. Only successful responses are cached — errors always pass through, and non-cacheable methods always hit the network. Bypass or override per request via the `cache` field in the request options.'
  ),
}).describe('REST client options')

export type RestClientCacheConfig = z.infer<typeof RestClientCacheSchema>

/**
 * Per-request axios config plus cache control: `cache: false` bypasses the
 * response cache for this request, `cache: { ttl }` overrides its TTL.
 */
export type RestRequestOptions = AxiosRequestConfig & {
  cache?: boolean | { ttl?: number }
}

declare module '../client' {
  interface AvailableClients {
    rest: typeof RestClient
  }
}

/**
 * HTTP REST client built on top of axios. Provides convenience methods for
 * GET, POST, PUT, PATCH, and DELETE requests with automatic JSON handling,
 * configurable base URL, and error event emission.
 *
 * All request methods return the **parsed response body directly** — there is
 * no `{ data, status, headers }` wrapper. `await api.get('/users')` IS the
 * users payload, not an axios Response.
 *
 * **Errors are returned, not thrown.** This applies to HTTP error statuses (4xx/5xx)
 * AND to connection-level failures (connection refused, DNS failures, timeouts).
 * In both cases the request methods resolve with the error serialized as JSON
 * (via `error.toJSON()`) instead of rejecting, and a `failure` event is emitted
 * on the client. The returned value is a **plain object** with `message` and
 * `code`/`status` fields — NOT an Error instance, so `result instanceof Error`
 * is false. A try/catch around `api.get(...)` will NOT catch a down server or a
 * 404 — inspect the returned value's shape instead. HTTP errors come back as
 * `name: 'AxiosError'` with a numeric `status`; connection errors carry a `code`
 * whose exact string depends on the runtime (`'ConnectionRefused'` under Bun,
 * `'ECONNREFUSED'` under Node). HTTP error results also carry `data` (the parsed
 * response body) and `headers` from the failed response.
 *
 * **Every call emits a `request` and a `response` event**, paired by `id`, for
 * logs and inspectors. Both carry redacted copies: auth and cookie headers,
 * and any header, query or body key that looks like a token, secret, key or
 * password, read `[redacted]`. A `response` fires for successes, HTTP errors,
 * connection failures and cache hits (`cached: true`). Calls made through the
 * raw `api.axios` skip both events.
 *
 * When a failure should be an exception instead, use the throwing variants —
 * `getOrThrow` / `postOrThrow` / `putOrThrow` / `patchOrThrow` / `deleteOrThrow`
 * — which reject with a real Error carrying `status`, `code`, and `data`.
 *
 * Configure once via options: `baseURL` prefixes every request path, and
 * `json: true` sets `Content-Type: application/json` + `Accept: application/json`
 * default headers. Per-request headers and any other axios config go in the
 * last argument of each method. The underlying axios instance is available as
 * `api.axios` for anything beyond that (interceptors, etc.).
 *
 * **Response caching:** pass `cache: true` (or `cache: { ttl, methods, path }`)
 * to serve repeated requests from a shared TTL cache backed by the `diskCache`
 * feature — because it lives on disk, every process in the project shares the
 * same entries, so scripts and daemons hitting the same API don't hammer the
 * backend. Cache keys hash the method, baseURL, url, params, body, and headers
 * (auth included, so different credentials never share entries). Only GET is
 * cached by default (override with `methods`), only successful responses are
 * stored, and cache failures fall through to the network. Per request:
 * `{ cache: false }` bypasses, `{ cache: { ttl: 60 } }` overrides the TTL.
 * Requests made through the raw `api.axios` instance are never cached.
 *
 * @example
 * ```typescript
 * const api = container.client('rest', { baseURL: 'https://api.example.com', json: true })
 * const users = await api.get('/users')                 // parsed body, no .data unwrapping
 * await api.post('/users', { name: 'Alice' })
 *
 * // Health check: distinguish an up server from a down one by inspecting the result
 * const local = container.client('rest', { baseURL: 'http://localhost:4000' })
 * const result = await local.get('/health')
 * if (result?.code || result?.name === 'AxiosError') {
 *   console.log('server is DOWN:', result.message)   // error, returned not thrown
 * } else {
 *   console.log('server is UP:', result)             // parsed response body
 * }
 * ```
 *
 * @example
 * ```typescript
 * // Shared TTL response cache: repeated GETs are served from disk for 5 minutes,
 * // across every process in the project
 * const api = container.client('rest', {
 *   baseURL: 'https://api.example.com',
 *   json: true,
 *   cache: { ttl: 300 },
 * })
 * await api.get('/rates')                       // network
 * await api.get('/rates')                       // cache hit (any process)
 * await api.get('/rates', {}, { cache: false }) // force a fresh fetch
 * ```
 *
 * @example
 * ```typescript
 * // Success versus failure. Nothing is thrown in either case.
 * const api = container.client('rest', { baseURL: 'https://api.example.com', json: true })
 *
 * const bikes = await api.get('/bikes', { color: 'red' }) // 2xx: the parsed body, here an array
 * const missing = await api.get('/nope')                  // 404: a plain error object
 * // {
 * //   name: 'AxiosError',
 * //   message: 'Request failed with status code 404',
 * //   code: 'ERR_BAD_REQUEST',
 * //   status: 404,
 * //   data: { error: 'not_found' },   // the response body the server sent
 * //   headers: { ... },
 * //   config: { ... }, stack: '...',
 * // }
 * if (missing?.name === 'AxiosError') console.log(missing.status, missing.data)
 * ```
 *
 * @example
 * ```typescript
 * // Your own client: extend the rest client, fix the baseURL, add named methods.
 * // Put this in clients/bike-shop.ts of a project.
 * import { z } from 'zod'
 * import { Client, RestClient } from 'luca/client'
 * import { ClientOptionsSchema } from 'luca'
 *
 * // An option that is not in the schema is dropped, so declare `token` here.
 * export const BikeShopOptionsSchema = ClientOptionsSchema.extend({
 *   baseURL: z.string().default('https://api.example.com').describe('API base URL'),
 *   token: z.string().optional().describe('API token'),
 * })
 *
 * export class BikeShop extends RestClient {
 *   static override shortcut = 'clients.bikeShop' as const
 *   static override optionsSchema = BikeShopOptionsSchema
 *   static { Client.register(this, 'bikeShop') }
 *
 *   // Runs before every request: the place for auth headers
 *   override async beforeRequest() {
 *     this.axios.defaults.headers.common.Authorization = `Bearer ${this.options.token}`
 *   }
 *
 *   listBikes(color: string) {
 *     return this.get('/bikes', { color }) // GET /bikes?color=red
 *   }
 * }
 *
 * const shop = container.client('bikeShop', { token: process.env.BIKE_SHOP_TOKEN })
 * const bikes = await shop.listBikes('red')
 * ```
 */
export class RestClient<
  T extends ClientState = ClientState,
  K extends ClientOptions = ClientOptions
> extends Client<T, K> {
  axios!: AxiosInstance;

  static override shortcut: string = "clients.rest"
  // annotated (not `as const`) so subclasses can declare their own stability
  static override stability: HelperStability = 'core'
  // annotated (not `as const`) so subclasses can declare their own category
  static override category: HelperCategory = 'networking'
  // annotated (not inferred) so subclasses outside this repo that still extend
  // ClientEventsSchema keep compiling; extend RestClientEventsSchema to list the new events
  static override eventsSchema: z.ZodObject<any> = RestClientEventsSchema
  // annotated (not inferred) so subclasses can declare their own optionsSchema
  static override optionsSchema: z.ZodObject<any> = RestClientOptionsSchema
  static { Client.register(this, 'rest') }

  constructor(options: K, context: ContainerContext) {
    super(options, context);

    this.axios = loadAxios().create({
      baseURL: this.baseURL,
    });

    if (this.useJSON) {
      this.axios.defaults.headers.common = {
        ...this.axios.defaults.headers.common,
        "Content-Type": "application/json",
        Accept: "application/json",
      }
    }
  }

  /**
   * Hook that runs before every request, awaited. It does nothing here.
   * Override it in a subclass to set auth headers or refresh a token; you do
   * not call it yourself. Requests made through the raw `api.axios` skip it.
   *
   * @example
   * ```typescript
   * import { Client, RestClient } from 'luca/client'
   *
   * class BikeShop extends RestClient {
   *   static { Client.register(this, 'bikeShop') }
   *
   *   override async beforeRequest() {
   *     this.axios.defaults.headers.common['X-Api-Key'] = process.env.BIKE_SHOP_API_KEY
   *   }
   * }
   * ```
   */
  async beforeRequest(): Promise<void> {
  }

  /** Whether JSON content-type headers should be set automatically. */
  get useJSON() {
    return !!this.options.json
  }

  override get baseURL() {
    return this.options.baseURL || '/'
  }

  /**
   * Normalized response-cache configuration, or undefined when caching is
   * disabled. `cache: true` in the client options means defaults (GET only,
   * 300 second TTL).
   */
  get cacheConfig(): RestClientCacheConfig | undefined {
    const raw = (this.options as any).cache
    if (!raw) return undefined
    return raw === true ? {} : raw
  }

  /** HTTP methods served from the response cache (uppercased; default GET only). */
  get cachedMethods(): string[] {
    return (this.cacheConfig?.methods ?? ['GET']).map((m) => m.toUpperCase())
  }

  /**
   * The diskCache instance backing the response cache, or undefined when
   * caching is disabled or the container has no diskCache feature (e.g. a
   * browser container — caching degrades to a no-op there, requests still work).
   */
  get responseCache(): any {
    if (!this.cacheConfig) return undefined
    if (this._responseCache !== undefined) return this._responseCache || undefined

    let cache: any = null
    try {
      const available: string[] = (this.container as any)?.features?.available ?? []
      if (available.includes('diskCache')) {
        const { path } = this.cacheConfig
        cache = (this.container as any).feature('diskCache', path ? { path } : undefined)
      }
    } catch {
      cache = null
    }

    // null marks "checked, unavailable" so we don't re-probe on every request
    Object.defineProperty(this, '_responseCache', { value: cache, enumerable: false })
    return cache || undefined
  }

  private _responseCache: any

  /**
   * Deterministic cache key for a request. Hashes everything that can change
   * the response: method, baseURL, url, params, body, and the merged headers
   * (defaults + per-request, so different auth tokens never share an entry —
   * and the hash keeps the token itself out of the cache directory).
   * @param config - The axios request config about to be sent
   * @returns A `rest:`-prefixed hash key
   *
   * @example
   * ```typescript
   * const api = container.client('rest', { baseURL: 'https://api.example.com', cache: true })
   * const key = api.cacheKeyFor({ method: 'GET', url: '/bikes', params: { color: 'red' } })
   * console.log(key) // 'rest:1aws0lg' (a short hash; other params give another key)
   * await api.responseCache?.rm(key) // drop one cached response
   * ```
   */
  cacheKeyFor(config: AxiosRequestConfig): string {
    const hash = this.container.utils.hashObject({
      baseURL: this.baseURL,
      method: String(config.method || 'GET').toUpperCase(),
      url: config.url ?? '',
      params: config.params ?? null,
      data: config.data ?? null,
      headers: { ...this.axios.defaults.headers.common, ...(config.headers as object) },
    })
    return `rest:${hash}`
  }

  /**
   * Resolve whether this request participates in the cache, and look up a hit.
   * Returns undefined when caching doesn't apply (disabled, bypassed, or a
   * non-cacheable method). Cache-layer failures are swallowed — they read as
   * misses, never as request failures.
   */
  private async cacheLookup(
    config: AxiosRequestConfig,
    perRequest: RestRequestOptions['cache']
  ): Promise<{ key: string; ttl: number; hit: boolean; value?: any } | undefined> {
    const cache = this.responseCache
    if (!cache || perRequest === false) return undefined

    const method = String(config.method || 'GET').toUpperCase()
    if (!this.cachedMethods.includes(method)) return undefined

    const perRequestTtl = typeof perRequest === 'object' ? perRequest.ttl : undefined
    const ttl = perRequestTtl ?? this.cacheConfig?.ttl ?? 300
    const key = this.cacheKeyFor(config)

    try {
      if (await cache.has(key)) {
        return { key, ttl, hit: true, value: await cache.getJson(key) }
      }
    } catch {
      // expired between has() and getJson(), or a corrupt entry — treat as a miss
    }

    return { key, ttl, hit: false }
  }

  /** Store a successful response body. Failures are swallowed — caching is best-effort. */
  private async cacheStore(key: string, ttl: number, data: any): Promise<void> {
    if (data === undefined) return
    try {
      await this.responseCache?.setJson(key, data, { ttl })
    } catch {
      // a full disk or permission problem shouldn't fail the request
    }
  }

  /**
   * Shared request path for the non-throwing verb methods. Applies the
   * response cache (when configured and the method is cacheable), sends the
   * request, and returns the parsed body — or, on failure, the error as JSON
   * (same returned-not-thrown semantics as the verb methods).
   * @param config - Full axios request config, plus the per-request `cache` control
   * @returns Parsed response body, or the error serialized as a plain object
   *
   * @example
   * ```typescript
   * const api = container.client('rest', { baseURL: 'https://api.example.com', json: true })
   * // Here the names are the axios ones: `params` is the query, `data` is the body
   * const bikes = await api.request({
   *   method: 'GET',
   *   url: '/bikes',
   *   params: { color: 'blue' },                  // GET /bikes?color=blue
   *   headers: { Authorization: 'Bearer my-token' },
   * })
   * const created = await api.request({ method: 'POST', url: '/bikes', data: { model: 'Roadster' } })
   * ```
   */
  async request(config: RestRequestOptions): Promise<any> {
    const result = await this.send(config)
    if (result.ok) return result.data
    if (result.error?.isAxiosError) return this.handleError(result.error)
    throw result.error
  }

  /**
   * The one path every verb method takes: runs beforeRequest(), applies the
   * response cache, sends, and emits the `request` and `response` events.
   * Never throws; the caller decides between returning and throwing an error.
   */
  private async send(config: RestRequestOptions): Promise<{ ok: boolean; data?: any; error?: any }> {
    await this.beforeRequest()
    const { cache: perRequest, ...axiosConfig } = config

    // Payloads are redacted copies, so build them only when someone listens.
    const watched = this._events.hasListeners('request') || this._events.hasListeners('response')
    const record = watched ? this.requestRecord(axiosConfig) : undefined
    if (record) this.emit('request', record)

    const finish = (fields: Omit<RestResponseRecord, keyof RestRequestRecord | 'durationMs'>) => {
      if (!record) return
      this.emit('response', { ...record, ...fields, durationMs: Date.now() - record.startedAt })
    }

    const cached = await this.cacheLookup(axiosConfig, perRequest)
    if (cached?.hit) {
      finish({ ok: true, cached: true, data: redactRestPayload(cached.value) })
      return { ok: true, data: cached.value }
    }

    try {
      const response = await this.axios(axiosConfig)
      if (cached) await this.cacheStore(cached.key, cached.ttl, response.data)
      finish({
        ok: true,
        cached: false,
        status: response.status,
        statusText: response.statusText,
        responseHeaders: redactHeaders(response.headers),
        data: redactRestPayload(response.data),
      })
      return { ok: true, data: response.data }
    } catch (e: any) {
      finish({
        ok: false,
        cached: false,
        status: e?.response?.status,
        statusText: e?.response?.statusText,
        responseHeaders: e?.response ? redactHeaders(e.response.headers) : undefined,
        data: redactRestPayload(e?.response?.data),
        error: { message: String(e?.message ?? e), code: e?.code },
      })
      return { ok: false, error: e }
    }
  }

  /** The redacted record of a request about to be sent. */
  private requestRecord(config: AxiosRequestConfig): RestRequestRecord {
    const method = String(config.method || 'GET').toUpperCase()
    const defaults: any = this.axios.defaults.headers ?? {}
    const headers = {
      ...redactHeaders(defaults.common),
      ...redactHeaders(defaults[method.toLowerCase()]),
      ...redactHeaders(config.headers),
    }
    return {
      id: this.container.utils.uuid(),
      method,
      url: config.url ?? '',
      baseURL: this.baseURL,
      params: redactRestPayload(config.params),
      body: redactRestPayload(config.data),
      headers,
      startedAt: Date.now(),
    }
  }


  /**
   * Send a PATCH request. Returns the parsed response body directly (not an
   * axios Response wrapper). On HTTP errors, returns the error as JSON instead
   * of throwing — check the result's shape, don't try/catch.
   * @param url - Request path relative to baseURL
   * @param data - Request body (the partial update)
   * @param options - Additional axios request config (headers, timeout, etc.)
   * @returns Parsed response body
   *
   * @example
   * ```typescript
   * const api = container.client('rest', { baseURL: 'https://api.example.com', json: true })
   * const patched = await api.patch('/users/42', { role: 'viewer' })
   * if (patched?.name === 'AxiosError') console.error(patched.status, patched.message)
   * ```
   */
  async patch(url: string, data: any = {}, options: RestRequestOptions = {}): Promise<any> {
    return this.request({ ...options, method: "PATCH", url, data })
  }

  /**
   * Send a PUT request. Returns the parsed response body directly (not an
   * axios Response wrapper). On HTTP errors, returns the error as JSON instead
   * of throwing — check the result's shape, don't try/catch.
   * @param url - Request path relative to baseURL
   * @param data - Request body (the full replacement representation)
   * @param options - Additional axios request config (headers, timeout, etc.)
   * @returns Parsed response body
   *
   * @example
   * ```typescript
   * const api = container.client('rest', { baseURL: 'https://api.example.com', json: true })
   * const updated = await api.put('/users/42', { name: 'Alice', role: 'admin' })
   * console.log(updated)   // the parsed response body
   * ```
   */
  async put(url: string, data: any = {}, options: RestRequestOptions = {}): Promise<any> {
    return this.request({ ...options, method: "PUT", url, data })
  }

  /**
   * Send a POST request. Returns the parsed response body directly (not an
   * axios Response wrapper). On HTTP errors, returns the error as JSON instead
   * of throwing — check the result's shape, don't try/catch.
   * @param url - Request path relative to baseURL
   * @param data - Request body (JSON-encoded when the `json` option is set)
   * @param options - Additional axios request config (headers, timeout, etc.)
   * @returns Parsed response body
   *
   * @example
   * ```typescript
   * const api = container.client('rest', { baseURL: 'https://api.example.com', json: true })
   *
   * // The second argument is the JSON body. Query parameters, when a POST needs
   * // them, go in the third: api.post('/users', body, { params: { notify: true } })
   * const created = await api.post('/users', { name: 'Alice', role: 'admin' })
   * // 2xx: `created` is the response body, for example { id: 7, name: 'Alice', role: 'admin' }
   * // 4xx/5xx: `created` is { name: 'AxiosError', status: 422, data: <response body>, message, code, ... }
   *
   * if (created?.name === 'AxiosError') {
   *   console.error('create failed:', created.status, created.message)   // e.g. 422
   * } else {
   *   console.log('created user', created.id)
   * }
   * ```
   */
  async post(url: string, data: any = {}, options: RestRequestOptions = {}): Promise<any> {
    return this.request({ ...options, method: "POST", url, data })
  }

  /**
   * Send a DELETE request. Returns the parsed response body directly (not an
   * axios Response wrapper). On HTTP errors, returns the error as JSON instead
   * of throwing — check the result's shape, don't try/catch. Note the second
   * argument is query params (like get), not a request body.
   * @param url - Request path relative to baseURL
   * @param params - Query parameters (serialized into the query string)
   * @param options - Additional axios request config (headers, timeout, etc.)
   * @returns Parsed response body
   *
   * @example
   * ```typescript
   * const api = container.client('rest', { baseURL: 'https://api.example.com', json: true })
   *
   * // second arg is query params: DELETE /users/42?soft=true
   * const result = await api.delete('/users/42', { soft: true })
   * if (result?.name === 'AxiosError') console.error('delete failed:', result.status)
   * ```
   */
  async delete(url: string, params: any = {}, options: RestRequestOptions = {}): Promise<any> {
    return this.request({ ...options, method: "DELETE", url, params })
  }

  /**
   * Send a GET request. Returns the parsed response body directly (not an
   * axios Response wrapper). On HTTP errors, returns the error as JSON instead
   * of throwing — check the result's shape, don't try/catch.
   * @param url - Request path relative to baseURL
   * @param params - Query parameters (serialized into the query string)
   * @param options - Additional axios request config (headers, timeout, etc.)
   * @returns Parsed response body
   *
   * @example
   * ```typescript
   * const api = container.client('rest', { baseURL: 'https://api.example.com', json: true })
   *
   * // The second argument IS the query object: GET /search?q=luca&limit=10
   * const results = await api.get('/search', { q: 'luca', limit: 10 })
   * // Do NOT wrap it in { params: ... } as with axios. That sends ?params[q]=luca
   * // await api.get('/search', { params: { q: 'luca' } })   // wrong
   *
   * // per-request headers via the third arg
   * const token = 'my-jwt'
   * const me = await api.get('/me', {}, { headers: { Authorization: `Bearer ${token}` } })
   *
   * // errors come back as a plain object, not a throw
   * if (me?.name === 'AxiosError') console.error(me.status, me.message)
   * ```
   */
  async get(url: string, params: any = {}, options: RestRequestOptions = {}): Promise<any> {
    return this.request({ ...options, method: "GET", url, params })
  }

  /**
   * Handle an axios error by emitting 'failure' and returning the error as a
   * plain JSON object. Unlike axios' bare `error.toJSON()` (which drops the
   * response entirely), the returned object also carries `data` (the parsed
   * response body — validation details, API error codes, rate-limit messages)
   * and `headers` from the failed response when one exists.
   * @param error - The axios error caught from a failed request
   * @returns Plain object: `error.toJSON()` fields plus `data` and `headers` from the response (both `undefined` for connection-level failures with no response)
   *
   * @example
   * ```typescript
   * const api = container.client('rest', { baseURL: 'https://api.example.com', json: true })
   * const result = await api.post('/users', {})   // server replies 422 { error: 'validation_failed' }
   * if (result?.name === 'AxiosError') {
   *   console.error(result.status, result.data)   // 422 { error: 'validation_failed' }
   * }
   * ```
   */
  async handleError(error: AxiosError): Promise<object> {
    this.emit('failure', error)
    return {
      ...(error.toJSON() as object),
      data: error.response?.data,
      headers: error.response?.headers,
    }
  }

  /**
   * Shared implementation for the OrThrow request variants. Sends the request
   * and returns the parsed body on success. On any failure — HTTP error status
   * or connection-level failure — emits 'failure' and **throws** a real Error
   * carrying `status` (numeric HTTP status, when there was a response),
   * `code` (e.g. 'ECONNREFUSED'), and `data` (the parsed response body), with
   * a body summary in the message.
   * @param config - Full axios request config (method, url, data/params, headers, ...)
   * @returns Parsed response body
   * @throws Error with `status`, `code`, and `data` properties on any request failure
   *
   * @example
   * ```typescript
   * const api = container.client('rest', { baseURL: 'https://api.example.com', json: true })
   * try {
   *   await api.requestOrThrow({ method: 'POST', url: '/users', data: {} })
   * } catch (err) {
   *   console.error(err.status, err.data)   // 422 { error: 'validation_failed' }
   * }
   * ```
   */
  async requestOrThrow(config: RestRequestOptions): Promise<any> {
    const result = await this.send(config)
    if (result.ok) return result.data
    const e = result.error
    if (!e?.isAxiosError) throw e
    this.emit('failure', e)

    const method = String(config.method || 'GET').toUpperCase()
    const status = e.response?.status
    const data = e.response?.data

    let summary = ''
    if (data !== undefined) {
      try {
        summary = typeof data === 'string' ? data : JSON.stringify(data)
      } catch {
        summary = String(data)
      }
      if (summary.length > 300) summary = `${summary.slice(0, 300)}…`
    }

    const reason = status
      ? `status ${status}${summary ? `: ${summary}` : ''}`
      : `${e.code || e.message}`
    const error: any = new Error(`${method} ${config.url} failed with ${reason}`)
    error.status = status
    error.code = e.code
    error.data = data
    error.headers = e.response?.headers
    error.cause = e
    throw error
  }

  /**
   * Send a GET request that **throws on failure** instead of returning the
   * error. Use this when a failed request has no meaningful "inspect the
   * returned error" semantics (auth checks, listings, lookups). The thrown
   * Error carries `status`, `code`, and `data` (parsed response body).
   * @param url - Request path relative to baseURL
   * @param params - Query parameters (serialized into the query string)
   * @param options - Additional axios request config (headers, timeout, etc.)
   * @returns Parsed response body
   * @throws Error with `status`, `code`, and `data` on HTTP or connection failure
   *
   * @example
   * ```typescript
   * const api = container.client('rest', { baseURL: 'https://api.example.com', json: true })
   * try {
   *   const me = await api.getOrThrow('/me')
   * } catch (err) {
   *   console.error(err.status, err.data)   // e.g. 401 { error: 'invalid_api_key' }
   * }
   * ```
   */
  async getOrThrow(url: string, params: any = {}, options: RestRequestOptions = {}): Promise<any> {
    return this.requestOrThrow({ ...options, method: 'GET', url, params })
  }

  /**
   * Send a POST request that **throws on failure** instead of returning the
   * error. The thrown Error carries `status`, `code`, and `data` (parsed
   * response body — validation details, API error codes).
   * @param url - Request path relative to baseURL
   * @param data - Request body (JSON-encoded when the `json` option is set)
   * @param options - Additional axios request config (headers, timeout, etc.)
   * @returns Parsed response body
   * @throws Error with `status`, `code`, and `data` on HTTP or connection failure
   *
   * @example
   * ```typescript
   * const api = container.client('rest', { baseURL: 'https://api.example.com', json: true })
   * try {
   *   const created = await api.postOrThrow('/users', { name: 'Alice' })
   * } catch (err) {
   *   console.error(err.status, err.data)   // e.g. 422 { error: 'validation_failed' }
   * }
   * ```
   */
  async postOrThrow(url: string, data: any = {}, options: RestRequestOptions = {}): Promise<any> {
    return this.requestOrThrow({ ...options, method: 'POST', url, data })
  }

  /**
   * Send a PUT request that **throws on failure** instead of returning the
   * error. The thrown Error carries `status`, `code`, and `data`.
   * @param url - Request path relative to baseURL
   * @param data - Request body (the full replacement representation)
   * @param options - Additional axios request config (headers, timeout, etc.)
   * @returns Parsed response body
   * @throws Error with `status`, `code`, and `data` on HTTP or connection failure
   *
   * @example
   * ```typescript
   * // A local server to call, so the example runs anywhere
   * const server = container.server('express')
   * server.app.put('/users/:id', (req, res) => res.json({ id: req.params.id, ...req.body }))
   * const port = await container.feature('networking').findOpenPort(3500)
   * await server.start({ port })
   *
   * const api = container.client('rest', { baseURL: `http://localhost:${port}`, json: true })
   * const updated = await api.putOrThrow('/users/42', { name: 'Alice', role: 'admin' })
   * console.log(updated) // { id: '42', name: 'Alice', role: 'admin' }
   *
   * // No such route: the 404 is thrown, not returned
   * try { await api.putOrThrow('/missing', {}) } catch (err) { console.log(err.message.split(':')[0]) }
   * // 'PUT /missing failed with status 404'
   * await server.stop()
   * ```
   */
  async putOrThrow(url: string, data: any = {}, options: RestRequestOptions = {}): Promise<any> {
    return this.requestOrThrow({ ...options, method: 'PUT', url, data })
  }

  /**
   * Send a PATCH request that **throws on failure** instead of returning the
   * error. The thrown Error carries `status`, `code`, and `data`.
   * @param url - Request path relative to baseURL
   * @param data - Request body (the partial update)
   * @param options - Additional axios request config (headers, timeout, etc.)
   * @returns Parsed response body
   * @throws Error with `status`, `code`, and `data` on HTTP or connection failure
   *
   * @example
   * ```typescript
   * // A local server to call, so the example runs anywhere
   * const server = container.server('express')
   * server.app.patch('/users/:id', (req, res) => res.json({ id: req.params.id, ...req.body }))
   * const port = await container.feature('networking').findOpenPort(3500)
   * await server.start({ port })
   *
   * const api = container.client('rest', { baseURL: `http://localhost:${port}`, json: true })
   * const patched = await api.patchOrThrow('/users/42', { role: 'viewer' })
   * console.log(patched) // { id: '42', role: 'viewer' }
   * await server.stop()
   * ```
   */
  async patchOrThrow(url: string, data: any = {}, options: RestRequestOptions = {}): Promise<any> {
    return this.requestOrThrow({ ...options, method: 'PATCH', url, data })
  }

  /**
   * Send a DELETE request that **throws on failure** instead of returning the
   * error. Like `delete()`, the second argument is query params, not a body.
   * The thrown Error carries `status`, `code`, and `data`.
   * @param url - Request path relative to baseURL
   * @param params - Query parameters (serialized into the query string)
   * @param options - Additional axios request config (headers, timeout, etc.)
   * @returns Parsed response body
   * @throws Error with `status`, `code`, and `data` on HTTP or connection failure
   *
   * @example
   * ```typescript
   * // A local server to call, so the example runs anywhere
   * const server = container.server('express')
   * server.app.delete('/users/:id', (req, res) => res.json({ deleted: req.params.id, soft: req.query.soft }))
   * const port = await container.feature('networking').findOpenPort(3500)
   * await server.start({ port })
   *
   * const api = container.client('rest', { baseURL: `http://localhost:${port}`, json: true })
   * const gone = await api.deleteOrThrow('/users/42', { soft: true }) // DELETE /users/42?soft=true
   * console.log(gone) // { deleted: '42', soft: 'true' }
   * await server.stop()
   * ```
   */
  async deleteOrThrow(url: string, params: any = {}, options: RestRequestOptions = {}): Promise<any> {
    return this.requestOrThrow({ ...options, method: 'DELETE', url, params })
  }
}

export default RestClient
