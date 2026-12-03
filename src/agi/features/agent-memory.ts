import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import { Feature } from '../feature.js'
import type { Helper } from '../../helper.js'

declare module 'luca/feature' {
  interface AvailableFeatures {
    memory: typeof Memory
  }
}

// --- Schemas ---

export const MemoryStateSchema = FeatureStateSchema.extend({
  dbReady: z.boolean().default(false).describe('Whether the SQLite database is initialized'),
  totalMemories: z.number().default(0).describe('Total memories across all categories'),
  epoch: z.number().default(1).describe('Current epoch for event grouping'),
})
export type MemoryState = z.infer<typeof MemoryStateSchema>

export const MemoryOptionsSchema = FeatureOptionsSchema.extend({
  dbPath: z.string().optional().describe('Path to SQLite database file. Defaults to .luca/agent-memory/<hash>.db in home dir'),
  embeddingModel: z.string().optional().describe('Embedding model to use. When omitted, defaults to text-embedding-3-large for the openai provider, or the provider default for local. Note: changing this for an existing memory database mixes vector dimensions and breaks similarity search — wipe and re-index to switch models'),
  embeddingProvider: z.enum(['local', 'openai']).optional().describe('Where to generate embeddings. "local" serves embedding-gemma via a resident llama-server (fully offline, run `luca setup --local-embeddings` once); "openai" hits an OpenAI-compatible endpoint. When omitted: "openai" if an api key or embedding endpoint is configured, otherwise "local" — so a keyless machine falls back to local embeddings instead of failing'),
  embeddingBaseURL: z.string().optional().describe('Override the OpenAI-compatible base URL for embeddings (Ollama, vLLM, LiteLLM, etc.). Falls back to the OPENAI_BASE_URL env var. Only used when embeddingProvider is "openai"'),
  embeddingApiKey: z.string().optional().describe('API key for the embedding endpoint. Falls back to the OPENAI_API_KEY env var. Only used when embeddingProvider is "openai"'),
  provider: z.any().optional().describe("Model provider preset id (e.g. a modelProviders preset like 'claude-code' or a registered local model) or inline provider config for the consolidation judge. consolidate() uses it when no judge or provider is passed to the call. Chat/judging only — embeddings are controlled by embeddingProvider"),
  model: z.string().optional().describe('Model for the consolidation judge conversation. Usually unnecessary when provider is set (the preset carries its own model)'),
  dormantAfterEpochs: z.number().optional().describe('Default decay horizon for consolidate(): never-used, never-confirmed episodic memories go dormant after this many unreviewed epochs (default 3; 0 disables decay)'),
  beliefReviewAfterEpochs: z.number().optional().describe('Default re-review horizon for consolidate(): a belief goes back to the judge once it has gone this many epochs without review, so a fact that was true when last reviewed can still be expired later (default 30; 0 disables re-review)'),
  namespace: z.string().default('default').describe('Namespace to isolate memory sets. Left at "default", an assistant that uses this feature gets its own namespace named after the assistant, so assistants never share memory by accident. Set it explicitly to share one memory set between assistants on purpose'),
  autoRecall: z.number().default(3).describe('When an assistant uses this feature, search memory with each user message and prepend up to this many relevant memories to it, so recall does not depend on the model choosing to call the recall tool. Each memory is injected at most once per assistant. 0 disables'),
  autoRecallMaxDistance: z.number().default(0.6).describe('Cosine distance (0 = identical) a memory must be within to be auto-recalled. Keeps unrelated memories out of small-talk turns. Tune per embedding model — local models tend to score unrelated text closer than openai ones'),
})
export type MemoryOptions = z.infer<typeof MemoryOptionsSchema>

export const MemoryEventsSchema = FeatureEventsSchema.extend({
  memoryCreated: z.tuple([z.object({ id: z.number(), category: z.string(), document: z.string() }).describe('The created memory')]).describe('Emitted when a memory is created'),
  memoryDeleted: z.tuple([z.object({ id: z.number(), category: z.string() }).describe('The deleted memory ref')]).describe('Emitted when a memory is deleted'),
  epochChanged: z.tuple([z.number().describe('New epoch value')]).describe('Emitted when the epoch changes'),
  dbInitialized: z.tuple([]).describe('Emitted when the database is ready'),
  legacyNamespaceFound: z.tuple([z.object({
    dbPath: z.string(),
    namespace: z.string(),
    legacyNamespace: z.string(),
    legacyRows: z.number(),
    pending: z.number(),
  }).describe('What was found')]).describe('Emitted when an assistant-scoped memory finds rows it cannot see under the old shared "assistant" namespace'),
})

/**
 * The namespace every manager-created assistant shared before assistants were
 * named after their folder (their name was the registry id, "assistant").
 */
export const LEGACY_ASSISTANT_NAMESPACE = 'assistant'

/** Row counts for one namespace in a memory database. */
export interface MemoryNamespaceSummary {
  namespace: string
  /** All rows, whatever their status. */
  memories: number
  /** Rows with status 'active'. */
  active: number
  /** The namespace's epoch, or null when it has no epochs row. */
  epoch: number | null
}

/** Whether a namespace is missing rows that still sit under the old shared namespace. */
export interface MemoryLegacyNamespaceStatus {
  dbPath: string
  namespace: string
  legacyNamespace: string
  /** Rows stored under the legacy namespace. */
  legacyRows: number
  /** Legacy rows that have not been copied to `namespace`. */
  pending: number
  /** True when someone ran the migration in "leave" mode for this database. */
  left: boolean
  /** True when the assistant is missing rows and nobody has decided to leave them. */
  needsMigration: boolean
}

export interface MemoryNamespaceMigrationOptions {
  /** Namespace to migrate from. Defaults to the old shared "assistant" namespace. */
  from?: string
  /** Target namespaces. Exactly one for 'rename', one or more for 'copy', none for 'leave'. */
  to?: string[]
  /**
   * 'rename' moves the rows to one namespace (a database only one assistant used).
   * 'copy' gives each target its own copy and keeps the originals.
   * 'leave' changes no rows and records the decision, which stops the warning.
   */
  mode: 'rename' | 'copy' | 'leave'
  /** Report what would change without writing anything. */
  dryRun?: boolean
}

export interface MemoryNamespaceMigrationReport {
  dbPath: string
  mode: 'rename' | 'copy' | 'leave'
  from: string
  dryRun: boolean
  /** Rows under `from` before this run. */
  sourceRows: number
  /** Per target: rows moved or copied by this run (or that would be, on a dry run). */
  targets: Array<{ namespace: string; rows: number; alreadyThere: number; epoch: number }>
  before: MemoryNamespaceSummary[]
  /** Same as `before` on a dry run. */
  after: MemoryNamespaceSummary[]
}

/** @internal One warning per database and namespace per process. */
const warnedLegacyNamespaces = new Set<string>()

// --- Types ---

/** @internal Columns selected for MemoryRecord hydration (everything but the embedding blob). */
const MEMORY_COLUMNS = 'id, category, document, metadata, created_at, updated_at, layer, status, superseded_by, confirmations, usage_count, last_used_at, derived_from, reviewed_epoch, valid_until'

/** @internal SQL filter for rows whose valid_until has not passed. Dates are UTC and valid_until is inclusive. */
const NOT_EXPIRED = "(valid_until IS NULL OR valid_until >= date('now'))"

/** @internal System prompt for the consolidation judge. Embeddings cluster rows that are about the same thing; this judge decides what the cluster means — the one job cosine similarity cannot do (it cannot see negation or which statement is current). */
const GARDENER_SYSTEM_PROMPT = [
  'You are a memory gardener. You review clusters of an AI assistant\'s memories that are about the same topic and decide how to consolidate them.',
  '',
  'Each memory has: id, layer ("episodic" = raw observation, "belief" = curated knowledge), text, created_at, confirmations, usage_count. Each cluster states today\'s date.',
  '',
  'Respond with ONLY a JSON object: {"actions": [...]}. Each action is one of:',
  '- {"type": "merge", "ids": [keepId, ...absorbedIds], "text": "optional improved canonical wording"} — the memories say the same thing. The first id is kept (and becomes a belief); the rest are absorbed into it as confirmations. Use this for duplicates and rephrasings, and for a single episodic observation worth keeping as a belief (ids with just one element).',
  '- {"type": "supersede", "ids": [winnerId, ...loserIds]} — the memories CONTRADICT each other. The winner is the statement that is currently true (usually the newest); the losers are outdated. Never merge contradictions.',
  '- {"type": "generalize", "ids": [...sourceIds], "text": "the general rule"} — several specific memories reveal a pattern worth stating once. Sources are kept; a new belief is added.',
  '- {"type": "expire", "ids": [...], "reason": "short note"} — before choosing "keep", compare every date and time word in the text to today\'s date. If the main point of a memory is a schedule, plan, deadline, or "as of" status and those dates are before today, expire it, even when it also holds other details. Expired memories stop being recalled.',
  '  Expire: today 2026-06-10, "As of 2026-05-01, the launch is set for 2026-05-15 and the page is not deployed yet."',
  '  Keep: "Project X was completed and paid on 2026-05-01" is a lasting fact. "User prefers dark mode", written a year ago, has no time in it. Age alone is NEVER a reason to expire.',
  '- {"type": "keep", "ids": [...]} — leave these alone (distinct facts that merely share a topic, a current belief, or a lone observation not worth promoting yet).',
  '',
  'Rules: be conservative — when unsure, keep. Watch for negation and corrections: "X" and "no longer X" are near-identical to a similarity metric but are contradictions to you. Only reference ids you were shown. Every id you were shown should appear in exactly one action.',
].join('\n')

export interface MemoryRecord {
  id: number
  category: string
  document: string
  metadata: Record<string, any>
  created_at: string
  updated_at: string
  /** 'episodic' rows are raw appended observations; 'belief' rows are curated knowledge. */
  layer: 'episodic' | 'belief'
  /** Only 'active' rows are returned by search/recall. Other statuses preserve history. */
  status: 'active' | 'superseded' | 'retracted' | 'dormant' | 'consolidated' | 'expired'
  /** When superseded, the id of the row that replaced this one. */
  superseded_by: number | null
  /** How many independent observations support this row. Merging duplicates sums them. */
  confirmations: number
  /** How many times search() has returned this row. */
  usage_count: number
  last_used_at: string | null
  /** Ids of the rows this row was distilled from during consolidation. */
  derived_from: number[]
  /** The epoch (sleep-cycle counter) this row was last reviewed in. */
  reviewed_epoch: number
  /** The last UTC date (YYYY-MM-DD, inclusive) this memory holds. Null means it has no known end. */
  valid_until: string | null
}

export interface MemorySearchResult extends MemoryRecord {
  distance: number
}

export interface MemoryConsolidateOptions {
  /** Restrict the pass to these categories (default: all categories in the namespace). */
  categories?: string[]
  /** Cosine similarity at or above which two rows join the same cluster for review (default 0.7 — loose on purpose, so corrections land next to the beliefs they contradict). */
  clusterThreshold?: number
  /** Move never-used, never-confirmed episodic rows to 'dormant' when they haven't been reviewed for this many epochs (default 3). Set to 0 to disable decay. */
  dormantAfterEpochs?: number
  /** Send a belief back to the judge once it has gone this many epochs without review (default 30). Set to 0 to disable re-review. */
  beliefReviewAfterEpochs?: number
  /** Report what would happen without changing anything. The epoch is not advanced. */
  dryRun?: boolean
  /** Override the LLM judge. Receives the cluster prompt, must return the model's raw text reply. Defaults to a conversation created at runtime. */
  judge?: (prompt: string) => Promise<string>
  /** Model for the default judge conversation. */
  model?: string
  /** Provider preset or config for the default judge conversation (e.g. 'claude-code'). */
  provider?: any
}

export interface MemoryConsolidateAction {
  type: 'merge' | 'supersede' | 'generalize' | 'expire' | 'keep'
  category: string
  ids: number[]
  text?: string
  reason?: string
}

export interface MemoryConsolidateReport {
  epoch: number
  categories: string[]
  rowsReviewed: number
  clusters: number
  merged: number
  superseded: number
  generalized: number
  dormant: number
  /** Rows expired this pass, by the judge or because their valid_until passed. */
  expired: number
  actions: MemoryConsolidateAction[]
  warnings: string[]
  dryRun: boolean
}

/**
 * Semantic memory storage and retrieval for AI agents.
 *
 * Provides categorized memory with embedding-based search, metadata filtering,
 * epoch tracking, and assistant tool integration. Built natively on Luca's
 * SQLite and semanticSearch features.
 *
 * @example
 * ```typescript
 * const mem = container.feature('memory')
 * await mem.create('user-prefs', 'Prefers dark mode', { source: 'onboarding' })
 * const results = await mem.search('user-prefs', 'UI preferences')
 * ```
 *
 * @example
 * ```typescript
 * // The registry id is 'memory'. Use `namespace` to keep one memory set apart from another.
 * // Embeddings need an OpenAI key or local embeddings (`luca setup --local-embeddings`).
 * const mem = container.feature('memory', { namespace: 'shop-demo' })
 * const row = await mem.create('facts', 'The shop opens at 9am on weekdays', { source: 'owner' })
 * // Every row (create, get, getAll, search) has these fields:
 * // { id: 1, category: 'facts', document: 'The shop opens at 9am on weekdays', metadata: { source: 'owner' },
 * //   created_at: '2026-01-05 09:00:00', updated_at: '2026-01-05 09:00:00', layer: 'belief', status: 'active',
 * //   superseded_by: null, confirmations: 1, usage_count: 0, last_used_at: null, derived_from: [],
 * //   reviewed_epoch: 0, valid_until: null }
 * // The text is in `document`, not `text` or `content`. search() rows also have `distance`.
 *
 * // Give the same memory to an assistant: it gets remember, recall, forget and more as tools.
 * const assistant = container.feature('assistant', { systemPrompt: 'You run a bicycle shop.' })
 * assistant.use(mem)
 * ```
 *
 * @extends Feature
 */
export class Memory extends Feature<MemoryState, MemoryOptions> {
  static override shortcut = 'features.memory' as const
  static override stability = 'stable' as const
  static override category = 'ai-assistants' as const
  static override stateSchema = MemoryStateSchema
  static override optionsSchema = MemoryOptionsSchema
  static override eventsSchema = MemoryEventsSchema

  static { Feature.register(this, 'memory') }

  // --- Tools for assistant integration via assistant.use(memory) ---

  static override tools: Record<string, { schema: z.ZodType; description?: string }> = {
    remember: {
      description: 'Store something in long-term memory, declaring WHY you are storing it. An observation is appended as-is (repeats are fine — they become confirmation strength). A correction supersedes an outdated memory by id. A confirmation strengthens an existing memory by id. Nothing is ever silently dropped.',
      schema: z.object({
        category: z.string().describe('A short, consistent label for grouping related memories. Use lowercase-kebab-case. Common categories: "facts" (things that are true about the user or world), "preferences" (how the user likes things done), "context" (project state, decisions, plans). When in doubt, use "facts". Always reuse existing categories — call listCategories first if unsure.'),
        text: z.string().describe('A single, self-contained statement of what to remember. Write it as a fact, not a conversation excerpt. Good: "User prefers dark mode". Bad: "The user said they like dark mode in our chat".'),
        intent: z.enum(['observation', 'correction', 'confirmation']).default('observation').describe('Why you are storing this. "observation": new information (the default). "correction": this CONTRADICTS or REPLACES a memory you recalled — pass its id as regarding, and the old memory is superseded. "confirmation": the user re-affirmed a memory you recalled — pass its id as regarding to strengthen it instead of duplicating it. Whenever the user changes their mind, updates a fact, or says something no longer holds, use correction — never store a contradiction as a plain observation.'),
        regarding: z.number().optional().describe('The id of the existing memory this corrects or confirms (ids are returned by recall). Required for confirmation; strongly recommended for correction — a correction without it returns candidate memories to pick from instead of storing.'),
        valid_until: z.string().optional().describe('The last date this stays true, as YYYY-MM-DD, for anything time-bound (a scheduled meeting, a deadline, a temporary state). After this date it stops being recalled. Omit it for facts with no known end.'),
        metadata: z.record(z.string(), z.string()).optional().describe('Optional key-value tags for filtering later (e.g. {"source": "onboarding", "confidence": "high"})'),
      }).describe('Store something in long-term memory, declaring WHY you are storing it. An observation is appended as-is (repeats are fine — they become confirmation strength). A correction supersedes an outdated memory by id. A confirmation strengthens an existing memory by id. Nothing is ever silently dropped.'),
    },
    recall: {
      description: 'Search long-term memory using natural language. Returns the most relevant memories with their ids and categories — keep both: they are how you correct, confirm, or forget a specific memory later. Call this BEFORE answering questions — you may already know something from a previous conversation.',
      schema: z.object({
        category: z.string().optional().describe('Restrict the search to one category. Omit it to search every category — the safe default, since a memory filed under an unexpected category is otherwise missed.'),
        query: z.string().describe('A natural-language description of what you are looking for. Phrase it as a question or topic, not keywords. Good: "what programming languages does the user prefer". Bad: "languages".'),
        n_results: z.number().default(5).describe('How many results to return. Use 3-5 for focused lookups, up to 10 for broad exploration.'),
      }).describe('Search long-term memory using natural language. Returns the most relevant memories with their ids and categories — keep both: they are how you correct, confirm, or forget a specific memory later. Call this BEFORE answering questions — you may already know something from a previous conversation.'),
    },
    forget: {
      description: 'Retract one specific memory by id (from recall) — it stops being recalled but stays in the audit trail. Use when the user says a specific thing is wrong or should be forgotten, but there is no replacement fact (if there IS a replacement, use remember with intent "correction" instead).',
      schema: z.object({
        category: z.string().describe('The category the memory belongs to.'),
        id: z.number().describe('The id of the memory to retract, as returned by recall.'),
        reason: z.string().optional().describe('Short note on why this was retracted (kept in the audit trail).'),
      }).describe('Retract one specific memory by id (from recall) — it stops being recalled but stays in the audit trail. Use when the user says a specific thing is wrong or should be forgotten, but there is no replacement fact (if there IS a replacement, use remember with intent "correction" instead).'),
    },
    forgetCategory: {
      description: 'Permanently delete ALL memories in a category. Use only when the user explicitly asks to forget everything about a topic. For a single wrong memory, use forget; for an outdated one with a replacement, use remember with intent "correction".',
      schema: z.object({
        category: z.string().describe('The category to wipe. This is irreversible — all memories in this category will be permanently deleted.'),
      }).describe('Permanently delete ALL memories in a category. Use only when the user explicitly asks to forget everything about a topic. For a single wrong memory, use forget; for an outdated one with a replacement, use remember with intent "correction".'),
    },
    listCategories: {
      description: 'List all memory categories and how many memories each contains. Call this at the start of a conversation to understand what you already know, and before recall if unsure which category to search.',
      schema: z.object({}).describe('List all memory categories and how many memories each contains. Call this at the start of a conversation to understand what you already know, and before recall if unsure which category to search.'),
    },
    consolidateMemory: {
      description: 'Run a maintenance pass over long-term memory: duplicates merge into confirmation strength, contradictions resolve in favor of the current fact, facts whose time has passed expire, and stale unused observations go dormant. Run it when memory feels cluttered or contradictory, or when the user asks you to tidy your memory. It is safe — nothing is deleted, and every change is auditable and reversible.',
      schema: z.object({
        category: z.string().optional().describe('Restrict the pass to one category. Omit to consolidate everything.'),
        dryRun: z.boolean().default(false).describe('Preview what would happen without changing anything.'),
      }).describe('Run a maintenance pass over long-term memory: duplicates merge into confirmation strength, contradictions resolve in favor of the current fact, facts whose time has passed expire, and stale unused observations go dormant. Run it when memory feels cluttered or contradictory, or when the user asks you to tidy your memory. It is safe — nothing is deleted, and every change is auditable and reversible.'),
    },
  }

  private _db: any = null
  private _searcher: any = null
  /** @internal Set on the instance an assistant was re-scoped to. */
  private _watchLegacyNamespace = false

  /** @internal */
  private get db() {
    if (!this._db) throw new Error('Memory not initialized. Call initDb() first.')
    return this._db
  }

  /**
   * @internal Resolve where embeddings come from when the caller didn't say.
   * Prefer openai only when it can actually work (a key or a custom endpoint
   * is configured); otherwise fall back to local embeddings rather than
   * defaulting to a backend that is guaranteed to fail on a keyless machine.
   */
  private get resolvedEmbeddingProvider(): 'local' | 'openai' {
    if (this.options.embeddingProvider) return this.options.embeddingProvider
    const openaiConfigured = Boolean(
      this.options.embeddingApiKey || this.options.embeddingBaseURL
      || process.env.OPENAI_API_KEY || process.env.OPENAI_BASE_URL
    )
    return openaiConfigured ? 'openai' : 'local'
  }

  /** @internal */
  private get searcher() {
    if (!this._searcher) {
      const embeddingProvider = this.resolvedEmbeddingProvider
      // Preserve the historical openai default (text-embedding-3-large) so
      // existing memory databases keep the same 3072-dim vectors. For the
      // local provider, leave the model undefined so semanticSearch resolves
      // its own local default (embedding-gemma) rather than an openai name.
      const embeddingModel = this.options.embeddingModel
        ?? (embeddingProvider === 'openai' ? 'text-embedding-3-large' : undefined)

      this._searcher = this.container.feature('semanticSearch', {
        embeddingModel,
        embeddingProvider,
        embeddingBaseURL: this.options.embeddingBaseURL,
        embeddingApiKey: this.options.embeddingApiKey,
      })
    }
    return this._searcher
  }

  /**
   * Where this memory set is stored. Defaults to a file named after the working
   * directory, which keeps separate projects and agentic loops from sharing
   * memory even when their assistants have the same name.
   */
  get dbPath(): string {
    if (this.options.dbPath) return this.options.dbPath
    const homedir = this.container.feature('os').homedir
    const cwdHash = this.container.utils.hashObject(this.container.cwd)
    return this.container.paths.join(homedir, '.luca', 'agent-memory', `${cwdHash}.db`)
  }

  /**
   * Initialize the SQLite database and create tables.
   * Called automatically on first use, but can be called explicitly.
   *
   * @example
   * ```typescript
   * const mem = container.feature('memory')
   * await mem.initDb()
   * ```
   */
  async initDb() {
    if (this.state.get('dbReady')) return

    const dbPath = this.dbPath
    const dir = dbPath.replace(/\/[^/]+$/, '')

    const fs = this.container.feature('fs')
    await fs.mkdirp(dir)

    this._db = this.container.feature('sqlite', { path: dbPath })

    await this.db.execute(`
      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        namespace TEXT NOT NULL DEFAULT 'default',
        category TEXT NOT NULL,
        document TEXT NOT NULL,
        metadata TEXT NOT NULL DEFAULT '{}',
        embedding BLOB,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `)

    await this.db.execute(`
      CREATE INDEX IF NOT EXISTS idx_memories_ns_cat ON memories(namespace, category)
    `)

    // Idempotent migration for databases created before the belief/episodic
    // split. Existing rows become active beliefs, so prior behavior holds.
    const existingColumns = new Set(
      ((await this.db.query('PRAGMA table_info(memories)')) as { name: string }[]).map(c => c.name)
    )
    const migrations: Array<[string, string]> = [
      ['layer', "ALTER TABLE memories ADD COLUMN layer TEXT NOT NULL DEFAULT 'belief'"],
      ['status', "ALTER TABLE memories ADD COLUMN status TEXT NOT NULL DEFAULT 'active'"],
      ['superseded_by', 'ALTER TABLE memories ADD COLUMN superseded_by INTEGER'],
      ['confirmations', 'ALTER TABLE memories ADD COLUMN confirmations INTEGER NOT NULL DEFAULT 1'],
      ['usage_count', 'ALTER TABLE memories ADD COLUMN usage_count INTEGER NOT NULL DEFAULT 0'],
      ['last_used_at', 'ALTER TABLE memories ADD COLUMN last_used_at TEXT'],
      ['derived_from', "ALTER TABLE memories ADD COLUMN derived_from TEXT NOT NULL DEFAULT '[]'"],
      ['reviewed_epoch', 'ALTER TABLE memories ADD COLUMN reviewed_epoch INTEGER NOT NULL DEFAULT 0'],
      ['valid_until', 'ALTER TABLE memories ADD COLUMN valid_until TEXT'],
    ]
    for (const [column, sql] of migrations) {
      if (!existingColumns.has(column)) await this.db.execute(sql)
    }

    await this.db.execute(`
      CREATE TABLE IF NOT EXISTS epochs (
        namespace TEXT NOT NULL,
        value INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (namespace)
      )
    `)

    const rows = await this.db.query(
      'SELECT value FROM epochs WHERE namespace = ?',
      [this.options.namespace]
    ) as { value: number }[]

    if (rows.length) {
      this.state.set('epoch', rows[0]!.value)
    } else {
      await this.db.execute('INSERT INTO epochs (namespace, value) VALUES (?, 1)', [this.options.namespace])
    }

    this.state.set('dbReady', true)
    this.emit('dbInitialized')

    if (this._watchLegacyNamespace) await this.warnIfLegacyNamespace()
  }

  /** @internal Ensure db is ready before any operation */
  private async ensureDb() {
    if (!this.state.get('dbReady')) await this.initDb()
  }

  // --- Tool handler methods (auto-wired by toTools via matching names) ---

  /**
   * Tool handler: store a memory with declared intent — observe, correct by id, or confirm by id.
   * It takes one args object and never throws for a bad id or date: read `stored` in the result.
   * From code, `create`, `observe`, `revise` and `confirm` do the same work and return the full row.
   *
   * @example
   * ```typescript
   * await mem.remember({ category: 'facts', text: 'Tube repair costs 12 dollars' })
   * // => { stored: true, id: 4, category: 'facts' }
   * await mem.remember({ category: 'facts', text: 'The shop opens at 10am on weekdays', intent: 'correction', regarding: 1 })
   * // => { stored: true, id: 5, category: 'facts', superseded: 1 }
   * await mem.remember({ category: 'preferences', text: 'Short replies', intent: 'confirmation', regarding: 3 })
   * // => { confirmed: true, id: 3, confirmations: 2 }
   * // A correction with no `regarding` stores nothing when similar memories exist:
   * // => { stored: false, reason: '...', candidates: [{ id, document, created_at }] }
   * ```
   */
  async remember(args: { category: string; text: string; intent?: 'observation' | 'correction' | 'confirmation'; regarding?: number; valid_until?: string; metadata?: Record<string, any> }) {
    const intent = args.intent ?? 'observation'
    const metadata = args.metadata || {}

    // An empty string counts as unset: strict tool schemas make models fill every field.
    const validUntil = args.valid_until ? this.parseValidUntil(args.valid_until) : undefined
    if (validUntil === null) {
      return { stored: false, reason: `valid_until must be a real date written as YYYY-MM-DD, got "${args.valid_until}"` }
    }
    if (validUntil && validUntil < this.today) {
      return { stored: false, reason: `valid_until ${validUntil} has already passed, so this would never be recalled. Use a later date, or omit it.` }
    }

    if (intent === 'correction') {
      if (args.regarding !== undefined) {
        const revised = await this.revise(args.category, args.regarding, args.text, metadata, { validUntil })
        if (revised) return { stored: true, id: revised.id, category: args.category, superseded: args.regarding }
        return { stored: false, reason: `No memory with id ${args.regarding} in ${args.category} — call recall to find the right id` }
      }
      // A correction must name what it corrects. Rather than storing a
      // contradiction next to the belief it contradicts, surface the likely
      // targets and let the model re-call with the id (or downgrade to an
      // observation if nothing matches).
      const candidates = await this.search(args.category, args.text, 3, { trackUsage: false })
      if (candidates.length) {
        return {
          stored: false,
          reason: 'A correction needs the id of the memory it replaces. If one of these candidates is the outdated memory, call remember again with regarding set to its id. If none match, use intent "observation".',
          candidates: candidates.map(c => ({ id: c.id, document: c.document, created_at: c.created_at })),
        }
      }
      const created = await this.observe(args.category, args.text, metadata, { validUntil })
      return { stored: true, id: created.id, category: args.category, note: 'Nothing to correct was found, so this was stored as a new observation' }
    }

    if (intent === 'confirmation' && args.regarding !== undefined) {
      const confirmed = await this.confirm(args.category, args.regarding)
      if (confirmed) return { confirmed: true, id: confirmed.id, confirmations: confirmed.confirmations }
      return { stored: false, reason: `No memory with id ${args.regarding} in ${args.category} — call recall to find the right id` }
    }

    // Plain observation (also: a confirmation without an id — a repeated
    // observation IS a confirmation once consolidation merges it).
    const created = await this.observe(args.category, args.text, metadata, { validUntil })
    return { stored: true, id: created.id, category: created.category }
  }

  /**
   * Tool handler: search memories by semantic similarity, across all categories unless one is given.
   * Returns a shorter row than `search()`, with `distance` rounded to 3 places (0 is identical).
   *
   * @example
   * ```typescript
   * const hits = await mem.recall({ query: 'when does the shop open', n_results: 2 })
   * // => [{ id: 5, category: 'facts', document: 'The shop opens at 10am on weekdays', metadata: {},
   * //       distance: 0.225, created_at: '2026-01-05 09:00:00', confirmations: 1, valid_until: null }, ...]
   * ```
   */
  async recall(args: { category?: string; query: string; n_results?: number }) {
    const results = await this.search(args.category || null, args.query, args.n_results ?? 5)
    return results.map(r => ({
      id: r.id,
      category: r.category,
      document: r.document,
      metadata: r.metadata,
      distance: Math.round(r.distance * 1000) / 1000,
      created_at: r.created_at,
      confirmations: r.confirmations,
      valid_until: r.valid_until,
    }))
  }

  /**
   * Tool handler: retract one memory by id. The row stays in the database with
   * status 'retracted' and is no longer returned by search or recall.
   *
   * @example
   * ```typescript
   * await mem.forget({ category: 'facts', id: 2, reason: 'not useful' })   // { retracted: true, id: 2 }
   * await mem.forget({ category: 'facts', id: 999 })
   * // => { retracted: false, reason: 'No memory with id 999 in facts' }
   * ```
   */
  async forget(args: { category: string; id: number; reason?: string }) {
    if (args.reason) {
      await this.update(args.category, args.id, { metadata: { retracted_reason: args.reason } })
    }
    const retracted = await this.retract(args.category, args.id)
    if (retracted) return { retracted: true, id: args.id }
    return { retracted: false, reason: `No memory with id ${args.id} in ${args.category}` }
  }

  /**
   * Tool handler: wipe all memories in a category. This deletes the rows for good.
   *
   * @example
   * ```typescript
   * await mem.forgetCategory({ category: 'preferences' })   // { deleted: 1, category: 'preferences' }
   * ```
   */
  async forgetCategory(args: { category: string }) {
    const deleted = await this.wipeCategory(args.category)
    return { deleted, category: args.category }
  }

  /**
   * Tool handler: run a consolidation pass (the assistant gardening its own memory).
   * Calls `consolidate()` and returns the counts without the per-cluster actions.
   *
   * @example
   * ```typescript
   * // (no-run) needs a model to judge the clusters
   * const report = await mem.consolidateMemory({ category: 'facts', dryRun: true })
   * // => { epoch, rowsReviewed, merged, superseded, generalized, dormant, expired, warnings: [], dryRun: true }
   * ```
   */
  async consolidateMemory(args: { category?: string; dryRun?: boolean } = {}) {
    const report = await this.consolidate({
      categories: args.category ? [args.category] : undefined,
      dryRun: args.dryRun ?? false,
    })
    // Trim the report for the model — counts and warnings, not every action.
    return {
      epoch: report.epoch,
      rowsReviewed: report.rowsReviewed,
      merged: report.merged,
      superseded: report.superseded,
      generalized: report.generalized,
      dormant: report.dormant,
      expired: report.expired,
      warnings: report.warnings,
      dryRun: report.dryRun,
    }
  }

  /**
   * Tool handler: list all categories with counts. The counts include rows that
   * are superseded or retracted, not only active ones.
   *
   * @example
   * ```typescript
   * await mem.listCategories()   // { categories: { facts: 4, preferences: 1 } }
   * ```
   */
  async listCategories() {
    const cats = await this.categories()
    const counts: Record<string, number> = {}
    for (const cat of cats) {
      counts[cat] = await this.count(cat)
    }
    return { categories: counts }
  }

  /**
   * When an assistant uses memory: scope it to that assistant, inject system
   * prompt guidance, and auto-recall relevant memories on every user message.
   *
   * Memory left on the 'default' namespace is re-scoped to the assistant's
   * name, so two assistants never read each other's memories by accident.
   * Pass an explicit namespace to share one memory set on purpose.
   */
  override setupToolsConsumer(consumer: Helper) {
    const assistant = consumer as any
    const ownerName = typeof assistant.name === 'string' ? assistant.name : undefined
    if (this.options.namespace === 'default' && ownerName && ownerName !== 'default') {
      // Hand the tools over to the scoped instance, which then runs this setup
      // itself. Remove ours first, so the swap is not reported as a name conflict.
      const scoped = this.container.feature('memory', { ...this.options, namespace: ownerName }) as Memory
      if (typeof assistant.removeTool === 'function') {
        for (const name of Object.keys(this.toTools().schemas)) assistant.removeTool(name)
      }
      // This assistant read and wrote the shared "assistant" namespace before
      // it was named after its folder. Say so on first use instead of starting
      // empty without a word.
      if (ownerName !== LEGACY_ASSISTANT_NAMESPACE) {
        scoped._watchLegacyNamespace = true
        if (scoped.state.get('dbReady')) void scoped.warnIfLegacyNamespace()
      }
      assistant.use(scoped)
      return
    }

    if (this.options.autoRecall > 0 && typeof assistant.intercept === 'function') {
      // Ids already shown to this assistant. The block lands in conversation
      // history, so re-injecting the same memory every turn only burns tokens.
      const injected = new Set<number>()
      assistant.intercept('beforeAsk', async (ctx: { question: string | any[] }, next: () => Promise<void>) => {
        if (typeof ctx.question === 'string' && ctx.question.trim()) {
          const block = await this.autoRecallBlock(ctx.question, injected)
          if (block) ctx.question = `${block}\n\n${ctx.question}`
        }
        await next()
      })
    }

    if (typeof assistant.addSystemPromptExtension === 'function') {
      assistant.addSystemPromptExtension('memory', [
        '## Long-Term Memory',
        '',
        'You have persistent memory that survives across conversations, and you are its gardener: you don\'t just store and retrieve, you keep it TRUE. Use it proactively:',
        '',
        '**Recalled automatically:** Memories relevant to each user message are prepended to it in a <recalled-memories> block, with their ids, categories, and the date each was written. Treat them as what you already know, and weigh older ones accordingly. The block only holds close matches, so still call `recall` when you need more.',
        '',
        '**Start of conversation:** Call `listCategories` to see what you already know. If categories exist, call `recall` with a broad query related to the user\'s first message. Do this before responding — context from prior sessions makes your answers dramatically better.',
        '',
        '**During conversation:** When the user shares facts about themselves, their preferences, decisions, or project context, call `remember` immediately. Don\'t wait — if it\'s worth noting, store it now. Over-remembering is safe: repeated observations become confirmation strength, nothing is silently dropped.',
        '',
        '**Before answering questions:** Call `recall` to check if you already have relevant knowledge. A user asking "what\'s my deploy target?" may have told you last week. Always check before saying "I don\'t know". Note the ids recall returns — they are how you correct or confirm specific memories.',
        '',
        '**When the user contradicts a memory:** This is the moment that matters most. If the user says something that conflicts with a memory you recalled ("actually I switched to...", "that\'s not true anymore", "we changed that"), do NOT store it as a plain observation — call `remember` with intent "correction" and regarding set to the outdated memory\'s id. The old memory is superseded and stops being recalled. Storing a contradiction as an observation leaves both versions active, and you will answer from stale beliefs later.',
        '',
        '**When the user re-affirms a memory:** Call `remember` with intent "confirmation" and the memory\'s id — ESPECIALLY when the memory already exists. Do not skip this because "I already know that": an unconfirmed memory decays and is trusted less, so re-affirmation is new information even when the text is not. Seeing a recalled memory proven true again = call confirmation, every time.',
        '',
        '**Time-bound facts:** When something only holds until a date (a scheduled meeting, a deadline, a temporary state), pass `valid_until` so it stops being recalled afterward.',
        '',
        '**Tending:** If recall returns memories that contradict each other, resolve it now — decide which is current (ask the user if unclear) and use correction/forget to fix it. If memory feels cluttered, run `consolidateMemory`.',
        '',
        '**Categories:** Use consistent, descriptive kebab-case categories. Prefer a few broad categories ("facts", "preferences", "context") over many narrow ones. Always reuse existing categories rather than creating similar new ones. `recall` searches every category unless you pass one.',
      ].join('\n'))
    }
  }

  /**
   * @internal Build the <recalled-memories> block for one user message, or
   * null when nothing new is close enough. Failures return null: a broken
   * embedder must never stop the assistant from answering.
   */
  private async autoRecallBlock(question: string, injected: Set<number>): Promise<string | null> {
    try {
      // trackUsage off: usage feeds decay, and it should mean the model went
      // looking for a memory, not that it happened to sit near a message.
      const results = await this.search(null, question, this.options.autoRecall, {
        maxDistance: this.options.autoRecallMaxDistance,
        trackUsage: false,
      })
      const fresh = results.filter(r => !injected.has(r.id))
      if (!fresh.length) return null
      for (const r of fresh) injected.add(r.id)
      const lines = fresh.map(r => {
        const until = r.valid_until ? `, valid until ${r.valid_until}` : ''
        return `- [id ${r.id}, ${r.category}, ${r.created_at.slice(0, 10)}${until}] ${r.document}`
      })
      return ['<recalled-memories>', ...lines, '</recalled-memories>'].join('\n')
    } catch {
      return null
    }
  }

  // --- Core CRUD ---

  /**
   * Create a new memory in the given category.
   *
   * @param {string} category - The category to store the memory in
   * @param {string} text - The text content of the memory
   * @param {Record<string, any>} metadata - Optional metadata key-value pairs
   * @param {object} options - Additional options
   * @param {string} options.validUntil - Last UTC date (YYYY-MM-DD, inclusive) this memory holds
   * @returns {Promise<MemoryRecord>} The created memory
   *
   * @example
   * ```typescript
   * const mem = container.feature('memory')
   * await mem.create('facts', 'The user lives in Austin', { confidence: 0.9 })
   * ```
   */
  async create(category: string, text: string, metadata: Record<string, any> = {}, options: { validUntil?: string } = {}): Promise<MemoryRecord> {
    return this._insert(category, text, metadata, { layer: 'belief', validUntil: options.validUntil })
  }

  /**
   * Append a raw observation to the episodic layer — no dedup, no judgment.
   * This is the cheap write path: repeated observations are welcome (they
   * become confirmation strength during consolidate()), and nothing is ever
   * silently dropped. Consolidation later distills these into beliefs.
   *
   * @param {string} category - The category to store the observation in
   * @param {string} text - What was observed
   * @param {Record<string, any>} metadata - Optional metadata (e.g. provenance)
   * @param {object} options - Additional options
   * @param {string} options.validUntil - Last UTC date (YYYY-MM-DD, inclusive) this memory holds
   * @returns {Promise<MemoryRecord>} The created episodic memory
   *
   * @example
   * ```typescript
   * const mem = container.feature('memory')
   * await mem.observe('facts', 'User said they moved to Denver', { source: 'chat' })
   * ```
   */
  async observe(category: string, text: string, metadata: Record<string, any> = {}, options: { validUntil?: string } = {}): Promise<MemoryRecord> {
    return this._insert(category, text, metadata, { layer: 'episodic', validUntil: options.validUntil })
  }

  /**
   * Replace a memory with a corrected statement. The old row is kept but
   * marked superseded (and excluded from search); the new row records what
   * it replaced. This is the honest alternative to deleting or overwriting —
   * the history of what was believed remains auditable.
   *
   * @param {string} category - The category the memory belongs to
   * @param {number} id - The id of the memory being corrected
   * @param {string} newText - The corrected statement
   * @param {Record<string, any>} metadata - Optional metadata for the new row
   * @param {object} options - Additional options
   * @param {string} options.validUntil - Last UTC date (YYYY-MM-DD, inclusive) the new row holds
   * @returns {Promise<MemoryRecord | null>} The new active memory, or null if the old id wasn't found
   *
   * @example
   * ```typescript
   * const mem = container.feature('memory')
   * await mem.revise('facts', 42, 'User now prefers claude-code over codex')
   * ```
   */
  async revise(category: string, id: number, newText: string, metadata: Record<string, any> = {}, options: { validUntil?: string } = {}): Promise<MemoryRecord | null> {
    await this.ensureDb()

    const existing = await this.get(category, id)
    if (!existing) return null

    const created = await this._insert(category, newText, metadata, {
      layer: 'belief',
      derivedFrom: [id],
      confirmations: existing.confirmations,
      validUntil: options.validUntil,
    })

    await this.db.execute(
      "UPDATE memories SET status = 'superseded', superseded_by = ?, updated_at = datetime('now') WHERE id = ? AND namespace = ?",
      [created.id, id, this.options.namespace]
    )

    return created
  }

  /**
   * Mark a memory as retracted — no longer believed, but kept for audit.
   * Retracted rows are excluded from search results.
   *
   * @param {string} category - The category the memory belongs to
   * @param {number} id - The memory id
   * @returns {Promise<boolean>} True if a row was retracted
   *
   * @example
   * ```typescript
   * await mem.retract('facts', 2)     // true
   * await mem.retract('facts', 999)   // false: no such row in this category
   * ```
   */
  async retract(category: string, id: number): Promise<boolean> {
    await this.ensureDb()

    const { changes } = await this.db.execute(
      "UPDATE memories SET status = 'retracted', updated_at = datetime('now') WHERE id = ? AND namespace = ? AND category = ?",
      [id, this.options.namespace, category]
    )
    return changes > 0
  }

  /**
   * Strengthen an existing memory: the same thing was observed again.
   * Increments confirmations instead of writing a duplicate row — repeated
   * observation is evidence, and this is how it accrues.
   *
   * @param {string} category - The category the memory belongs to
   * @param {number} id - The memory id
   * @returns {Promise<MemoryRecord | null>} The strengthened memory, or null if not found
   *
   * @example
   * ```typescript
   * const row = await mem.confirm('preferences', 3)
   * row?.confirmations   // 2. null when the id is not in that category
   * ```
   */
  async confirm(category: string, id: number): Promise<MemoryRecord | null> {
    await this.ensureDb()

    const { changes } = await this.db.execute(
      "UPDATE memories SET confirmations = confirmations + 1, updated_at = datetime('now') WHERE id = ? AND namespace = ? AND category = ?",
      [id, this.options.namespace, category]
    )
    if (!changes) return null
    return this.get(category, id)
  }

  /** @internal Today as a UTC YYYY-MM-DD string, the same clock SQLite's date('now') uses. */
  private get today(): string {
    return new Date().toISOString().slice(0, 10)
  }

  /** @internal Normalize a date to UTC YYYY-MM-DD, or null if it isn't a real ISO date. The round trip catches dates like 2026-02-31, which can roll over instead of failing. */
  private parseValidUntil(value: string): string | null {
    if (!/^\d{4}-\d{2}-\d{2}/.test(value)) return null
    const parsed = new Date(value)
    if (Number.isNaN(parsed.getTime())) return null
    const normalized = parsed.toISOString().slice(0, 10)
    if (value.length === 10 && normalized !== value) return null
    return normalized
  }

  /** @internal Shared insert used by create/observe/revise/consolidate. */
  private async _insert(
    category: string,
    text: string,
    metadata: Record<string, any>,
    opts: { layer?: 'episodic' | 'belief'; derivedFrom?: number[]; confirmations?: number; validUntil?: string } = {}
  ): Promise<MemoryRecord> {
    await this.ensureDb()

    const validUntil = opts.validUntil ? this.parseValidUntil(opts.validUntil) : null
    if (opts.validUntil && !validUntil) {
      throw new Error(`validUntil must be a real date written as YYYY-MM-DD, got "${opts.validUntil}"`)
    }

    const embedding = await this.embed(text)
    const embeddingBlob = this.float64ToBlob(embedding)
    const metaJson = JSON.stringify({ ...metadata, epoch: this.state.get('epoch') })

    const { lastInsertRowid } = await this.db.execute(
      'INSERT INTO memories (namespace, category, document, metadata, embedding, layer, confirmations, derived_from, reviewed_epoch, valid_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        this.options.namespace, category, text, metaJson, embeddingBlob,
        opts.layer ?? 'belief',
        opts.confirmations ?? 1,
        JSON.stringify(opts.derivedFrom ?? []),
        0, // reviewed_epoch: never reviewed — the next consolidate() pass judges it
        validUntil,
      ]
    )

    const id = Number(lastInsertRowid)
    const memory = await this.get(category, id)
    this.emit('memoryCreated', { id, category, document: text })
    return memory!
  }

  /**
   * Create a memory only if no sufficiently similar memory exists.
   *
   * @param {string} category - The category to store the memory in
   * @param {string} text - The text content of the memory
   * @param {Record<string, any>} metadata - Optional metadata
   * @param {number} similarityThreshold - Minimum cosine similarity to consider a duplicate (0-1, default 0.95)
   * @returns {Promise<MemoryRecord | null>} The created memory, or null if a similar one exists
   *
   * @example
   * ```typescript
   * const mem = container.feature('memory')
   * await mem.createUnique('facts', 'User prefers dark mode', {}, 0.9)
   * ```
   */
  async createUnique(category: string, text: string, metadata: Record<string, any> = {}, similarityThreshold = 0.95): Promise<MemoryRecord | null> {
    await this.ensureDb()

    const results = await this.search(category, text, 1, { trackUsage: false })
    if (results.length > 0 && (1 - results[0]!.distance) >= similarityThreshold) {
      return null
    }

    return this.create(category, text, metadata)
  }

  /**
   * Get a memory by ID.
   *
   * @param {string} category - The category the memory belongs to
   * @param {number} id - The memory ID
   * @returns {Promise<MemoryRecord | null>} The memory, or null if not found
   *
   * @example
   * ```typescript
   * const row = await mem.get('facts', 1)   // both the category and the id must match
   * // => { id: 1, category: 'facts', document: 'The shop opens at 9am on weekdays', status: 'superseded', superseded_by: 5, ... }
   * await mem.get('preferences', 1)         // null: the id exists, but in another category
   * ```
   */
  async get(category: string, id: number): Promise<MemoryRecord | null> {
    await this.ensureDb()

    const rows = await this.db.query(
      `SELECT ${MEMORY_COLUMNS} FROM memories WHERE namespace = ? AND category = ? AND id = ?`,
      [this.options.namespace, category, id]
    ) as any[]

    if (!rows.length) return null
    return this.rowToMemory(rows[0])
  }

  /**
   * Get all memories in a category, with optional metadata filtering.
   *
   * @param {string} category - The category to query
   * @param {object} options - Query options
   * @param {number} options.limit - Max results (default 20)
   * @param {string} options.sortOrder - 'asc' or 'desc' by created_at (default 'desc')
   * @param {Record<string, any>} options.filterMetadata - Filter by metadata key-value pairs
   * @returns {Promise<MemoryRecord[]>} Array of memories
   *
   * @example
   * ```typescript
   * const rows = await mem.getAll('facts', { limit: 50, sortOrder: 'asc' })
   * // => [{ id: 1, category: 'facts', document: 'The shop opens at 9am on weekdays', metadata: { source: 'owner' },
   * //       created_at: '2026-01-05 09:00:00', updated_at: '2026-01-05 09:00:00', layer: 'belief',
   * //       status: 'superseded', superseded_by: 5, confirmations: 1, usage_count: 0, last_used_at: null,
   * //       derived_from: [], reviewed_epoch: 0, valid_until: null }, ...]
   * // Rows of EVERY status come back (superseded, retracted, dormant...). Keep the live ones:
   * const live = rows.filter(row => row.status === 'active')
   * // The default limit is 20, and filterMetadata is applied after the limit.
   * const fromOwner = await mem.getAll('facts', { limit: 500, filterMetadata: { source: 'owner' } })
   * ```
   */
  async getAll(category: string, options: { limit?: number; sortOrder?: 'asc' | 'desc'; filterMetadata?: Record<string, any> } = {}): Promise<MemoryRecord[]> {
    await this.ensureDb()

    const { limit = 20, sortOrder = 'desc', filterMetadata } = options

    let rows = await this.db.query(
      `SELECT ${MEMORY_COLUMNS} FROM memories WHERE namespace = ? AND category = ? ORDER BY created_at ${sortOrder === 'asc' ? 'ASC' : 'DESC'} LIMIT ?`,
      [this.options.namespace, category, limit]
    ) as any[]

    if (filterMetadata) {
      rows = rows.filter((row: any) => {
        const meta = JSON.parse(row.metadata)
        return Object.entries(filterMetadata).every(([k, v]) => meta[k] === v)
      })
    }

    return rows.map((r: any) => this.rowToMemory(r))
  }

  /**
   * Update a memory's text and/or metadata.
   *
   * @param {string} category - The category the memory belongs to
   * @param {number} id - The memory ID
   * @param {object} updates - Fields to update
   * @param {string} updates.text - New text content (re-embeds automatically)
   * @param {Record<string, any>} updates.metadata - Metadata to merge
   * @returns {Promise<MemoryRecord | null>} The updated memory, or null if not found
   *
   * @example
   * ```typescript
   * const row = await mem.update('preferences', 3, { metadata: { checked: true } })
   * row?.metadata   // { checked: true }, merged into what was there
   * await mem.update('facts', 4, { text: 'Tube repair costs 15 dollars' })   // overwrites in place and re-embeds
   * // To keep the old statement for audit, use revise() instead.
   * ```
   */
  async update(category: string, id: number, updates: { text?: string; metadata?: Record<string, any> }): Promise<MemoryRecord | null> {
    await this.ensureDb()

    const existing = await this.get(category, id)
    if (!existing) return null

    const newText = updates.text ?? existing.document
    const newMeta = updates.metadata ? { ...existing.metadata, ...updates.metadata } : existing.metadata

    let embeddingBlob: Buffer | null = null
    if (updates.text) {
      const embedding = await this.embed(newText)
      embeddingBlob = this.float64ToBlob(embedding)
    }

    if (embeddingBlob) {
      await this.db.execute(
        "UPDATE memories SET document = ?, metadata = ?, embedding = ?, updated_at = datetime('now') WHERE id = ? AND namespace = ?",
        [newText, JSON.stringify(newMeta), embeddingBlob, id, this.options.namespace]
      )
    } else {
      await this.db.execute(
        "UPDATE memories SET document = ?, metadata = ?, updated_at = datetime('now') WHERE id = ? AND namespace = ?",
        [newText, JSON.stringify(newMeta), id, this.options.namespace]
      )
    }

    return this.get(category, id)
  }

  /**
   * Delete a specific memory.
   *
   * @param {string} category - The category
   * @param {number} id - The memory ID
   * @returns {Promise<boolean>} True if deleted
   *
   * @example
   * ```typescript
   * await mem.delete('facts', 4)   // true. The row is gone for good; retract() keeps it for audit.
   * await mem.delete('facts', 4)   // false
   * ```
   */
  async delete(category: string, id: number): Promise<boolean> {
    await this.ensureDb()

    const { changes } = await this.db.execute(
      'DELETE FROM memories WHERE namespace = ? AND category = ? AND id = ?',
      [this.options.namespace, category, id]
    )

    if (changes > 0) {
      this.emit('memoryDeleted', { id, category })
    }

    return changes > 0
  }

  /**
   * Delete all memories in a category.
   *
   * @param {string} category - The category to wipe
   * @returns {Promise<number>} Number of deleted memories
   *
   * @example
   * ```typescript
   * await mem.wipeCategory('preferences')   // 1
   * await mem.wipeCategory('no-such')       // 0
   * ```
   */
  async wipeCategory(category: string): Promise<number> {
    await this.ensureDb()

    const { changes } = await this.db.execute(
      'DELETE FROM memories WHERE namespace = ? AND category = ?',
      [this.options.namespace, category]
    )

    return changes
  }

  /**
   * Delete all memories across all categories in this namespace, and set the epoch back to 1.
   * Other namespaces in the same database file are not touched.
   *
   * @returns {Promise<number>} Number of deleted memories
   *
   * @example
   * ```typescript
   * const mem = container.feature('memory', { namespace: 'shop-demo' })
   * await mem.wipeAll()   // the number of rows deleted
   * mem.getEpoch()        // 1
   * ```
   */
  async wipeAll(): Promise<number> {
    await this.ensureDb()

    const { changes } = await this.db.execute(
      'DELETE FROM memories WHERE namespace = ?',
      [this.options.namespace]
    )

    await this.setEpoch(1)

    return changes
  }

  /**
   * Count memories in a category (or all categories if omitted).
   *
   * @param {string} category - Optional category to count
   * @returns {Promise<number>} The count, which includes rows that are no longer active
   *
   * @example
   * ```typescript
   * await mem.count()          // 5, every category in this namespace
   * await mem.count('facts')   // 4
   * ```
   */
  async count(category?: string): Promise<number> {
    await this.ensureDb()

    if (category) {
      const rows = await this.db.query(
        'SELECT COUNT(*) as cnt FROM memories WHERE namespace = ? AND category = ?',
        [this.options.namespace, category]
      ) as { cnt: number }[]
      return rows[0]!.cnt
    }

    const rows = await this.db.query(
      'SELECT COUNT(*) as cnt FROM memories WHERE namespace = ?',
      [this.options.namespace]
    ) as { cnt: number }[]
    return rows[0]!.cnt
  }

  /**
   * List all categories that have memories.
   *
   * @returns {Promise<string[]>} Array of category names
   *
   * @example
   * ```typescript
   * await mem.categories()   // ['facts', 'preferences']
   * ```
   */
  async categories(): Promise<string[]> {
    await this.ensureDb()

    const rows = await this.db.query(
      'SELECT DISTINCT category FROM memories WHERE namespace = ?',
      [this.options.namespace]
    ) as { category: string }[]

    return rows.map((r: { category: string }) => r.category)
  }

  /**
   * List every namespace stored in this database, not just the current one.
   *
   * @returns {Promise<string[]>} Namespace names, sorted
   *
   * @example
   * ```typescript
   * await mem.namespaces()   // ['shop-demo']. A namespace with no rows is not listed.
   * ```
   */
  async namespaces(): Promise<string[]> {
    await this.ensureDb()

    const rows = await this.db.query('SELECT DISTINCT namespace FROM memories ORDER BY namespace') as { namespace: string }[]
    return rows.map((r: { namespace: string }) => r.namespace)
  }

  // --- Namespace migration ---

  /** @internal */
  private async tableExists(name: string): Promise<boolean> {
    const rows = await this.db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name])
    return rows.length > 0
  }

  /**
   * Row counts and epoch for every namespace in this database.
   *
   * @returns {Promise<MemoryNamespaceSummary[]>} One entry per namespace, sorted by name
   *
   * @example
   * ```typescript
   * const mem = container.feature('memory')
   * console.table(await mem.namespaceSummary())
   * ```
   */
  async namespaceSummary(): Promise<MemoryNamespaceSummary[]> {
    await this.ensureDb()

    const counts = await this.db.query(
      "SELECT namespace, COUNT(*) AS memories, SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active FROM memories GROUP BY namespace"
    ) as { namespace: string; memories: number; active: number }[]
    const epochs = await this.db.query('SELECT namespace, value FROM epochs') as { namespace: string; value: number }[]

    const byName = new Map<string, MemoryNamespaceSummary>()
    for (const row of counts) {
      byName.set(row.namespace, { namespace: row.namespace, memories: Number(row.memories), active: Number(row.active), epoch: null })
    }
    for (const row of epochs) {
      const entry = byName.get(row.namespace) ?? { namespace: row.namespace, memories: 0, active: 0, epoch: null }
      entry.epoch = row.value
      byName.set(row.namespace, entry)
    }
    return [...byName.values()].sort((a, b) => a.namespace.localeCompare(b.namespace))
  }

  /**
   * Check whether this namespace is missing rows that still sit under the old
   * shared namespace. Before assistants were named after their folder, every
   * assistant in a working directory stored its memories under "assistant".
   *
   * @param {object} [options] - What to compare
   * @param {string} [options.namespace] - The namespace to check (default: this instance's)
   * @param {string} [options.legacyNamespace] - The old namespace to look under (default "assistant")
   * @returns {Promise<MemoryLegacyNamespaceStatus>} Counts, and whether a migration is still needed
   *
   * @example
   * ```typescript
   * const mem = container.feature('memory', { namespace: 'researcher' })
   * const status = await mem.legacyNamespaceStatus()
   * if (status.needsMigration) console.log(`${status.pending} memories are still under "assistant"`)
   * ```
   */
  async legacyNamespaceStatus(options: { namespace?: string; legacyNamespace?: string } = {}): Promise<MemoryLegacyNamespaceStatus> {
    await this.ensureDb()
    const namespace = options.namespace ?? this.options.namespace
    const legacyNamespace = options.legacyNamespace ?? LEGACY_ASSISTANT_NAMESPACE

    const countRows = async (sql: string, params: any[]) => Number(((await this.db.query(sql, params)) as { cnt: number }[])[0]?.cnt ?? 0)
    const legacyRows = await countRows('SELECT COUNT(*) AS cnt FROM memories WHERE namespace = ?', [legacyNamespace])

    let pending = Number(legacyRows)
    let left = false
    if (namespace === legacyNamespace) {
      pending = 0
    } else if (pending > 0 && await this.tableExists('namespace_migration_rows')) {
      pending = await countRows(
        'SELECT COUNT(*) AS cnt FROM memories WHERE namespace = ? AND id NOT IN (SELECT source_id FROM namespace_migration_rows WHERE target_namespace = ?)',
        [legacyNamespace, namespace]
      )
      const decisions = await this.db.query(
        "SELECT mode FROM namespace_migrations WHERE source_namespace = ? AND mode = 'leave'", [legacyNamespace]
      )
      left = decisions.length > 0
    }

    return {
      dbPath: this.dbPath,
      namespace,
      legacyNamespace,
      legacyRows: Number(legacyRows),
      pending,
      left,
      needsMigration: pending > 0 && !left,
    }
  }

  /**
   * @internal Print one warning per process when this namespace is missing
   * rows that sit under the old shared namespace. Never throws.
   */
  async warnIfLegacyNamespace(): Promise<MemoryLegacyNamespaceStatus | null> {
    try {
      const status = await this.legacyNamespaceStatus()
      if (!status.needsMigration) return status

      this.emit('legacyNamespaceFound', {
        dbPath: status.dbPath,
        namespace: status.namespace,
        legacyNamespace: status.legacyNamespace,
        legacyRows: status.legacyRows,
        pending: status.pending,
      })

      const key = `${status.dbPath}\n${status.namespace}`
      if (!warnedLegacyNamespaces.has(key) && !process.env.LUCA_MEMORY_NO_LEGACY_WARN) {
        warnedLegacyNamespaces.add(key)
        console.error(
          `[memory] Assistant "${status.namespace}" now has its own memory namespace, and ${status.pending} older ${status.pending === 1 ? 'memory is' : 'memories are'} still under the shared "${status.legacyNamespace}" namespace, where it cannot see them. `
          + `Nothing is lost. Run \`luca memory-namespaces\` in this folder to move, copy, or leave them. (${status.dbPath})`
        )
      }
      return status
    } catch {
      return null
    }
  }

  /**
   * Move or copy the memories stored under one namespace to others. Built for
   * the old shared "assistant" namespace: rows do not record which assistant
   * wrote them, so the caller picks who gets them.
   *
   * - `rename`: for a database only one assistant used. Rows move to the one target.
   * - `copy`: for a shared database. Each target gets its own copy; originals stay.
   * - `leave`: change no rows, record the decision so assistants stop warning.
   *
   * It never deletes a row, and running it again changes nothing: a rename has
   * nothing left to move, and a copy skips rows it already copied.
   *
   * @param {MemoryNamespaceMigrationOptions} options - Mode, targets, and dryRun
   * @returns {Promise<MemoryNamespaceMigrationReport>} Counts per namespace before and after, and rows per target
   *
   * @example
   * ```typescript
   * const mem = container.feature('memory')
   * const plan = await mem.migrateNamespace({ mode: 'copy', to: ['researcher', 'writer'], dryRun: true })
   * console.log(plan.targets)
   * ```
   */
  async migrateNamespace(options: MemoryNamespaceMigrationOptions): Promise<MemoryNamespaceMigrationReport> {
    await this.ensureDb()

    const from = options.from ?? LEGACY_ASSISTANT_NAMESPACE
    const mode = options.mode
    const dryRun = options.dryRun ?? false
    const to = [...new Set((options.to ?? []).map(t => String(t).trim()).filter(Boolean))]

    if (mode === 'rename' && to.length !== 1) throw new Error('rename needs exactly one target namespace')
    if (mode === 'copy' && to.length < 1) throw new Error('copy needs at least one target namespace')
    if (mode === 'leave' && to.length) throw new Error('leave takes no target namespace')
    if (to.includes(from)) throw new Error(`a target namespace cannot be the source namespace "${from}"`)

    const hasLedger = await this.tableExists('namespace_migration_rows')
    const count = async (sql: string, params: any[]) => Number(((await this.db.query(sql, params)) as { cnt: number }[])[0]!.cnt)

    const before = await this.namespaceSummary()
    const sourceRows = before.find(n => n.namespace === from)?.memories ?? 0
    const sourceEpoch = before.find(n => n.namespace === from)?.epoch ?? 1
    const epochFor = (namespace: string) => Math.max(sourceEpoch, before.find(n => n.namespace === namespace)?.epoch ?? 1)

    if (mode === 'rename' && hasLedger) {
      // Rows already copied to this target would land in it a second time.
      const copied = await count(
        'SELECT COUNT(*) AS cnt FROM namespace_migration_rows WHERE source_namespace = ? AND target_namespace = ?', [from, to[0]!]
      )
      if (copied > 0) throw new Error(`"${to[0]}" already holds ${copied} rows copied from "${from}". Renaming would duplicate them. Use copy again or leave.`)
    }

    const targets: MemoryNamespaceMigrationReport['targets'] = []
    for (const namespace of to) {
      const alreadyThere = before.find(n => n.namespace === namespace)?.memories ?? 0
      const rows = mode === 'rename' || !hasLedger
        ? sourceRows
        : await count(
          'SELECT COUNT(*) AS cnt FROM memories WHERE namespace = ? AND id NOT IN (SELECT source_id FROM namespace_migration_rows WHERE target_namespace = ?)',
          [from, namespace]
        )
      targets.push({ namespace, rows, alreadyThere, epoch: epochFor(namespace) })
    }

    const report: MemoryNamespaceMigrationReport = { dbPath: this.dbPath, mode, from, dryRun, sourceRows, targets, before, after: before }
    if (dryRun) return report

    await this.db.execute(`
      CREATE TABLE IF NOT EXISTS namespace_migration_rows (
        source_id INTEGER NOT NULL,
        source_namespace TEXT NOT NULL,
        target_namespace TEXT NOT NULL,
        target_id INTEGER NOT NULL,
        PRIMARY KEY (source_id, target_namespace)
      )
    `)
    await this.db.execute(`
      CREATE TABLE IF NOT EXISTS namespace_migrations (
        source_namespace TEXT NOT NULL,
        target_namespace TEXT NOT NULL,
        mode TEXT NOT NULL,
        rows INTEGER NOT NULL DEFAULT 0,
        at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (source_namespace, target_namespace, mode)
      )
    `)

    // bun:sqlite transactions are synchronous, so the work inside uses the raw handle.
    const raw = this.db.db
    const record = raw.prepare(
      "INSERT INTO namespace_migrations (source_namespace, target_namespace, mode, rows) VALUES (?, ?, ?, ?) "
      + "ON CONFLICT(source_namespace, target_namespace, mode) DO UPDATE SET rows = rows + excluded.rows, at = datetime('now')"
    )
    const raiseEpoch = raw.prepare(
      'INSERT INTO epochs (namespace, value) VALUES (?, ?) ON CONFLICT(namespace) DO UPDATE SET value = MAX(value, excluded.value)'
    )

    this.db.transaction(() => {
      if (mode === 'leave') {
        record.run(from, '*', 'leave', 0)
        return
      }

      for (const target of targets) {
        if (mode === 'rename') {
          const result = raw.prepare('UPDATE memories SET namespace = ? WHERE namespace = ?').run(target.namespace, from)
          target.rows = Number(result.changes)
        } else {
          const pending = raw.prepare(
            'SELECT * FROM memories WHERE namespace = ? AND id NOT IN (SELECT source_id FROM namespace_migration_rows WHERE target_namespace = ?) ORDER BY id'
          ).all(from, target.namespace) as Record<string, any>[]

          const ledger = raw.prepare(
            'INSERT INTO namespace_migration_rows (source_id, source_namespace, target_namespace, target_id) VALUES (?, ?, ?, ?)'
          )
          const newIds: number[] = []
          for (const row of pending) {
            const columns = Object.keys(row).filter(c => c !== 'id')
            const values = columns.map(c => c === 'namespace' ? target.namespace : row[c])
            const inserted = raw.prepare(
              `INSERT INTO memories (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
            ).run(...values)
            const newId = Number(inserted.lastInsertRowid)
            ledger.run(row.id, from, target.namespace, newId)
            newIds.push(newId)
          }

          // superseded_by and derived_from hold row ids. Point the copies at
          // each other, not back at the originals in the source namespace.
          const idMap = new Map<number, number>(
            (raw.prepare('SELECT source_id, target_id FROM namespace_migration_rows WHERE target_namespace = ?').all(target.namespace) as { source_id: number; target_id: number }[])
              .map(r => [r.source_id, r.target_id])
          )
          const fixRefs = raw.prepare('UPDATE memories SET superseded_by = ?, derived_from = ? WHERE id = ?')
          for (const newId of newIds) {
            const copy = raw.prepare('SELECT superseded_by, derived_from FROM memories WHERE id = ?').get(newId) as { superseded_by: number | null; derived_from: string }
            let derived: any[] = []
            try { derived = JSON.parse(copy.derived_from || '[]') } catch {}
            const superseded = copy.superseded_by == null ? null : (idMap.get(copy.superseded_by) ?? copy.superseded_by)
            const remapped = Array.isArray(derived) ? derived.map(id => idMap.get(Number(id)) ?? id) : derived
            fixRefs.run(superseded, JSON.stringify(remapped), newId)
          }
          target.rows = newIds.length
        }

        raiseEpoch.run(target.namespace, target.epoch)
        if (target.rows > 0) record.run(from, target.namespace, mode, target.rows)
      }
    })

    // This instance may be scoped to a namespace whose epoch just rose.
    const mine = targets.find(t => t.namespace === this.options.namespace)
    if (mine && mine.epoch > this.getEpoch()) this.state.set('epoch', mine.epoch)

    report.after = await this.namespaceSummary()
    return report
  }

  // --- Semantic Search ---

  /**
   * Search memories by semantic similarity.
   *
   * @param {string | null} category - The category to search in, or null to search every category in the namespace
   * @param {string} query - The search query (will be embedded)
   * @param {number} nResults - Maximum number of results (default 5)
   * @param {object} options - Additional search options
   * @param {number} options.maxDistance - Maximum cosine distance threshold (0-2, default none)
   * @param {Record<string, any>} options.filterMetadata - Filter by metadata key-value pairs
   * @param {boolean} options.includeInactive - Also return superseded/retracted/dormant/consolidated/expired rows and rows past their valid_until (default false)
   * @param {boolean} options.trackUsage - Bump usage_count/last_used_at on the returned rows (default true). Internal comparisons pass false so bookkeeping reads don't count as recalls
   * @returns {Promise<MemorySearchResult[]>} Memories sorted by similarity (closest first)
   *
   * @example
   * ```typescript
   * // Arguments are positional: category (or null for all), query, how many, options.
   * const hits = await mem.search('facts', 'opening hours', 2)
   * // => [{ id: 5, category: 'facts', document: 'The shop opens at 10am on weekdays', metadata: {},
   * //       status: 'active', layer: 'belief', confirmations: 1, usage_count: 1, ..., distance: 0.35 }, ...]
   * // `distance` is cosine distance: 0 is identical, smaller is closer. It is not a 0-1 score.
   * const everywhere = await mem.search(null, 'tire repair', 5, { maxDistance: 0.6 })
   * ```
   */
  async search(category: string | null, query: string, nResults = 5, options: { maxDistance?: number; filterMetadata?: Record<string, any>; includeInactive?: boolean; trackUsage?: boolean } = {}): Promise<MemorySearchResult[]> {
    await this.ensureDb()

    const queryEmbedding = await this.embed(query)

    const statusClause = options.includeInactive ? '' : ` AND status = 'active' AND ${NOT_EXPIRED}`
    const categoryClause = category ? ' AND category = ?' : ''
    const params = category ? [this.options.namespace, category] : [this.options.namespace]
    const rows = await this.db.query(
      `SELECT ${MEMORY_COLUMNS}, embedding FROM memories WHERE namespace = ?${categoryClause} AND embedding IS NOT NULL${statusClause}`,
      params
    ) as any[]

    let scored = rows.map((row: any) => {
      const stored = this.blobToFloat64(row.embedding)
      const distance = this.cosineDistance(queryEmbedding, stored)
      return { ...this.rowToMemory(row), distance }
    })

    if (options.filterMetadata) {
      scored = scored.filter((m: MemorySearchResult) =>
        Object.entries(options.filterMetadata!).every(([k, v]) => m.metadata[k] === v)
      )
    }

    if (options.maxDistance !== undefined) {
      scored = scored.filter((m: MemorySearchResult) => m.distance <= options.maxDistance!)
    }

    scored.sort((a: MemorySearchResult, b: MemorySearchResult) => a.distance - b.distance)

    const results = scored.slice(0, nResults)

    // Usage feeds the consolidation loop: recalled memories earn their keep,
    // never-recalled ones become decay candidates.
    if ((options.trackUsage ?? true) && results.length) {
      const ids = results.map(r => r.id)
      await this.db.execute(
        `UPDATE memories SET usage_count = usage_count + 1, last_used_at = datetime('now') WHERE id IN (${ids.map(() => '?').join(', ')})`,
        ids
      )
    }

    return results
  }

  // --- Epoch / Events ---

  /**
   * Get the current epoch value. Synchronous. The epoch counts finished consolidation passes and starts at 1.
   * @returns {number} The current epoch
   *
   * @example
   * ```typescript
   * mem.getEpoch()   // 1
   * ```
   */
  getEpoch(): number {
    return this.state.get('epoch') ?? 1
  }

  /**
   * Set the epoch to a specific value.
   * @param {number} value - The new epoch value
   *
   * @example
   * ```typescript
   * await mem.setEpoch(5)   // returns nothing
   * mem.getEpoch()          // 5
   * ```
   */
  async setEpoch(value: number) {
    await this.ensureDb()
    await this.db.execute('UPDATE epochs SET value = ? WHERE namespace = ?', [value, this.options.namespace])
    this.state.set('epoch', value)
    this.emit('epochChanged', value)
  }

  /**
   * Increment the epoch by 1.
   * @returns {Promise<number>} The new epoch value
   *
   * @example
   * ```typescript
   * await mem.incrementEpoch()   // 2
   * ```
   */
  async incrementEpoch(): Promise<number> {
    const next = this.getEpoch() + 1
    await this.setEpoch(next)
    return next
  }

  /**
   * Create a timestamped event memory in the 'events' category,
   * automatically tagged with the current epoch.
   *
   * @param {string} text - The event description
   * @param {Record<string, any>} metadata - Optional additional metadata
   * @returns {Promise<MemoryRecord>} The created event memory
   *
   * @example
   * ```typescript
   * const event = await mem.createEvent('Weekly report sent', { to: 'hello@example.com' })
   * event.category   // 'events'
   * event.metadata   // { to: 'hello@example.com', type: 'event', epoch: 5 }
   * ```
   */
  async createEvent(text: string, metadata: Record<string, any> = {}): Promise<MemoryRecord> {
    return this.create('events', text, { ...metadata, type: 'event', epoch: this.getEpoch() })
  }

  /**
   * Get events, optionally filtered by epoch.
   *
   * @param {object} options - Query options
   * @param {number} options.epoch - Filter to a specific epoch
   * @param {number} options.limit - Max results (default 10)
   * @returns {Promise<MemoryRecord[]>} Array of event memories
   *
   * @example
   * ```typescript
   * const recent = await mem.getEvents({ limit: 20 })                  // newest first
   * const thisEpoch = await mem.getEvents({ epoch: mem.getEpoch() })   // [] when none were made in this epoch
   * ```
   */
  async getEvents(options: { epoch?: number; limit?: number } = {}): Promise<MemoryRecord[]> {
    const filterMetadata = options.epoch !== undefined ? { type: 'event', epoch: options.epoch } : { type: 'event' }
    return this.getAll('events', { limit: options.limit ?? 10, filterMetadata })
  }

  // --- Consolidation (the sleep cycle) ---

  /**
   * Run a consolidation pass over this namespace — the memory's sleep cycle.
   *
   * Embedding similarity is used only to propose clusters of rows that are
   * about the same thing; an LLM judge (created at runtime, or injected via
   * options.judge) then decides what each cluster means: duplicates merge
   * into one belief with summed confirmations, contradictions resolve by
   * superseding the outdated row, patterns across observations become
   * generalized beliefs, memories whose time has passed expire, and everything
   * else is left alone. Rows past their valid_until expire without a judge
   * call. Old, never-used episodic rows decay to dormant. Nothing is ever deleted — every outcome
   * is a status change with an audit trail (superseded_by, derived_from),
   * so a wrong judgment is always reversible.
   *
   * Finishing a pass increments the epoch, so epoch counts sleep cycles and
   * reviewed_epoch records when each row was last considered.
   *
   * @param {MemoryConsolidateOptions} options - Pass configuration
   * @returns {Promise<MemoryConsolidateReport>} What happened, cluster by cluster
   *
   * @example
   * ```typescript
   * const mem = container.feature('memory', { namespace: 'my-assistant' })
   * const report = await mem.consolidate({ provider: 'claude-code' })
   * console.log(`epoch ${report.epoch}: merged ${report.merged}, superseded ${report.superseded}`)
   * ```
   */
  async consolidate(options: MemoryConsolidateOptions = {}): Promise<MemoryConsolidateReport> {
    await this.ensureDb()

    const clusterThreshold = options.clusterThreshold ?? 0.7
    const dormantAfterEpochs = options.dormantAfterEpochs ?? this.options.dormantAfterEpochs ?? 3
    const beliefReviewAfter = options.beliefReviewAfterEpochs ?? this.options.beliefReviewAfterEpochs ?? 30
    const dryRun = options.dryRun ?? false
    const epoch = this.getEpoch()
    // Judge backend: per-call options win, then the feature's own
    // provider/model options (so `container.feature('memory', { provider })`
    // makes every consolidation — including the consolidateMemory tool — use it).
    const judge = options.judge ?? this.defaultJudge({
      ...options,
      provider: options.provider ?? this.options.provider,
      model: options.model ?? this.options.model,
    })

    const categories = options.categories ?? await this.categories()
    const report: MemoryConsolidateReport = {
      epoch, categories, rowsReviewed: 0, clusters: 0,
      merged: 0, superseded: 0, generalized: 0, dormant: 0, expired: 0,
      actions: [], warnings: [], dryRun,
    }

    for (const category of categories) {
      const rows = await this.db.query(
        // ORDER BY id keeps clustering stable between passes, so skipping
        // already-reviewed clusters doesn't let reshuffled groupings slip by.
        `SELECT ${MEMORY_COLUMNS}, embedding FROM memories WHERE namespace = ? AND category = ? AND status = 'active' AND ${NOT_EXPIRED} AND embedding IS NOT NULL ORDER BY id`,
        [this.options.namespace, category]
      ) as any[]
      if (!rows.length) continue

      const records = rows.map((r: any) => ({ ...this.rowToMemory(r), vector: this.blobToFloat64(r.embedding) }))
      report.rowsReviewed += records.length

      const clusters = this.clusterBySimilarity(records, clusterThreshold, report.warnings)

      for (const cluster of clusters) {
        // Only clusters holding a row due for review cost a judge call. A row
        // is due if it has never been reviewed, or if it is a belief whose last
        // review is old enough that its time may have passed since. A kept
        // episodic row is NOT re-reviewed: it must earn usage or confirmations,
        // or decay will eventually claim it.
        const needsJudgment = cluster.some(m => m.reviewed_epoch === 0
          || (m.layer === 'belief' && beliefReviewAfter > 0 && m.reviewed_epoch <= epoch - beliefReviewAfter))
        if (!needsJudgment) continue

        report.clusters++
        let reply: string
        try {
          reply = await judge(this.clusterPrompt(category, cluster))
        } catch (error) {
          report.warnings.push(`judge failed for cluster [${cluster.map(m => m.id).join(', ')}] in ${category}: ${error}`)
          continue
        }

        const actions = this.parseJudgeReply(reply, cluster, category, report.warnings)
        for (const action of actions) {
          report.actions.push(action)
          if (!dryRun) await this.applyAction(action, epoch, report)
          else this.tallyAction(action, report)
        }
      }
    }

    if (dryRun) {
      const rows = await this.db.query(
        `SELECT COUNT(*) as cnt FROM memories WHERE namespace = ? AND status = 'active' AND NOT ${NOT_EXPIRED}`,
        [this.options.namespace]
      ) as { cnt: number }[]
      report.expired += rows[0]!.cnt
    } else {
      const settled = await this.settleConsolidation({ dormantAfterEpochs })
      report.dormant = settled.dormant
      report.expired += settled.expired
    }

    return report
  }

  /**
   * Apply one action from a consolidate() report, such as a dry run a person
   * has reviewed. Re-running consolidate() would ask the judge again and could
   * decide differently, so this applies exactly what was reviewed. An action is
   * refused if any of its rows is no longer active, because the plan is stale
   * for that row. Call settleConsolidation() once the whole plan is done.
   *
   * @param {MemoryConsolidateAction} action - The action to apply
   * @returns {Promise<{ applied: boolean; reason?: string }>} Whether it was applied, and why not if it wasn't
   *
   * @example
   * ```typescript
   * const mem = container.feature('memory', { namespace: 'my-assistant' })
   * const plan = await mem.consolidate({ dryRun: true })
   * for (const action of plan.actions) await mem.applyConsolidationAction(action)
   * await mem.settleConsolidation()
   * ```
   */
  async applyConsolidationAction(action: MemoryConsolidateAction): Promise<{ applied: boolean; reason?: string }> {
    await this.ensureDb()

    for (const id of action.ids) {
      const row = await this.get(action.category, id)
      if (!row) return { applied: false, reason: `memory ${id} no longer exists in ${action.category}` }
      if (row.status !== 'active') return { applied: false, reason: `memory ${id} is ${row.status}, not active` }
    }

    const report = { merged: 0, superseded: 0, generalized: 0, expired: 0 } as MemoryConsolidateReport
    await this.applyAction(action, this.getEpoch(), report)
    return { applied: true }
  }

  /**
   * Finish a consolidation pass: decay old unused observations, record rows past
   * their valid_until as expired, and advance the epoch. consolidate() calls
   * this itself. Call it directly after applying a plan with
   * applyConsolidationAction().
   *
   * @param {object} options - Settle options
   * @param {number} options.dormantAfterEpochs - Decay horizon (default: the feature option, then 3). 0 disables decay
   * @returns {Promise<{ epoch: number; dormant: number; expired: number }>} The new epoch and how many rows changed
   *
   * @example
   * ```typescript
   * await mem.settleConsolidation()   // { epoch: 6, dormant: 0, expired: 0 }. The epoch always goes up by 1.
   * ```
   */
  async settleConsolidation(options: { dormantAfterEpochs?: number } = {}): Promise<{ epoch: number; dormant: number; expired: number }> {
    await this.ensureDb()

    const dormantAfterEpochs = options.dormantAfterEpochs ?? this.options.dormantAfterEpochs ?? 3
    let dormant = 0
    if (dormantAfterEpochs > 0) {
      const { changes } = await this.db.execute(
        `UPDATE memories SET status = 'dormant', updated_at = datetime('now')
         WHERE namespace = ? AND status = 'active' AND layer = 'episodic'
           AND usage_count = 0 AND confirmations <= 1
           AND reviewed_epoch > 0 AND reviewed_epoch <= ?`,
        [this.options.namespace, this.getEpoch() - dormantAfterEpochs]
      )
      dormant = changes
    }

    // Past valid_until needs no judge. Search already hides these rows; this
    // records it, so the status matches what recall does.
    const { changes: expired } = await this.db.execute(
      `UPDATE memories SET status = 'expired', updated_at = datetime('now') WHERE namespace = ? AND status = 'active' AND NOT ${NOT_EXPIRED}`,
      [this.options.namespace]
    )

    const epoch = await this.incrementEpoch()
    return { epoch, dormant, expired }
  }

  /** @internal Build the default runtime judge: a fresh, zero-temperature conversation per cluster. */
  private defaultJudge(options: MemoryConsolidateOptions): (prompt: string) => Promise<string> {
    return async (prompt: string) => {
      const conversation = this.container.feature('conversation', {
        id: `memory-consolidate-${this.container.utils.uuid()}`,
        model: options.model,
        provider: options.provider,
        // Reasoning models spend this budget before they answer, and a reply cut
        // short is unparseable, which leaves the whole cluster unjudged.
        maxTokens: 6000,
        temperature: 0,
        history: [{ role: 'system', content: GARDENER_SYSTEM_PROMPT }],
      })
      return conversation.ask(prompt)
    }
  }

  /** @internal Greedy single-link clustering on stored embeddings. Similarity proposes, it never decides. */
  private clusterBySimilarity(
    records: Array<MemoryRecord & { vector: number[] }>,
    threshold: number,
    warnings: string[]
  ): Array<Array<MemoryRecord & { vector: number[] }>> {
    const clusters: Array<Array<MemoryRecord & { vector: number[] }>> = []

    for (const record of records) {
      let placed = false
      for (const cluster of clusters) {
        try {
          const similarity = 1 - this.cosineDistance(record.vector, cluster[0]!.vector)
          if (similarity >= threshold) {
            cluster.push(record)
            placed = true
            break
          }
        } catch {
          // Dimension mismatch (embedding model changed mid-database). Leave
          // the row unclustered rather than failing the whole pass.
          warnings.push(`memory ${record.id} has a different embedding dimension — run reembedAll()`)
          placed = true
          break
        }
      }
      if (!placed) clusters.push([record])
    }

    return clusters
  }

  /** @internal Render one cluster as a judgment prompt. */
  private clusterPrompt(category: string, cluster: Array<MemoryRecord & { vector: number[] }>): string {
    const rows = cluster.map(m => JSON.stringify({
      id: m.id,
      layer: m.layer,
      text: m.document,
      created_at: m.created_at,
      confirmations: m.confirmations,
      usage_count: m.usage_count,
      valid_until: m.valid_until ?? undefined,
    }))
    return `Today: ${this.today}\nCategory: ${category}\nMemories:\n${rows.join('\n')}\n\nRespond with the JSON verdict.`
  }

  /** @internal Extract and validate the judge's JSON actions. Anything malformed is skipped with a warning — the conservative failure mode is to change nothing. */
  private parseJudgeReply(reply: string, cluster: MemoryRecord[], category: string, warnings: string[]): MemoryConsolidateAction[] {
    const clusterIds = new Set(cluster.map(m => m.id))
    const match = reply.match(/\{[\s\S]*\}/)
    if (!match) {
      warnings.push(`judge reply had no JSON for cluster [${[...clusterIds].join(', ')}]`)
      return []
    }

    let parsed: any
    try {
      parsed = JSON.parse(match[0])
    } catch {
      warnings.push(`judge reply was not valid JSON for cluster [${[...clusterIds].join(', ')}]`)
      return []
    }

    const actions: MemoryConsolidateAction[] = []
    for (const raw of Array.isArray(parsed?.actions) ? parsed.actions : []) {
      const type = raw?.type
      const ids = Array.isArray(raw?.ids) ? raw.ids.filter((id: any) => Number.isInteger(id)) : []
      if (!['merge', 'supersede', 'generalize', 'expire', 'keep'].includes(type)) {
        warnings.push(`judge proposed unknown action type "${type}"`)
        continue
      }
      if (!ids.length || !ids.every((id: number) => clusterIds.has(id))) {
        warnings.push(`judge action "${type}" referenced ids outside the cluster — skipped`)
        continue
      }
      actions.push({
        type, category, ids,
        text: typeof raw.text === 'string' ? raw.text : undefined,
        reason: typeof raw.reason === 'string' ? raw.reason : undefined,
      })
    }
    return actions
  }

  /** @internal Count an action into the report without applying it (dry run). */
  private tallyAction(action: MemoryConsolidateAction, report: MemoryConsolidateReport) {
    if (action.type === 'merge') report.merged++
    if (action.type === 'supersede') report.superseded++
    if (action.type === 'generalize') report.generalized++
    if (action.type === 'expire') report.expired += action.ids.length
  }

  /** @internal Apply one judged action. All outcomes are status changes plus audit links — never deletion. */
  private async applyAction(action: MemoryConsolidateAction, epoch: number, report: MemoryConsolidateReport) {
    const { category, ids, text } = action
    const ns = this.options.namespace

    if (action.type === 'keep') {
      await this.stampReviewed(ids, epoch)
      return
    }

    if (action.type === 'expire') {
      for (const id of ids) {
        if (action.reason) await this.update(category, id, { metadata: { expired_reason: action.reason } })
        await this.db.execute(
          "UPDATE memories SET status = 'expired', reviewed_epoch = ?, updated_at = datetime('now') WHERE id = ? AND namespace = ?",
          [epoch, id, ns]
        )
      }
      report.expired += ids.length
      return
    }

    if (action.type === 'merge') {
      const [keepId, ...absorbedIds] = ids as [number, ...number[]]
      const keeper = await this.get(category, keepId)
      if (!keeper) return

      let confirmations = keeper.confirmations
      const derivedFrom = new Set<number>(keeper.derived_from)
      for (const id of absorbedIds) {
        const absorbed = await this.get(category, id)
        if (!absorbed) continue
        confirmations += absorbed.confirmations
        derivedFrom.add(id)
        for (const src of absorbed.derived_from) derivedFrom.add(src)
        await this.db.execute(
          "UPDATE memories SET status = 'consolidated', superseded_by = ?, updated_at = datetime('now') WHERE id = ? AND namespace = ?",
          [keepId, id, ns]
        )
      }

      // A merge always promotes the keeper to the belief layer — a confirmed
      // observation is a belief. A rewritten canonical text re-embeds.
      if (text && text !== keeper.document) {
        const embedding = await this.embed(text)
        await this.db.execute(
          "UPDATE memories SET document = ?, embedding = ?, layer = 'belief', confirmations = ?, derived_from = ?, reviewed_epoch = ?, updated_at = datetime('now') WHERE id = ? AND namespace = ?",
          [text, this.float64ToBlob(embedding), confirmations, JSON.stringify([...derivedFrom]), epoch, keepId, ns]
        )
      } else {
        await this.db.execute(
          "UPDATE memories SET layer = 'belief', confirmations = ?, derived_from = ?, reviewed_epoch = ?, updated_at = datetime('now') WHERE id = ? AND namespace = ?",
          [confirmations, JSON.stringify([...derivedFrom]), epoch, keepId, ns]
        )
      }
      report.merged++
      return
    }

    if (action.type === 'supersede') {
      const [winnerId, ...loserIds] = ids as [number, ...number[]]
      for (const id of loserIds) {
        await this.db.execute(
          "UPDATE memories SET status = 'superseded', superseded_by = ?, updated_at = datetime('now') WHERE id = ? AND namespace = ?",
          [winnerId, id, ns]
        )
      }
      await this.db.execute(
        "UPDATE memories SET layer = 'belief', reviewed_epoch = ?, updated_at = datetime('now') WHERE id = ? AND namespace = ?",
        [epoch, winnerId, ns]
      )
      report.superseded++
      return
    }

    if (action.type === 'generalize') {
      if (!text) return
      await this._insert(category, text, { source: 'consolidation' }, { layer: 'belief', derivedFrom: ids })
      await this.stampReviewed(ids, epoch)
      report.generalized++
    }
  }

  /** @internal Mark rows as reviewed in the given epoch. */
  private async stampReviewed(ids: number[], epoch: number) {
    if (!ids.length) return
    await this.db.execute(
      `UPDATE memories SET reviewed_epoch = ? WHERE id IN (${ids.map(() => '?').join(', ')}) AND namespace = ?`,
      [epoch, ...ids, this.options.namespace]
    )
  }

  /**
   * Re-embed every memory in this namespace with the currently configured
   * embedding model. Use this after changing embeddingModel or
   * embeddingProvider — search compares vectors directly, so a database holding
   * two different dimensionalities cannot be searched.
   *
   * @returns {Promise<number>} Number of memories re-embedded
   *
   * @example
   * ```typescript
   * const mem = container.feature('memory', { embeddingProvider: 'local' })
   * await mem.reembedAll()
   * ```
   */
  async reembedAll(): Promise<number> {
    await this.ensureDb()

    const rows = await this.db.query(
      'SELECT id, document FROM memories WHERE namespace = ?',
      [this.options.namespace]
    ) as { id: number; document: string }[]

    for (const row of rows) {
      const embedding = await this.embed(row.document)
      await this.db.execute(
        'UPDATE memories SET embedding = ? WHERE id = ? AND namespace = ?',
        [this.float64ToBlob(embedding), row.id, this.options.namespace]
      )
    }

    return rows.length
  }

  // --- Import / Export ---

  /**
   * Export all memories in this namespace to a JSON-serializable object.
   * Rows of every status are included. Embeddings are not.
   *
   * @example
   * ```typescript
   * const dump = await mem.exportToJson()
   * // => { namespace: 'shop-demo', epoch: 6, memories: [{ id, category, document, metadata, status, ... }] }
   * await container.fs.writeFileAsync('memory-backup.json', JSON.stringify(dump, null, 2))
   * ```
   */
  async exportToJson(): Promise<{ namespace: string; epoch: number; memories: MemoryRecord[] }> {
    await this.ensureDb()

    const rows = await this.db.query(
      `SELECT ${MEMORY_COLUMNS} FROM memories WHERE namespace = ? ORDER BY category, id`,
      [this.options.namespace]
    ) as any[]

    return {
      namespace: this.options.namespace,
      epoch: this.getEpoch(),
      memories: rows.map((r: any) => this.rowToMemory(r)),
    }
  }

  /**
   * Import memories from a JSON export. Optionally replaces all existing memories.
   *
   * Each row is embedded again and stored as a new active belief with a new id.
   * Only `category`, `document` and `metadata` are read, so a row that was retracted
   * or superseded in the export comes back active. Pass `false` as the second
   * argument to add to what is there, or everything in the namespace is deleted first.
   *
   * @param {object} data - The exported data object
   * @param {boolean} replace - If true, wipe existing memories before importing (default true)
   * @returns {Promise<number>} Number of memories imported
   *
   * @example
   * ```typescript
   * const added = await mem.importFromJson({
   *   memories: [{ category: 'facts', document: 'The shop sells helmets', metadata: { source: 'owner' } }],
   * }, false)
   * // => 1
   * ```
   */
  async importFromJson(data: { namespace?: string; epoch?: number; memories: Array<{ category: string; document: string; metadata?: Record<string, any> }> }, replace = true): Promise<number> {
    await this.ensureDb()

    if (replace) {
      await this.wipeAll()
    }

    let count = 0
    for (const mem of data.memories) {
      await this.create(mem.category, mem.document, mem.metadata || {})
      count++
    }

    if (data.epoch !== undefined) {
      await this.setEpoch(data.epoch)
    }

    return count
  }

  // --- Internal Helpers ---

  /** @internal Embed a single text string, returns flat number array */
  private async embed(text: string): Promise<number[]> {
    const results = await this.searcher.embed([text])
    return results[0]
  }

  /** @internal Convert number[] to a Buffer for BLOB storage */
  private float64ToBlob(arr: number[]): Buffer {
    const buf = Buffer.alloc(arr.length * 8)
    for (let i = 0; i < arr.length; i++) {
      buf.writeDoubleLE(arr[i]!, i * 8)
    }
    return buf
  }

  /** @internal Convert a BLOB back to number[] */
  private blobToFloat64(blob: Buffer | Uint8Array): number[] {
    const buf = Buffer.from(blob)
    const arr = new Array(buf.length / 8)
    for (let i = 0; i < arr.length; i++) {
      arr[i] = buf.readDoubleLE(i * 8)
    }
    return arr
  }

  /** @internal Cosine distance between two vectors (0 = identical, 2 = opposite) */
  private cosineDistance(a: number[], b: number[]): number {
    // Without this guard a shorter query vector silently scores against a
    // prefix of the stored one and returns a plausible-looking but meaningless
    // distance. That happens whenever the embedding model changes underneath an
    // existing database (e.g. openai/3072 rows searched with local/768 queries).
    if (a.length !== b.length) {
      throw new Error(
        `Embedding dimension mismatch: query is ${a.length}-dim but a stored memory is ${b.length}-dim. ` +
        `The embedding model changed since these memories were written — re-index them with reembedAll(), ` +
        `or switch back to the model that produced ${b.length}-dim vectors.`
      )
    }

    let dot = 0, magA = 0, magB = 0
    for (let i = 0; i < a.length; i++) {
      dot += a[i]! * b[i]!
      magA += a[i]! * a[i]!
      magB += b[i]! * b[i]!
    }
    const similarity = dot / (Math.sqrt(magA) * Math.sqrt(magB))
    return 1 - similarity
  }

  /** @internal Convert a SQLite row to a MemoryRecord object */
  private rowToMemory(row: any): MemoryRecord {
    return {
      id: row.id,
      category: row.category,
      document: row.document,
      metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata,
      created_at: row.created_at,
      updated_at: row.updated_at,
      layer: row.layer ?? 'belief',
      status: row.status ?? 'active',
      superseded_by: row.superseded_by ?? null,
      confirmations: row.confirmations ?? 1,
      usage_count: row.usage_count ?? 0,
      last_used_at: row.last_used_at ?? null,
      derived_from: typeof row.derived_from === 'string' ? JSON.parse(row.derived_from) : (row.derived_from ?? []),
      reviewed_epoch: row.reviewed_epoch ?? 0,
      valid_until: row.valid_until ?? null,
    }
  }
}

export default Memory
