import { describe, it, expect, afterAll } from 'bun:test'
import { join } from 'node:path'
import { NodeContainer } from '../src/node/container'

// The browser half of containerLink, in a real page: its vm runs code in an
// iframe. Bun.WebView needs no browser install on macOS, where CI runs.

describe.skipIf(process.platform !== 'darwin')('containerLink eval into a page', () => {
  const link = new NodeContainer().feature('containerLink', { port: 19931 }) as any
  let server: Bun.Server<undefined> | undefined
  let view: Bun.WebView | undefined

  afterAll(async () => {
    view?.close()
    server?.stop(true)
    await link.stop()
  })

  it('returns results, and rejects when the code throws', async () => {
    const built = await Bun.build({ entrypoints: [join(import.meta.dir, '../src/browser.ts')], target: 'browser' })
    const runtime = built.outputs[0]!
    server = Bun.serve({
      port: 0,
      fetch: (request) => new URL(request.url).pathname === '/web.mjs'
        ? new Response(runtime, { headers: { 'content-type': 'text/javascript' } })
        : new Response(`<!doctype html><script type="module">
            import container from '/web.mjs'
            await container.feature('containerLink', { hostUrl: 'ws://localhost:19931' }).connect()
          </script>`, { headers: { 'content-type': 'text/html' } }),
    })

    await link.start()
    const connected = new Promise<string>((resolve) => link.on('connection', resolve))
    view = new Bun.WebView()
    await view.navigate(server.url.href)
    const id = await connected

    expect(await link.eval(id, 'args.a + 1', { args: { a: 1 } })).toBe(2)
    expect(await link.eval(id, 'Promise.resolve({ ok: true })')).toEqual({ ok: true })
    // Not expect().rejects: bun waits for it in a way that keeps the socket's reply out.
    const failure = (code: string) => link.eval(id, code).then(() => 'no error', (error: Error) => error.message)
    expect(await failure(`container.feature('nope')`)).toContain('"nope" is not registered')
    expect(await failure(`Promise.reject(new Error('later'))`)).toBe('later')
  }, 30000)
})
