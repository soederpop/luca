import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema } from '../../schemas/base.js'
import { Feature } from '../feature.js'
import { type ContainerContext } from '../container.js'

/*
 * Local shape of the parts of @huggingface/diffusers we touch. Like
 * transformers.js, the real module is imported from a CDN at runtime and never
 * installed, so importing its types would break a clean install.
 */

/** Weight-loading messages diffusers.js reports. They continue during the first run. */
export interface DiffusersLoadEvent {
  phase: 'init' | 'open' | 'download' | 'loaded' | string
  /** Part of the model: text_encoder, transformer, vae, ... */
  component?: string
  loaded?: number
  total?: number | null
  /** True when the bytes came from the browser cache, not the network. */
  fromCache?: boolean
}

/** The subset of the diffusers.js module that the web features call. */
export interface DiffusersModule {
  DiffusionPipeline: {
    checkAvailability(model: string): Promise<{ ok: boolean; reason?: string }>
    from_pretrained(model: string, options?: Record<string, unknown>): Promise<any>
  }
  Generator: new () => { manual_seed(seed: number): any }
}

/** Options for one `run()`. */
export interface DiffusersRunOptions {
  /** Same seed, same output. A random one is picked, and returned, when omitted. */
  seed?: number
  /** Called after each denoising step. */
  onStep?: (step: number, total: number) => void
}

/** What `run()` resolves to. */
export interface DiffusersRunResult<O = any> {
  /** The pipeline's own output: `{ images }`, `{ audios }` or `{ frames }`. */
  output: O
  seed: number
  /** Wall-clock milliseconds. The first run includes the model download. */
  ms: number
}

export const DiffusersOptionsSchema = FeatureOptionsSchema.extend({
  model: z.string().default('prism-ml/bonsai-image-ternary-4B-mlx-2bit').describe('Hugging Face id of a model diffusers.js supports. It loads only a curated list and rejects any other id'),
  moduleURL: z.string().default('https://cdn.jsdelivr.net/npm/@huggingface/diffusers@0.0.1-preview.1').describe('ESM URL diffusers.js is imported from. Pinned to an exact version because the library is a preview and its API can change'),
  module: z.any().optional().describe('An already-loaded diffusers.js module. Skips the CDN import (used by tests and by apps that bundle the library themselves)'),
  offload: z.boolean().default(false).describe('Keep about one part of the model on the GPU at a time. Uses less memory, but every run reads the weights from the browser cache again. Ignored by models without offload support, such as Bonsai Image'),
})

export const DiffusersStateSchema = FeatureStateSchema.extend({
  status: z.enum(['idle', 'loading', 'ready', 'running', 'error']).default('idle').describe('idle until load(), loading while the library and model open, ready between runs, running during run()'),
  model: z.string().optional().describe('Model id that was loaded'),
  weightsLoaded: z.boolean().default(false).describe('True after the first full run. Until then the weights are still downloading, even when status is ready'),
  downloading: z.record(z.string(), z.object({
    loaded: z.number(),
    total: z.number(),
  })).default({}).describe('Bytes loaded and total for every part of the model in flight, keyed by part'),
  progress: z.number().default(100).describe('Percent (0-100) of the parts in flight; 100 when nothing is loading. Parts can load one after another, so this can return to 0'),
  fromCache: z.boolean().default(false).describe('True when every byte of the part in flight has come from the browser cache. Turns false, and stays false for that part, once any of it needs the network'),
  stage: z.string().optional().describe('What the current run is doing: text_encoder, denoise, vae, ...'),
  step: z.number().optional().describe('Denoising steps finished in the current run'),
  totalSteps: z.number().optional().describe('Denoising steps the current run will take'),
  lastMs: z.number().optional().describe('Wall-clock milliseconds of the last run'),
  error: z.string().optional().describe('Message of the last load or run failure'),
})

export type DiffusersOptions = z.infer<typeof DiffusersOptionsSchema>
export type DiffusersState = z.infer<typeof DiffusersStateSchema>

/** The library module is loaded once per URL and shared by every feature instance and subcontainer. */
const moduleCache = new Map<string, Promise<DiffusersModule>>()

/** Weight events arrive many times a second; state does not need to change that often. */
const PROGRESS_INTERVAL_MS = 100

/**
 * Runs one diffusers.js model (Hugging Face's WebGPU library for making images,
 * music and video) in the page. `imageGenerator` and `musicGenerator` are built
 * on it. Use it directly for a model they do not cover. There is one instance
 * per model, so features that ask for the same model share its weights.
 *
 * WebGPU is required and there is no WASM fallback: call `checkAvailability()`
 * first. Models are several gigabytes, so start one only when a person asks.
 * The browser caches the weights, and a stopped download resumes.
 *
 * The library is not bundled into luca: it is imported from a CDN (override
 * with `moduleURL`, or pass an imported module via `module`).
 *
 * @extends Feature
 *
 * @example
 * ```typescript
 * const video = container.feature('diffusers', { model: 'Wan-AI/Wan2.1-T2V-1.3B-Diffusers' })
 * const { ok, reason } = await video.checkAvailability()
 * if (ok) {
 *   const { output, seed } = await video.run({ prompt: 'a paper boat in the rain', num_frames: 33 })
 *   output.frames[0] // one image per frame
 * }
 * ```
 */
export class Diffusers<
  T extends DiffusersState = DiffusersState,
  K extends DiffusersOptions = DiffusersOptions
> extends Feature<T, K> {
  static override stateSchema = DiffusersStateSchema
  static override optionsSchema = DiffusersOptionsSchema
  static override shortcut = 'features.diffusers' as const
  static override stability = 'experimental' as const
  static override category = 'media-browser' as const

  static { Feature.register(this as any, 'diffusers') }

  private pipe?: any
  private loading?: Promise<this>
  private loadAbort?: AbortController
  private runAbort?: AbortController
  private running?: Promise<unknown>
  private lastProgressAt = 0
  /** Parts that needed the network. One file can mix cached and downloaded ranges, so the flag on a single event flickers. */
  private fromNetwork = new Set<string>()

  constructor(options: K, context: ContainerContext) {
    super(options, context)
    this.setState({ status: 'idle', downloading: {}, progress: 100, weightsLoaded: false, fromCache: false } as Partial<T>)
  }

  /** True when the model is open and run() can start. The weights may still be downloading: see `state.weightsLoaded`. */
  get ready(): boolean {
    return !!this.pipe
  }

  /** The Hugging Face id of the model this instance runs. */
  get model(): string {
    return (this.options as DiffusersOptions).model
  }

  /** Import the diffusers.js library without loading a model. Cached per URL across all instances. */
  async loadModule(): Promise<DiffusersModule> {
    const opts = this.options as DiffusersOptions
    if (opts.module) return opts.module as DiffusersModule
    const url = opts.moduleURL
    if (!moduleCache.has(url)) {
      // A non-literal specifier keeps bundlers from trying to resolve the CDN URL at build time.
      const specifier = url
      moduleCache.set(url, import(specifier).catch((error) => {
        moduleCache.delete(url)
        throw error
      }))
    }
    return moduleCache.get(url)!
  }

  /** Ask whether this browser and GPU can run the model, without downloading its weights. `reason` is text to show a person. */
  async checkAvailability(): Promise<{ ok: boolean; reason?: string }> {
    if (typeof navigator === 'undefined' || !(navigator as any).gpu) {
      if (!(this.options as DiffusersOptions).module) {
        return { ok: false, reason: 'This browser has no WebGPU. Use a current Chrome or Edge.' }
      }
    }
    return (await this.loadModule()).DiffusionPipeline.checkAvailability(this.model)
  }

  /**
   * Open the model. This resolves before the weights have arrived: diffusers.js
   * streams them during the first run. Throws when this device cannot run the
   * model. Concurrent callers share one in-flight load.
   */
  async load(): Promise<this> {
    if (this.pipe) return this
    if (this.loading) return this.loading
    this.loading = this.doLoad().finally(() => { this.loading = undefined })
    return this.loading
  }

  private async doLoad(): Promise<this> {
    const abort = new AbortController()
    this.loadAbort = abort
    this.setState({ status: 'loading', error: undefined } as Partial<T>)
    try {
      const { ok, reason } = await this.checkAvailability()
      if (!ok) throw new Error(reason ?? `This device cannot run ${this.model}`)
      const mod = await this.loadModule()
      abort.signal.throwIfAborted()
      const pipe = await mod.DiffusionPipeline.from_pretrained(this.model, {
        signal: abort.signal,
        progress_callback: (event: DiffusersLoadEvent) => {
          // A stopped load can still report bytes that were already in flight.
          if (!abort.signal.aborted) this.trackProgress(event)
        },
      })
      if (abort.signal.aborted) {
        await pipe.dispose?.()
        abort.signal.throwIfAborted()
      }
      if ((this.options as DiffusersOptions).offload) pipe.enable_model_cpu_offload?.()
      this.pipe = pipe
      this.setState({ status: 'ready', model: this.model } as Partial<T>)
      this.emit('ready', this.state.current)
      return this
    } catch (error) {
      throw await this.fail(error)
    }
  }

  /**
   * Run the model with its own arguments (`prompt`, `num_inference_steps`, ...),
   * loading it first when needed. One run at a time: a second call while one is
   * in progress throws. Rejects with an `AbortError` after `stop()`.
   */
  async run<O = any>(args: Record<string, unknown>, options: DiffusersRunOptions = {}): Promise<DiffusersRunResult<O>> {
    if (this.running) throw new Error('This model is already running. Wait for it, or call stop() first.')
    const running = this.doRun<O>(args, options)
    this.running = running
    try {
      return await running
    } finally {
      this.running = undefined
    }
  }

  private async doRun<O>(args: Record<string, unknown>, options: DiffusersRunOptions): Promise<DiffusersRunResult<O>> {
    const abort = new AbortController()
    this.runAbort = abort
    const started = now()
    const seed = options.seed ?? Math.floor(Math.random() * 2 ** 31)
    await this.load()
    try {
      abort.signal.throwIfAborted()
      const { Generator } = await this.loadModule()
      this.setState({ status: 'running', stage: undefined, step: undefined, totalSteps: undefined, error: undefined } as Partial<T>)
      const output = await this.pipe({
        ...args,
        generator: new Generator().manual_seed(seed),
        signal: abort.signal,
        progress_callback: (stage: string, step?: number, total?: number) => {
          this.setState({ stage, ...(step !== undefined ? { step, totalSteps: total } : {}) } as Partial<T>)
          if (stage === 'denoise' && step !== undefined) {
            options.onStep?.(step, total ?? step)
            this.emit('step', { step, total })
          }
        },
      })
      const ms = Math.round(now() - started)
      this.setState({ status: 'ready', stage: undefined, weightsLoaded: true, downloading: {}, progress: 100, lastMs: ms } as Partial<T>)
      this.emit('finished', { model: this.model, seed, ms })
      return { output, seed, ms }
    } catch (error) {
      // Stopping a loaded model between steps leaves it usable. Any other end
      // (a stopped download, a failed part, a lost GPU) needs a fresh load.
      if (abort.signal.aborted && this.state.get('weightsLoaded')) {
        this.setState({ status: 'ready', stage: undefined } as Partial<T>)
        throw error
      }
      throw await this.fail(error)
    } finally {
      this.runAbort = undefined
    }
  }

  /** Release the broken pipeline so the next load() starts clean. A stop is not an error. */
  private async fail(error: unknown): Promise<Error> {
    const err = error instanceof Error || (error as any)?.name === 'AbortError' ? error as Error : new Error(String(error))
    const stopped = err.name === 'AbortError'
    await this.release()
    this.setState({ status: stopped ? 'idle' : 'error', error: stopped ? undefined : err.message } as Partial<T>)
    return err
  }

  private async release() {
    const pipe = this.pipe
    this.pipe = undefined
    this.loadAbort?.abort(stopped())
    this.loadAbort = undefined
    await Promise.resolve(pipe?.dispose?.()).catch(() => {})
    this.setState({ downloading: {}, progress: 100, weightsLoaded: false, stage: undefined, step: undefined, totalSteps: undefined } as Partial<T>)
  }

  /** Stop the run or the download in progress. What was downloaded stays in the browser cache. */
  stop(): void {
    const reason = stopped()
    this.runAbort?.abort(reason)
    if (!this.state.get('weightsLoaded')) this.loadAbort?.abort(reason)
  }

  /** Stop any work, free the GPU memory, and return to idle. Call it before you load another large model. */
  async dispose(): Promise<void> {
    this.stop()
    await Promise.allSettled([this.running, this.loading])
    await this.release()
    this.setState({ status: 'idle', error: undefined } as Partial<T>)
  }

  private trackProgress(event: DiffusersLoadEvent) {
    this.emit('progress', event)
    const key = event.component
    if (!key) return
    const downloading = { ...(this.state.get('downloading') ?? {}) } as Record<string, { loaded: number; total: number }>
    if (event.phase === 'open') this.fromNetwork.delete(key)
    if (event.fromCache === false) this.fromNetwork.add(key)
    if (event.phase === 'loaded') {
      delete downloading[key]
    } else if (typeof event.loaded === 'number' && event.total) {
      const finished = event.loaded >= event.total
      if (downloading[key] && !finished && now() - this.lastProgressAt < PROGRESS_INTERVAL_MS) return
      downloading[key] = { loaded: event.loaded, total: event.total }
    } else {
      return
    }
    this.lastProgressAt = now()
    const parts = Object.values(downloading)
    const total = parts.reduce((sum, part) => sum + part.total, 0)
    const loaded = parts.reduce((sum, part) => sum + part.loaded, 0)
    this.setState({
      downloading,
      progress: total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 100,
      fromCache: !!event.fromCache && !this.fromNetwork.has(key),
    } as Partial<T>)
  }
}

function stopped(): DOMException {
  return new DOMException('Stopped', 'AbortError')
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

export default Diffusers
