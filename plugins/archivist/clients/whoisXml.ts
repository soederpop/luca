import { z } from 'zod'
import { Client, RestClient } from 'luca/client'
import { ClientStateSchema, ClientOptionsSchema } from 'luca'

declare module 'luca/client' {
  interface AvailableClients {
    whoisXml: typeof WhoisXml
  }
}

export const WhoisXmlStateSchema = ClientStateSchema.extend({
  requests: z.number().default(0).describe('Requests sent by this client'),
  lastDomain: z.string().nullable().default(null).describe('The last domain asked about'),
})
export type WhoisXmlState = z.infer<typeof WhoisXmlStateSchema>

export const WhoisXmlOptionsSchema = ClientOptionsSchema.extend({
  apiKey: z.string().optional().describe('WhoisXML API key. Defaults to the WHOISXML_API_KEY environment variable'),
  timeout: z.number().default(60_000).describe('Milliseconds before one request is given up'),
  // RestClient reads `cache` from the merged options, but only when this schema declares it.
  // An extended ClientOptionsSchema that omits the field strips it before RestClient sees it,
  // so every call re-spends credits. POST is included because reverse WHOIS is a POST.
  cache: z.union([
    z.boolean(),
    z.object({
      ttl: z.number().optional().describe('Seconds a cached response stays valid'),
      methods: z.array(z.string()).optional().describe('HTTP methods to cache, e.g. ["GET", "POST"]'),
      path: z.string().optional().describe('Directory for the cache; defaults under the OS cache dir'),
    }),
  ]).optional().describe('Disk-backed response cache. WHOIS ownership data changes slowly, so 7-30 days is reasonable. Only successful responses are cached; pass cache: false per request to force a fresh call'),
})
export type WhoisXmlOptions = z.infer<typeof WhoisXmlOptionsSchema>

/** Each WhoisXML product lives on its own host, so requests use absolute URLs. */
const HOSTS = {
  whois: 'https://www.whoisxmlapi.com/whoisserver/WhoisService',
  history: 'https://whois-history.whoisxmlapi.com/api/v1',
  reverse: 'https://reverse-whois.whoisxmlapi.com/api/v2',
  balance: 'https://user.whoisxmlapi.com/user-service/account-balance',
} as const

export type WhoisContact = {
  name?: string
  organization?: string
  email?: string
  telephone?: string
  street1?: string
  city?: string
  state?: string
  postalCode?: string
  country?: string
  countryCode?: string
  rawText?: string
}

export type WhoisOwner = {
  domain: string
  registrar: string | null
  createdDate: string | null
  updatedDate: string | null
  expiresDate: string | null
  nameServers: string[]
  registrant: WhoisContact | null
  administrative: WhoisContact | null
  technical: WhoisContact | null
  /** True when the registrant fields are a privacy proxy or "REDACTED" text, not a real owner. */
  redacted: boolean
}

export type HistoryQuery = {
  mode?: 'preview' | 'purchase'
  sinceDate?: string
  createdDateFrom?: string
  createdDateTo?: string
  updatedDateFrom?: string
  updatedDateTo?: string
  expiredDateFrom?: string
  expiredDateTo?: string
}

export type HistoricalOwner = {
  name: string | null
  organization: string | null
  email: string | null
  country: string | null
  registrar: string | null
  /** Earliest and latest record dates seen for this identity, as the API gave them */
  firstSeen: string | null
  lastSeen: string | null
  records: number
  /** True when no name, organization or email survived — the GDPR-era bucket */
  redacted: boolean
  /** Emails from this owner's registrant, admin and technical contacts, ready for reverse() */
  emails: string[]
}

export type DomainDump = {
  domain: string
  spent: Record<string, number>
  errors: Array<{ step: string; message: string; status?: number }>
  credits?: Array<{ product: string; credits: number }>
  owner?: WhoisOwner
  historyPreview?: { recordsCount: number; records?: any[] }
  history?: { recordsCount: number; records?: any[] }
  owners?: HistoricalOwner[]
  reverseCandidates?: string[]
  requests?: number
  [step: string]: any
}

export type ReverseQuery = {
  include: string[]
  exclude?: string[]
  searchType?: 'current' | 'historic'
  mode?: 'preview' | 'purchase'
  createdDateFrom?: string
  createdDateTo?: string
}

const REDACTION = /redact|privacy|proxy|withheld|not disclosed|data protected|gdpr|contact privacy|whoisguard|domains by proxy/i

/**
 * WhoisXML API: who owns a domain now (WHOIS), who owned it before (WHOIS History), and which
 * other domains share an owner, email or name (Reverse WHOIS). Also reads the account's
 * credit balance.
 *
 * **Credits.** Every `lookup` spends one WHOIS credit. `history` and `reverse` with
 * `mode: 'purchase'` spend credits from separate pools; `mode: 'preview'` (the default) only
 * counts records and is free. Preview first, then purchase.
 *
 * **Redaction.** Since GDPR most registrars hide the current registrant. `owner()` sets
 * `redacted: true` when it sees that; the real owner is then often in `history()`, from
 * records made before 2018.
 *
 * The key comes from the `apiKey` option or `WHOISXML_API_KEY`. HTTP and API errors throw an
 * Error with `status` and the API's message.
 *
 * @example
 * ```typescript
 * const whois = container.client('whoisXml')
 * const owner = await whois.owner('example.com')          // registrant, registrar, dates
 * const { recordsCount } = await whois.history('example.com')            // free preview
 * const { records } = await whois.history('example.com', { mode: 'purchase' })
 * const { domainsCount } = await whois.reverse({ include: ['jane@example.com'] })
 * await whois.download('example.com', { history: true })  // JSON files under ./whois/
 * ```
 *
 * @extends RestClient
 */
export class WhoisXml extends RestClient<WhoisXmlState, WhoisXmlOptions> {
  static override shortcut = 'clients.whoisXml' as const
  static override stability = 'experimental' as const
  static override stateSchema = WhoisXmlStateSchema
  static override optionsSchema = WhoisXmlOptionsSchema
  static override description = 'WhoisXML API: current domain ownership (WHOIS), past owners (WHOIS History), domains sharing an owner (Reverse WHOIS), and account credit balance'
  static { Client.register(this, 'whoisXml') }

  /** The API key in use. Throws when none is set, before any request goes out. */
  get apiKey(): string {
    const key = this.options.apiKey || process.env.WHOISXML_API_KEY
    if (!key) throw new Error('No WhoisXML API key. Set WHOISXML_API_KEY or pass { apiKey } to the client.')
    return key
  }

  private count(domain?: string) {
    this.state.set('requests', (this.state.get('requests') || 0) + 1)
    if (domain) this.state.set('lastDomain', domain)
  }

  /** The API sometimes answers 200 with an error body. Turn both shapes into one Error. */
  private check<T>(body: any, what: string): T {
    const msg = body?.ErrorMessage?.msg || body?.messages || (typeof body?.error === 'string' ? body.error : null)
    if (msg) {
      const err: any = new Error(`WhoisXML ${what}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`)
      err.code = body?.ErrorMessage?.errorCode || body?.code
      throw err
    }
    return body as T
  }

  private async call<T>(what: string, fn: () => Promise<any>): Promise<T> {
    try {
      return this.check<T>(await fn(), what)
    } catch (e: any) {
      if (e.message?.startsWith('WhoisXML')) throw e
      const body = e.data
      const detail = body?.ErrorMessage?.msg || body?.messages || body?.error || e.message
      const err: any = new Error(`WhoisXML ${what} failed${e.status ? ` (${e.status})` : ''}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
      err.status = e.status
      err.data = body
      throw err
    }
  }

  /**
   * The full current WHOIS record for a domain, as the API returns it (`WhoisRecord`).
   * Spends one WHOIS credit.
   *
   * @param domain - The domain, e.g. `example.com`
   * @param opts - `fresh: true` asks the API to query the registry live instead of its cache
   */
  async lookup(domain: string, opts: { fresh?: boolean } = {}): Promise<any> {
    this.count(domain)
    const body: any = await this.call('lookup', () => this.getOrThrow(HOSTS.whois, {
      apiKey: this.apiKey,
      domainName: domain,
      outputFormat: 'JSON',
      ...(opts.fresh ? { _hardRefresh: 1 } : {}),
    }, { timeout: this.options.timeout }))
    return body.WhoisRecord
  }

  /**
   * A flat ownership summary from `lookup`: registrant and contacts, registrar, dates, name
   * servers. Falls back to the registry's copy when the registrar's is empty.
   *
   * @param domain - The domain, e.g. `example.com`
   */
  async owner(domain: string): Promise<WhoisOwner> {
    return WhoisXml.summarize(domain, await this.lookup(domain))
  }

  /** Turn a raw `WhoisRecord` into a `WhoisOwner`. Pure, so it works on saved records too. */
  static summarize(domain: string, record: any): WhoisOwner {
    const r = record || {}
    const reg = r.registryData || {}
    // History records name the dates differently (createdDateISO8601) and carry contacts under
    // registrantContact/administrativeContact/technicalContact rather than registrant. Without
    // these fallbacks every historical record summarizes as redacted.
    const pick = (k: string) => r[k] || reg[k] || r[`${k}ISO8601`] || reg[`${k}ISO8601`] || null
    const contact = (k: string): WhoisContact | null => {
      const c = r[k] || reg[k] || r[`${k}Contact`] || reg[`${k}Contact`]
      if (!c) return null
      const { name, organization, email, telephone, street1, city, state, postalCode, country, countryCode, rawText } = c
      return { name, organization, email, telephone, street1, city, state, postalCode, country, countryCode, rawText }
    }
    const registrant = contact('registrant')
    const who = [registrant?.name, registrant?.organization, registrant?.email].filter(Boolean).join(' ')
    return {
      domain: r.domainName || domain,
      registrar: pick('registrarName'),
      createdDate: pick('createdDate'),
      updatedDate: pick('updatedDate'),
      expiresDate: pick('expiresDate'),
      nameServers: (r.nameServers || reg.nameServers)?.hostNames || [],
      registrant,
      administrative: contact('administrativeContact'),
      technical: contact('technicalContact'),
      redacted: !who || REDACTION.test(who),
    }
  }

  /**
   * Past WHOIS records for a domain. `mode: 'preview'` (default) is free and returns only
   * `{ recordsCount }`; `mode: 'purchase'` returns `{ recordsCount, records }` and spends
   * history credits.
   *
   * @param domain - The domain, e.g. `example.com`
   * @param query - Mode and optional date filters (YYYY-MM-DD)
   */
  async history(domain: string, query: HistoryQuery = {}): Promise<{ recordsCount: number; records?: any[] }> {
    this.count(domain)
    return this.call('history', () => this.getOrThrow(HOSTS.history, {
      apiKey: this.apiKey,
      domainName: domain,
      mode: query.mode || 'preview',
      outputFormat: 'JSON',
      ...Object.fromEntries(Object.entries(query).filter(([k, v]) => k !== 'mode' && v)),
    }, { timeout: this.options.timeout }))
  }

  /**
   * Domains whose WHOIS records contain the given terms (an email, a name, a company).
   * `mode: 'preview'` (default) is free and returns `{ domainsCount }`; `mode: 'purchase'`
   * returns `domainsList` and spends reverse-WHOIS credits.
   *
   * @param query - Terms to include and exclude, current or historic records, mode
   */
  async reverse(query: ReverseQuery): Promise<{ domainsCount: number; domainsList?: string[]; nextPageSearchAfter?: string | null }> {
    this.count()
    return this.call('reverse', () => this.postOrThrow(HOSTS.reverse, {
      apiKey: this.apiKey,
      searchType: query.searchType || 'current',
      mode: query.mode || 'preview',
      basicSearchTerms: { include: query.include, ...(query.exclude?.length ? { exclude: query.exclude } : {}) },
      ...(query.createdDateFrom ? { createdDateFrom: query.createdDateFrom } : {}),
      ...(query.createdDateTo ? { createdDateTo: query.createdDateTo } : {}),
    }, { timeout: this.options.timeout }))
  }

  /** Credits left on the account, one entry per product. Free. */
  async balance(): Promise<Array<{ product: string; credits: number }>> {
    const body: any = await this.call('balance', () => this.getOrThrow(HOSTS.balance, { apiKey: this.apiKey, output_format: 'JSON' }))
    return (body?.data || []).map((d: any) => ({ product: d.product?.name || String(d.product_id), credits: d.credits }))
  }

  /**
   * Collapse WHOIS history records into the distinct identities that held the domain, each with
   * the span it was seen and the emails to pivot on. Pure, so it works on saved records too.
   *
   * Records that differ only by date collapse into one entry keyed by email, then name, then
   * organization. Entries with no usable identity come back as a single `redacted` bucket.
   *
   * @param records - Records as returned by `history({ mode: 'purchase' })`
   * @returns One entry per distinct owner, oldest first, with `emails` for reverse lookups
   * @example
   * ```typescript
   * const whois = container.client('whoisXml')
   * const { records } = await whois.history('example.com', { mode: 'purchase' })
   * const owners = WhoisXml.owners(records)
   * console.log(owners[0].emails, owners[0].firstSeen, owners[0].lastSeen)
   * ```
   */
  static owners(records: any[]): HistoricalOwner[] {
    const byKey = new Map<string, HistoricalOwner>()
    for (const r of records || []) {
      const date = r.createdDateISO8601 || r.createdDateRaw || null
      const c = r.registrantContact || r.registrant || {}
      const name = c.name || null
      const organization = c.organization || null
      const email = c.email || null
      const who = [name, organization, email].filter(Boolean).join(' ')
      const isRedacted = !who || REDACTION.test(who)
      const key = isRedacted ? '::redacted' : String(email || who).toLowerCase()
      const prev = byKey.get(key)
      const entry: HistoricalOwner = prev || {
        name, organization, email, country: c.country || null, registrar: null,
        firstSeen: date, lastSeen: date, records: 0, redacted: isRedacted, emails: [],
      }
      if (isRedacted) entry.redacted = true
      if (!entry.name && name) entry.name = name
      if (!entry.organization && organization) entry.organization = organization
      if (!entry.email && email) entry.email = email
      if (!entry.registrar && r.registrarName) entry.registrar = r.registrarName
      if (date) {
        entry.firstSeen = !entry.firstSeen || date < entry.firstSeen ? date : entry.firstSeen
        entry.lastSeen = !entry.lastSeen || date > entry.lastSeen ? date : entry.lastSeen
      }
      entry.records++
      for (const e of [email, r.administrativeContact?.email, r.technicalContact?.email]) {
        if (e && !REDACTION.test(e) && !entry.emails.includes(e)) entry.emails.push(e)
      }
      byKey.set(key, entry)
    }
    return [...byKey.values()].sort((a, b) => String(a.firstSeen).localeCompare(String(b.firstSeen)))
  }

  /**
   * Everything this API can tell you about one domain in one call: current owner, historical
   * owners, and the emails to pivot on, cheapest step first. The free steps (balance, history
   * preview, reverse preview) run before any paid one, so you learn whether a purchase is worth
   * its credits before spending them. Nothing throws: a failed step is recorded in `errors`.
   *
   * @param domain - The domain, e.g. `example.com`
   * @param opts - `purchaseHistory` buys past records; `reverseOn` lists terms for free reverse previews
   * @returns Balance, owner, history preview, historical owners, reverse counts, and credits spent per step
   * @example
   * ```typescript
   * const whois = container.client('whoisXml')
   * const dump = await whois.dump('example.com')                      // free: no purchase, no owner call yet
   * if (dump.historyPreview.recordsCount > 0) {
   *   const full = await whois.dump('example.com', { purchaseHistory: true })
   *   console.log(full.owners)                                        // who held it, and when
   * }
   * ```
   */
  async dump(domain: string, opts: { purchaseHistory?: boolean; reverseOn?: string[] } = {}): Promise<DomainDump> {
    const report: DomainDump = { domain, spent: {}, errors: [] }
    const step = async (label: string, credits: number, fn: () => Promise<any>) => {
      try {
        ;(report as any)[label] = await fn()
        report.spent[label] = credits
      } catch (e: any) {
        report.errors.push({ step: label, message: e.message, status: e.status })
      }
    }
    await step('credits', 0, () => this.balance())
    await step('historyPreview', 0, () => this.history(domain))
    await step('owner', 1, () => this.owner(domain))
    if (opts.purchaseHistory) await step('history', 1, () => this.history(domain, { mode: 'purchase' }))
    if (report.history?.records?.length) report.owners = WhoisXml.owners(report.history.records)
    for (const term of opts.reverseOn || []) {
      await step('reverse:' + term, 0, () => this.reverse({ include: [term] }))
    }
    report.reverseCandidates = [...new Set((report.owners || []).flatMap((o) => o.emails))]
    report.requests = this.state.get('requests')
    report.domain = domain
    return report
  }

  /**
   * Save a domain's ownership data as JSON files: `<outDir>/<domain>/whois.json` (raw record),
   * `owner.json` (summary), and with `history: true`, `history.json` (purchased records, which
   * spends history credits).
   *
   * @param domain - The domain, e.g. `example.com`
   * @param opts - `outDir` (default `./whois`), `history` to also buy past records
   * @returns The paths written
   */
  async download(domain: string, opts: { outDir?: string; history?: boolean } = {}): Promise<string[]> {
    const { paths } = this.container as any
    const fs = this.container.feature('fs')
    const dir = paths.resolve(opts.outDir || 'whois', domain)
    await fs.mkdirp(dir)
    const record = await this.lookup(domain)
    const history = opts.history ? await this.history(domain, { mode: 'purchase' }) : null
    const files: Array<[string, any]> = [
      ['whois.json', record],
      ['owner.json', WhoisXml.summarize(domain, record)],
    ]
    if (history) files.push(['history.json', history], ['owners.json', WhoisXml.owners(history.records || [])])
    const written: string[] = []
    for (const [name, data] of files) {
      const path = paths.resolve(dir, name)
      await fs.writeFileAsync(path, JSON.stringify(data, null, 2))
      written.push(path)
    }
    return written
  }
}

export default WhoisXml
