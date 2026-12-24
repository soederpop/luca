import { describe, it, expect, spyOn } from 'bun:test'
import container from '../src/node'

// What a client sees when it sends something the server cannot use, and what
// the author sees when an endpoint file is not mounted.

describe('express server and requests it cannot use', () => {
  it('answers a body that is not JSON with a JSON error and no stack trace', async () => {
    const server = container.server('express', { cached: false } as any)
    await server.useEndpointModules([{ path: '/echo', post: async (params) => params }])
    const port = await container.feature('networking').findOpenPort(4610)
    await server.start({ port })
    try {
      const response = await fetch(`http://127.0.0.1:${port}/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{bad json',
      })
      const text = await response.text()
      expect(response.status).toBe(400)
      expect(response.headers.get('content-type')).toContain('application/json')
      expect(JSON.parse(text)).toEqual({ error: 'The request body is not valid JSON' })
      expect(text).not.toContain(' at ')
    } finally {
      await server.stop()
    }
  })

  it('warns about an endpoint file that has handlers and no path', async () => {
    const fs = container.feature('fs')
    const dir = container.paths.resolve(container.os.tmpdir, `luca-endpoints-${container.utils.uuid()}`)
    fs.ensureFile(container.paths.resolve(dir, 'nopath.ts'), 'export async function get() { return { ok: true } }\n')
    fs.ensureFile(container.paths.resolve(dir, 'support.ts'), 'export const shared = 1\n')
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const server = container.server('express', { cached: false } as any)
      await server.useEndpoints(dir)
      const messages = warn.mock.calls.map((call) => String(call[0]))
      expect(messages.filter((message) => message.includes('nopath.ts') && message.includes('no `path`'))).toHaveLength(1)
      expect(messages.filter((message) => message.includes('support.ts'))).toHaveLength(0)
    } finally {
      warn.mockRestore()
      await fs.rm(dir, { recursive: true })
    }
  })
})
