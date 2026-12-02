import { z } from 'zod'
import { Feature, FeatureStateSchema, FeatureOptionsSchema } from 'luca'
import { describeFetchError } from '../lib/web-search.ts'
import {
  ENGINES, MAX_BYTES, SORTS, TINEYE_URL, VISION_URL, imageFormat, imageSource, readTinEye, readTinEyeRemaining, readVision, tineyeParams, visionBody,
  type Engine, type Sort,
} from '../lib/reverse-image.ts'

declare module 'luca' {
  interface AvailableFeatures {
    reverseImage: typeof ReverseImage
  }
}

export const ReverseImageStateSchema = FeatureStateSchema.extend({})
export const ReverseImageOptionsSchema = FeatureOptionsSchema.extend({
  visionKey: z.string().optional().describe('A Google Cloud API key with the Cloud Vision API on. Default: GOOGLE_VISION_API_KEY'),
  tineyeKey: z.string().optional().describe('A TinEye API key. Default: TINEYE_API_KEY'),
  userAgent: z.string().default('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36').describe('The User-Agent for fetching a picture given as a URL'),
})
export type ReverseImageOptions = z.infer<typeof ReverseImageOptionsSchema>

const BRIEF = `## A picture by how it looks

- \`reverseImageSearch\` finds where a picture is on the web from the picture itself: a URL, or a file you saved. Two engines answer, each on its own: \`vision\` (Google Cloud Vision: pages that show it, full and partial matches, similar pictures, a guess at what it is) and \`tineye\` (TinEye: each copy with its size and the pages and dates it was seen on). \`sort: "oldest"\` asks TinEye for the earliest copies first, which is who had it first.
- Every TinEye search is paid for from a prepaid bundle, and Vision is paid past a monthly free amount. Search a picture once; read it again with \`searchResult\`. \`reverseImageStatus\` says which engines have a key and how many TinEye searches are left.
- An engine with no key answers with an error and the other still runs. Then give the user the link for the missing one: https://lens.google.com/uploadbyurl?url=<picture>, https://tineye.com/search?url=<picture>.`

/**
 * Reverse image search for assistants: where a picture is on the web, from the picture itself.
 * Two engines, each with its own key: Google Cloud Vision's Web Detection (`GOOGLE_VISION_API_KEY`)
 * and TinEye (`TINEYE_API_KEY`). The picture is a URL or a file of the project; its bytes are sent,
 * so the engine never has to reach the picture's host. Rules are pure in `lib/reverse-image.ts`.
 * `luca reverse-image` is the same from the shell.
 *
 * @example
 * ```typescript
 * const ri = container.feature('reverseImage')
 * const r = await ri.reverseImageSearch({ image: 'media/internet-archive/web/example.com/photo.jpg', sort: 'oldest' })
 * console.log(r.tineye.matches?.[0]?.firstSeen, r.vision.pages?.length)
 * ```
 */
export class ReverseImage extends Feature<z.infer<typeof ReverseImageStateSchema>, ReverseImageOptions> {
  static override shortcut = 'features.reverseImage' as const
  static override stability = 'experimental' as const
  static override stateSchema = ReverseImageStateSchema
  static override optionsSchema = ReverseImageOptionsSchema
  static override description = 'Reverse image search for assistants: where a picture is on the web, through Google Cloud Vision web detection and TinEye'
  static { Feature.register(this, 'reverseImage') }

  static override tools = {
    reverseImageSearch: {
      description: 'Find where a picture is on the web from the picture itself. Answers per engine: vision (pages showing it, full and partial matches, similar pictures, a guess at what it is) and tineye (each copy with size, first date seen, and the pages it was on). Costs a paid search per engine, so not for a picture already searched (searchResult has it).',
      schema: z.object({
        image: z.string().min(1).describe('The picture: an http(s) URL, or the path of a saved file relative to the project (media/internet-archive/...)'),
        engines: z.array(z.enum(ENGINES)).optional().describe('Which engines to ask. Default both'),
        limit: z.number().int().min(1).max(100).optional().describe('Most pages and matches per engine. Default 20'),
        sort: z.enum(SORTS).optional().describe('TinEye only: best (closest match), oldest (earliest seen first), newest, biggest (largest copy). Default best'),
      }),
    },
    reverseImageStatus: {
      description: 'Which reverse image engines have a key on this machine, and how many prepaid TinEye searches are left. Costs nothing.',
      schema: z.object({}),
    },
  }

  private key(engine: Engine): string | undefined {
    return engine === 'vision' ? this.options.visionKey || process.env.GOOGLE_VISION_API_KEY : this.options.tineyeKey || process.env.TINEYE_API_KEY
  }

  /** The picture's bytes and format, or why it cannot be searched. */
  private async load(image: string): Promise<{ bytes: Uint8Array; format: string } | { error: string }> {
    const src = imageSource(image)
    let bytes: Uint8Array
    if (src.kind === 'url') {
      try {
        const res = await fetch(src.value, { headers: { 'user-agent': this.options.userAgent, accept: 'image/*,*/*' }, redirect: 'follow', signal: AbortSignal.timeout(60_000) })
        if (!res.ok) return { error: `${src.value} answered ${res.status}` }
        bytes = new Uint8Array(await res.arrayBuffer())
      } catch (err: any) { return { error: describeFetchError(err, src.value) } }
    } else {
      const root = this.container.cwd.replace(/\/+$/, '')
      const path = this.container.paths.resolve(src.value)
      // A model names the file, and its bytes leave the machine: only files of this project go.
      if (!path.startsWith(`${root}/`)) return { error: `${src.value} is outside the project` }
      const fs = this.container.feature('fs')
      if (!fs.exists(path)) return { error: `No file ${src.value}` }
      bytes = new Uint8Array((await fs.readFileAsync(path, null)) as any)
    }
    const format = imageFormat(bytes.subarray(0, 16))
    if (!format) return { error: 'That is not a picture (jpg, png, gif, webp, bmp or tiff). A saved page or a bot check is not searchable.' }
    if (bytes.length > MAX_BYTES) return { error: `The picture is ${Math.round(bytes.length / 1e5) / 10} MB; the most is ${MAX_BYTES / 1e6} MB. Search a smaller copy.` }
    return { bytes, format }
  }

  private async vision(bytes: Uint8Array, limit: number): Promise<Record<string, any>> {
    const key = this.key('vision')
    if (!key) return { error: 'No key. Set GOOGLE_VISION_API_KEY in .env (a Google Cloud API key with the Cloud Vision API on).' }
    try {
      const res = await fetch(`${VISION_URL}?key=${encodeURIComponent(key)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(visionBody(Buffer.from(bytes).toString('base64'), limit)), signal: AbortSignal.timeout(60_000),
      })
      return readVision(await res.json().catch(() => null), limit)
    } catch (err: any) { return { error: describeFetchError(err, 'Cloud Vision') } }
  }

  private async tineye(bytes: Uint8Array, format: string, limit: number, sort?: Sort): Promise<Record<string, any>> {
    const key = this.key('tineye')
    if (!key) return { error: 'No key. Set TINEYE_API_KEY in .env.' }
    try {
      const form = new FormData()
      form.append('image_upload', new Blob([bytes as any]), `image.${format}`)
      for (const [k, v] of Object.entries(tineyeParams({ limit, sort }))) form.append(k, v)
      const res = await fetch(`${TINEYE_URL}/search/`, { method: 'POST', headers: { 'x-api-key': key }, body: form, signal: AbortSignal.timeout(90_000) })
      return readTinEye(await res.json().catch(() => null), limit)
    } catch (err: any) { return { error: describeFetchError(err, 'TinEye') } }
  }

  /**
   * Find where a picture is on the web from the picture itself. Each engine answers on its own, so
   * one without a key (or that fails) does not stop the other. Each engine asked is a paid search.
   *
   * @param args `image` (an http(s) URL, or a file path inside the project), `engines` (default both), `limit` (per engine, default 20), `sort` for TinEye (best, oldest, newest, biggest).
   * @returns `{ image, bytes, format, vision?, tineye? }`. `vision` is `{ found, guess, about, pages: [{ page, title, full, partial }], fullMatches, partialMatches, similar }`; `tineye` is `{ found, total, shown, matches: [{ domain, score, size, format, firstSeen, pages: [{ page, image, seen }] }] }`; either is `{ error }` instead. `{ image, error }` when the picture cannot be read.
   * @example
   * ```typescript
   * const ri = container.feature('reverseImage')
   * const r = await ri.reverseImageSearch({ image: 'https://tineye.com/images/meloncat.jpg', engines: ['tineye'], sort: 'oldest', limit: 5 })
   * for (const m of r.tineye.matches ?? []) console.log(m.firstSeen, m.domain, m.pages[0]?.page)
   *
   * // A file an earlier tool saved
   * await ri.reverseImageSearch({ image: 'media/internet-archive/web/example.com/photo.jpg' })
   * ```
   */
  async reverseImageSearch(args: { image: string; engines?: Engine[]; limit?: number; sort?: Sort }): Promise<Record<string, any>> {
    const img = await this.load(args.image)
    if ('error' in img) return { image: args.image, error: img.error }
    const limit = args.limit ?? 20
    const engines = args.engines?.length ? args.engines : [...ENGINES]
    const [vision, tineye] = await Promise.all([
      engines.includes('vision') ? this.vision(img.bytes, limit) : null,
      engines.includes('tineye') ? this.tineye(img.bytes, img.format, limit, args.sort) : null,
    ])
    return { image: args.image, bytes: img.bytes.length, format: img.format, ...(vision ? { vision } : {}), ...(tineye ? { tineye } : {}) }
  }

  /**
   * Which engines have a key, and what is left of TinEye's prepaid searches. Costs no search.
   * Cloud Vision has no call that reports usage, so it only says whether a key is set.
   *
   * @returns `{ vision: { key, env }, tineye: { key, env, remaining?, expires?, error? } }`.
   * @example
   * ```typescript
   * const s = await container.feature('reverseImage').reverseImageStatus()
   * if (!s.vision.key) console.log(`set ${s.vision.env}`)
   * console.log(s.tineye.remaining) // 4873
   * ```
   */
  async reverseImageStatus() {
    const tineyeKey = this.key('tineye')
    let left: Record<string, any> = {}
    if (tineyeKey) {
      try {
        const res = await fetch(`${TINEYE_URL}/remaining_searches/`, { headers: { 'x-api-key': tineyeKey }, signal: AbortSignal.timeout(30_000) })
        left = readTinEyeRemaining(await res.json().catch(() => null))
      } catch (err: any) { left = { error: describeFetchError(err, 'TinEye') } }
    }
    return {
      vision: { key: !!this.key('vision'), env: 'GOOGLE_VISION_API_KEY' },
      tineye: { key: !!tineyeKey, env: 'TINEYE_API_KEY', ...left },
    }
  }

  /**
   * Adds the reverse image brief (what each engine answers, and that searches are paid) to the
   * system prompt of an assistant that takes these tools.
   *
   * @param consumer The assistant taking the tools.
   * @example
   * ```typescript
   * assistant.use(container.feature('reverseImage'))
   * ```
   */
  override setupToolsConsumer(consumer: any) {
    if (typeof consumer.addSystemPromptExtension === 'function') consumer.addSystemPromptExtension('reverseImage', BRIEF)
  }
}

export default ReverseImage
