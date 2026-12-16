import { describe, expect, it } from 'bun:test'
import { Diffusers, type DiffusersModule } from '../src/web/features/diffusers'
import { ImageGenerator } from '../src/web/features/image-generator'
import { MusicGenerator } from '../src/web/features/music-generator'
// A NodeContainer on purpose: see web-local-inference.test.ts.
import { NodeContainer } from '../src/node/container'

interface Fake {
  module: DiffusersModule
  calls: any[]
  opened: string[]
  disposed: number
  offloaded: number
  /** Runs inside a call, before the first step. */
  during?: (signal: AbortSignal) => unknown
}

// Stand-in for diffusers.js. Like the real one, from_pretrained resolves first
// and the weights stream during the first call.
function fake(available: { ok: boolean; reason?: string } = { ok: true }): Fake {
  const f: Fake = { calls: [], opened: [], disposed: 0, offloaded: 0 } as any
  f.module = {
    Generator: class { seed = 0; manual_seed(seed: number) { this.seed = seed; return this } },
    DiffusionPipeline: {
      checkAvailability: async () => available,
      from_pretrained: async (model: string, load: any) => {
        f.opened.push(model)
        let streamed = false
        const pipe: any = async (args: any) => {
          f.calls.push(args)
          if (!streamed) {
            load.progress_callback({ phase: 'open', component: 'transformer' })
            load.progress_callback({ phase: 'download', component: 'transformer', loaded: 25, total: 100, fromCache: false })
          }
          await f.during?.(args.signal)
          load.signal.throwIfAborted()
          args.signal.throwIfAborted()
          load.progress_callback({ phase: 'loaded', component: 'transformer' })
          streamed = true
          for (let step = 1; step <= args.num_inference_steps; step++) args.progress_callback('denoise', step, args.num_inference_steps)
          return {
            images: [{ width: args.width, height: args.height, toBlob: async () => new Blob(['png']) }],
            audios: [{ audio: new Float32Array(96_000 * 2), channels: 2, sampling_rate: 48_000, toBlob: () => new Blob(['wav']) }],
          }
        }
        pipe.dispose = async () => { f.disposed++ }
        pipe.enable_model_cpu_offload = () => { f.offloaded++ }
        return pipe
      },
    },
  }
  return f
}

function makeContainer() {
  const container = new NodeContainer({}) as any
  return container.use(Diffusers).use(ImageGenerator).use(MusicGenerator)
}

describe('imageGenerator', () => {
  it('makes an image, reports steps, and keeps the seed for a repeat', async () => {
    const f = fake()
    const images = makeContainer().feature('imageGenerator', { diffusers: f.module }) as ImageGenerator
    const steps: string[] = []
    const statuses = new Set<string>()
    images.state.observe(() => statuses.add(images.state.get('status')!))
    const first = await images.generate('a boat', { width: 512, height: 256, onStep: (s, t) => steps.push(`${s}/${t}`) })
    expect(steps).toEqual(['1/4', '2/4', '3/4', '4/4'])
    expect(first).toMatchObject({ width: 512, height: 256 })
    expect(await first.blob.text()).toBe('png')
    expect([...statuses]).toEqual(expect.arrayContaining(['loading', 'running', 'ready']))
    expect(images.state.get('lastSeed')).toBe(first.seed)

    await images.generate('a boat', { seed: first.seed })
    expect(f.calls[1].generator.seed).toBe(first.seed)
    expect(f.opened).toHaveLength(1)
  })

  it('rejects an empty prompt before it loads anything', async () => {
    const f = fake()
    const images = makeContainer().feature('imageGenerator', { diffusers: f.module }) as ImageGenerator
    await expect(images.generate('  ')).rejects.toThrow(/prompt/)
    expect(f.opened).toHaveLength(0)
  })
})

describe('musicGenerator', () => {
  it('passes song options in the names diffusers.js uses', async () => {
    const f = fake()
    const music = makeContainer().feature('musicGenerator', { diffusers: f.module, offload: true }) as MusicGenerator
    const song = await music.generate('folk', { lyrics: '[Verse]\nhello', duration: 2, bpm: 76, key: 'D major', language: 'en' })
    expect(f.opened).toEqual(['ACE-Music/acestep-v15-xl-turbo-diffusers'])
    expect(f.offloaded).toBe(1)
    expect(f.calls[0]).toMatchObject({ prompt: 'folk', lyrics: '[Verse]\nhello', audio_duration: 2, bpm: 76, keyscale: 'D major', vocal_language: 'en', num_inference_steps: 8 })
    expect(song).toMatchObject({ duration: 2, sampleRate: 48_000, channels: 2 })
  })
})

describe('diffusers', () => {
  const open = (f: Fake) => makeContainer().feature('diffusers', { module: f.module, model: 'm' }) as Diffusers

  it('shows download progress that arrives during the first run', async () => {
    const f = fake()
    const d = open(f)
    f.during = () => {
      expect(d.state.get('downloading')).toEqual({ transformer: { loaded: 25, total: 100 } })
      expect(d.state.get('progress')).toBe(25)
      expect(d.state.get('weightsLoaded')).toBe(false)
    }
    await d.run({ num_inference_steps: 1 })
    expect(d.state.get('downloading')).toEqual({})
    expect(d.state.get('weightsLoaded')).toBe(true)
  })

  it('calls a part downloaded once any of it came from the network', async () => {
    const f = fake()
    const load = { progress: (_: any) => {} }
    const open_ = f.module.DiffusionPipeline.from_pretrained
    f.module.DiffusionPipeline.from_pretrained = async (model, options: any) => { load.progress = options.progress_callback; return open_(model, options) }
    const d = open(f)
    const seen: boolean[] = []
    f.during = () => {
      load.progress({ phase: 'open', component: 'vae' })
      // New parts and finished parts always reach state, so neither is throttled here.
      for (const [component, fromCache] of [['vae', true], ['vae', false], ['vae', true]] as const) {
        load.progress({ phase: 'download', component, loaded: 10, total: 10, fromCache })
        seen.push(d.state.get('fromCache')!)
      }
    }
    await d.run({ num_inference_steps: 1 })
    expect(seen).toEqual([true, false, false])
  })

  it('says why a device cannot run the model, and downloads nothing', async () => {
    const f = fake({ ok: false, reason: 'GPU too small' })
    const d = open(f)
    await expect(d.run({})).rejects.toThrow('GPU too small')
    expect(f.opened).toHaveLength(0)
    expect(d.state.get('status')).toBe('error')
  })

  it('refuses a second run while one is in progress', async () => {
    const d = open(fake())
    const first = d.run({ num_inference_steps: 1 })
    await expect(d.run({})).rejects.toThrow(/already running/)
    await first
  })

  it('stop() during the first download releases the model and goes back to idle', async () => {
    const f = fake()
    const d = open(f)
    f.during = () => d.stop()
    await expect(d.run({ num_inference_steps: 1 })).rejects.toMatchObject({ name: 'AbortError' })
    expect(d.state.get('status')).toBe('idle')
    expect(d.state.get('error')).toBeUndefined()
    expect(f.disposed).toBe(1)
    f.during = undefined
    await d.run({ num_inference_steps: 1 })
    expect(f.opened).toHaveLength(2)
  })

  it('stop() on a loaded model keeps it loaded', async () => {
    const f = fake()
    const d = open(f)
    await d.run({ num_inference_steps: 1 })
    f.during = () => d.stop()
    await expect(d.run({ num_inference_steps: 1 })).rejects.toMatchObject({ name: 'AbortError' })
    expect(d.state.get('status')).toBe('ready')
    expect(f.disposed).toBe(0)
  })

  it('a failed run releases the model so the next one starts clean', async () => {
    const f = fake()
    const d = open(f)
    f.during = () => { throw new Error('device lost') }
    await expect(d.run({ num_inference_steps: 1 })).rejects.toThrow('device lost')
    expect(d.state.get('status')).toBe('error')
    expect(f.disposed).toBe(1)
    expect(d.ready).toBe(false)
  })
})
