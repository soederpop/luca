import { describe, it, expect, afterAll, beforeAll } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { NodeContainer } from '../src/node/container'

/**
 * Keyword search matches words in text, so it needs no model. It used to
 * throw "no embedding provider is available" on a machine with none, and it
 * threw an FTS5 syntax error for a plain question ("what is a bicycle?").
 * Both hit a person's first "ask your documents" build.
 */
describe('contentDb keyword search with no embedding provider', () => {
  const dir = mkdtempSync(join(tmpdir(), 'luca-cdb-keyword-'))
  const home = mkdtempSync(join(tmpdir(), 'luca-cdb-home-'))
  const saved: Record<string, string | undefined> = {}
  const env = { OPENAI_API_KEY: '', LUCA_EMBEDDING_API_KEY: '', LUCA_EMBEDDING_BASE_URL: '', LUCA_EMBEDDING_PROVIDER: 'openai', LUCA_HOME: home }
  let db: any

  beforeAll(async () => {
    for (const [name, value] of Object.entries(env)) { saved[name] = process.env[name]; if (value) process.env[name] = value; else delete process.env[name] }
    mkdirSync(join(dir, 'docs/guides'), { recursive: true })
    writeFileSync(join(dir, 'docs/guides/repairs.md'), '# Repairs\n\nHow we fix a bicycle. A flat-tire takes ten minutes.\n')
    writeFileSync(join(dir, 'docs/guides/hours.md'), '# Hours\n\nThe shop opens at nine.\n')
    const container = new NodeContainer({ cwd: dir })
    db = container.feature('contentDb', { rootPath: join(dir, 'docs') }) as any
    await db.load()
  })

  afterAll(() => {
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value }
    rmSync(dir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  })

  it('finds a word with no provider and no index', async () => {
    const results = await db.search('bicycle')
    expect(results.map((r: any) => r.pathId)).toEqual(['guides/repairs'])
    expect(results[0].snippet).toContain('>>>bicycle<<<')
  })

  it('takes a plain question and a hyphenated word', async () => {
    expect((await db.search('what is a bicycle?')).map((r: any) => r.pathId)).toContain('guides/repairs')
    expect((await db.search('flat-tire')).map((r: any) => r.pathId)).toEqual(['guides/repairs'])
    expect(await db.search('???')).toEqual([])
  })

  it('still reads FTS5 syntax when it is given', async () => {
    expect((await db.search('bicycle OR nine')).map((r: any) => r.pathId).sort()).toEqual(['guides/hours', 'guides/repairs'])
    expect(await db.search('bicycle nine')).toEqual([])
  })

  it('sees a changed document after reload', async () => {
    writeFileSync(join(dir, 'docs/guides/hours.md'), '# Hours\n\nThe shop opens at nine. Tandem rental is on Sunday.\n')
    await db.reload()
    expect((await db.search('tandem')).map((r: any) => r.pathId)).toEqual(['guides/hours'])
  })

  it('the assistant tool falls back to the words of the question', async () => {
    const found = await db.semanticSearch({ query: 'how long does a flat tire take?' })
    expect(found.note).toContain('keyword search')
    expect(found.results[0].pathId).toBe('guides/repairs')
  })

  it('search by meaning still says what is missing', async () => {
    await expect(db.vectorSearch('bicycle')).rejects.toThrow(/embedding provider/)
  })
})
