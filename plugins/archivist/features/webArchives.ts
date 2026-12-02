import { z } from 'zod'
import { Feature, FeatureStateSchema, FeatureOptionsSchema } from 'luca'
import {
  ARCHIVES, ARCHIVE_IDS, CC_INDEX, arquivoSearchUrl, parseArquivoSearch, parseCcLines, parseCdxLines, parseCollinfo,
  parseLinkTimemap, parseWarcRecord, pickCrawls, pywbCdxUrl,
  type ArchiveId, type CcCapture, type CdxArgs, type Crawl, type Memento,
} from '../lib/web-archives.ts'
import { capturePath, extractLinks, htmlText } from '../lib/internet-archive.ts'
import { groupLinks } from '../lib/web-pages.ts'

declare module 'luca' {
  interface AvailableFeatures {
    webArchives: typeof WebArchives
  }
}

export const WebArchivesStateSchema = FeatureStateSchema.extend({})
export const WebArchivesOptionsSchema = FeatureOptionsSchema.extend({
  outDir: z.string().default('media/internet-archive').describe('Saved files go to <outDir>/<archive>/<host>/<path>'),
  userAgent: z.string().default('luca-web-archives/1.0 (research client)').describe('The User-Agent sent. Generic on purpose'),
  /** Least milliseconds between two requests to one host, in this process. Common Crawl asks for gentle use. */
  spacing: z.number().default(1200).describe('Least milliseconds between two requests to one archive host'),
})
export type WebArchivesOptions = z.infer<typeof WebArchivesOptionsSchema>

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

const matchType = z.enum(['exact', 'prefix', 'host', 'domain']).optional().describe('exact (that URL), prefix (everything under the path), host, domain (with subdomains). Default exact, or prefix when the URL ends in *')
const from = z.string().optional().describe('Start of the period: 2016, 2016-03, 2016-03-15')
const to = z.string().optional().describe('End of the period, inclusive')
const mimetypes = z.array(z.string()).optional().describe('Mimetypes to keep: image/jpeg, image/* (a family), !text/html. Default all')

const BRIEF = `## Other web archives

The Wayback Machine is the biggest archive, not the only one. When it has nothing, ask these:
- \`otherArchiveCaptures\` asks Arquivo.pt, the UK Web Archive and Archive-It at once for captures of a URL (Arquivo.pt and the UK Web Archive take prefix and domain queries too; Archive-It only one exact URL). Each capture has \`view\` and \`raw\`; \`archiveRead\` reads one, \`archiveSave\` saves its bytes.
- \`commonCrawlCaptures\` searches Common Crawl's index (a crawl of billions of pages about every month since 2013, newest first; pick \`crawls\` or a period, a few crawls a call). Mostly pages, but pictures linked straight from them are often there. \`commonCrawlSave\` fetches a capture's bytes out of the crawl's WARC file.
- \`arquivoTextSearch\` is a full-text search over Arquivo.pt's archived pages: the only way to find an archived page by words it contained (a hash, a name) rather than by its URL.
- Not reachable from here: archive.today (archive.ph, it shows bots a check page) and the Memento TimeTravel aggregator (gone). Give the user the link https://archive.ph/<url> to look themselves.`

/**
 * Web archives other than the Wayback Machine, for assistants: captures from Arquivo.pt, the UK Web
 * Archive and Archive-It (Memento TimeMaps and pywb CDX), Common Crawl's per-crawl index and the
 * bytes of its captures (a byte range of a WARC file), and Arquivo.pt's full-text search. Rules are
 * pure in `lib/web-archives.ts`.
 *
 * @example
 * ```typescript
 * const arch = container.feature('webArchives')
 * const other = await arch.otherArchiveCaptures({ url: 'paulgraham.com/articles.html' })
 * const cc = await arch.commonCrawlCaptures({ url: 'static.wixstatic.com/media/323e69_*', from: '2019', to: '2021' })
 * await arch.commonCrawlSave({ capture: cc.captures[0] })
 * const words = await arch.arquivoTextSearch({ query: '"paul graham"' })
 * ```
 */
export class WebArchives extends Feature<z.infer<typeof WebArchivesStateSchema>, WebArchivesOptions> {
  static override shortcut = 'features.webArchives' as const
  static override stability = 'experimental' as const
  static override stateSchema = WebArchivesStateSchema
  static override optionsSchema = WebArchivesOptionsSchema
  static override description = 'Web archives beside the Wayback Machine: Arquivo.pt, UK Web Archive, Archive-It captures, Common Crawl index and WARC bytes, Arquivo.pt full-text search'
  static { Feature.register(this, 'webArchives') }

  static override tools = {
    otherArchiveCaptures: {
      description: 'Captures of a URL (or a prefix/domain, where the archive allows) in Arquivo.pt, the UK Web Archive and Archive-It, asked at once: per archive the count, first and last, and the captures (time, URL, type, status, view and raw links), or why it could not answer.',
      schema: z.object({
        url: z.string().min(1).describe('A URL, or a path ending in * for everything under it'),
        matchType, from, to, mimetypes,
        archives: z.array(z.enum(ARCHIVE_IDS as [ArchiveId, ...ArchiveId[]])).optional().describe('Only these: arquivo, ukwa, archive-it. Default all'),
        limit: z.number().int().min(1).max(1000).optional().describe('Most captures per archive. Default 100'),
      }),
    },
    archiveRead: {
      description: 'Read one capture from Arquivo.pt, the UK Web Archive or Archive-It by its view or raw link: title, text and links of a page, or a text file\'s text; for anything else type and size.',
      schema: z.object({
        capture: z.string().min(1).describe('The capture\'s view or raw link'),
        maxChars: z.number().int().min(200).max(60000).optional().describe('Most characters of text. Default 8000'),
      }),
    },
    archiveSave: {
      description: 'Save one capture\'s original bytes from Arquivo.pt, the UK Web Archive or Archive-It into media/internet-archive/<archive>/<host>/<path>.',
      schema: z.object({ capture: z.string().min(1).describe('The capture\'s view or raw link') }),
    },
    commonCrawlCaptures: {
      description: 'Search Common Crawl\'s index for captures of a URL, a prefix or a domain, crawl by crawl (newest first). Each capture names its crawl, time, URL, type, status, digest and where its bytes are; commonCrawlSave fetches them. Also answers which crawls were asked and which had nothing.',
      schema: z.object({
        url: z.string().min(1).describe('A URL, a path ending in * (prefix), or *.example.com (domain)'),
        matchType, from, to, mimetypes,
        crawls: z.array(z.string()).optional().describe('Crawl ids (CC-MAIN-2021-04 or 2021-04). Default the newest crawls in the period'),
        maxCrawls: z.number().int().min(1).max(20).optional().describe('How many crawls to ask when none are named. Default 6 (each takes a few seconds)'),
        limit: z.number().int().min(1).max(1000).optional().describe('Most captures per crawl. Default 50'),
      }),
    },
    commonCrawlSave: {
      description: 'Fetch one Common Crawl capture\'s bytes out of its WARC file and save the file as served into media/internet-archive/commoncrawl/<host>/<path>. Gives back the path, type, size and HTTP status; a page also gets its title and the start of its text.',
      schema: z.object({
        capture: z.object({ filename: z.string(), offset: z.number(), length: z.number(), url: z.string(), timestamp: z.string().optional() }).passthrough().describe('A capture exactly as commonCrawlCaptures gave it'),
      }),
    },
    listCommonCrawls: {
      description: 'Every Common Crawl crawl: id, name and the dates it covers, newest first.',
      schema: z.object({}),
    },
    arquivoTextSearch: {
      description: 'Full-text search of the pages Arquivo.pt archived: title, original URL, time, snippet, view and raw links. "Quotes" for an exact phrase; filter by site, type (pdf, html...) and period.',
      schema: z.object({
        query: z.string().min(1),
        site: z.string().optional().describe('Only this site (example.com)'),
        type: z.string().optional().describe('Only this file type: html, pdf, doc, ...'),
        from, to,
        limit: z.number().int().min(1).max(500).optional().describe('Results. Default 50'),
        offset: z.number().int().min(0).optional().describe('Skip this many (the next page)'),
      }),
    },
  }

  private last = new Map<string, number>()

  /** One paced GET, retried once on 503/504/network errors after a pause. */
  private async get(url: string, init: RequestInit = {}, timeout = 60_000): Promise<Response> {
    const host = new URL(url).host
    for (let attempt = 0; ; attempt++) {
      const wait = (this.last.get(host) ?? 0) + this.options.spacing - Date.now()
      if (wait > 0) await sleep(wait)
      this.last.set(host, Date.now())
      try {
        const res = await fetch(url, { ...init, headers: { 'user-agent': this.options.userAgent, ...(init.headers ?? {}) }, redirect: 'follow', signal: AbortSignal.timeout(timeout) })
        if ((res.status === 503 || res.status === 504 || res.status === 429) && attempt === 0) { await sleep(res.status === 429 ? 30_000 : 6_000); continue }
        return res
      } catch (err) {
        if (attempt === 0) { await sleep(4_000); continue }
        throw err
      }
    }
  }

  private rel(...parts: string[]) {
    return [this.options.outDir.replace(/\/+$/, ''), ...parts].join('/')
  }

  /**
   * Captures of a URL in Arquivo.pt, the UK Web Archive and Archive-It, asked at once. Prefix and
   * domain queries go to the CDX indexes (Arquivo.pt, UKWA); Archive-It answers exact URLs only.
   *
   * @param args `url`, `matchType`, `from`, `to`, `mimetypes`, `archives`, `limit` (per archive, default 100).
   * @returns `{ url, archives: { <id>: { name, count, first, last, captures } | { name, error } | { name, skipped } } }`.
   * @example
   * ```typescript
   * const r = await container.feature('webArchives').otherArchiveCaptures({ url: 'bbc.co.uk/news*', from: '2008', to: '2009', archives: ['ukwa', 'arquivo'] })
   * ```
   */
  async otherArchiveCaptures(args: CdxArgs & { archives?: ArchiveId[]; limit?: number }) {
    let url = args.url.trim()
    let mt = args.matchType
    if (url.endsWith('*')) { url = url.slice(0, -1); mt ??= 'prefix' }
    if (url.startsWith('*.')) { url = url.slice(2); mt ??= 'domain' }
    const limit = args.limit ?? 100
    const want = args.archives?.length ? args.archives : ARCHIVE_IDS
    const out: Record<string, any> = {}
    await Promise.all(want.map(async (id) => {
      const def = ARCHIVES[id]
      try {
        let caps: Memento[]
        if (def.cdx) {
          const res = await this.get(pywbCdxUrl(def.cdx, { ...args, url, matchType: mt, limit }))
          if (res.status === 404) caps = []
          else if (!res.ok) throw new Error(`answered ${res.status}`)
          else caps = parseCdxLines(await res.text(), id)
        } else {
          if (mt && mt !== 'exact') { out[id] = { name: def.name, skipped: 'Takes one exact URL only' }; return }
          const full = /^[a-z]+:\/\//i.test(url) ? url : `http://${url}`
          const res = await this.get(def.timemap + full)
          if (res.status === 404) caps = []
          else if (!res.ok) throw new Error(`answered ${res.status}`)
          else {
            const text = await res.text()
            if (/^\s*</.test(text) && !/rel="/.test(text.slice(0, 2000))) throw new Error('answered a web page, not a TimeMap')
            caps = parseLinkTimemap(text, id).mementos
            const f = args.from?.replace(/\D/g, '')
            const t = args.to?.replace(/\D/g, '')
            caps = caps.filter((c) => (!f || c.timestamp >= f) && (!t || c.timestamp.slice(0, t.length) <= t)).slice(0, limit)
          }
        }
        out[id] = { name: def.name, count: caps.length, more: caps.length >= limit, first: caps[0]?.at ?? null, last: caps[caps.length - 1]?.at ?? null, captures: caps.map(trim) }
      } catch (err: any) {
        out[id] = { name: def.name, error: err?.message || String(err) }
      }
    }))
    return { url, matchType: mt ?? 'exact', archives: out }
  }

  /** A view or raw link of one of the Memento archives as its archive, timestamp, URL and raw link. */
  private resolveCapture(link: string): { archive: ArchiveId; timestamp: string; url: string; raw: string } {
    for (const def of Object.values(ARCHIVES)) {
      if (!link.startsWith(def.replay + '/')) continue
      const m = link.slice(def.replay.length + 1).match(/^(\d{4,14})(?:[a-z]{2}_)?\/(.+)$/)
      if (m) return { archive: def.id, timestamp: m[1], url: m[2], raw: `${def.replay}/${m[1]}id_/${m[2]}` }
    }
    throw new Error('Give a view or raw link from otherArchiveCaptures (Arquivo.pt, UK Web Archive or Archive-It)')
  }

  /**
   * Read one capture of Arquivo.pt, the UK Web Archive or Archive-It.
   *
   * @param args `capture` (view or raw link), `maxChars` (default 8000).
   * @returns `{ archive, url, timestamp, status, mimetype, bytes, title?, text?, cut?, links? }`.
   * @example
   * ```typescript
   * const page = await container.feature('webArchives').archiveRead({ capture: 'https://arquivo.pt/wayback/20080215022832/http://www.bbc.co.uk/' })
   * ```
   */
  async archiveRead(args: { capture: string; maxChars?: number }) {
    const c = this.resolveCapture(args.capture)
    const res = await this.get(c.raw)
    const mimetype = (res.headers.get('content-type') || '').split(';')[0].trim()
    const buf = new Uint8Array(await res.arrayBuffer())
    const base = { archive: c.archive, url: c.url, timestamp: c.timestamp, status: res.status, mimetype, bytes: buf.length }
    const max = args.maxChars ?? 8000
    if (/html|xml/.test(mimetype)) {
      const html = new TextDecoder().decode(buf)
      const { title, text } = htmlText(html)
      return { ...base, title, text: text.slice(0, max), cut: text.length > max, links: groupLinks(extractLinks(html, c.url)) }
    }
    if (/^text\/|json|csv/.test(mimetype)) {
      const text = new TextDecoder().decode(buf)
      return { ...base, text: text.slice(0, max), cut: text.length > max }
    }
    return { ...base, note: 'Not text. archiveSave writes it to disk.' }
  }

  /**
   * Save one capture's original bytes from Arquivo.pt, the UK Web Archive or Archive-It.
   *
   * @param args `capture` (view or raw link).
   * @returns `{ saved: true, path, archive, url, timestamp, mimetype, bytes }`, or `{ saved: false, status }`.
   * @example
   * ```typescript
   * await container.feature('webArchives').archiveSave({ capture: 'https://arquivo.pt/wayback/20080215022832id_/http://www.bbc.co.uk/' })
   * ```
   */
  async archiveSave(args: { capture: string }) {
    const c = this.resolveCapture(args.capture)
    const res = await this.get(c.raw, {}, 180_000)
    if (!res.ok) return { saved: false, archive: c.archive, url: c.url, status: res.status }
    const mimetype = (res.headers.get('content-type') || '').split(';')[0].trim()
    const rel = this.rel(c.archive, capturePath(c.url, { mimetype, timestamp: c.timestamp, stamp: true }))
    const bytes = await this.writeStream(rel, res)
    return { saved: true, path: rel, archive: c.archive, url: c.url, timestamp: c.timestamp, mimetype, bytes }
  }

  private async writeStream(rel: string, body: Response | Uint8Array): Promise<number> {
    const to = this.container.paths.resolve(rel)
    const fs = this.container.feature('fs')
    fs.mkdirp(to.replace(/\/[^/]*$/, ''))
    const part = `${to}.part`
    const bytes = await Bun.write(part, body as any)
    if (fs.exists(to)) await fs.rm(to)
    await fs.moveAsync(part, to)
    return bytes
  }

  private crawls: { at: number; list: Crawl[] } | null = null

  /**
   * Every Common Crawl crawl, newest first (kept in memory for an hour).
   *
   * @returns `[{ id, name, cdx, from, to }]`.
   * @example
   * ```typescript
   * const [newest] = await container.feature('webArchives').listCommonCrawls()
   * ```
   */
  async listCommonCrawls(): Promise<Crawl[]> {
    if (this.crawls && Date.now() - this.crawls.at < 3600_000) return this.crawls.list
    const res = await this.get(`${CC_INDEX}/collinfo.json`)
    if (!res.ok) throw new Error(`Common Crawl's index list answered ${res.status}`)
    const list = parseCollinfo(await res.json())
    this.crawls = { at: Date.now(), list }
    return list
  }

  /**
   * Captures of a URL, a prefix or a domain in Common Crawl, crawl by crawl, newest first.
   *
   * @param args `url`, `matchType`, `from`, `to`, `mimetypes`, `crawls` or `maxCrawls` (default 6), `limit` per crawl (default 50).
   * @returns `{ url, matchType, asked: [crawl ids], empty: [crawl ids], failed: [{ crawl, error }], count, captures }`.
   * @example
   * ```typescript
   * const r = await container.feature('webArchives').commonCrawlCaptures({ url: 'static.wixstatic.com/media/323e69_*', mimetypes: ['image/*'], from: '2018', to: '2022' })
   * ```
   */
  async commonCrawlCaptures(args: CdxArgs & { crawls?: string[]; maxCrawls?: number }) {
    let url = args.url.trim().replace(/^https?:\/\//i, '')
    let mt = args.matchType
    if (url.endsWith('*')) { url = url.slice(0, -1); mt ??= 'prefix' }
    if (url.startsWith('*.')) { url = url.slice(2); mt ??= 'domain' }
    const crawls = pickCrawls(await this.listCommonCrawls(), { crawls: args.crawls, from: args.from, to: args.to, max: args.maxCrawls })
    if (!crawls.length) return { url, matchType: mt ?? 'exact', asked: [], note: 'No crawl matches those names or that period. listCommonCrawls lists them.' }
    const captures: CcCapture[] = []
    const empty: string[] = []
    const failed: { crawl: string; error: string }[] = []
    // One crawl at a time: the index server is shared and slow under load.
    for (const c of crawls) {
      try {
        const res = await this.get(pywbCdxUrl(c.cdx, { url, matchType: mt, limit: args.limit ?? 50, mimetypes: args.mimetypes, status: args.status }))
        if (res.status === 404) { empty.push(c.id); continue }
        if (!res.ok) { failed.push({ crawl: c.id, error: `answered ${res.status}` }); continue }
        const got = parseCcLines(await res.text(), c.id)
        if (!got.length) empty.push(c.id)
        captures.push(...got)
      } catch (err: any) {
        failed.push({ crawl: c.id, error: err?.message || String(err) })
      }
    }
    return {
      url, matchType: mt ?? 'exact',
      asked: crawls.map((c) => c.id), empty, failed,
      count: captures.length,
      captures: captures.map((c) => ({ crawl: c.crawl, at: c.at, timestamp: c.timestamp, url: c.url, mimetype: c.mimetype, status: c.status, digest: c.digest, filename: c.filename, offset: c.offset, length: c.length })),
    }
  }

  /**
   * Fetch one Common Crawl capture out of its WARC file (a byte range, gunzipped) and save the body.
   *
   * @param args `capture` as `commonCrawlCaptures` gave it (filename, offset, length, url).
   * @returns `{ saved: true, path, url, crawl, status, mimetype, bytes, title?, text? }`.
   * @example
   * ```typescript
   * const arch = container.feature('webArchives')
   * const { captures } = await arch.commonCrawlCaptures({ url: 'paulgraham.com/articles.html', maxCrawls: 1 })
   * await arch.commonCrawlSave({ capture: captures[0] })
   * ```
   */
  async commonCrawlSave(args: { capture: { filename: string; offset: number; length: number; url: string; timestamp?: string; crawl?: string } }) {
    const c = args.capture
    const res = await this.get(`https://data.commoncrawl.org/${c.filename}`, { headers: { range: `bytes=${c.offset}-${c.offset + c.length - 1}` } }, 120_000)
    if (res.status !== 206 && res.status !== 200) return { saved: false, url: c.url, status: res.status }
    const gz = new Uint8Array(await res.arrayBuffer())
    const rec = parseWarcRecord(Bun.gunzipSync(gz))
    const mimetype = (rec.http['content-type'] || rec.warc['warc-identified-payload-type'] || '').split(';')[0].trim()
    const ts = c.timestamp ?? rec.warc['warc-date']?.replace(/\D/g, '').slice(0, 14)
    const rel = this.rel('commoncrawl', capturePath(c.url, { mimetype, timestamp: ts, stamp: true }))
    const bytes = await this.writeStream(rel, rec.body)
    const out: Record<string, any> = { saved: true, path: rel, url: c.url, crawl: c.crawl ?? null, at: rec.warc['warc-date'] ?? null, status: rec.status, mimetype, bytes }
    if (/html/.test(mimetype)) {
      const { title, text } = htmlText(new TextDecoder().decode(rec.body))
      out.title = title
      out.text = text.slice(0, 1500)
    }
    if (rec.http['x-crawler-content-encoding'] && !rec.http['content-encoding']) out.note = 'Common Crawl stored the body decoded; the file is the plain bytes.'
    return out
  }

  /**
   * Full-text search over Arquivo.pt's archived pages.
   *
   * @param args `query`, `site`, `type`, `from`, `to`, `limit` (default 50), `offset`.
   * @returns `{ estimated, next, results: [{ title, url, at, timestamp, mimetype, snippet, view, raw }] }`.
   * @example
   * ```typescript
   * const r = await container.feature('webArchives').arquivoTextSearch({ query: '"paul graham" essays', from: '2005', to: '2010' })
   * ```
   */
  async arquivoTextSearch(args: { query: string; site?: string; type?: string; from?: string; to?: string; limit?: number; offset?: number }) {
    const res = await this.get(arquivoSearchUrl(args))
    if (!res.ok) throw new Error(`Arquivo.pt search answered ${res.status}`)
    return parseArquivoSearch(await res.json())
  }

  /**
   * Adds the other-archives brief to the system prompt of an assistant that takes these tools.
   *
   * @param consumer The assistant taking the tools.
   * @example
   * ```typescript
   * assistant.use(container.feature('webArchives'))
   * ```
   */
  override setupToolsConsumer(consumer: any) {
    if (typeof consumer.addSystemPromptExtension === 'function') consumer.addSystemPromptExtension('webArchives', BRIEF)
  }
}

function trim(m: Memento) {
  const o: Record<string, any> = { at: m.at, timestamp: m.timestamp, url: m.url }
  if (m.mimetype) o.mimetype = m.mimetype
  if (m.status != null) o.status = m.status
  if (m.bytes != null) o.bytes = m.bytes
  o.view = m.view
  o.raw = m.raw
  return o
}

export default WebArchives
