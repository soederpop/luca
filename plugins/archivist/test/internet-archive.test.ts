import { describe, expect, test } from 'bun:test'
import {
  BACKOFF_START, capturePath, cdxPagesUrl, cdxTime, cdxUrl, claimSlot, clearStrikes, extractLinks, htmlText,
  itemSearchUrl, normalizeTarget, parseAvailable, parseCdx, parseItem, parseWaybackLink, rawUrl, runName, strike,
  summarize, timestampIso,
} from '../lib/internet-archive.ts'

describe('dates', () => {
  test('dashes become CDX digits', () => {
    expect(cdxTime('2016')).toBe('2016')
    expect(cdxTime('2016-03')).toBe('201603')
    expect(cdxTime('2016-3-5')).toBe('20160305')
    expect(cdxTime('2016-03-15T12:30')).toBe('201603151230')
    expect(cdxTime('20160315123456')).toBe('20160315123456')
    expect(cdxTime(undefined)).toBeUndefined()
    expect(() => cdxTime('March 2016')).toThrow('Not a date')
  })
  test('timestamps read as ISO', () => {
    expect(timestampIso('20160315123456')).toBe('2016-03-15T12:34:56Z')
    expect(timestampIso('2016')).toBe('2016-01-01T00:00:00Z')
  })
})

describe('cdx query', () => {
  test('wildcards pick the match type', () => {
    expect(normalizeTarget('*.example.com')).toEqual({ url: 'example.com', matchType: 'domain' })
    expect(normalizeTarget('https://example.com/blog/*')).toEqual({ url: 'example.com/blog/', matchType: 'prefix' })
    expect(normalizeTarget('example.com', 'host').matchType).toBe('host')
    expect(normalizeTarget('example.com/a').matchType).toBe('exact')
  })
  test('filters, collapse and resume key', () => {
    const u = new URL(cdxUrl({
      url: 'example.com', matchType: 'domain', from: '2015', to: '2018-06',
      mimetypes: ['application/pdf', 'image/*', '!text/html'], status: ['2xx'], collapse: 'url', limit: 1000, resumeKey: 'abc',
    }))
    const p = u.searchParams
    expect(p.get('matchType')).toBe('domain')
    expect(p.get('from')).toBe('2015')
    expect(p.get('to')).toBe('201806')
    expect(p.getAll('filter')).toEqual(['mimetype:application/pdf|image/.*', '!mimetype:text/html', 'statuscode:2..'])
    expect(p.get('collapse')).toBe('urlkey')
    expect(p.get('limit')).toBe('1000')
    expect(p.get('showResumeKey')).toBe('true')
    expect(p.get('resumeKey')).toBe('abc')
    expect(p.get('fl')).toBe('timestamp,original,mimetype,statuscode,digest,length')
  })
  test('index page mode drops limit and resume key', () => {
    const p = new URL(cdxUrl({ url: 'example.com', matchType: 'domain', page: 3, limit: 10, resumeKey: 'x' })).searchParams
    expect(p.get('page')).toBe('3')
    expect(p.get('limit')).toBeNull()
    expect(p.get('resumeKey')).toBeNull()
    expect(p.get('showResumeKey')).toBeNull()
  })
  test('pages query', () => {
    expect(cdxPagesUrl({ url: 'example.com', matchType: 'domain' })).toContain('showNumPages=true')
  })
})

describe('cdx answer', () => {
  // The shape web.archive.org answered on 2026-11-26.
  const body = JSON.stringify([
    ['timestamp', 'original', 'mimetype', 'statuscode', 'digest', 'length'],
    ['20150101000457', 'http://www.example.com/', 'warc/revisit', '-', 'B2LT', '525'],
    ['20150102000000', 'http://example.com/a.pdf', 'application/pdf', '200', 'X', '9000'],
    [],
    ['eJxLzs_VSa1IzC3ISdXUVzAyMDQ1MARCA2NLAwMAfzcHhg'],
  ])
  test('rows, revisits and the resume key', () => {
    const { captures, resumeKey } = parseCdx(body)
    expect(captures).toHaveLength(2)
    expect(captures[0].status).toBeNull()
    expect(captures[1]).toMatchObject({ status: 200, length: 9000, mimetype: 'application/pdf', raw: 'https://web.archive.org/web/20150102000000id_/http://example.com/a.pdf' })
    expect(resumeKey).toBe('eJxLzs_VSa1IzC3ISdXUVzAyMDQ1MARCA2NLAwMAfzcHhg')
  })
  test('empty answers', () => {
    expect(parseCdx('')).toEqual({ captures: [], resumeKey: null })
    expect(parseCdx('[]')).toEqual({ captures: [], resumeKey: null })
    expect(() => parseCdx('<html>busy</html>')).toThrow('not JSON')
  })
  test('summary', () => {
    const s = summarize(parseCdx(body).captures)
    expect(s).toMatchObject({ captures: 2, urls: 2, byStatus: { revisit: 1, '2xx': 1 } })
    expect(s.first).toBe('2015-01-01T00:04:57Z')
  })
})

describe('availability and links', () => {
  test('closest snapshot', () => {
    const c = parseAvailable({ archived_snapshots: { closest: { status: '200', available: true, url: 'http://web.archive.org/web/20170101062319/http://www.example.com/', timestamp: '20170101062319' } } })
    expect(c).toMatchObject({ url: 'http://www.example.com/', status: 200, raw: rawUrl('20170101062319', 'http://www.example.com/') })
    expect(parseAvailable({ archived_snapshots: {} })).toBeNull()
  })
  test('a wayback link', () => {
    expect(parseWaybackLink('https://web.archive.org/web/20160315id_/http://x.com/a?b=1')).toEqual({ timestamp: '20160315', url: 'http://x.com/a?b=1' })
    expect(parseWaybackLink('http://x.com')).toBeNull()
  })
})

describe('capture paths', () => {
  test('pages, files and queries', () => {
    expect(capturePath('http://www.example.com/', { mimetype: 'text/html' })).toBe('example.com/index.html')
    expect(capturePath('http://example.com', { mimetype: 'text/html' })).toBe('example.com/index.html')
    expect(capturePath('http://example.com/blog/post', { mimetype: 'text/html' })).toBe('example.com/blog/post.html')
    expect(capturePath('http://example.com/files/Report%202016.pdf', { mimetype: 'application/pdf' })).toBe('example.com/files/Report 2016.pdf')
    expect(capturePath('http://example.com/view.php?id=3', { mimetype: 'text/html' })).toBe('example.com/view_id_3.php.html')
    expect(capturePath('http://example.com/a.jpg', { timestamp: '20160101', stamp: true })).toBe('example.com/a.20160101.jpg')
  })
  test('never leaves the folder', () => {
    const p = capturePath('http://example.com/../../etc/passwd')
    expect(p).toBe('example.com/etc/passwd')
    expect(capturePath('http://example.com/%2e%2e/x')).not.toContain('..')
  })
})

describe('pages', () => {
  const html = `<html><head><title> My  Site </title><link rel="stylesheet" href="/s.css"><script src="/web/20160101js_/http://example.com/app.js"></script></head>
  <body><a href="/web/20160101000000/http://example.com/about">About <b>us</b></a>
  <a href="files/report.pdf">Report</a><a href="https://other.org/x">Out</a><a href="mailto:a@b.c">m</a>
  <img src="//web.archive.org/web/20160101im_/http://example.com/logo.png"><video src="/clip.mp4"></video>
  <script>var x = 1</script><p>Hello &amp; welcome</p></body></html>`
  test('links unwrapped, resolved and kinded', () => {
    const links = extractLinks(html, 'http://example.com/index.html')
    const by = Object.fromEntries(links.map((l) => [l.url, l.kind]))
    expect(by['http://example.com/about']).toBe('page')
    expect(by['http://example.com/files/report.pdf']).toBe('file')
    expect(by['http://example.com/logo.png']).toBe('image')
    expect(by['http://example.com/app.js']).toBe('script')
    expect(by['http://example.com/s.css']).toBe('style')
    expect(by['http://example.com/clip.mp4']).toBe('media')
    expect(links.find((l) => l.url.endsWith('/about'))?.text).toBe('About us')
    expect(links.some((l) => l.url.startsWith('mailto'))).toBe(false)
    expect(extractLinks(html, 'http://example.com/', { sameSite: true }).some((l) => l.url.includes('other.org'))).toBe(false)
  })
  test('text', () => {
    const t = htmlText(html)
    expect(t.title).toBe('My Site')
    expect(t.text).toContain('Hello & welcome')
    expect(t.text).not.toContain('var x')
  })
})

describe('items', () => {
  test('search url', () => {
    const p = new URL(itemSearchUrl({ query: 'grateful dead', mediatype: 'audio', rows: 10 })).searchParams
    expect(p.get('q')).toBe('grateful dead AND mediatype:(audio)')
    expect(p.getAll('fl[]')).toContain('identifier')
  })
  test('metadata: originals first', () => {
    const item = parseItem({
      metadata: { identifier: 'x1', title: 'T', mediatype: 'texts' },
      files: [{ name: 'a_djvu.txt', source: 'derivative', size: '5' }, { name: 'a.pdf', source: 'original', size: '10', format: 'PDF' }],
    })
    expect(item.files[0].name).toBe('a.pdf')
    expect(item.files[0].url).toBe('https://archive.org/download/x1/a.pdf')
    expect(item.bytes).toBe(15)
    expect(() => parseItem({})).toThrow('No such')
  })
})

describe('pacing', () => {
  test('slots are spaced and shared', () => {
    const a = claimSlot(undefined, 1000, 2500)
    expect(a.at).toBe(1000)
    const b = claimSlot(a.lane, 1200, 2500)
    expect(b.at).toBe(3500)
  })
  test('429 backs off, doubling, and Retry-After wins', () => {
    const s1 = strike(undefined, 0)
    expect(s1.backoffUntil).toBe(BACKOFF_START)
    const s2 = strike(s1, 0)
    expect(s2.backoffUntil).toBe(BACKOFF_START * 2)
    expect(strike(s2, 0, 30).backoffUntil).toBe(30_000)
    expect(claimSlot(s1, 10, 2500).at).toBe(BACKOFF_START)
    expect(clearStrikes(s2)).toEqual({ next: 0 })
  })
  test('run names', () => {
    expect(runName({ url: '*.example.com', from: '2016', to: '2018-06-01' })).toBe('example.com-2016-20180601')
    expect(runName({ url: 'https://www.example.com/blog/*' })).toBe('example.com-blog')
  })
})
