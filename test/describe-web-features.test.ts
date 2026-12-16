import { describe, it, expect } from 'bun:test'
import { join } from 'node:path'

// `luca describe` had its own list of browser features, and six of them were
// missing from it. The browser container's own registry is the truth.

const REPO = join(import.meta.dir, '..')

async function run(...args: string[]) {
  const proc = Bun.spawn(['bun', ...args], { cwd: REPO, stdout: 'pipe', stderr: 'pipe' })
  const out = await new Response(proc.stdout).text()
  expect(await proc.exited).toBe(0)
  return out
}

describe('luca describe features --platform web', () => {
  it('lists every feature the browser container has', async () => {
    const registered = JSON.parse(await run('-e', `
      const { WebContainer } = await import('./src/web/container.ts')
      console.log(JSON.stringify(new WebContainer({}).features.available))
      process.exit(0)
    `)) as string[]
    expect(registered.length).toBeGreaterThan(10)

    const text = await run('run', 'src/cli/cli.ts', 'describe', 'features', '--platform', 'web')
    const listed = [...text.matchAll(/^### (\w+)/gm)].map((match) => match[1]!)
    expect(listed.sort()).toEqual(registered.sort())
  }, 60000)
})
