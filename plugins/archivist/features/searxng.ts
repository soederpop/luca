import { z } from 'zod'
import { Feature, FeatureStateSchema, FeatureOptionsSchema } from 'luca'

declare module 'luca' {
  interface AvailableFeatures {
    searxng: typeof Searxng
  }
}

// Defaults (engines and all) come from the image; this only changes what differs. The JSON format
// must be on, or webSearch gets 403. __SECRET__ is filled in once per machine.
const SETTINGS = `use_default_settings: true
general:
  instance_name: "archivist-search"
search:
  safe_search: 0
  formats:
    - html
    - json
server:
  secret_key: "__SECRET__"
  limiter: false
  image_proxy: false
  method: "GET"
outgoing:
  request_timeout: 6.0
  max_request_timeout: 15.0
`

export const SearxngStateSchema = FeatureStateSchema.extend({
  running: z.boolean().default(false).describe('Whether the last check found SearXNG answering'),
})
export const SearxngOptionsSchema = FeatureOptionsSchema.extend({
  url: z.string().optional().describe('A SearXNG to use instead of the managed container. Default: SEARXNG_URL. When set, nothing is started or stopped'),
  port: z.number().int().default(Number(process.env.SEARXNG_PORT) || 8888).describe('The host port of the managed container, on 127.0.0.1 only (SEARXNG_PORT)'),
  containerName: z.string().default('archivist-searxng').describe('The managed container name'),
  image: z.string().default('searxng/searxng:latest').describe('The SearXNG image'),
  configDir: z.string().optional().describe('Where settings.yml and its secret live. Default ~/.config/archivist-searxng'),
  startTimeout: z.number().int().default(60_000).describe('How long start() waits for the first answer, in ms'),
})
export type SearxngOptions = z.infer<typeof SearxngOptionsSchema>

/**
 * The SearXNG that webSearch needs. With SEARXNG_URL set it only checks that one. Otherwise it
 * manages a Docker container (`archivist-searxng` on 127.0.0.1:8888): `ensure()` starts it when
 * nothing answers, `stop()` stops and removes it. Anything already answering on the URL is used as it
 * is, so an older container on the same port (one you already run) is never replaced.
 *
 * @example
 * ```typescript
 * const sx = container.feature('searxng')
 * const url = await sx.ensure()
 * console.log(await sx.status())
 * await sx.stop()
 * ```
 */
export class Searxng extends Feature<z.infer<typeof SearxngStateSchema>, SearxngOptions> {
  static override shortcut = 'features.searxng' as const
  static override stability = 'experimental' as const
  static override stateSchema = SearxngStateSchema
  static override optionsSchema = SearxngOptionsSchema
  static override description = 'Starts, stops and checks the SearXNG Docker container webSearch uses, unless SEARXNG_URL names one'
  static { Feature.register(this, 'searxng') }

  private okAt = 0

  /** The SearXNG webSearch talks to. */
  get url(): string {
    return (this.options.url || process.env.SEARXNG_URL || `http://127.0.0.1:${this.options.port}`).replace(/\/+$/, '')
  }

  /** False when SEARXNG_URL (or the url option) names an instance this feature must not touch. */
  get managed(): boolean {
    return !(this.options.url || process.env.SEARXNG_URL)
  }

  get configDir(): string {
    return this.options.configDir || this.container.paths.resolve(this.container.os.homedir, '.config', 'archivist-searxng')
  }

  get docker() {
    return this.container.feature('docker')
  }

  /**
   * Whether SearXNG answers a JSON search.
   *
   * @returns true when it does.
   */
  async answers(timeout = 5000): Promise<boolean> {
    try {
      const res = await fetch(`${this.url}/search?q=test&format=json`, { signal: AbortSignal.timeout(timeout) })
      const ok = res.ok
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
   * The URL, whether it is managed here, whether it answers, and the managed container's Docker status.
   *
   * @returns `{ url, managed, answers, container }`; `container` is null when unmanaged or absent.
   */
  async status() {
    const answers = await this.answers()
    let container: { name: string; status: string } | null = null
    if (this.managed && await this.docker.checkDockerAvailability()) {
      const found = (await this.docker.listContainers({ all: true })).find((c) => c.name === this.options.containerName)
      if (found) container = { name: found.name, status: found.status }
    }
    return { url: this.url, managed: this.managed, answers, container }
  }

  /**
   * Make sure SearXNG answers, starting the managed container when it does not.
   *
   * @returns The URL.
   */
  async ensure(): Promise<string> {
    // One check a minute is enough; webSearch calls this before every search.
    if (Date.now() - this.okAt < 60_000) return this.url
    if (await this.answers()) return this.url
    if (!this.managed) throw new Error(`SearXNG at ${this.url} (SEARXNG_URL) does not answer. It is not managed here; start it where it lives, or unset SEARXNG_URL to use the plugin's own container.`)
    return this.start()
  }

  /**
   * Start the managed container: start it again when it exists, else write settings.yml and run the
   * image. Waits for the first answer. Starts Docker itself when its daemon is down.
   *
   * @returns The URL.
   */
  async start(): Promise<string> {
    if (!this.managed) return this.ensure()
    if (await this.answers()) return this.url

    await this.docker.ensureDaemonRunning()
    this.writeSettings()

    const existing = (await this.docker.listContainers({ all: true })).find((c) => c.name === this.options.containerName)
    if (existing) {
      await this.docker.startContainer(this.options.containerName)
    } else {
      await this.docker.runContainer(this.options.image, {
        name: this.options.containerName,
        detach: true,
        restart: 'unless-stopped',
        ports: [`127.0.0.1:${this.options.port}:8080`],
        volumes: [`${this.configDir}:/etc/searxng:rw`],
      })
    }

    // The first start pulls the image and builds the engine list; that takes a while.
    const deadline = Date.now() + this.options.startTimeout
    while (Date.now() < deadline) {
      if (await this.answers()) return this.url
      await new Promise((r) => setTimeout(r, 1000))
    }
    throw new Error(`SearXNG (${this.options.containerName}) did not answer on ${this.url} within ${Math.round(this.options.startTimeout / 1000)} s. See: docker logs ${this.options.containerName}`)
  }

  /**
   * Stop and remove the managed container. settings.yml and its secret stay, so the next start is the same.
   *
   * @returns `{ stopped }`: false when there was no container, or the URL is not managed here.
   */
  async stop(): Promise<{ stopped: boolean }> {
    if (!this.managed) return { stopped: false }
    if (!await this.docker.checkDockerAvailability()) return { stopped: false }
    const existing = (await this.docker.listContainers({ all: true })).find((c) => c.name === this.options.containerName)
    if (!existing) return { stopped: false }
    await this.docker.removeContainer(this.options.containerName, { force: true })
    this.okAt = 0
    this.setState({ running: false })
    return { stopped: true }
  }

  /** Write settings.yml into the config dir, with a secret made once and kept beside it. */
  writeSettings() {
    const fs = this.container.feature('fs')
    const dir = this.configDir
    fs.ensureFolder(dir)
    const secretFile = this.container.paths.resolve(dir, '.secret')
    if (!fs.exists(secretFile)) fs.writeFile(secretFile, this.container.utils.uuid().replace(/-/g, '') + this.container.utils.uuid().replace(/-/g, ''), { mode: 0o600 })
    const secret = String(fs.readFile(secretFile)).trim()
    fs.writeFile(this.container.paths.resolve(dir, 'settings.yml'), SETTINGS.replace('__SECRET__', secret))
  }
}

export default Searxng
