import { z } from 'zod'
import { Client } from '../client-base.js'
import { RestClient, RestClientOptionsSchema } from './rest.js'
import type { ContainerContext } from '../container.js'
import type { HelperStability, HelperCategory } from '../introspection/index.js'
import { ClientStateSchema } from '../schemas/base.js'
import { wavToPcm16, type Pcm16Audio } from '../voice/audio.js'
import { apiPath, audioPath, openAiKeyFor } from './speech-to-text.js'

declare module '../client' {
  interface AvailableClients {
    textToSpeech: typeof TextToSpeechClient
  }
}

export const TextToSpeechStateSchema = ClientStateSchema.extend({
  requestCount: z.number().default(0).describe('Syntheses made by this client'),
  lastLatencyMs: z.number().optional().describe('How long the last synthesis took, in milliseconds'),
})
export type TextToSpeechState = z.infer<typeof TextToSpeechStateSchema>

export const TextToSpeechOptionsSchema = RestClientOptionsSchema.extend({
  baseURL: z.string().optional().describe('Server that speaks the OpenAI /v1/audio/speech route (Kokoro, OpenAI, ...). With or without a trailing /v1. Defaults to https://api.openai.com'),
  model: z.string().optional().describe('Model the server expects. Default tts-1 on OpenAI, kokoro elsewhere'),
  voice: z.string().optional().describe('Default voice. Default alloy on OpenAI, af_heart elsewhere'),
  speed: z.number().optional().describe('Default speaking rate, 1.0 is normal'),
  apiKey: z.string().optional().describe('Bearer token. Falls back to OPENAI_API_KEY only when the server is api.openai.com'),
})
export type TextToSpeechOptions = z.infer<typeof TextToSpeechOptionsSchema>

/** Audio formats the OpenAI speech route can return. */
export type SpeechFormat = 'wav' | 'mp3' | 'opus' | 'aac' | 'flac' | 'pcm'

/** Per-call synthesis options. */
export interface SynthesizeOptions {
  voice?: string
  speed?: number
  /** Default wav. `pcm` is headerless 24 kHz PCM16 on OpenAI. */
  format?: SpeechFormat
  /** Cancels the request, so a barge-in stops the server's work too. */
  signal?: AbortSignal
}

/**
 * Text-to-speech over the OpenAI-compatible `POST /v1/audio/speech` route.
 * That is what OpenAI, kokoro-fastapi and most self-hosted TTS servers speak.
 * Works in node and in the browser.
 *
 * `synthesize()` returns the audio file bytes. `synthesizePcm()` returns the
 * PCM16 samples and their rate, ready to stream or play.
 *
 * @example
 * ```typescript
 * // (no-run) needs a running speech server
 * const tts = container.client('textToSpeech', { baseURL: 'http://localhost:8002' })
 * const wav = await tts.synthesize('Hello there', { voice: 'af_heart' })
 * ```
 *
 * @extends RestClient
 */
export class TextToSpeechClient extends RestClient<TextToSpeechState, TextToSpeechOptions> {
  static override shortcut = 'clients.textToSpeech' as const
  static override stability: HelperStability = 'experimental'
  static override category: HelperCategory = 'media-browser'
  static override envVars = ['OPENAI_API_KEY']
  static override stateSchema = TextToSpeechStateSchema
  static override optionsSchema = TextToSpeechOptionsSchema
  static { Client.register(this, 'textToSpeech') }

  constructor(options: TextToSpeechOptions, context: ContainerContext) {
    super({ ...options, baseURL: options.baseURL || 'https://api.openai.com' }, context)
  }

  /** True when this client talks to OpenAI itself. */
  get isOpenAI(): boolean {
    return /^https:\/\/api\.openai\.com(\/|$)/.test(String(this.baseURL || ''))
  }

  /** The bearer token in use, if any. */
  get apiKey(): string | undefined {
    return this.options.apiKey || openAiKeyFor(this.baseURL)
  }

  /** The model sent when a call names none. */
  get model(): string {
    return this.options.model || (this.isOpenAI ? 'tts-1' : 'kokoro')
  }

  /** The voice used when a call names none. */
  get voice(): string {
    return this.options.voice || (this.isOpenAI ? 'alloy' : 'af_heart')
  }

  /**
   * Speak text and return the audio file bytes.
   *
   * @param text - What to say
   * @param options - Voice, speed, format, abort signal
   * @returns Audio bytes in the asked format (WAV by default)
   *
   * @example
   * ```typescript
   * // (no-run) needs a running speech server
   * const mp3 = await tts.synthesize('Done.', { format: 'mp3' })
   * ```
   */
  async synthesize(text: string, options: SynthesizeOptions = {}): Promise<Uint8Array> {
    const startedAt = Date.now()
    const res = await this.axios({
      method: 'POST',
      url: audioPath(this.baseURL, 'speech'),
      data: {
        model: this.model,
        input: text,
        voice: options.voice || this.voice,
        response_format: options.format || 'wav',
        speed: options.speed ?? this.options.speed ?? 1.0,
      },
      responseType: 'arraybuffer',
      ...(this.apiKey ? { headers: { Authorization: `Bearer ${this.apiKey}` } } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    })
    this.setState({ requestCount: (this.state.get('requestCount') || 0) + 1, lastLatencyMs: Date.now() - startedAt })
    return new Uint8Array(res.data)
  }

  /**
   * Speak text and return PCM16 mono samples with their rate. Asks for WAV
   * and strips the header, so it works on any server that can make WAV.
   *
   * @param text - What to say
   * @param options - Voice, speed, abort signal
   *
   * @example
   * ```typescript
   * // (no-run) needs a running speech server
   * const { pcm, sampleRate } = await tts.synthesizePcm('Hello')
   * ```
   */
  async synthesizePcm(text: string, options: Omit<SynthesizeOptions, 'format'> = {}): Promise<Pcm16Audio> {
    const wav = await this.synthesize(text, { ...options, format: 'wav' })
    return wavToPcm16(wav, 24_000)
  }

  /**
   * The voices the server offers. Kokoro servers answer `/v1/audio/voices`;
   * OpenAI has no such route, so its fixed list comes back.
   *
   * @example
   * ```typescript
   * const voices = await tts.listVoices()
   * ```
   */
  async listVoices(): Promise<Array<{ id: string; label: string }>> {
    if (this.isOpenAI) return OPENAI_VOICES.map((id) => ({ id, label: id }))
    const res = await this.axios({
      method: 'GET',
      url: audioPath(this.baseURL, 'voices'),
      timeout: 5_000,
      ...(this.apiKey ? { headers: { Authorization: `Bearer ${this.apiKey}` } } : {}),
    })
    const data: any = res.data
    const listed: any[] = Array.isArray(data?.voices) ? data.voices : Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : []
    return listed
      .map((v) => (typeof v === 'string' ? { id: v, label: v } : { id: String(v.id || v.name || ''), label: String(v.name || v.id || '') }))
      .filter((v) => v.id)
  }

  /**
   * Check the server answers. Tries `/health`, then the models list.
   *
   * @example
   * ```typescript
   * // (no-run) needs a running speech server
   * await tts.connect()
   * ```
   */
  override async connect(): Promise<this> {
    const headers = this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}
    try {
      await this.axios({ method: 'GET', url: '/health', headers, timeout: 5_000 })
    } catch {
      await this.axios({ method: 'GET', url: apiPath(this.baseURL, '/models'), headers, timeout: 5_000 })
    }
    return super.connect()
  }
}

/** OpenAI's built-in voices. */
export const OPENAI_VOICES = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse']

export default TextToSpeechClient
