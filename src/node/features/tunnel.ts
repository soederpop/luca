import { z } from 'zod'
import { FeatureEventsSchema, FeatureStateSchema, FeatureOptionsSchema } from '../../schemas/base.js'
import { Feature } from '../feature.js'

// ─── Schemas ────────────────────────────────────────────────────────────────

export const TunnelStateSchema = FeatureStateSchema.extend({
  available: z.boolean().describe('Whether a working cloudflared binary was found'),
  binaryPath: z.string().optional().describe('Path to the cloudflared binary in use'),
  open: z.boolean().describe('Whether the tunnel is connected to the Cloudflare edge'),
  url: z.string().optional().describe('The public https URL, while the tunnel is open'),
  port: z.number().optional().describe('The local port the tunnel forwards to'),
})
export type TunnelState = z.infer<typeof TunnelStateSchema>

export const TunnelOptionsSchema = FeatureOptionsSchema.extend({
  binaryPath: z.string().optional().describe('Explicit path to the cloudflared binary. Auto-detected if omitted'),
  port: z.number().optional().describe('Local port to forward to. open(port) overrides it'),
  startTimeout: z.number().default(90000).describe('How long open() waits for the tunnel to reach the edge, in ms'),
})
export type TunnelOptions = z.infer<typeof TunnelOptionsSchema>

export const TunnelEventsSchema = FeatureEventsSchema.extend({
  opened: z.tuple([z.string().describe('The public URL')]).describe('Emitted when the tunnel is connected and has a URL'),
  closed: z.tuple([]).describe('Emitted when the tunnel closes, by close() or because cloudflared exited'),
  log: z.tuple([z.string().describe('One line of cloudflared output')]).describe('Emitted for every line cloudflared prints'),
}).describe('Tunnel events')

export interface TunnelOpenOptions {
  /** Local port to forward to. Defaults to the `port` option. */
  port?: number
  /** Local host to forward to. Default localhost. */
  host?: string
  /** Scheme of the local server. Default http. */
  protocol?: 'http' | 'https'
}

export interface TunnelWaitOptions {
  /** Path to request. Default "/". */
  path?: string
  /** How long to keep trying, in ms. Default 120000. */
  timeout?: number
  /** Pause between tries, in ms. Default 1500. */
  interval?: number
}

const CANDIDATE_BINARIES = [
  'cloudflared',
  '/opt/homebrew/bin/cloudflared',
  '/usr/local/bin/cloudflared',
  '/usr/bin/cloudflared',
]

const QUICK_TUNNEL_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i
const REGISTERED_RE = /Registered tunnel connection/i

/**
 * Read one line of cloudflared output. Pure, so the parse is testable without a binary.
 *
 * @returns The quick tunnel URL when the line carries one, and whether the line says the edge connection is live
 */
export function parseCloudflaredLine(line: string): { url?: string; registered: boolean } {
  return { url: line.match(QUICK_TUNNEL_URL_RE)?.[0], registered: REGISTERED_RE.test(line) }
}

// ─── Tunnel ─────────────────────────────────────────────────────────────────

/**
 * Puts a local server on a public https URL with a Cloudflare quick tunnel.
 *
 * Wraps `cloudflared tunnel --url`. No Cloudflare account, login or domain is
 * needed: each `open()` gets a fresh `*.trycloudflare.com` hostname that lives
 * until `close()` or until the process exits.
 *
 * Quick tunnels are for demos and development. Cloudflare caps them at 200
 * requests in flight, gives no uptime promise, and does not pass Server-Sent
 * Events. WebSockets and plain HTTP work.
 *
 * One instance holds one tunnel. For a second tunnel pass `cached: false`.
 *
 * @example
 * ```ts
 * // (no-run) needs the cloudflared binary, a network and a server on port 3000
 * const tunnel = container.feature('tunnel')
 * const url = await tunnel.open(3000)   // https://random-words.trycloudflare.com
 * await tunnel.waitUntilReachable({ path: '/health' })
 * // ...
 * await tunnel.close()
 * ```
 */
export class Tunnel extends Feature<TunnelState, TunnelOptions> {
  static override shortcut = 'features.tunnel' as const
  static override stability = 'experimental' as const
  static override category = 'networking' as const
  static override stateSchema = TunnelStateSchema
  static override optionsSchema = TunnelOptionsSchema
  static override eventsSchema = TunnelEventsSchema
  static { Feature.register(this, 'tunnel') }

  private _child?: any
  private _opening?: Promise<string>
  private _resolving?: Promise<string | null>

  override get initialState(): TunnelState {
    return { ...super.initialState, available: false, open: false }
  }

  /** The public URL, while the tunnel is open. */
  get url(): string | undefined {
    return this.state.get('url')
  }

  /** Whether the tunnel is connected to the Cloudflare edge. */
  get isOpen(): boolean {
    return this.state.get('open') ?? false
  }

  /**
   * Find a working cloudflared binary and record it in state. Never throws.
   * A found binary is remembered; a miss is not, so a call after an install finds it.
   *
   * @returns The binary path, or null when cloudflared is not installed
   *
   * @example
   * ```ts
   * if (!await tunnel.ensureAvailable()) console.log('brew install cloudflared')
   * ```
   */
  async ensureAvailable(): Promise<string | null> {
    const known = this.state.get('binaryPath')
    if (known) return known
    this._resolving ??= this._resolveBinary().finally(() => { this._resolving = undefined })
    return this._resolving
  }

  private async _resolveBinary(): Promise<string | null> {
    const candidates = this.options.binaryPath ? [this.options.binaryPath] : CANDIDATE_BINARIES
    const proc = this.container.feature('proc')
    for (const bin of candidates) {
      try {
        const result = await proc.spawnAndCapture(bin, ['--version'])
        // A missing binary can come back as exit 0 with no output, so require the version text too.
        if (result.exitCode === 0 && /cloudflared/i.test(`${result.stdout}${result.stderr}`)) {
          this.setState({ available: true, binaryPath: bin })
          return bin
        }
      } catch {
        // not at this path, try the next one
      }
    }
    this.setState({ available: false, binaryPath: undefined })
    return null
  }

  /**
   * Start a quick tunnel to a local port and wait until it is connected.
   *
   * Resolves only when cloudflared has both printed the URL and registered a
   * connection with the edge. The URL alone is not enough: for a few seconds
   * after it prints, requests to it fail. Calling open() while a tunnel is
   * open returns the same URL.
   *
   * @param target - The local port, or `{ port, host, protocol }`
   * @returns The public https URL
   *
   * @example
   * ```ts
   * // (no-run) needs the cloudflared binary, a network and a server on port 3000
   * const url = await container.feature('tunnel').open(3000)
   * ```
   */
  async open(target?: number | TunnelOpenOptions): Promise<string> {
    if (this.isOpen && this.url) return this.url
    if (this._opening) return this._opening
    this._opening = this._open(target).finally(() => { this._opening = undefined })
    return this._opening
  }

  private async _open(target?: number | TunnelOpenOptions): Promise<string> {
    const opts: TunnelOpenOptions = typeof target === 'number' ? { port: target } : (target ?? {})
    const port = opts.port ?? this.options.port
    if (!port) throw new Error('tunnel.open() needs a port')

    const bin = await this.ensureAvailable()
    if (!bin) {
      throw new Error('cloudflared is not installed or not found. Install it from https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/ (macOS: brew install cloudflared)')
    }

    const origin = `${opts.protocol ?? 'http'}://${opts.host ?? 'localhost'}:${port}`
    // An empty config stops cloudflared from picking up a named tunnel in
    // ~/.cloudflared/config.yml, which would ignore --url.
    const emptyConfig = this.container.feature('os').isWindows ? 'NUL' : '/dev/null'
    const child = this.container.feature('proc').spawn(bin, ['tunnel', '--config', emptyConfig, '--no-autoupdate', '--url', origin])
    this._child = child
    this.setState({ port })

    const timeoutMs = this.options.startTimeout
    return await new Promise<string>((resolve, reject) => {
      let url: string | undefined
      let registered = false
      let settled = false
      let tail = ''

      const fail = (error: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this._kill()
        reject(error)
      }
      const timer = setTimeout(() => fail(new Error(`cloudflared did not connect ${origin} within ${Math.round(timeoutMs / 1000)}s`)), timeoutMs)

      let exited = false
      const onChunk = (chunk: any) => {
        for (const raw of String(chunk).split('\n')) {
          const line = raw.trim()
          if (!line) continue
          tail = line
          this.emit('log', line)
          const parsed = parseCloudflaredLine(line)
          url ??= parsed.url
          registered ||= parsed.registered
          if (!settled && !exited && url && registered) {
            settled = true
            clearTimeout(timer)
            this.setState({ open: true, url })
            this.emit('opened', url)
            resolve(url)
          }
        }
      }
      child.stdout?.on?.('data', onChunk)
      child.stderr?.on?.('data', onChunk)
      child.on?.('error', (error: Error) => fail(error))
      child.on?.('exit', (code: number | null) => {
        exited = true
        if (this._child === child) this._child = undefined
        const wasOpen = this.isOpen
        this.setState({ open: false, url: undefined })
        if (wasOpen) this.emit('closed')
        // 'exit' can come before the last output, which says why. 'close' comes
        // after it, but waits for anything that still holds the pipes.
        const report = () => fail(new Error(`cloudflared exited${code === null ? '' : ` with code ${code}`} before the tunnel connected${tail ? `: ${tail}` : ''}`))
        child.on?.('close', report)
        setTimeout(report, 500)
      })
    })
  }

  /**
   * Poll the public URL until it answers with a 2xx. Use it before you hand the
   * URL to a service that checks it once, such as a webhook registration.
   *
   * @throws When the URL does not answer in time, or the tunnel is not open
   *
   * @example
   * ```ts
   * // (no-run) needs the cloudflared binary, a network and a server on port 3000
   * await tunnel.waitUntilReachable({ path: '/health', timeout: 60000 })
   * ```
   */
  async waitUntilReachable(options: TunnelWaitOptions = {}): Promise<void> {
    const url = this.url
    if (!url) throw new Error('tunnel is not open')
    const { path = '/', timeout = 120000, interval = 1500 } = options
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${url}${path}`, { method: 'GET' })
        if (response.ok) return
      } catch {
        // not routable yet
      }
      await new Promise((r) => setTimeout(r, interval))
    }
    throw new Error(`Tunnel ${url} did not become reachable within ${Math.round(timeout / 1000)}s`)
  }

  /**
   * Close the tunnel. The hostname is gone for good; the next open() gets a new one.
   * Safe to call when no tunnel is open.
   *
   * @example
   * ```ts
   * await tunnel.close()
   * ```
   */
  async close(): Promise<this> {
    const wasOpen = this.isOpen
    this._kill()
    this.setState({ open: false, url: undefined })
    if (wasOpen) this.emit('closed')
    return this
  }

  private _kill() {
    const child = this._child
    this._child = undefined
    if (child) {
      try { child.kill() } catch {}
    }
  }
}

export default Tunnel
