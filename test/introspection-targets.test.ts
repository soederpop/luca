import { describe, it, expect } from 'bun:test'
import { Glob } from 'bun'
import { join } from 'node:path'
import { introspectionTargets } from '../src/introspection/targets'

// A helper outside the scanned sources registers fine, but `luca describe`
// answers "No description provided" for it. Nothing else catches that.

const root = join(import.meta.dir, '..')

/** Registered helpers the scan leaves out on purpose, and why. */
const EXEMPT: Record<string, string> = {
  'src/worker/features/': 'the Cloudflare worker runtime has its own build and no describe',
  'src/web/clients/socket.ts': 'shares the id clients.websocket with the node client, whose docs it would replace in describe',
}

describe('introspection targets', () => {
  it('cover every file that registers a helper', async () => {
    const sources = introspectionTargets.flatMap((t) => t.src)
    const covered = (file: string) => sources.some((src) => file === src || file.startsWith(`${src}/`))
    const missed: string[] = []
    let registering = 0
    for await (const path of new Glob('src/**/*.ts').scan(root)) {
      const file = path.replaceAll('\\', '/')
      if (/generated/.test(file)) continue
      const text = await Bun.file(join(root, file)).text()
      // Real static blocks only: not JSDoc examples, not code built in a template string.
      if (!/^[ \t]*static \{ ?(Feature|Client|Server)\.register\(this/m.test(text)) continue
      registering++
      if (covered(file) || Object.keys(EXEMPT).some((e) => file.startsWith(e))) continue
      missed.push(file)
    }
    expect(registering).toBeGreaterThan(50)
    expect(missed).toEqual([])
  })
})
