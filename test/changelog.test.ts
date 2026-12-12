import { describe, it, expect } from 'bun:test'
import type { NodeContainer } from '../src/node/container'
import { canReplaceNotes, publishChangelog } from '../scripts/lib/changelog'
import { ASSETS } from '../scripts/lib/local-release'

const AUTO = '**Full Changelog**: https://github.com/soederpop/luca/compare/v1.0.0...v1.2.0'

function fixture(o: { ci?: string | null; latest?: boolean; body?: string; version?: string; replies?: string[]; saved?: string; assets?: boolean } = {}) {
  const calls: string[][] = []
  const files: Record<string, string> = { '/scrub.txt': 'secretproduct\n' }
  if (o.saved) files['tmp/changelog/v1.2.0.md'] = o.saved
  const replies = [...(o.replies ?? ['- You can do a new thing.'])]
  const asks: string[] = []
  const proc = {
    async spawnAndCapture(command: string, args: string[]) {
      calls.push([command, ...args])
      const key = `${command} ${args[0]} ${args[1]}`
      let value: any = ''
      if (key.startsWith('gh repo')) value = { nameWithOwner: 'soederpop/luca' }
      if (key === 'gh release list') value = [
        { tagName: 'desktop-v1.2.0-9' },
        { tagName: 'v1.2.0', isDraft: !o.latest, isLatest: !!o.latest },
        { tagName: 'v1.1.0', isDraft: true },
        { tagName: 'v1.0.0', isLatest: !o.latest },
        { tagName: 'v0.9.0' },
      ]
      if (key === 'gh release view') value = { body: o.body ?? AUTO, url: 'u', assets: o.assets === false ? [] : ASSETS.map((name) => ({ name, size: 1 })) }
      if (key.startsWith('gh api')) value = { sha: 'abc' }
      if (key === 'gh run list') value = [
        { workflowName: 'Release', status: 'completed', conclusion: 'success', createdAt: '1' },
        ...(o.ci === null ? [] : [{ workflowName: 'CI', status: 'completed', conclusion: o.ci ?? 'success', createdAt: '1' }]),
      ]
      if (command === 'git' && args[0] === 'rev-parse') value = 'abc'
      if (command === 'git' && args[0] === 'log') value = '### a change'
      if (command === 'npm') value = '1.2.0'
      return { exitCode: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' }
    },
  }
  const fs = {
    readJson: () => ({ version: o.version ?? '1.2.0' }),
    existsSync: (path: string) => path in files,
    readFile: (path: string) => files[path],
    readFileAsync: async (path: string) => files[path],
    ensureFolder() {},
    writeFile(path: string, text: string) { files[path] = text },
  }
  const conversation = { async ask(text: string) { asks.push(text); return replies.shift() ?? 'secretproduct' } }
  const container = {
    feature: (name: string) => ({ proc, fs, conversation } as any)[name],
    paths: { resolve: (...parts: string[]) => parts.join('/') },
    os: { tmpdir: '/tmp', homedir: '/home' },
  } as unknown as NodeContainer
  const go = (options = {}) => publishChangelog(container, { scrub: '/scrub.txt', ...options })
  return { go, asks, files, calls, get edit() { return calls.find((c) => c[2] === 'edit') } }
}

describe('changelog', () => {
  it('attaches notes and marks a passing current version latest, counting from the last published release', async () => {
    const f = fixture()
    const result = await f.go()
    expect(result.previous).toBe('v1.0.0')
    expect(f.edit).toContain('--latest')
    expect(f.edit).toContain('--draft=false')
    expect(f.edit!.join(' ')).toContain('- You can do a new thing.')
  })

  for (const [why, options] of [
    ['CI failed', { ci: 'failure' }],
    ['CI never ran', { ci: null }],
    ['package.json moved on', { version: '1.3.0' }],
    ['binaries are missing', { assets: false }],
  ] as const) {
    it(`attaches notes but does not promote when ${why}`, async () => {
      const f = fixture(options)
      const result = await f.go({ tag: 'v1.2.0' })
      expect(result.blockers).toHaveLength(1)
      expect(f.edit).toContain('--notes')
      expect(f.edit).not.toContain('--latest')
      expect(f.edit).not.toContain('--draft=false')
    })
  }

  it('changes nothing on GitHub in a dry run and publishes the saved draft later', async () => {
    const f = fixture()
    await f.go({ dryRun: true })
    expect(f.edit).toBeUndefined()
    f.files['tmp/changelog/v1.2.0.md'] = '- Edited by hand.'
    await f.go()
    expect(f.asks).toHaveLength(1)
    expect(f.edit!.join(' ')).toContain('- Edited by hand.')
  })

  it('keeps notes a person wrote unless forced', async () => {
    const f = fixture({ body: 'My own words', latest: true })
    await f.go()
    expect(f.edit).toBeUndefined()
    await f.go({ force: true })
    expect(f.edit).toContain('--notes')
  })

  it('asks again when the notes name something private, then refuses', async () => {
    const f = fixture({ replies: ['SecretProduct', '- Fine.'] })
    await f.go()
    expect(f.edit!.join(' ')).not.toMatch(/secretproduct/i)
    const bad = fixture({ replies: ['secretproduct', 'secretproduct', 'secretproduct'] })
    await expect(bad.go()).rejects.toThrow('private')
    expect(bad.edit).toBeUndefined()
    await expect(fixture({ saved: 'secretproduct' }).go()).rejects.toThrow('private')
  })

  it('knows generated notes from written ones', () => {
    expect(canReplaceNotes('')).toBe(true)
    expect(canReplaceNotes(AUTO)).toBe(true)
    expect(canReplaceNotes('- x\n\n<!-- luca changelog -->')).toBe(true)
    expect(canReplaceNotes(`Written by hand\n\n${AUTO}`)).toBe(false)
  })
})
