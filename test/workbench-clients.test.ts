import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { createServer, type Server as HttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseClientOptions, needsConfirm, isLoopbackUrl, clientPayload, parseRequestLine } from '../src/workbench/clients'
import { suggestName } from '../src/workbench/openapi-clients'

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

describe('a new client from an OpenAPI spec', () => {
  const spec = () => ({
    openapi: '3.0.0', info: { title: 'Bike Shop API', version: '2.1' }, servers: [{ url: '/' }],
    paths: {
      '/bikes': {
        get: { operationId: 'listBikes', summary: 'List the bikes', tags: ['bikes'], responses: { 200: { content: { 'application/json': { schema: { type: 'array', items: { type: 'object' } } } } } } },
        post: { operationId: 'createBike', summary: 'Add a bike', tags: ['bikes'], requestBody: { content: { 'application/json': { schema: { type: 'object' } } } }, responses: {} },
      },
      '/shops/{id}': { get: { operationId: 'getShop', tags: ['shops'], parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }], responses: {} } },
    },
  })
  let specServer: any
  let url = ''
  const request = (more: any = {}) => ({ url, name: 'bike shop', baseURL: apiUrl, calls: ['GET /bikes', 'POST /bikes'], names: { 'GET /bikes': 'bikes' }, ...more })

  beforeAll(() => {
    specServer = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json(spec()) })
    url = `http://127.0.0.1:${specServer.port}/openapi.json`
  })
  afterAll(() => { specServer?.stop(true) })

  it('completes and refuses addresses', async () => {
    const { body } = await post('/clients/openapi/inspect', { url: url.replace('http://', '') })
    expect(body.url).toBe(url)
    expect((await post('/clients/openapi/inspect', { url: `https://${url}` })).body.url).toBe(url)
    for (const bad of ['', 'https://', 'file:///etc/passwd', 'not here', './missing.json']) expect((await post('/clients/openapi/inspect', { url: bad })).status).toBe(400)
  })

  it('lists the calls by group with the method each becomes', async () => {
    const { body } = await post('/clients/openapi/inspect', { url })
    expect(body.suggestedName).toBe('bikeShop')
    expect(body.calls.map((c: any) => [c.id, c.name, c.group])).toEqual([['GET /bikes', 'listBikes', 'bikes'], ['POST /bikes', 'createBike', 'bikes'], ['GET /shops/{id}', 'getShop', 'shops']])
    expect(body.text).toBe('3 calls in 2 groups')
  })

  it('names a spec on disk by its place in the project, not by this machine', async () => {
    writeFileSync(join(dir, 'spec.json'), JSON.stringify(spec()))
    const { body } = await post('/clients/openapi/preview', request({ url: 'spec.json' }))
    expect(body.code).toContain('from spec.json')
    expect(body.code).not.toContain(dir)
  })

  it('previews and writes nothing', async () => {
    const { body } = await post('/clients/openapi/preview', request())
    expect(body.id).toBe('bikeShop')
    expect(body.change.ok).toBe(true)
    expect(body.change.files[0].display).toEndWith('/clients/bike-shop.ts')
    expect(body.methods.map((m: any) => m.name)).toEqual(['bikes', 'createBike'])
    expect(existsSync(join(dir, 'clients'))).toBe(false)
  })

  it('says what is wrong with a request', async () => {
    const error = async (more: any) => { const r = await post('/clients/openapi/preview', request(more)); return [r.status, r.body.error] }
    expect(await error({ calls: [] })).toEqual([400, 'Pick at least one call'])
    expect((await error({ name: '../../x/1' }))[0]).toBe(200) // letters only are kept: it stays a name, never a path
    expect((await error({ name: '!!' }))[1]).toContain('Name the client')
    expect((await error({ names: { 'GET /bikes': 'delete' } }))[1]).toContain('already part')
    const taken = await post('/clients/openapi/preview', request({ name: 'rest' }))
    expect(taken.body.change.blocked).toContain('Luca already has')
  })

  it('refuses a write without the preview digest', async () => {
    expect((await post('/clients/openapi/apply', request())).status).toBe(409)
    expect(existsSync(join(dir, 'clients'))).toBe(false)
  })

  it('writes it, loads it with no restart, and its method works and has docs', async () => {
    const { body: preview } = await post('/clients/openapi/preview', request())
    const { status, body } = await post('/clients/openapi/apply', request({ digest: preview.change.digest }))
    expect([status, body.restart]).toEqual([200, false])
    expect(readFileSync(join(dir, 'clients/bike-shop.ts'), 'utf8')).toBe(preview.code)

    const list = (await get('/clients')).body
    expect(list.kinds.find((k: any) => k.id === 'bikeShop')).toMatchObject({ rest: true, instances: 1, origin: { kind: 'own' } })

    const called = await post(`/clients/${body.key}/call`, { method: 'bikes', args: '' })
    expect(called.body.result.text).toContain('red')
    const detail = (await get(`/clients/${body.key}`)).body
    expect(detail.log[0].line).toBe('GET /bikes')
    expect(detail.methods.find((m: any) => m.name === 'bikes').description).toContain('List the bikes')
    expect(detail.methods.map((m: any) => m.name)).not.toContain('beforeRequest')
  })

  it('never draws a token given as an option', async () => {
    const made = await post('/clients/create', { id: 'bikeShop', options: 'token=SECRET' })
    expect(made.body.instance.optionsText).toContain('token=[redacted]')
    expect(JSON.stringify((await get('/clients')).body)).not.toContain('SECRET')
  })

  it('asks before it writes over an edited file', async () => {
    const file = join(dir, 'clients/bike-shop.ts')
    writeFileSync(file, readFileSync(file, 'utf8') + '\n// mine\n')
    const { body } = await post('/clients/openapi/preview', request())
    expect(body.change.needsOverwrite).toBe(true)
    expect((await post('/clients/openapi/apply', request({ digest: body.change.digest }))).status).toBe(409)
    expect(readFileSync(file, 'utf8')).toContain('// mine')
    const again = (await post('/clients/openapi/preview', request({ overwrite: true }))).body
    const done = await post('/clients/openapi/apply', request({ overwrite: true, digest: again.change.digest }))
    expect(done.body.restart).toBe(true)
    expect(readFileSync(file, 'utf8')).not.toContain('// mine')
  })
})

describe('suggestName', () => {
  const camel = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+(.)/g, (_, c) => c.toUpperCase())
  const name = (title: string, base = 'https://api.acme.com', taken: string[] = []) => suggestName(title, base, (id) => taken.includes(id), camel)
  it('keeps what names the API', () => {
    expect(name('Swagger Petstore - OpenAPI 3.0')).toBe('petstore')
    expect(name('GitHub v3 REST API')).toBe('github')
    expect(name('API')).toBe('acme')
    expect(name('The one true way to do many things')).toBe('acme')
    expect(name('Stripe API', undefined, ['stripe'])).toBe('stripeApi')
  })
})
