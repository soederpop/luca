import { describe, expect, test } from 'bun:test'
import { linesJson } from '../lib/research-sessions.ts'

describe('research sessions', () => {
  const result = { summary: { total: 2 }, captures: [{ url: 'a.com/x.pdf', at: 1 }, { url: 'a.com/y.html', at: 2 }], more: true }

  test('each item of a listing is on its own line', () => {
    const lines = linesJson(result).split('\n')
    expect(lines.filter((l) => l.includes('x.pdf'))).toEqual(['{"url":"a.com/x.pdf","at":1},'])
  })

  test('the stored text is still the same JSON', () => {
    expect(JSON.parse(linesJson(result))).toEqual(result)
    expect(JSON.parse(linesJson([1, 2]))).toEqual([1, 2])
    expect(JSON.parse(linesJson({ empty: [] }))).toEqual({ empty: [] })
    expect(linesJson('plain')).toBe('"plain"')
  })
})
