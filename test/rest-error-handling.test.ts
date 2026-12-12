import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { createServer, type Server as HttpServer } from 'node:http'
import { NodeContainer } from '../src/node/container'
import { Client, RestClient } from '../src/client'
import '../src/clients/civitai'
import '../src/clients/comfyui'
import '../src/clients/elevenlabs'
import '../src/clients/voicebox'

describe('RestClient error handling', () => {
  const container = new NodeContainer()
  let httpServer: HttpServer
  let port: number

  const make = (options: Record<string, any> = {}) =>
    container.client('rest', { baseURL: `http://localhost:${port}`, json: true, cached: false, ...options } as any)

  beforeAll(async () => {
    httpServer = createServer((req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      // everything else fails with a body that must survive into the result
      res.writeHead(422, { 'content-type': 'application/json', 'x-test-header': 'yes' })
      res.end(JSON.stringify({ error: 'validation_failed', details: { name: 'required' } }))
    })
    await new Promise<void>((resolve) => httpServer.listen(0, () => resolve()))
    port = (httpServer.address() as any).port
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()))
  })

  it('returns errors by default, with the parsed response body and headers', async () => {
    const api = make()
    expect((api.state as any).get('throwOnError')).toBe(false)

    const result: any = await api.post('/users', {})
    expect(result.name).toBe('AxiosError')
    expect(result.status).toBe(422)
    expect(result.data).toEqual({ error: 'validation_failed', details: { name: 'required' } })
    expect(result.headers).toBeDefined()
  })

  it('throwOnError: true throws a real Error from every verb and from request()', async () => {
    const api = make({ throwOnError: true })
    expect((api.state as any).get('throwOnError')).toBe(true)
    expect(await api.get('/ok')).toEqual({ ok: true })

    const calls: Record<string, () => Promise<any>> = {
      GET: () => api.get('/nope'),
      POST: () => api.post('/nope', {}),
      PUT: () => api.put('/nope', {}),
      PATCH: () => api.patch('/nope', {}),
      DELETE: () => api.delete('/nope'),
      OPTIONS: () => api.request({ method: 'OPTIONS', url: '/nope' }),
    }
    for (const [method, call] of Object.entries(calls)) {
      const caught: any = await call().then(() => undefined, (err) => err)
      expect(caught).toBeInstanceOf(Error)
      expect(caught.status).toBe(422)
      expect(caught.data).toEqual({ error: 'validation_failed', details: { name: 'required' } })
      expect(caught.message).toContain(`${method} /nope failed with status 422`)
      expect(caught.message).toContain('validation_failed')
    }
  })

  it('throws on connection-level failures with a code', async () => {
    const api = make({ baseURL: 'http://localhost:59981', throwOnError: true })
    const caught: any = await api.get('/anything').catch((err: any) => err)
    expect(caught).toBeInstanceOf(Error)
    expect(caught.status).toBeUndefined()
    expect(caught.code).toBeDefined()
  })

  it('throwOnErrors() turns it on and off on a live client, and chains', async () => {
    const api = make()
    expect(api.throwOnErrors()).toBe(api)
    await expect(api.get('/nope')).rejects.toThrow('GET /nope failed')

    api.throwOnErrors(false)
    expect((await api.get('/nope')).status).toBe(422)
  })

  it('a per-request throwOnError wins over the client setting, both ways', async () => {
    const strict = make({ throwOnError: true })
    expect((await strict.get('/nope', {}, { throwOnError: false })).status).toBe(422)

    const lenient = make()
    await expect(lenient.get('/nope', {}, { throwOnError: true })).rejects.toThrow('GET /nope failed')
  })

  it('emits failure once, thrown or returned', async () => {
    for (const throwOnError of [true, false]) {
      const api = make({ throwOnError })
      const failures: any[] = []
      api.on('failure', (err: any) => failures.push(err))
      await api.delete('/users/1').catch(() => {})
      expect(failures).toHaveLength(1)
    }
  })

  it('works on a subclass that does not redeclare the option', async () => {
    class ThrowTestClient extends RestClient {
      static override shortcut = 'clients.throwTest' as const
      static override optionsSchema = Client.optionsSchema
      static { Client.register(this, 'throwTest') }
    }
    void ThrowTestClient
    const api = (container as any).client('throwTest', { baseURL: `http://localhost:${port}`, throwOnError: true })
    await expect(api.get('/nope')).rejects.toThrow('GET /nope failed')
  })

  it('the wrapper clients throw by default', () => {
    for (const id of ['comfyui', 'elevenlabs', 'voicebox', 'civitai']) {
      expect((container as any).client(id, {}).state.get('throwOnError')).toBe(true)
    }
  })

  it('the old OrThrow names still throw, even when a subclass replaces request()', async () => {
    class OwnRequestClient extends RestClient {
      static override shortcut = 'clients.ownRequest' as const
      static { Client.register(this, 'ownRequest') }
      override async request(): Promise<any> { return 'mine' }
    }
    void OwnRequestClient
    const api = (container as any).client('ownRequest', { baseURL: `http://localhost:${port}` })
    expect(await api.getOrThrow('/ok')).toEqual({ ok: true })
    for (const name of ['getOrThrow', 'postOrThrow', 'putOrThrow', 'patchOrThrow', 'deleteOrThrow']) {
      await expect(api[name]('/nope')).rejects.toThrow('failed with status 422')
    }
  })
})
