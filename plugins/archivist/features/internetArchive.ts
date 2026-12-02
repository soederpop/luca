import { z } from 'zod'
import { Feature, FeatureStateSchema, FeatureOptionsSchema } from 'luca'
import {
  COLLAPSES, MATCH_TYPES, PACE, capturePath, normalizeTarget, extractLinks, htmlText, itemFileUrl, parseWaybackLink, rawUrl, runName, summarize,
  type Capture, type CdxQuery, type MatchType,
} from '../lib/internet-archive.ts'
import type { InternetArchive as InternetArchiveClient } from '../clients/internetArchive.ts'

declare module 'luca' {
  interface AvailableFeatures {
    internetArchive: typeof InternetArchive
  }
}

export const InternetArchiveStateSchema = FeatureStateSchema.extend({})
export const InternetArchiveOptionsSchema = FeatureOptionsSchema.extend({
  outDir: z.string().default('media/internet-archive').describe('Where saved captures, item files and bulk runs go, relative to the project'),
  logDir: z.string().default('logs/internet-archive').describe('Where background runs log'),
})
export type InternetArchiveOptions = z.infer<typeof InternetArchiveOptionsSchema>

/** One bulk download: the query, where it writes, and the process doing it. */
export type RunRecord = {
  id: string
  pid: number | null
  query: CdxQuery
  /** Keep every capture of a URL (named with its timestamp), not only the first. */
  everyCapture: boolean
  maxFiles: number
  folder: string
  log: string
  startedAt: string
}

/** A run's progress file: written by the process doing it, read by anyone. */
export type RunProgress = {
  state: 'listing' | 'downloading' | 'done' | 'stopped' | 'failed'
  listed: number
  pagesListed: number
  /** CDX index pages the query spans; the listing goes through them in order. */
  indexPages?: number
  /** The listing reached its end (or maxFiles): a restart goes straight to the files. */
  listingComplete?: boolean
  done: number
  skipped: number
  failed: number
  notArchived: number
  bytes: number
  error?: string
  updatedAt: string
  finishedAt?: string
}

const STORE = 'internet-archive-runs'

const target = z.string().min(1).describe('A URL, a path (example.com/blog/) or a domain (example.com). `*.example.com` means every subdomain, a trailing `*` everything under the path')
const matchType = z.enum(MATCH_TYPES).optional().describe('exact (that URL), prefix (everything under the path), host (that host only), domain (the host and every subdomain). Default exact, or what a `*` implies')
const from = z.string().optional().describe('Start of the period: 2016, 2016-03, 2016-03-15 or YYYYMMDDhhmmss')
const to = z.string().optional().describe('End of the period, the same forms. Inclusive: 2018 means to the end of 2018')
const mimetypes = z.array(z.string()).optional().describe('Mimetypes to keep: application/pdf, image/* (a family), !text/html (leave one out). Default every type')
const status = z.array(z.string()).optional().describe('HTTP statuses to keep: 200, 2xx, !3xx. A revisit (same bytes as an earlier capture) has no status')
const urlMatches = z.string().optional().describe('A regex the captured URL must match, e.g. \\.(pdf|docx?)$ or /uploads/')
const capture = z.string().min(1).describe('The capture: a Wayback link (web.archive.org/web/<timestamp>/<url>), or the original URL with `timestamp`')
const timestamp = z.string().optional().describe('The capture time (YYYYMMDDhhmmss, or any leading part: Wayback serves the nearest). Not needed with a Wayback link')

const BRIEF = `## The Internet Archive

You can read the Wayback Machine and archive.org.
- \`waybackCaptures\` lists captures of a URL, a path, a host or a whole domain over a period, filtered by mimetype, status and a URL regex, and collapsed (one per URL, per changed content, per day/month/year). One page per call with a \`resumeKey\` for the next; a big domain that times out (504) is listed by index \`page\` instead (\`waybackSize\` says how many). Each capture has \`raw\` (the bytes as crawled) and \`view\` (the Wayback player).
- \`waybackSize\` says roughly how big a query is before you list it. \`waybackClosest\` is the capture nearest a date.
- \`waybackRead\` reads one capture: text of a page (or the raw text of a text file) and its links by kind. \`waybackLinks\` only the links: pages, files (pdf, doc, zip...), images, scripts, media. This is how files a site posted are found when the index lists only the page.
- \`waybackSave\` writes one capture's original bytes into media/internet-archive/saved/. \`waybackDownload\` downloads every capture a query matches in the background into media/internet-archive/<run>/files/<host>/<path>; \`waybackRuns\` follows or stops it. Starting the same run again resumes it.
- archive.org items (books, audio, video, software, uploaded collections; a different thing from web captures): \`searchArchiveItems\`, \`getArchiveItem\` (metadata and files), \`downloadArchiveFile\`.
- Rate limits are real and shared by everything on this machine: CDX about ${Math.round(60000 / PACE.cdx)} calls a minute, captures about ${Math.round(60000 / PACE.fetch)} a minute. Calls wait their turn on their own. After a 429 the lane stops for a minute or more; \`archivePacing\` shows it. Make each CDX call count: filter and collapse on the server, ask for big pages, and never loop a listing by hand when a \`waybackDownload\` would do.`

/**
 * The Internet Archive as assistant tools: Wayback CDX listings of a URL or domain over a
 * period, the nearest capture, reading a captured page and its links, saving one capture's
 * original bytes, bulk downloads of a whole query in the background, and archive.org items.
 * The network is the `internetArchive` client (paced across processes); rules are in
 * `lib/internet-archive.ts`. `luca internet-archive` is the same from the shell.
 *
 * @example
 * ```typescript
 * const ia = container.feature('internetArchive')
 * const page = await ia.waybackCaptures({ url: 'example.com', matchType: 'domain', from: '2016', to: '2018', mimetypes: ['application/pdf'], collapse: 'url' })
 * const read = await ia.waybackRead({ capture: page.captures[0].view })
 * const run = await ia.waybackDownload({ url: 'example.com', matchType: 'domain', from: '2016', to: '2018', mimetypes: ['application/pdf'] })
 * await ia.waybackRuns({ run: run.id })
 * ```
 */
export class InternetArchive extends Feature<z.infer<typeof InternetArchiveStateSchema>, InternetArchiveOptions> {
  static override shortcut = 'features.internetArchive' as const
  static override stability = 'experimental' as const
  static override stateSchema = InternetArchiveStateSchema
  static override optionsSchema = InternetArchiveOptionsSchema
  static override description = 'The Internet Archive for assistants: Wayback captures of a URL or domain over a period, reading and saving captures, background bulk downloads, archive.org items'
  static { Feature.register(this, 'internetArchive') }

  static override tools = {
    waybackCaptures: {
      description: 'List Wayback Machine captures of a URL, a path, a host or a domain over a period: one page of captures (time, URL, mimetype, status, size, content digest, raw and view links), a summary by type and status, and a resumeKey for the next page (null at the end).',
      schema: z.object({
        url: target, matchType, from, to, mimetypes, status, urlMatches,
        collapse: z.enum(COLLAPSES).optional().describe('none (every capture), url (one per URL: the earliest in the period), digest (only when the content changed), day / month / year (at most one per period per URL). Default none'),
        limit: z.number().int().min(1).max(2000).optional().describe('Captures this page lists. Default 200'),
        resumeKey: z.string().optional().describe('The resumeKey the last page answered: the next page'),
        page: z.number().int().min(0).optional().describe('List one index page instead (0 to waybackSize\'s indexPages - 1). For a big domain where the resume-key listing times out (504). Each page takes ~20 s, ignores limit, and can be empty'),
      }),
    },
    waybackSize: {
      description: 'Roughly how big a capture query is, before listing it: how many CDX index pages it spans (0 is nothing archived; one page is up to ~150,000 captures before filters), and a sample of the first 1000 URLs collapsed by URL, summarized by type.',
      schema: z.object({ url: target, matchType, from, to }),
    },
    waybackClosest: {
      description: 'The Wayback capture of one URL nearest a date (the newest without a date), or that it was never archived.',
      schema: z.object({ url: z.string().min(1).describe('The URL'), date: from.describe('The date to be near') }),
    },
    waybackRead: {
      description: 'Read one capture as crawled: for a page its title, text (cut to maxChars) and links by kind; for a text file its text; for anything else its type and size (save it with waybackSave). Says which capture was actually served.',
      schema: z.object({
        capture, timestamp,
        maxChars: z.number().int().min(200).max(60000).optional().describe('Most characters of text to give back. Default 8000'),
        links: z.boolean().optional().describe('Give back the page\'s links too. Default true'),
      }),
    },
    waybackLinks: {
      description: 'Every link in one captured page, resolved to the original site and sorted by kind: pages, files (pdf, doc, xls, zip, mp3...), images, scripts, styles, media. The way to find files a site posted when the index lists only the pages.',
      schema: z.object({
        capture, timestamp,
        kinds: z.array(z.enum(['page', 'file', 'image', 'script', 'style', 'media'])).optional().describe('Only these kinds. Default all'),
        sameSite: z.boolean().optional().describe('Only links on the page\'s own host and its subdomains. Default false'),
      }),
    },
    waybackSave: {
      description: 'Save one capture\'s original bytes (no Wayback toolbar or rewritten links) into media/internet-archive/saved/<host>/<path>. Answers the path, type and size.',
      schema: z.object({ capture, timestamp }),
    },
    waybackDownload: {
      description: 'Download every capture a query matches, in the background, into media/internet-archive/<run>/files/<host>/<path>, with a manifest of what was saved. Paced to the archive\'s limits, so a big site takes hours. Starting a run with the same name again resumes it. Follow it with waybackRuns.',
      schema: z.object({
        url: target, matchType, from, to, mimetypes, urlMatches,
        status: status.describe('HTTP statuses to keep. Default 2xx: redirects and errors have nothing to save'),
        everyCapture: z.boolean().optional().describe('Keep every capture whose content changed, each named with its timestamp. Default false: one per URL, the earliest in the period'),
        maxFiles: z.number().int().min(0).optional().describe('Stop after this many files. Default 0: all'),
        name: z.string().optional().describe('The run\'s name (its folder). Default from the URL and the period'),
      }),
    },
    waybackRuns: {
      description: 'Background Wayback downloads: one run in full (state, listed, done, failed, size, the end of its log, the newest files) or every run. stop: true asks a running one to stop after the file it is on.',
      schema: z.object({
        run: z.string().optional().describe('The run\'s name. Without it, every run'),
        stop: z.boolean().optional().describe('Stop this run'),
      }),
    },
    searchArchiveItems: {
      description: 'Search archive.org items (uploaded books, audio, video, software, collections; not web captures): identifier, title, mediatype, collections, creator, date, downloads, size, page link. Lucene syntax: title:(x), creator:(y), date:[2000-01-01 TO 2005-12-31].',
      schema: z.object({
        query: z.string().min(1).describe('The search'),
        mediatype: z.string().optional().describe('texts, audio, movies, software, image, etree, data, web, collection'),
        collection: z.string().optional().describe('Only items in this collection (its identifier)'),
        sort: z.string().optional().describe('e.g. "downloads desc", "date asc", "addeddate desc". Default relevance'),
        rows: z.number().int().min(1).max(200).optional().describe('Items per page. Default 50'),
        page: z.number().int().min(1).optional().describe('Page, from 1'),
      }),
    },
    getArchiveItem: {
      description: 'One archive.org item: metadata and its files (originals first) with size, format and download URL.',
      schema: z.object({
        identifier: z.string().min(1).describe('The item identifier (the part after /details/)'),
        files: z.number().int().min(0).max(1000).optional().describe('Most files to list. Default 100'),
      }),
    },
    downloadArchiveFile: {
      description: 'Download one file of an archive.org item into media/internet-archive/items/<identifier>/<name>, streamed to disk. A file already there at the same size is not fetched again.',
      schema: z.object({
        identifier: z.string().min(1),
        name: z.string().min(1).describe('The file name as getArchiveItem lists it'),
      }),
    },
    archivePacing: {
      description: 'The archive rate limits as this machine keeps them: calls a minute per lane (cdx, fetch, items), and whether a lane is backing off after a 429 and for how long.',
      schema: z.object({}),
    },
  }

  /**
   * The `internetArchive` client this feature calls: the paced network side (CDX, raw captures, items).
   *
   * @example
   * ```typescript
   * const pacing = await container.feature('internetArchive').client.pacing()
   * ```
   */
  get client(): InternetArchiveClient {
    return this.container.client('internetArchive') as any
  }

  private store() {
    return this.container.store(STORE, { initial: { runs: [] as RunRecord[] } })
  }

  private rel(...parts: string[]) {
    return [this.options.outDir.replace(/\/+$/, ''), ...parts].join('/')
  }

  /** A model's view of one capture: no nulls. */
  private trim(c: Capture) {
    const out: Record<string, any> = { at: c.at, timestamp: c.timestamp, url: c.url, mimetype: c.mimetype }
    if (c.status != null) out.status = c.status
    else out.revisit = true
    if (c.length != null) out.bytes = c.length
    out.digest = c.digest
    out.view = c.view
    return out
  }

  /**
   * One page of Wayback captures of a URL, a path, a host or a domain over a period, filtered and
   * collapsed on the server, with a summary by type and status. Page on with `resumeKey`; a big domain
   * whose listing times out (504) is listed by index `page` instead (`waybackSize` says how many).
   *
   * @param args The query (url, matchType, from, to, mimetypes, status, urlMatches, collapse) and the page (limit, resumeKey or page).
   * @returns `{ summary, captures, resumeKey, more }`, or `{ summary, captures, indexPage, shown }` for an index page. Each capture has `timestamp`, `url`, `mimetype`, `status` (or `revisit`), `bytes`, `digest` and `view`.
   * @example
   * ```typescript
   * const ia = container.feature('internetArchive')
   * // Every PDF paulgraham.com posted in 2005-2008, one per URL
   * let page = await ia.waybackCaptures({ url: 'paulgraham.com', matchType: 'domain', from: '2005', to: '2008', mimetypes: ['application/pdf'], collapse: 'url', limit: 500 })
   * while (page.more) page = await ia.waybackCaptures({ url: 'paulgraham.com', matchType: 'domain', from: '2005', to: '2008', mimetypes: ['application/pdf'], collapse: 'url', limit: 500, resumeKey: page.resumeKey })
   *
   * // A big domain, one index page at a time (about 20 s each)
   * const block = await ia.waybackCaptures({ url: 'example.com', matchType: 'domain', page: 0 })
   * ```
   */
  async waybackCaptures(args: CdxQuery & { limit?: number }) {
    const limit = args.limit ?? 200
    const { captures, resumeKey } = await this.client.captures({ ...args, limit })
    // A page of the index is not cut by limit on the server; cut it here so a model is not flooded.
    const shown = args.page != null ? captures.slice(0, Math.max(limit, 200)) : captures
    return {
      summary: summarize(captures),
      ...(args.page != null ? { indexPage: args.page, shown: shown.length } : { resumeKey, more: !!resumeKey }),
      captures: shown.map((c) => this.trim(c)),
    }
  }

  /**
   * How big a capture query is before listing it: the CDX index pages it spans (0 is nothing
   * archived; one page is up to ~150,000 captures before filters) and a sample of the first 1000
   * URLs, collapsed by URL and summarized by type.
   *
   * @param args The query: url, matchType, from, to.
   * @returns `{ indexPages, sample, sampleIsAll, note }`; `sample` is null when the query is too big to sample in one call.
   * @example
   * ```typescript
   * const size = await container.feature('internetArchive').waybackSize({ url: 'paulgraham.com', matchType: 'domain', from: '2001', to: '2010' })
   * // { indexPages: 45, sample: { captures: 1000, urls: 1000, first, last, byType: { 'text/html': 812, ... }, byStatus }, sampleIsAll: false, note }
   * ```
   */
  async waybackSize(args: { url: string; matchType?: MatchType; from?: string; to?: string }) {
    const pages = await this.client.indexPages(args)
    if (!pages) return { indexPages: 0, note: 'Nothing archived for this query.' }
    const sample = await this.client.captures({ ...args, collapse: 'url', limit: 1000 }).catch((err: any) => ({ error: err?.message || String(err) }))
    if ('error' in sample) return { indexPages: pages, sample: null, note: `Too big to sample in one call (${sample.error}). List it by index page (page 0 to ${pages - 1}), or start a waybackDownload.` }
    return {
      indexPages: pages,
      sample: summarize(sample.captures),
      sampleIsAll: !sample.resumeKey,
      note: sample.resumeKey
        ? 'The sample is the first 1000 URLs; there are more. Filter by mimetype or urlMatches to size a part.'
        : 'Every URL of the query is in the sample.',
    }
  }

  /**
   * The capture of one URL nearest a date, or the newest when no date is given.
   *
   * @param args `url`, and `date` (2016, 2016-03, 2016-03-15 or YYYYMMDDhhmmss).
   * @returns `{ archived: true, timestamp, url, mimetype, status, view, ... }`, or `{ archived: false, url }`.
   * @example
   * ```typescript
   * const ia = container.feature('internetArchive')
   * const c = await ia.waybackClosest({ url: 'paulgraham.com/articles.html', date: '2006-06' })
   * if (c.archived) console.log(c.at, c.view) // 2006-07-01T02:03:31Z https://web.archive.org/web/20060701020331/http://www.paulgraham.com:80/articles.html
   * ```
   */
  async waybackClosest(args: { url: string; date?: string }) {
    const c = await this.client.closest(args.url, args.date)
    return c ? { archived: true, ...this.trim(c) } : { archived: false, url: args.url }
  }

  /** A capture argument as its timestamp and original URL. */
  private resolve(args: { capture: string; timestamp?: string }): { timestamp: string; url: string } {
    const link = parseWaybackLink(args.capture)
    if (link) return link
    if (!args.timestamp) throw new Error('Give a Wayback link, or the URL with a timestamp (waybackClosest finds one)')
    return { timestamp: args.timestamp.replace(/\D/g, ''), url: args.capture.trim() }
  }

  /**
   * Read one capture as it was crawled: a page's title, text (cut to `maxChars`) and links by kind;
   * a text file's text; for anything else only its type and size (save it with `waybackSave`).
   * Says which capture the archive actually served (`served`), which may differ from the one asked.
   *
   * @param args `capture` (a Wayback link, or the original URL with `timestamp`), `maxChars` (default 8000), `links` (default true).
   * @returns `{ url, asked, served, view, mimetype, bytes, title?, text?, cut?, links? }`, or `{ archived: false, ... }`.
   * @example
   * ```typescript
   * const ia = container.feature('internetArchive')
   * const page = await ia.waybackRead({ capture: 'https://web.archive.org/web/2006/http://paulgraham.com/articles.html' })
   * console.log(page.title, page.links.counts) // 'Essays', { page: 180, file: 2, image: 4 }
   *
   * // The same capture by URL and timestamp, text only
   * const text = await ia.waybackRead({ capture: 'paulgraham.com/articles.html', timestamp: '20060613', links: false, maxChars: 2000 })
   * ```
   */
  async waybackRead(args: { capture: string; timestamp?: string; maxChars?: number; links?: boolean }) {
    const { timestamp, url } = this.resolve(args)
    const r = await this.client.raw(timestamp, url)
    if (r.status === 404) return { archived: false, url, timestamp, note: 'No capture served. waybackClosest or waybackCaptures finds one that exists.' }
    const served = r.timestamp || timestamp
    const base = { url, asked: timestamp, served, view: `https://web.archive.org/web/${served}/${url}`, mimetype: r.mimetype, bytes: r.bytes.length }
    const max = args.maxChars ?? 8000
    if (/html|xml/.test(r.mimetype) || /^\s*<(!doctype|html)/i.test(r.bytes.subarray(0, 200).toString('utf8'))) {
      const html = r.bytes.toString('utf8')
      const { title, text } = htmlText(html)
      const out: Record<string, any> = { ...base, title, text: text.slice(0, max), cut: text.length > max }
      if (args.links !== false) out.links = this.groupLinks(extractLinks(html, url))
      return out
    }
    if (/^text\/|json|javascript|csv/.test(r.mimetype)) {
      const text = r.bytes.toString('utf8')
      return { ...base, text: text.slice(0, max), cut: text.length > max }
    }
    return { ...base, note: 'Not text. waybackSave writes it to disk.' }
  }

  private groupLinks(links: ReturnType<typeof extractLinks>, limit = 80) {
    const by: Record<string, any[]> = {}
    for (const l of links) (by[l.kind] ||= []).push(l.text ? { url: l.url, text: l.text } : l.url)
    const counts = Object.fromEntries(Object.entries(by).map(([k, v]) => [k, v.length]))
    return { counts, ...Object.fromEntries(Object.entries(by).map(([k, v]) => [k, v.slice(0, limit)])) }
  }

  /**
   * Every link in one captured page, resolved to the original site and sorted by kind: page, file
   * (pdf, doc, xls, zip, mp3...), image, script, style, media. This is how files a site posted are
   * found when the index lists only its pages.
   *
   * @param args `capture` (Wayback link, or URL with `timestamp`), `kinds` to keep, `sameSite` to keep only the page's host and subdomains.
   * @returns `{ url, served, count, links: { counts, page?, file?, image?, ... } }`, or `{ archived: false, ... }`.
   * @example
   * ```typescript
   * const { links } = await container.feature('internetArchive').waybackLinks({
   *   capture: 'https://web.archive.org/web/2009/http://example.edu/syllabi/',
   *   kinds: ['file'], sameSite: true,
   * })
   * for (const url of links.file ?? []) console.log(url) // http://example.edu/syllabi/cs101.pdf ...
   * ```
   */
  async waybackLinks(args: { capture: string; timestamp?: string; kinds?: string[]; sameSite?: boolean }) {
    const { timestamp, url } = this.resolve(args)
    const r = await this.client.raw(timestamp, url)
    if (r.status === 404) return { archived: false, url, timestamp }
    let links = extractLinks(r.bytes.toString('utf8'), url, { sameSite: args.sameSite })
    if (args.kinds?.length) links = links.filter((l) => args.kinds!.includes(l.kind))
    return { url, served: r.timestamp || timestamp, count: links.length, links: this.groupLinks(links, 400) }
  }

  /**
   * Save one capture's original bytes (no Wayback toolbar, no rewritten links) under
   * `<outDir>/saved/<host>/<path>`, the file named with the timestamp served and an extension from its type.
   *
   * @param args `capture` (Wayback link, or URL with `timestamp`).
   * @returns `{ path, url, served, mimetype, bytes }` with `path` relative to the project, or `{ archived: false, url, timestamp }`.
   * @example
   * ```typescript
   * const saved = await container.feature('internetArchive').waybackSave({ capture: 'https://web.archive.org/web/20080101000000/http://example.com/report.pdf' })
   * // { path: 'media/internet-archive/saved/example.com/report-20080103114522.pdf', mimetype: 'application/pdf', bytes: 482113, ... }
   * ```
   */
  async waybackSave(args: { capture: string; timestamp?: string }) {
    const { timestamp, url } = this.resolve(args)
    // The type decides the extension, but only the answer says it: save first, then name.
    const tmpRel = this.rel('saved', `.incoming-${timestamp}-${Math.random().toString(36).slice(2, 8)}`)
    const tmp = this.container.paths.resolve(tmpRel)
    const r = await this.client.save(rawUrl(timestamp, url), 'fetch', tmp)
    if (r.status === 404) return { archived: false, url, timestamp }
    const served = r.finalUrl.match(/\/web\/(\d{4,14})id_\//)?.[1] ?? timestamp
    const rel = this.rel('saved', capturePath(url, { mimetype: r.mimetype, timestamp: served, stamp: true }))
    const to = this.container.paths.resolve(rel)
    const fs = this.container.feature('fs')
    fs.mkdirp(to.replace(/\/[^/]*$/, ''))
    if (fs.exists(to)) await fs.rm(to)
    await fs.moveAsync(tmp, to)
    return { path: rel, url, served, mimetype: r.mimetype, bytes: r.bytes }
  }

  // ─── Bulk runs ───────────────────────────────────────────────────────────

  private progressPath(name: string) {
    return this.container.paths.resolve(this.rel(name, 'progress.json'))
  }

  private readProgress(name: string): RunProgress | null {
    const fs = this.container.feature('fs')
    const p = this.progressPath(name)
    if (!fs.exists(p)) return null
    try { return JSON.parse(String(fs.readFile(p))) } catch { return null }
  }

  private running(pid: number | null): boolean {
    if (!pid) return false
    try { process.kill(pid, 0); return true } catch { return false }
  }

  /**
   * Download every capture a query matches, in the background: a detached
   * `luca internet-archive run <name>` lists the captures one CDX index page at a time, then saves each
   * one into `<outDir>/<name>/files/<host>/<path>` with a manifest. Paced to the archive's limits, so a
   * big site takes hours. Starting the same name again resumes it; a run already working is left alone.
   *
   * @param args The query (url, matchType, from, to, mimetypes, status default 2xx, urlMatches), `everyCapture` (every changed version, not one per URL), `maxFiles` (0 is all), `name` (default from the URL and period).
   * @returns `{ id, started, resumed, folder, log, note }`, or `{ id, already: true }` when that run is working.
   * @example
   * ```typescript
   * const ia = container.feature('internetArchive')
   * const run = await ia.waybackDownload({ url: 'paulgraham.com', matchType: 'domain', from: '2001', to: '2010', mimetypes: ['application/pdf', 'text/plain'] })
   * // { id: 'paulgraham.com-2001-2010', started: true, folder: 'media/internet-archive/paulgraham.com-2001-2010/files', ... }
   *
   * // Every version of one page as it changed
   * await ia.waybackDownload({ url: 'example.com/pricing', from: '2015', to: '2020', everyCapture: true, name: 'example-pricing' })
   * ```
   */
  async waybackDownload(args: CdxQuery & { everyCapture?: boolean; maxFiles?: number; name?: string }) {
    const name = (args.name || runName(args)).replace(/[^a-z0-9._-]+/gi, '-').slice(0, 80)
    const { runs = [] } = (await this.store().read()) as any
    const old = (runs as RunRecord[]).find((r) => r.id === name)
    if (old && this.running(old.pid)) return { id: name, already: true, note: 'That run is working. Follow it with waybackRuns.' }

    const query: CdxQuery = {
      url: args.url, matchType: args.matchType, from: args.from, to: args.to, mimetypes: args.mimetypes,
      status: args.status?.length ? args.status : ['2xx'], urlMatches: args.urlMatches,
      collapse: args.everyCapture ? 'digest' : 'url',
    }
    const fs = this.container.feature('fs')
    const proc = this.container.feature('proc')
    const folder = this.rel(name)
    fs.mkdirp(this.container.paths.resolve(folder))
    const logDir = this.options.logDir.replace(/\/+$/, '')
    fs.mkdirp(this.container.paths.resolve(logDir))
    const log = `${logDir}/${name}.log`
    const record: RunRecord = {
      id: name, pid: null, query, everyCapture: !!args.everyCapture, maxFiles: args.maxFiles ?? 0, folder, log, startedAt: new Date().toISOString(),
    }
    await this.store().update((s: any) => { s.runs = [record, ...(s.runs || []).filter((r: RunRecord) => r.id !== name)].slice(0, 200) })
    const stop = this.container.paths.resolve(folder, 'STOP')
    if (fs.exists(stop)) await fs.rm(stop)
    const child = proc.spawn('sh', ['-c', 'log="$1"; shift; exec luca "$@" >> "$log" 2>&1', 'sh', this.container.paths.resolve(log), 'internet-archive', 'run', name], { cwd: this.container.cwd, detached: true, stdout: 'ignore', stderr: 'ignore' })
    child.unref?.()
    await this.store().update((s: any) => { const r = (s.runs || []).find((x: RunRecord) => x.id === name); if (r) r.pid = child.pid ?? null })
    return {
      id: name, started: true, resumed: !!old, folder: `${folder}/files`, log,
      note: 'Follow it with waybackRuns({ run }). It lists the captures first, one CDX index page at a time (about 20 s each; waybackSize says how many), then saves about one file a second.',
    }
  }

  /**
   * The bulk run itself, in the process `luca internet-archive run <name>` starts: list every
   * capture of the query (resuming the listing where it stopped), then save each one not on disk
   * yet. Stops between files when the folder has a STOP file, and after a 429 (start it again later).
   * Call `waybackDownload` to start one; this runs in the foreground and is what the detached process calls.
   *
   * @param name The run's name, as `waybackDownload` recorded it.
   * @param say Called with one line of progress at a time (the log).
   * @returns The run's final progress: `{ state, listed, done, failed, notArchived, bytes, error? }`.
   * @example
   * ```typescript
   * const progress = await container.feature('internetArchive').runDownload('paulgraham.com-2001-2010', (line) => console.log(line))
   * // state: 'done' | 'stopped' | 'failed'
   * ```
   */
  async runDownload(name: string, say: (line: string) => void = () => {}) {
    const { runs = [] } = (await this.store().read()) as any
    const record = (runs as RunRecord[]).find((r) => r.id === name)
    if (!record) throw new Error(`No internet archive run ${name}`)
    await this.store().update((s: any) => { const r = (s.runs || []).find((x: RunRecord) => x.id === name); if (r) r.pid = process.pid })

    const fs = this.container.feature('fs')
    const dir = this.container.paths.resolve(record.folder)
    const listPath = `${dir}/captures.jsonl`
    const manifestPath = `${dir}/manifest.jsonl`
    const stopPath = `${dir}/STOP`
    const prev = this.readProgress(name)
    const progress: RunProgress = {
      state: 'listing', listed: 0, pagesListed: 0, done: 0, skipped: 0, failed: 0, notArchived: 0, bytes: 0,
      ...(prev || {}), error: undefined, finishedAt: undefined, updatedAt: new Date().toISOString(),
    } as RunProgress
    const save = () => { progress.updatedAt = new Date().toISOString(); fs.writeFileSync(this.progressPath(name), JSON.stringify(progress, null, 2)) }
    const stopped = () => fs.exists(stopPath)

    try {
      // 1. The listing, one index page at a time (a bounded block each, so a big domain never
      //    times out the way one long resume-key listing does), appended as it comes so a
      //    restart goes on from the next page.
      const listingDone = !!prev?.listingComplete && fs.exists(listPath)
      if (!listingDone) {
        if (!prev?.pagesListed) { fs.writeFileSync(listPath, ''); progress.listed = 0; progress.pagesListed = 0 }
        progress.indexPages = await this.client.indexPages(record.query)
        save()
        say(`${progress.indexPages} index pages to list`)
        while (progress.pagesListed < progress.indexPages) {
          if (stopped()) { progress.state = 'stopped'; save(); say('stopped while listing'); return progress }
          const page = await this.client.captures({ ...record.query, page: progress.pagesListed })
          if (page.captures.length) await fs.appendFileAsync(listPath, page.captures.map((c) => JSON.stringify(c)).join('\n') + '\n')
          progress.listed += page.captures.length
          progress.pagesListed++
          save()
          say(`page ${progress.pagesListed}/${progress.indexPages}: ${page.captures.length} captures, ${progress.listed} in all`)
          if (record.maxFiles && progress.listed >= record.maxFiles) break
        }
        progress.listingComplete = true
      }

      // 2. The files. What the manifest holds is done; a 404 is written down too, so it is not asked again.
      progress.state = 'downloading'
      save()
      const done = new Set<string>()
      if (fs.exists(manifestPath)) {
        for (const line of String(fs.readFile(manifestPath)).split('\n')) {
          if (!line.trim()) continue
          try { const m = JSON.parse(line); done.add(`${m.timestamp} ${m.url}`) } catch { /* a torn last line */ }
        }
      }
      const captures: Capture[] = String(fs.readFile(listPath)).split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
      const todo = record.maxFiles ? captures.slice(0, record.maxFiles) : captures
      // Collapse works inside one index page only: a URL (or a URL's content) on both sides of a page edge comes twice.
      const seen = new Set<string>()
      let n = 0
      for (const c of todo) {
        n++
        const key = record.everyCapture ? `${c.url} ${c.digest}` : c.url
        if (seen.has(key)) continue
        seen.add(key)
        if (done.has(`${c.timestamp} ${c.url}`)) continue
        if (stopped()) { progress.state = 'stopped'; save(); say('stopped'); return progress }
        const rel = `files/${capturePath(c.url, { mimetype: c.mimetype, timestamp: c.timestamp, stamp: record.everyCapture })}`
        const to = `${dir}/${rel}`
        try {
          const r = await this.client.save(c.raw || rawUrl(c.timestamp, c.url), 'fetch', to)
          const entry = { timestamp: c.timestamp, url: c.url, mimetype: r.mimetype || c.mimetype, status: r.status, bytes: r.bytes, path: r.status === 404 ? null : rel, at: new Date().toISOString() }
          await fs.appendFileAsync(manifestPath, JSON.stringify(entry) + '\n')
          if (r.status === 404) progress.notArchived++
          else { progress.done++; progress.bytes += r.bytes }
        } catch (err: any) {
          progress.failed++
          say(`failed ${c.url}: ${err?.message || err}`)
          if (err?.status === 429 || /backing off/.test(String(err?.message))) {
            progress.state = 'stopped'
            progress.error = 'The archive refused with 429. Start the run again later; it resumes.'
            save()
            return progress
          }
        }
        if (n % 10 === 0) { save(); say(`${progress.done} saved, ${progress.failed} failed, ${todo.length - n} to go`) }
      }
      progress.state = 'done'
      progress.finishedAt = new Date().toISOString()
      save()
      say(`done: ${progress.done} saved (${Math.round(progress.bytes / 1e6)} MB), ${progress.notArchived} not served, ${progress.failed} failed`)
      return progress
    } catch (err: any) {
      progress.state = 'failed'
      progress.error = err?.message || String(err)
      save()
      say(`failed: ${progress.error}`)
      return progress
    }
  }

  private async view(r: RunRecord, full: boolean) {
    const p = this.readProgress(r.id)
    const alive = this.running(r.pid)
    const state = alive ? (p?.state === 'listing' ? 'listing' : 'downloading') : p?.state === 'listing' || p?.state === 'downloading' ? 'ended early (start it again to resume)' : p?.state || 'not started'
    const out: Record<string, any> = {
      id: r.id, state, what: (({ url, matchType }) => `${url} (${matchType})`)(normalizeTarget(r.query.url, r.query.matchType)), from: r.query.from, to: r.query.to,
      mimetypes: r.query.mimetypes, folder: `${r.folder}/files`, startedAt: r.startedAt,
      ...(p?.indexPages && !p.listingComplete ? { listing: `${p.pagesListed}/${p.indexPages} index pages` } : {}),
      listed: p?.listed ?? 0, saved: p?.done ?? 0, failed: p?.failed ?? 0, notServed: p?.notArchived ?? 0, megabytes: Math.round((p?.bytes ?? 0) / 1e5) / 10,
      ...(p?.error ? { error: p.error } : {}),
    }
    if (alive && p?.state === 'downloading' && p.listed) {
      const left = Math.max(0, (r.maxFiles ? Math.min(r.maxFiles, p.listed) : p.listed) - p.done - p.failed - p.notArchived)
      out.minutesLeft = Math.round((left * PACE.fetch) / 60000)
    }
    if (full) {
      const fs = this.container.feature('fs')
      const logPath = this.container.paths.resolve(r.log)
      out.log = fs.exists(logPath) ? String(fs.readFile(logPath)).split('\n').filter((l) => l.trim()).slice(-15).join('\n') : ''
      const manifest = this.container.paths.resolve(r.folder, 'manifest.jsonl')
      if (fs.exists(manifest)) {
        out.newest = String(fs.readFile(manifest)).split('\n').filter((l) => l.trim()).slice(-10).map((l) => { try { const m = JSON.parse(l); return m.path ? `${r.folder}/${m.path}` : `not served: ${m.url}` } catch { return null } }).filter(Boolean)
      }
    }
    return out
  }

  /**
   * Background downloads: one run in full (state, counts, megabytes, minutes left, the end of its
   * log, the newest files) or the 30 newest runs. `stop: true` writes the run's STOP file so it ends
   * after the file it is on.
   *
   * @param args `run` (a name; without it, every run) and `stop`.
   * @returns `{ runs: [...] }`, or one run's view `{ id, state, listed, saved, failed, notServed, megabytes, log, newest, ... }`.
   * @example
   * ```typescript
   * const ia = container.feature('internetArchive')
   * const { runs } = await ia.waybackRuns()
   * const one = await ia.waybackRuns({ run: 'paulgraham.com-2001-2010' })
   * console.log(one.state, one.saved, one.minutesLeft)
   * await ia.waybackRuns({ run: 'paulgraham.com-2001-2010', stop: true })
   * ```
   */
  async waybackRuns(args: { run?: string; stop?: boolean } = {}) {
    const { runs = [] } = (await this.store().read()) as any
    if (args.run) {
      const r = (runs as RunRecord[]).find((x) => x.id === args.run)
      if (!r) throw new Error(`No internet archive run ${args.run}`)
      if (args.stop) {
        const fs = this.container.feature('fs')
        fs.writeFileSync(this.container.paths.resolve(r.folder, 'STOP'), new Date().toISOString())
        return { ...(await this.view(r, false)), stopping: true, note: 'It stops after the file it is on. waybackDownload with the same name resumes it.' }
      }
      return this.view(r, true)
    }
    return { runs: await Promise.all((runs as RunRecord[]).slice(0, 30).map((r) => this.view(r, false))) }
  }

  // ─── archive.org items ───────────────────────────────────────────────────

  /**
   * Search archive.org items: uploaded books, audio, video, software and collections (not web
   * captures). Lucene syntax: `title:(x)`, `creator:(y)`, `date:[2000-01-01 TO 2005-12-31]`.
   *
   * @param args `query`, and optionally `mediatype`, `collection`, `sort` ("downloads desc"), `rows` (default 50), `page` (from 1).
   * @returns `{ total, items: [{ identifier, title, mediatype, collection, creator, date, downloads, bytes, description, page }] }`.
   * @example
   * ```typescript
   * const { total, items } = await container.feature('internetArchive').searchArchiveItems({
   *   query: 'creator:(Grateful Dead) AND year:1977', mediatype: 'etree', sort: 'downloads desc', rows: 10,
   * })
   * console.log(total, items[0].identifier) // 421 'gd77-05-08.sbd.hicks.4982.sbeok.shnf'
   * ```
   */
  async searchArchiveItems(args: { query: string; mediatype?: string; collection?: string; sort?: string; rows?: number; page?: number }) {
    return this.client.searchItems(args)
  }

  /**
   * One archive.org item: its metadata and its files (originals first) with size, format and
   * download URL.
   *
   * @param args `identifier` (the part after /details/) and `files` (most files to list, default 100).
   * @returns `{ identifier, title, mediatype, collection, creator, date, description, subject, page, fileCount, bytes, files: [{ name, format, source, bytes, seconds?, url }] }`.
   * @example
   * ```typescript
   * const item = await container.feature('internetArchive').getArchiveItem({ identifier: 'gd77-05-08.sbd.hicks.4982.sbeok.shnf', files: 20 })
   * const flac = item.files.filter((f) => f.format === 'Flac')
   * ```
   */
  async getArchiveItem(args: { identifier: string; files?: number }) {
    return this.client.item(args.identifier, { files: args.files })
  }

  /**
   * Download one file of an archive.org item into `<outDir>/items/<identifier>/<name>`, streamed to
   * disk. A file already there at the same size is not fetched again.
   *
   * @param args `identifier` and `name` (the file name as `getArchiveItem` lists it).
   * @returns `{ path, mimetype, bytes, megabytes }`, or `{ path, bytes, skipped: 'already downloaded' }`.
   * @example
   * ```typescript
   * const ia = container.feature('internetArchive')
   * const id = 'gd77-05-08.sbd.hicks.4982.sbeok.shnf'
   * const item = await ia.getArchiveItem({ identifier: id })
   * const notes = item.files.find((f) => f.format === 'Text')
   * const saved = await ia.downloadArchiveFile({ identifier: id, name: notes.name })
   * // { path: 'media/internet-archive/items/gd77-05-08.sbd.hicks.4982.sbeok.shnf/gd1977-05-08.4982.txt', mimetype: 'text/plain', bytes, megabytes }
   * ```
   */
  async downloadArchiveFile(args: { identifier: string; name: string }) {
    const item = await this.client.item(args.identifier, { files: 100000 })
    const file = item.files.find((f: any) => f.name === args.name)
    if (!file) throw new Error(`${args.identifier} has no file "${args.name}". getArchiveItem lists them.`)
    const safe = args.name.split('/').filter((p) => p && p !== '.' && p !== '..').join('/')
    const rel = this.rel('items', args.identifier.replace(/[^a-z0-9._-]+/gi, '_'), safe)
    const to = this.container.paths.resolve(rel)
    const fs = this.container.feature('fs')
    if (fs.exists(to) && file.bytes && (await fs.stat(to)).size === file.bytes) return { path: rel, bytes: file.bytes, skipped: 'already downloaded' }
    const r = await this.client.save(itemFileUrl(args.identifier, args.name), 'items', to)
    if (r.status === 404) throw new Error(`archive.org answered 404 for ${args.identifier}/${args.name} (it may be restricted)`)
    return { path: rel, mimetype: r.mimetype, bytes: r.bytes, megabytes: Math.round(r.bytes / 1e5) / 10 }
  }

  /**
   * The archive rate limits as this machine keeps them: calls a minute per lane (cdx, fetch,
   * items), and whether a lane is backing off after a 429 and until when. Shared by every process.
   *
   * @returns One entry per lane: `{ perMinute, backingOffSeconds, strikes }`.
   * @example
   * ```typescript
   * const pacing = await container.feature('internetArchive').archivePacing()
   * // { cdx: { perMinute: 24, backingOffSeconds: 0, strikes: 0 }, fetch: { perMinute: 60, ... }, items: { ... } }
if (pacing.cdx.backingOffSeconds) console.log(`CDX is resting for ${pacing.cdx.backingOffSeconds} s`)
   * ```
   */
  async archivePacing() {
    return this.client.pacing()
  }

  /**
   * Adds the Internet Archive brief (what each tool is for, and the rate limits) to the system
   * prompt of an assistant that takes this feature's tools.
   *
   * @param consumer The assistant taking the tools.
   * @example
   * ```typescript
   * const assistant = container.feature('assistant', { folder: container.paths.resolve('assistants/internetArchiveSearcher') })
   * assistant.use(container.feature('internetArchive'))
   * ```
   */
  override setupToolsConsumer(consumer: any) {
    if (typeof consumer.addSystemPromptExtension === 'function') consumer.addSystemPromptExtension('internetArchive', BRIEF)
  }
}

export default InternetArchive
