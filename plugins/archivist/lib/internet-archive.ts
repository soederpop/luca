/**
 * The Internet Archive's public APIs as pure functions: the Wayback Machine's CDX index (every
 * capture of a URL, a path, a host or a whole domain), the availability API (the capture
 * nearest a date), raw captures (`<ts>id_/<url>`: the bytes as crawled, no toolbar, no
 * rewritten links), and archive.org items (advancedsearch, metadata, files).
 *
 * No network here: URLs to ask, answers to read, where a capture lands on disk, and the pacing
 * rule. `clients/internetArchive.ts` sends the requests; `bun test test/internet-archive.test.ts`.
 *
 * Rate limits are not published. Measured and reported (2026): CDX holds about 30 requests a
 * minute per IP (the `wayback` library runs at 24, the 80% IA staff asked for), and answers 429
 * past it; a refused client that keeps retrying is blocked for longer. Raw captures take more
 * but are paced too. A CDX query over a huge domain with `collapse` can take over 60 s and
 * answer 504 (example.com, 2026-11-26); a filtered domain query scans the whole domain (17-28 s for
 * paulgraham.com, 45 index pages). Paged queries (`page`) answer each block in about 20 s.
 */

export const WAYBACK = 'https://web.archive.org'
export const ARCHIVE = 'https://archive.org'

export const MATCH_TYPES = ['exact', 'prefix', 'host', 'domain'] as const
export type MatchType = (typeof MATCH_TYPES)[number]

export const COLLAPSES = ['none', 'url', 'digest', 'day', 'month', 'year'] as const
export type Collapse = (typeof COLLAPSES)[number]

/** The CDX fields asked for, in order. `urlkey` is left out: `original` says the same thing readably. */
export const CDX_FIELDS = ['timestamp', 'original', 'mimetype', 'statuscode', 'digest', 'length'] as const

/** Least milliseconds between request starts, per lane, shared by every process on this machine. */
export const PACE = {
  /** 24 a minute: the `wayback` library's default, 80% of the ~30/min CDX holds. */
  cdx: 2500,
  /** Raw captures and the availability API. */
  fetch: 1000,
  /** archive.org search and metadata. */
  items: 1000,
} as const
export type Lane = keyof typeof PACE

/** After a 429 the lane waits this long, doubling per 429 in a row, to at most `BACKOFF_MAX`. */
export const BACKOFF_START = 60_000
export const BACKOFF_MAX = 15 * 60_000

export type CdxQuery = {
  /** A URL, a path (`example.com/blog/`) or a domain (`example.com`). A leading `*.` means domain, a trailing `*` prefix. */
  url: string
  matchType?: MatchType
  /** Any leading part of YYYYMMDDhhmmss, or a date written with dashes: 2016, 2016-03, 2016-03-15. */
  from?: string
  to?: string
  /** Mimetypes to keep: exact (`application/pdf`), a family (`image/*`), or `!text/html` to leave one out. */
  mimetypes?: string[]
  /** HTTP status codes to keep (`200`), or a family (`2xx`), or `!3xx`. Default: every status. */
  status?: string[]
  /** A regex the captured URL must match (`\.pdf$`). */
  urlMatches?: string
  collapse?: Collapse
  /** Rows a call answers. */
  limit?: number
  /** The `resumeKey` the previous call answered: the next rows after it. */
  resumeKey?: string
  /**
   * An index page (0 to `cdxPagesUrl`'s count - 1) instead of a limit and resume key. Each page is
   * a bounded block of the index, so it answers where a resume-key listing over a big domain
   * times out; filters and collapse apply within the page, and a page can come back empty.
   */
  page?: number
}

export type Capture = {
  timestamp: string
  /** The capture time as ISO. */
  at: string
  url: string
  mimetype: string
  /** HTTP status as crawled; null for a revisit (the same bytes as an earlier capture). */
  status: number | null
  digest: string
  length: number | null
  /** The capture as crawled: the original bytes. */
  raw: string
  /** The capture in the Wayback player, for a person. */
  view: string
}

/** `2016-03-15` or `2016/03` to `20160315` / `201603`; digits are kept; anything else throws. */
export function cdxTime(input: string | number | undefined): string | undefined {
  if (input == null || input === '') return undefined
  const s = String(input).trim()
  const iso = s.match(/^(\d{4})(?:[-/.](\d{1,2}))?(?:[-/.](\d{1,2}))?(?:[T ](\d{1,2}):?(\d{2})?:?(\d{2})?)?Z?$/)
  if (iso && /[-/.T ]/.test(s)) {
    const [, y, m, d, hh, mm, ss] = iso
    return [y, m, d, hh, mm, ss].filter((x) => x != null).map((x, i) => (i === 0 ? x : x!.padStart(2, '0'))).join('')
  }
  if (/^\d{4,14}$/.test(s)) return s
  throw new Error(`Not a date: "${s}". Use 2016, 2016-03, 2016-03-15 or YYYYMMDDhhmmss`)
}

/** A 14-digit (or shorter) Wayback timestamp as ISO, the missing parts as the start of the period. */
export function timestampIso(ts: string): string {
  const p = (ts + '00000000000000'.slice(ts.length)).replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d).*$/, '$1-$2-$3T$4:$5:$6Z')
  return p.replace(/-00/g, '-01')
}

/** Strip the scheme and a `*.` / `*`, and choose the match type they imply. */
export function normalizeTarget(url: string, matchType?: MatchType): { url: string; matchType: MatchType } {
  let u = url.trim().replace(/^https?:\/\//i, '')
  let implied: MatchType | undefined
  if (u.startsWith('*.')) { u = u.slice(2); implied = 'domain' }
  if (u.endsWith('*')) { u = u.slice(0, -1); implied = 'prefix' }
  if (!u) throw new Error('Give a URL, a path or a domain')
  return { url: u, matchType: matchType ?? implied ?? 'exact' }
}

const COLLAPSE_PARAM: Record<Collapse, string | null> = {
  none: null, url: 'urlkey', digest: 'digest', day: 'timestamp:8', month: 'timestamp:6', year: 'timestamp:4',
}

/** A family like `2xx` or `image/*` as a CDX regex; `!` in front leaves it out. */
function filterOf(field: 'mimetype' | 'statuscode', value: string): string {
  let v = value.trim()
  const not = v.startsWith('!')
  if (not) v = v.slice(1)
  let re: string
  if (field === 'statuscode' && /^\dxx$/i.test(v)) re = `${v[0]}..`
  else if (field === 'mimetype' && v.endsWith('/*')) re = `${escapeRe(v.slice(0, -1))}.*`
  else re = escapeRe(v)
  return `${not ? '!' : ''}${field}:${re}`
}

function escapeRe(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
}

/** The CDX search URL for a query: JSON rows, the fields in `CDX_FIELDS`, and a resume key. */
export function cdxUrl(q: CdxQuery): string {
  const { url, matchType } = normalizeTarget(q.url, q.matchType)
  const p = new URLSearchParams()
  p.set('url', url)
  p.set('matchType', matchType)
  p.set('output', 'json')
  p.set('fl', CDX_FIELDS.join(','))
  const from = cdxTime(q.from)
  const to = cdxTime(q.to)
  if (from) p.set('from', from)
  if (to) p.set('to', to)
  const keep = (q.mimetypes || []).filter((x) => x.trim() && !x.trim().startsWith('!'))
  const drop = (q.mimetypes || []).filter((x) => x.trim().startsWith('!'))
  // Many kept mimetypes are one alternation: CDX ANDs repeated filters.
  if (keep.length) p.append('filter', `mimetype:${keep.map((m) => filterOf('mimetype', m).slice('mimetype:'.length)).join('|')}`)
  for (const m of drop) p.append('filter', filterOf('mimetype', m))
  const sKeep = (q.status || []).filter((x) => x.trim() && !x.trim().startsWith('!'))
  const sDrop = (q.status || []).filter((x) => x.trim().startsWith('!'))
  if (sKeep.length) p.append('filter', `statuscode:${sKeep.map((s) => filterOf('statuscode', s).slice('statuscode:'.length)).join('|')}`)
  for (const s of sDrop) p.append('filter', filterOf('statuscode', s))
  if (q.urlMatches) p.append('filter', `original:${q.urlMatches}`)
  const collapse = COLLAPSE_PARAM[q.collapse ?? 'none']
  if (collapse) p.set('collapse', collapse)
  if (q.page != null) {
    p.set('page', String(Math.max(0, Math.floor(q.page))))
    return `${WAYBACK}/cdx/search/cdx?${p.toString()}`
  }
  p.set('limit', String(Math.max(1, Math.min(q.limit ?? 500, 150_000))))
  p.set('showResumeKey', 'true')
  if (q.resumeKey) p.set('resumeKey', q.resumeKey)
  return `${WAYBACK}/cdx/search/cdx?${p.toString()}`
}

/** How many index pages a query spans (CDX `showNumPages`): a rough size before asking for rows. */
export function cdxPagesUrl(q: Pick<CdxQuery, 'url' | 'matchType' | 'from' | 'to'>): string {
  const { url, matchType } = normalizeTarget(q.url, q.matchType)
  const p = new URLSearchParams({ url, matchType, showNumPages: 'true' })
  const from = cdxTime(q.from)
  const to = cdxTime(q.to)
  if (from) p.set('from', from)
  if (to) p.set('to', to)
  return `${WAYBACK}/cdx/search/cdx?${p.toString()}`
}

/** The original bytes of one capture. */
export function rawUrl(timestamp: string, url: string): string {
  return `${WAYBACK}/web/${timestamp}id_/${url}`
}

export function viewUrl(timestamp: string, url: string): string {
  return `${WAYBACK}/web/${timestamp}/${url}`
}

/**
 * The JSON CDX answer as captures. The first row is the header; a resume key comes after an
 * empty row at the end. An empty body (no captures) is an empty list.
 */
export function parseCdx(body: string): { captures: Capture[]; resumeKey: string | null } {
  const text = body.trim()
  if (!text) return { captures: [], resumeKey: null }
  let rows: any[]
  try {
    rows = JSON.parse(text)
  } catch {
    throw new Error(`CDX answered something that is not JSON: ${text.slice(0, 200)}`)
  }
  if (!Array.isArray(rows) || !rows.length) return { captures: [], resumeKey: null }
  const header: string[] = rows[0]
  let resumeKey: string | null = null
  let end = rows.length
  const blank = rows.findIndex((r, i) => i > 0 && Array.isArray(r) && r.length === 0)
  if (blank > 0) {
    end = blank
    const key = rows[blank + 1]
    if (Array.isArray(key) && typeof key[0] === 'string') resumeKey = key[0]
  }
  const ix = (name: string) => header.indexOf(name)
  const captures: Capture[] = []
  for (const r of rows.slice(1, end)) {
    if (!Array.isArray(r) || !r.length) continue
    const timestamp = String(r[ix('timestamp')])
    const url = String(r[ix('original')])
    const sc = r[ix('statuscode')]
    const len = r[ix('length')]
    captures.push({
      timestamp,
      at: timestampIso(timestamp),
      url,
      mimetype: String(r[ix('mimetype')] ?? ''),
      status: sc && sc !== '-' && /^\d+$/.test(sc) ? Number(sc) : null,
      digest: String(r[ix('digest')] ?? ''),
      length: len && /^\d+$/.test(len) ? Number(len) : null,
      raw: rawUrl(timestamp, url),
      view: viewUrl(timestamp, url),
    })
  }
  return { captures, resumeKey }
}

/** A short count of what a page of captures holds: by mimetype and by status. */
export function summarize(captures: Capture[]) {
  const byType: Record<string, number> = {}
  const byStatus: Record<string, number> = {}
  const urls = new Set<string>()
  let first: string | null = null
  let last: string | null = null
  for (const c of captures) {
    byType[c.mimetype || '?'] = (byType[c.mimetype || '?'] || 0) + 1
    const s = c.status == null ? 'revisit' : `${Math.floor(c.status / 100)}xx`
    byStatus[s] = (byStatus[s] || 0) + 1
    urls.add(c.url)
    if (!first || c.timestamp < first) first = c.timestamp
    if (!last || c.timestamp > last) last = c.timestamp
  }
  const top = Object.entries(byType).sort((a, b) => b[1] - a[1])
  return {
    captures: captures.length,
    urls: urls.size,
    first: first ? timestampIso(first) : null,
    last: last ? timestampIso(last) : null,
    byType: Object.fromEntries(top.slice(0, 15)),
    byStatus,
  }
}

/** The availability API: the capture nearest a date (or the newest). */
export function availableUrl(url: string, timestamp?: string): string {
  const p = new URLSearchParams({ url: url.trim() })
  const ts = cdxTime(timestamp)
  if (ts) p.set('timestamp', ts)
  return `${ARCHIVE}/wayback/available?${p.toString()}`
}

export function parseAvailable(json: any): Capture | null {
  const c = json?.archived_snapshots?.closest
  if (!c?.available || !c.timestamp) return null
  const original = String(c.url || '').replace(/^https?:\/\/web\.archive\.org\/web\/\d+[a-z_]*\//, '')
  return {
    timestamp: String(c.timestamp),
    at: timestampIso(String(c.timestamp)),
    url: original,
    mimetype: '',
    status: /^\d+$/.test(String(c.status)) ? Number(c.status) : null,
    digest: '',
    length: null,
    raw: rawUrl(String(c.timestamp), original),
    view: viewUrl(String(c.timestamp), original),
  }
}

/** A Wayback link (`web.archive.org/web/<ts>[flag]/<url>`) as its timestamp and URL; null for anything else. */
export function parseWaybackLink(link: string): { timestamp: string; url: string } | null {
  const m = link.trim().match(/^(?:https?:\/\/)?web\.archive\.org\/web\/(\d{4,14})[a-z_]*\/(.+)$/i)
  return m ? { timestamp: m[1], url: m[2] } : null
}

// ─── Where a capture lands on disk ────────────────────────────────────────────

const EXT_OF: Record<string, string> = {
  'text/html': '.html', 'application/xhtml+xml': '.html', 'text/plain': '.txt', 'text/css': '.css',
  'application/javascript': '.js', 'text/javascript': '.js', 'application/json': '.json', 'application/xml': '.xml',
  'text/xml': '.xml', 'application/rss+xml': '.xml', 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png',
  'image/gif': '.gif', 'image/webp': '.webp', 'image/svg+xml': '.svg', 'video/mp4': '.mp4', 'audio/mpeg': '.mp3',
  'application/zip': '.zip',
}

/** Characters a file name can hold on Linux and macOS without trouble. */
function safeSegment(s: string): string {
  const t = decodeSafe(s).replace(/[\x00-\x1f<>:"\\|?*]/g, '_').replace(/^\.+$/, '_').slice(0, 120)
  return t || '_'
}

function decodeSafe(s: string): string {
  try { return decodeURIComponent(s) } catch { return s }
}

/**
 * The path, relative to a run's folder, where one capture is written: `<host>/<path>`, an
 * `index.html` for a URL that ends in `/` (or has no extension and is HTML), the query string
 * folded into the name, and the timestamp in front of the extension when `stamp` is set (a run
 * that keeps every capture of a URL). Never leaves the folder: `..` and empty parts are dropped.
 */
export function capturePath(url: string, opts: { mimetype?: string; timestamp?: string; stamp?: boolean } = {}): string {
  const bare = url.replace(/^[a-z]+:\/\//i, '').replace(/#.*$/, '')
  const qAt = bare.indexOf('?')
  const pathPart = qAt >= 0 ? bare.slice(0, qAt) : bare
  const query = qAt >= 0 ? bare.slice(qAt + 1) : ''
  const parts = pathPart.split('/')
  const host = safeSegment((parts.shift() || '_').toLowerCase().replace(/:\d+$/, '').replace(/^www\./, ''))
  const segs = parts.filter((p) => p && p !== '.' && p !== '..').map(safeSegment)
  const dirLike = !segs.length || pathPart.endsWith('/')
  let name = dirLike ? 'index' : segs.pop()!
  let ext = ''
  const dot = name.lastIndexOf('.')
  if (dot > 0 && name.length - dot <= 6) { ext = name.slice(dot); name = name.slice(0, dot) }
  const mime = (opts.mimetype || '').split(';')[0].trim().toLowerCase()
  if (!ext) ext = EXT_OF[mime] || (dirLike ? '.html' : '')
  else if (mime === 'text/html' && !/^\.(html?|shtml)$/i.test(ext)) ext += '.html'
  if (query) name += `_${safeSegment(query).replace(/[/=&]/g, '_').slice(0, 80)}`
  if (opts.stamp && opts.timestamp) name += `.${opts.timestamp}`
  return [host, ...segs, `${name}${ext}`].join('/')
}

// ─── Links in a captured page ─────────────────────────────────────────────────

export type PageLink = { url: string; kind: 'page' | 'file' | 'image' | 'script' | 'style' | 'media'; text?: string }

const FILE_EXT = /\.(pdf|docx?|xlsx?|pptx?|csv|txt|rtf|odt|zip|rar|7z|gz|tar|mp3|wav|flac|m4a|exe|dmg|apk|iso|epub|mobi|json|xml)(\?|$)/i
const IMAGE_EXT = /\.(jpe?g|png|gif|webp|svg|bmp|tiff?|ico|avif)(\?|$)/i
const MEDIA_EXT = /\.(mp4|webm|mov|m4v|avi|mkv|ogg|ogv|m3u8)(\?|$)/i

/** Undo the Wayback player's rewriting, so a link points at the original site. */
export function unwrapLink(href: string): string {
  const w = href.match(/^(?:https?:)?\/\/web\.archive\.org\/web\/\d+[a-z_]*\/(.+)$/i) || href.match(/^\/web\/\d+[a-z_]*\/(.+)$/i)
  return w ? w[1] : href
}

/**
 * Every link, picture, script, stylesheet and media source in an HTML page, resolved against the
 * page's own URL and told apart by kind. `sameSite` keeps only those on the page's host (and its
 * subdomains). Duplicates go.
 */
export function extractLinks(html: string, pageUrl: string, opts: { sameSite?: boolean } = {}): PageLink[] {
  const base = (() => {
    const b = html.match(/<base\s[^>]*href\s*=\s*["']([^"']+)["']/i)
    try { return new URL(b ? unwrapLink(b[1]) : pageUrl, pageUrl).toString() } catch { return pageUrl }
  })()
  const out = new Map<string, PageLink>()
  const host = (() => { try { return new URL(pageUrl.match(/^[a-z]+:/i) ? pageUrl : `http://${pageUrl}`).hostname.replace(/^www\./, '') } catch { return '' } })()
  const add = (raw: string, kind: PageLink['kind'], text?: string) => {
    const href = unwrapLink(raw.trim().replace(/&amp;/g, '&'))
    if (!href || /^(javascript|mailto|tel|data|about):/i.test(href) || href.startsWith('#')) return
    let abs: string
    try { abs = new URL(href, base.match(/^[a-z]+:/i) ? base : `http://${base}`).toString().replace(/#.*$/, '') } catch { return }
    if (opts.sameSite && host) {
      const h = (() => { try { return new URL(abs).hostname.replace(/^www\./, '') } catch { return '' } })()
      if (h !== host && !h.endsWith(`.${host}`)) return
    }
    let k = kind
    if (k === 'page') k = IMAGE_EXT.test(abs) ? 'image' : MEDIA_EXT.test(abs) ? 'media' : FILE_EXT.test(abs) ? 'file' : 'page'
    if (!out.has(abs)) out.set(abs, { url: abs, kind: k, ...(text ? { text } : {}) })
  }
  for (const m of html.matchAll(/<a\s[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const text = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100)
    add(m[1], 'page', text || undefined)
  }
  for (const m of html.matchAll(/<img\s[^>]*?src\s*=\s*["']([^"']+)["']/gi)) add(m[1], 'image')
  for (const m of html.matchAll(/<script\s[^>]*?src\s*=\s*["']([^"']+)["']/gi)) add(m[1], 'script')
  for (const m of html.matchAll(/<link\s[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>/gi)) add(m[1], /stylesheet/i.test(m[0]) ? 'style' : 'page')
  for (const m of html.matchAll(/<(?:source|video|audio|embed)\s[^>]*?src\s*=\s*["']([^"']+)["']/gi)) add(m[1], 'media')
  return [...out.values()]
}

/** An HTML page as readable text: scripts, styles and the Wayback toolbar dropped, tags stripped. */
export function htmlText(html: string): { title: string | null; text: string } {
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1].replace(/\s+/g, ' ').trim() || null
  const text = html
    .replace(/<!-- BEGIN WAYBACK TOOLBAR INSERT -->[\s\S]*?<!-- END WAYBACK TOOLBAR INSERT -->/g, '')
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article|header|footer|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim()
  return { title, text }
}

// ─── archive.org items ────────────────────────────────────────────────────────

export const ITEM_FIELDS = ['identifier', 'title', 'mediatype', 'collection', 'creator', 'date', 'description', 'downloads', 'item_size'] as const

export function itemSearchUrl(q: { query: string; mediatype?: string; collection?: string; sort?: string; rows?: number; page?: number }): string {
  const parts = [q.query.trim() || '*']
  if (q.mediatype) parts.push(`mediatype:(${q.mediatype})`)
  if (q.collection) parts.push(`collection:(${q.collection})`)
  const p = new URLSearchParams()
  p.set('q', parts.join(' AND '))
  for (const f of ITEM_FIELDS) p.append('fl[]', f)
  if (q.sort) p.append('sort[]', q.sort)
  p.set('rows', String(Math.max(1, Math.min(q.rows ?? 50, 500))))
  p.set('page', String(Math.max(1, q.page ?? 1)))
  p.set('output', 'json')
  return `${ARCHIVE}/advancedsearch.php?${p.toString()}`
}

export function parseItemSearch(json: any) {
  const r = json?.response
  return {
    total: Number(r?.numFound ?? 0),
    items: (r?.docs || []).map((d: any) => ({
      identifier: d.identifier,
      title: Array.isArray(d.title) ? d.title[0] : d.title,
      mediatype: d.mediatype,
      collection: [].concat(d.collection || []).slice(0, 5),
      creator: [].concat(d.creator || []).slice(0, 3),
      date: d.date,
      downloads: d.downloads,
      bytes: d.item_size,
      description: typeof d.description === 'string' ? d.description.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 300) : undefined,
      page: `${ARCHIVE}/details/${d.identifier}`,
    })),
  }
}

export function itemMetadataUrl(identifier: string): string {
  return `${ARCHIVE}/metadata/${encodeURIComponent(identifier.trim())}`
}

export function itemFileUrl(identifier: string, name: string): string {
  return `${ARCHIVE}/download/${encodeURIComponent(identifier)}/${name.split('/').map(encodeURIComponent).join('/')}`
}

/** An item's metadata as a model reads it: what it is and its files (originals first), with links. */
export function parseItem(json: any, opts: { files?: number } = {}) {
  if (!json || !json.metadata) throw new Error('No such archive.org item (or it is dark)')
  const m = json.metadata
  const id = m.identifier
  const files = (json.files || []) as any[]
  const ordered = [...files.filter((f) => f.source === 'original'), ...files.filter((f) => f.source !== 'original')]
  return {
    identifier: id,
    title: m.title,
    mediatype: m.mediatype,
    collection: [].concat(m.collection || []),
    creator: m.creator,
    date: m.date,
    description: typeof m.description === 'string' ? m.description.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 1500) : m.description,
    subject: m.subject,
    page: `${ARCHIVE}/details/${id}`,
    fileCount: files.length,
    bytes: Number(json.item_size ?? 0) || files.reduce((n, f) => n + (Number(f.size) || 0), 0),
    files: ordered.slice(0, opts.files ?? 100).map((f) => ({
      name: f.name, format: f.format, source: f.source, bytes: f.size ? Number(f.size) : null, ...(f.length ? { seconds: Number(f.length) } : {}),
      url: itemFileUrl(id, f.name),
    })),
  }
}

// ─── Pacing ───────────────────────────────────────────────────────────────────

export type LaneState = { next: number; backoffUntil?: number; strikes?: number }

/**
 * When the next request in a lane may start, and the lane's new state. The state is shared by
 * every process (a store on disk), so two runs at once still keep to one rate.
 */
export function claimSlot(lane: LaneState | undefined, now: number, interval: number): { at: number; lane: LaneState } {
  const s = lane || { next: 0 }
  const at = Math.max(now, s.next || 0, s.backoffUntil || 0)
  return { at, lane: { ...s, next: at + interval } }
}

/** A 429 (or a 503 with Retry-After): the lane stops for the server's wait, else a doubling backoff. */
export function strike(lane: LaneState | undefined, now: number, retryAfterSeconds?: number | null): LaneState {
  const s = lane || { next: 0 }
  const strikes = (s.strikes || 0) + 1
  const wait = retryAfterSeconds && retryAfterSeconds > 0
    ? retryAfterSeconds * 1000
    : Math.min(BACKOFF_MAX, BACKOFF_START * 2 ** (strikes - 1))
  return { ...s, strikes, backoffUntil: now + wait }
}

/** A request that went through: the strikes are forgiven. */
export function clearStrikes(lane: LaneState | undefined): LaneState {
  const s = lane || { next: 0 }
  return s.strikes ? { next: s.next } : s
}

/** One run's name from what it downloads: `example.com-blog-2016-2018`. */
export function runName(q: Pick<CdxQuery, 'url' | 'from' | 'to'>): string {
  const target = q.url.replace(/^https?:\/\//i, '').replace(/^\*\./, '').replace(/\*$/, '').replace(/^www\./, '')
  const slug = target.replace(/[^a-z0-9.]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 60) || 'archive'
  const span = [cdxTime(q.from)?.slice(0, 8), cdxTime(q.to)?.slice(0, 8)].filter(Boolean).join('-')
  return span ? `${slug}-${span}` : slug
}
