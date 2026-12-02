/**
 * Pure rules for the reverseImage feature: what the image argument is, what kind of file the bytes
 * are, the requests to Google Cloud Vision and TinEye, and their answers as a model reads them.
 * No network here. `bun test test/reverse-image.test.ts`.
 */

export const ENGINES = ['vision', 'tineye'] as const
export type Engine = (typeof ENGINES)[number]

export const SORTS = ['best', 'oldest', 'newest', 'biggest'] as const
export type Sort = (typeof SORTS)[number]

/** Cloud Vision takes 10 MB of JSON, and base64 adds a third: 7 MB of picture is the most that fits. */
export const MAX_BYTES = 7_000_000

/** The image argument: a URL to fetch, or a file of the project. */
export function imageSource(input: string): { kind: 'url' | 'file'; value: string } {
  const s = input.trim()
  return /^https?:\/\//i.test(s) ? { kind: 'url', value: s } : { kind: 'file', value: s }
}

/** The picture format the first bytes say, or null: a bot check page saved as .jpg is not a picture. */
export function imageFormat(head: Uint8Array): 'jpg' | 'png' | 'gif' | 'webp' | 'bmp' | 'tiff' | null {
  const b = head
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to))
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg'
  if (b[0] === 0x89 && ascii(1, 4) === 'PNG') return 'png'
  if (ascii(0, 4) === 'GIF8') return 'gif'
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp'
  if (ascii(0, 2) === 'BM') return 'bmp'
  if (ascii(0, 4) === 'II*\0' || ascii(0, 4) === 'MM\0*') return 'tiff'
  return null
}

// ─── Google Cloud Vision, Web Detection ────────────────────────────────────

export const VISION_URL = 'https://vision.googleapis.com/v1/images:annotate'

/** One image, one feature. The bytes go in the body, so Google never has to reach the picture's host. */
export function visionBody(base64: string, limit: number) {
  return { requests: [{ image: { content: base64 }, features: [{ type: 'WEB_DETECTION', maxResults: limit }] }] }
}

/** A Web Detection answer: the pages that show the picture, then the copies of it. */
export function readVision(json: any, limit: number): Record<string, any> {
  const top = json?.error
  const r = json?.responses?.[0]
  const err = top || r?.error
  if (err) return { error: `Cloud Vision: ${err.message || err.status || JSON.stringify(err)}` }
  if (!r) return { error: 'Cloud Vision gave no answer' }
  const w = r.webDetection || {}
  const urls = (list: any[] | undefined) => (list || []).map((i) => i.url).filter(Boolean).slice(0, limit)
  const pages = (w.pagesWithMatchingImages || []).slice(0, limit).map((p: any) => ({
    page: p.url, ...(p.pageTitle ? { title: String(p.pageTitle).replace(/<[^>]+>/g, '') } : {}),
    // A full match is the same picture (any size); a partial one is a crop or an edit of it.
    ...(p.fullMatchingImages?.length ? { full: urls(p.fullMatchingImages) } : {}),
    ...(p.partialMatchingImages?.length ? { partial: urls(p.partialMatchingImages) } : {}),
  }))
  return {
    guess: (w.bestGuessLabels || []).map((l: any) => l.label).filter(Boolean),
    about: (w.webEntities || []).filter((e: any) => e.description).slice(0, 10).map((e: any) => e.description),
    pages,
    fullMatches: urls(w.fullMatchingImages),
    partialMatches: urls(w.partialMatchingImages),
    similar: urls(w.visuallySimilarImages),
    found: pages.length + (w.fullMatchingImages?.length || 0) + (w.partialMatchingImages?.length || 0) > 0,
  }
}

// ─── TinEye ────────────────────────────────────────────────────────────────

export const TINEYE_URL = 'https://api.tineye.com/rest'

/** TinEye's sort and order for ours. `oldest` is the one an archive wants: who had the picture first. */
export function tineyeParams(o: { limit: number; sort?: Sort }): Record<string, string> {
  const by: Record<Sort, [string, string]> = { best: ['score', 'desc'], oldest: ['crawl_date', 'asc'], newest: ['crawl_date', 'desc'], biggest: ['size', 'desc'] }
  const [sort, order] = by[o.sort || 'best']
  return { limit: String(o.limit), offset: '0', sort, order }
}

/** A TinEye search answer: one match per copy of the picture, each with the pages it was seen on. */
export function readTinEye(json: any, limit: number): Record<string, any> {
  if (!json || typeof json !== 'object') return { error: 'TinEye gave no answer' }
  if (json.code !== 200) return { error: `TinEye: ${(json.messages || []).join(' ') || `code ${json.code}`}` }
  const matches = (json.results?.matches || []).slice(0, limit).map((m: any) => {
    const seen = (m.backlinks || []).map((b: any) => b.crawl_date).filter(Boolean).sort()
    return {
      domain: m.domain, score: Math.round(m.score * 10) / 10, size: `${m.width}x${m.height}`, format: m.format,
      ...(seen.length ? { firstSeen: seen[0] } : {}),
      ...(m.tags?.length ? { tags: m.tags } : {}),
      // The copy's own URL is in its backlinks; image_url is TinEye's thumbnail of it.
      pages: (m.backlinks || []).slice(0, 5).map((b: any) => ({ page: b.backlink, image: b.url, seen: b.crawl_date })),
    }
  })
  const s = json.stats || {}
  return { total: s.total_results ?? matches.length, shown: matches.length, stock: s.total_stock ?? 0, collection: s.total_collection ?? 0, matches, found: matches.length > 0 }
}

/** What is left of the TinEye account's prepaid searches. */
export function readTinEyeRemaining(json: any): Record<string, any> {
  if (!json || json.code !== 200) return { error: `TinEye: ${(json?.messages || []).join(' ') || 'no answer'}` }
  const r = json.results || {}
  return { remaining: r.total_remaining_searches ?? 0, expires: (r.bundles || []).map((b: any) => b.expire_date).filter(Boolean).sort()[0] }
}
