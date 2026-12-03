import { describe, it, expect, afterAll } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { AGIContainer } from '../src/agi/container.server'

/**
 * The tools took one argument string and split it on spaces with no shell,
 * so a quoted argument reached the program with its quotes on. The examples
 * in the tools' own schema (`sed -n "10,30p" file`, `awk '{print $1}' file`,
 * `rg -n "two words" src/`) all failed, and rg with no path waited on stdin.
 */
describe('codingTools arguments', () => {
  const dir = mkdtempSync(join(tmpdir(), 'luca-coding-tools-'))
  writeFileSync(join(dir, 'notes.txt'), 'one two three\nfour five six\nseven eight nine\n')
  const container = new AGIContainer({ cwd: dir })
  const tools = container.feature('codingTools') as any

  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('splits like a shell: quotes group, a backslash keeps a character', () => {
    expect(tools._splitArgs(`-n "10,30p" file`)).toEqual(['-n', '10,30p', 'file'])
    expect(tools._splitArgs(`'{print $1}'  a\\ b ""`)).toEqual(['{print $1}', 'a b', ''])
    expect(tools._splitArgs(`"say \\"hi\\"" it's`)).toEqual(['say "hi"', 'its'])
    expect(tools._splitArgs('   ')).toEqual([])
  })

  it('runs the quoted forms an agent writes', async () => {
    expect(await tools.sed({ args: '-n "2,2p" notes.txt' })).toBe('four five six\n')
    expect(await tools.awk({ args: `'{print $2}' notes.txt` })).toBe('two\nfive\neight\n')
    expect(await tools.cat({ args: 'notes.txt' })).toContain('seven eight nine')
  })

  it('does not hand the string to a shell', async () => {
    const out = await tools.cat({ args: 'notes.txt; echo INJECTED' })
    expect(out).not.toContain('INJECTED\n')
    expect(out).toContain('[exit code:')
  })

  it('rg takes a quoted pattern, and returns with no path given', async () => {
    const quoted = await tools.rg({ args: '-n "five six" notes.txt' })
    const bare = await tools.rg({ args: '-l seven' })
    // rg may not be installed: then both say so and exit 127 instead of hanging.
    if (quoted.includes('[exit code: 127]')) {
      expect(bare).toContain('[exit code: 127]')
      return
    }
    expect(quoted).toContain('2:four five six')
    expect(bare).toContain('notes.txt')
  }, 15000)
})
