import { describe, expect, test } from 'bun:test'
import { bodyKind, groupLinks, looksLikeBotCheck, mimeOf, pageUrl, readScrape, scrapeBody } from '../lib/web-pages.ts'
import { extractLinks } from '../lib/internet-archive.ts'

describe('web pages', () => {
  test('a URL without a scheme gets https', () => {
    expect(pageUrl('example.com/a')).toBe('https://example.com/a')
    expect(pageUrl('http://example.com')).toBe('http://example.com')
  })

  test('the mimetype drops its parameters', () => {
    expect(mimeOf('text/HTML; charset=utf-8')).toBe('text/html')
    expect(mimeOf(null)).toBe('')
  })

  test('a body is read as a page, as text or not at all', () => {
    expect(bodyKind('text/html', '')).toBe('html')
    expect(bodyKind('application/octet-stream', '<!DOCTYPE html><html>')).toBe('html')
    expect(bodyKind('application/json', '{')).toBe('text')
    expect(bodyKind('image/jpeg', '\xff\xd8')).toBe('binary')
  })

  test('a bot check is a short page with a challenge in it', () => {
    expect(looksLikeBotCheck('<title>Just a moment...</title>', 40)).toBe(true)
    expect(looksLikeBotCheck('<title>Just a moment...</title>', 5000)).toBe(false)
    expect(looksLikeBotCheck('<p>hello</p>', 40)).toBe(false)
  })

  test('links are grouped by kind with counts', () => {
    const g: any = groupLinks(extractLinks('<a href="/a">A</a><a href="/b.pdf">B</a><img src="/c.jpg">', 'https://example.com/'), 1)
    expect(g.counts.page).toBe(1)
    expect(g.counts.file).toBe(1)
    expect(g.counts.image).toBe(1)
  })

  test('the scrape asks for links only when wanted', () => {
    expect(scrapeBody('https://x.org', true).formats).toEqual(['markdown', 'links'])
    expect(scrapeBody('https://x.org', false).formats).toEqual(['markdown'])
  })

  test('a scrape answer becomes a page, cut to maxChars', () => {
    const j = { success: true, data: { markdown: 'abcdef', links: ['https://x.org/p', 'https://x.org/f.pdf'], metadata: { sourceURL: 'https://x.org/', statusCode: 200, title: 'X' } } }
    const r: any = readScrape(j, 'https://x.org', { maxChars: 3, links: true })
    expect(r).toMatchObject({ finalUrl: 'https://x.org/', status: 200, rendered: true, title: 'X', text: 'abc', cut: true })
    expect(r.links.counts.file).toBe(1)
  })

  test('a failed scrape is an error, never a page', () => {
    expect(readScrape({ success: false, error: 'timeout' }, 'https://x.org', { maxChars: 10, links: false })).toEqual({ url: 'https://x.org', error: 'Firecrawl could not render it: timeout' })
    expect(readScrape(null, 'https://x.org', { maxChars: 10, links: false, status: 502 }).error).toContain('502')
  })
})
