import { z } from 'zod'
import { Client } from '../client-base.js'
import { RestClient } from './rest.js'
import type { ContainerContext } from '../container.js'
import type { HelperStability, HelperCategory } from '../introspection/index.js'
import { ClientStateSchema } from '../schemas/base.js'
import { RestClientOptionsSchema } from './rest.js'
import { isWav, pcm16ToWav } from '../voice/audio.js'

declare module '../client' {
  interface AvailableClients {
    speechToText: typeof SpeechToTextClient
  }
}

export const SpeechToTextStateSchema = ClientStateSchema.extend({
  requestCount: z.number().default(0).describe('Transcriptions made by this client'),
  lastLatencyMs: z.number().optional().describe('How long the last transcription took, in milliseconds'),
})
export type SpeechToTextState = z.infer<typeof SpeechToTextStateSchema>

export const SpeechToTextOptionsSchema = RestClientOptionsSchema.extend({
  baseURL: z.string().optional().describe('Server that speaks the OpenAI /v1/audio/transcriptions route. With or without a trailing /v1. Defaults to https://api.openai.com'),
  model: z.string().optional().describe('Model the server expects (default whisper-1)'),
  apiKey: z.string().optional().describe('Bearer token. Falls back to OPENAI_API_KEY only when the server is api.openai.com'),
  language: z.string().optional().describe('Default BCP-47 language hint, such as "en". Omit to let the server detect it'),
})
export type SpeechToTextOptions = z.infer<typeof SpeechToTextOptionsSchema>

/** Per-call transcription options. */
export interface TranscribeOptions {
  /** Rate of raw PCM16 input. Ignored for WAV and Blob input. Default 16000. */
  sampleRate?: number
  /** BCP-47 language hint. Overrides the client's `language`. */
  language?: string
  /** Words to bias toward: names, jargon. */
  prompt?: string
  /** File name sent with the upload. The server reads the format from it. */
  filename?: string
  /** Cancels the request. */
  signal?: AbortSignal
}

/**
 * Speech-to-text over the OpenAI-compatible `POST /v1/audio/transcriptions`
 * route. That is what OpenAI, faster-whisper-server, speaches and most
 * self-hosted Whisper servers speak. Works in node and in the browser.
 *
 * `transcribe()` takes raw PCM16 (it adds the WAV header), a WAV file, or a
 * Blob from a browser MediaRecorder, and returns the text.
 *
 * Point it at a provider from `~/.luca/model-providers.yml` with
 * `container.feature('voiceProviders').speechToText('whisper')` on the server.
 *
 * The result is one plain string. There are no timestamps or segments.
 *
 * @example
 * ```typescript
 * // (no-run) needs a running Whisper server, or OPENAI_API_KEY for api.openai.com
 * const stt = container.client('speechToText', { baseURL: 'http://localhost:8001' })
 * const text = await stt.transcribe(pcm, { sampleRate: 16000, language: 'en' })
 * // "Two inner tubes and a chain, please."
 * ```
 *
 * @extends RestClient
 */
export class SpeechToTextClient extends RestClient<SpeechToTextState, SpeechToTextOptions> {
  static override shortcut = 'clients.speechToText' as const
  static override stability: HelperStability = 'experimental'
  static override category: HelperCategory = 'media-browser'
  static override envVars = ['OPENAI_API_KEY']
  static override stateSchema = SpeechToTextStateSchema
  static override optionsSchema = SpeechToTextOptionsSchema
  static { Client.register(this, 'speechToText') }

  constructor(options: SpeechToTextOptions, context: ContainerContext) {
    super({ ...options, baseURL: options.baseURL || 'https://api.openai.com' }, context)
  }

  /** The bearer token in use, if any. */
  get apiKey(): string | undefined {
    return this.options.apiKey || openAiKeyFor(this.baseURL)
  }

  /**
   * Transcribe audio and return the text, trimmed. Empty when nothing was heard.
   *
   * Gotcha: a Uint8Array is sent as WAV. If it is not a WAV file, it is
   * wrapped as raw PCM16. So the bytes of an mp3, m4a or webm file must go in
   * a Blob with the right `type`, or the server gets noise.
   *
   * @param audio - Raw PCM16 mono, a WAV file, or a Blob (webm, mp3, ...)
   * @param options - Language, prompt, sample rate for raw PCM, abort signal
   * @returns The recognized text
   *
   * @example
   * ```typescript
   * // (no-run) needs a running Whisper server, or OPENAI_API_KEY for api.openai.com
   * const stt = container.client('speechToText') // api.openai.com, model whisper-1
   * const wavBytes = await container.feature('fs').readFileAsync('recordings/memo.wav', null)
   * const text = await stt.transcribe(wavBytes, { prompt: 'derailleur' })
   * // "The rear derailleur needs a new cable."
   *
   * // an mp3 (or m4a, webm, ogg): wrap the bytes in a Blob that names the format
   * const mp3 = await container.feature('fs').readFileAsync('recordings/call.mp3', null)
   * const fromMp3 = await stt.transcribe(new Blob([mp3], { type: 'audio/mpeg' }))
   * ```
   */
  async transcribe(audio: Uint8Array | Blob, options: TranscribeOptions = {}): Promise<string> {
    const startedAt = Date.now()
    const form = new FormData()
    form.append('file', toUpload(audio, options.sampleRate ?? 16_000), options.filename || uploadName(audio))
    form.append('model', this.options.model || 'whisper-1')
    form.append('response_format', 'json')
    const language = options.language ?? this.options.language
    if (language) form.append('language', language)
    if (options.prompt) form.append('prompt', options.prompt)

    const res = await this.axios({
      method: 'POST',
      url: audioPath(this.baseURL, 'transcriptions'),
      data: form,
      ...(this.apiKey ? { headers: { Authorization: `Bearer ${this.apiKey}` } } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    })
    this.setState({ requestCount: (this.state.get('requestCount') || 0) + 1, lastLatencyMs: Date.now() - startedAt })
    const text = typeof res.data === 'string' ? res.data : res.data?.text ?? ''
    return String(text).trim()
  }

  /**
   * Check the server answers. Tries `/health`, then the models list.
   *
   * Throws when neither route answers.
   *
   * @example
   * ```typescript
   * // (no-run) needs a running Whisper server
   * const stt = container.client('speechToText', { baseURL: 'http://localhost:8001' })
   * try {
   *   await stt.connect()
   * } catch (error) {
   *   console.log('speech server is not reachable:', error.message)
   * }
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

/** An OpenAI API path, without the /v1 prefix when the base URL already ends in /v1. */
export function apiPath(baseURL: string | undefined, path: string): string {
  return /\/v1\/?$/.test(String(baseURL || '')) ? path : `/v1${path}`
}

/** `/v1/audio/<route>`, minding a base URL that already ends in /v1. */
export function audioPath(baseURL: string | undefined, route: string): string {
  return apiPath(baseURL, `/audio/${route}`)
}

/** OPENAI_API_KEY, but only for OpenAI itself: never send it to some other host. */
export function openAiKeyFor(baseURL: string | undefined): string | undefined {
  if (!/^https:\/\/api\.openai\.com(\/|$)/.test(String(baseURL || ''))) return undefined
  return typeof process !== 'undefined' ? process.env?.OPENAI_API_KEY : undefined
}

function toUpload(audio: Uint8Array | Blob, sampleRate: number): Blob {
  if (typeof Blob !== 'undefined' && audio instanceof Blob) return audio
  const bytes = audio as Uint8Array
  const wav = isWav(bytes) ? bytes : pcm16ToWav(bytes, sampleRate)
  return new Blob([wav as BlobPart], { type: 'audio/wav' })
}

function uploadName(audio: Uint8Array | Blob): string {
  if (typeof Blob !== 'undefined' && audio instanceof Blob) {
    const type = audio.type || ''
    if (type.includes('webm')) return 'audio.webm'
    if (type.includes('ogg')) return 'audio.ogg'
    if (type.includes('mpeg') || type.includes('mp3')) return 'audio.mp3'
    if (type.includes('mp4') || type.includes('m4a')) return 'audio.m4a'
  }
  return 'audio.wav'
}

export default SpeechToTextClient
