/**
 * Writes the source of a Luca rest client from an OpenAPI spec. Support
 * module of the `openapi` feature (`openapi.toClient()`): it registers no
 * helper and touches no disk.
 *
 * The spec is untrusted text that becomes code. Every string from it goes
 * through one of four doors: `comment()` for JSDoc, `JSON.stringify` for a
 * literal, `templateText()` for a path, `identifier()` for a name.
 */
import { camelCase, upperFirst } from 'lodash-es'
import { RestClient } from '../../clients/rest.js'
import type { EndpointInfo, OpenAPIParameter } from './openapi.js'

export interface OpenAPIClientOptions {
  /** The client's registry id: `shop` makes `container.client('shop')` */
  name: string
  /** Which endpoints to include, as `GET /pets` or the endpoint's name. All of them by default */
  operations?: string[]
  /** Method names to use instead of the spec's, keyed by `GET /pets` */
  names?: Record<string, string>
  /** The API's base URL. The spec's first server by default */
  baseURL?: string
  /** Where the spec came from, for the file's header and for a relative server URL */
  source?: string
}

export interface OpenAPIClientMethod {
  /** `GET /pets/{petId}` */
  id: string
  name: string
  /** `getPet(petId: number): Promise<Pet>` */
  signature: string
}

export interface OpenAPIClientSource {
  code: string
  className: string
  methods: OpenAPIClientMethod[]
  /** Environment variables the client reads for its credentials */
  env: string[]
  /** What the reader should know before using it, one line each */
  notes: string[]
}

/** A schema graph past this many named types is cut off: one Stripe call reaches hundreds. */
const MAX_TYPES = 40
const MAX_INLINE_DEPTH = 5
const MAX_ENUM = 40

const RESERVED_WORDS = new Set(('break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public await async arguments eval undefined').split(' '))
/** Names the generated module already uses, or that its types rely on. */
const TAKEN_TYPES = ['Promise', 'Record', 'Array', 'Blob', 'ArrayBuffer', 'Client', 'RestClient', 'ClientState', 'RestRequestOptions', 'ClientOptionsSchema']

/** Every member a rest client already has: a method of that name would break it. */
let restMembers: Set<string> | undefined
export function reservedMethodNames(): Set<string> {
  if (restMembers) return restMembers
  restMembers = new Set(['constructor', 'axios', 'options', 'state', 'uuid', 'container', 'context', 'then'])
  for (let proto = RestClient.prototype as any; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const key of Object.getOwnPropertyNames(proto)) restMembers.add(key)
  }
  return restMembers
}

/** Follow a local `$ref` (`#/components/parameters/page`). Anything else comes back as it is; a broken ref is undefined. */
export function resolveSpecRef(spec: any, value: any): any {
  let current = value
  for (let hops = 0; current && typeof current === 'object' && typeof current.$ref === 'string'; hops++) {
    if (hops > 20 || !current.$ref.startsWith('#/')) return undefined
    let next = spec
    for (const part of current.$ref.slice(2).split('/')) {
      const key = decodeURIComponent(part).replace(/~1/g, '/').replace(/~0/g, '~')
      next = next && typeof next === 'object' && Object.hasOwn(next, key) ? next[key] : undefined
    }
    current = next
  }
  return current
}

export function operationId(ep: Pick<EndpointInfo, 'method' | 'path'>): string {
  return `${ep.method.toUpperCase()} ${ep.path}`
}

/** One line that cannot end a comment or start a JSDoc tag. */
function comment(text: unknown, max = 400): string {
  const line = String(text ?? '').replace(/\s+/g, ' ').replace(/\*\//g, '*\\/').trim().replace(/^@/, '\\@')
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** Literal text inside a template string. */
function templateText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${').replace(/\s/g, (c) => encodeURIComponent(c))
}

/** A safe camelCase name, or the fallback when nothing usable is left. */
function identifier(text: string, fallback: string): string {
  let name = camelCase(String(text).normalize('NFKD').replace(/[^A-Za-z0-9]+/g, ' '))
  if (!name) name = fallback
  if (/^[0-9]/.test(name)) name = `_${name}`
  return RESERVED_WORDS.has(name) ? `${name}Value` : name
}

/** `bikeShop2` -> `BIKE_SHOP2`. */
function envName(id: string): string {
  return id.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()
}

/** Whether a method name a person typed can be used. Answers the problem, or undefined. */
export function methodNameProblem(name: string): string | undefined {
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return `"${name}" is not a valid method name`
  if (reservedMethodNames().has(name) || RESERVED_WORDS.has(name)) return `"${name}" is already part of every rest client`
  return undefined
}

/**
 * A method name for each endpoint: the spec's own, unless it would hide a
 * member of the rest client (`delete`, `get`) or repeats. Then the path joins in.
 */
export function methodNames(endpoints: EndpointInfo[], chosen: Record<string, string> = {}): Map<string, string> {
  const out = new Map<string, string>()
  const used = new Set<string>()
  const taken = (name: string) => used.has(name) || reservedMethodNames().has(name)
  // Names a person picked win, so they are placed first.
  for (const ep of endpoints) {
    const name = Object.hasOwn(chosen, operationId(ep)) ? chosen[operationId(ep)] : undefined
    if (!name) continue
    const problem = methodNameProblem(name) ?? (used.has(name) ? `"${name}" is used for two calls` : undefined)
    if (problem) throw new Error(problem)
    used.add(name)
    out.set(operationId(ep), name)
  }
  for (const ep of endpoints) {
    if (out.has(operationId(ep))) continue
    let name = identifier(ep.name, 'call')
    if (taken(name) || RESERVED_WORDS.has(ep.name)) name = identifier(`${ep.method} ${ep.path}`, 'call')
    for (let n = 2, base = name; taken(name); n++) name = `${base}${n}`
    used.add(name)
    out.set(operationId(ep), name)
  }
  return out
}

/** The API's base URL from the spec: `servers` (variables filled in, a relative one against the spec's URL), or Swagger 2 `host`. */
export function specBaseURL(spec: any, source?: string): string {
  let url = ''
  const server = spec?.servers?.[0]
  if (server?.url) {
    url = String(server.url).replace(/\{([^}]+)\}/g, (whole, key) => String(server.variables?.[key]?.default ?? whole))
  } else if (spec?.host || spec?.basePath) {
    const scheme = (spec.schemes ?? []).includes('https') ? 'https' : spec.schemes?.[0] ?? (/^http:/.test(source ?? '') ? 'http' : 'https')
    url = spec.host ? `${scheme}://${spec.host}${spec.basePath ?? ''}` : String(spec.basePath)
  }
  const remote = /^https?:\/\//i.test(source ?? '')
  if (remote) {
    try {
      const full = new URL(url || '/', source)
      // Resolving against the spec's URL carries over a user and password in it.
      full.username = ''
      full.password = ''
      url = full.href
    } catch { url = '' }
  }
  return /^https?:\/\//i.test(url) ? url.replace(/\/+$/, '') : ''
}

type Credential = { option: string; env: string; kind: 'bearer' | 'basic' | 'header' | 'query' | 'cookie'; param: string; description: string }

/**
 * What the chosen calls need to sign in. Each call may accept several ways:
 * the simplest one this client can do is taken, a token over a user and password.
 */
function credentials(spec: any, endpoints: EndpointInfo[], constName: string): { list: Credential[]; declared: boolean } {
  const schemes: Record<string, any> = spec.components?.securitySchemes ?? spec.securityDefinitions ?? {}
  const kindOf = (name: string): { kind: Credential['kind']; param: string } | undefined => {
    const s = Object.hasOwn(schemes, name) ? resolveSpecRef(spec, schemes[name]) : undefined
    if (!s) return undefined
    if (s.type === 'apiKey' && ['header', 'query', 'cookie'].includes(s.in) && s.name) return { kind: s.in, param: String(s.name) }
    if (s.type === 'basic' || (s.type === 'http' && /^basic$/i.test(s.scheme))) return { kind: 'basic', param: '' }
    if (s.type === 'oauth2' || s.type === 'openIdConnect' || (s.type === 'http' && /^bearer$/i.test(s.scheme))) return { kind: 'bearer', param: '' }
    return undefined
  }
  const rank = { bearer: 0, header: 1, query: 2, cookie: 3, basic: 4 }
  const needed = new Set<string>()
  for (const ep of endpoints) {
    const ways = (ep.security ?? spec.security ?? []) as Array<Record<string, any>>
    const usable = ways
      .map((way) => Object.keys(way ?? {}))
      .filter((names) => names.length > 0 && names.every(kindOf))
      .sort((a, b) => a.length - b.length || rank[kindOf(a[0]!)!.kind] - rank[kindOf(b[0]!)!.kind])
    for (const name of usable[0] ?? []) needed.add(name)
  }
  const list: Credential[] = []
  const add = (kind: Credential['kind'], param: string, scheme: string, description: string) => {
    if (list.some((c) => c.kind === kind && c.param === param)) return
    const plain = kind === 'bearer' ? 'token' : kind === 'basic' ? 'basicAuth' : 'apiKey'
    let option = plain
    if (list.some((c) => c.option === option)) option = identifier(scheme, plain)
    for (let n = 2, base = option; list.some((c) => c.option === option) || ['baseURL', 'json', 'name'].includes(option); n++) option = `${base}${n}`
    list.push({ option, env: `${constName}_${envName(option)}`, kind, param, description })
  }
  for (const name of needed) {
    const { kind, param } = kindOf(name)!
    const where = kind === 'bearer' ? 'Bearer token' : kind === 'basic' ? 'user:password for Basic auth' : `API key, sent as the ${param} ${kind === 'query' ? 'query parameter' : kind}`
    add(kind, param, name, where)
  }
  // GitHub's spec declares no auth at all and still needs it for half its calls.
  if (!Object.keys(schemes).length) add('bearer', '', 'token', 'Bearer token, if the API needs one. The spec declares no auth')
  return { list, declared: Object.keys(schemes).length > 0 }
}

/** Turns schemas into TypeScript, collecting the named types they reach. */
class TypeWriter {
  private names = new Map<string, string>()
  private used: Set<string>
  private queue: string[] = []
  private bodies = new Map<string, string>()
  cut = false

  constructor(private spec: any, taken: string[]) {
    this.used = new Set([...TAKEN_TYPES, ...taken])
  }

  claim(name: string): string {
    let out = name
    for (let n = 2; this.used.has(out); n++) out = `${name}${n}`
    this.used.add(out)
    return out
  }

  private named(ref: string): string {
    const known = this.names.get(ref)
    if (known) return known
    if (resolveSpecRef(this.spec, { $ref: ref }) === undefined) return 'any'
    if (this.names.size >= MAX_TYPES) { this.cut = true; return 'any' }
    const name = this.claim(upperFirst(identifier(decodeURIComponent(ref.split('/').pop() ?? ''), 'model')))
    this.names.set(ref, name)
    this.queue.push(ref)
    return name
  }

  type(schema: any, depth = 0): string {
    if (!schema || typeof schema !== 'object' || depth > MAX_INLINE_DEPTH) return 'any'
    if (typeof schema.$ref === 'string') return this.named(schema.$ref)
    const nullable = schema.nullable === true || schema['x-nullable'] === true
    const base = this.base(schema, depth)
    return nullable && base !== 'any' && !base.split(' | ').includes('null') ? `${base} | null` : base
  }

  private union(parts: string[]): string {
    const unique = [...new Set(parts)]
    return unique.length === 0 || unique.includes('any') ? 'any' : unique.join(' | ')
  }

  private base(schema: any, depth: number): string {
    if (Array.isArray(schema.enum) && schema.enum.length) {
      if (schema.enum.length > MAX_ENUM) return this.union([...new Set<string>(schema.enum.map((v: any) => (v === null ? 'null' : typeof v)))].map((t) => (t === 'object' ? 'any' : t)))
      return this.union(schema.enum.map((v: any) => (v === null || ['string', 'number', 'boolean'].includes(typeof v) ? JSON.stringify(v) : 'any')))
    }
    if (schema.const !== undefined) return ['string', 'number', 'boolean'].includes(typeof schema.const) ? JSON.stringify(schema.const) : 'any'
    if (Array.isArray(schema.allOf) && schema.allOf.length) {
      const parts = schema.allOf.map((s: any) => this.type(s, depth + 1))
      if (schema.properties) parts.push(this.object(schema, depth))
      const kept = [...new Set<string>(parts)].filter((t) => t !== 'any' && t !== 'Record<string, any>')
      return kept.length ? kept.map((t) => (t.includes(' | ') ? `(${t})` : t)).join(' & ') : 'any'
    }
    const choices = schema.oneOf ?? schema.anyOf
    if (Array.isArray(choices) && choices.length) return this.union(choices.map((s: any) => this.type(s, depth + 1)))
    if (Array.isArray(schema.type)) return this.union(schema.type.map((type: string) => (type === 'null' ? 'null' : this.base({ ...schema, type }, depth))))
    switch (schema.type) {
      case 'string': return schema.format === 'binary' ? 'Blob | ArrayBuffer' : 'string'
      case 'integer':
      case 'number': return 'number'
      case 'boolean': return 'boolean'
      case 'null': return 'null'
      case 'array': return `Array<${this.type(schema.items, depth + 1)}>`
    }
    if (schema.type === 'object' || schema.properties || schema.additionalProperties) return this.object(schema, depth)
    return 'any'
  }

  object(schema: any, depth: number): string {
    const entries = Object.entries<any>(schema.properties ?? {})
    if (!entries.length) {
      const value = schema.additionalProperties && typeof schema.additionalProperties === 'object' ? this.type(schema.additionalProperties, depth + 1) : 'any'
      return `Record<string, ${value}>`
    }
    const required = new Set(Array.isArray(schema.required) ? schema.required : [])
    const pad = '  '.repeat(depth + 1)
    const lines = entries.map(([key, value]) => {
      const note = comment(value?.description, 160)
      return `${note ? `${pad}/** ${note} */\n` : ''}${pad}${propertyKey(key)}${required.has(key) ? '' : '?'}: ${this.type(value, depth + 1)}`
    })
    return `{\n${lines.join('\n')}\n${'  '.repeat(depth)}}`
  }

  /** Every named type reached so far, and the ones those reach. */
  declarations(): string[] {
    while (this.queue.length) {
      const ref = this.queue.shift()!
      const name = this.names.get(ref)!
      const schema = resolveSpecRef(this.spec, { $ref: ref }) ?? {}
      const body = this.type(schema)
      const note = comment(schema.description ?? schema.title, 240)
      const doc = note ? `/** ${note} */\n` : ''
      this.bodies.set(name, `${doc}${body.startsWith('{') && !/^\}\s*[|&]/m.test(body) ? `export interface ${name} ${body}` : `export type ${name} = ${body === name ? 'any' : body}`}`)
    }
    return [...this.bodies.values()]
  }
}

function propertyKey(key: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)
}

const FORM_TYPES = ['application/x-www-form-urlencoded', 'multipart/form-data']

/** The content type to send and its schema: JSON when the call takes it. */
function bodyOf(ep: EndpointInfo): { type: string; schema: any; required: boolean; description: string } | undefined {
  const content = ep.requestBody?.content
  if (!content || typeof content !== 'object') return undefined
  const types = Object.keys(content)
  const type = types.find((t) => /^application\/json\b/i.test(t)) ?? types.find((t) => /[+/]json\b/i.test(t)) ?? types.find((t) => FORM_TYPES.includes(t)) ?? types[0]
  if (!type) return undefined
  return { type, schema: content[type]?.schema, required: !!ep.requestBody.required, description: ep.requestBody.description ?? '' }
}

/** The schema of the first 2xx answer, and whether it is bytes. */
function responseOf(spec: any, ep: EndpointInfo): { schema: any; binary: boolean; empty: boolean } {
  const codes = Object.keys(ep.responses ?? {}).filter((c) => /^2/.test(c)).sort()
  for (const code of codes.length ? codes : ['default']) {
    const response = resolveSpecRef(spec, ep.responses?.[code])
    if (!response) continue
    if (response.schema) return { schema: response.schema, binary: response.schema.type === 'file', empty: false }
    const types = Object.keys(response.content ?? {})
    if (!types.length) continue
    const json = types.find((t) => /json/i.test(t))
    if (json) return { schema: response.content[json]?.schema, binary: false, empty: false }
    return { schema: undefined, binary: types.every((t) => /^(image|audio|video|font)\/|octet-stream|pdf|zip|gzip|protobuf/i.test(t)), empty: false }
  }
  return { schema: undefined, binary: false, empty: codes.length > 0 }
}

/** The client's source. Throws with a line to show when the options cannot make one. */
export function generateOpenAPIClient(spec: any, all: EndpointInfo[], options: OpenAPIClientOptions): OpenAPIClientSource {
  const id = identifier(options.name, '')
  if (!id) throw new Error('The client needs a name')
  const className = upperFirst(id)
  const constName = envName(id)

  let endpoints = all
  if (options.operations) {
    const wanted = new Set(options.operations)
    endpoints = all.filter((ep) => wanted.has(operationId(ep)) || wanted.has(ep.name))
    const missing = [...wanted].filter((w) => !all.some((ep) => operationId(ep) === w || ep.name === w))
    if (missing.length) throw new Error(`The spec has no call ${missing.slice(0, 3).join(', ')}${missing.length > 3 ? ` and ${missing.length - 3} more` : ''}`)
  }
  if (!endpoints.length) throw new Error('Pick at least one call')

  const baseURL = (options.baseURL ?? specBaseURL(spec, options.source)).trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(baseURL)) throw new Error('The spec names no server. Give the client a base URL')

  const names = methodNames(endpoints, options.names)
  const types = new TypeWriter(spec, [className, `${className}Options`, `${className}OptionsSchema`])
  const auth = credentials(spec, endpoints, constName)
  const paramTypes: string[] = []
  const methods: OpenAPIClientMethod[] = []
  const bodies: string[] = []
  let repeatsArrays = false

  for (const ep of endpoints) {
    const name = names.get(operationId(ep))!
    const locals = new Set(['params', 'options', 'body'])
    const args: Array<{ name: string; type: string; required: boolean; note: string }> = []

    // Path: each placeholder is an argument, in the path's order, declared or not.
    const path = ep.path.split(/(\{[^}]*\})/).map((part) => {
      const key = /^\{([^}]*)\}$/.exec(part)?.[1]
      if (key === undefined) return templateText(part)
      const param = ep.parameters.find((p) => p.in === 'path' && p.name === key)
      let local = identifier(key, 'id')
      for (let n = 2, base = local; locals.has(local); n++) local = `${base}${n}`
      locals.add(local)
      const type = types.type(resolveSpecRef(spec, param?.schema))
      args.push({ name: local, type: /^(string|number|boolean)$/.test(type) || /^"/.test(type) ? type : 'string | number', required: true, note: param?.description ?? '' })
      return `\${encodeURIComponent(${local})}`
    }).join('')

    const body = bodyOf(ep)
    if (body) args.push({ name: 'body', type: types.type(body.schema), required: body.required, note: body.description || 'The request body' })

    const query = ep.parameters.filter((p) => p.in === 'query')
    const joined = query.filter((p) => p.explode === false && isArray(spec, p))
    if (query.some((p) => p.explode !== false && isArray(spec, p))) repeatsArrays = true
    if (query.length) {
      const typeName = types.claim(`${upperFirst(name)}Params`)
      const lines = query.map((p) => {
        const note = comment(p.description, 240)
        return `${note ? `  /** ${note} */\n` : ''}  ${propertyKey(p.name)}${p.required ? '' : '?'}: ${types.type(p.schema, 1)}`
      })
      paramTypes.push(`export interface ${typeName} {\n${lines.join('\n')}\n}`)
      args.push({ name: 'params', type: typeName, required: query.some((p) => p.required), note: 'The query' })
    }
    const headers = ep.parameters.filter((p) => p.in === 'header' && !/^(authorization|accept|content-type)$/i.test(p.name))
    args.push({
      name: 'options', type: 'RestRequestOptions', required: headers.some((h) => h.required),
      note: headers.length ? `Request options. Headers this call takes: ${headers.map((h) => `${h.name}${h.required ? ' (required)' : ''}`).join(', ')}` : 'Request options: headers, timeout, cache',
    })

    // An argument before a required one cannot be optional, only undefined.
    const lastRequired = args.reduce((last, a, i) => (a.required ? i : last), -1)
    const list = args.map((a, i) => {
      if (a.required) return `${a.name}: ${a.type}`
      if (i < lastRequired) return `${a.name}: ${a.type} | undefined`
      return a.name === 'body' ? `${a.name}?: ${a.type}` : `${a.name}: ${a.type} = {}`
    })
    const response = responseOf(spec, ep)
    const returns = response.binary ? 'ArrayBuffer' : response.empty ? 'void' : types.type(response.schema)
    const call = sendExpression(ep, path, { body, query: query.length > 0, joined, binary: response.binary })

    const doc = [
      comment(ep.summary || ep.description || `Call ${operationId(ep)}`),
      ...(ep.summary && ep.description && comment(ep.description) !== comment(ep.summary) ? ['', comment(ep.description, 600)] : []),
      ...(ep.summary || ep.description ? ['', `\`${comment(operationId(ep), 300).replace(/`/g, "'")}\``] : []),
      ...(ep.deprecated ? ['', '@deprecated The API marks this call as deprecated.'] : []),
      ...args.map((a) => `@param ${a.name} - ${comment(a.note || `The ${a.name} in the path`, 300)}`),
      '@returns The response body. A failed request comes back as an object with `name: \'AxiosError\'`, `status` and `data`, or is thrown with the `throwOnError` option',
    ]
    bodies.push(`  /**\n${doc.map((l) => (l ? `   * ${l}` : '   *')).join('\n')}\n   */\n  async ${name}(${list.join(', ')}): Promise<${returns}> {\n    return ${call}\n  }`)
    methods.push({ id: operationId(ep), name, signature: `${name}(${args.filter((a) => a.name !== 'options').map((a) => `${a.name}${a.required ? '' : '?'}: ${a.type.replace(/\s+/g, ' ')}`).join(', ')}): Promise<${returns.replace(/\s+/g, ' ')}>` })
  }

  const declarations = [...types.declarations(), ...paramTypes]
  const title = comment(spec.info?.title || id, 120)
  const about = comment(spec.info?.summary || spec.info?.description, 400)
  const lit = (text: string) => JSON.stringify(text)
  const first = methods[0]!

  const optionLines = [
    `  baseURL: z.string().default(${lit(baseURL)}).describe('The API base URL'),`,
    `  json: z.boolean().default(true).describe('Send and accept JSON'),`,
    ...auth.list.map((c) => `  ${c.option}: z.string().optional().describe(${lit(`${c.description}. Falls back to the ${c.env} environment variable`.replace(/\s+/g, ' '))}),`),
  ]
  const hook = auth.list.map((c) => {
    const read = `    const ${c.option} = this.options.${c.option} || process.env.${c.env}\n`
    const set = c.kind === 'bearer' ? `this.axios.defaults.headers.common.Authorization = \`Bearer \${${c.option}}\``
      : c.kind === 'basic' ? `this.axios.defaults.headers.common.Authorization = \`Basic \${btoa(${c.option})}\``
      : c.kind === 'header' ? `this.axios.defaults.headers.common[${lit(c.param)}] = ${c.option}`
      : c.kind === 'cookie' ? `this.axios.defaults.headers.common.Cookie = ${lit(`${c.param}=`)} + encodeURIComponent(${c.option})`
      : `this.axios.defaults.params = { ...this.axios.defaults.params, ${lit(c.param)}: ${c.option} }`
    return `${read}    if (${c.option}) ${set}`
  })

  const code = `import { z } from 'zod'
import { Client, RestClient, type ClientState, type RestRequestOptions } from 'luca/client'
import { ClientOptionsSchema } from 'luca'

// Generated by Luca from ${comment(sourceText(options.source), 300) || 'an OpenAPI spec'}
// It is yours to edit. Generating it again writes over your edits.

declare module 'luca/client' {
  interface AvailableClients {
    ${id}: typeof ${className}
  }
}

export const ${className}OptionsSchema = ClientOptionsSchema.extend({
${optionLines.join('\n')}
})
export type ${className}Options = z.infer<typeof ${className}OptionsSchema>
${declarations.length ? `\n${declarations.join('\n\n')}\n` : ''}
/**
 * Client for ${title}.${about ? ` ${about}` : ''}
 *
 * @example
 * \`\`\`typescript
 * const ${id} = container.client('${id}')
 * // ${comment(first.signature, 200)}
 * \`\`\`
 *
 * @extends RestClient
 */
export class ${className} extends RestClient<ClientState, ${className}Options> {
  static override shortcut = 'clients.${id}'
  static override optionsSchema = ${className}OptionsSchema
  static { Client.register(this, '${id}') }
${repeatsArrays ? `
  /** This API reads an array as a repeated key: \`ids=1&ids=2\`. */
  override afterInitialize() {
    this.axios.defaults.paramsSerializer = { indexes: null }
  }
` : ''}${hook.length ? `
  /** Adds the credentials before every request. */
  override async beforeRequest() {
${hook.join('\n')}
  }
` : ''}
${bodies.join('\n\n')}
}

export default ${className}
`

  const notes: string[] = []
  if (auth.list.length && auth.declared) notes.push(`Set ${auth.list.map((c) => c.env).join(' and ')} in the project's .env, or pass ${auth.list.map((c) => c.option).join(' and ')} as an option.`)
  if (auth.list.length && !auth.declared) notes.push(`The spec declares no auth. If the API wants a token, set ${auth.list[0]!.env}.`)
  if (types.cut) notes.push(`These calls reach more than ${MAX_TYPES} types. The rest are typed as any.`)
  const cookies = endpoints.filter((ep) => ep.parameters.some((p) => p.in === 'cookie' && p.required))
  if (cookies.length) notes.push(`${cookies.map((ep) => names.get(operationId(ep))).slice(0, 3).join(', ')} need a cookie. Pass it in options.headers.`)
  return { code, className, methods, env: auth.list.map((c) => c.env), notes }
}

/** A URL may carry a key in its query or its user part. Neither belongs in a file that gets committed. */
function sourceText(source?: string): string {
  if (!source) return ''
  try {
    const url = new URL(source)
    return `${url.protocol}//${url.host}${url.pathname}`
  } catch {
    return source
  }
}

function isArray(spec: any, param: OpenAPIParameter): boolean {
  const type = resolveSpecRef(spec, param.schema)?.type
  return type === 'array' || (Array.isArray(type) && type.includes('array'))
}

function sendExpression(ep: EndpointInfo, path: string, has: { body?: { type: string }; query: boolean; joined: OpenAPIParameter[]; binary: boolean }): string {
  const url = `\`${path}\``
  const params = has.joined.length
    ? `{ ...params, ${has.joined.map((p) => `${JSON.stringify(p.name)}: params?.[${JSON.stringify(p.name)}]?.join(',')`).join(', ')} }`
    : 'params'
  // Extra config goes before the caller's options, headers are merged, so a caller can still override.
  const extra: string[] = []
  if (has.binary) extra.push(`responseType: 'arraybuffer'`)
  const contentType = has.body && !/^application\/json$/i.test(has.body.type) ? has.body.type : undefined
  const tail = (more: string[]) => {
    const all = [...extra, ...more]
    const headers = contentType ? [`headers: { 'Content-Type': ${JSON.stringify(contentType)}, ...options.headers }`] : []
    return all.length || headers.length ? `{ ${[...all, '...options', ...headers].join(', ')} }` : 'options'
  }
  const query = has.query ? (params === 'params' ? ['params'] : [`params: ${params}`]) : []
  switch (ep.method) {
    case 'get': return `this.get(${url}, ${has.query ? params : '{}'}, ${tail([])})`
    case 'delete': return `this.delete(${url}, ${has.query ? params : '{}'}, ${tail(has.body ? ['data: body'] : [])})`
    case 'post':
    case 'put':
    case 'patch': return `this.${ep.method}(${url}, ${has.body ? 'body' : 'undefined'}, ${tail(query)})`
    default: return `this.request({ method: '${ep.method.toUpperCase()}', url: ${url}, ${tail([...query, ...(has.body ? ['data: body'] : [])]).replace(/^options$/, '{ ...options }').slice(2, -2)} })`
  }
}
