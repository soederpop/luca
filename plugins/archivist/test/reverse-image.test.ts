import { describe, expect, test } from 'bun:test'
import { imageFormat, imageSource, readTinEye, readTinEyeRemaining, readVision, tineyeParams, visionBody } from '../lib/reverse-image.ts'

const bytes = (...parts: (number | string)[]) => new Uint8Array(parts.flatMap((p) => (typeof p === 'number' ? [p] : [...p].map((c) => c.charCodeAt(0)))))

describe('reverse image', () => {
  test('the image is a URL to fetch or a file of the project', () => {
    expect(imageSource(' https://x.org/a.jpg ')).toEqual({ kind: 'url', value: 'https://x.org/a.jpg' })
    expect(imageSource('media/internet-archive/web/a.jpg')).toEqual({ kind: 'file', value: 'media/internet-archive/web/a.jpg' })
  })

  test('the format comes from the first bytes, and a page is not a picture', () => {
    expect(imageFormat(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe('jpg')
    expect(imageFormat(bytes(0x89, 'PNG\r\n'))).toBe('png')
    expect(imageFormat(bytes('GIF89a'))).toBe('gif')
    expect(imageFormat(bytes('RIFF', 0, 0, 0, 0, 'WEBP'))).toBe('webp')
    expect(imageFormat(bytes('<!DOCTYPE html>'))).toBe(null)
    expect(imageFormat(new Uint8Array(0))).toBe(null)
  })

  test('the Vision request carries the bytes and asks for web detection only', () => {
    expect(visionBody('QUJD', 5)).toEqual({ requests: [{ image: { content: 'QUJD' }, features: [{ type: 'WEB_DETECTION', maxResults: 5 }] }] })
  })

  test('a Vision answer becomes pages, matches and a guess, cut to the limit', () => {
    const r = readVision({ responses: [{ webDetection: {
      bestGuessLabels: [{ label: 'melon cat' }],
      webEntities: [{ description: 'Cat', score: 1 }, { score: 0.2 }],
      pagesWithMatchingImages: [
        { url: 'https://a.org/p', pageTitle: '<b>Cat</b> pictures', fullMatchingImages: [{ url: 'https://a.org/c.jpg' }] },
        { url: 'https://b.org/p', partialMatchingImages: [{ url: 'https://b.org/crop.jpg' }] },
      ],
      fullMatchingImages: [{ url: 'https://a.org/c.jpg' }, { url: 'https://c.org/c.jpg' }],
      visuallySimilarImages: [{ url: 'https://d.org/other.jpg' }],
    } }] }, 1)
    expect(r).toMatchObject({ found: true, guess: ['melon cat'], about: ['Cat'], fullMatches: ['https://a.org/c.jpg'], partialMatches: [], similar: ['https://d.org/other.jpg'] })
    expect(r.pages).toEqual([{ page: 'https://a.org/p', title: 'Cat pictures', full: ['https://a.org/c.jpg'] }])
  })

  test('a Vision answer with no matches says so, and an error is an error', () => {
    expect(readVision({ responses: [{}] }, 20)).toMatchObject({ found: false, pages: [], fullMatches: [] })
    expect(readVision({ error: { code: 400, message: 'API key not valid.' } }, 20)).toEqual({ error: 'Cloud Vision: API key not valid.' })
    expect(readVision({ responses: [{ error: { message: 'Bad image data.' } }] }, 20)).toEqual({ error: 'Cloud Vision: Bad image data.' })
    expect(readVision(null, 20).error).toContain('no answer')
  })

  test('our sort becomes TinEye sort and order', () => {
    expect(tineyeParams({ limit: 20 })).toEqual({ limit: '20', offset: '0', sort: 'score', order: 'desc' })
    expect(tineyeParams({ limit: 5, sort: 'oldest' })).toMatchObject({ sort: 'crawl_date', order: 'asc' })
    expect(tineyeParams({ limit: 5, sort: 'newest' })).toMatchObject({ sort: 'crawl_date', order: 'desc' })
    expect(tineyeParams({ limit: 5, sort: 'biggest' })).toMatchObject({ sort: 'size', order: 'desc' })
  })

  test('a TinEye answer becomes matches with the first date each was seen', () => {
    const r = readTinEye({ code: 200, messages: [], stats: { total_results: 11085, total_stock: 4, total_collection: 164 }, results: { matches: [
      { domain: 'ct.kz', score: 89.54199, width: 531, height: 451, format: 'JPEG', tags: [], image_url: 'https://img.tineye.com/result/x', backlinks: [
        { backlink: 'http://bb.ct.kz/t2', crawl_date: '2008-02-29', url: 'http://bb.ct.kz/av.jpg' },
        { backlink: 'http://bb.ct.kz/t1', crawl_date: '2008-02-05', url: 'http://bb.ct.kz/av.jpg' },
      ] },
      { domain: 'b.org', score: 50, width: 1, height: 1, format: 'PNG', tags: ['stock'], backlinks: [] },
    ] } }, 1)
    expect(r).toMatchObject({ found: true, total: 11085, shown: 1, stock: 4, collection: 164 })
    expect(r.matches).toEqual([{
      domain: 'ct.kz', score: 89.5, size: '531x451', format: 'JPEG', firstSeen: '2008-02-05',
      pages: [{ page: 'http://bb.ct.kz/t2', image: 'http://bb.ct.kz/av.jpg', seen: '2008-02-29' }, { page: 'http://bb.ct.kz/t1', image: 'http://bb.ct.kz/av.jpg', seen: '2008-02-05' }],
    }])
  })

  test('a TinEye refusal is an error, and no matches is not', () => {
    expect(readTinEye({ code: 401, messages: ['Please provide a valid API key.'], results: [], stats: {} }, 20)).toEqual({ error: 'TinEye: Please provide a valid API key.' })
    expect(readTinEye(null, 20).error).toContain('no answer')
    expect(readTinEye({ code: 200, stats: { total_results: 0 }, results: { matches: [] } }, 20)).toMatchObject({ found: false, total: 0, matches: [] })
  })

  test('what is left of TinEye is the total and the first bundle to expire', () => {
    expect(readTinEyeRemaining({ code: 200, results: { total_remaining_searches: 57892, bundles: [{ expire_date: '2028-11-30 05:59:42 UTC' }, { expire_date: '2027-01-01 00:00:00 UTC' }] } })).toEqual({ remaining: 57892, expires: '2027-01-01 00:00:00 UTC' })
    expect(readTinEyeRemaining({ code: 401, messages: ['Please provide a valid API key.'] }).error).toContain('valid API key')
  })
})
