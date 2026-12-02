import { z } from 'zod'
import { Feature, FeatureStateSchema, FeatureOptionsSchema } from 'luca'
import { CATEGORIES, TIME_RANGES, describeFetchError, imageUrlVariants, parseSearx, searxUrl, type SearchQuery } from '../lib/web-search.ts'
// Registers the searxng feature even when this file is loaded on its own (assistants/hooks.ts).
import './searxng.ts'

declare module 'luca' {
  interface AvailableFeatures {
    webSearch: typeof WebSearch
  }
}

export const WebSearchStateSchema = FeatureStateSchema.extend({})
export const WebSearchOptionsSchema = FeatureOptionsSchema.extend({
  searxUrl: z.string().optional().describe('A SearXNG instance (JSON format on). Default: SEARXNG_URL, else the searxng feature starts its own container on 127.0.0.1:8888 the first time a search needs it'),
  userAgent: z.string().default('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36').describe('The User-Agent for live fetches'),
})
export type WebSearchOptions = z.infer<typeof WebSearchOptionsSchema>

const BRIEF = `## The live web

You can search the web as it is now, beside the archives. Read what you find with readWebPage.
- \`webSearch\` is a metasearch (Google, Bing, DuckDuckGo, Brave, Startpage, Qwant and more through SearXNG). Put an exact string in "quotes": engines often ignore quotes, so every result is checked for the quoted parts and marked \`exact\`; \`exactOnly\` keeps only those. A lone hash or id is treated as quoted. \`categories: ["images"]\` searches pictures (each result has \`image\`), \`files\` documents, \`news\` news. \`site:example.com\` and \`filetype:pdf\` work for the engines that know them.
- \`imageUrlVariants\` takes a resized CDN picture URL (Wix /v1/fill/..., Squarespace ?format=, WordPress -300x200, Shopify _800x, Cloudinary transforms, Blogger /s1600/, pbs.twimg ?name=, Tumblr _500) and gives the original file's URL, the archive prefix that catches every resized copy (use it as \`url\` with \`matchType: "prefix"\` in waybackCaptures, otherArchiveCaptures or commonCrawlCaptures), and the ids worth a quoted webSearch.`

/**
 * Web search for assistants: a metasearch through SearXNG (general, images, files, news) with an
 * exact-phrase check, and the original file behind a resized CDN image URL. Reading and saving
 * pages is the webPages feature. Rules are pure in `lib/web-search.ts`.
 *
 * @example
 * ```typescript
 * const web = container.feature('webSearch')
 * const hits = await web.webSearch({ query: '"323e69_d53d1128145b4c1973ac300db475d83"', exactOnly: true })
 * const v = web.imageUrlVariants({ url: 'https://static.wixstatic.com/media/323e69_d53d...~mv2.jpg/v1/fill/w_800,h_600/a.jpg' })
 * await container.feature('webPages').saveWebFile({ url: v.original })
 * ```
 */
export class WebSearch extends Feature<z.infer<typeof WebSearchStateSchema>, WebSearchOptions> {
  static override shortcut = 'features.webSearch' as const
  static override stability = 'experimental' as const
  static override stateSchema = WebSearchStateSchema
  static override optionsSchema = WebSearchOptionsSchema
  static override description = 'Web search for assistants: metasearch through SearXNG (web, images, files, news) with an exact-phrase check, and the original behind a resized CDN image URL'
  static { Feature.register(this, 'webSearch') }

  static override tools = {
    webSearch: {
      description: 'Search the web (many engines at once). Results have title, url, snippet, the engines that found it and, for a query with "quoted" parts or a lone hash/id, `exact`: whether the result really contains them. Also answers suggestions and the engines that failed.',
      schema: z.object({
        query: z.string().min(1).describe('The search. "Quotes" for an exact string; site:host and filetype:ext work on most engines'),
        categories: z.array(z.enum(CATEGORIES)).optional().describe('general (default), images, videos, news, files, it, science, social media, map, music'),
        engines: z.array(z.string()).optional().describe('Only these engines: google, bing, duckduckgo, brave, startpage, qwant, mojeek, yandex, wikipedia, google images, bing images, duckduckgo images, ...'),
        timeRange: z.enum(TIME_RANGES).optional().describe('Only results from the last day, week, month or year'),
        page: z.number().int().min(1).max(10).optional().describe('Result page, from 1'),
        exactOnly: z.boolean().optional().describe('Keep only results that contain every quoted part. Default false: they are sorted first'),
        limit: z.number().int().min(1).max(100).optional().describe('Most results to give back. Default 30'),
      }),
    },
    imageUrlVariants: {
      description: 'The original file behind a resized or cropped CDN picture URL (Wix, Squarespace, WordPress, Shopify, Cloudinary, Blogger, Twitter, Tumblr, imgix-style query strings): the original URL, other sizes to try, the archive prefix that catches every copy, and the ids worth a quoted search. Writes nothing and fetches nothing.',
      schema: z.object({ url: z.string().min(1).describe('The picture URL as found') }),
    },
  }

  private async get(url: string, timeout = 30_000) {
    return fetch(url, { headers: { 'user-agent': this.options.userAgent, accept: '*/*' }, redirect: 'follow', signal: AbortSignal.timeout(timeout) })
  }

  /** The SearXNG to ask: the searxUrl option as given, else the searxng feature's, started when it does not answer. */
  async searx(): Promise<string> {
    if (this.options.searxUrl) return this.options.searxUrl
    return this.container.feature('searxng').ensure()
  }

  /**
   * Search the web through SearXNG. Quoted parts (or a lone hash or id) are checked against every
   * result, since engines drop quotes: matches come first and carry `exact: true`.
   *
   * @param args `query`, and `categories`, `engines`, `timeRange`, `page`, `exactOnly`, `limit` (default 30).
   * @returns `{ query, results: [{ title, url, snippet, engines, score, published, image, thumbnail, exact? }], dropped, answers, suggestions, corrections, unresponsive, terms }`.
   * @example
   * ```typescript
   * const web = container.feature('webSearch')
   * const { results } = await web.webSearch({ query: '"d53d1128145b4c1973ac300db475d83"' })
   * const pics = await web.webSearch({ query: 'old mill pond wix', categories: ['images'] })
   * ```
   */
  async webSearch(args: SearchQuery & { exactOnly?: boolean; limit?: number }) {
    const base = await this.searx()
    const url = searxUrl(base, args)
    let res: Response
    try {
      res = await this.get(url, 40_000)
    } catch (err: any) {
      throw new Error(`The search engine (SearXNG at ${base}) did not answer: ${describeFetchError(err, base)}. \`luca searxng start\` starts it, or set SEARXNG_URL.`)
    }
    if (!res.ok) throw new Error(`SearXNG answered ${res.status}${res.status === 403 ? ' (its JSON format is off: add json to search.formats)' : ''}`)
    return parseSearx(await res.json(), { query: args.query, exactOnly: args.exactOnly, limit: args.limit ?? 30 })
  }

  /**
   * The original file behind a resized CDN picture URL, the archive prefix catching every copy of
   * it, and the ids worth a quoted search. Pure: fetches nothing.
   *
   * @param args `url`.
   * @returns `{ given, original, variants, cdn, archivePrefix, searchTerms, notes }`.
   * @example
   * ```typescript
   * const v = container.feature('webSearch').imageUrlVariants({ url: 'https://static.wixstatic.com/media/323e69_d53d1128145b4c1973ac300db475d83~mv2.jpg/v1/fill/w_800,h_600,al_c/a.jpg' })
   * // v.original 'https://static.wixstatic.com/media/323e69_d53d1128145b4c1973ac300db475d83~mv2.jpg'
   * ```
   */
  imageUrlVariants(args: { url: string }) {
    return imageUrlVariants(args.url)
  }

  /**
   * Adds the web-search brief to the system prompt of an assistant that takes these tools.
   *
   * @param consumer The assistant taking the tools.
   * @example
   * ```typescript
   * assistant.use(container.feature('webSearch'))
   * ```
   */
  override setupToolsConsumer(consumer: any) {
    if (typeof consumer.addSystemPromptExtension === 'function') consumer.addSystemPromptExtension('webSearch', BRIEF)
  }
}

export default WebSearch
