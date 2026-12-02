import { z } from 'zod'
import { Client, RestClient } from 'luca/client'
import { ClientStateSchema, ClientOptionsSchema } from 'luca'
import {
  PACE, availableUrl, cdxPagesUrl, cdxUrl, claimSlot, clearStrikes, itemMetadataUrl, itemSearchUrl, parseAvailable,
  parseCdx, parseItem, parseItemSearch, rawUrl, strike,
  type Capture, type CdxQuery, type Lane, type LaneState,
} from '../lib/internet-archive.ts'

declare module 'luca/client' {
  interface AvailableClients {
    internetArchive: typeof InternetArchive
  }
}

export const InternetArchiveStateSchema = ClientStateSchema.extend({
  requests: z.number().default(0).describe('Requests sent by this client'),
  lastUrl: z.string().nullable().default(null).describe('The last URL asked for'),
})
export type InternetArchiveState = z.infer<typeof InternetArchiveStateSchema>

export const InternetArchiveOptionsSchema = ClientOptionsSchema.extend({
  userAgent: z.string().default('luca-internet-archive/1.0 (research client)').describe('The User-Agent sent. Generic on purpose'),
  retries: z.number().default(3).describe('Retries per request on 5xx and network errors. A 429 is never retried at once: the lane waits'),
  maxWait: z.number().default(20 * 60_000).describe('Most milliseconds one request waits for its slot (a lane backing off after 429s) before it gives up'),
  timeout: z.number().default(120_000).describe('Milliseconds before one request is given up. CDX over a big domain can take a minute'),
})
export type InternetArchiveOptions = z.infer<typeof InternetArchiveOptionsSchema>

/** The machine-wide pacing store: every process on this machine shares one IP, so they share one rate. */
const PACE_STORE = 'internet-archive-pace'

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export type RawCapture = { status: number; mimetype: string; bytes: Buffer; finalUrl: string; timestamp: string | null }

/**
 * The Internet Archive: the Wayback Machine's CDX index (every capture of a URL, path, host or
 * domain over a period), the availability API (the capture nearest a date), raw captures (the
 * bytes as crawled), and archive.org items (search, metadata, files). Rules are in
 * `lib/internet-archive.ts`.
 *
 * **Paced on purpose, across processes.** Each lane (cdx, fetch, items) has a least spacing
 * between request starts (`PACE`: CDX 24 a minute), claimed through a machine-scoped store, so
 * a bulk download and an assistant asking at the same time keep to one rate. A 429 stops the
 * lane for the server's Retry-After, else a doubling backoff from one minute; requests are
 * never retried straight into a 429 (that is how an IP gets blocked for longer). 5xx and
 * network errors back off and retry; any other 4xx fails at once with `status` set.
 *
 * @example
 * ```typescript
 * const ia = container.client('internetArchive')
 * const { captures, resumeKey } = await ia.captures({ url: 'example.com', matchType: 'domain', from: '2016', to: '2018', collapse: 'url', mimetypes: ['application/pdf'] })
 * const raw = await ia.raw(captures[0].timestamp, captures[0].url)    // the original bytes
 * const near = await ia.closest('example.com', '2016-06')
 * const items = await ia.searchItems({ query: 'grateful dead 1977', mediatype: 'etree' })
 * ```
 *
 * @extends RestClient
 */
export class InternetArchive extends RestClient<InternetArchiveState, InternetArchiveOptions> {
  static override shortcut = 'clients.internetArchive' as const
  static override stability = 'experimental' as const
  static override stateSchema = InternetArchiveStateSchema
  static override optionsSchema = InternetArchiveOptionsSchema
  static override description = 'The Internet Archive: Wayback CDX captures of a URL or domain over a period, the nearest capture, raw captured files, archive.org item search and metadata; paced across processes'
  static { Client.register(this, 'internetArchive') }

  private paceStore() {
    return this.container.store(PACE_STORE, { scope: 'machine', initial: { lanes: {} as Record<string, LaneState> } }) as any
  }

  /** Waits for this lane's next slot (shared by every process on the machine). */
  async slot(lane: Lane): Promise<void> {
    let at = 0
    await this.paceStore().update((s: any) => {
      s.lanes = s.lanes || {}
      const claim = claimSlot(s.lanes[lane], Date.now(), PACE[lane])
      s.lanes[lane] = claim.lane
      at = claim.at
    })
    const wait = at - Date.now()
    if (wait > this.options.maxWait) throw new Error(`The ${lane} lane is backing off after 429s for ${Math.round(wait / 60000)} more minutes. Try later.`)
    if (wait > 0) await sleep(wait)
  }

  /** When each lane is free again, and how many 429s in a row it took. */
  async pacing() {
    const { lanes = {} } = (await this.paceStore().read()) as any
    const now = Date.now()
    return Object.fromEntries(Object.keys(PACE).map((k) => {
      const l: LaneState | undefined = lanes[k]
      const backoff = l?.backoffUntil && l.backoffUntil > now ? Math.round((l.backoffUntil - now) / 1000) : 0
      return [k, { perMinute: Math.round(60000 / PACE[k as Lane]), backingOffSeconds: backoff, strikes: l?.strikes || 0 }]
    }))
  }

  private async onStrike(lane: Lane, retryAfter: number | null) {
    await this.paceStore().update((s: any) => {
      s.lanes = s.lanes || {}
      s.lanes[lane] = strike(s.lanes[lane], Date.now(), retryAfter)
    })
  }

  private async onSuccess(lane: Lane) {
    const { lanes = {} } = (await this.paceStore().read()) as any
    if (lanes[lane]?.strikes) await this.paceStore().update((s: any) => { s.lanes[lane] = clearStrikes(s.lanes[lane]) })
  }

  /**
   * One request through a lane. A 429 strikes the lane and is retried only after the backoff
   * (once; a second 429 throws). 5xx and network errors back off and retry. 404 resolves with
   * the response so callers can say "not archived".
   */
  async request(url: string, lane: Lane): Promise<Response> {
    let lastError = 'unknown error'
    let struck = 0
    let timeouts = 0
    for (let attempt = 0; attempt <= this.options.retries; attempt++) {
      await this.slot(lane)
      this.setState({ requests: (this.state.get('requests') || 0) + 1, lastUrl: url })
      try {
        const res = await fetch(url, { headers: { 'User-Agent': this.options.userAgent }, redirect: 'follow', signal: AbortSignal.timeout(this.options.timeout) })
        if (res.ok || res.status === 404) {
          await this.onSuccess(lane)
          return res
        }
        if (res.status === 429) {
          const ra = Number(res.headers.get('retry-after'))
          await this.onStrike(lane, Number.isFinite(ra) && ra > 0 ? ra : null)
          if (++struck > 1) throw Object.assign(new Error(`HTTP 429 from the Internet Archive twice in a row for ${url}. The ${lane} lane is backing off; try later.`), { status: 429 })
          lastError = 'HTTP 429'
          attempt--
          continue
        }
        if (res.status >= 500) {
          if (res.status === 504) {
            // The same slow query is slow again: retry once, then say what to change.
            lastError = 'HTTP 504 (the query took too long: narrow the dates, use a prefix, or list it by index page)'
            if (++timeouts > 1) break
          } else lastError = `HTTP ${res.status}${res.status === 503 ? ' (the archive says it is temporarily offline)' : ''}`
          if (attempt < this.options.retries) await sleep(5000 * 2 ** attempt)
          continue
        }
        throw Object.assign(new Error(`HTTP ${res.status} for ${url}`), { status: res.status })
      } catch (err: any) {
        if (err?.status) throw err
        lastError = err instanceof Error ? err.message : String(err)
        if (attempt < this.options.retries) await sleep(5000 * 2 ** attempt)
      }
    }
    throw new Error(`${lastError} for ${url}`)
  }

  /** One page of captures, and the key to the next page (null at the end). */
  async captures(q: CdxQuery): Promise<{ captures: Capture[]; resumeKey: string | null }> {
    const res = await this.request(cdxUrl(q), 'cdx')
    if (res.status === 404) return { captures: [], resumeKey: null }
    return parseCdx(await res.text())
  }

  /** How many CDX index pages a query spans: 0 is nothing archived; each page is up to ~150k captures before filters. */
  async indexPages(q: Pick<CdxQuery, 'url' | 'matchType' | 'from' | 'to'>): Promise<number> {
    const res = await this.request(cdxPagesUrl(q), 'cdx')
    const n = Number((await res.text()).trim())
    return Number.isFinite(n) ? n : 0
  }

  /** The capture nearest a date (the newest without one), or null when the URL was never archived. */
  async closest(url: string, timestamp?: string): Promise<Capture | null> {
    const res = await this.request(availableUrl(url, timestamp), 'fetch')
    return parseAvailable(await res.json().catch(() => null))
  }

  /**
   * The bytes of one capture as crawled. Wayback redirects to the nearest capture when the
   * timestamp is not exact; `timestamp` in the answer is the one served.
   */
  async raw(timestamp: string, url: string): Promise<RawCapture> {
    const res = await this.request(rawUrl(timestamp, url), 'fetch')
    const finalUrl = res.url || rawUrl(timestamp, url)
    const served = finalUrl.match(/\/web\/(\d{4,14})id_\//)?.[1] ?? null
    if (res.status === 404) return { status: 404, mimetype: '', bytes: Buffer.alloc(0), finalUrl, timestamp: served }
    const bytes = Buffer.from(await res.arrayBuffer())
    return { status: res.status, mimetype: (res.headers.get('content-type') || '').split(';')[0].trim(), bytes, finalUrl, timestamp: served }
  }

  /**
   * Streams one URL to a file (never held in memory: an item's video can be gigabytes). Answers
   * the status, the type, the size written and the URL served (for a capture, its timestamp).
   * A 404 writes nothing.
   */
  async save(url: string, lane: Lane, to: string): Promise<{ status: number; mimetype: string; bytes: number; finalUrl: string }> {
    const res = await this.request(url, lane)
    const finalUrl = res.url || url
    if (res.status === 404) return { status: 404, mimetype: '', bytes: 0, finalUrl }
    const fs = this.container.feature('fs')
    fs.mkdirp(to.replace(/\/[^/]*$/, ''))
    const part = `${to}.part`
    const bytes = await Bun.write(part, res)
    if (fs.exists(to)) await fs.rm(to)
    await fs.moveAsync(part, to)
    return { status: res.status, mimetype: (res.headers.get('content-type') || '').split(';')[0].trim(), bytes, finalUrl }
  }

  async searchItems(q: Parameters<typeof itemSearchUrl>[0]) {
    const res = await this.request(itemSearchUrl(q), 'items')
    return parseItemSearch(await res.json())
  }

  async item(identifier: string, opts: { files?: number } = {}) {
    const res = await this.request(itemMetadataUrl(identifier), 'items')
    return parseItem(await res.json().catch(() => null), opts)
  }

  /** Any archive.org file URL (an item's download link) as bytes, through the items lane. */
  async file(url: string): Promise<{ status: number; mimetype: string; bytes: Buffer }> {
    const res = await this.request(url, 'items')
    if (res.status === 404) return { status: 404, mimetype: '', bytes: Buffer.alloc(0) }
    return { status: res.status, mimetype: (res.headers.get('content-type') || '').split(';')[0].trim(), bytes: Buffer.from(await res.arrayBuffer()) }
  }
}

export default InternetArchive
