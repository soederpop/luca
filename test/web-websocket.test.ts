import { describe, it, expect, afterAll } from 'bun:test'
import { join } from 'node:path'
import { NodeContainer } from '../src/node/container'

// The browser client used to wrap messages in { id, data } and ignore the
// reconnect option. A server must not be able to tell which runtime is talking.

const WEB_CONTAINER = join(import.meta.dir, '../src/web/container.ts')

/**
 * Run code against a WebContainer in its own process. Importing it here would
 * register the web vault/vm features into the registry every other test file
 * shares, and shadow the node ones.
 */
function runInWebContainer(code: string) {
  return Bun.spawn([
    process.execPath,
    '-e',
    `import { WebContainer } from ${JSON.stringify(WEB_CONTAINER)}
     const container = new WebContainer({})
     ${code}`,
  ], { stdout: 'ignore', stderr: 'inherit' })
}

describe('WebSocket client in the web container', () => {
  const container = new NodeContainer()
  const cleanups: Array<() => any> = []

  afterAll(async () => {
    for (const fn of cleanups.reverse()) {
      try { await fn() } catch {}
    }
  })

  it('sends the same message shape as the node client', async () => {
    const port = 19896
    const server = container.server('websocket', { json: true })
    await server.start({ port })
    cleanups.push(() => server.stop())

    const received: any[] = []
    const both = new Promise<void>((resolve) => {
      server.on('message', (message: any) => {
        received.push(message)
        if (received.length === 2) resolve()
      })
    })

    const client = container.client('websocket', { baseURL: `ws://localhost:${port}` })
    cleanups.push(() => client.disconnect())
    await client.send({ type: 'hello', name: 'luca' })

    const child = runInWebContainer(`
      await container.client('websocket', { baseURL: 'ws://localhost:${port}' }).send({ type: 'hello', name: 'luca' })
    `)
    cleanups.push(() => child.kill())

    await both
    expect(received).toEqual([
      { type: 'hello', name: 'luca' },
      { type: 'hello', name: 'luca' },
    ])
  }, 20000)

  it('reconnects when the server drops the connection', async () => {
    const port = 19897
    const server = container.server('websocket', { json: true, name: 'dropper' } as any)
    await server.start({ port })
    cleanups.push(() => server.stop())

    let connections = 0
    const second = new Promise<void>((resolve) => {
      server.on('connection', (socket: any) => {
        connections++
        if (connections === 1) socket.close()
        else resolve()
      })
    })

    const child = runInWebContainer(`
      await container.client('websocket', {
        baseURL: 'ws://localhost:${port}', reconnect: true, reconnectInterval: 20,
      }).connect()
    `)
    cleanups.push(() => child.kill())

    await second
    expect(connections).toBe(2)
  }, 20000)
})
