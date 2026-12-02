import { z } from 'zod'
import { Feature, FeatureStateSchema, FeatureOptionsSchema } from 'luca'
import { describeFetchError } from '../lib/web-search.ts'
import { capturePath, extractLinks, htmlText } from '../lib/internet-archive.ts'
import { bodyKind, groupLinks, looksLikeBotCheck, mimeOf, pageUrl, readScrape, scrapeBody } from '../lib/web-pages.ts'
// Registers the firecrawl feature even when this file is loaded on its own (assistants/hooks.ts).
import { postScrape } from './firecrawl.ts'

declare module 'luca' {
  interface AvailableFeatures {
    webPages: typeof WebPages
  }
}

export const WebPagesStateSchema = FeatureStateSchema.extend({})
export const WebPagesOptionsSchema = FeatureOptionsSchema.extend({
  firecrawlUrl: z.string().optional().describe('A Firecrawl API for pages that need a browser to render (readWebPage render: true). Default: FIRECRAWL_URL, else the firecrawl feature starts its own stack on 127.0.0.1:8420 the first time a render needs it'),
  outDir: z.string().default('media/internet-archive/web').describe('Where saveWebFile writes, relative to the project'),
  userAgent: z.string().default('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36').describe('The User-Agent for live fetches'),
})
export type WebPagesOptions = z.infer<typeof WebPagesOptionsSchema>

const BRIEF = `## Live pages

- \`readWebPage\` reads one live page (text and links by kind); \`render: true\` for a page a script builds or that refuses a plain fetch. A plain read that gets a bot check says so. The first render on a machine can take a few minutes while the renderer starts; later ones take seconds.
- \`saveWebFile\` writes one live file (a picture, a PDF, a page) to media/internet-archive/web/<host>/<path>.`

/**
 * Live web pages for assistants: read one page as title, text and links by kind (Firecrawl renders
 * pages a script builds), and save one live file to disk. Needs no search engine. Rules are pure in
 * `lib/web-pages.ts`.
 *
 * @example
 * ```typescript
 * const pages = container.feature('webPages')
 * const page = await pages.readWebPage({ url: 'https://example.com/forum/thread/12', maxChars: 4000 })
 * const app = await pages.readWebPage({ url: 'https://example.com/app', render: true })
 * await pages.saveWebFile({ url: 'https://example.com/report.pdf' })
 * ```
 */
export class WebPages extends Feature<z.infer<typeof WebPagesStateSchema>, WebPagesOptions> {
  static override shortcut = 'features.webPages' as const
  static override stability = 'experimental' as const
  static override stateSchema = WebPagesStateSchema
  static override optionsSchema = WebPagesOptionsSchema
  static override description = 'Live web pages for assistants: read one page as text and links (Firecrawl for pages a script builds) and save one live file'
  static { Feature.register(this, 'webPages') }

  static override tools = {
    readWebPage: {
      description: 'Read one live web page: title, text (cut to maxChars) and links by kind (pages, files, images, media). For a text file its text; for anything else its type and size (saveWebFile writes it).',
      schema: z.object({
        url: z.string().min(1).describe('The page'),
        maxChars: z.number().int().min(200).max(60000).optional().describe('Most characters of text. Default 8000'),
        links: z.boolean().optional().describe('Give back the links too. Default true'),
        render: z.boolean().optional().describe('Render it in a browser first (Firecrawl), for pages a script builds or that refuse plain fetches. Slower. Default false'),
      }),
    },
    saveWebFile: {
      description: 'Save one live file (a picture, a PDF, a page) into media/internet-archive/web/<host>/<path>. Answers the path, type, size and whether the server had it.',
      schema: z.object({ url: z.string().min(1).describe('The file') }),
    },
  }

  private async get(url: string, timeout = 30_000) {
    return fetch(url, { headers: { 'user-agent': this.options.userAgent, accept: '*/*' }, redirect: 'follow', signal: AbortSignal.timeout(timeout) })
  }

  /**
   * Read one live page as text and links; `render: true` has Firecrawl render it in a browser first.
   *
   * @param args `url`, `maxChars` (default 8000), `links` (default true), `render`.
   * @returns `{ url, finalUrl, status, mimetype, bytes, title?, text?, cut?, links?, note? }`, or `{ url, error }`.
   * @example
   * ```typescript
   * const page = await container.feature('webPages').readWebPage({ url: 'https://example.com/forum/thread/12', maxChars: 4000 })
   * console.log(page.title, page.links.counts)
   * ```
   */
  async readWebPage(args: { url: string; maxChars?: number; links?: boolean; render?: boolean }) {
    const url = pageUrl(args.url)
    const max = args.maxChars ?? 8000
    const links = args.links !== false
    if (args.render) return this.rendered(url, max, links)

    let res: Response
    try { res = await this.get(url) } catch (err: any) { return { url, error: describeFetchError(err, url) } }
    const mimetype = mimeOf(res.headers.get('content-type'))
    const buf = new Uint8Array(await res.arrayBuffer())
    const base = { url, finalUrl: res.url || url, status: res.status, mimetype, bytes: buf.length }
    const kind = bodyKind(mimetype, new TextDecoder().decode(buf.subarray(0, 200)))

    if (kind === 'html') {
      const html = new TextDecoder().decode(buf)
      const { title, text } = htmlText(html)
      const out: Record<string, any> = { ...base, title, text: text.slice(0, max), cut: text.length > max }
      if (looksLikeBotCheck(html, text.length)) out.note = 'This looks like a bot check. Try render: true; if that fails too the page needs a person.'
      if (links) out.links = groupLinks(extractLinks(html, base.finalUrl))
      return out
    }
    if (kind === 'text') {
      const text = new TextDecoder().decode(buf)
      return { ...base, text: text.slice(0, max), cut: text.length > max }
    }
    return { ...base, note: 'Not text. saveWebFile writes it to disk.' }
  }

  /** The Firecrawl to render with: the firecrawlUrl option as given, else the firecrawl feature's, started when it does not render. */
  async firecrawl(): Promise<string> {
    if (this.options.firecrawlUrl) return this.options.firecrawlUrl.replace(/\/+$/, '')
    return this.container.feature('firecrawl').ensure()
  }

  private async rendered(url: string, maxChars: number, links: boolean) {
    // Only renders reach this, so a plain read never starts Docker.
    let api: string
    try { api = await this.firecrawl() } catch (err: any) { return { url, error: `The renderer did not start: ${err?.message || err}` } }
    let res: Response
    try {
      res = await postScrape(api, scrapeBody(url, links), 90_000)
    } catch (err: any) {
      return { url, error: `The renderer (Firecrawl at ${api}) did not answer: ${describeFetchError(err, api)}.` }
    }
    return readScrape(await res.json().catch(() => null), url, { maxChars, links, status: res.status })
  }

  /**
   * Save one live file into `<outDir>/<host>/<path>`.
   *
   * @param args `url`.
   * @returns `{ saved: true, path, url, finalUrl, mimetype, bytes }`, or `{ saved: false, url, status | error }`.
   * @example
   * ```typescript
   * await container.feature('webPages').saveWebFile({ url: 'https://static.wixstatic.com/media/323e69_d53d...~mv2.jpg' })
   * ```
   */
  async saveWebFile(args: { url: string }) {
    const url = pageUrl(args.url)
    let res: Response
    try { res = await this.get(url, 120_000) } catch (err: any) { return { saved: false, url, error: describeFetchError(err, url) } }
    if (!res.ok) return { saved: false, url, status: res.status }
    const mimetype = mimeOf(res.headers.get('content-type'))
    const rel = [this.options.outDir.replace(/\/+$/, ''), capturePath(res.url || url, { mimetype })].join('/')
    const to = this.container.paths.resolve(rel)
    const fs = this.container.feature('fs')
    fs.mkdirp(to.replace(/\/[^/]*$/, ''))
    // Written beside the target first, so a cut-off download never looks like a saved file.
    const part = `${to}.part`
    const bytes = await Bun.write(part, res)
    if (fs.exists(to)) await fs.rm(to)
    await fs.moveAsync(part, to)
    return { saved: true, path: rel, url, finalUrl: res.url || url, mimetype, bytes }
  }

  /**
   * Adds the live-pages brief to the system prompt of an assistant that takes these tools.
   *
   * @param consumer The assistant taking the tools.
   * @example
   * ```typescript
   * assistant.use(container.feature('webPages'))
   * ```
   */
  override setupToolsConsumer(consumer: any) {
    if (typeof consumer.addSystemPromptExtension === 'function') consumer.addSystemPromptExtension('webPages', BRIEF)
  }
}

export default WebPages
