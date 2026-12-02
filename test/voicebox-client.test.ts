import { describe, expect, it, beforeAll, afterAll } from 'bun:test'
import { NodeContainer } from '../src/node/container'
import '../src/clients/voicebox'
import { pcm16ToWav } from '../src/voice/audio'

// A stand-in VoiceBox: its model list, profiles, and a /generate/stream that
// answers 400 with a `detail` for a model that is not downloaded, as the
// real one does. Each test sets which models are downloaded.

let downloaded: string[] = []
const sent: any[] = []
const MODELS = [
  { model_name: 'qwen-tts-1.7B', engine: 'qwen' },
  { model_name: 'qwen-tts-0.6B', engine: 'qwen' },
  { model_name: 'qwen-custom-voice-1.7B', engine: 'qwen_custom_voice' },
  { model_name: 'tada-1b', engine: 'tada' },
  { model_name: 'whisper-base', engine: 'whisper' },
]
const PROFILES: Record<string, any> = {
  clone: { id: 'clone', name: 'soederpop', voice_type: 'cloned', preset_engine: null, default_engine: null },
  preset: { id: 'preset', name: 'Ryan', voice_type: 'preset', preset_engine: 'qwen_custom_voice', default_engine: null },
}
let server: ReturnType<typeof Bun.serve>

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (path === '/models/status') return Response.json({ models: MODELS.map((m) => ({ ...m, downloaded: downloaded.includes(m.model_name) })) })
      if (path.startsWith('/profiles/')) {
        const p = PROFILES[path.split('/')[2]!]
        return p ? Response.json(p) : Response.json({ detail: 'Profile not found' }, { status: 404 })
      }
      if (path === '/generate/stream') {
        const body = await req.json()
        sent.push(body)
        const have = MODELS.filter((m) => downloaded.includes(m.model_name)).map((m) => m.engine)
        if (!have.includes(body.engine)) return Response.json({ detail: `Model ${body.model_size || body.engine} is not downloaded yet. Use /generate to trigger a download.` }, { status: 400 })
        return new Response(pcm16ToWav(new Uint8Array(480), 24_000) as any)
      }
      return new Response('no', { status: 404 })
    },
  })
})
afterAll(() => server.stop(true))

const client = (options: any = {}) => new NodeContainer().client('voicebox', { baseURL: `http://127.0.0.1:${server.port}`, ...options } as any) as any

describe('voicebox client', () => {
  it('speaks a cloned voice with a downloaded cloning engine, and sends no model_size to it', async () => {
    downloaded = ['qwen-custom-voice-1.7B', 'tada-1b', 'whisper-base']
    const vb = client()
    expect(await vb.pickEngine('clone')).toEqual({ engine: 'tada', model: 'tada-1b' })
    const wav = await vb.synthesize('hello', { profileId: 'clone', disableCache: true })
    expect(wav.subarray(0, 4).toString()).toBe('RIFF')
    expect(sent.at(-1)).toEqual({ profile_id: 'clone', text: 'hello', language: 'en', engine: 'tada' })
  })

  it('prefers qwen when it is downloaded, its larger model first', async () => {
    downloaded = ['qwen-tts-0.6B', 'qwen-tts-1.7B', 'tada-1b']
    expect(await client().pickEngine('clone')).toEqual({ engine: 'qwen', model: 'qwen-tts-1.7B', modelSize: '1.7B' })
    downloaded = ['qwen-tts-0.6B']
    expect(await client().pickEngine('clone')).toEqual({ engine: 'qwen', model: 'qwen-tts-0.6B', modelSize: '0.6B' })
  })

  it('speaks a preset voice with its own engine', async () => {
    downloaded = ['qwen-custom-voice-1.7B', 'tada-1b']
    expect(await client().pickEngine('preset')).toEqual({ engine: 'qwen_custom_voice', model: 'qwen-custom-voice-1.7B', modelSize: '1.7B' })
  })

  it('says what to download when no model can speak the voice', async () => {
    downloaded = ['qwen-custom-voice-1.7B', 'whisper-base']
    await expect(client().pickEngine('clone')).rejects.toThrow(/no model downloaded that can speak a cloned voice like "soederpop".*Downloaded: qwen-custom-voice-1.7B/)
  })

  it('uses an engine it was given, and shows VoiceBox\'s reason for a 400', async () => {
    downloaded = ['tada-1b']
    const vb = client({ defaultEngine: 'qwen' })
    await expect(vb.synthesize('hi', { profileId: 'clone', disableCache: true })).rejects.toThrow('VoiceBox 400: Model 1.7B is not downloaded yet. Use /generate to trigger a download.')
    expect(sent.at(-1).engine).toBe('qwen')
    expect(sent.at(-1).model_size).toBe('1.7B')
  })
})
