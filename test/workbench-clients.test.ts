import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { createServer, type Server as HttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseClientOptions, needsConfirm, isLoopbackUrl, clientPayload, parseRequestLine } from '../src/workbench/clients'

const CLI = join(join(import.meta.dir, '..'), 'src/cli/cli.ts')
type Proc = ReturnType<typeof Bun.spawn>
let dir: string
let proc: Proc
let base = ''
let token = ''
let api: HttpServer
let apiUrl = ''

async function firstLine(p: Proc): Promise<string> {
  const reader = (p.stdout as ReadableStream<Uint8Array>).getReader()
  const dec = new TextDecoder()
  let buf = ''
  for (;;) {
    const r = await reader.read()
    if (r.done) break
    buf += dec.decode(r.value)
    const i = buf.indexOf('\n')
    if (i >= 0) { reader.releaseLock(); return buf.slice(0, i) }
  }
  throw new Error('no first line: ' + buf)
}

const headers = () => ({ Authorization: `Bearer ${token}`, 'content-type': 'application/json' })
const post = async (path: string, body: any = {}) => {
  const res = await fetch(base + path, { method: 'POST', headers: headers(), body: JSON.stringify(body) })
  return { status: res.status, body: (await res.json()) as any }
}
const get = async (path: string) => {
  const res = await fetch(base + path, { headers: headers() })
  return { status: res.status, body: (await res.json()) as any }
}

beforeAll(async () => {
  api = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      if (req.url?.startsWith('/bikes') && req.method === 'POST') {
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 7, ...JSON.parse(raw || '{}') }))
        return
      }
      if (req.url?.startsWith('/bikes')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([{ id: 1, color: 'red' }]))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'missing' }))
    })
  })
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', () => resolve()))
  apiUrl = `http://127.0.0.1:${(api.address() as any).port}`

  dir = mkdtempSync(join(tmpdir(), 'luca-workbench-clients-'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'wb-clients', version: '0.0.0' }))
  proc = Bun.spawn(['bun', 'run', CLI, 'workbench'], { cwd: dir, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' })
  const info = JSON.parse(await firstLine(proc))
  base = `http://127.0.0.1:${info.port}`
  token = info.token
}, 120000)

afterAll(async () => {
  try { proc?.kill() } catch {}
  try { rmSync(dir, { recursive: true, force: true }) } catch {}
  await new Promise<void>((resolve) => api.close(() => resolve()))
})

describe('client options and the confirm rule', () => {
  it('reads a URL, a port, pairs and JSON', () => {
    expect(parseClientOptions('https://api.example.com')).toEqual({ baseURL: 'https://api.example.com' })
    expect(parseClientOptions('https://api.example.com json=true')).toEqual({ baseURL: 'https://api.example.com', json: true })
    expect(parseClientOptions('4000')).toEqual({ baseURL: 'http://localhost:4000' })
    expect(parseClientOptions('baseURL=http://x json=true')).toEqual({ baseURL: 'http://x', json: true })
    expect(parseClientOptions('{"baseURL":"http://y"}')).toEqual({ baseURL: 'http://y' })
    expect(parseClientOptions('')).toEqual({})
  })

  it('asks before a changing request off this Mac, and only then', () => {
    expect(needsConfirm('GET', 'https://api.example.com', '/x')).toBe(false)
    expect(needsConfirm('POST', 'https://api.example.com', '/x')).toBe(true)
    expect(needsConfirm('delete', 'https://api.example.com', '/x')).toBe(true)
    expect(needsConfirm('POST', 'http://localhost:3000', '/x')).toBe(false)
    expect(needsConfirm('POST', 'http://127.0.0.1:3000', '/x')).toBe(false)
    // an absolute url wins over the base
    expect(needsConfirm('POST', 'http://localhost:3000', 'https://evil.example.com/x')).toBe(true)
    expect(isLoopbackUrl('http://[::1]:80/')).toBe(true)
  })

  it('reads a typed request line', () => {
    expect(parseRequestLine('/bikes')).toEqual({ method: 'GET', url: '/bikes' })
    expect(parseRequestLine('get /bikes {"page":2}')).toEqual({ method: 'GET', url: '/bikes', params: { page: 2 } })
    expect(parseRequestLine('POST /bikes {"color":"red"}')).toEqual({ method: 'POST', url: '/bikes', body: { color: 'red' } })
    expect(parseRequestLine('delete /bikes/1 {"soft":true}')).toEqual({ method: 'DELETE', url: '/bikes/1', params: { soft: true } })
    expect(() => parseRequestLine('POST')).toThrow('needs a path')
    expect(() => parseRequestLine('POST /x {bad')).toThrow('Not valid JSON')
    expect(() => parseRequestLine('')).toThrow()
  })

  it('shapes payloads as text and a tree', () => {
    expect(clientPayload(undefined).kind).toBe('empty')
    expect(clientPayload({}).kind).toBe('empty')
    const p = clientPayload({ a: 1 })
    expect(p.kind).toBe('json')
    expect(p.tree?.children?.length).toBe(1)
    expect(clientPayload('hi')).toEqual({ kind: 'text', text: 'hi', tree: null })
  })
})

describe('the clients routes', () => {
  let key = ''

  it('lists the registry, with rest marked', async () => {
    const { body } = await get('/clients')
    const rest = body.kinds.find((k: any) => k.id === 'rest')
    expect(rest.rest).toBe(true)
    expect(rest.address).toBe('helper/clients/rest')
    expect(body.text).toBe('none in use')
  })

  it('makes a rest client from a URL', async () => {
    const made = await post('/clients/create', { id: 'rest', options: `${apiUrl} json=true` })
    expect(made.status).toBe(200)
    key = made.body.instance.key
    expect(made.body.instance.baseURL).toBe(apiUrl)
    expect(made.body.instance.rest).toBe(true)
    const { body } = await get('/clients')
    expect(body.instances.map((i: any) => i.key)).toContain(key)
  })

  it('refuses an unknown client', async () => {
    const made = await post('/clients/create', { id: 'nope' })
    expect(made.status).toBe(404)
  })

  it('sends a raw request and logs it, redacted', async () => {
    const sent = await post(`/clients/${key}/send`, { method: 'GET', url: '/bikes', params: { color: 'red' }, headers: { Authorization: 'Bearer abc' } })
    expect(sent.body.ok).toBe(true)
    expect(sent.body.entry.status).toBe(200)

    const { body } = await get(`/clients/${key}`)
    const entry = body.log[0]
    expect(entry.kind).toBe('http')
    expect(entry.pending).toBe(false)
    expect(entry.statusClass).toBe('2xx')
    expect(entry.fullUrl).toBe(`${apiUrl}/bikes`)
    expect(entry.line).toBe('GET /bikes {"color":"red"}')
    expect(entry.params.tree).toBeTruthy()
    expect(entry.requestHeaders.find((h: any) => h.name === 'Authorization').value).toBe('[redacted]')
    expect(entry.response.kind).toBe('json')
    expect(body.instance.calls).toBe(1)
    expect(body.consoleSession).toBe(`client-${key}`)
    expect(body.methods.map((m: any) => m.name)).toContain('get')
  })

  it('sends a typed line to this Mac without asking', async () => {
    const sent = await post(`/clients/${key}/send`, { line: 'POST /bikes {"color":"blue"}' })
    expect(sent.status).toBe(200)
    expect(sent.body.entry.status).toBe(201)
  })

  it('asks before a POST off this Mac', async () => {
    const made = await post('/clients/create', { id: 'rest', options: 'https://api.example.invalid' })
    const sent = await post(`/clients/${made.body.instance.key}/send`, { line: 'POST /x {}' })
    expect(sent.status).toBe(409)
    expect((await post(`/clients/${made.body.instance.key}/send`, { line: 'POST /x {oops' })).status).toBe(400)
    expect(sent.body.needsConfirm).toBe(true)
    await post(`/clients/${made.body.instance.key}/remove`)
  })

  it('logs an HTTP error as a failed call', async () => {
    await post(`/clients/${key}/send`, { method: 'GET', url: '/missing' })
    const { body } = await get(`/clients/${key}`)
    expect(body.log[0].ok).toBe(false)
    expect(body.log[0].status).toBe(404)
    expect(body.instance.failures).toBe(1)
  })

  it('calls a named method, and the call is logged too', async () => {
    const called = await post(`/clients/${key}/call`, { method: 'get', args: '["/bikes"]' })
    expect(called.body.ok).toBe(true)
    expect(called.body.result.kind).toBe('json')
    const { body } = await get(`/clients/${key}`)
    expect(body.log[0].url).toBe('/bikes')
  })

  it('binds api in the client console', async () => {
    const ran = await post('/console', { code: 'await api.get("/bikes")', session: `client-${key}` })
    expect(JSON.stringify(ran.body)).toContain('red')
    const { body } = await get(`/clients/${key}`)
    expect(body.log[0].url).toBe('/bikes')
  })

  it('clears the log, then removes the instance', async () => {
    await post(`/clients/${key}/clear`)
    expect((await get(`/clients/${key}`)).body.log).toEqual([])
    await post(`/clients/${key}/remove`)
    expect((await get(`/clients/${key}`)).status).toBe(404)
  })
})
