import { z } from 'zod'
import Redis from 'ioredis'
import { Feature } from '../feature.js'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import type { ContainerContext } from '../../container.js'

export const RedisStateSchema = FeatureStateSchema.extend({
  connected: z.boolean().default(false).describe('Whether the redis connection is currently open'),
  url: z.string().default('').describe('Connection URL used for this redis feature instance'),
  subscriberConnected: z.boolean().default(false).describe('Whether the dedicated subscriber connection is open'),
  subscribedChannels: z.array(z.string()).default([]).describe('List of channels currently subscribed to'),
  lastError: z.string().optional().describe('Most recent redis error message, if any'),
})

export const RedisOptionsSchema = FeatureOptionsSchema.extend({
  url: z.string().optional().describe('Redis connection URL, e.g. redis://localhost:6379. Defaults to redis://localhost:6379'),
  prefix: z.string().optional().describe('Key prefix applied to all get/set/del operations for namespace isolation'),
  lazyConnect: z.boolean().default(false).describe('If true, connection is deferred until first command'),
  commandTimeout: z.number().default(10000).describe('Per-command timeout in milliseconds passed to ioredis (default 10000). Prevents commands from hanging unboundedly when the server is unreachable — a timed-out command rejects instead of waiting forever.'),
})

export type RedisState = z.infer<typeof RedisStateSchema>
export type RedisOptions = z.infer<typeof RedisOptionsSchema>

export const RedisEventsSchema = FeatureEventsSchema.extend({
  message: z.tuple([
    z.string().describe('The channel name'),
    z.string().describe('The message payload'),
  ]).describe('When a message is received on a subscribed channel'),
  subscribed: z.tuple([
    z.string().describe('The channel name'),
  ]).describe('When successfully subscribed to a channel'),
  unsubscribed: z.tuple([
    z.string().describe('The channel name'),
  ]).describe('When unsubscribed from a channel'),
  error: z.tuple([z.string().describe('The error message')]).describe('When a redis operation fails'),
  closed: z.tuple([]).describe('When the redis connection is closed'),
}).describe('Redis events')

type MessageHandler = (channel: string, message: string) => void

/**
 * Redis feature for shared state and pub/sub communication between container instances.
 *
 * Wraps ioredis with a focused API for the primitives that matter most:
 * key/value state, pub/sub messaging, and cross-instance coordination.
 *
 * Uses a dedicated subscriber connection for pub/sub (ioredis requirement),
 * created lazily on first subscribe call.
 *
 * @example
 * ```typescript
 * const redis = container.feature('redis', { url: 'redis://localhost:6379' })
 *
 * // Shared state
 * await redis.set('worker:status', 'active')
 * const status = await redis.get('worker:status')
 *
 * // Pub/sub between instances
 * redis.on('message', (channel, msg) => console.log(`${channel}: ${msg}`))
 * await redis.subscribe('tasks')
 * await redis.publish('tasks', JSON.stringify({ type: 'ping' }))
 *
 * // JSON helpers
 * await redis.setJSON('config', { workers: 4, debug: true })
 * const config = await redis.getJSON<{ workers: number }>('config')
 * ```
 */
export class RedisFeature extends Feature<RedisState, RedisOptions> {
  static override shortcut = 'features.redis' as const
  static override stability = 'stable' as const
  static override category = 'data-storage' as const
  static override stateSchema = RedisStateSchema
  static override optionsSchema = RedisOptionsSchema
  static override eventsSchema = RedisEventsSchema
  static { Feature.register(this, 'redis') }

  private _client: Redis
  private _subscriber: Redis | null = null
  private _prefix: string
  private _messageHandlers: Map<string, Set<MessageHandler>> = new Map()

  override get initialState(): RedisState {
    return {
      enabled: false,
      connected: false,
      url: '',
      subscriberConnected: false,
      subscribedChannels: [],
    }
  }

  constructor(options: RedisOptions, context: ContainerContext) {
    super(options, context)

    const url = options.url || 'redis://localhost:6379'
    this._prefix = options.prefix || ''

    this._client = new Redis(url, {
      lazyConnect: options.lazyConnect ?? false,
      retryStrategy: (times: number) => Math.min(times * 200, 5000),
      // Bound every command so nothing hangs forever against a dead server
      commandTimeout: options.commandTimeout ?? 10000,
    })

    this.hide('_client')
    this.hide('_subscriber')
    this.hide('_messageHandlers')

    this._client.on('connect', () => {
      this.setState({ connected: true, url })
    })

    this._client.on('error', (err: Error) => {
      this.setState({ lastError: err.message })
      this.emit('error', err.message)
    })

    this._client.on('close', () => {
      this.setState({ connected: false })
    })

    // The 'connect' event owns the connected flag — never claim connected
    // before a TCP connection actually exists. Only record the url here.
    this.setState({ url })
  }

  /** The underlying ioredis client for advanced operations. */
  get client(): Redis {
    return this._client
  }

  /** The dedicated subscriber connection, if pub/sub is active. */
  get subscriber(): Redis | null {
    return this._subscriber
  }

  /**
   * Check whether the redis server is actually reachable. Sends a PING and
   * resolves `true` on a reply, `false` on any error or when no reply arrives
   * within the timeout — it never throws and never hangs, so it is safe as a
   * liveness probe against a server that may not exist at all.
   *
   * @param timeoutMs - How long to wait for the PONG (default 2000ms)
   * @returns true when the server replied, false otherwise
   *
   * @example
   * ```typescript
   * const redis = container.feature('redis', { url: 'redis://localhost:6379' })
   * if (!(await redis.ping())) {
   *   console.error('redis is not reachable at', redis.state.get('url'))
   * }
   * ```
   */
  async ping(timeoutMs: number = 2000): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        this._client.ping().then(() => true).catch(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs)
        }),
      ])
      return result
    } catch {
      return false
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /**
   * Ensure a live connection to the redis server, or throw a descriptive
   * error. Uses {@link ping} under the hood, so it also verifies servers that
   * were configured with `lazyConnect`. Use it at startup to fail fast with a
   * clear message instead of letting the first real command hang or retry
   * forever.
   *
   * @param timeoutMs - How long to wait for the server to respond (default 5000ms)
   * @returns This feature instance, once the server has answered a PING
   * @throws Error naming the url and timeout when the server does not respond
   *
   * @example
   * ```typescript
   * const redis = container.feature('redis', { url: 'redis://localhost:6379' })
   * await redis.ensureConnected()        // throws fast if nothing is listening
   * await redis.set('worker:status', 'active')
   * ```
   */
  async ensureConnected(timeoutMs: number = 5000): Promise<this> {
    const alive = await this.ping(timeoutMs)
    if (!alive) {
      const url = this.state.get('url') || 'redis://localhost:6379'
      const lastError = this.state.get('lastError')
      throw new Error(
        `redis at ${url} did not respond within ${timeoutMs}ms — is the server running?` +
        (lastError ? ` Last error: ${lastError}` : '')
      )
    }
    return this
  }

  // ── Key/Value Primitives ──────────────────────────────────────────

  private _key(key: string): string {
    return this._prefix ? `${this._prefix}:${key}` : key
  }

  /**
   * Set a key to a string value with optional TTL.
   *
   * @param key - The key name
   * @param value - The string value to store
   * @param ttl - Optional time-to-live in seconds
   *
   * @example
   * ```typescript
   * // (no-run) needs a redis server
   * const redis = container.feature('redis', { url: 'redis://localhost:6379', prefix: 'shop' })
   * await redis.set('order:1:status', 'paid')         // stored as 'shop:order:1:status'
   * await redis.set('session:abc', 'user-7', 3600)    // expires after 1 hour
   * // Values are strings only. For objects use setJSON().
   * ```
   */
  async set(key: string, value: string, ttl?: number): Promise<void> {
    if (ttl) {
      await this._client.set(this._key(key), value, 'EX', ttl)
    } else {
      await this._client.set(this._key(key), value)
    }
  }

  /**
   * Get a key's value. Returns null if the key doesn't exist.
   *
   * @param key - The key name
   * @returns The stored value, or null
   *
   * @example
   * ```typescript
   * // (no-run) needs a redis server
   * await redis.get('order:1:status')   // 'paid'
   * await redis.get('no-such-key')      // null
   * ```
   */
  async get(key: string): Promise<string | null> {
    return this._client.get(this._key(key))
  }

  /**
   * Delete one or more keys.
   *
   * @param keys - One or more key names to delete
   * @returns Number of keys that were deleted
   *
   * @example
   * ```typescript
   * // (no-run) needs a redis server
   * const removed = await redis.del('order:1:status', 'no-such-key')
   * console.log(removed) // 1 (keys that did not exist are not counted)
   * ```
   */
  async del(...keys: string[]): Promise<number> {
    return this._client.del(...keys.map(k => this._key(k)))
  }

  /**
   * Check if a key exists.
   *
   * @param key - The key name
   *
   * @example
   * ```typescript
   * // (no-run) needs a redis server
   * if (!(await redis.exists('session:abc'))) {
   *   console.log('session expired')
   * }
   * ```
   */
  async exists(key: string): Promise<boolean> {
    return (await this._client.exists(this._key(key))) === 1
  }

  /**
   * Set a key's TTL in seconds.
   *
   * @param key - The key name
   * @param seconds - TTL in seconds
   * @returns true when the TTL was set, false when the key does not exist
   *
   * @example
   * ```typescript
   * // (no-run) needs a redis server
   * await redis.expire('session:abc', 600)    // true: gone in 10 minutes
   * await redis.expire('no-such-key', 600)    // false
   * ```
   */
  async expire(key: string, seconds: number): Promise<boolean> {
    return (await this._client.expire(this._key(key), seconds)) === 1
  }

  /**
   * Find keys matching a glob pattern (respects prefix).
   *
   * @param pattern - Glob pattern, e.g. "worker:*"
   * @returns Array of matching key names (with prefix stripped)
   *
   * @example
   * ```typescript
   * // (no-run) needs a redis server
   * const names = await redis.keys('order:*')
   * // ['order:1:status', 'order:2:status']  (no 'shop:' prefix, ready for get())
   * const all = await redis.keys()            // every key under the prefix
   * ```
   */
  async keys(pattern: string = '*'): Promise<string[]> {
    const results = await this._client.keys(this._key(pattern))
    if (!this._prefix) return results
    const strip = `${this._prefix}:`
    return results.map(k => k.startsWith(strip) ? k.slice(strip.length) : k)
  }

  // ── JSON Helpers ──────────────────────────────────────────────────

  /**
   * Store a value as JSON.
   *
   * @param key - The key name
   * @param value - Any JSON-serializable value
   * @param ttl - Optional TTL in seconds
   *
   * @example
   * ```typescript
   * // (no-run) needs a redis server
   * await redis.setJSON('bike:12', { model: 'Roadster', price: 899, inStock: true })
   * await redis.setJSON('cart:abc', { items: [12, 15] }, 1800) // expires after 30 minutes
   * ```
   */
  async setJSON(key: string, value: unknown, ttl?: number): Promise<void> {
    await this.set(key, JSON.stringify(value), ttl)
  }

  /**
   * Retrieve and parse a JSON value.
   *
   * @param key - The key name
   * @returns The parsed value, or null if the key doesn't exist
   * @throws {SyntaxError} When the stored string is not JSON (for example a value written with plain `set()`)
   *
   * @example
   * ```typescript
   * // (no-run) needs a redis server
   * const bike = await redis.getJSON<{ model: string; price: number }>('bike:12')
   * // { model: 'Roadster', price: 899, inStock: true }
   * await redis.getJSON('no-such-key') // null
   * ```
   */
  async getJSON<T = unknown>(key: string): Promise<T | null> {
    const raw = await this.get(key)
    if (raw === null) return null
    return JSON.parse(raw) as T
  }

  // ── Hash Helpers ──────────────────────────────────────────────────

  /**
   * Set fields on a hash.
   *
   * @param key - The hash key
   * @param fields - Object of field/value pairs
   *
   * @example
   * ```typescript
   * // (no-run) needs a redis server
   * // One object for all fields, not (key, field, value). Values must be strings.
   * await redis.hset('worker:1', { status: 'busy', job: 'tune-up', started: '2025-01-15T09:00:00Z' })
   * ```
   */
  async hset(key: string, fields: Record<string, string>): Promise<void> {
    await this._client.hset(this._key(key), fields)
  }

  /**
   * Get all fields from a hash.
   *
   * @param key - The hash key
   * @returns Object of field/value pairs. An empty object when the key does not exist, never null.
   *
   * @example
   * ```typescript
   * // (no-run) needs a redis server
   * await redis.hgetall('worker:1')
   * // { status: 'busy', job: 'tune-up', started: '2025-01-15T09:00:00Z' }
   * await redis.hgetall('no-such-key') // {}
   * ```
   */
  async hgetall(key: string): Promise<Record<string, string>> {
    return this._client.hgetall(this._key(key))
  }

  /**
   * Get a single field from a hash.
   *
   * @param key - The hash key
   * @param field - The field name
   * @returns The field value, or null when the key or the field does not exist
   *
   * @example
   * ```typescript
   * // (no-run) needs a redis server
   * await redis.hget('worker:1', 'status')   // 'busy'
   * await redis.hget('worker:1', 'missing')  // null
   * ```
   */
  async hget(key: string, field: string): Promise<string | null> {
    return this._client.hget(this._key(key), field)
  }

  // ── Pub/Sub ───────────────────────────────────────────────────────

  /**
   * Ensures the dedicated subscriber connection exists.
   * ioredis requires a separate connection for subscriptions.
   */
  private _ensureSubscriber(): Redis {
    if (this._subscriber) return this._subscriber

    const url = this.state.get('url') || 'redis://localhost:6379'
    this._subscriber = new Redis(url)

    this._subscriber.on('message', (channel: string, message: string) => {
      this.emit('message', channel, message)

      const handlers = this._messageHandlers.get(channel)
      if (handlers) {
        for (const handler of handlers) {
          handler(channel, message)
        }
      }
    })

    this._subscriber.on('connect', () => {
      this.setState({ subscriberConnected: true })
    })

    this._subscriber.on('error', (err: Error) => {
      this.setState({ lastError: err.message })
      this.emit('error', err.message)
    })

    this._subscriber.on('close', () => {
      this.setState({ subscriberConnected: false })
    })

    return this._subscriber
  }

  /**
   * Subscribe to one or more channels.
   *
   * Optionally pass a handler that fires only for these channels.
   * The feature also emits a `message` event for all messages.
   *
   * @param channels - Channel name(s) to subscribe to
   * @param handler - Optional per-channel message handler
   *
   * @example
   * ```typescript
   * await redis.subscribe('tasks', (channel, msg) => {
   *   console.log(`Got ${msg} on ${channel}`)
   * })
   * ```
   */
  async subscribe(channels: string | string[], handler?: MessageHandler): Promise<void> {
    const sub = this._ensureSubscriber()
    const list = Array.isArray(channels) ? channels : [channels]

    await sub.subscribe(...list)

    const current = this.state.get('subscribedChannels') || []
    const next = [...new Set([...current, ...list])]
    this.setState({ subscribedChannels: next })

    if (handler) {
      for (const ch of list) {
        if (!this._messageHandlers.has(ch)) {
          this._messageHandlers.set(ch, new Set())
        }
        this._messageHandlers.get(ch)!.add(handler)
      }
    }

    for (const ch of list) {
      this.emit('subscribed', ch)
    }
  }

  /**
   * Unsubscribe from one or more channels.
   *
   * With no arguments it unsubscribes from every channel. Handlers passed to
   * `subscribe()` for those channels are removed.
   *
   * @param channels - Channel name(s) to unsubscribe from
   *
   * @example
   * ```typescript
   * // (no-run) needs a redis server
   * await redis.subscribe(['tasks', 'alerts'])
   * await redis.unsubscribe('tasks')            // spread arguments, not an array
   * console.log(redis.state.get('subscribedChannels')) // ['alerts']
   * await redis.unsubscribe()                   // all remaining channels
   * ```
   */
  async unsubscribe(...channels: string[]): Promise<void> {
    if (!this._subscriber) return

    await this._subscriber.unsubscribe(...channels)

    const current = this.state.get('subscribedChannels') || []
    const removed = channels.length ? channels : current
    this.setState({
      subscribedChannels: current.filter((ch: string) => !removed.includes(ch)),
    })

    for (const ch of removed) {
      this._messageHandlers.delete(ch)
      this.emit('unsubscribed', ch)
    }
  }

  /**
   * Publish a message to a channel.
   *
   * @param channel - The channel to publish to
   * @param message - The message string (use JSON.stringify for objects)
   * The `prefix` option is NOT applied to channel names, only to keys.
   *
   * @returns Number of subscribers that received the message
   *
   * @example
   * ```typescript
   * // (no-run) needs a redis server
   * const receivers = await redis.publish('tasks', JSON.stringify({ type: 'tune-up', bike: 12 }))
   * console.log(receivers) // 1 (0 means nobody is subscribed and the message is lost)
   *
   * // The receiving side gets the string and parses it:
   * await redis.subscribe('tasks', (channel, msg) => console.log(JSON.parse(msg).type))
   * ```
   */
  async publish(channel: string, message: string): Promise<number> {
    return this._client.publish(channel, message)
  }

  // ── Docker Convenience ──────────────────────────────────────────

  /**
   * Spin up a local Redis instance via Docker. Checks if a container with
   * the given name already exists and starts it if stopped, or creates a
   * new one from redis:alpine.
   *
   * Requires the docker feature to be available on the container.
   *
   * @param options - Container name and host port
   * @returns The docker container ID
   *
   * @example
   * ```typescript
   * const redis = container.feature('redis', { url: 'redis://localhost:6379', lazyConnect: true })
   * await redis.ensureLocalDocker()
   * ```
   */
  async ensureLocalDocker(options: { name?: string; port?: number; image?: string } = {}): Promise<string> {
    const { name = 'luca-redis', port = 6379, image = 'redis:alpine' } = options
    const docker = this.container.feature('docker', { enable: true })

    const containers = await docker.listContainers({ all: true })
    const existing = containers.find(c => c.name === name || c.name === `/${name}`)

    if (existing) {
      if (existing.status.toLowerCase() !== 'running' && !/^up\b/i.test(existing.status)) {
        await docker.startContainer(name)
      }
      return existing.id
    }

    return docker.runContainer(image, {
      name,
      ports: [`${port}:6379`],
      detach: true,
      restart: 'unless-stopped',
    })
  }

  // ── Lifecycle ─────────────────────────────────────────────────────

  /**
   * Close all redis connections (main client + subscriber). Call it at the end
   * of a script: an open connection keeps the process alive. Emits `closed`.
   *
   * @example
   * ```typescript
   * // (no-run) needs a redis server
   * await redis.close()
   * console.log(redis.state.get('connected')) // false
   * ```
   */
  async close(): Promise<this> {
    if (this._subscriber) {
      this._subscriber.disconnect()
      this._subscriber = null
    }
    this._client.disconnect()
    this._messageHandlers.clear()
    this.setState({
      connected: false,
      subscriberConnected: false,
      subscribedChannels: [],
    })
    this.emit('closed')
    return this
  }
}

export { RedisFeature as Redis }
export default RedisFeature

declare module '../../feature.js' {
  interface AvailableFeatures {
    redis: typeof RedisFeature
  }
}
