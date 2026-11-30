import { describe, it, expect } from 'bun:test'
import { ensureClaudeShim, CLAUDE_SHIM } from '../src/commands/bootstrap'
import { bootstrapFiles } from '../src/bootstrap/generated'

// In-memory fs and a ui that records what it printed.
const run = async (initial?: string) => {
  const files: Record<string, string> = initial === undefined ? {} : { 'CLAUDE.md': initial }
  const printed: string[] = []
  const say = (line: string) => { printed.push(line) }
  const fs = {
    exists: (p: string) => p in files,
    readFile: (p: string) => files[p],
    writeFileAsync: async (p: string, c: string) => { files[p] = c },
  }
  await ensureClaudeShim(fs, { print: { cyan: say, dim: say, yellow: say } }, 'CLAUDE.md')
  return { content: files['CLAUDE.md']!, printed: printed.join('\n') }
}

describe('bootstrap instruction files', () => {
  it('ships the instructions as AGENTS.md, with no CLAUDE.md template', () => {
    expect(bootstrapFiles.AGENTS).toContain('# Luca Project')
    expect(bootstrapFiles.CLAUDE).toBeUndefined()
  })

  it('writes a CLAUDE.md that only imports AGENTS.md', async () => {
    expect((await run()).content).toBe(CLAUDE_SHIM)
    expect(CLAUDE_SHIM.trim()).toBe('@AGENTS.md')
  })

  it('keeps a CLAUDE.md the project wrote, and says AGENTS.md will not load', async () => {
    const mine = '# Mine\n\nKeep me.\n'
    const { content, printed } = await run(mine)
    expect(content).toBe(mine)
    expect(printed).toContain('@AGENTS.md')
  })

  it('stays quiet when CLAUDE.md already imports AGENTS.md', async () => {
    const mine = '@AGENTS.md\n\n## Claude only\n'
    const { content, printed } = await run(mine)
    expect(content).toBe(mine)
    expect(printed).toContain('skipping')
  })
})
