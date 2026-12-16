import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema } from '../../schemas/base.js'
import { Feature } from '../feature.js'
import { type ContainerContext } from '../container.js'
import type { Diffusers, DiffusersRunOptions } from './diffusers.js'

export interface GenerateImageOptions extends DiffusersRunOptions {
  /** Pixels. Rounded down to a multiple of 16. */
  width?: number
  height?: number
  steps?: number
}

/** What `generate()` resolves to. */
export interface GeneratedImage {
  /** PNG file. Show it with `URL.createObjectURL(blob)`. */
  blob: Blob
  width: number
  height: number
  seed: number
  /** Wall-clock milliseconds. The first run includes the model download. */
  ms: number
}

export const ImageGeneratorOptionsSchema = FeatureOptionsSchema.extend({
  model: z.string().default('prism-ml/bonsai-image-ternary-4B-mlx-2bit').describe('Hugging Face id of a text-to-image model diffusers.js supports. The default is a 3.3GB download, Apache 2.0. Check the license of any other: several are non-commercial'),
  width: z.number().default(1024).describe('Default image width in pixels'),
  height: z.number().default(1024).describe('Default image height in pixels'),
  steps: z.number().default(4).describe('Default denoising steps. Bonsai Image is made for 4'),
  moduleURL: z.string().optional().describe('Passed through to the diffusers feature'),
  diffusers: z.any().optional().describe('An already-loaded diffusers.js module, passed through to the diffusers feature'),
})

export const ImageGeneratorStateSchema = FeatureStateSchema.extend({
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

export type ImageGeneratorOptions = z.infer<typeof ImageGeneratorOptionsSchema>
export type ImageGeneratorState = z.infer<typeof ImageGeneratorStateSchema>

/**
 * Makes images from text, entirely in the browser, through diffusers.js.
 * Nothing is sent to a server. It needs WebGPU and has no WASM fallback, and
 * the default model is a 3.3GB first download, so check `checkAvailability()`
 * and ask the person before the first `generate()`.
 *
 * @extends Feature
 *
 * @example
 * ```typescript
 * const images = container.feature('imageGenerator')
 * const { ok, reason } = await images.checkAvailability()
 * if (ok) {
 *   const { blob, seed } = await images.generate('a lighthouse at dusk, oil painting', { width: 512, height: 512 })
 *   img.src = URL.createObjectURL(blob)
 * }
 * ```
 */
export class ImageGenerator<
  T extends ImageGeneratorState = ImageGeneratorState,
  K extends ImageGeneratorOptions = ImageGeneratorOptions
> extends Feature<T, K> {
  static override stateSchema = ImageGeneratorStateSchema
  static override optionsSchema = ImageGeneratorOptionsSchema
  static override shortcut = 'features.imageGenerator' as const
  static override stability = 'experimental' as const
  static override category = 'media-browser' as const

  static { Feature.register(this as any, 'imageGenerator') }

  private source?: Diffusers

  constructor(options: K, context: ContainerContext) {
    super(options, context)
    this.setState({ status: 'idle', model: (this.options as ImageGeneratorOptions).model } as Partial<T>)
  }

  /** The diffusers feature that runs this model. Its state holds the download progress. */
  get diffusers(): Diffusers {
    if (this.source) return this.source
    const opts = this.options as ImageGeneratorOptions
    const source = this.container.feature('diffusers' as any, {
      model: opts.model,
      ...(opts.moduleURL ? { moduleURL: opts.moduleURL } : {}),
      ...(opts.diffusers ? { module: opts.diffusers } : {}),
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

  /** Make one image from a text prompt. One at a time: a second call while one is in progress throws. */
  async generate(prompt: string, options: GenerateImageOptions = {}): Promise<GeneratedImage> {
    if (!prompt.trim()) throw new Error('generate() needs a prompt')
    const opts = this.options as ImageGeneratorOptions
    const { width = opts.width, height = opts.height, steps = opts.steps, seed, onStep } = options
    const run = await this.diffusers.run({ prompt, width, height, num_inference_steps: steps }, { seed, onStep })
    const image = run.output.images[0]
    const result = { blob: await image.toBlob() as Blob, width: image.width as number, height: image.height as number, seed: run.seed, ms: run.ms }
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

export default ImageGenerator
