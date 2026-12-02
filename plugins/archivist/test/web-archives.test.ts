import { describe, expect, test } from 'bun:test'
import { gzipSync } from 'bun'
import {
  arquivoSearchUrl, httpDateStamp, parseArquivoSearch, parseCcLines, parseCdxLines, parseCollinfo, parseLinkTimemap,
  parseWarcRecord, pickCrawls, pywbCdxUrl,
} from '../lib/web-archives.ts'

describe('pywbCdxUrl', () => {
  test('match type, period and filters', () => {
    const u = new URL(pywbCdxUrl('https://arquivo.pt/wayback/cdx', { url: 'https://bbc.co.uk/news', matchType: 'prefix', from: '2008-03', to: '2009', limit: 5, mimetypes: ['image/*', '!text/html'], status: ['2xx'] }))
    expect(u.searchParams.get('url')).toBe('bbc.co.uk/news')
    expect(u.searchParams.get('matchType')).toBe('prefix')
    expect(u.searchParams.get('from')).toBe('200803')
    expect(u.searchParams.get('to')).toBe('2009')
    expect(u.searchParams.getAll('filter')).toEqual(['~mime:image/.*', '!mime:text/html', '~status:2..'])
  })
  test('exact sends no match type', () => {
    expect(new URL(pywbCdxUrl('https://x/cdx', { url: 'a.com' })).searchParams.has('matchType')).toBe(false)
  })
})

describe('parseCdxLines', () => {
  test('pywb JSON lines', () => {
    const text = '{"urlkey": "uk,co,bbc)/news", "timestamp": "20080428103443", "url": "http://www.bbc.co.uk/news", "mime": "text/html", "status": "302", "digest": "X", "length": "0"}\n\nnot json\n'
    const [m] = parseCdxLines(text, 'ukwa')
    expect(m.at).toBe('2008-04-28T10:34:43Z')
    expect(m.status).toBe(302)
    expect(m.view).toBe('https://www.webarchive.org.uk/archive/20080428103443/http://www.bbc.co.uk/news')
    expect(m.raw).toBe('https://www.webarchive.org.uk/archive/20080428103443id_/http://www.bbc.co.uk/news')
  })
})

describe('parseLinkTimemap', () => {
  test('mementos with raw links', () => {
    const text = `<https://arquivo.pt/wayback/timemap/link/http://www.bbc.co.uk/>; rel="self"; type="application/link-format"; from="Fri, 15 Feb 2008 02:28:32 GMT",
<https://arquivo.pt/wayback/http://www.bbc.co.uk/>; rel="timegate",
<http://www.bbc.co.uk/>; rel="original",
<https://arquivo.pt/wayback/20080215022832mp_/http://www.bbc.co.uk/>; rel="first memento"; datetime="Fri, 15 Feb 2008 02:28:32 GMT"; collection="x",
<https://arquivo.pt/wayback/20090101000000mp_/http://www.bbc.co.uk/>; rel="memento"; datetime="Thu, 01 Jan 2009 00:00:00 GMT"`
    const t = parseLinkTimemap(text, 'arquivo')
    expect(t.original).toBe('http://www.bbc.co.uk/')
    expect(t.mementos.map((m) => m.timestamp)).toEqual(['20080215022832', '20090101000000'])
    expect(t.mementos[0].raw).toBe('https://arquivo.pt/wayback/20080215022832id_/http://www.bbc.co.uk/')
  })
  test('http dates', () => expect(httpDateStamp('Thu, 1 Jan 2009 03:04:05 GMT')).toBe('20090101030405'))
})

describe('Common Crawl', () => {
  const crawls = parseCollinfo([
    { id: 'CC-MAIN-2026-47', name: 'Nov 2026', 'cdx-api': 'https://index.commoncrawl.org/CC-MAIN-2026-47-index', from: '2026-11-06T12:17:38', to: '2026-11-19T07:53:09' },
    { id: 'CC-MAIN-2020-05', name: 'Jan 2020', 'cdx-api': 'https://index.commoncrawl.org/CC-MAIN-2020-05-index', from: '2020-01-17T00:00:00', to: '2020-01-29T00:00:00' },
    { id: 'CC-MAIN-2013-20', name: 'Summer 2013', 'cdx-api': 'https://index.commoncrawl.org/CC-MAIN-2013-20-index' },
  ])
  test('picks by name, by period, or the newest', () => {
    expect(pickCrawls(crawls, { crawls: ['2020-05'] }).map((c) => c.id)).toEqual(['CC-MAIN-2020-05'])
    expect(pickCrawls(crawls, { from: '2019', to: '2021' }).map((c) => c.id)).toEqual(['CC-MAIN-2020-05'])
    expect(pickCrawls(crawls, { to: '2013' }).map((c) => c.id)).toEqual(['CC-MAIN-2013-20'])
    expect(pickCrawls(crawls, { max: 1 }).map((c) => c.id)).toEqual(['CC-MAIN-2026-47'])
  })
  test('index lines', () => {
    const [c] = parseCcLines('{"timestamp": "20261111103224", "url": "https://paulgraham.com/articles.html", "mime": "text/html", "mime-detected": "text/html", "status": "200", "digest": "XQ", "length": "8143", "offset": "419656008", "filename": "crawl-data/a.warc.gz"}', 'CC-MAIN-2026-47')
    expect(c.offset).toBe(419656008)
    expect(c.length).toBe(8143)
    expect(c.crawl).toBe('CC-MAIN-2026-47')
    expect(c.status).toBe(200)
  })
  test('a WARC record splits into headers and body', () => {
    const body = '<html><title>Hi</title></html>'
    const http = `HTTP/1.1 200 OK\r\ncontent-type: text/html\r\n\r\n${body}`
    const rec = `WARC/1.0\r\nWARC-Type: response\r\nWARC-Date: 2026-11-11T10:32:24Z\r\nContent-Length: ${http.length}\r\n\r\n${http}\r\n\r\n`
    const p = parseWarcRecord(new Uint8Array(Bun.gunzipSync(gzipSync(new TextEncoder().encode(rec)))))
    expect(p.warc['warc-date']).toBe('2026-11-11T10:32:24Z')
    expect(p.status).toBe(200)
    expect(p.http['content-type']).toBe('text/html')
    expect(new TextDecoder().decode(p.body)).toBe(body)
  })
})

describe('Arquivo.pt text search', () => {
  test('url and answer', () => {
    const u = new URL(arquivoSearchUrl({ query: '"paul graham"', site: 'https://paulgraham.com', from: '2005', to: '2010', limit: 5 }))
    expect(u.searchParams.get('siteSearch')).toBe('paulgraham.com')
    expect(u.searchParams.get('from')).toBe('20050000000000')
    expect(u.searchParams.get('to')).toBe('20109999999999')
    const r = parseArquivoSearch({ estimated_nr_results: 3, response_items: [{ title: 'T', originalURL: 'https://a.com/', tstamp: '20180410210310', snippet: 'a <em>b</em>', linkToArchive: 'https://arquivo.pt/wayback/20180410210310/https://a.com/' }] })
    expect(r.estimated).toBe(3)
    expect(r.results[0].snippet).toBe('a b')
    expect(r.results[0].raw).toBe('https://arquivo.pt/wayback/20180410210310id_/https://a.com/')
  })
})
