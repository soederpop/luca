import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema } from '../../schemas/base.js'
import { Feature } from '../feature.js'
import { type ContainerContext } from '../container.js'
import type { Diffusers, DiffusersRunOptions } from './diffusers.js'

export interface GenerateMusicOptions extends DiffusersRunOptions {
  /** Words to sing. Tags such as [Verse] and [Chorus] give them structure. Leave out for an instrumental. */
  lyrics?: string
  /** Length in seconds. */
  duration?: number
  steps?: number
  bpm?: number
  /** Such as "D major". */
  key?: string
  /** Language code the lyrics are sung in. */
  language?: string
}

/** What `generate()` resolves to. */
export interface GeneratedMusic {
  /** WAV file. Play it with `URL.createObjectURL(blob)`. */
  blob: Blob
  /** Length in seconds. */
  duration: number
  sampleRate: number
  channels: number
  seed: number
  /** Wall-clock milliseconds. The first run includes the model download. */
  ms: number
}

export const MusicGeneratorOptionsSchema = FeatureOptionsSchema.extend({
  model: z.string().default('ACE-Music/acestep-v15-xl-turbo-diffusers').describe('Hugging Face id of a text-to-music model diffusers.js supports. The default is a 11GB download, MIT'),
  duration: z.number().default(30).describe('Default length in seconds'),
  steps: z.number().default(8).describe('Default denoising steps. ACE-Step Turbo is made for 8'),
  offload: z.boolean().default(false).describe('Keep about one part of the model on the GPU at a time. Uses less memory, but each song starts slower'),
  moduleURL: z.string().optional().describe('Passed through to the diffusers feature'),
  diffusers: z.any().optional().describe('An already-loaded diffusers.js module, passed through to the diffusers feature'),
})

export const MusicGeneratorStateSchema = FeatureStateSchema.extend({
  status: z.enum(['idle', 'loading', 'ready', 'running', 'error']).default('idle').describe('Follows the diffusers feature: idle, loading while the model opens, running during generate(), ready between runs'),
  model: z.string().optional().describe('Model id this instance uses'),
  stage: z.string().optional().describe('What the current run is doing: text_encoder, denoise, vae, ...'),
  step: z.number().optional().describe('Denoising steps finished in the current run'),
  totalSteps: z.number().optional().describe('Denoising steps the current run will take'),
  lastPrompt: z.string().optional().describe('Prompt of the last finished run'),
  lastSeed: z.number().optional().describe('Seed of the last finished run. Pass it back to make the same result again'),
  lastMs: z.number().optional().describe('Wall-clock milliseconds of the last run'),
  error: z.string().optional().describe('Message of the last load or generate failure'),
})

export type MusicGeneratorOptions = z.infer<typeof MusicGeneratorOptionsSchema>
export type MusicGeneratorState = z.infer<typeof MusicGeneratorStateSchema>

/**
 * Makes music from a description, with sung lyrics if you give it words,
 * entirely in the browser through diffusers.js. Nothing is sent to a server.
 * It needs WebGPU and has no WASM fallback, and the default model (ACE-Step
 * 1.5) is a 11GB first download, so check `checkAvailability()` and ask the
 * person before the first `generate()`.
 *
 * @extends Feature
 *
 * @example
 * ```typescript
 * const music = container.feature('musicGenerator')
 * const { ok, reason } = await music.checkAvailability()
 * if (ok) {
 *   const { blob } = await music.generate('warm indie folk, fingerpicked guitar', {
 *     lyrics: '[Verse]\nLeave the porch light on for me',
 *     duration: 30,
 *   })
 *   audio.src = URL.createObjectURL(blob)
 * }
 * ```
 */
export class MusicGenerator<
  T extends MusicGeneratorState = MusicGeneratorState,
  K extends MusicGeneratorOptions = MusicGeneratorOptions
> extends Feature<T, K> {
  static override stateSchema = MusicGeneratorStateSchema
  static override optionsSchema = MusicGeneratorOptionsSchema
  static override shortcut = 'features.musicGenerator' as const
  static override stability = 'experimental' as const
  static override category = 'media-browser' as const

  static { Feature.register(this as any, 'musicGenerator') }

  private source?: Diffusers

  constructor(options: K, context: ContainerContext) {
    super(options, context)
    this.setState({ status: 'idle', model: (this.options as MusicGeneratorOptions).model } as Partial<T>)
  }

  /** The diffusers feature that runs this model. Its state holds the download progress. */
  get diffusers(): Diffusers {
    if (this.source) return this.source
    const opts = this.options as MusicGeneratorOptions
    const source = this.container.feature('diffusers' as any, {
      model: opts.model,
      ...(opts.moduleURL ? { moduleURL: opts.moduleURL } : {}),
      ...(opts.diffusers ? { module: opts.diffusers } : {}),
      ...(opts.offload ? { offload: true } : {}),
    }) as Diffusers
    const follow = () => {
      const { status, stage, step, totalSteps, error } = source.state.current as any
      this.setState({ status, stage, step, totalSteps, error } as Partial<T>)
    }
    source.state.observe(follow)
    follow()
    this.source = source
    return source
  }

  /** True when the model is open. The weights arrive during the first generate(). */
  get ready(): boolean {
    return this.diffusers.ready
  }

  /** Ask whether this browser and GPU can run the model, without downloading it. `reason` is text to show a person. */
  async checkAvailability(): Promise<{ ok: boolean; reason?: string }> {
    return this.diffusers.checkAvailability()
  }

  /** Open the model ahead of time. generate() does this when needed. */
  async load(): Promise<this> {
    await this.diffusers.load()
    return this
  }

  /** Make one piece of music from a description of its sound. One at a time: a second call while one is in progress throws. */
  async generate(prompt: string, options: GenerateMusicOptions = {}): Promise<GeneratedMusic> {
    if (!prompt.trim()) throw new Error('generate() needs a prompt')
    const opts = this.options as MusicGeneratorOptions
    const { duration = opts.duration, steps = opts.steps, lyrics = '', bpm, key, language, seed, onStep } = options
    const run = await this.diffusers.run({
      prompt,
      lyrics,
      audio_duration: duration,
      num_inference_steps: steps,
      ...(bpm ? { bpm } : {}),
      ...(key ? { keyscale: key } : {}),
      ...(language ? { vocal_language: language } : {}),
    }, { seed, onStep })
    const audio = run.output.audios[0]
    const result = {
      blob: audio.toBlob() as Blob,
      duration: audio.audio.length / audio.channels / audio.sampling_rate,
      sampleRate: audio.sampling_rate as number,
      channels: audio.channels as number,
      seed: run.seed,
      ms: run.ms,
    }
    this.setState({ lastPrompt: prompt, lastSeed: run.seed, lastMs: run.ms } as Partial<T>)
    this.emit('generated', result)
    return result
  }

  /** Stop the run or the download in progress. generate() rejects with an `AbortError`. */
  stop(): void {
    this.diffusers.stop()
  }

  /** Free the GPU memory and return to idle. The download stays in the browser cache. */
  async dispose(): Promise<void> {
    await this.diffusers.dispose()
  }
}

export default MusicGenerator
