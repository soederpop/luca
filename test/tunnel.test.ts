import { afterEach, describe, expect, it } from 'bun:test'
import { NodeContainer } from '../src/node/container'
import { parseCloudflaredLine, type Tunnel } from '../src/node/features/tunnel'

const container = new NodeContainer()
const fs = container.feature('fs')
const os = container.feature('os')

/** A stand-in cloudflared: a shell script that prints what the real one prints. */
function fakeCloudflared(body: string): string {
  const path = container.paths.resolve(os.tmpdir, `luca-fake-cloudflared-${container.utils.uuid()}.sh`)
  fs.writeFile(path, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "cloudflared version 0.0.0"; exit 0; fi\n${body}\n`)
  container.feature('proc').execSync(`chmod +x ${path}`)
  created.push(path)
  return path
}

const created: string[] = []
const tunnels: Tunnel[] = []
const tunnelFor = (binaryPath: string, extra: Record<string, any> = {}) => {
  const tunnel = container.feature('tunnel', { binaryPath, cached: false, ...extra } as any) as Tunnel
  tunnels.push(tunnel)
  return tunnel
}

afterEach(async () => {
  for (const tunnel of tunnels.splice(0)) await tunnel.close()
  for (const path of created.splice(0)) fs.rm(path)
})

describe('parseCloudflaredLine', () => {
  it('finds the quick tunnel URL in the banner', () => {
    expect(parseCloudflaredLine('2026-11-29T00:00:00Z INF |  https://quiet-river-demo.trycloudflare.com  |')).toEqual({
      url: 'https://quiet-river-demo.trycloudflare.com',
      registered: false,
    })
  })

  it('sees the edge registration line', () => {
    expect(parseCloudflaredLine('INF Registered tunnel connection connIndex=0 location=ord')).toEqual({ url: undefined, registered: true })
  })
})

describe('Tunnel', () => {
  it('reports a missing binary and refuses to open', async () => {
    const tunnel = tunnelFor('/nonexistent/luca-test-cloudflared')
    expect(await tunnel.ensureAvailable()).toBeNull()
    expect(tunnel.state.get('available')).toBe(false)
    await expect(tunnel.open(3000)).rejects.toThrow('cloudflared is not installed')
  })

  it('needs a port', async () => {
    const tunnel = tunnelFor(fakeCloudflared('sleep 30'))
    await expect(tunnel.open()).rejects.toThrow('needs a port')
  })

  it('resolves with the URL only after the edge registers, then closes', async () => {
    const tunnel = tunnelFor(fakeCloudflared([
      'echo "INF |  https://fake-words-here.trycloudflare.com  |" 1>&2',
      'sleep 0.3',
      'echo "INF Registered tunnel connection connIndex=0" 1>&2',
      'sleep 30',
    ].join('\n')))

    const lines: string[] = []
    const opened: string[] = []
    tunnel.on('log', (line: string) => lines.push(line))
    tunnel.on('opened', (url: string) => opened.push(url))

    const started = Date.now()
    const url = await tunnel.open(4321)
    expect(url).toBe('https://fake-words-here.trycloudflare.com')
    expect(Date.now() - started).toBeGreaterThanOrEqual(250)
    expect(opened).toEqual([url])
    expect(tunnel.isOpen).toBe(true)
    expect(tunnel.state.get('port')).toBe(4321)
    expect(lines.some((line) => line.includes('Registered tunnel connection'))).toBe(true)
    // A second open() returns the tunnel that is already up
    expect(await tunnel.open(4321)).toBe(url)

    let closed = 0
    tunnel.on('closed', () => closed++)
    await tunnel.close()
    expect(tunnel.isOpen).toBe(false)
    expect(tunnel.url).toBeUndefined()
    expect(closed).toBe(1)
  })

  it('passes the local origin to cloudflared', async () => {
    const argsFile = container.paths.resolve(os.tmpdir, `luca-fake-cloudflared-args-${container.utils.uuid()}`)
    created.push(argsFile)
    const tunnel = tunnelFor(fakeCloudflared([
      `echo "$@" > ${argsFile}`,
      'echo "https://args-check.trycloudflare.com"',
      'echo "Registered tunnel connection"',
      'sleep 30',
    ].join('\n')))
    await tunnel.open({ port: 8080, host: '127.0.0.1' })
    expect(String(fs.readFile(argsFile)).trim()).toMatch(/^tunnel --config \S+ --no-autoupdate --url http:\/\/127\.0\.0\.1:8080$/)
  })

  it('rejects with the last output line when cloudflared exits early', async () => {
    const tunnel = tunnelFor(fakeCloudflared('echo "ERR failed to dial the edge" 1>&2\nexit 3'))
    await expect(tunnel.open(3000)).rejects.toThrow(/exited with code 3.*failed to dial the edge/)
    expect(tunnel.isOpen).toBe(false)
  })

  it('times out when the tunnel never registers', async () => {
    const tunnel = tunnelFor(fakeCloudflared('echo "https://never-ready.trycloudflare.com"\nsleep 30'), { startTimeout: 400 })
    await expect(tunnel.open(3000)).rejects.toThrow('did not connect')
    expect(tunnel.isOpen).toBe(false)
  })
})
