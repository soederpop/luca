import { z } from 'zod'
import { ClientStateSchema, ClientOptionsSchema, ClientEventsSchema } from 'luca/schemas/base.js'
import { Client } from "luca/client";
import { RestClient } from "../rest";
import type { ContainerContext } from "luca/container";
import type { NodeContainer } from "../../node/container.js";

declare module "luca/client" {
  interface AvailableClients {
    voicebox: typeof VoiceBoxClient;
  }
}

export const VoiceBoxClientOptionsSchema = ClientOptionsSchema.extend({
  baseURL: z.string().optional().describe('VoiceBox server URL (falls back to VOICEBOX_URL env var, default http://127.0.0.1:17493)'),
  defaultProfileId: z.string().optional().describe('Default voice profile ID for synthesis'),
  defaultEngine: z.string().optional().describe('TTS engine (qwen, tada, luxtts, chatterbox, chatterbox_turbo…). Default: a downloaded one that can speak the profile (pickEngine)'),
  defaultModelSize: z.string().optional().describe('Model size for qwen engines (1.7B or 0.6B). Default: the downloaded one'),
  defaultLanguage: z.string().optional().default('en').describe('Default language code'),
})
export type VoiceBoxClientOptions = z.infer<typeof VoiceBoxClientOptionsSchema>

export const VoiceBoxClientStateSchema = ClientStateSchema.extend({
  requestCount: z.number().default(0).describe('Total number of API requests made'),
  characterCount: z.number().default(0).describe('Total characters sent for synthesis'),
  lastRequestTime: z.number().nullable().default(null).describe('Timestamp of the last API request'),
})
export type VoiceBoxClientState = z.infer<typeof VoiceBoxClientStateSchema>

export const VoiceBoxClientEventsSchema = ClientEventsSchema.extend({
  speech: z.tuple([z.object({
    profileId: z.string(),
    text: z.string(),
    audioSize: z.number(),
  })]).describe('Emitted after speech synthesis completes'),
  profiles: z.tuple([z.array(z.any())]).describe('Emitted after listing profiles'),
})

export type EffectConfig = {
  type: string
  enabled?: boolean
  params?: Record<string, any>
}

/** One model VoiceBox knows, from `GET /models/status`. */
export type VoiceBoxModel = {
  model_name: string
  engine: string
  downloaded: boolean
  display_name?: string
  [key: string]: any
}

/** What pickEngine() chose: the engine, the model_size to send (qwen only), and the model it runs. */
export type VoiceBoxEngineChoice = { engine: string; modelSize?: string; model: string }

/** Engines that speak a cloned profile, best first. */
export const VOICEBOX_CLONE_ENGINES = ['qwen', 'tada', 'chatterbox_turbo', 'chatterbox', 'luxtts']
/** Engines that speak only their own preset voices. A cloned profile sent to one is a 400. */
const VOICEBOX_PRESET_ENGINES = new Set(['qwen_custom_voice', 'qwen_voice_design', 'kokoro'])
/** Models in the list that do not speak at all. */
const VOICEBOX_NOT_TTS = new Set(['whisper', 'qwen_llm'])
const MODELS_TTL_MS = 30_000

/** `1.7B` from `qwen-tts-1.7B`; qwen engines take it as model_size. */
function modelSizeOf(model: string): string | undefined {
  return /(\d+(?:\.\d+)?B)$/i.exec(model)?.[1]
}

/** VoiceBox's own reason (`detail`) from a failed request, whatever the response type. */
function voiceboxError(err: any): Error {
  let data = err?.data ?? err?.response?.data
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
    try { data = JSON.parse(Buffer.from(data as any).toString('utf8')) } catch { data = undefined }
  }
  const detail = typeof data?.detail === 'string' ? data.detail : Array.isArray(data?.detail) ? data.detail.map((d: any) => d?.msg || JSON.stringify(d)).join('; ') : undefined
  if (!detail) return err instanceof Error ? err : new Error(String(err))
  const status = err?.status ?? err?.response?.status
  return Object.assign(new Error(`VoiceBox${status ? ` ${status}` : ''}: ${detail}`), { status, data, cause: err })
}

export type SynthesizeOptions = {
  profileId?: string
  engine?: string
  modelSize?: string
  language?: string
  instruct?: string
  seed?: number
  maxChunkChars?: number
  crossfadeMs?: number
  normalize?: boolean
  effectsChain?: EffectConfig[]
  disableCache?: boolean
}

/**
 * VoiceBox client — local TTS synthesis via VoiceBox.sh REST API (Qwen3-TTS, TADA, Chatterbox…).
 *
 * Provides methods for managing voice profiles and generating speech audio locally.
 * Uses the streaming endpoint for synchronous synthesis (returns WAV buffer).
 *
 * With no engine given, it asks VoiceBox which models are downloaded and
 * uses one that can speak the profile (pickEngine): a cloned voice needs a
 * cloning engine, and VoiceBox answers 400 for a model it does not have.
 * Errors carry VoiceBox's own reason.
 *
 * @example
 * ```typescript
 * const vb = container.client('voicebox')
 * await vb.connect()
 * const profiles = await vb.listProfiles()
 * const audio = await vb.synthesize('Hello world', { profileId: profiles[0].id })
 * // audio is a Buffer of WAV data
 * ```
 */
export class VoiceBoxClient extends RestClient<VoiceBoxClientState, VoiceBoxClientOptions> {
  static override shortcut = "clients.voicebox" as const
  static override stability = 'experimental' as const
  static override category = 'media-browser' as const
  static override envVars = ['VOICEBOX_URL']
  static override stateSchema = VoiceBoxClientStateSchema
  static override optionsSchema = VoiceBoxClientOptionsSchema
  static override eventsSchema = VoiceBoxClientEventsSchema

  static { Client.register(this, 'voicebox') }

  override get initialState(): VoiceBoxClientState {
    return {
      ...super.initialState,
      requestCount: 0,
      characterCount: 0,
      lastRequestTime: null,
    }
  }

  constructor(options: VoiceBoxClientOptions, context: ContainerContext) {
    options = {
      ...options,
      baseURL: options.baseURL || process.env.VOICEBOX_URL || 'http://127.0.0.1:17493',
    }
    super(options, context)
  }

  override get container(): NodeContainer {
    return super.container as unknown as NodeContainer
  }

  private modelsCache: { at: number; models: VoiceBoxModel[] } | undefined
  private profileCache = new Map<string, any>()

  /**
   * The models VoiceBox knows, with which are downloaded. Kept for 30 s.
   *
   * @example
   * ```typescript
   * (await vb.models()).filter(m => m.downloaded).map(m => m.model_name)
   * ```
   */
  async models(refresh = false): Promise<VoiceBoxModel[]> {
    if (!refresh && this.modelsCache && Date.now() - this.modelsCache.at < MODELS_TTL_MS) return this.modelsCache.models
    this.trackRequest()
    const result = await this.getOrThrow('/models/status').catch((err: any) => { throw voiceboxError(err) })
    const models: VoiceBoxModel[] = Array.isArray(result?.models) ? result.models : []
    this.modelsCache = { at: Date.now(), models }
    return models
  }

  /**
   * The engine and model to speak a profile with, among the downloaded
   * ones. A preset profile uses its own engine; a cloned one the profile's
   * default engine, else the first cloning engine that is downloaded
   * (VOICEBOX_CLONE_ENGINES order; qwen's larger model first). Throws one
   * line naming what to download when none is.
   *
   * @param profileId - The voice profile. Default: defaultProfileId
   *
   * @example
   * ```typescript
   * await vb.pickEngine('3f195b08-…') // { engine: 'tada', model: 'tada-1b' }
   * ```
   */
  async pickEngine(profileId: string | undefined = this.options.defaultProfileId): Promise<VoiceBoxEngineChoice> {
    const models = await this.models()
    let profile: any
    if (profileId) {
      profile = this.profileCache.get(profileId)
      if (!profile) {
        try { profile = await this.getProfile(profileId) } catch (err: any) { throw voiceboxError(err) }
        this.profileCache.set(profileId, profile)
      }
    }
    const downloaded = models.filter((m) => m.downloaded && !VOICEBOX_NOT_TTS.has(m.engine))
    const preset = profile?.preset_engine ? String(profile.preset_engine) : undefined
    const order = preset
      ? [preset]
      : [...new Set([
          ...(profile?.default_engine ? [String(profile.default_engine)] : []),
          ...VOICEBOX_CLONE_ENGINES,
          // An engine this list does not know yet, unless it is preset-only.
          ...downloaded.map((m) => m.engine).filter((e) => !VOICEBOX_PRESET_ENGINES.has(e)),
        ])]
    for (const engine of order) {
      const found = downloaded.filter((m) => m.engine === engine)
        .sort((a, b) => parseFloat(modelSizeOf(b.model_name) || '0') - parseFloat(modelSizeOf(a.model_name) || '0'))[0]
      if (!found) continue
      const modelSize = engine.startsWith('qwen') ? modelSizeOf(found.model_name) : undefined
      return { engine, model: found.model_name, ...(modelSize ? { modelSize } : {}) }
    }
    const name = profile?.name ? `"${profile.name}"` : 'this voice'
    const have = downloaded.map((m) => m.model_name).join(', ') || 'none'
    throw new Error(preset
      ? `VoiceBox has no ${preset} model downloaded for ${name}. Download it in VoiceBox (Models). Downloaded: ${have}`
      : `VoiceBox has no model downloaded that can speak a cloned voice like ${name}. Download Qwen TTS or TADA in VoiceBox (Models). Downloaded: ${have}`)
  }

  /** The engine and model_size a request sends: the ones given, else pickEngine(). */
  private async engineFor(options: SynthesizeOptions, profileId: string): Promise<{ engine: string; modelSize?: string }> {
    const engine = options.engine || this.options.defaultEngine
    if (engine) {
      const modelSize = options.modelSize || this.options.defaultModelSize || (engine === 'qwen' ? '1.7B' : undefined)
      return { engine, ...(modelSize ? { modelSize } : {}) }
    }
    try {
      const pick = await this.pickEngine(profileId)
      return { engine: pick.engine, ...(options.modelSize || pick.modelSize ? { modelSize: options.modelSize || pick.modelSize } : {}) }
    } catch (err: any) {
      // An older VoiceBox has no /models/status: send what it always took.
      if (err?.status === 404) return { engine: 'qwen', modelSize: options.modelSize || '1.7B' }
      throw err
    }
  }

  private trackRequest(characters = 0) {
    const requestCount = this.state.get('requestCount') || 0
    const characterCount = this.state.get('characterCount') || 0
    this.setState({
      requestCount: requestCount + 1,
      characterCount: characterCount + characters,
      lastRequestTime: Date.now(),
    })
  }

  /**
   * Validate the VoiceBox server is reachable by hitting the health endpoint.
   */
  override async connect(): Promise<this> {
    try {
      const health = await this.getOrThrow('/health')
      if (health?.status !== 'ok' && health?.status !== 'healthy') {
        // Accept any 200 response as healthy
      }
      await super.connect()
      this.emit('connected' as any)
      return this
    } catch (error) {
      this.emit('failure', error)
      throw error
    }
  }

  /**
   * List all voice profiles.
   *
   * @returns Array of voice profile objects
   *
   * @example
   * ```typescript
   * const profiles = await vb.listProfiles()
   * console.log(profiles.map(p => `${p.name} (${p.sample_count} samples)`))
   * ```
   */
  async listProfiles(): Promise<any[]> {
    this.trackRequest()
    const result = await this.getOrThrow('/profiles')
    const profiles = Array.isArray(result) ? result : []
    this.emit('profiles', profiles)
    return profiles
  }

  /**
   * Get a single voice profile by ID.
   */
  async getProfile(profileId: string): Promise<any> {
    this.trackRequest()
    return this.getOrThrow(`/profiles/${profileId}`)
  }

  /**
   * Create a new voice profile.
   */
  async createProfile(name: string, options: { description?: string; language?: string } = {}): Promise<any> {
    this.trackRequest()
    return this.postOrThrow('/profiles', { name, ...options })
  }

  /**
   * List available audio effects and their parameter definitions.
   */
  async listEffects(): Promise<any> {
    this.trackRequest()
    return this.getOrThrow('/effects/available')
  }

  /**
   * Synthesize speech from text using the streaming endpoint.
   * Returns audio as a WAV Buffer (synchronous — blocks until audio is ready).
   *
   * @param text - The text to convert to speech
   * @param options - Profile, engine, model, and other synthesis options
   * @returns Audio data as a WAV Buffer
   *
   * @example
   * ```typescript
   * const audio = await vb.synthesize('Hello world', { profileId: 'abc-123' })
   * // audio is a Buffer of WAV data
   * ```
   */
  async synthesize(text: string, options: SynthesizeOptions = {}): Promise<Buffer> {
    const profileId = options.profileId || this.options.defaultProfileId
    if (!profileId) throw new Error('profileId is required for VoiceBox synthesis')

    const { engine, modelSize } = await this.engineFor(options, profileId)
    const language = options.language || this.options.defaultLanguage || 'en'

    const body: Record<string, any> = {
      profile_id: profileId,
      text,
      language,
      engine,
    }
    if (modelSize) body.model_size = modelSize

    if (options.instruct) body.instruct = options.instruct
    if (options.seed != null) body.seed = options.seed
    if (options.maxChunkChars != null) body.max_chunk_chars = options.maxChunkChars
    if (options.crossfadeMs != null) body.crossfade_ms = options.crossfadeMs
    if (options.normalize != null) body.normalize = options.normalize
    if (options.effectsChain) body.effects_chain = options.effectsChain

    // Check disk cache
    if (!options.disableCache) {
      const { hashObject } = this.container.utils
      const cacheKey = `voicebox:${hashObject({ text, profileId, engine, modelSize, language, instruct: options.instruct })}`
      const diskCache = this.container.feature('diskCache')

      if (await diskCache.has(cacheKey)) {
        const cached = await diskCache.get(cacheKey)
        const audioBuffer = Buffer.from(cached, 'base64')
        this.emit('speech', { profileId, text, audioSize: audioBuffer.length })
        return audioBuffer
      }

      const audioBuffer = await this.fetchStreamAudio(body, text.length)
      await diskCache.set(cacheKey, audioBuffer.toString('base64'))
      this.emit('speech', { profileId, text, audioSize: audioBuffer.length })
      return audioBuffer
    }

    const audioBuffer = await this.fetchStreamAudio(body, text.length)
    this.emit('speech', { profileId, text, audioSize: audioBuffer.length })
    return audioBuffer
  }

  /**
   * Generate speech asynchronously (returns metadata, not audio).
   * Use getAudio() to fetch the audio after generation completes.
   */
  async generate(text: string, options: SynthesizeOptions = {}): Promise<any> {
    const profileId = options.profileId || this.options.defaultProfileId
    if (!profileId) throw new Error('profileId is required for VoiceBox generation')

    const { engine, modelSize } = await this.engineFor(options, profileId)
    const body: Record<string, any> = {
      profile_id: profileId,
      text,
      language: options.language || this.options.defaultLanguage || 'en',
      engine,
    }
    if (modelSize) body.model_size = modelSize

    if (options.instruct) body.instruct = options.instruct
    if (options.seed != null) body.seed = options.seed
    if (options.effectsChain) body.effects_chain = options.effectsChain

    this.trackRequest(text.length)
    return this.postOrThrow('/generate', body).catch((err: any) => { throw voiceboxError(err) })
  }

  /**
   * Fetch generated audio by generation ID. Returns WAV Buffer.
   */
  async getAudio(generationId: string): Promise<Buffer> {
    this.trackRequest()
    const response = await this.axios({
      method: 'GET',
      url: `/audio/${generationId}`,
      responseType: 'arraybuffer',
      headers: { Accept: 'audio/wav' },
    })
    return Buffer.from(response.data)
  }

  /**
   * Synthesize and write audio to a file.
   */
  async say(text: string, outputPath: string, options: SynthesizeOptions = {}): Promise<string> {
    const audio = await this.synthesize(text, options)
    const resolvedPath = this.container.paths.resolve(outputPath)
    await this.container.fs.writeFileAsync(resolvedPath, audio)
    return resolvedPath
  }

  private async fetchStreamAudio(body: Record<string, any>, charCount: number): Promise<Buffer> {
    this.trackRequest(charCount)
    try {
      const response = await this.axios({
        method: 'POST',
        url: '/generate/stream',
        data: body,
        responseType: 'arraybuffer',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'audio/wav',
        },
      })
      return Buffer.from(response.data)
    } catch (err: any) {
      // The body is an arraybuffer here, so axios's message is a bare status. Read VoiceBox's reason.
      throw voiceboxError(err)
    }
  }
}

export default VoiceBoxClient
