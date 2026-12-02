/**
 * Pure rules for the webPages feature: what a fetched page is, links grouped by kind, and the
 * answer read out of a Firecrawl scrape. No network here. `bun test test/web-pages.test.ts`.
 */
import { extractLinks } from './internet-archive.ts'

/** A URL as typed, with https:// in front when it has no scheme. */
export function pageUrl(input: string): string {
  return /^[a-z]+:\/\//i.test(input) ? input : `https://${input}`
}

/** The mimetype of a content-type header, without its parameters. */
export function mimeOf(contentType: string | null | undefined): string {
  return (contentType || '').split(';')[0].trim().toLowerCase()
}

/** How to read a body: as a page (html), as plain text, or not at all (binary). */
export function bodyKind(mimetype: string, head: string): 'html' | 'text' | 'binary' {
  if (/html|xml/.test(mimetype) || /^\s*<(!doctype|html)/i.test(head)) return 'html'
  if (/^text\/|json|javascript|csv/.test(mimetype)) return 'text'
  return 'binary'
}

/** True when a page's HTML and short text look like a bot check rather than the page. */
export function looksLikeBotCheck(html: string, textLength: number): boolean {
  return /just a moment|attention required|cf-chl|captcha/i.test(html.slice(0, 20000)) && textLength < 1500
}

/** Links by kind, each list cut to `limit`, with counts. */
export function groupLinks(links: ReturnType<typeof extractLinks>, limit = 80) {
  const by: Record<string, any[]> = {}
  for (const l of links) (by[l.kind] ||= []).push(l.text ? { url: l.url, text: l.text } : l.url)
  const counts = Object.fromEntries(Object.entries(by).map(([k, v]) => [k, v.length]))
  return { counts, ...Object.fromEntries(Object.entries(by).map(([k, v]) => [k, v.slice(0, limit)])) }
}

/** The body of a Firecrawl scrape request (v2, or v1 on older APIs). */
export function scrapeBody(url: string, links: boolean) {
  return { url, formats: links ? ['markdown', 'links'] : ['markdown'], timeout: 60000 }
}

/** A Firecrawl scrape answer as a readWebPage answer, or `{ url, error }` when it failed. */
export function readScrape(j: any, url: string, opts: { maxChars: number; links: boolean; status?: number }) {
  if (!j?.success) return { url, error: `Firecrawl could not render it: ${j?.error || opts.status || 'no answer'}` }
  const md = String(j.data?.markdown ?? '')
  const finalUrl = j.data?.metadata?.sourceURL || url
  const out: Record<string, any> = {
    url, finalUrl, status: j.data?.metadata?.statusCode ?? null, rendered: true,
    title: j.data?.metadata?.title ?? null, text: md.slice(0, opts.maxChars), cut: md.length > opts.maxChars,
  }
  if (opts.links) {
    // Firecrawl answers bare URLs. Each becomes an empty <a></a>: extractLinks needs the closing tag.
    const html = (j.data?.links ?? []).map((l: string) => `<a href="${String(l).replace(/"/g, '&quot;')}"></a>`).join('')
    out.links = groupLinks(extractLinks(html, finalUrl))
  }
  return out
}
