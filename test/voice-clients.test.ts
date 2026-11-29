import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { NodeContainer } from '../src/node/container'
import { pcm16ToWav } from '../src/voice/audio'

// A fake OpenAI-compatible audio server: records what it was sent.
let server: ReturnType<typeof Bun.serve>
let base = ''
const seen: Array<{ path: string; auth: string | null; form?: Record<string, string>; json?: any; fileType?: string; fileName?: string }> = []

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const auth = req.headers.get('authorization')
      if (url.pathname.endsWith('/audio/transcriptions')) {
        const form = await req.formData()
        const file = form.get('file') as File
        const fields: Record<string, string> = {}
        form.forEach((v, k) => { if (typeof v === 'string') fields[k] = v })
        seen.push({ path: url.pathname, auth, form: fields, fileType: file.type, fileName: file.name })
        return Response.json({ text: `  heard ${file.size} bytes  ` })
      }
      if (url.pathname.endsWith('/audio/speech')) {
        const json = await req.json()
        seen.push({ path: url.pathname, auth, json })
        const samples = new Uint8Array([1, 0, 2, 0, 3, 0])
        return new Response(pcm16ToWav(samples, 24_000) as any, { headers: { 'content-type': 'audio/wav' } })
      }
      if (url.pathname.endsWith('/audio/voices')) return Response.json({ voices: ['af_heart', { id: 'am_adam', name: 'Adam' }] })
      if (url.pathname === '/health') return new Response('ok')
      return new Response('nope', { status: 404 })
    },
  })
  base = `http://127.0.0.1:${server.port}`
})

afterAll(() => server.stop(true))

describe('speechToText client', () => {
  it('uploads raw PCM as a WAV with the model and language, and trims the text', async () => {
    const c = new NodeContainer()
    const stt = c.client('speechToText', { baseURL: base, model: 'large-v3', apiKey: 'k1' })
    const text = await stt.transcribe(new Uint8Array(3200), { sampleRate: 16_000, language: 'en' })
    expect(text).toBe(`heard ${44 + 3200} bytes`)
    const req = seen.at(-1)!
    expect(req.path).toBe('/v1/audio/transcriptions')
    expect(req.auth).toBe('Bearer k1')
    expect(req.form).toMatchObject({ model: 'large-v3', language: 'en', response_format: 'json' })
    expect(req.fileType).toMatch(/wav/)
    expect(req.fileName).toBe('audio.wav')
    expect(stt.state.get('requestCount')).toBe(1)
  })

  it('does not add a second /v1 when the base URL has one', async () => {
    const c = new NodeContainer()
    await c.client('speechToText', { baseURL: `${base}/v1` }).transcribe(pcm16ToWav(new Uint8Array(2), 16_000))
    expect(seen.at(-1)!.path).toBe('/v1/audio/transcriptions')
  })

  it('never sends OPENAI_API_KEY to a server that is not OpenAI', async () => {
    const before = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'sk-should-not-leak'
    try {
      const c = new NodeContainer()
      await c.client('speechToText', { baseURL: base }).transcribe(new Uint8Array(2))
      expect(seen.at(-1)!.auth).toBeNull()
    } finally {
      if (before === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = before
    }
  })

  it('sends a Blob as it is, named for its type', async () => {
    const c = new NodeContainer()
    await c.client('speechToText', { baseURL: base }).transcribe(new Blob([new Uint8Array(10)], { type: 'audio/webm' }))
    expect(seen.at(-1)!.fileName).toBe('audio.webm')
  })
})

describe('textToSpeech client', () => {
  it('asks for WAV and gives back PCM16 with its rate', async () => {
    const c = new NodeContainer()
    const tts = c.client('textToSpeech', { baseURL: base, voice: 'am_adam' })
    const audio = await tts.synthesizePcm('Hello there')
    expect(audio.sampleRate).toBe(24_000)
    expect(audio.pcm.byteLength).toBe(6)
    expect(seen.at(-1)!.json).toMatchObject({ model: 'kokoro', input: 'Hello there', voice: 'am_adam', response_format: 'wav' })
  })

  it('defaults to tts-1 and alloy on OpenAI', () => {
    const c = new NodeContainer()
    const tts = c.client('textToSpeech', {})
    expect(tts.isOpenAI).toBe(true)
    expect([tts.model, tts.voice]).toEqual(['tts-1', 'alloy'])
  })

  it('lists a Kokoro server\'s voices', async () => {
    const c = new NodeContainer()
    expect(await c.client('textToSpeech', { baseURL: base }).listVoices()).toEqual([
      { id: 'af_heart', label: 'af_heart' },
      { id: 'am_adam', label: 'Adam' },
    ])
  })
})
