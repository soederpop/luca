import { describe, expect, it, afterAll } from 'bun:test'
import { mkdtempSync, writeFileSync, readFileSync, statSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { AGIContainer } from '../src/agi/container.server'
import { setConfigEntry, removeConfigEntry, transcribeWithTelnyx } from '../src/agi/features/voice-providers'
import { pcm16ToWav } from '../src/voice/audio'

// Voice setup on voiceProviders: the saved choice, keys and servers written
// to a scratch model-providers.yml, and the Telnyx engines with a stand-in
// connector. Nothing here touches ~/.luca.

const base = realpathSync(process.env.WORKBENCH_TEST_TMP || tmpdir())
const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

const MACHINE_FILE = `# Machine-wide model providers.
default: claude-code

hosts:
  chief: http://chief:1234/v1 # LM Studio on chief

# LLMs
deepseek: chief/deepseek-v4

# Voice servers
whisper:
  kind: stt
  baseURL: http://chief:8001
  apiKeyEnv: WHISPER_TEST_KEY_UNSET

kokoro:
  kind: tts
  baseURL: http://chief:8002
`

function setup(text = MACHINE_FILE) {
  const dir = mkdtempSync(join(base, 'luca-voice-setup-'))
  dirs.push(dir)
  const configFile = join(dir, 'model-providers.yml')
  writeFileSync(configFile, text)
  // The project folder is the scratch folder: a saved key goes in its .env.
  const c = new AGIContainer({ cwd: dir } as any)
  const mp: any = c.feature('modelProviders', { useConfigFiles: false } as any)
  mp.loadConfigFiles([{ path: configFile }])
  const vp: any = c.feature('voiceProviders' as any, { configFile } as any)
  Object.defineProperty(vp, 'modelProviders', { get: () => mp })
  const store = c.store(`voice-test-${c.utils.uuid()}`, { scope: 'tmp', initial: {} })
  Object.defineProperty(vp, 'preferencesStore', { get: () => store })
  dirs.push(store.path)
  return { vp, mp, configFile, dir, read: () => readFileSync(configFile, 'utf8'), env: () => readFileSync(join(dir, '.env'), 'utf8') }
}

describe('model-providers.yml edits', () => {
  it('replaces one entry and keeps every other line, comments too', () => {
    const out = setConfigEntry(MACHINE_FILE, 'whisper', 'whisper:\n  kind: stt\n  baseURL: http://chief:9001\n')
    expect(out).toContain('baseURL: http://chief:9001')
    expect(out).not.toContain('WHISPER_TEST_KEY_UNSET')
    expect(out).toContain('# Voice servers')
    expect(out).toContain('chief: http://chief:1234/v1 # LM Studio on chief')
    expect(out.indexOf('whisper:')).toBeLessThan(out.indexOf('kokoro:'))
  })

  it('appends a new entry at the end', () => {
    const out = setConfigEntry(MACHINE_FILE, 'elevenlabs', 'elevenlabs:\n  kind: tts\n')
    expect(out.endsWith('\nelevenlabs:\n  kind: tts\n')).toBe(true)
    expect(out.startsWith(MACHINE_FILE.trimEnd())).toBe(true)
  })

  it('does not take a key that only starts with the id', () => {
    const text = 'kokoro-two:\n  kind: tts\nkokoro:\n  kind: tts\n'
    expect(removeConfigEntry(text, 'kokoro')).toBe('kokoro-two:\n  kind: tts\n')
  })

  it('removes an entry without leaving a double gap', () => {
    const out = removeConfigEntry(MACHINE_FILE, 'whisper')
    expect(out).not.toContain('whisper:')
    expect(out).not.toContain('\n\n\n')
    expect(out).toContain('kokoro:\n  kind: tts')
    expect(removeConfigEntry(MACHINE_FILE, 'nope')).toBe(MACHINE_FILE)
  })
})

describe('voiceProviders setup', () => {
  it('lists telnyx for both kinds, needing its key', () => {
    const { vp } = setup()
    const prev = process.env.TELNYX_API_KEY
    delete process.env.TELNYX_API_KEY
    try {
      const telnyx = vp.list().filter((e: any) => e.id === 'telnyx')
      expect(telnyx.map((e: any) => e.kind).sort()).toEqual(['stt', 'tts'])
      expect(telnyx[0].problem).toBe('TELNYX_API_KEY is not set')
    } finally {
      if (prev !== undefined) process.env.TELNYX_API_KEY = prev
    }
  })

  it('saves a choice, uses it as the default, and drops a voice of the old engine', async () => {
    const { vp } = setup()
    expect(vp.defaultSpec('tts')).toBe('kokoro')
    await vp.choose({ tts: 'voicebox', voice: 'my-clone', stt: 'whisper-cli:base.en' })
    expect(vp.preferences()).toEqual({ tts: 'voicebox', voice: 'my-clone', stt: 'whisper-cli:base.en' })
    expect(vp.defaultSpec('tts')).toBe('voicebox')
    expect(vp.textToSpeech().voice).toBe('my-clone')
    // A saved voice is not given to another engine.
    expect(vp.textToSpeech('kokoro').voice).not.toBe('my-clone')
    await vp.choose({ tts: 'kokoro' })
    expect(vp.preferences().voice).toBeUndefined()
    await vp.choose({ stt: null })
    expect(vp.defaultSpec('stt')).toBe('whisper')
  })

  it('refuses an engine it does not know, or of the wrong kind', async () => {
    const { vp } = setup()
    await expect(vp.choose({ tts: 'nope' })).rejects.toThrow(/not a text-to-speech engine/)
    await expect(vp.choose({ stt: 'kokoro' })).rejects.toThrow(/speech-to-text/)
  })

  it('saves an ElevenLabs key in the project .env, and only the variable name in the machine file', async () => {
    const { vp, read, env, dir } = setup()
    const prev = process.env.ELEVENLABS_API_KEY
    delete process.env.ELEVENLABS_API_KEY
    try {
      expect(vp.list().find((e: any) => e.id === 'elevenlabs').problem).toMatch(/not set/)
      const saved = await vp.saveKey('elevenlabs', '  sk_test_123  ')
      expect(saved.env).toBe('ELEVENLABS_API_KEY')
      expect(read()).toContain('elevenlabs:\n  kind: tts\n  apiMode: elevenlabs\n  label: ElevenLabs\n  apiKeyEnv: ELEVENLABS_API_KEY\n')
      expect(read()).toContain('# Voice servers')
      // The value is nowhere in the machine file.
      expect(read()).not.toContain('sk_test_123')
      expect(env()).toContain('ELEVENLABS_API_KEY=sk_test_123\n')
      expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o600)
      expect(process.env.ELEVENLABS_API_KEY).toBe('sk_test_123')
      const row = vp.list().find((e: any) => e.id === 'elevenlabs')
      expect(row.problem).toBeNull()
      expect(row.label).toBe('ElevenLabs')
    } finally {
      if (prev !== undefined) process.env.ELEVENLABS_API_KEY = prev
      else delete process.env.ELEVENLABS_API_KEY
    }
  })

  it('sets a key on a speech server of the machine file, and refuses others', async () => {
    const { vp, read, env } = setup()
    // The server's entry already names a variable: the key goes under that name.
    await vp.saveKey('whisper', 'abc')
    expect(read()).toContain('apiKeyEnv: WHISPER_TEST_KEY_UNSET')
    expect(read()).not.toContain('apiKey: abc')
    expect(env()).toContain('WHISPER_TEST_KEY_UNSET=abc\n')
    delete process.env.WHISPER_TEST_KEY_UNSET
    await expect(vp.saveKey('deepseek', 'x')).rejects.toThrow(/saves keys for/)
    await expect(vp.saveKey('telnyx', 'two words')).rejects.toThrow(/one word/)
  })

  it('adds and removes an OpenAI-compatible server, and clears a choice of it', async () => {
    const { vp, read, dir } = setup()
    await expect(vp.addServer({ id: 'Bad Id', kind: 'tts', baseURL: 'http://x' })).rejects.toThrow(/lowercase/)
    await expect(vp.addServer({ id: 'k2', kind: 'tts', baseURL: 'not a url' })).rejects.toThrow(/not a URL/)
    await expect(vp.addServer({ id: 'deepseek', kind: 'tts', baseURL: 'http://x:1' })).rejects.toThrow(/already/)
    await vp.addServer({ id: 'k2', kind: 'tts', baseURL: 'http://box:8880/v1/', model: 'kokoro', voice: 'af_bella' })
    expect(read()).toContain('k2:\n  kind: tts\n  baseURL: http://box:8880/v1\n  defaultModel: kokoro\n  voice: af_bella\n')
    // A server with a key: the entry names a variable made from its id, the value goes in .env.
    await vp.addServer({ id: 'my-box', kind: 'stt', baseURL: 'http://box:9000', apiKey: ' sek ' })
    expect(read()).toContain('apiKeyEnv: MY_BOX_API_KEY')
    expect(read()).not.toContain('sek')
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain('MY_BOX_API_KEY=sek\n')
    delete process.env.MY_BOX_API_KEY
    expect(vp.list().some((e: any) => e.id === 'k2' && e.kind === 'tts')).toBe(true)
    await vp.choose({ tts: 'k2' })
    await vp.removeProvider('k2')
    expect(read()).not.toContain('k2:')
    expect(vp.list().some((e: any) => e.id === 'k2')).toBe(false)
    expect(vp.preferences().tts).toBeUndefined()
    await expect(vp.removeProvider('deepseek')).rejects.toThrow(/not a speech provider/)
  })

  it('setupView marks what runs, what needs a key, and a server that does not answer', async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response('ok') })
    try {
      const { vp } = setup(`up:\n  kind: tts\n  baseURL: http://127.0.0.1:${server.port}\ndown:\n  kind: stt\n  baseURL: http://127.0.0.1:9\n`)
      const view = await vp.setupView()
      const row = (kind: string, id: string) => view.engines.find((e: any) => e.kind === kind && e.id === id)
      expect(row('tts', 'up').status).toBe('ready')
      expect(row('tts', 'up').configured).toBe(true)
      expect(row('tts', 'up').guide).toBe('kokoro')
      expect(row('stt', 'down').status).toBe('not running')
      expect(row('tts', 'elevenlabs').keyEnv).toBe('ELEVENLABS_API_KEY')
      expect(view.active.tts).toBe('up')
      expect(view.guides.find((g: any) => g.id === 'voicebox').link.url).toBe('https://voicebox.sh')
    } finally {
      server.stop(true)
    }
  })
})

describe('voice lists', () => {
  it('lists VoiceBox profiles as voices', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: (req) => new URL(req.url).pathname === '/profiles'
        ? Response.json([{ id: 'p1', name: 'Jon clone', language: 'en' }, { id: 'p2', name: 'Narrator' }, { name: 'no id' }])
        : new Response('no', { status: 404 }),
    })
    try {
      const { vp } = setup(`voicebox:\n  kind: tts\n  apiMode: voicebox\n  baseURL: http://127.0.0.1:${server.port}\n`)
      const list = await vp.listVoices('voicebox')
      expect(list.error).toBeUndefined()
      expect(list.voices).toEqual([{ id: 'p1', label: 'Jon clone · en' }, { id: 'p2', label: 'Narrator' }])
    } finally {
      server.stop(true)
    }
  })
})

describe('telnyx engines', () => {
  it('speaks through the connector and gives PCM16', async () => {
    const { vp } = setup()
    const spoken: any[] = []
    const pcm = new Uint8Array(2400 * 2)
    vp.telnyx = () => ({ speak: async (text: string, o: any) => { spoken.push([text, o]); return pcm16ToWav(pcm, 24_000) } })
    const tts = vp.textToSpeech('telnyx', { voice: 'Telnyx.NaturalHD.astra' })
    const out = await tts.synthesize('Hello **there** [laughs]', { signal: new AbortController().signal })
    expect(spoken).toEqual([['Hello there', { voice: 'Telnyx.NaturalHD.astra' }]])
    expect(out.sampleRate).toBe(24_000)
    expect(out.pcm.byteLength).toBe(pcm.byteLength)
  })

  it('transcribes one utterance from the final frames of a stream', async () => {
    const sent: any[] = []
    const socket = new EventEmitter() as any
    socket.send = (text: string) => {
      sent.push(JSON.parse(text))
      setTimeout(() => {
        stream.emit('event', { type: 'transcript', transcript: 'hello', is_final: false })
        stream.emit('event', { type: 'transcript', transcript: 'hello there', is_final: true })
        stream.emit('event', { type: 'transcript', transcript: 'friend', is_final: true })
        socket.emit('close')
      }, 5)
    }
    const stream = new EventEmitter() as any
    Object.assign(stream, { socket, waitForOpen: async () => {}, send: (b: Buffer) => sent.push(b.byteLength), close: () => {} })
    let opened: any
    const connector = { createTranscriptionStream: async (o: any) => { opened = o; return stream } }
    const text = await transcribeWithTelnyx(connector, new Uint8Array(40_000), { sampleRate: 16_000, language: 'en' })
    expect(text).toBe('hello there friend')
    expect(opened).toEqual({ sampleRate: 16_000 })
    expect(sent).toEqual([32_000, 8_000, { type: 'CloseStream' }])
  })
})
