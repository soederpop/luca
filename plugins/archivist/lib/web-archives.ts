/**
 * Pure rules for the webArchives feature: web archives other than the Wayback Machine.
 *
 * - Memento archives with a pywb-style CDX index (prefix and domain queries): Arquivo.pt and the
 *   UK Web Archive. Archive-It answers only a link-format TimeMap (one exact URL).
 * - Common Crawl: a CDX index per crawl (about one a month since 2013), and the bytes of a capture as
 *   a byte range of a public WARC file on data.commoncrawl.org.
 * - Arquivo.pt's full-text search over its archived pages (the only archive with one).
 *
 * Measured 2026-11-27: these answer plain HTTPS. archive.today answers a bot page
 * (not here), and the Memento TimeTravel aggregator no longer resolves. `bun test test/web-archives.test.ts`.
 */

export type ArchiveId = 'arquivo' | 'ukwa' | 'archive-it'

export type ArchiveDef = {
  id: ArchiveId
  name: string
  /** pywb CDX endpoint (prefix/domain queries), when the archive opens one. */
  cdx: string | null
  /** Link-format TimeMap for one URL. */
  timemap: string
  /** Replay base: `<base>/<ts>id_/<url>` is the raw bytes, `<base>/<ts>/<url>` the player. */
  replay: string
  covers: string
}

export const ARCHIVES: Record<ArchiveId, ArchiveDef> = {
  arquivo: {
    id: 'arquivo',
    name: 'Arquivo.pt',
    cdx: 'https://arquivo.pt/wayback/cdx',
    timemap: 'https://arquivo.pt/wayback/timemap/link/',
    replay: 'https://arquivo.pt/wayback',
    covers: 'Portuguese web since 1996, plus a lot of the international web it crawled (and old IA collections); full-text search',
  },
  ukwa: {
    id: 'ukwa',
    name: 'UK Web Archive',
    cdx: 'https://www.webarchive.org.uk/archive/cdx',
    timemap: 'https://www.webarchive.org.uk/archive/timemap/link/',
    replay: 'https://www.webarchive.org.uk/archive',
    covers: 'The UK web since 2004 (open-access part); .uk sites best',
  },
  'archive-it': {
    id: 'archive-it',
    name: 'Archive-It',
    cdx: null,
    timemap: 'https://wayback.archive-it.org/all/timemap/link/',
    replay: 'https://wayback.archive-it.org/all',
    covers: 'Collections libraries, universities and NGOs built on archive.org\'s service (often things the Wayback Machine missed)',
  },
}

export const ARCHIVE_IDS = Object.keys(ARCHIVES) as ArchiveId[]

export type Memento = { archive: ArchiveId | 'commoncrawl'; timestamp: string; at: string; url: string; view: string; raw: string; mimetype?: string; status?: number | null; bytes?: number | null; digest?: string }

/** A date argument (2016, 2016-03, 20160315...) as a CDX timestamp prefix. */
export function stamp(d?: string): string | undefined {
  if (!d) return undefined
  const s = d.replace(/\D/g, '')
  return s || undefined
}

export function isoOf(ts: string): string {
  const t = ts.padEnd(14, '0')
  return `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}T${t.slice(8, 10)}:${t.slice(10, 12)}:${t.slice(12, 14)}Z`
}

export type CdxArgs = { url: string; matchType?: 'exact' | 'prefix' | 'host' | 'domain'; from?: string; to?: string; limit?: number; mimetypes?: string[]; status?: string[] }

/** A pywb CDX query URL (Arquivo.pt, UKWA, and Common Crawl's per-crawl index share the form). */
export function pywbCdxUrl(endpoint: string, a: CdxArgs): string {
  const p = new URLSearchParams({ url: a.url.replace(/^https?:\/\//i, ''), output: 'json' })
  if (a.matchType && a.matchType !== 'exact') p.set('matchType', a.matchType)
  const f = stamp(a.from)
  const t = stamp(a.to)
  if (f) p.set('from', f)
  if (t) p.set('to', t)
  if (a.limit) p.set('limit', String(a.limit))
  for (const m of a.mimetypes ?? []) p.append('filter', m.startsWith('!') ? `!mime:${m.slice(1).replace('*', '.*')}` : `~mime:${m.replace('*', '.*')}`)
  for (const s of a.status ?? []) p.append('filter', s.startsWith('!') ? `!status:${s.slice(1).replace(/x/g, '.')}` : `~status:${s.replace(/x/g, '.')}`)
  return `${endpoint}?${p}`
}

/** A pywb CDX JSON-lines answer as mementos of one archive. */
export function parseCdxLines(text: string, archive: ArchiveId): Memento[] {
  const def = ARCHIVES[archive]
  const out: Memento[] = []
  for (const line of text.split('\n')) {
    const l = line.trim()
    if (!l.startsWith('{')) continue
    let r: any
    try { r = JSON.parse(l) } catch { continue }
    if (!r.timestamp || !r.url) continue
    out.push({
      archive,
      timestamp: r.timestamp,
      at: isoOf(r.timestamp),
      url: r.url,
      mimetype: r.mime,
      status: /^\d+$/.test(r.status ?? '') ? Number(r.status) : null,
      bytes: /^\d+$/.test(r.length ?? '') ? Number(r.length) : null,
      digest: r.digest,
      view: `${def.replay}/${r.timestamp}/${r.url}`,
      raw: `${def.replay}/${r.timestamp}id_/${r.url}`,
    })
  }
  return out
}

const MONTHS: Record<string, string> = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' }

/** An RFC 1123 date ("Thu, 10 Apr 2008 16:24:45 GMT") as a 14-digit timestamp. */
export function httpDateStamp(d: string): string | null {
  const m = d.match(/(\d{1,2}) (\w{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2})/)
  if (!m || !MONTHS[m[2]]) return null
  return `${m[3]}${MONTHS[m[2]]}${m[1].padStart(2, '0')}${m[4]}${m[5]}${m[6]}`
}

/** A link-format TimeMap as mementos. The replay URL's own modifier (mp_, im_) is swapped for id_ in `raw`. */
export function parseLinkTimemap(text: string, archive: ArchiveId): { original: string | null; mementos: Memento[] } {
  const out: Memento[] = []
  let original: string | null = null
  for (const m of text.matchAll(/<([^>]+)>\s*;([^<]*)/g)) {
    const url = m[1]
    const attrs = m[2]
    const rel = attrs.match(/rel="([^"]+)"/)?.[1] ?? ''
    if (/\boriginal\b/.test(rel)) original = url
    if (!/\bmemento\b/.test(rel)) continue
    const dt = attrs.match(/datetime="([^"]+)"/)?.[1]
    const tsInUrl = url.match(/\/(\d{14})(?:[a-z]{2}_)?\/(.+)$/)
    const ts = tsInUrl?.[1] ?? (dt ? httpDateStamp(dt) : null)
    if (!ts) continue
    const orig = tsInUrl?.[2] ?? original ?? ''
    const base = ARCHIVES[archive].replay
    out.push({ archive, timestamp: ts, at: isoOf(ts), url: orig, view: `${base}/${ts}/${orig}`, raw: `${base}/${ts}id_/${orig}` })
  }
  return { original, mementos: out }
}

// ─── Common Crawl ────────────────────────────────────────────────────────

export const CC_INDEX = 'https://index.commoncrawl.org'
export const CC_DATA = 'https://data.commoncrawl.org'

export type Crawl = { id: string; name: string; cdx: string; from: string | null; to: string | null }

export function parseCollinfo(json: any): Crawl[] {
  return (Array.isArray(json) ? json : []).map((c: any) => ({ id: c.id, name: c.name, cdx: c['cdx-api'], from: c.from ?? null, to: c.to ?? null })).filter((c) => c.id && c.cdx)
}

/** The crawls a query covers: named ones, else those overlapping the period, newest first, at most `max`. */
export function pickCrawls(all: Crawl[], a: { crawls?: string[]; from?: string; to?: string; max?: number }): Crawl[] {
  if (a.crawls?.length) {
    const want = new Set(a.crawls.map((c) => (c.startsWith('CC-MAIN-') ? c : `CC-MAIN-${c}`)))
    return all.filter((c) => want.has(c.id))
  }
  const f = stamp(a.from)?.padEnd(8, '0')
  const t = stamp(a.to)?.padEnd(8, '9')
  const inRange = all.filter((c) => {
    // Old crawls have no dates in collinfo; their id holds the year (CC-MAIN-2013-20).
    const year = c.id.match(/CC-MAIN-(\d{4})/)?.[1]
    const cf = c.from ? c.from.replace(/\D/g, '').slice(0, 8) : year ? `${year}0101` : '00000000'
    const ct = c.to ? c.to.replace(/\D/g, '').slice(0, 8) : year ? `${year}1231` : '99999999'
    return (!f || ct >= f) && (!t || cf <= t)
  })
  return inRange.slice(0, a.max ?? 6)
}

export type CcCapture = Memento & { crawl: string; filename: string; offset: number; length: number; languages?: string }

export function parseCcLines(text: string, crawl: string): CcCapture[] {
  const out: CcCapture[] = []
  for (const line of text.split('\n')) {
    const l = line.trim()
    if (!l.startsWith('{')) continue
    let r: any
    try { r = JSON.parse(l) } catch { continue }
    if (!r.filename || !r.offset || !r.length) continue
    out.push({
      archive: 'commoncrawl',
      crawl,
      timestamp: r.timestamp,
      at: isoOf(r.timestamp),
      url: r.url,
      mimetype: r['mime-detected'] || r.mime,
      status: /^\d+$/.test(r.status ?? '') ? Number(r.status) : null,
      bytes: null,
      digest: r.digest,
      filename: r.filename,
      offset: Number(r.offset),
      length: Number(r.length),
      languages: r.languages,
      // Common Crawl has no player. `raw` is the WARC record's byte range; commonCrawlSave unpacks it.
      view: `${CC_DATA}/${r.filename}#${r.offset},${r.length}`,
      raw: `${CC_DATA}/${r.filename}`,
    })
  }
  return out
}

/** Split one (already gunzipped) WARC response record into its WARC headers, HTTP status and headers, and the body. */
export function parseWarcRecord(buf: Uint8Array): { warc: Record<string, string>; status: number | null; http: Record<string, string>; body: Uint8Array } {
  const find = (from: number) => {
    for (let i = from; i < buf.length - 3; i++) {
      if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i
    }
    return -1
  }
  const dec = new TextDecoder('latin1')
  const headers = (s: string) => {
    const h: Record<string, string> = {}
    for (const line of s.split(/\r\n/).slice(1)) {
      const i = line.indexOf(':')
      if (i > 0) h[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
    }
    return h
  }
  const w = find(0)
  if (w < 0) throw new Error('Not a WARC record')
  const warc = headers(dec.decode(buf.subarray(0, w)))
  const hStart = w + 4
  const h = find(hStart)
  if (h < 0 || !/^HTTP\//.test(dec.decode(buf.subarray(hStart, hStart + 5)))) return { warc, status: null, http: {}, body: buf.subarray(hStart) }
  const head = dec.decode(buf.subarray(hStart, h))
  const status = Number(head.match(/^HTTP\/[\d.]+\s+(\d{3})/)?.[1] ?? NaN)
  const declared = Number(warc['content-length'])
  const end = Number.isFinite(declared) ? Math.min(buf.length, hStart + declared) : buf.length
  return { warc, status: Number.isFinite(status) ? status : null, http: headers(head), body: buf.subarray(h + 4, end) }
}

// ─── Arquivo.pt full-text search ─────────────────────────────────────────

export function arquivoSearchUrl(a: { query: string; from?: string; to?: string; site?: string; type?: string; limit?: number; offset?: number }): string {
  const p = new URLSearchParams({ q: a.query, maxItems: String(a.limit ?? 50), prettyPrint: 'false' })
  const f = stamp(a.from)
  const t = stamp(a.to)
  if (f) p.set('from', f.padEnd(14, '0'))
  if (t) p.set('to', t.padEnd(14, '9'))
  if (a.site) p.set('siteSearch', a.site.replace(/^https?:\/\//i, ''))
  if (a.type) p.set('type', a.type)
  if (a.offset) p.set('offset', String(a.offset))
  return `https://arquivo.pt/textsearch?${p}`
}

export function parseArquivoSearch(json: any) {
  return {
    estimated: json?.estimated_nr_results ?? null,
    next: json?.next_page ?? null,
    results: (json?.response_items ?? []).map((r: any) => ({
      title: r.title ?? '',
      url: r.originalURL,
      at: r.tstamp ? isoOf(String(r.tstamp)) : null,
      timestamp: r.tstamp ? String(r.tstamp) : null,
      mimetype: r.mimeType ?? null,
      snippet: String(r.snippet ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim(),
      view: r.linkToArchive,
      raw: r.linkToNoFrame ?? (r.tstamp && r.originalURL ? `${ARCHIVES.arquivo.replay}/${r.tstamp}id_/${r.originalURL}` : null),
    })),
  }
}
