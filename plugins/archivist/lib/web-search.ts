/**
 * Pure rules for the webSearch feature: SearXNG queries and answers, the exact-phrase check
 * (engines drop quotes, so a hash search is checked against what came back), and the original
 * file behind a resized CDN image URL (Wix, Squarespace, WordPress, Shopify, Cloudinary,
 * Blogger, Twitter, Tumblr...). No network here. `bun test test/web-search.test.ts`.
 */

export const CATEGORIES = ['general', 'images', 'videos', 'news', 'files', 'it', 'science', 'social media', 'map', 'music'] as const
export type Category = (typeof CATEGORIES)[number]

export const TIME_RANGES = ['day', 'week', 'month', 'year'] as const
export type TimeRange = (typeof TIME_RANGES)[number]

export type SearchQuery = {
  query: string
  categories?: Category[]
  engines?: string[]
  page?: number
  timeRange?: TimeRange
  language?: string
}

/** The SearXNG JSON search URL for a query. */
export function searxUrl(base: string, q: SearchQuery): string {
  const p = new URLSearchParams({ q: q.query, format: 'json', safesearch: '0' })
  if (q.categories?.length) p.set('categories', q.categories.join(','))
  if (q.engines?.length) p.set('engines', q.engines.join(','))
  if (q.page && q.page > 1) p.set('pageno', String(q.page))
  if (q.timeRange) p.set('time_range', q.timeRange)
  if (q.language) p.set('language', q.language)
  return `${base.replace(/\/+$/, '')}/search?${p}`
}

/** The phrases a query asks for exactly: every "quoted" part. A lone long token (a hash, an id) counts too. */
export function exactTerms(query: string): string[] {
  const quoted = [...query.matchAll(/"([^"]+)"/g)].map((m) => m[1].trim()).filter(Boolean)
  if (quoted.length) return quoted
  const t = query.trim()
  // One token of 12+ characters with digits in it is an identifier: nothing but the exact string helps.
  if (!/\s/.test(t) && t.length >= 12 && /\d/.test(t) && /[a-z]/i.test(t)) return [t]
  return []
}

export type SearchResult = {
  title: string
  url: string
  snippet: string
  engines: string[]
  score: number | null
  published: string | null
  image: string | null
  thumbnail: string | null
  /** Every exact term is in the title, the snippet or the URL. Absent when the query has none. */
  exact?: boolean
}

export type SearchAnswer = {
  query: string
  results: SearchResult[]
  /** Results dropped by the exact check (only with `exactOnly`). */
  dropped: number
  answers: string[]
  suggestions: string[]
  corrections: string[]
  unresponsive: { engine: string; why: string }[]
  terms: string[]
}

const norm = (s: string) => s.toLowerCase()

/** Whether a result names every term (case-insensitive, URL-decoded). */
export function mentions(r: { title?: string; snippet?: string; url?: string; image?: string | null }, terms: string[]): boolean {
  let url = r.url || ''
  try { url = decodeURIComponent(url) } catch {}
  const hay = norm([r.title, r.snippet, url, r.image].filter(Boolean).join(' \n '))
  return terms.every((t) => hay.includes(norm(t)))
}

/** A result URL a model can open: absolute http(s). Brave answers relative redirects ("http:///go/v1/..."). */
function usable(url: unknown): url is string {
  if (typeof url !== 'string' || /^https?:\/\/\//i.test(url)) return false
  try {
    const u = new URL(url)
    return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname
  } catch { return false }
}

/** A SearXNG JSON answer as results, with the exact check applied. */
export function parseSearx(json: any, opts: { query: string; exactOnly?: boolean; limit?: number } ): SearchAnswer {
  const terms = exactTerms(opts.query)
  const seen = new Set<string>()
  const all: SearchResult[] = []
  for (const r of json?.results ?? []) {
    const url = usable(r.url) ? r.url : usable(r.img_src) ? r.img_src : null
    if (!url || seen.has(url)) continue
    seen.add(url)
    const res: SearchResult = {
      title: String(r.title ?? '').trim(),
      url,
      snippet: String(r.content ?? '').replace(/\s+/g, ' ').trim(),
      engines: Array.isArray(r.engines) ? r.engines : r.engine ? [r.engine] : [],
      score: typeof r.score === 'number' ? Math.round(r.score * 100) / 100 : null,
      published: r.publishedDate || null,
      image: usable(r.img_src) ? r.img_src : null,
      thumbnail: usable(r.thumbnail_src) ? r.thumbnail_src : usable(r.thumbnail) ? r.thumbnail : null,
    }
    if (terms.length) res.exact = mentions(res, terms)
    all.push(res)
  }
  // Exact matches first, then the engines' order.
  const sorted = terms.length ? [...all.filter((r) => r.exact), ...all.filter((r) => !r.exact)] : all
  const kept = opts.exactOnly && terms.length ? sorted.filter((r) => r.exact) : sorted
  const limited = opts.limit ? kept.slice(0, opts.limit) : kept
  return {
    query: opts.query,
    results: limited,
    dropped: sorted.length - kept.length,
    answers: (json?.answers ?? []).map((a: any) => (typeof a === 'string' ? a : a?.answer ?? a?.content ?? '')).filter(Boolean),
    suggestions: json?.suggestions ?? [],
    corrections: json?.corrections ?? [],
    unresponsive: (json?.unresponsive_engines ?? []).map((u: any) => (Array.isArray(u) ? { engine: String(u[0]), why: String(u[1]) } : { engine: String(u), why: '' })),
    terms,
  }
}

// ─── The original behind a resized image URL ─────────────────────────────

export type ImageVariants = {
  /** The URL as given, normalized. */
  given: string
  /** The best guess at the original file (no resize), or the URL itself when nothing was stripped. */
  original: string
  /** Other forms worth trying, best first (larger sizes, other hosts serving the same file). */
  variants: string[]
  /** Which CDN rule matched. */
  cdn: string | null
  /** A Wayback/Common Crawl prefix query that catches every resized copy of the file. */
  archivePrefix: string
  /** Strings worth a web search in quotes: the file's id and name. */
  searchTerms: string[]
  notes: string[]
}

function fileName(path: string): string {
  return path.split('/').filter(Boolean).pop() || ''
}

/**
 * The original file behind a CDN image URL that a site resized, cropped or re-encoded on the fly,
 * plus the archive prefix that catches every copy and the ids worth searching for.
 */
export function imageUrlVariants(input: string): ImageVariants {
  const given = /^[a-z]+:\/\//i.test(input.trim()) ? input.trim() : `https://${input.trim()}`
  const u = new URL(given)
  const host = u.hostname.toLowerCase()
  const notes: string[] = []
  const variants: string[] = []
  let original = given
  let cdn: string | null = null
  let prefix: string | null = null
  const terms = new Set<string>()

  // Wix: /media/<owner>_<hash>~mv2.<ext>/v1/fill/w_800,h_600,.../<name>.<ext>
  if (host.endsWith('wixstatic.com') || host.endsWith('wixmp.com')) {
    const m = u.pathname.match(/^\/media\/([^/]+?\.(?:jpe?g|png|gif|webp|avif|bmp|tiff?|svg))(?:\/|$)/i)
    if (m) {
      cdn = 'wix'
      original = `https://static.wixstatic.com/media/${m[1]}`
      prefix = `static.wixstatic.com/media/${m[1]}`
      const id = m[1].replace(/~mv2.*$/i, '').replace(/\.[a-z0-9]+$/i, '')
      terms.add(id)
      const hash = id.split('_')[1]
      if (hash && hash.length >= 16) terms.add(hash)
      const owner = id.split('_')[0]
      if (owner && owner !== id) notes.push(`"${owner}" is the Wix site owner's id: every file that site uploaded starts with it (archive prefix static.wixstatic.com/media/${owner}_).`)
      variants.push(`https://static.wixstatic.com/media/${m[1]}/v1/fill/w_4000,h_4000,al_c,q_100/${m[1]}`)
      notes.push('Wix still serves the original at the bare /media/<file> URL while the site exists; the /v1/... part is a resize made on request.')
    }
  }
  // Squarespace: images.squarespace-cdn.com/.../name.jpg?format=750w
  else if (host.endsWith('squarespace-cdn.com') || host.endsWith('squarespace.com')) {
    cdn = 'squarespace'
    original = `${u.origin}${u.pathname}`
    variants.push(`${original}?format=original`, `${original}?format=2500w`)
  }
  // Cloudinary: /<cloud>/image/upload/<transforms>/v123/<id>.<ext>
  else if (host.endsWith('cloudinary.com')) {
    const m = u.pathname.match(/^(\/[^/]+\/(?:image|video)\/(?:upload|fetch|private|authenticated))\/(.*)$/)
    if (m) {
      cdn = 'cloudinary'
      const parts = m[2].split('/')
      const vAt = parts.findIndex((p) => /^v\d+$/.test(p))
      const rest = vAt >= 0 ? parts.slice(vAt) : parts.filter((p) => !/[a-z]_[^/]*,|^[a-z]{1,3}_[^/]+$/.test(p))
      original = `${u.origin}${m[1]}/${rest.join('/')}`
      const id = fileName(rest.join('/')).replace(/\.[a-z0-9]+$/i, '')
      if (id) terms.add(id)
    }
  }
  // Shopify: /files/name_800x600_crop_center.jpg?v=123
  else if (host.endsWith('shopify.com') || host.endsWith('shopifycdn.com') || /\/cdn\/shop\//.test(u.pathname)) {
    cdn = 'shopify'
    const path = u.pathname.replace(/_(?:\d+x\d*|\d*x\d+|pico|icon|thumb|small|compact|medium|large|grande|original|master)(?:_crop_[a-z]+)?(?:@\d+x)?(?=\.[a-z0-9]+$)/i, '')
    original = `${u.origin}${path}`
  }
  // Blogger / Googleusercontent: /s1600/, /w640-h480/, =s800 at the end
  else if (host.endsWith('blogspot.com') || host.endsWith('googleusercontent.com') || host.endsWith('bp.blogspot.com')) {
    cdn = 'blogger'
    let path = u.pathname.replace(/\/(?:s\d+(?:-[a-z0-9-]+)?|w\d+-h\d+(?:-[a-z0-9-]+)?)\/(?=[^/]+$)/i, '/s0/')
    path = path.replace(/=[swh]\d+[^/]*$/i, '=s0')
    original = `${u.origin}${path}`
  }
  // Twitter / X: pbs.twimg.com/media/<id>?format=jpg&name=small
  else if (host === 'pbs.twimg.com') {
    cdn = 'twitter'
    const id = fileName(u.pathname).replace(/[.:].*$/, '')
    const ext = u.searchParams.get('format') || fileName(u.pathname).split('.')[1]?.split(':')[0] || 'jpg'
    original = `https://pbs.twimg.com/media/${id}?format=${ext}&name=orig`
    variants.push(`https://pbs.twimg.com/media/${id}.${ext}:orig`, `https://pbs.twimg.com/media/${id}?format=${ext}&name=4096x4096`)
    prefix = `pbs.twimg.com/media/${id}`
    terms.add(id)
  }
  // Tumblr: tumblr_<id>_500.jpg
  else if (/(^|\.)media\.tumblr\.com$/.test(host)) {
    cdn = 'tumblr'
    const name = fileName(u.pathname)
    const m = name.match(/^(tumblr_[a-z0-9]+(?:_r\d)?)_\d+(\.[a-z0-9]+)$/i)
    if (m) {
      original = given.replace(name, `${m[1]}_1280${m[2]}`)
      variants.push(given.replace(name, `${m[1]}_raw${m[2]}`))
      terms.add(m[1])
      prefix = `${host}${u.pathname.replace(name, m[1])}`
    }
  }
  // WordPress Photon: i0.wp.com/<host>/<path>?resize=...
  else if (/^i\d\.wp\.com$/.test(host)) {
    cdn = 'wordpress-photon'
    original = `https://${u.pathname.replace(/^\//, '')}`
    variants.push(`http://${u.pathname.replace(/^\//, '')}`)
  }

  // WordPress (any host): name-300x200.jpg, name-scaled.jpg, ?resize= / ?w=
  if (!cdn && /\/wp-content\/uploads\//.test(u.pathname)) {
    cdn = 'wordpress'
    const path = u.pathname.replace(/-(?:\d+x\d+|scaled|e\d{10,})(?=\.[a-z0-9]+$)/i, '')
    original = `${u.origin}${path}`
  }
  // Anything else: a query string that only sizes the picture.
  if (!cdn && u.search && /[?&](w|h|width|height|resize|fit|size|quality|q|format|fm|auto|dpr|crop)=/i.test(u.search)) {
    cdn = 'query-resize'
    original = `${u.origin}${u.pathname}`
    notes.push('The query string looked like resize parameters (imgix, Fastly, Next.js and similar); the path alone is the original.')
  }

  const o = new URL(original)
  const name = fileName(o.pathname)
  if (name && name.length >= 8) terms.add(decodeURIComponent(name))
  if (!prefix) prefix = `${o.hostname}${o.pathname}`
  if (original === given) notes.push('No resize rule matched: this may already be the original.')
  return {
    given,
    original,
    variants: [...new Set(variants.filter((v) => v !== original))],
    cdn,
    archivePrefix: prefix,
    searchTerms: [...terms],
    notes,
  }
}

/** What a live fetch answered, in a model's words. */
export function describeFetchError(err: any, url: string): string {
  const msg = err?.message || String(err)
  if (/ECONNREFUSED|ENOTFOUND|getaddrinfo|Unable to connect/i.test(msg)) return `Could not reach ${url}: ${msg}`
  if (/abort|timeout/i.test(msg)) return `${url} did not answer in time`
  return msg
}
