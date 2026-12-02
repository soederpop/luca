import { z } from 'zod'
import { Feature, FeatureStateSchema, FeatureOptionsSchema } from 'luca'

declare module 'luca' {
  interface AvailableFeatures {
    firecrawl: typeof Firecrawl
  }
}

export const FirecrawlStateSchema = FeatureStateSchema.extend({
  running: z.boolean().default(false).describe('Whether the last check found Firecrawl rendering a test page'),
})
// No option is called `name`: FeatureOptionsSchema has one already and it would win (see searxng's containerName).
export const FirecrawlOptionsSchema = FeatureOptionsSchema.extend({
  url: z.string().optional().describe('A Firecrawl API to use instead of the managed stack. Default: FIRECRAWL_URL. When set, nothing is started or stopped'),
  port: z.number().int().default(Number(process.env.FIRECRAWL_PORT) || 8420).describe('The host port of the managed API, on 127.0.0.1 only (FIRECRAWL_PORT)'),
  project: z.string().default('archivist-firecrawl').describe('The docker compose project name of the managed stack'),
  startTimeout: z.number().int().default(180_000).describe('How long start() waits for the first working render, in ms'),
  pullTimeout: z.number().int().default(900_000).describe('How long the first image pull may take, in ms'),
})
export type FirecrawlOptions = z.infer<typeof FirecrawlOptionsSchema>

type Run = { stdout: string; stderr: string; exitCode: number }

/**
 * The Firecrawl that webPages uses to render pages a script builds. With FIRECRAWL_URL set it only
 * checks that one. Otherwise it manages a docker compose stack (`archivist-firecrawl`, five
 * containers, API on 127.0.0.1:8420): `ensure()` starts it when nothing renders, `stop()` takes it
 * down and keeps the Postgres volume. Anything already rendering on the URL is used as it is, so
 * a Firecrawl you already run on 8420 is never replaced.
 *
 * Compose runs through `proc`: the docker feature has no compose support.
 *
 * @example
 * ```typescript
 * const fc = container.feature('firecrawl')
 * const url = await fc.ensure()
 * console.log(await fc.status())
 * await fc.stop()
 * ```
 */
export class Firecrawl extends Feature<z.infer<typeof FirecrawlStateSchema>, FirecrawlOptions> {
  static override shortcut = 'features.firecrawl' as const
  static override stability = 'experimental' as const
  static override stateSchema = FirecrawlStateSchema
  static override optionsSchema = FirecrawlOptionsSchema
  static override description = 'Starts, stops and checks the Firecrawl docker compose stack webPages renders with, unless FIRECRAWL_URL names one'
  static { Feature.register(this, 'firecrawl') }

  private okAt = 0

  /** The Firecrawl API webPages talks to. */
  get url(): string {
    return (this.options.url || process.env.FIRECRAWL_URL || `http://127.0.0.1:${this.options.port}`).replace(/\/+$/, '')
  }

  /** False when FIRECRAWL_URL (or the url option) names an instance this feature must not touch. */
  get managed(): boolean {
    return !(this.options.url || process.env.FIRECRAWL_URL)
  }

  /**
   * The compose file, in the plugin folder. In plugin mode the cwd is the consumer project, so it
   * resolves against the plugin root that luca.plugin.ts records.
   */
  get composeFile(): string {
    const root = this.container.state.get('archivistPluginRoot') || this.container.cwd
    return this.container.paths.resolve(root, 'firecrawl', 'docker-compose.yml')
  }

  /** The container's docker feature: daemon start and availability. */
  get docker() {
    return this.container.feature('docker')
  }

  /**
   * Whether Firecrawl renders a test page. An API that is up with no working browser fails this, as
   * it should: it cannot render.
   *
   * @param timeout Most ms to wait. Default 30 000.
   * @returns true when the test scrape succeeds.
   */
  async answers(timeout = 30_000): Promise<boolean> {
    try {
      const res = await postScrape(this.url, { url: 'https://example.com', formats: ['markdown'] }, timeout)
      const ok = res.ok && (await res.json().catch(() => null))?.success === true
      this.okAt = ok ? Date.now() : 0
      this.setState({ running: ok })
      return ok
    } catch {
      this.okAt = 0
      this.setState({ running: false })
      return false
    }
  }

  /**
   * The URL, whether it is managed here, whether it renders, and the managed stack's services.
   *
   * @returns `{ url, managed, answers, services }`; `services` is null when unmanaged or there is no stack.
   * @example
   * ```typescript
   * const { answers, services } = await container.feature('firecrawl').status()
   * ```
   */
  async status() {
    const answers = await this.answers()
    let services: { name: string; state: string }[] | null = null
    if (this.managed && await this.docker.checkDockerAvailability()) {
      const r = await this.compose(['ps', '--all', '--format', 'json'], 30_000)
      const list = r.exitCode === 0 ? parsePs(r.stdout) : []
      if (list.length) services = list
    }
    return { url: this.url, managed: this.managed, answers, services }
  }

  /**
   * Make sure Firecrawl renders, starting the managed stack when it does not.
   *
   * @returns The URL.
   * @example
   * ```typescript
   * const api = await container.feature('firecrawl').ensure()
   * ```
   */
  async ensure(): Promise<string> {
    // One check a minute is enough; webPages calls this before every render.
    if (Date.now() - this.okAt < 60_000) return this.url
    if (await this.answers()) return this.url
    if (!this.managed) throw new Error(`Firecrawl at ${this.url} (FIRECRAWL_URL) does not answer. It is not managed here; start it where it lives, or unset FIRECRAWL_URL to use the plugin's own stack.`)
    return this.start()
  }

  /**
   * Start the managed stack: pull missing images, `up -d`, then wait for a test render. Starts
   * Docker itself when its daemon is down. Safe when two processes call it at once.
   *
   * @returns The URL.
   * @example
   * ```typescript
   * await container.feature('firecrawl').start()
   * ```
   */
  async start(): Promise<string> {
    if (!this.managed) return this.ensure()
    if (await this.answers()) return this.url

    try {
      await this.docker.ensureDaemonRunning()
      if (await this.missingImages()) await this.must(['pull'], this.options.pullTimeout)
      await this.must(['up', '-d'], 300_000)
    } catch (err) {
      // Another process may have started the same stack a moment ago.
      if (await this.answers()) return this.url
      throw err
    }

    // The API's harness waits for its queues and browser; a cold start takes a minute or more.
    const deadline = Date.now() + this.options.startTimeout
    while (Date.now() < deadline) {
      if (await this.answers()) return this.url
      await new Promise((r) => setTimeout(r, 2000))
    }
    throw new Error(`Firecrawl (${this.options.project}) did not render on ${this.url} within ${Math.round(this.options.startTimeout / 1000)} s. See: docker compose -p ${this.options.project} logs api`)
  }

  /**
   * Take down the managed stack. The Postgres volume stays, so the next start is the same.
   *
   * @returns `{ stopped }`: false when there was no stack, or the URL is not managed here.
   * @example
   * ```typescript
   * await container.feature('firecrawl').stop()
   * ```
   */
  async stop(): Promise<{ stopped: boolean }> {
    if (!this.managed) return { stopped: false }
    if (!await this.docker.checkDockerAvailability()) return { stopped: false }
    const ps = await this.compose(['ps', '--all', '--format', 'json'], 30_000)
    if (!parsePs(ps.stdout).length) return { stopped: false }
    await this.must(['down'], 120_000)
    this.okAt = 0
    this.setState({ running: false })
    return { stopped: true }
  }

  /** True when an image the compose file names is not on this machine. */
  private async missingImages(): Promise<boolean> {
    const r = await this.must(['config', '--images'], 30_000)
    const proc = this.container.feature('proc')
    for (const image of r.stdout.split('\n').map((s) => s.trim()).filter(Boolean)) {
      const found = await proc.spawnAndCapture('docker', ['image', 'inspect', image])
      if (found.exitCode !== 0) return true
    }
    return false
  }

  /** `docker compose -p <project> -f <file> ...args`, killed after `timeout` ms. Failures are returned. */
  private async compose(args: string[], timeout: number): Promise<Run> {
    let child: any
    const timer = setTimeout(() => child?.kill?.('SIGTERM'), timeout)
    try {
      const r = await this.container.feature('proc').spawnAndCapture('docker', ['compose', '-p', this.options.project, '-f', this.composeFile, ...args], {
        // The compose file reads FIRECRAWL_PORT for the host port.
        environment: { ...process.env, FIRECRAWL_PORT: String(this.options.port) },
        onStart: (c: any) => { child = c },
      })
      return { stdout: r.stdout || '', stderr: r.stderr || '', exitCode: r.exitCode ?? 1 }
    } finally {
      clearTimeout(timer)
    }
  }

  /** compose(), but throws with stderr when it fails. */
  private async must(args: string[], timeout: number): Promise<Run> {
    const r = await this.compose(args, timeout)
    if (r.exitCode !== 0) throw new Error(`docker compose ${args.join(' ')} failed (${r.exitCode}): ${r.stderr.trim().slice(-800) || 'no output'}`)
    return r
  }
}

/**
 * POST a scrape to a Firecrawl API: `/v2/scrape`, else `/v1/scrape` when the API has no v2. Current
 * images dropped v1; older self-hosted ones may lack v2. Both take and answer the same shape.
 */
export async function postScrape(api: string, body: unknown, timeout: number): Promise<Response> {
  const init = () => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout) })
  const res = await fetch(`${api}/v2/scrape`, init())
  return res.status === 404 ? fetch(`${api}/v1/scrape`, init()) : res
}

/** `docker compose ps --format json` as name and state. Newer compose prints one object per line, older an array. */
export function parsePs(stdout: string): { name: string; state: string }[] {
  const text = stdout.trim()
  if (!text) return []
  let rows: any[] = []
  try {
    const j = JSON.parse(text)
    rows = Array.isArray(j) ? j : [j]
  } catch {
    rows = text.split('\n').map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  }
  return rows.map((r) => ({ name: String(r.Name ?? r.Service ?? ''), state: String(r.State ?? r.Status ?? '') })).filter((r) => r.name)
}

export default Firecrawl
