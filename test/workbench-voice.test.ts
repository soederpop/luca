import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pcm16ToWav } from '../src/voice/audio'
import { decodeVoiceFrame, encodeVoiceFrame } from '../src/voice/protocol'

// A real workbench host on a scratch project: a stand-in model, and fake
// OpenAI-compatible speech servers this test runs. A client speaks the voice
// protocol on /voice and the chat frames on /ws must show the same turn.

const LUCA_ROOT = join(import.meta.dir, '..')
const CLI = join(LUCA_ROOT, 'src/cli/cli.ts')
const base = realpathSync(process.env.WORKBENCH_TEST_TMP || tmpdir())
const tempDirs: string[] = []
const cacheHome = mkdtempSync(join(base, 'luca-workbench-voice-cache-'))
tempDirs.push(cacheHome)

let audio: ReturnType<typeof Bun.serve>
const spoken: string[] = []

const stubCli = (audioBase: string) => `export async function main(container: any) {
  const providers = container.feature('modelProviders')
  providers.registerLocal('stub', 'http://127.0.0.1:9/v1', 'stub-model')
  providers.registerTransport('openai-chat-completions', {
    apiMode: 'openai-chat-completions',
    async *stream(request: any) {
      const user = [...(request.messages || [])].reverse().find((m: any) => m.role === 'user')?.content
      const reply = 'You said ' + user + '. That is all.'
      for (const word of reply.split(/(?<= )/)) yield { type: 'chunk', text: word }
      yield { type: 'response', response: { content: reply, toolCalls: [] } }
    },
  })
  providers.registerProfile({ id: 'fakestt', kind: 'stt', apiMode: 'openai-audio', auth: 'none', baseURL: '${audioBase}' })
  providers.registerProfile({ id: 'faketts', kind: 'tts', apiMode: 'openai-audio', auth: 'none', baseURL: '${audioBase}' })
}
`

type Proc = ReturnType<typeof Bun.spawn>
interface Running { proc: Proc; port: number; token: string }
const running: Running[] = []

async function firstLine(proc: Proc): Promise<string> {
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
  let buf = ''
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const r = await reader.read()
    if (r.done) break
    buf += new TextDecoder().decode(r.value)
    const i = buf.indexOf('\n')
    if (i >= 0) { reader.releaseLock(); return buf.slice(0, i) }
  }
  throw new Error('no handshake: ' + buf)
}

async function start(): Promise<Running> {
  const dir = mkdtempSync(join(base, 'luca-workbench-voice-'))
  tempDirs.push(dir)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'wb-voice', version: '0.0.0' }))
  mkdirSync(join(dir, 'assistants', 'talker'), { recursive: true })
  writeFileSync(join(dir, 'assistants', 'talker', 'CORE.md'), '---\nprovider: stub\nmodel: stub-model\n---\n\nYou talk.\n')
  writeFileSync(join(dir, 'luca.cli.ts'), stubCli(`http://127.0.0.1:${audio.port}`))
  const proc = Bun.spawn(['bun', 'run', CLI, 'workbench'], {
    cwd: dir, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore',
    env: { ...process.env, XDG_CACHE_HOME: cacheHome, HOME: join(cacheHome, 'home'), LUCA_PLUGINS: '' },
  })
  const info = JSON.parse(await firstLine(proc))
  const wb = { proc, port: info.port, token: info.token }
  running.push(wb)
  return wb
}

function socket(url: string): Promise<{ ws: WebSocket; got: any[]; audio: any[]; next: (type: string, ms?: number) => Promise<any> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    const got: any[] = []
    const frames: any[] = []
    const waiters: Array<{ type: string; resolve: (m: any) => void }> = []
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') { frames.push(decodeVoiceFrame(new Uint8Array(e.data))); return }
      const m = JSON.parse(e.data)
      got.push(m)
      for (const w of [...waiters]) if (w.type === m.type) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m) }
    }
    const next = (type: string, ms = 20_000) => {
      const seen = got.find((m) => m.type === type && !m.__taken)
      if (seen) { seen.__taken = true; return Promise.resolve(seen) }
      return new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error(`no ${type}; got ${got.map((m) => m.type).join(',')}`)), ms)
        waiters.push({ type, resolve: (m) => { clearTimeout(t); m.__taken = true; res(m) } })
      })
    }
    ws.onopen = () => resolve({ ws, got, audio: frames, next })
    ws.onerror = () => reject(new Error('socket failed: ' + url))
  })
}

beforeAll(() => {
  audio = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (path === '/v1/audio/transcriptions') return Response.json({ text: 'hello there' })
      if (path === '/v1/audio/speech') {
        spoken.push((await req.json()).input)
        return new Response(pcm16ToWav(new Uint8Array(2400), 24_000) as any)
      }
      return new Response('no', { status: 404 })
    },
  })
})

afterAll(() => {
  for (const r of running) { try { r.proc.kill() } catch {} }
  audio.stop(true)
  for (const d of tempDirs) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
})

describe('workbench voice', () => {
  it('lists engines, then runs a spoken turn through the chat', async () => {
    const wb = await start()
    const auth = { Authorization: `Bearer ${wb.token}`, 'content-type': 'application/json' }
    const engines = await (await fetch(`http://127.0.0.1:${wb.port}/voice/engines`, { headers: auth })).json()
    expect(engines.engines.map((e: any) => `${e.kind}:${e.id}`)).toEqual(expect.arrayContaining(['stt:fakestt', 'tts:faketts', 'stt:whisper-cli']))

    const opened = await (await fetch(`http://127.0.0.1:${wb.port}/chat/open`, { method: 'POST', headers: auth, body: JSON.stringify({ assistant: 'talker' }) })).json()
    const conversationId = opened.conversationId
    const chat = await socket(`ws://127.0.0.1:${wb.port}/ws?token=${wb.token}`)
    const voice = await socket(`ws://127.0.0.1:${wb.port}/voice?token=${wb.token}&assistant=talker&conversationId=${conversationId}&stt=fakestt&tts=faketts`)

    voice.ws.send(JSON.stringify({ type: 'voice.session.start', protocolVersion: 1 }))
    expect((await voice.next('voice.session.started')).state).toBe('listening')
    const turnId = crypto.randomUUID()
    voice.ws.send(JSON.stringify({ type: 'voice.input.started', turnId, sampleRate: 16_000 }))
    voice.ws.send(encodeVoiceFrame({ kind: 'input-pcm', turnId, sampleRate: 16_000, flags: 0, pcm: new Uint8Array(16_000) }))
    voice.ws.send(JSON.stringify({ type: 'voice.input.ended', turnId }))

    expect((await voice.next('voice.transcript')).text).toBe('hello there')
    expect((await voice.next('voice.audio.started')).sampleRate).toBe(24_000)
    await voice.next('voice.audio.ended')
    expect(voice.audio.length).toBeGreaterThan(0)
    expect(spoken.join(' ')).toContain('You said hello there')

    // The chat tile's socket saw the same turn as ordinary chat frames.
    const chatStart = chat.got.find((m) => m.type === 'chat-start' && m.conversationId === conversationId)
    expect(chatStart?.text).toBe('hello there')
    expect(chat.got.some((m) => m.type === 'chat-done' && m.conversationId === conversationId)).toBe(true)

    voice.ws.send(JSON.stringify({ type: 'voice.playback.completed', turnId }))
    expect((await voice.next('voice.state')).state).toBeDefined()

    // And the turn is in the conversation's history.
    const again = await (await fetch(`http://127.0.0.1:${wb.port}/chat/open`, { method: 'POST', headers: auth, body: JSON.stringify({ assistant: 'talker', conversationId }) })).json()
    expect(again.messages.map((m: any) => m.role)).toEqual(['user', 'assistant'])
    voice.ws.close()
    chat.ws.close()
  }, 90_000)

  it('refuses a voice socket without a chat', async () => {
    const wb = running[0] ?? await start()
    const closed = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${wb.port}/voice?token=${wb.token}`)
      ws.onclose = (e) => resolve(e.code)
    })
    expect(closed).toBe(1008)
  })
})
