import { describe, expect, test } from 'bun:test'
import { exactTerms, imageUrlVariants, mentions, parseSearx, searxUrl } from '../lib/web-search.ts'

describe('searxUrl', () => {
  test('asks for JSON with the filters', () => {
    const u = new URL(searxUrl('http://127.0.0.1:8888/', { query: '"abc"', categories: ['images'], engines: ['bing images'], page: 2, timeRange: 'year' }))
    expect(u.pathname).toBe('/search')
    expect(u.searchParams.get('format')).toBe('json')
    expect(u.searchParams.get('q')).toBe('"abc"')
    expect(u.searchParams.get('categories')).toBe('images')
    expect(u.searchParams.get('engines')).toBe('bing images')
    expect(u.searchParams.get('pageno')).toBe('2')
    expect(u.searchParams.get('time_range')).toBe('year')
  })
})

describe('exactTerms', () => {
  test('quoted parts', () => expect(exactTerms('"foo bar" baz "qux"')).toEqual(['foo bar', 'qux']))
  test('a lone hash counts as quoted', () => expect(exactTerms('323e69_d53d1128145b')).toEqual(['323e69_d53d1128145b']))
  test('plain words do not', () => expect(exactTerms('old mill pond')).toEqual([]))
  test('a long word without digits does not', () => expect(exactTerms('antidisestablishment')).toEqual([]))
})

describe('parseSearx', () => {
  const json = {
    results: [
      { title: 'Other', url: 'https://a.example/x', content: 'nothing here', engines: ['bing'], score: 1.234 },
      { title: 'Hit', url: 'https://b.example/p?img=323E69_D53D', content: 'x', engines: ['google', 'brave'] },
      { title: 'Broken brave link', url: 'http:///go/v1/AbC', content: '323e69_d53d', engines: ['brave'] },
      { title: 'Dup', url: 'https://a.example/x', content: '', engines: ['ddg'] },
      { title: 'Pic', url: 'https://c.example/page', img_src: 'https://c.example/323e69_d53d~mv2.jpg', thumbnail_src: 'https://c.example/t.jpg', content: '' },
    ],
    answers: ['an answer'],
    suggestions: ['s1'],
    unresponsive_engines: [['wikidata', 'Suspended: access denied']],
  }
  test('checks the exact term, sorts matches first, drops relative and duplicate links', () => {
    const a = parseSearx(json, { query: '"323e69_d53d"' })
    expect(a.results.map((r) => r.title)).toEqual(['Hit', 'Pic', 'Other'])
    expect(a.results.map((r) => r.exact)).toEqual([true, true, false])
    expect(a.results[2].score).toBe(1.23)
    expect(a.results[1].image).toBe('https://c.example/323e69_d53d~mv2.jpg')
    expect(a.unresponsive).toEqual([{ engine: 'wikidata', why: 'Suspended: access denied' }])
    expect(a.answers).toEqual(['an answer'])
  })
  test('exactOnly keeps only matches and counts the rest', () => {
    const a = parseSearx(json, { query: '"323e69_d53d"', exactOnly: true })
    expect(a.results.length).toBe(2)
    expect(a.dropped).toBe(1)
  })
  test('no exact field without terms', () => {
    expect(parseSearx(json, { query: 'pond' }).results[0].exact).toBeUndefined()
  })
  test('mentions reads the URL decoded', () => {
    expect(mentions({ url: 'https://x.example/a%20b' }, ['a b'])).toBe(true)
  })
})

describe('imageUrlVariants', () => {
  test('Wix: the bare media file, the owner and the hash', () => {
    const v = imageUrlVariants('https://static.wixstatic.com/media/323e69_d53d1128145b4c1973ac300db475d83~mv2.jpg/v1/fill/w_800,h_600,al_c,q_85/a.jpg')
    expect(v.cdn).toBe('wix')
    expect(v.original).toBe('https://static.wixstatic.com/media/323e69_d53d1128145b4c1973ac300db475d83~mv2.jpg')
    expect(v.archivePrefix).toBe('static.wixstatic.com/media/323e69_d53d1128145b4c1973ac300db475d83~mv2.jpg')
    expect(v.searchTerms).toContain('323e69_d53d1128145b4c1973ac300db475d83')
    expect(v.searchTerms).toContain('d53d1128145b4c1973ac300db475d83')
  })
  test('Squarespace drops the format', () => {
    const v = imageUrlVariants('https://images.squarespace-cdn.com/content/v1/abc/123/photo.jpg?format=750w')
    expect(v.original).toBe('https://images.squarespace-cdn.com/content/v1/abc/123/photo.jpg')
    expect(v.variants).toContain('https://images.squarespace-cdn.com/content/v1/abc/123/photo.jpg?format=original')
  })
  test('WordPress drops the size suffix', () => {
    expect(imageUrlVariants('https://blog.example.com/wp-content/uploads/2019/03/pond-300x200.jpg').original).toBe('https://blog.example.com/wp-content/uploads/2019/03/pond.jpg')
    expect(imageUrlVariants('https://blog.example.com/wp-content/uploads/2019/03/pond-scaled.jpg').original).toBe('https://blog.example.com/wp-content/uploads/2019/03/pond.jpg')
  })
  test('WordPress Photon points at the origin', () => {
    expect(imageUrlVariants('https://i0.wp.com/blog.example.com/wp-content/uploads/a.jpg?resize=300%2C200').original).toBe('https://blog.example.com/wp-content/uploads/a.jpg')
  })
  test('Shopify drops the size', () => {
    expect(imageUrlVariants('https://cdn.shopify.com/s/files/1/0/products/shirt_800x600_crop_center.jpg?v=12').original).toBe('https://cdn.shopify.com/s/files/1/0/products/shirt.jpg')
  })
  test('Cloudinary drops the transforms', () => {
    expect(imageUrlVariants('https://res.cloudinary.com/demo/image/upload/c_fill,w_300,h_200/v1571218039/sample.jpg').original).toBe('https://res.cloudinary.com/demo/image/upload/v1571218039/sample.jpg')
  })
  test('Blogger asks for s0', () => {
    expect(imageUrlVariants('https://1.bp.blogspot.com/-abc/XYZ/AAA/def/s1600/pond.jpg').original).toBe('https://1.bp.blogspot.com/-abc/XYZ/AAA/def/s0/pond.jpg')
  })
  test('Twitter asks for orig', () => {
    const v = imageUrlVariants('https://pbs.twimg.com/media/FxYz123abc?format=jpg&name=small')
    expect(v.original).toBe('https://pbs.twimg.com/media/FxYz123abc?format=jpg&name=orig')
    expect(v.archivePrefix).toBe('pbs.twimg.com/media/FxYz123abc')
  })
  test('Tumblr asks for 1280', () => {
    expect(imageUrlVariants('https://64.media.tumblr.com/abc/tumblr_n1x2y3z4_500.jpg').original).toBe('https://64.media.tumblr.com/abc/tumblr_n1x2y3z4_1280.jpg')
  })
  test('a resize query string on any host', () => {
    expect(imageUrlVariants('https://img.example.com/a/b.jpg?w=400&auto=format').original).toBe('https://img.example.com/a/b.jpg')
  })
  test('an original says so', () => {
    const v = imageUrlVariants('example.com/a/photo.jpg')
    expect(v.original).toBe('https://example.com/a/photo.jpg')
    expect(v.cdn).toBeNull()
    expect(v.notes.join(' ')).toMatch(/already be the original/)
  })
})
