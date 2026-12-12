import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import vm from 'node:vm'
import { createServer, type Server as HttpServer } from 'node:http'
import { NodeContainer } from '../src/node/container'
import { redactRestPayload } from '../src/clients/rest'

// The request/response events feed inspectors (the desktop clients tile) and
// logs, so every call must produce exactly one pair, and secrets must never
// appear in either payload.

describe('RestClient request/response events', () => {
  const container = new NodeContainer()
  let httpServer: HttpServer
  let base: string

  beforeAll(async () => {
    httpServer = createServer((req, res) => {
      if (req.url?.startsWith('/login')) {
        res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'sid=abc' })
        res.end(JSON.stringify({ user: 'ann', access_token: 'live-secret' }))
        return
      }
      if (req.url?.startsWith('/ok')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'missing' }))
    })
    await new Promise<void>((resolve) => httpServer.listen(0, () => resolve()))
    base = `http://localhost:${(httpServer.address() as any).port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()))
  })

  const watch = (api: any) => {
    const requests: any[] = []
    const responses: any[] = []
    api.on('request', (r: any) => requests.push(r))
    api.on('response', (r: any) => responses.push(r))
    return { requests, responses }
  }

  it('emits one paired request and response for a success', async () => {
    const api = container.client('rest', { baseURL: base, json: true, cached: false } as any)
    const { requests, responses } = watch(api)

    const result = await api.get('/ok', { page: 2 })

    expect(result).toEqual({ ok: true })
    expect(requests).toHaveLength(1)
    expect(responses).toHaveLength(1)
    expect(requests[0].method).toBe('GET')
    expect(requests[0].url).toBe('/ok')
    expect(requests[0].params).toEqual({ page: 2 })
    expect(responses[0].id).toBe(requests[0].id)
    expect(responses[0].ok).toBe(true)
    expect(responses[0].status).toBe(200)
    expect(responses[0].cached).toBe(false)
    expect(responses[0].data).toEqual({ ok: true })
    expect(responses[0].durationMs).toBeGreaterThanOrEqual(0)
  })

  it('redacts auth headers, sensitive params and body keys, and tokens in the response', async () => {
    const api = container.client('rest', { baseURL: base, json: true, cached: false } as any)
    const { requests, responses } = watch(api)

    const result = await api.post(
      '/login',
      { user: 'ann', password: 'hunter2', nested: { apiKey: 'k1' } },
      { headers: { Authorization: 'Bearer real-token' }, params: { api_key: 'k2', q: 'x' } }
    )

    // the caller still gets the real body
    expect(result.access_token).toBe('live-secret')

    const req = requests[0]
    expect(req.headers.Authorization).toBe('[redacted]')
    expect(req.headers['Content-Type']).toBe('application/json')
    expect(req.body).toEqual({ user: 'ann', password: '[redacted]', nested: { apiKey: '[redacted]' } })
    expect(req.params).toEqual({ api_key: '[redacted]', q: 'x' })

    const res = responses[0]
    expect(res.data).toEqual({ user: 'ann', access_token: '[redacted]' })
    expect(res.responseHeaders['set-cookie']).toBeUndefined() // arrays are dropped, never stringified
    expect(JSON.stringify([req, res])).not.toContain('real-token')
    expect(JSON.stringify([req, res])).not.toContain('hunter2')
    expect(JSON.stringify([req, res])).not.toContain('live-secret')
  })

  it('emits a failed response for an HTTP error, and still returns the error', async () => {
    const api = container.client('rest', { baseURL: base, json: true, cached: false } as any)
    const { responses } = watch(api)

    const result: any = await api.get('/missing')

    expect(result.status).toBe(404)
    expect(responses).toHaveLength(1)
    expect(responses[0].ok).toBe(false)
    expect(responses[0].status).toBe(404)
    expect(responses[0].data).toEqual({ error: 'missing' })
    expect(responses[0].error.message).toContain('404')
  })

  it('emits a failed response for a connection failure, and the OrThrow variant still throws', async () => {
    const api = container.client('rest', { baseURL: 'http://127.0.0.1:1', cached: false } as any)
    const { responses } = watch(api)

    await expect(api.getOrThrow('/x')).rejects.toThrow('GET /x failed')
    expect(responses).toHaveLength(1)
    expect(responses[0].ok).toBe(false)
    expect(responses[0].status).toBeUndefined()
    expect(responses[0].error.code).toBeTruthy()
  })

  it('marks a cache hit', async () => {
    const path = container.paths.resolve(container.feature('os').tmpdir, `rest-events-${container.utils.uuid()}`)
    const api = container.client('rest', { baseURL: base, json: true, cache: { path }, cached: false } as any)
    const { responses } = watch(api)

    await api.get('/ok')
    await api.get('/ok')

    expect(responses.map((r) => r.cached)).toEqual([false, true])
    expect(responses[1].ok).toBe(true)
    expect(responses[1].data).toEqual({ ok: true })
  })
})

describe('redactRestPayload', () => {
  it('redacts objects made in another realm, as project clients and the console make them', () => {
    const body = vm.runInNewContext('({ user: "ann", password: "hunter2", deep: [{ token: "t" }] })')
    expect(JSON.stringify(redactRestPayload(body))).toBe('{"user":"ann","password":"[redacted]","deep":[{"token":"[redacted]"}]}')
  })

  it('leaves non-plain objects alone and does not touch the input', () => {
    const input = { token: 't', list: [{ secret: 's', keep: 1 }], when: new Date(0) }
    const out = redactRestPayload(input)
    expect(out).toEqual({ token: '[redacted]', list: [{ secret: '[redacted]', keep: 1 }], when: input.when })
    expect(input.token).toBe('t')
  })
})
