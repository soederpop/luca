import { describe, expect, it } from 'bun:test'
import { AGIContainer } from '../src/agi/container.server'
import { decodeVoiceFrame, encodeVoiceFrame } from '../src/voice/protocol'

const TURN = '00112233-4455-6677-8899-aabbccddeeff'
const TURN2 = '00112233-4455-6677-8899-aabbccddee00'

type Options = {
  transcript?: string
  reply?: (o: { onTextDelta: (d: string) => void; signal: AbortSignal }) => Promise<void>
}

function harness(opts: Options = {}) {
  const c = new AGIContainer()
  const providers: any = c.feature('voiceProviders' as any)
  const calls = { stt: 0, tts: [] as string[], hostAbort: 0, turns: [] as string[] }
  providers.speechToText = () => ({ name: 'fake', transcribe: async () => { calls.stt++; return opts.transcript ?? 'hello there' } })
  providers.textToSpeech = () => ({
    name: 'fake',
    voice: 'v',
    synthesize: async (text: string) => {
      calls.tts.push(text)
      return { pcm: new Uint8Array(480 * 2), sampleRate: 24_000, channels: 1, encoding: 'pcm16le' }
    },
  })
  const voice: any = c.feature('voiceChat' as any, { minUtteranceSeconds: 0.01, outputFrameMilliseconds: 10 })
  const texts: any[] = []
  const frames: any[] = []
  const peer = { isOpen: true, sendText: (t: string) => texts.push(JSON.parse(t)), sendBinary: (b: Uint8Array) => frames.push(decodeVoiceFrame(b)) }
  const host = {
    runTurn: async (text: string, o: any) => {
      calls.turns.push(text)
      if (opts.reply) return opts.reply(o)
      o.onTextDelta('Hi. This is a reply that is long enough to speak.')
    },
    abort: () => { calls.hostAbort++ },
  }
  const session = voice.open({ id: 'a|c1', peer, host })
  const send = (m: any) => session.receive(JSON.stringify(m))
  const audio = (turnId: string, bytes = 3200) => session.receive(encodeVoiceFrame({ kind: 'input-pcm', turnId, sampleRate: 16_000, flags: 0, pcm: new Uint8Array(bytes) }))
  const states = () => texts.filter((m) => m.type === 'voice.state').map((m) => m.state)
  return { voice, session, send, audio, texts, frames, calls, states }
}

describe('voiceChat', () => {
  it('runs a spoken turn: transcribe, think, speak, then listen again', async () => {
    const h = harness()
    await h.send({ type: 'voice.session.start', protocolVersion: 1 })
    expect(h.texts[0]).toMatchObject({ type: 'voice.session.started', state: 'listening' })
    await h.send({ type: 'voice.input.started', turnId: TURN, sampleRate: 16_000 })
    await h.audio(TURN)
    await h.send({ type: 'voice.input.ended', turnId: TURN })

    expect(h.calls.turns).toEqual(['hello there'])
    expect(h.texts.find((m) => m.type === 'voice.transcript')).toMatchObject({ turnId: TURN, text: 'hello there' })
    expect(h.states()).toEqual(['transcribing', 'thinking', 'speaking'])
    expect(h.texts.find((m) => m.type === 'voice.audio.started')).toMatchObject({ sampleRate: 24_000 })
    expect(h.texts.some((m) => m.type === 'voice.audio.ended')).toBe(true)
    expect(h.frames.length).toBeGreaterThan(1)
    expect(h.frames.every((f) => f.kind === 'output-pcm' && f.turnId === TURN)).toBe(true)

    await h.send({ type: 'voice.playback.completed', turnId: TURN })
    expect(h.states().at(-1)).toBe('listening')
    expect(h.voice.state.get('activeTurnCount')).toBe(0)
  })

  it('drops an utterance too short to be speech without transcribing it', async () => {
    const h = harness()
    await h.send({ type: 'voice.session.start', protocolVersion: 1 })
    await h.send({ type: 'voice.input.started', turnId: TURN, sampleRate: 16_000 })
    await h.audio(TURN, 64)
    await h.send({ type: 'voice.input.ended', turnId: TURN })
    expect(h.calls.stt).toBe(0)
    expect(h.states()).toEqual(['listening'])
  })

  it('ends the turn quietly when nothing was heard', async () => {
    const h = harness({ transcript: '' })
    await h.send({ type: 'voice.session.start', protocolVersion: 1 })
    await h.send({ type: 'voice.input.started', turnId: TURN, sampleRate: 16_000 })
    await h.audio(TURN)
    await h.send({ type: 'voice.input.ended', turnId: TURN })
    expect(h.calls.turns).toEqual([])
    expect(h.states()).toEqual(['transcribing', 'listening'])
  })

  it('barge-in: a new utterance while the reply runs stops it', async () => {
    let release!: () => void
    const h = harness({
      reply: (o) => new Promise<void>((resolve) => {
        o.onTextDelta('First sentence of a long reply here. ')
        release = resolve
        o.signal.addEventListener('abort', () => resolve(), { once: true })
      }),
    })
    await h.send({ type: 'voice.session.start', protocolVersion: 1 })
    await h.send({ type: 'voice.input.started', turnId: TURN, sampleRate: 16_000 })
    await h.audio(TURN)
    const first = h.send({ type: 'voice.input.ended', turnId: TURN })
    await new Promise((r) => setTimeout(r, 20))
    await h.send({ type: 'voice.input.started', turnId: TURN2, sampleRate: 16_000 })
    await first
    expect(h.calls.hostAbort).toBe(1)
    expect(h.texts.find((m) => m.type === 'voice.turn.interrupted')).toMatchObject({ turnId: TURN })
    release?.()
  })

  it('never stops a reply it did not start', async () => {
    const h = harness()
    await h.send({ type: 'voice.session.start', protocolVersion: 1 })
    await h.send({ type: 'voice.input.started', turnId: TURN, sampleRate: 16_000 })
    await h.send({ type: 'voice.session.stop' })
    expect(h.calls.hostAbort).toBe(0)
    expect(h.voice.state.get('sessionCount')).toBe(0)
  })

  it('turns away a second peer while the first is connected', async () => {
    const h = harness()
    await h.send({ type: 'voice.session.start', protocolVersion: 1 })
    const other: any[] = []
    const second = h.voice.open({ id: 'a|c1', peer: { isOpen: true, sendText: (t: string) => other.push(JSON.parse(t)), sendBinary() {} }, host: { runTurn: async () => {}, abort() {} } })
    await second.receive(JSON.stringify({ type: 'voice.session.start', protocolVersion: 1 }))
    expect(other[0]).toMatchObject({ type: 'voice.error', code: 'voice-busy' })
  })

  it('refuses another protocol version', async () => {
    const h = harness()
    await h.send({ type: 'voice.session.start', protocolVersion: 99 })
    expect(h.texts[0]).toMatchObject({ type: 'voice.error', code: 'unsupported-protocol' })
  })
})

describe('voiceProviders', () => {
  const providers = () => {
    const c = new AGIContainer()
    const mp: any = c.feature('modelProviders', { useConfigFiles: false } as any)
    mp.registerProfile({ id: 'whisper', kind: 'stt', apiMode: 'openai-audio', auth: 'none', baseURL: 'http://stt.test:8001', defaultModel: 'large-v3' })
    mp.registerProfile({ id: 'kokoro', kind: 'tts', apiMode: 'openai-audio', auth: 'none', baseURL: 'http://tts.test:8002', defaultModel: 'kokoro' })
    const vp: any = c.feature('voiceProviders' as any)
    Object.defineProperty(vp, 'modelProviders', { get: () => mp })
    // Not ~/.luca/store/voice.json: a choice saved on this machine would change the defaults.
    const store = c.store(`voice-test-${c.utils.uuid()}`, { scope: 'tmp', initial: {} })
    Object.defineProperty(vp, 'preferencesStore', { get: () => store })
    return vp
  }

  it('defaults to the first configured stt and tts providers', () => {
    const vp = providers()
    expect([vp.defaultSpec('stt'), vp.defaultSpec('tts')]).toEqual(['whisper', 'kokoro'])
    expect(vp.speechToText().name).toBe('whisper')
    expect(vp.textToSpeech(undefined, { voice: 'af_bella' }).voice).toBe('af_bella')
  })

  it('lists configured engines and the built-in ones', () => {
    const ids = providers().list().map((e: any) => `${e.kind}:${e.id}`)
    expect(ids).toEqual(expect.arrayContaining(['stt:whisper', 'tts:kokoro', 'stt:whisper-cli', 'stt:openai', 'tts:openai', 'tts:elevenlabs', 'tts:voicebox']))
  })

  it('builds whisper-cli with a model from the spec', () => {
    expect(providers().speechToText('whisper-cli:base.en').name).toBe('whisper-cli:base.en')
  })

  it('names the known engines when a spec is unknown', () => {
    expect(() => providers().speechToText('nope')).toThrow(/whisper-cli/)
  })

  it('refuses a text-to-speech provider for speech-to-text', () => {
    expect(() => providers().speechToText('kokoro')).not.toThrow()
    expect(() => providers().speechToText('elevenlabs')).toThrow()
  })
})
