import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readChatServiceStart, sessionRow } from '../src/workbench/chat-services'
import { chatExampleHtml } from '../src/workbench/chat-example'

const CLI = join(join(import.meta.dir, '..'), 'src/cli/cli.ts')
type Proc = ReturnType<typeof Bun.spawn>
let dir: string
let cacheHome: string
let proc: Proc
let base = ''
let token = ''
let hostPort = 0

/** A stand-in model: no LLM. It echoes the user's message. */
const STUB_CLI = `export async function main(container: any) {
  const providers = container.feature('modelProviders')
  providers.registerLocal('stub', 'http://127.0.0.1:9/v1', 'stub-model')
  providers.registerTransport('openai-chat-completions', {
    apiMode: 'openai-chat-completions',
    async *stream(request: any) {
      const user = [...(request.messages || [])].reverse().find((m: any) => m.role === 'user')?.content
      const reply = 'You said ' + (typeof user === 'string' ? user : JSON.stringify(user))
      yield { type: 'chunk', text: reply }
      yield { type: 'response', response: { content: reply, toolCalls: [] } }
    },
  })
}
`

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
const view = async () => (await get('/chat-services')).body
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 30000): Promise<T> {
  const deadline = Date.now() + ms
  let v = await read()
  while (!ok(v) && Date.now() < deadline) { await Bun.sleep(80); v = await read() }
  return v
}
const health = async (port: number) => {
  try { return (await (await fetch(`http://127.0.0.1:${port}/api/chat/health`)).json()) as any } catch { return null }
}

/** Open a session on a chat service the way its client does: one `init` request on the socket. */
async function openSession(wsUrl: string, assistant: string) {
  const ws = new WebSocket(wsUrl)
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error('socket failed')) })
  const reply = await new Promise<any>((resolve) => {
    ws.onmessage = (e) => {
      const frame = JSON.parse(String(e.data))
      if (frame.replyTo === 'r1') resolve(frame)
    }
    ws.send(JSON.stringify({ type: 'init', requestId: 'r1', data: { assistant } }))
  })
  return { ws, reply }
}

beforeAll(async () => {
  const root = realpathSync(tmpdir())
  dir = mkdtempSync(join(root, 'luca-workbench-chat-services-'))
  cacheHome = mkdtempSync(join(root, 'luca-workbench-chat-services-cache-'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'wb-chat-services', version: '0.0.0' }))
  for (const name of ['alpha', 'beta', 'gamma']) {
    mkdirSync(join(dir, 'assistants', name), { recursive: true })
    writeFileSync(join(dir, 'assistants', name, 'CORE.md'), `---\nprovider: stub\nmodel: stub-model\ndescription: The ${name} one\n---\n\nYou are ${name}.\n`)
  }
  writeFileSync(join(dir, 'luca.cli.ts'), STUB_CLI)
  proc = Bun.spawn(['bun', 'run', CLI, 'workbench'], {
    cwd: dir, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore',
    // HOME too: assistants in ~/.luca/assistants would join the project's.
    env: { ...process.env, XDG_CACHE_HOME: cacheHome, HOME: join(cacheHome, 'home'), LUCA_PLUGINS: '' },
  })
  const info = JSON.parse(await firstLine(proc))
  base = `http://127.0.0.1:${info.port}`
  hostPort = info.port
  token = info.token
}, 120000)

afterAll(() => {
  try { proc?.kill() } catch {}
  for (const d of [dir, cacheHome]) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
})

describe('the chat example page', () => {
  const html = chatExampleHtml()
  it('is one file that loads the kit and the web runtime from its own server', () => {
    expect(html.startsWith('<!doctype html>')).toBe(true)
    expect(html).toContain('href="/_luca/desktop/kit.css"')
    expect(html).toContain("SERVER + '/_luca/web.mjs'")
    // Nothing else is loaded: no other stylesheet, no other script file.
    expect(html.match(/<link[^>]+href=/g)?.length).toBe(1)
    expect(html.match(/<script[^>]+src=/g)?.length).toBe(1)
  })
  it('talks to the chat service through the chatService client and gives it page tools', () => {
    expect(html).toContain("container.client('chatService'")
    for (const tool of ['canvas_render', 'canvas_run', 'canvas_read', 'canvas_clear']) expect(html).toContain(`chat.registerTool('${tool}'`)
    // The canvas frame is sandboxed without allow-same-origin: it cannot reach the page or its token.
    expect(html).toMatch(/<iframe[^>]+sandbox="[^"]*allow-scripts[^"]*"/)
    expect(html).not.toContain('allow-same-origin')
  })
  it('has a module script that parses', () => {
    const script = html.match(/<script type="module">([\s\S]*?)<\/script>\s*<\/body>/)?.[1] ?? ''
    expect(script.length).toBeGreaterThan(1000)
    expect(() => new Bun.Transpiler({ loader: 'js' }).transformSync(script)).not.toThrow()
  })
})

describe('readChatServiceStart', () => {
  const have = ['alpha', 'beta']
  it('reads a start request', () => {
    expect(readChatServiceStart({ assistants: ['beta', 'alpha', 'beta'] }, have)).toEqual({ assistants: ['beta', 'alpha'], defaultAssistant: 'beta', isolation: 'process' })
    expect(readChatServiceStart({ assistants: 'alpha, beta', defaultAssistant: 'beta', isolation: 'inline', port: '4500', token: ' s3 ' }, have))
      .toEqual({ assistants: ['alpha', 'beta'], defaultAssistant: 'beta', isolation: 'inline', port: 4500, token: 's3' })
    expect(() => readChatServiceStart({}, have)).toThrow('at least one assistant')
    expect(() => readChatServiceStart({ assistants: ['nope'] }, have)).toThrow('No assistant named nope')
    expect(() => readChatServiceStart({ assistants: ['alpha'], defaultAssistant: 'beta' }, have)).toThrow('not one of alpha')
    expect(() => readChatServiceStart({ assistants: ['alpha'], isolation: 'jail' }, have)).toThrow('inline or process')
    expect(() => readChatServiceStart({ assistants: ['alpha'], port: 70000 }, have)).toThrow('1 to 65535')
  })

  it('reads a session whatever holds it', () => {
    expect(sessionRow({ id: 's1', assistantName: 'alpha', turn: null, subscribers: new Set([1, 2]) })).toEqual({ sessionId: 's1', assistant: 'alpha', status: 'idle', subscribers: 2 })
    expect(sessionRow({ sessionId: 's2', assistant: 'beta', status: 'running', subscribers: 1 })).toEqual({ sessionId: 's2', assistant: 'beta', status: 'running', subscribers: 1 })
    expect(sessionRow({ id: 's3', assistantName: 'alpha', turn: { id: 't' }, subscribers: new Set() }).status).toBe('running')
  })
})

describe('chat services', () => {
  it('needs the token', async () => {
    expect((await fetch(base + '/chat-services')).status).toBe(401)
  })

  it('lists nothing at first', async () => {
    const v = await view()
    expect(v.instances).toEqual([])
    expect(v.text).toBe('none listening')
    expect(v.isolations).toEqual(['process', 'inline'])
    expect(v.defaultIsolation).toBe('process')
  })

  it('refuses what it cannot run', async () => {
    expect((await post('/chat-services/start', {})).status).toBe(400)
    const unknown = await post('/chat-services/start', { assistants: ['nope'] })
    expect(unknown.status).toBe(400)
    expect(unknown.body.error).toContain('alpha')
    expect((await post('/chat-services/start', { assistants: ['alpha'], defaultAssistant: 'beta' })).status).toBe(400)
    expect((await post('/chat-services/start', { assistants: ['alpha'], isolation: 'jail' })).status).toBe(400)
    expect((await post('/chat-services/nope/stop')).status).toBe(404)
    expect((await get('/chat-services/nope/sessions')).status).toBe(404)
    expect((await view()).instances).toEqual([])
  })

  it('runs two instances with their own assistants, and stops one', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${hostPort}/ws?token=${token}`)
    const frames: any[] = []
    await new Promise<void>((resolve) => { ws.onopen = () => resolve() })
    ws.onmessage = (e) => frames.push(JSON.parse(String(e.data)))

    // Both asked for at once: each still gets its own free port.
    const [one, two] = await Promise.all([
      post('/chat-services/start', { assistants: ['alpha', 'beta'], defaultAssistant: 'beta', isolation: 'inline' }),
      post('/chat-services/start', { assistants: ['gamma'], token: 'sesame' }),
    ])
    expect(one.status).toBe(200)
    expect(two.status).toBe(200)
    expect(JSON.stringify(two.body)).not.toContain('sesame')

    const v = await until(view, (x) => x.instances.length === 2 && x.instances.every((i: any) => i.status !== 'starting'))
    const a = v.instances.find((i: any) => i.key === one.body.instance.key)
    const b = v.instances.find((i: any) => i.key === two.body.instance.key)
    expect(a.status).toBe('listening')
    expect(b.status).toBe('listening')
    expect(a.port).not.toBe(b.port)
    expect(a).toMatchObject({ assistants: ['alpha', 'beta'], defaultAssistant: 'beta', isolation: 'inline', hasToken: false, host: '127.0.0.1', sessions: 0, connections: 0, runningTurns: 0 })
    expect(b).toMatchObject({ assistants: ['gamma'], defaultAssistant: 'gamma', isolation: 'process', hasToken: true })
    expect(a.title).toBe(`chat :${a.port}`)
    expect(a.url).toBe(`http://127.0.0.1:${a.port}`)
    expect(a.wsUrl).toBe(`ws://127.0.0.1:${a.port}/api/chat/ws`)
    expect(a.healthUrl).toBe(`http://127.0.0.1:${a.port}/api/chat/health`)
    expect(v.text).toBe('2 listening')
    expect(JSON.stringify(v)).not.toContain('sesame')
    expect(frames.some((f) => f.type === 'chat-services')).toBe(true)

    expect(await health(a.port)).toMatchObject({ ok: true, auth: false })
    expect(await health(b.port)).toMatchObject({ ok: true, auth: true })
    // The token guards the second one's REST routes.
    expect((await fetch(`${b.url}/api/chat/assistants`)).status).toBe(401)

    // Each instance serves the example chat page at its root, and the web runtime the page imports.
    expect(a.exampleUrl).toBe(`http://127.0.0.1:${a.port}/`)
    for (const instance of [a, b]) {
      // Public on a token instance too: the page asks for the token itself.
      const page = await fetch(instance.exampleUrl)
      expect(page.status).toBe(200)
      expect(page.headers.get('content-type')).toContain('text/html')
      expect(await page.text()).toBe(chatExampleHtml())
    }
    expect((await fetch(`${a.url}/example.html`)).status).toBe(200)
    expect((await fetch(`${a.url}/_luca/desktop/kit.css`)).status).toBe(200)
    // dist/browser.mjs when it is built, else a redirect to the same version on unpkg.
    const runtime = await fetch(`${a.url}/_luca/web.mjs`, { redirect: 'manual' })
    expect([200, 302]).toContain(runtime.status)
    if (runtime.status === 200) expect(runtime.headers.get('content-type')).toContain('javascript')
    else expect(runtime.headers.get('location')).toMatch(/^https:\/\/unpkg\.com\/luca@[^/]+\/dist\/browser\.mjs$/)

    const offered = (await (await fetch(`${a.url}/api/chat/assistants`)).json()) as any
    expect(offered.defaultAssistant).toBe('beta')
    // The allow-list is the chat server's own option: checked when this luca has it.
    if (!v.notice) {
      expect([...offered.assistants].sort()).toEqual(['alpha', 'beta'])
      const theirs = (await (await fetch(`${b.url}/api/chat/assistants`, { headers: { Authorization: 'Bearer sesame' } })).json()) as any
      expect(theirs.assistants).toEqual(['gamma'])
    }

    // A session on the first: its list and the counts follow.
    expect((await get(`/chat-services/${a.key}/sessions`)).body).toMatchObject({ key: a.key, sessions: [], text: 'no sessions' })
    const seen = frames.length
    const session = await openSession(a.wsUrl, 'alpha')
    expect(session.reply.data.assistant).toBe('alpha')
    const list = await until(() => get(`/chat-services/${a.key}/sessions`), (r) => r.body.sessions.length === 1)
    expect(list.body.sessions[0]).toEqual({ sessionId: session.reply.data.sessionId, assistant: 'alpha', status: 'idle', subscribers: 1 })
    expect(list.body.text).toBe('1 session')
    expect(list.body.title).toBe(`chat :${a.port}`)
    // By port too.
    expect((await get(`/chat-services/${a.port}/sessions`)).body.sessions.length).toBe(1)
    const live = (await until(view, (x) => x.instances.find((i: any) => i.key === a.key)?.sessions === 1)).instances.find((i: any) => i.key === a.key)
    expect(live).toMatchObject({ sessions: 1, connections: 1 })
    await until(async () => frames, (f) => f.slice(seen).some((x) => x.type === 'chat-services'))
    expect(frames.slice(seen).some((f) => f.type === 'chat-services')).toBe(true)
    session.ws.close()

    // Stop the first: the second still answers.
    expect((await post(`/chat-services/${a.key}/stop`)).status).toBe(200)
    const after = await view()
    expect(after.instances.map((i: any) => i.key)).toEqual([b.key])
    expect(after.text).toBe('1 listening')
    expect(await health(a.port)).toBeNull()
    expect(await health(b.port)).toMatchObject({ ok: true })
    expect((await post(`/chat-services/${a.key}/stop`)).status).toBe(404)
    ws.close()
  }, 60000)

  it('reports a port that is taken, and lets the row be cleared', async () => {
    const before = (await view()).instances.length
    const started = await post('/chat-services/start', { assistants: ['alpha'], port: hostPort, isolation: 'inline' })
    expect(started.status).toBe(200)
    const v = await until(view, (x) => x.instances.find((i: any) => i.key === started.body.instance.key)?.status === 'failed')
    const row = v.instances.find((i: any) => i.key === started.body.instance.key)
    expect(row.status).toBe('failed')
    expect(row.error.length).toBeGreaterThan(3)
    expect(row.url).toBeNull()
    expect((await post(`/chat-services/${row.key}/stop`)).status).toBe(200)
    expect((await view()).instances.length).toBe(before)
  }, 30000)

  it('stops every instance when the host closes', async () => {
    const started = await post('/chat-services/start', { assistants: ['alpha'], isolation: 'inline' })
    const v = await until(view, (x) => x.instances.length === 2 && x.instances.every((i: any) => i.status === 'listening'))
    const ports: number[] = v.instances.map((i: any) => i.port)
    expect(ports.length).toBe(2)
    expect(v.instances.some((i: any) => i.key === started.body.instance.key)).toBe(true)
    for (const port of ports) expect(await health(port)).toMatchObject({ ok: true })
    // The app holds the host's stdin open; its end is the host's close.
    try { (proc.stdin as any).end() } catch {}
    await Promise.race([proc.exited, Bun.sleep(10000)])
    for (const port of ports) expect(await until(() => health(port), (h) => h === null, 5000)).toBeNull()
  }, 60000)
})
