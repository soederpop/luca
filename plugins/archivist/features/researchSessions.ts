import { z } from 'zod'
import { Feature, FeatureStateSchema, FeatureOptionsSchema } from 'luca'
import { linesJson } from '../lib/research-sessions.ts'

declare module 'luca' {
  interface AvailableFeatures {
    researchSessions: typeof ResearchSessions
  }
}

export const ResearchSessionsStateSchema = FeatureStateSchema.extend({
  attached: z.number().default(0).describe('How many assistants record their searches through this feature in this process'),
})
export type ResearchSessionsState = z.infer<typeof ResearchSessionsStateSchema>

export const ResearchSessionsOptionsSchema = FeatureOptionsSchema.extend({
  root: z.string().default('media/internet-archive/sessions').describe('Folder, relative to the project, with one subfolder per session. Inside media/internet-archive so the assistant\'s file tools can read it'),
  inlineChars: z.number().default(12000).describe('A tool result longer than this is saved whole and the model gets only its start and a pointer, so one big listing cannot fill the context'),
  previewChars: z.number().default(3000).describe('How much of a cut result the model still sees'),
})
export type ResearchSessionsOptions = z.infer<typeof ResearchSessionsOptionsSchema>

export type SessionStatus = 'active' | 'paused' | 'done'

export type Session = {
  id: string
  title: string
  goal: string
  status: SessionStatus
  createdAt: string
  updatedAt: string
  /** Every conversation thread that worked on it, oldest first. */
  threads: string[]
  notes: { at: string; text: string }[]
  /** What is left to do, in the assistant's words. Replaced, not appended. */
  next: string
  /** waybackDownload run names started in this session. */
  runs: string[]
  searches: number
}

export type SearchRecord = {
  n: number
  at: string
  thread: string
  tool: string
  args: Record<string, any>
  chars: number
  /** Lengths of the top-level arrays of a JSON result, e.g. `{ captures: 500 }`. */
  items?: Record<string, number>
  more?: boolean
  cut?: boolean
  error?: string
}

/** Tools whose calls are not searches: the session tools, the file readers, memory. */
const NOT_SEARCHES = new Set([
  'startResearch', 'listResearch', 'researchStatus', 'resumeResearch', 'noteResearch', 'searchHistory', 'searchResult',
  'readFile', 'listDirectory', 'findFiles',
  'remember', 'recall', 'forget', 'forgetCategory', 'listCategories', 'consolidateMemory',
])

const SAFE = /[^a-z0-9-]+/g

/**
 * The latest user message of an assistant's conversation, to title a session it did not start
 * itself. Empty under the claude-code provider, whose tool process has no conversation; the
 * session is then named after the first tool call.
 */
const lastQuestion = (assistant: any): string => {
  const messages: any[] = assistant?.conversation?.messages || []
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.role !== 'user') continue
    if (typeof m.content === 'string') return m.content
    if (Array.isArray(m.content)) return m.content.map((p: any) => p?.text || '').join(' ').trim()
  }
  return ''
}

/** The current thread of an assistant, or '' for one with no thread. */
const threadOf = (assistant: any) => String(assistant?.currentThreadId || '')

/**
 * Research sessions for the archive searcher. A session is a folder on disk with the goal, notes,
 * what is left to do, every search the assistant ran (tool, arguments, size of the answer) and each
 * answer in full. Because it is on disk and not in the conversation, a new thread can list the
 * sessions, see how one is going and pick it up, and a conversation that was compacted can see what
 * it already did instead of starting over.
 *
 * `attach(assistant)` (called when an assistant `use()`s this feature) gives the assistant the
 * session tools and records every other tool call into its active session. When a result is longer
 * than `inlineChars`, the model gets the start of it and a pointer; `searchResult` reads the rest.
 *
 * Layout: `<root>/<id>/session.json`, `searches.jsonl` (one line per search), `results/<n>.txt`.
 *
 * @example
 * ```typescript
 * const sessions = container.feature('researchSessions')
 * const s = await sessions.start({ title: 'Acme PDFs 2003-2009', goal: 'Every PDF acme.com posted' })
 * await sessions.record(s.id, { tool: 'waybackSize', args: { url: 'acme.com' }, result: '{"pages":3}' })
 * const status = await sessions.status(s.id)
 * ```
 *
 * @extends Feature
 */
export class ResearchSessions extends Feature<ResearchSessionsState, ResearchSessionsOptions> {
  static override shortcut = 'features.researchSessions' as const
  static override stability = 'experimental' as const
  static override stateSchema = ResearchSessionsStateSchema
  static override optionsSchema = ResearchSessionsOptionsSchema
  static override description = 'Research sessions on disk: every search an assistant ran and its full result, so a new thread can check on the work or resume it'
  static { Feature.register(this, 'researchSessions') }

  /** Active session id per assistant. Not in state: assistants are not serializable. */
  private active = new WeakMap<any, string>()
  /** Writes per session, in order, so parallel tool calls cannot interleave session.json. */
  private queues = new Map<string, Promise<any>>()

  /** The container's fs feature. */
  get fs() {
    return this.container.feature('fs')
  }

  /** Absolute path of the sessions folder. */
  get root() {
    return this.container.paths.resolve(this.options.root)
  }

  private dir(id: string, ...parts: string[]) {
    return this.container.paths.resolve(this.root, String(id).toLowerCase().replace(SAFE, '-'), ...parts)
  }

  private serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(id) || Promise.resolve()).then(work, work)
    this.queues.set(id, next.catch(() => {}))
    return next
  }

  private async save(session: Session) {
    session.updatedAt = new Date().toISOString()
    await this.fs.writeFileAsync(this.dir(session.id, 'session.json'), JSON.stringify(session, null, 2))
    return session
  }

  // ─── Sessions ────────────────────────────────────────────────────────────

  /**
   * Start a session: a folder for the goal, the notes and every search.
   *
   * @param args `title` (short, it names the folder), `goal` (what the user asked for, in full) and `thread`.
   * @returns The new session.
   * @example
   * ```typescript
   * const s = await container.feature('researchSessions').start({ title: 'Acme PDFs', goal: 'Every PDF acme.com posted 2003-2009' })
   * console.log(s.id) // '2026-11-27-acme-pdfs'
   * ```
   */
  async start(args: { title: string; goal?: string; thread?: string }): Promise<Session> {
    const day = new Date().toISOString().slice(0, 10)
    const slug = String(args.title || 'research').toLowerCase().replace(SAFE, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'research'
    let id = `${day}-${slug}`
    for (let i = 2; await this.fs.existsAsync(this.dir(id)); i++) id = `${day}-${slug}-${i}`
    await this.fs.ensureDirAsync(this.dir(id, 'results'))
    const now = new Date().toISOString()
    const session: Session = {
      id, title: args.title, goal: args.goal || args.title, status: 'active', createdAt: now, updatedAt: now,
      threads: args.thread ? [args.thread] : [], notes: [], next: '', runs: [], searches: 0,
    }
    return this.save(session)
  }

  /**
   * Read one session.
   *
   * @param id A session id.
   * @returns The session, or null when there is none.
   * @example
   * ```typescript
   * const s = await container.feature('researchSessions').get('2026-11-27-acme-pdfs')
   * ```
   */
  async get(id: string): Promise<Session | null> {
    const file = this.dir(id, 'session.json')
    if (!(await this.fs.existsAsync(file))) return null
    return this.fs.readJsonAsync(file)
  }

  /**
   * Every session, newest activity first.
   *
   * @param args `status` to show only active, paused or done ones.
   * @returns `{ sessions: [{ id, title, goal, status, updatedAt, searches, runs, next }] }`.
   * @example
   * ```typescript
   * const { sessions } = await container.feature('researchSessions').list({ status: 'active' })
   * ```
   */
  async list(args: { status?: SessionStatus } = {}) {
    if (!(await this.fs.existsAsync(this.root))) return { sessions: [] }
    const ids = (await this.fs.readdirAsync(this.root)) as string[]
    const all = (await Promise.all(ids.map((id) => this.get(id).catch(() => null)))).filter(Boolean) as Session[]
    const sessions = all
      .filter((s) => !args.status || s.status === args.status)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(({ id, title, goal, status, updatedAt, searches, runs, next }) => ({ id, title, goal, status, updatedAt, searches, runs, next }))
    return { sessions }
  }

  /**
   * How a session is going: its goal, notes and what is left, the most recent searches, and the live
   * state of every download it started (from the internetArchive feature, when it is there).
   *
   * @param id A session id.
   * @param args `recent`: how many of the latest searches to show. Default 10.
   * @returns The session with `recentSearches`, `minutesSinceLastSearch` and `downloads`.
   * @example
   * ```typescript
   * const s = await container.feature('researchSessions').status('2026-11-27-acme-pdfs')
   * console.log(s.searches, s.downloads.map((d) => d.state))
   * ```
   */
  async status(id: string, args: { recent?: number } = {}) {
    const session = await this.get(id)
    if (!session) throw new Error(`No research session ${id}. listResearch shows them.`)
    const history = await this.history(id, { limit: args.recent ?? 10, newestFirst: true })
    const last = history.searches[0]
    const ia = this.container.features.available.includes('internetArchive') ? (this.container.feature('internetArchive' as any) as any) : null
    const downloads = ia
      ? await Promise.all(session.runs.map(async (run) => {
          try {
            const v = await ia.waybackRuns({ run })
            const { log, newest, ...brief } = v
            return brief
          } catch (e: any) { return { id: run, error: String(e?.message || e) } }
        }))
      : session.runs.map((run) => ({ id: run }))
    return {
      ...session,
      notes: session.notes.slice(-10),
      minutesSinceLastSearch: last ? Math.round((Date.now() - Date.parse(last.at)) / 60000) : null,
      recentSearches: history.searches,
      downloads,
      folder: this.container.paths.relative(this.container.cwd, this.dir(id)),
    }
  }

  /**
   * Add a finding to a session, replace what is left to do, or change its status.
   *
   * @param id A session id.
   * @param args `note` (appended), `next` (replaces the to-do), `status`, `title`, `goal`.
   * @returns The updated session.
   * @example
   * ```typescript
   * await container.feature('researchSessions').note(id, { note: '412 PDFs listed, 2003-2009', next: 'Download them' })
   * ```
   */
  async note(id: string, args: { note?: string; next?: string; status?: SessionStatus; title?: string; goal?: string }) {
    return this.serial(id, async () => {
      const session = await this.get(id)
      if (!session) throw new Error(`No research session ${id}`)
      if (args.note) session.notes.push({ at: new Date().toISOString(), text: args.note })
      if (args.next != null) session.next = args.next
      if (args.status) session.status = args.status
      if (args.title) session.title = args.title
      if (args.goal) session.goal = args.goal
      return this.save(session)
    })
  }

  // ─── Searches ────────────────────────────────────────────────────────────

  /**
   * Record one search into a session: a line in `searches.jsonl` and the full result in
   * `results/<n>.txt`. A `waybackDownload` call also adds its run to the session's downloads.
   *
   * @param id A session id.
   * @param call `tool`, `args`, `result` (the string the model got), `error`, `thread`.
   * @returns The search record, with its number `n`.
   * @example
   * ```typescript
   * const rec = await container.feature('researchSessions').record(id, { tool: 'waybackSize', args: { url: 'acme.com' }, result: '{"pages":3}' })
   * ```
   */
  async record(id: string, call: { tool: string; args?: any; result?: any; error?: any; thread?: string }): Promise<SearchRecord> {
    return this.serial(id, async () => {
      const session = await this.get(id)
      if (!session) throw new Error(`No research session ${id}`)
      const text = call.result == null ? '' : typeof call.result === 'string' ? call.result : JSON.stringify(call.result)
      let parsed: any = null
      try { parsed = JSON.parse(text) } catch { /* not JSON */ }

      session.searches += 1
      const rec: SearchRecord = { n: session.searches, at: new Date().toISOString(), thread: call.thread || '', tool: call.tool, args: call.args || {}, chars: text.length }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const items: Record<string, number> = {}
        for (const [k, v] of Object.entries(parsed)) if (Array.isArray(v)) items[k] = v.length
        if (Object.keys(items).length) rec.items = items
        if (typeof parsed.more === 'boolean') rec.more = parsed.more
      } else if (Array.isArray(parsed)) {
        rec.items = { items: parsed.length }
      }
      if (text.length > this.options.inlineChars) rec.cut = true
      if (call.error) rec.error = String(call.error?.message || call.error)

      const stored = parsed != null ? linesJson(parsed) : text
      await this.fs.ensureDirAsync(this.dir(id, 'results'))
      await this.fs.writeFileAsync(this.dir(id, 'results', `${String(rec.n).padStart(4, '0')}.txt`), stored)
      await this.fs.appendFileAsync(this.dir(id, 'searches.jsonl'), JSON.stringify(rec) + '\n')

      if (call.tool === 'waybackDownload' && parsed?.id && !session.runs.includes(parsed.id)) session.runs.push(parsed.id)
      if (call.thread && !session.threads.includes(call.thread)) session.threads.push(call.thread)
      await this.save(session)
      return rec
    })
  }

  /**
   * The searches of a session, oldest first, filtered by tool or by text in the arguments.
   *
   * @param id A session id.
   * @param args `tool`, `query` (text in the arguments), `offset`, `limit` (default 50), `newestFirst`.
   * @returns `{ total, shown, searches }`.
   * @example
   * ```typescript
   * const { searches } = await container.feature('researchSessions').history(id, { tool: 'waybackCaptures' })
   * ```
   */
  async history(id: string, args: { tool?: string; query?: string; offset?: number; limit?: number; newestFirst?: boolean } = {}) {
    const file = this.dir(id, 'searches.jsonl')
    if (!(await this.fs.existsAsync(file))) return { total: 0, shown: 0, searches: [] as SearchRecord[] }
    const text = String(await this.fs.readFileAsync(file))
    let all: SearchRecord[] = []
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try { all.push(JSON.parse(line)) } catch { /* a line cut by a crash */ }
    }
    if (args.tool) all = all.filter((s) => s.tool === args.tool)
    if (args.query) { const q = args.query.toLowerCase(); all = all.filter((s) => JSON.stringify(s.args).toLowerCase().includes(q)) }
    if (args.newestFirst) all.reverse()
    const offset = args.offset ?? 0
    const searches = all.slice(offset, offset + (args.limit ?? 50))
    return { total: all.length, shown: searches.length, searches }
  }

  /**
   * The saved result of one search, a slice at a time. `peek` gives only its size and shape;
   * `match` gives only the lines containing a regex (each item of a listing is stored on its own line).
   *
   * @param id A session id.
   * @param n The search number.
   * @param args `peek`, `match`, `offset` (characters), `maxChars` (default 8000).
   * @returns `{ n, tool, args, chars, items, text, offset, nextOffset }`, or the size alone for a peek.
   * @example
   * ```typescript
   * const sessions = container.feature('researchSessions')
   * await sessions.result(id, 3, { peek: true })                 // { chars: 412345, items: { captures: 2000 }, ... }
   * await sessions.result(id, 3, { match: '\\.pdf', maxChars: 4000 })
   * ```
   */
  async result(id: string, n: number, args: { peek?: boolean; match?: string; offset?: number; maxChars?: number } = {}) {
    const rec = (await this.history(id)).searches.find((s) => s.n === n)
    if (!rec) throw new Error(`Session ${id} has no search ${n}`)
    const file = this.dir(id, 'results', `${String(n).padStart(4, '0')}.txt`)
    const { thread, ...head } = rec
    if (!(await this.fs.existsAsync(file))) return { ...head, missing: true }
    const stored = String(await this.fs.readFileAsync(file))
    const out: Record<string, any> = { ...head, storedChars: stored.length, path: this.container.paths.relative(this.container.cwd, file) }
    if (args.peek) return out
    const max = args.maxChars ?? 8000
    let body = stored
    if (args.match) {
      const re = new RegExp(args.match, 'i')
      const lines = stored.split('\n').filter((l) => re.test(l))
      out.matchingLines = lines.length
      body = lines.join('\n')
    }
    const offset = args.offset ?? 0
    out.offset = offset
    out.text = body.slice(offset, offset + max)
    if (offset + max < body.length) out.nextOffset = offset + max
    return out
  }

  // ─── Assistants ──────────────────────────────────────────────────────────

  /** The session last started or resumed in this project, from any process. */
  private get pointerFile() {
    return this.container.paths.resolve(this.root, 'active.json')
  }

  private async setPointer(id: string) {
    await this.fs.ensureDirAsync(this.root)
    await this.fs.writeFileAsync(this.pointerFile, JSON.stringify({ session: id, at: new Date().toISOString() }))
  }

  /**
   * The session an assistant records into: the one it started or resumed, else the newest session
   * its current thread worked on, else the session last started or resumed in this project while it
   * is still active. Null when there is none.
   *
   * The last step is what makes it work under the claude-code provider: there the tools run in a
   * child process, with a fresh assistant per ask and no thread, so only the disk knows the session.
   * It also means two chats researching at once share it; the second startResearch takes over.
   *
   * @param assistant An assistant attached with `attach()`.
   * @returns A session id or null.
   * @example
   * ```typescript
   * const id = await container.feature('researchSessions').activeFor(assistant)
   * ```
   */
  async activeFor(assistant: any): Promise<string | null> {
    const id = this.active.get(assistant)
    if (id) return id
    const thread = threadOf(assistant)
    if (thread) {
      const { sessions } = await this.list()
      for (const s of sessions) {
        const full = await this.get(s.id)
        if (full?.threads.includes(thread)) { this.active.set(assistant, s.id); return s.id }
      }
    }
    if (!(await this.fs.existsAsync(this.pointerFile))) return null
    const pointer = await this.fs.readJsonAsync(this.pointerFile).catch(() => null)
    const s = pointer?.session ? await this.get(pointer.session) : null
    return s && s.status === 'active' ? s.id : null
  }

  /**
   * Give an assistant the session tools, and record each of its other tool calls into its active
   * session, starting one from the question when there is none. A result longer than `inlineChars`
   * reaches the model as its start and a pointer to `searchResult`. When the conversation is
   * compacted, the session's state goes back into the system prompt, so the assistant knows what it
   * already did. A second call on the same assistant does nothing.
   *
   * Called by `setupToolsConsumer`, so `assistant.use(container.feature('researchSessions'))` is enough.
   *
   * @param assistant A Luca assistant.
   * @returns The assistant.
   * @example
   * ```typescript
   * container.feature('researchSessions').attach(assistant)
   * ```
   */
  attach(assistant: any) {
    if (!assistant || assistant.__researchSessions) return assistant
    assistant.__researchSessions = true
    const self = this

    const activate = async (id: string) => {
      this.active.set(assistant, id)
      await this.setPointer(id)
      await this.refreshPrompt(assistant, id)
    }

    const tools: Record<string, { description: string; schema: z.ZodType; handler: (args: any) => Promise<any> }> = {
      startResearch: {
        description: 'Start a research session before the first search of a new task. Every search after this is saved in it, with its full result, so a later thread can check on it or pick it up. Not for a task that already has a session: resumeResearch that one.',
        schema: z.object({
          title: z.string().min(1).describe('A short name, a few words; it names the folder'),
          goal: z.string().optional().describe('What the user asked for, in full: scope, period, file types'),
        }),
        async handler({ title, goal }) {
          const s = await self.start({ title, goal, thread: threadOf(assistant) })
          await activate(s.id)
          return { started: s.id, folder: self.container.paths.relative(self.container.cwd, self.dir(s.id)) }
        },
      },
      listResearch: {
        description: 'List the research sessions, newest activity first: title, goal, status, how many searches, downloads and what is left. Use it first when the user asks how something is going, or to resume work, in a thread that has no session yet.',
        schema: z.object({ status: z.enum(['active', 'paused', 'done']).optional().describe('Only sessions with this status') }),
        handler: (args) => self.list(args),
      },
      researchStatus: {
        description: 'How a session is going: goal, notes, what is left, the latest searches (tool, arguments, size of the answer) and the live state of its downloads. Use it before searching again in a session, so nothing is done twice.',
        schema: z.object({
          session: z.string().optional().describe('A session id. Default: the active one'),
          recent: z.number().int().min(1).max(100).optional().describe('How many of the latest searches to show. Default 10'),
        }),
        async handler({ session, recent }) {
          const id = session || (await self.activeFor(assistant))
          if (!id) return { error: 'No active session. listResearch shows them.' }
          return self.status(id, { recent })
        },
      },
      resumeResearch: {
        description: 'Make a session the active one in this thread, so new searches are saved in it, and get its status. Use it when the user asks to continue, or when a session stopped part way (a download stopped, a thread ran out of room).',
        schema: z.object({ session: z.string().min(1).describe('The session id, from listResearch') }),
        async handler({ session }) {
          const s = await self.get(session)
          if (!s) return { error: `No research session ${session}. listResearch shows them.` }
          await self.note(session, { status: 'active' })
          const thread = threadOf(assistant)
          if (thread && !s.threads.includes(thread)) await self.serial(session, async () => { const x = (await self.get(session))!; x.threads.push(thread); return self.save(x) })
          await activate(session)
          return self.status(session)
        },
      },
      noteResearch: {
        description: 'Write to the active session what you found (note) and what is left to do (next). Do it after each step that matters, so a new thread can carry on from it. status "done" when the task is finished, "paused" when the user stops it.',
        schema: z.object({
          note: z.string().optional().describe('A finding, appended: counts, what stood out, what was not there'),
          next: z.string().optional().describe('What is left to do, in full. Replaces the last one'),
          status: z.enum(['active', 'paused', 'done']).optional().describe('The session status'),
          session: z.string().optional().describe('A session id. Default: the active one'),
        }),
        async handler({ session, ...rest }) {
          const id = session || (await self.activeFor(assistant))
          if (!id) return { error: 'No active session. startResearch first.' }
          const s = await self.note(id, rest)
          await self.refreshPrompt(assistant, id)
          return { session: s.id, status: s.status, notes: s.notes.length, next: s.next }
        },
      },
      searchHistory: {
        description: 'Every search of a session, oldest first: number, tool, arguments, size of the answer, item counts. Filter by tool or by text in the arguments, to check whether a query was already run.',
        schema: z.object({
          session: z.string().optional().describe('A session id. Default: the active one'),
          tool: z.string().optional().describe('Only this tool, e.g. waybackCaptures'),
          query: z.string().optional().describe('Only searches whose arguments contain this text, e.g. a domain'),
          offset: z.number().int().min(0).optional().describe('Skip this many'),
          limit: z.number().int().min(1).max(200).optional().describe('At most this many. Default 50'),
        }),
        async handler({ session, ...rest }) {
          const id = session || (await self.activeFor(assistant))
          if (!id) return { error: 'No active session. listResearch shows them.' }
          return self.history(id, rest)
        },
      },
      searchResult: {
        description: 'Read the saved result of one search, a slice at a time. peek: true gives only its size and item counts. match gives only the lines with a regex (one capture or item per line). Use it instead of running a search again.',
        schema: z.object({
          search: z.number().int().min(1).describe('The search number, from searchHistory or a cut result'),
          session: z.string().optional().describe('A session id. Default: the active one'),
          peek: z.boolean().optional().describe('Only the size and shape, no text'),
          match: z.string().optional().describe('A regex; only lines that contain it'),
          offset: z.number().int().min(0).optional().describe('Start at this character. A cut answer gives nextOffset'),
          maxChars: z.number().int().min(200).max(20000).optional().describe('Most characters. Default 8000'),
        }),
        async handler({ search, session, ...rest }) {
          const id = session || (await self.activeFor(assistant))
          if (!id) return { error: 'No active session. listResearch shows them.' }
          return self.result(id, search, rest)
        },
      },
    }
    for (const [name, t] of Object.entries(tools)) {
      assistant.addTool(name, t.handler, t.schema.describe(t.description))
    }

    assistant.intercept('afterToolCall', async (ctx: any, next: () => Promise<void>) => {
      await next()
      if (NOT_SEARCHES.has(ctx.name)) return
      try {
        let id = await this.activeFor(assistant)
        if (!id) {
          const a = ctx.args || {}
          const q = (lastQuestion(assistant) || [ctx.name, a.url || a.query || a.capture || a.identifier].filter(Boolean).join(' ')).replace(/\s+/g, ' ').trim()
          const s = await this.start({ title: q.slice(0, 60), goal: q.slice(0, 2000), thread: threadOf(assistant) })
          id = s.id
          await activate(id)
        }
        const rec = await this.record(id, { tool: ctx.name, args: ctx.args, result: ctx.result, error: ctx.error, thread: threadOf(assistant) })
        if (rec.cut && typeof ctx.result === 'string') {
          ctx.result = JSON.stringify({
            cut: true,
            session: id,
            search: rec.n,
            chars: rec.chars,
            items: rec.items,
            more: rec.more,
            note: `This answer is ${rec.chars} characters, too big to show whole. It is saved: searchResult({ search: ${rec.n} }) reads it a slice at a time, with match to pick lines. The start of it:`,
            start: String(ctx.result).slice(0, this.options.previewChars),
          })
        }
      } catch (e: any) {
        // A failed write must never cost the model its tool result.
        console.warn(`[researchSessions] could not record ${ctx.name}: ${e?.message || e}`)
      }
    })

    // A compaction replaces the early messages with a summary that may not say what was searched.
    assistant.conversation?.on?.('compactEnd', async () => {
      const id = await this.activeFor(assistant).catch(() => null)
      if (id) await this.refreshPrompt(assistant, id).catch(() => {})
    })

    this.state.set('attached', (this.state.get('attached') || 0) + 1)
    return assistant
  }

  /** The active session's state as a system prompt extension. */
  private async refreshPrompt(assistant: any, id: string) {
    if (typeof assistant?.addSystemPromptExtension !== 'function') return
    const s = await this.get(id)
    if (!s) return
    const { searches } = await this.history(id, { limit: 8, newestFirst: true })
    const lines = [
      '## Active research session',
      '',
      `\`${s.id}\`: ${s.title} (${s.status}, ${s.searches} searches so far${s.runs.length ? `, downloads: ${s.runs.join(', ')}` : ''}).`,
      `Goal: ${s.goal}`,
      s.next ? `Left to do: ${s.next}` : '',
      s.notes.length ? `Last note: ${s.notes[s.notes.length - 1]!.text}` : '',
      searches.length ? `Latest searches (newest first): ${searches.map((r) => `#${r.n} ${r.tool} ${JSON.stringify(r.args).slice(0, 120)}`).join('; ')}` : '',
      'If you do not remember these searches, your earlier messages were summarized: call researchStatus and searchHistory before searching again, and searchResult instead of repeating a search.',
    ]
    assistant.addSystemPromptExtension('researchSession', lines.filter(Boolean).join('\n'))
  }

  /**
   * `assistant.use(this)` attaches the session tools and the recorder to that assistant.
   *
   * @param consumer The helper that used this feature; only an assistant is attached.
   */
  override setupToolsConsumer(consumer: any) {
    if (typeof consumer?.addTool === 'function' && typeof consumer?.intercept === 'function') this.attach(consumer)
  }
}

export default ResearchSessions
