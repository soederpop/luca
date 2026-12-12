import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGIContainer } from '../src/agi/container.server'
import { specBaseURL, methodNameProblem } from '../src/agi/features/openapi-client'

// The spec is untrusted text that becomes code. Besides the normal shapes
// (refs, name clashes, arrays, forms, auth), these tests feed it text that
// tries to leave its comment, string or template.

const spec = {
  openapi: '3.0.3',
  info: { title: 'Bike Shop API', version: '1', description: 'Bikes. */ globalThis.pwned = 1 /*' },
  servers: [{ url: '/v1' }],
  security: [{ basic: [] }, { bearer: [] }],
  paths: {
    '/bikes': {
      parameters: [{ $ref: '#/components/parameters/Shop' }],
      get: {
        operationId: 'bikes/list', summary: 'List bikes */ globalThis.pwned = 2 /*', tags: ['bikes'],
        parameters: [
          { name: 'tags', in: 'query', schema: { type: 'array', items: { type: 'string' } } },
          { name: 'fields', in: 'query', explode: false, schema: { type: 'array', items: { type: 'string' } } },
          { name: 'per-page', in: 'query', schema: { type: 'integer' } },
        ],
        responses: { 200: { content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Bike' } } } } } },
      },
      post: { operationId: 'create', requestBody: { $ref: '#/components/requestBodies/NewBike' }, responses: { 201: { $ref: '#/components/responses/OneBike' } } },
    },
    '/bikes/{bike-id}': {
      get: { operationId: 'get', responses: { 200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Bike' } } } } } },
      delete: { operationId: 'delete', responses: { 204: {} } },
    },
    '/bikes/{id}/photo': {
      post: { operationId: 'upload', requestBody: { content: { 'application/x-www-form-urlencoded': { schema: { type: 'object', properties: { title: { type: 'string' } } } } } }, responses: {} },
      get: { operationId: 'photo', responses: { 200: { content: { 'image/png': {} } } } },
    },
    '/${globalThis.pwned = 3}/`x`': { get: { summary: 'Hostile path', responses: {} } },
    '/reports': { get: { operationId: 'report', security: [{ key: [], app: [] }], responses: {} }, head: { operationId: 'ping', responses: {} } },
  },
  components: {
    parameters: { Shop: { name: 'shop', in: 'query', required: true, description: 'Which shop', schema: { type: 'string' } } },
    requestBodies: { NewBike: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/Bike' } } } } },
    responses: { OneBike: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Bike' } } } } },
    schemas: {
      Bike: { type: 'object', required: ['id'], properties: { id: { type: 'integer' }, color: { type: 'string', enum: ['red', 'blue'], nullable: true }, parts: { type: 'array', items: { $ref: '#/components/schemas/Bike' } }, 'x";globalThis.pwned=4;"': { type: 'string' } } },
    },
    securitySchemes: {
      bearer: { type: 'http', scheme: 'bearer' }, basic: { type: 'http', scheme: 'basic' },
      key: { type: 'apiKey', in: 'query', name: 'key' }, app: { type: 'apiKey', in: 'header', name: 'X-App' },
    },
  },
}

describe('openapi.toClient', () => {
  const container = new AGIContainer() as any
  let dir: string
  let server: any
  let api: any
  const seen: any[] = []

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'luca-openapi-client-'))
    server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req) {
        const url = new URL(req.url)
        // Published at a path with no extension, as Spring and others do.
        if (url.pathname === '/v3/api-docs') return Response.json(spec)
        if (url.pathname === '/page') return new Response('<html>hi</html>')
        if (!url.pathname.startsWith('/v1')) return new Response('no', { status: 404 })
        seen.push({ method: req.method, path: url.pathname, query: url.search, headers: Object.fromEntries(req.headers), body: await req.text() })
        return Response.json({ id: 1 })
      },
    })
    api = container.feature('openapi', { url: `http://127.0.0.1:${server.port}/v3/api-docs` })
    await api.load()
  })
  afterAll(() => { server?.stop(true); rmSync(dir, { recursive: true, force: true }) })

  const load = async (code: string, name: string) => {
    const file = join(dir, `${name}.ts`)
    writeFileSync(file, code)
    expect(await container.feature('helpers').loadFile('clients', file)).toBe(name)
    return container.client(name, { cached: false })
  }

  it('loads a spec at a URL with no extension, and says when there is none', async () => {
    expect(api.endpoints.length).toBe(9)
    await expect(container.feature('openapi', { url: `http://127.0.0.1:${server.port}/page` }).load()).rejects.toThrow('No OpenAPI spec')
  })

  it('follows parameter and body refs', () => {
    const list = api.endpoint('bikesList')
    expect(list.parameters.map((p: any) => p.name)).toEqual(['shop', 'tags', 'fields', 'per-page'])
    expect(api.endpoint('create').requestBody.required).toBe(true)
  })

  it('never names a method after a member of the rest client', () => {
    const names = api.toClient({ name: 'names' }).methods.map((m: any) => m.name)
    expect(new Set(names).size).toBe(9)
    expect(names).toContain('getBikesBikeId')
    expect(names).toContain('deleteBikesBikeId')
    for (const own of ['get', 'delete', 'request', 'state', 'emit']) expect(names).not.toContain(own)
    expect(methodNameProblem('emit')).toContain('already part')
    expect(methodNameProblem('a b')).toContain('not a valid')
    expect(methodNameProblem('listBikes')).toBeUndefined()
  })

  it('takes only the chosen calls, and the names given', () => {
    const made = api.toClient({ name: 'few', operations: ['GET /bikes', 'create'], names: { 'GET /bikes': 'bikes' } })
    expect(made.methods.map((m: any) => m.name)).toEqual(['bikes', 'create'])
    expect(made.code).toContain('export interface Bike {')
    expect(made.env).toEqual(['FEW_TOKEN'])
    expect(() => api.toClient({ name: 'few', operations: ['GET /nope'] })).toThrow('no call GET /nope')
    expect(() => api.toClient({ name: 'few', operations: [] })).toThrow('at least one')
    expect(() => api.toClient({ name: 'few', operations: ['GET /bikes', 'create'], names: { 'GET /bikes': 'x', 'POST /bikes': 'x' } })).toThrow('used for two')
  })

  it('makes a client that sends what the spec says, and runs none of its text', async () => {
    const made = api.toClient({ name: 'genShop' })
    const shop = await load(made.code, 'genShop')
    expect(shop.baseURL).toBe(`http://127.0.0.1:${server.port}/v1`)
    shop.options.token = 'T'
    shop.options.apiKey = 'K'
    shop.options.app = 'A'

    await shop.bikesList({ shop: 'main', tags: ['a', 'b'], fields: ['id', 'color'], 'per-page': 5 })
    expect(seen.at(-1).query).toContain('tags=a&tags=b')
    expect(decodeURIComponent(seen.at(-1).query)).toContain('fields=id,color')
    expect(seen.at(-1).query).toContain('per-page=5')
    expect(seen.at(-1).headers.authorization).toBe('Bearer T')

    await shop.create({ id: 1 }, { shop: 'main' })
    expect([seen.at(-1).method, seen.at(-1).body]).toEqual(['POST', '{"id":1}'])
    expect(seen.at(-1).query).toContain('shop=main')

    await shop.getBikesBikeId('a/b')
    expect(seen.at(-1).path).toBe('/v1/bikes/a%2Fb')

    await shop.upload(3, { title: 'Side view' })
    expect(seen.at(-1).headers['content-type']).toContain('x-www-form-urlencoded')
    expect(seen.at(-1).body).toBe('title=Side+view')

    await shop.report()
    expect(seen.at(-1).query).toBe('?key=K')
    expect(seen.at(-1).headers['x-app']).toBe('A')

    const hostile = made.methods.find((m: any) => m.id.includes('pwned'))!
    await shop[hostile.name]()
    expect((globalThis as any).pwned).toBeUndefined()
  })

  it('reads the base URL as the spec means it', () => {
    expect(specBaseURL({ servers: [{ url: 'https://{region}.x.com/', variables: { region: { default: 'eu' } } }] })).toBe('https://eu.x.com')
    expect(specBaseURL({ servers: [{ url: '/api/v3' }] }, 'https://x.com/docs/openapi.json')).toBe('https://x.com/api/v3')
    expect(specBaseURL({ swagger: '2.0', host: 'x.com', basePath: '/v2', schemes: ['http', 'https'] })).toBe('https://x.com/v2')
    expect(specBaseURL({}, 'shop.json')).toBe('')
  })

  it('keeps a key in the spec URL out of the file', () => {
    const made = api.toClient({ name: 'quiet', source: 'https://u:pw@x.com/openapi.json?api_key=SECRET' })
    expect(made.code).not.toContain('SECRET')
    expect(made.code).not.toContain('pw@')
  })
})

describe('Swagger 2', () => {
  it('reads body and form parameters', async () => {
    const file = join(tmpdir(), `luca-swagger2-${process.pid}.json`)
    writeFileSync(file, JSON.stringify({
      swagger: '2.0', info: { title: 'Pets' }, host: 'x.com', basePath: '/v2',
      paths: { '/pet': { post: { operationId: 'addPet', parameters: [{ in: 'body', name: 'body', required: true, schema: { $ref: '#/definitions/Pet' } }], responses: { 200: { schema: { $ref: '#/definitions/Pet' } } } } },
        '/pet/{id}': { post: { operationId: 'photo', parameters: [{ in: 'path', name: 'id', type: 'integer', required: true }, { in: 'formData', name: 'file', type: 'file' }], responses: {} } } },
      definitions: { Pet: { type: 'object', properties: { name: { type: 'string' } } } },
    }))
    const api = (new AGIContainer() as any).feature('openapi', { url: file })
    await api.load()
    const made = api.toClient({ name: 'pets' })
    expect(made.methods.map((m: any) => m.signature)).toEqual(['addPet(body: Pet): Promise<Pet>', 'photo(id: number, body?: { file?: Blob | ArrayBuffer }): Promise<any>'])
    expect(made.code).toContain('multipart/form-data')
    rmSync(file)
  })
})
