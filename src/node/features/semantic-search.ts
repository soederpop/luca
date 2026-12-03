import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import { type AvailableFeatures } from 'luca/feature'
import { Feature } from '../feature.js'
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { mkdirSync, existsSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { embedViaDaemon, ensureDaemon, disposeEmbeddingClients } from '../../embeddings/client.js'

declare module 'luca/feature' {
	interface AvailableFeatures {
		semanticSearch: typeof SemanticSearch
	}
}

// ── Schemas ─────────────────────────────────────────────────────────

export const SemanticSearchOptionsSchema = FeatureOptionsSchema.extend({
	dbPath: z.string().default('.contentbase/search.sqlite').describe('Path to the SQLite database file'),
	embeddingModel: z.string().optional().describe('Embedding model name. Defaults per provider — openai: text-embedding-3-small (also valid: text-embedding-3-large); local: embedding-gemma-300M-Q8_0 (the only supported local model; weights are downloaded by installLocalEmbeddings()). For the openai provider, falls back to the LUCA_EMBEDDING_MODEL env var'),
	embeddingProvider: z.enum(['local', 'openai']).default('openai').describe('Where to generate embeddings. "local" serves embedding-gemma via a resident llama-server — run installLocalEmbeddings() once to download the binary and the model weights'),
	embeddingBaseURL: z.string().optional().describe('Override the OpenAI-compatible base URL for embeddings (Ollama, vLLM, LiteLLM, etc.). Falls back to the LUCA_EMBEDDING_BASE_URL env var, then OPENAI_BASE_URL, then the official API. Only used when embeddingProvider is "openai"'),
	embeddingApiKey: z.string().optional().describe('API key for the embedding endpoint. Falls back to the LUCA_EMBEDDING_API_KEY env var, then OPENAI_API_KEY. Only used when embeddingProvider is "openai"'),
	chunkStrategy: z.enum(['section', 'fixed', 'document']).default('section').describe('How to split documents'),
	chunkSize: z.number().default(900).describe('Token limit per chunk for fixed strategy'),
	chunkOverlap: z.number().default(0.15).describe('Overlap ratio for fixed strategy'),
})

export const SemanticSearchStateSchema = FeatureStateSchema.extend({
	indexed: z.number().default(0).describe('Count of indexed documents'),
	embedded: z.number().default(0).describe('Count of documents with embeddings'),
	lastIndexedAt: z.string().nullable().default(null).describe('ISO timestamp of last indexing'),
	dbReady: z.boolean().default(false).describe('Whether SQLite is initialized'),
})

export type SemanticSearchOptions = z.infer<typeof SemanticSearchOptionsSchema>
export type SemanticSearchState = z.infer<typeof SemanticSearchStateSchema>

export const SemanticSearchEventsSchema = FeatureEventsSchema.extend({
	modelLoaded: z.tuple([]).describe('When the local embedding model is loaded into memory'),
	dbReady: z.tuple([]).describe('When the SQLite database is initialized and ready'),
	indexed: z.tuple([z.object({
		documents: z.number().describe('Number of documents indexed'),
		chunks: z.number().describe('Number of chunks created'),
	}).describe('Indexing result')]).describe('When documents are indexed with embeddings'),
	modelDisposed: z.tuple([]).describe('When the local embedding model is disposed from memory'),
}).describe('Semantic Search events')

// ── Types ───────────────────────────────────────────────────────────

export interface Chunk {
	pathId: string
	section?: string
	headingPath?: string
	seq: number
	content: string
	contentHash: string
}

export interface SearchResult {
	pathId: string
	model: string
	title: string
	meta: Record<string, any>
	score: number
	snippet: string
	matchedSection?: string
	headingPath?: string
}

export interface SemanticSearchQueryOptions {
	limit?: number
	model?: string
	where?: Record<string, any>
}

export interface HybridSearchOptions extends SemanticSearchQueryOptions {
	ftsWeight?: number
	vecWeight?: number
	/** Override the query used for the BM25/FTS5 leg (e.g. a sanitized version of a natural-language query). The vector leg still embeds the raw query. */
	ftsQuery?: string
}

export interface IndexStatus {
	documentCount: number
	chunkCount: number
	embeddingCount: number
	lastIndexedAt: string | null
	provider: string
	model: string
	dimensions: number
	dbSizeBytes: number
}

export interface DocumentInput {
	pathId: string
	model?: string
	title?: string
	slug?: string
	meta?: Record<string, any>
	content: string
	sections?: Array<{ heading: string; headingPath: string; content: string; level: number }>
}

// ── Dimension map ───────────────────────────────────────────────────

const DIMENSION_MAP: Record<string, number> = {
	'embedding-gemma-300M-Q8_0': 768,
	'text-embedding-3-small': 1536,
	'text-embedding-3-large': 3072,
}

/**
 * Known dimensions, or null for a model we haven't seen — null means "probe
 * the endpoint with a real embedding call before writing meta". Guessing here
 * would bake a wrong dims value into search_meta for any OpenAI-compatible
 * endpoint serving its own models (LM Studio, Ollama, vLLM, ...).
 */
function getDimensions(provider: string, model: string): number | null {
	// Local models are validated against a fixed weight set, so unknown names
	// never reach here with provider === 'local'
	return DIMENSION_MAP[model] ?? (provider === 'local' ? 768 : null)
}

// ── Model path resolution ───────────────────────────────────────────

/** Default embedding model per provider — a local provider must never fall back to an OpenAI model name */
export const PROVIDER_DEFAULT_MODELS: Record<'local' | 'openai', string> = {
	openai: 'text-embedding-3-small',
	local: 'embedding-gemma-300M-Q8_0',
}

const MODEL_FILENAMES: Record<string, string> = {
	'embedding-gemma-300M-Q8_0': 'hf_ggml-org_embeddinggemma-300M-Q8_0.gguf',
}

/** Where the .gguf weights for each supported local model can be downloaded */
const MODEL_SOURCES: Record<string, string> = {
	'embedding-gemma-300M-Q8_0': 'https://huggingface.co/ggml-org/embeddinggemma-300M-GGUF/resolve/main/embeddinggemma-300M-Q8_0.gguf',
}

const VALID_LOCAL_MODELS = Object.keys(MODEL_FILENAMES)

/** The default local embedding model, exported for `luca setup` and other tooling. */
export const DEFAULT_LOCAL_MODEL = PROVIDER_DEFAULT_MODELS.local

export function resolveModelPath(modelName: string): string {
	const filename = MODEL_FILENAMES[modelName] ?? `${modelName}.gguf`
	const cacheBase = process.env.XDG_CACHE_HOME || join(homedir(), '.cache')
	const lucaCache = join(cacheBase, 'luca', 'models', filename)
	if (existsSync(lucaCache)) return lucaCache
	const qmdCache = join(cacheBase, 'qmd', 'models', filename)
	if (existsSync(qmdCache)) return qmdCache
	return lucaCache
}

// ── Content hashing ─────────────────────────────────────────────────

function contentHash(text: string): string {
	return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

// ── Vector math ─────────────────────────────────────────────────────

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
	let dot = 0, normA = 0, normB = 0
	for (let i = 0; i < a.length; i++) {
		dot += a[i]! * b[i]!
		normA += a[i]! * a[i]!
		normB += b[i]! * b[i]!
	}
	const denom = Math.sqrt(normA) * Math.sqrt(normB)
	return denom === 0 ? 0 : dot / denom
}

function vecToBlob(vec: Float32Array): Buffer {
	return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength)
}

function blobToVec(blob: Buffer | Uint8Array): Float32Array {
	const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob)
	return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)
}

// ── Chunking functions ──────────────────────────────────────────────

function chunkBySection(doc: DocumentInput, maxTokens: number): Chunk[] {
	const chunks: Chunk[] = []
	const sections = doc.sections || []

	if (sections.length === 0) {
		return chunkByFixed(doc, maxTokens, 0.15)
	}

	for (let i = 0; i < sections.length; i++) {
		const section = sections[i]!
		const prefix = doc.title ? `${doc.title} > ${section.headingPath}` : section.headingPath
		const text = `${prefix}\n\n${section.content}`

		const words = text.split(/\s+/)
		const wordLimit = Math.floor(maxTokens * 0.75)

		if (words.length <= wordLimit) {
			chunks.push({
				pathId: doc.pathId,
				section: section.heading,
				headingPath: section.headingPath,
				seq: chunks.length,
				content: text,
				contentHash: contentHash(text),
			})
		} else {
			const subChunks = splitAtParagraphs(text, wordLimit)
			for (const sub of subChunks) {
				chunks.push({
					pathId: doc.pathId,
					section: section.heading,
					headingPath: section.headingPath,
					seq: chunks.length,
					content: sub,
					contentHash: contentHash(sub),
				})
			}
		}
	}

	return chunks
}

function splitAtParagraphs(text: string, wordLimit: number): string[] {
	const paragraphs = text.split(/\n\n+/)
	const results: string[] = []
	let current: string[] = []
	let currentWords = 0

	for (const para of paragraphs) {
		const paraWords = para.split(/\s+/).length
		if (currentWords + paraWords > wordLimit && current.length > 0) {
			results.push(current.join('\n\n'))
			current = [para]
			currentWords = paraWords
		} else {
			current.push(para)
			currentWords += paraWords
		}
	}

	if (current.length > 0) {
		results.push(current.join('\n\n'))
	}

	return results
}

function chunkByFixed(doc: DocumentInput, maxTokens: number, overlapPct: number): Chunk[] {
	const words = doc.content.split(/\s+/)
	const chunkSize = Math.floor(maxTokens * 0.75)
	const overlap = Math.floor(chunkSize * overlapPct)
	const chunks: Chunk[] = []
	let start = 0

	while (start < words.length) {
		const end = Math.min(start + chunkSize, words.length)
		const text = words.slice(start, end).join(' ')
		chunks.push({
			pathId: doc.pathId,
			seq: chunks.length,
			content: text,
			contentHash: contentHash(text),
		})
		if (end >= words.length) break
		start = end - overlap
	}

	return chunks
}

function chunkByDocument(doc: DocumentInput): Chunk[] {
	return [{
		pathId: doc.pathId,
		seq: 0,
		content: doc.content,
		contentHash: contentHash(doc.content),
	}]
}

// ── Feature class ───────────────────────────────────────────────────

/**
 * A plain sentence as an FTS5 query: each word quoted, any word may match.
 * Empty when the text holds no letter or digit.
 */
export function plainWordsQuery(text: string): string {
	return String(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean).map((word) => `"${word}"`).join(' OR ')
}

/**
 * Semantic search feature providing BM25 keyword search, vector similarity search,
 * and hybrid search with Reciprocal Rank Fusion over a SQLite-backed index.
 *
 * Uses bun:sqlite for FTS5 keyword search and BLOB-stored embeddings with
 * JavaScript cosine similarity for vector search.
 *
 * Embedding models default per provider: `openai` → text-embedding-3-small,
 * `local` → embedding-gemma-300M-Q8_0 (the only supported local model). Local
 * embeddings are NOT turnkey until you run `installLocalEmbeddings()` once —
 * it downloads the llama-server binary and the .gguf weights to
 * ~/.cache/luca/models/.
 *
 * @extends Feature
 *
 * @example
 * ```typescript
 * // (no-run) downloads the local embedding stack the first time
 * // Offline/local embeddings — one-time setup, then fully local
 * const search = container.feature('semanticSearch', {
 *   dbPath: '.contentbase/search.sqlite',
 *   embeddingProvider: 'local',
 * })
 * await search.installLocalEmbeddings() // one time: downloads llama-server and the weights
 * await search.initDb()
 * await search.indexDocuments([
 *   { pathId: 'guides/repairs', title: 'Repairs', content: '# Repairs\n\nHow we fix a bicycle.' },
 * ])
 * const results = await search.hybridSearch('how do I fix my bike')
 * // [{ pathId, model, title, meta, score, snippet, matchedSection?, headingPath? }]
 * ```
 *
 * @example
 * ```typescript
 * // Keyword search only: no embeddings, no API key, no download
 * const search = container.feature('semanticSearch', { dbPath: 'tmp/search.sqlite' })
 * await search.initDb()
 * search.insertDocument({ pathId: 'guides/repairs', title: 'Repairs', content: 'How we fix a bicycle.' })
 * const results = await search.search('bicycle')
 * console.log(results[0].pathId, results[0].snippet) // guides/repairs How we fix a >>>bicycle<<<.
 * ```
 */
export class SemanticSearch extends Feature<SemanticSearchState, SemanticSearchOptions> {
	static override stateSchema = SemanticSearchStateSchema
	static override optionsSchema = SemanticSearchOptionsSchema
	static override eventsSchema = SemanticSearchEventsSchema
	static override shortcut = 'features.semanticSearch' as const
	static override stability = 'experimental' as const
	static override category = 'content-nlp' as const
	static { Feature.register(this, 'semanticSearch') }

	private _db: Database | null = null
	private _daemonReady = false
	private _dimensions: number | null


	override get initialState(): SemanticSearchState {
		return {
			...super.initialState,
			indexed: 0,
			embedded: 0,
			lastIndexedAt: null,
			dbReady: false,
		}
	}

	constructor(options: SemanticSearchOptions, context: any) {
		super(options, context)

		if (this.options.embeddingProvider === 'local' && !MODEL_FILENAMES[this.embeddingModel]) {
			throw new Error(
				`Unknown local embedding model "${this.embeddingModel}". ` +
				`Valid local models: ${VALID_LOCAL_MODELS.join(', ')}. ` +
				`Omit embeddingModel to use the local default (${PROVIDER_DEFAULT_MODELS.local}).`
			)
		}

		this._dimensions = getDimensions(this.options.embeddingProvider, this.embeddingModel)
	}

	/**
	 * The embedding model in effect, resolved per provider when no explicit
	 * embeddingModel option was given (openai → text-embedding-3-small,
	 * local → embedding-gemma-300M-Q8_0).
	 */
	get embeddingModel(): string {
		if (this.options.embeddingModel) return this.options.embeddingModel
		// LUCA_EMBEDDING_MODEL only applies to the openai provider — the local
		// provider validates against a fixed weight set and must not be steered
		// into an openai model name by a stray env var.
		if (this.options.embeddingProvider === 'openai' && process.env.LUCA_EMBEDDING_MODEL) {
			return process.env.LUCA_EMBEDDING_MODEL
		}
		return PROVIDER_DEFAULT_MODELS[this.options.embeddingProvider]
	}

	// ── Database path ───────────────────────────────────────────────

	private get resolvedDbPath(): string {
		const base = this.options.dbPath.replace(/\.sqlite$/, '')
		const suffix = `${this.options.embeddingProvider}-${this.embeddingModel}`
		return `${base}.${suffix}.sqlite`
	}

	get db(): Database {
		if (!this._db) throw new Error('Database not initialized. Call initDb() first.')
		return this._db
	}

	get dimensions(): number {
		// 0 = not yet known (unknown model, db not initialized/probed yet)
		return this._dimensions ?? 0
	}

	// ── 2.2 Database Layer ──────────────────────────────────────────

	/**
	 * Open (or create) the SQLite index file. Call this before every other method:
	 * they throw 'Database not initialized. Call initDb() first.' until it has run.
	 *
	 * The real file name carries the provider and model, so `dbPath: 'tmp/search.sqlite'`
	 * opens `tmp/search.openai-text-embedding-3-small.sqlite`. Opening a file that
	 * was built with another provider or model throws. No embedding call is made
	 * here for the known models, so this works with no API key.
	 *
	 * @example
	 * ```typescript
	 * // The default provider is 'openai'. Pass embeddingProvider: 'local' for local embeddings.
	 * const search = container.feature('semanticSearch', { dbPath: 'tmp/search.sqlite' })
	 * await search.initDb()
	 * console.log(search.state.get('dbReady')) // true
	 * ```
	 */
	async initDb(): Promise<void> {
		const dbPath = this.resolvedDbPath
		const dir = dirname(dbPath)
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true })

		const isNew = !existsSync(dbPath)
		this._db = new Database(dbPath)

		this._db.exec('PRAGMA journal_mode = WAL')
		this._db.exec('PRAGMA foreign_keys = ON')

		if (isNew) {
			// Unknown model on an OpenAI-compatible endpoint: ask it for one
			// embedding and take the real dimension before writing meta
			if (this._dimensions === null) {
				const [probe] = await this.embed(['dimension probe'])
				this._dimensions = probe!.length
			}
			this._createTables()
			this._writeMeta()
		} else {
			this._verifyMeta()
		}

		this.state.set('dbReady', true)
		this.emit('dbReady')
	}

	private _createTables(): void {
		this.db.exec(`
			CREATE TABLE search_meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			)
		`)

		this.db.exec(`
			CREATE TABLE documents (
				path_id TEXT PRIMARY KEY,
				model TEXT,
				title TEXT,
				slug TEXT,
				meta_json TEXT,
				content TEXT,
				sections_json TEXT,
				content_hash TEXT,
				indexed_at TEXT
			)
		`)

		this.db.exec(`
			CREATE VIRTUAL TABLE documents_fts USING fts5(
				path_id, title, content, sections_text,
				tokenize='porter unicode61'
			)
		`)

		this.db.exec(`
			CREATE TABLE chunks (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				path_id TEXT NOT NULL,
				section TEXT,
				heading_path TEXT,
				seq INTEGER NOT NULL,
				content TEXT NOT NULL,
				content_hash TEXT NOT NULL,
				embedding BLOB,
				FOREIGN KEY (path_id) REFERENCES documents(path_id) ON DELETE CASCADE
			)
		`)
	}

	private _writeMeta(): void {
		const insert = this.db.prepare('INSERT INTO search_meta (key, value) VALUES (?, ?)')
		const tx = this.db.transaction(() => {
			insert.run('provider', this.options.embeddingProvider)
			insert.run('model', this.embeddingModel)
			insert.run('dims', String(this._dimensions))
			insert.run('createdAt', new Date().toISOString())
		})
		tx()
	}

	private _verifyMeta(): void {
		const getMeta = this.db.query('SELECT value FROM search_meta WHERE key = ?')
		const stored = {
			provider: (getMeta.get('provider') as any)?.value,
			model: (getMeta.get('model') as any)?.value,
			dims: (getMeta.get('dims') as any)?.value,
		}

		// An unknown model's dims were probed when the db was created — the
		// stored value is the truth, adopt it rather than comparing to a guess
		if (this._dimensions === null && stored.dims) {
			this._dimensions = Number(stored.dims)
		}

		const expected = {
			provider: this.options.embeddingProvider,
			model: this.embeddingModel,
			dims: String(this._dimensions),
		}

		if (stored.provider !== expected.provider || stored.model !== expected.model || stored.dims !== expected.dims) {
			this._db?.close()
			this._db = null
			throw new Error(
				`Database provider/model mismatch. ` +
				`Stored: ${stored.provider}/${stored.model} (${stored.dims}d). ` +
				`Expected: ${expected.provider}/${expected.model} (${expected.dims}d). ` +
				`Delete the database and re-index to switch providers.`
			)
		}
	}

	/**
	 * Store one document and make it findable by the keyword `search()`. No
	 * embedding is made, so it needs no provider. A document with the same
	 * `pathId` is replaced. Use `indexDocuments()` to also chunk and embed.
	 *
	 * @param doc - `{ pathId, content }` are required. `model`, `title`, `slug`, `meta` and `sections` are optional
	 *
	 * @example
	 * ```typescript
	 * const search = container.feature('semanticSearch', { dbPath: 'tmp/search.sqlite' })
	 * await search.initDb()
	 * search.insertDocument({
	 *   pathId: 'guides/repairs',
	 *   model: 'Guide',
	 *   title: 'Repairs',
	 *   meta: { status: 'published' },
	 *   content: '# Repairs\n\nHow we fix a bicycle.\n\n## Brakes\n\nAdjust the brake cable.',
	 *   sections: [{ heading: 'Brakes', headingPath: 'Brakes', content: 'Adjust the brake cable.', level: 2 }],
	 * })
	 * const results = await search.search('bicycle') // one result, pathId 'guides/repairs'
	 * ```
	 */
	insertDocument(doc: DocumentInput): void {
		const sectionsText = doc.sections?.map(s => `${s.heading}\n${s.content}`).join('\n\n') ?? ''

		const hash = contentHash(doc.content)
		const now = new Date().toISOString()

		this.db.prepare(
			`INSERT OR REPLACE INTO documents (path_id, model, title, slug, meta_json, content, sections_json, content_hash, indexed_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
		).run(
			doc.pathId,
			doc.model ?? null,
			doc.title ?? null,
			doc.slug ?? null,
			doc.meta ? JSON.stringify(doc.meta) : null,
			doc.content,
			doc.sections ? JSON.stringify(doc.sections) : null,
			hash,
			now,
		)

		// Sync FTS5
		this.db.prepare('DELETE FROM documents_fts WHERE path_id = ?').run(doc.pathId)
		this.db.prepare(
			'INSERT INTO documents_fts(path_id, title, content, sections_text) VALUES(?, ?, ?, ?)'
		).run(doc.pathId, doc.title ?? '', doc.content, sectionsText)
	}

	/**
	 * Store one chunk with its embedding vector. `indexDocuments()` does this for
	 * you; call it directly only when you make the embeddings yourself. Throws
	 * when the vector length is not the index dimension, or the vector is all
	 * zeros or NaN.
	 *
	 * @param chunk - A chunk from `chunkDocument()`. Its document must already be stored with `insertDocument()`
	 * @param embedding - The vector, as a Float32Array of `getDimensions()` numbers
	 *
	 * @example
	 * ```typescript
	 * // (no-run) embed() needs an embedding provider
	 * const doc = { pathId: 'guides/repairs', title: 'Repairs', content: 'How we fix a bicycle.' }
	 * search.insertDocument(doc)
	 * const chunks = search.chunkDocument(doc)
	 * const vectors = await search.embed(chunks.map(c => c.content))
	 * chunks.forEach((chunk, i) => search.insertChunk(chunk, new Float32Array(vectors[i])))
	 * ```
	 */
	insertChunk(chunk: Chunk, embedding: Float32Array): void {
		// A broken embedding endpoint fails loudly here instead of silently
		// rotting the index — a zero/NaN vector scores NaN against everything,
		// and the staleness scan would never revisit it once stored.
		if (this._dimensions && embedding.length !== this._dimensions) {
			throw new Error(
				`Refusing to store a ${embedding.length}d embedding in a ${this._dimensions}d index (${chunk.pathId}). ` +
				`The embedding endpoint is returning malformed vectors.`
			)
		}
		let normSq = 0
		for (const v of embedding) normSq += v * v
		if (!(normSq > 0)) {
			throw new Error(
				`Refusing to store a zero/NaN embedding for ${chunk.pathId}. ` +
				`The embedding endpoint is returning malformed vectors.`
			)
		}
		this.db.prepare(
			`INSERT INTO chunks (path_id, section, heading_path, seq, content, content_hash, embedding)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`
		).run(
			chunk.pathId,
			chunk.section ?? null,
			chunk.headingPath ?? null,
			chunk.seq,
			chunk.content,
			chunk.contentHash,
			vecToBlob(embedding),
		)
	}

	/**
	 * Delete one document, its keyword entry and its chunks. An unknown id is not an error.
	 *
	 * @param pathId - The document id used when it was indexed
	 *
	 * @example
	 * ```typescript
	 * const search = container.feature('semanticSearch', { dbPath: 'tmp/search.sqlite' })
	 * await search.initDb()
	 * search.insertDocument({ pathId: 'guides/repairs', content: 'How we fix a bicycle.' })
	 * search.removeDocument('guides/repairs')
	 * console.log(search.getStats().documentCount) // 0
	 * ```
	 */
	removeDocument(pathId: string): void {
		this.db.prepare('DELETE FROM documents_fts WHERE path_id = ?').run(pathId)
		this.db.prepare('DELETE FROM chunks WHERE path_id = ?').run(pathId)
		this.db.prepare('DELETE FROM documents WHERE path_id = ?').run(pathId)
	}

	/**
	 * Count what is in the index.
	 *
	 * @returns `{ documentCount, chunkCount, embeddingCount, lastIndexedAt, provider, model, dimensions, dbSizeBytes }`
	 *
	 * @example
	 * ```typescript
	 * const search = container.feature('semanticSearch', { dbPath: 'tmp/search.sqlite' })
	 * await search.initDb()
	 * search.insertDocument({ pathId: 'guides/repairs', content: 'How we fix a bicycle.' })
	 * console.log(search.getStats())
	 * // {
	 * //   documentCount: 1,
	 * //   chunkCount: 0,       // insertDocument makes no chunks; indexDocuments does
	 * //   embeddingCount: 0,
	 * //   lastIndexedAt: '2026-01-15T10:00:00.000Z',
	 * //   provider: 'openai',
	 * //   model: 'text-embedding-3-small',
	 * //   dimensions: 1536,
	 * //   dbSizeBytes: 4096,
	 * // }
	 * ```
	 */
	getStats(): IndexStatus {
		const docCount = (this.db.query('SELECT COUNT(*) as c FROM documents').get() as any).c
		const chunkCount = (this.db.query('SELECT COUNT(*) as c FROM chunks').get() as any).c
		const embCount = (this.db.query('SELECT COUNT(*) as c FROM chunks WHERE embedding IS NOT NULL').get() as any).c
		const lastDoc = this.db.query('SELECT indexed_at FROM documents ORDER BY indexed_at DESC LIMIT 1').get() as any

		let dbSize = 0
		try { dbSize = statSync(this.resolvedDbPath).size } catch {}

		return {
			documentCount: docCount,
			chunkCount: chunkCount,
			embeddingCount: embCount,
			lastIndexedAt: lastDoc?.indexed_at ?? null,
			provider: this.options.embeddingProvider,
			model: this.embeddingModel,
			dimensions: this._dimensions ?? 0,
			dbSizeBytes: dbSize,
		}
	}

	// ── 2.3 Embedding Engine ────────────────────────────────────────

	/**
	 * Turn texts into embedding vectors with the configured provider. It does not
	 * need `initDb()`.
	 *
	 * @param texts - The strings to embed. Always an array, also for one text
	 * @returns One vector (an array of numbers) per text, in the same order
	 *
	 * @example
	 * ```typescript
	 * // (no-run) needs OPENAI_API_KEY, or embeddingProvider: 'local' after installLocalEmbeddings()
	 * const search = container.feature('semanticSearch', { embeddingProvider: 'local' })
	 * const [vector] = await search.embed(['How we fix a bicycle.'])
	 * console.log(vector.length) // 768 for the local model, 1536 for text-embedding-3-small
	 * ```
	 */
	async embed(texts: string[]): Promise<number[][]> {
		if (this.options.embeddingProvider === 'openai') {
			return this._embedOpenAI(texts)
		}
		return this._embedLocal(texts)
	}

	private async _embedLocal(texts: string[]): Promise<number[][]> {
		const modelPath = await this._ensureLocalModel()
		return embedViaDaemon(this.embeddingModel, modelPath, texts)
	}

	private async _embedOpenAI(texts: string[]): Promise<number[][]> {
		// Pass baseURL/apiKey through so an OpenAI-compatible endpoint can be
		// targeted per-instance. When the option is unset, fall back to the
		// embedding-specific env vars (so embeddings can point at a different
		// host/key than chat), then to the openai client's own OPENAI_BASE_URL /
		// OPENAI_API_KEY fallbacks. Creating the client *with* options also gives
		// a distinct baseURL its own cached instance instead of colliding with
		// the env-configured default.
		const openai = (this.container as any).client('openai', {
			baseURL: this.options.embeddingBaseURL ?? process.env.LUCA_EMBEDDING_BASE_URL,
			apiKey: this.options.embeddingApiKey ?? process.env.LUCA_EMBEDDING_API_KEY,
		}) as any
		const results: number[][] = []

		for (let i = 0; i < texts.length; i += 2048) {
			const batch = texts.slice(i, i + 2048)
			const response = await openai.openai.embeddings.create({
				model: this.embeddingModel === 'embedding-gemma-300M-Q8_0'
					? 'text-embedding-3-small'
					: this.embeddingModel,
				input: batch,
				// The SDK defaults to base64 and decodes blindly — servers that
				// ignore encoding_format (LM Studio) then get their float arrays
				// "decoded" into garbage. Floats work everywhere; ask for them.
				encoding_format: 'float',
			})
			for (const item of response.data) {
				results.push(item.embedding)
			}
		}

		return results
	}

	/**
	 * Start the local embedding server now, so that the first `embed()` is fast.
	 * It does nothing for the `openai` provider. With the `local` provider it
	 * throws when the weights are not installed.
	 *
	 * @example
	 * ```typescript
	 * // (no-run) needs the local embedding stack: run installLocalEmbeddings() once
	 * const search = container.feature('semanticSearch', { embeddingProvider: 'local' })
	 * await search.ensureModel() // emits 'modelLoaded' the first time
	 * ```
	 */
	async ensureModel(): Promise<void> {
		if (this.options.embeddingProvider === 'local') {
			await this._ensureLocalModel()
		}
	}

	/**
	 * Ensure the local embedding server is up and return the model weights path.
	 *
	 * Local embeddings are served by a resident `llama-server --embedding`
	 * process shared machine-wide (see the llamaServer feature). This verifies
	 * the weights exist (fast, clear error) then ensures the server is healthy.
	 */
	private async _ensureLocalModel(): Promise<string> {
		const modelPath = resolveModelPath(this.embeddingModel)
		if (!existsSync(modelPath)) {
			const source = MODEL_SOURCES[this.embeddingModel]
			throw new Error(
				`Local embedding model "${this.embeddingModel}" weights not found at ${modelPath}.\n` +
				`Valid local models: ${VALID_LOCAL_MODELS.join(', ')}.\n` +
				`To fix, either:\n` +
				`  1. Run: luca setup --local-embeddings — downloads llama-server and the weights\n` +
				`  2. Run: await semanticSearch.downloadModelWeights() — downloads just the weights\n` +
				(source ? `  3. Download manually: curl -L "${source}" -o "${modelPath}"\n` : '')
			)
		}

		if (!this._daemonReady) {
			await ensureDaemon({ model: this.embeddingModel, modelPath })
			this._daemonReady = true
			this.emit('modelLoaded')
		}
		return modelPath
	}

	/**
	 * Drop this process's connection to the local embedding server. The server is
	 * shared by the whole machine and stops by itself when idle. Emits `modelDisposed`.
	 *
	 * @example
	 * ```typescript
	 * const search = container.feature('semanticSearch', { embeddingProvider: 'local' })
	 * await search.disposeModel()
	 * ```
	 */
	async disposeModel(): Promise<void> {
		// The resident daemon is shared machine-wide and idles out on its own;
		// here we only drop this process's cached connection to it.
		disposeEmbeddingClients()
		this._daemonReady = false
		this.emit('modelDisposed')
	}

	/**
	 * The length of one embedding vector for the configured model: 1536 for
	 * text-embedding-3-small, 3072 for text-embedding-3-large, 768 for the local
	 * model. It is 0 for an unknown model until `initDb()` has asked the endpoint.
	 * Same value as the `dimensions` getter.
	 *
	 * @example
	 * ```typescript
	 * const search = container.feature('semanticSearch', { dbPath: 'tmp/search.sqlite' })
	 * console.log(search.getDimensions()) // 1536
	 * ```
	 */
	getDimensions(): number {
		return this._dimensions ?? 0
	}

	// ── 2.4 Document Chunking ───────────────────────────────────────

	/**
	 * Split a document into the chunks that get embedded. It is pure: it does not
	 * need `initDb()` and stores nothing.
	 *
	 * @param doc - The document. The `section` strategy uses `doc.sections` and falls back to `fixed` when there are none
	 * @param strategy - `'section'` (one chunk per section), `'fixed'` (word windows of `chunkSize` with overlap) or `'document'` (one chunk). Default: the `chunkStrategy` option
	 * @returns An array of `{ pathId, section, headingPath, seq, content, contentHash }`. `section` and `headingPath` are set only by the section strategy
	 *
	 * @example
	 * ```typescript
	 * const search = container.feature('semanticSearch', { dbPath: 'tmp/search.sqlite' })
	 * const chunks = search.chunkDocument({
	 *   pathId: 'guides/repairs',
	 *   title: 'Repairs',
	 *   content: '# Repairs\n\n## Brakes\n\nAdjust the brake cable.',
	 *   sections: [{ heading: 'Brakes', headingPath: 'Brakes', content: 'Adjust the brake cable.', level: 2 }],
	 * })
	 * // [{
	 * //   pathId: 'guides/repairs',
	 * //   section: 'Brakes',
	 * //   headingPath: 'Brakes',
	 * //   seq: 0,
	 * //   content: 'Repairs > Brakes\n\nAdjust the brake cable.', // title and heading are put in front
	 * //   contentHash: 'fba1608ebb085d47',
	 * // }]
	 * ```
	 */
	chunkDocument(doc: DocumentInput, strategy?: 'section' | 'fixed' | 'document'): Chunk[] {
		const strat = strategy ?? this.options.chunkStrategy

		switch (strat) {
			case 'section':
				return chunkBySection(doc, this.options.chunkSize)
			case 'fixed':
				return chunkByFixed(doc, this.options.chunkSize, this.options.chunkOverlap)
			case 'document':
				return chunkByDocument(doc)
			default:
				return chunkByFixed(doc, this.options.chunkSize, this.options.chunkOverlap)
		}
	}

	// ── 2.5 Search Engine ───────────────────────────────────────────

	/**
	 * BM25 keyword search. It uses no embeddings, so it works with no provider.
	 *
	 * The query is SQLite FTS5 syntax, not free text: words are ANDed, `OR`
	 * works, words are stemmed ('bicycles' finds 'bicycle'), and punctuation
	 * such as `?` or `-` throws a syntax error. Strip punctuation from a
	 * user's question first.
	 *
	 * @param query - Keywords, for example `'bicycle'` or `'brake OR tube'`
	 * @param options.limit - Maximum results (default: 10)
	 * @param options.model - Only documents stored with this `model`
	 * @param options.where - Exact match on top-level `meta` fields, for example `{ status: 'published' }`
	 * @returns An array of `{ pathId, model, title, meta, score, snippet }`, best match first. `score` is higher for a better match. `snippet` marks each matched word as `>>>word<<<`. `matchedSection` and `headingPath` are always undefined here
	 *
	 * @example
	 * ```typescript
	 * const search = container.feature('semanticSearch', { dbPath: 'tmp/search.sqlite' })
	 * await search.initDb()
	 * search.insertDocument({
	 *   pathId: 'guides/repairs', model: 'Guide', title: 'Repairs', meta: { status: 'published' },
	 *   content: '# Repairs\n\nHow we fix a bicycle.',
	 * })
	 * const results = await search.search('bicycle', { model: 'Guide', where: { status: 'published' } })
	 * // [{
	 * //   pathId: 'guides/repairs',
	 * //   model: 'Guide',
	 * //   title: 'Repairs',
	 * //   meta: { status: 'published' },
	 * //   score: 0.000001375,
	 * //   snippet: '# Repairs\n\nHow we fix a >>>bicycle<<<.',
	 * // }]
	 * ```
	 */
	async search(query: string, options: SemanticSearchQueryOptions = {}): Promise<SearchResult[]> {
		const limit = options.limit ?? 10
		const whereClause = this._buildWhereClause(options)

		const stmt = this.db.query(`
			SELECT f.path_id, f.title, f.content,
				d.model, d.meta_json,
				bm25(documents_fts, 0, 1, 2, 1) as score,
				snippet(documents_fts, 2, '>>>', '<<<', '...', 40) as snippet
			FROM documents_fts f
			JOIN documents d ON d.path_id = f.path_id
			WHERE documents_fts MATCH ?
			${whereClause.sql}
			ORDER BY score
			LIMIT ?
		`)

		let rows: any[]
		try {
			rows = stmt.all(query, ...whereClause.params, limit) as any[]
		} catch (err: any) {
			// The query is FTS5 syntax, and a plain question is not: `?`, a quote or
			// a hyphen is a syntax error ("flat-tire" reads as column `tire`). Keep
			// FTS5 syntax for those who write it, and when it does not parse, search
			// for the words instead: any of them, best match first.
			if (!/fts5|syntax error|no such column|unterminated|malformed MATCH/i.test(String(err?.message ?? err))) throw err
			const words = plainWordsQuery(query)
			// No letter or digit in it: nothing to look for.
			rows = words ? stmt.all(words, ...whereClause.params, limit) as any[] : []
		}

		return rows.map(r => ({
			pathId: r.path_id,
			model: r.model ?? '',
			title: r.title ?? '',
			meta: r.meta_json ? JSON.parse(r.meta_json) : {},
			score: -r.score, // FTS5 bm25 returns negative (lower = better)
			snippet: r.snippet ?? '',
			matchedSection: undefined,
			headingPath: undefined,
		}))
	}

	/**
	 * Search by meaning: embed the query and rank the stored chunks by cosine
	 * similarity. Only documents added with `indexDocuments()` have chunks to find.
	 *
	 * @param query - Free text. Punctuation is fine
	 * @param options.limit - Maximum results (default: 10)
	 * @param options.model - Only documents stored with this `model`
	 * @param options.where - Exact match on top-level `meta` fields
	 * @returns An array of `{ pathId, model, title, meta, score, snippet, matchedSection, headingPath }`, one entry per document. `score` is the cosine similarity. `snippet` is the first 200 characters of the best chunk, with no `>>>` markers
	 *
	 * @example
	 * ```typescript
	 * // (no-run) needs an embedding provider
	 * const results = await search.vectorSearch('fixing a puncture', { limit: 2 })
	 * // [{
	 * //   pathId: 'guides/repairs',
	 * //   model: '',
	 * //   title: 'Repairs',
	 * //   meta: { title: 'Repairs' },
	 * //   score: 0.5441439086770495,
	 * //   snippet: 'Repairs > Flat Tires\n\nPatch the tube or replace it.',
	 * //   matchedSection: 'Flat Tires',
	 * //   headingPath: 'Flat Tires',
	 * // }]
	 * ```
	 */
	async vectorSearch(query: string, options: SemanticSearchQueryOptions = {}): Promise<SearchResult[]> {
		const limit = options.limit ?? 10
		const embeddings = await this.embed([query])
		const queryVec = new Float32Array(embeddings[0]!)

		// Fetch all chunks with embeddings
		const rows = this.db.query(`
			SELECT c.id, c.path_id, c.section, c.heading_path, c.content, c.embedding,
				d.model, d.title, d.meta_json
			FROM chunks c
			JOIN documents d ON d.path_id = c.path_id
			WHERE c.embedding IS NOT NULL
		`).all() as any[]

		// Compute cosine similarity and rank
		const scored: Array<{ row: any; similarity: number }> = []
		for (const r of rows) {
			if (!this._matchesFilters(r, options)) continue
			const chunkVec = blobToVec(r.embedding)
			const similarity = cosineSimilarity(queryVec, chunkVec)
			scored.push({ row: r, similarity })
		}

		scored.sort((a, b) => b.similarity - a.similarity)

		// Deduplicate by pathId, keep best score
		const seen = new Map<string, (typeof scored)[0]>()
		for (const s of scored) {
			if (!seen.has(s.row.path_id)) {
				seen.set(s.row.path_id, s)
			}
		}

		return Array.from(seen.values())
			.slice(0, limit)
			.map(s => ({
				pathId: s.row.path_id,
				model: s.row.model ?? '',
				title: s.row.title ?? '',
				meta: s.row.meta_json ? JSON.parse(s.row.meta_json) : {},
				score: s.similarity,
				snippet: (s.row.content ?? '').substring(0, 200),
				matchedSection: s.row.section ?? undefined,
				headingPath: s.row.heading_path ?? undefined,
			}))
	}

	/**
	 * Run the keyword search and the vector search together and merge the two
	 * rankings (Reciprocal Rank Fusion). A query the keyword side cannot parse is
	 * not an error: the vector side still answers. The vector side needs an
	 * embedding provider.
	 *
	 * @param query - Free text or a question
	 * @param options.limit - Maximum results (default: 10)
	 * @param options.model - Only documents stored with this `model`
	 * @param options.where - Exact match on top-level `meta` fields
	 * @param options.ftsQuery - A cleaned-up query for the keyword side only
	 * @returns An array of `{ pathId, model, title, meta, score, snippet }`, plus `matchedSection` and `headingPath` when the vector side matched a section. `score` is the fused rank score (about 0.03 at most), not a similarity. `ftsWeight` and `vecWeight` are accepted but not used yet
	 *
	 * @example
	 * ```typescript
	 * // (no-run) needs an embedding provider
	 * const results = await search.hybridSearch('when does the shop close?', { limit: 3 })
	 * for (const r of results) console.log(r.pathId, r.title, r.score)
	 * // articles/winter-hours Winter Hours 0.01639344262295082
	 * ```
	 */
	async hybridSearch(query: string, options: HybridSearchOptions = {}): Promise<SearchResult[]> {
		const limit = options.limit ?? 10
		const fetchLimit = Math.max(limit * 2, 20)

		const [bm25Results, vecResults] = await Promise.all([
			this.search(options.ftsQuery ?? query, { ...options, limit: fetchLimit }).catch(() => [] as SearchResult[]),
			this.vectorSearch(query, { ...options, limit: fetchLimit }),
		])

		return this._fuseRRF(bm25Results, vecResults, limit)
	}

	/**
	 * Not implemented. It always throws. Use `hybridSearch()`.
	 */
	async deepSearch(_query: string, _options: SemanticSearchQueryOptions = {}): Promise<SearchResult[]> {
		throw new Error('deepSearch is not yet implemented (planned for v2). Use hybridSearch() instead.')
	}

	private _fuseRRF(bm25Results: SearchResult[], vecResults: SearchResult[], limit: number): SearchResult[] {
		const RRF_K = 60
		const scores = new Map<string, { score: number; result: SearchResult }>()

		for (let i = 0; i < bm25Results.length; i++) {
			const r = bm25Results[i]!
			const rrfScore = 1 / (RRF_K + i + 1)
			scores.set(r.pathId, { score: rrfScore, result: r })
		}

		for (let i = 0; i < vecResults.length; i++) {
			const r = vecResults[i]!
			const rrfScore = 1 / (RRF_K + i + 1)
			const existing = scores.get(r.pathId)
			if (existing) {
				existing.score += rrfScore
				if (r.matchedSection) existing.result.matchedSection = r.matchedSection
				if (r.headingPath) existing.result.headingPath = r.headingPath
			} else {
				scores.set(r.pathId, { score: rrfScore, result: r })
			}
		}

		return Array.from(scores.values())
			.sort((a, b) => b.score - a.score)
			.slice(0, limit)
			.map(s => ({ ...s.result, score: s.score }))
	}

	/**
	 * Build the optional model/meta filter as parameterized SQL. Both the meta
	 * keys and the values are bound as parameters (the json path is assembled
	 * with `'$.' || ?`), so untrusted filter input can't inject SQL.
	 */
	private _buildWhereClause(options: SemanticSearchQueryOptions): { sql: string; params: (string | number)[] } {
		const conditions: string[] = []
		const params: (string | number)[] = []

		if (options.model) {
			conditions.push('d.model = ?')
			params.push(options.model)
		}

		if (options.where) {
			for (const [key, value] of Object.entries(options.where)) {
				conditions.push(`json_extract(d.meta_json, '$.' || ?) = ?`)
				params.push(key, String(value))
			}
		}

		return { sql: conditions.length > 0 ? `AND ${conditions.join(' AND ')}` : '', params }
	}

	private _matchesFilters(row: any, options: SemanticSearchQueryOptions): boolean {
		if (options.model && row.model !== options.model) return false
		if (options.where && row.meta_json) {
			const meta = JSON.parse(row.meta_json)
			for (const [key, value] of Object.entries(options.where)) {
				if (meta[key] !== value) return false
			}
		}
		return true
	}

	// ── 2.6 Index Management ────────────────────────────────────────

	/**
	 * Store documents, split them into chunks, embed every chunk and store the
	 * vectors. This is the one call that makes documents findable by all three
	 * searches. It needs an embedding provider. Emits `indexed`.
	 *
	 * @param docs - An array of `{ pathId, content, model?, title?, slug?, meta?, sections? }`
	 *
	 * @example
	 * ```typescript
	 * // (no-run) needs an embedding provider
	 * const search = container.feature('semanticSearch', { dbPath: 'tmp/search.sqlite', embeddingProvider: 'local' })
	 * await search.initDb()
	 * await search.indexDocuments([
	 *   { pathId: 'guides/repairs', title: 'Repairs', content: '# Repairs\n\nHow we fix a bicycle.' },
	 *   { pathId: 'articles/spring-sale', title: 'Spring Sale', meta: { status: 'published' }, content: 'Ten percent off in April.' },
	 * ])
	 * console.log(search.getStats().documentCount) // 2
	 * ```
	 */
	async indexDocuments(docs: DocumentInput[]): Promise<void> {
		const tx = this.db.transaction(() => {
			for (const doc of docs) {
				this.insertDocument(doc)
			}
		})
		tx()

		// Chunk and embed
		const allChunks: Chunk[] = []
		for (const doc of docs) {
			const chunks = this.chunkDocument(doc)
			for (const chunk of chunks) {
				allChunks.push(chunk)
			}
		}

		// Batch embed all chunks
		const texts = allChunks.map(c => c.content)
		const embeddings = await this.embed(texts)

		// Insert chunks + vectors in a transaction. Clear each doc's old chunks
		// first — insertDocument REPLACEs the document row but chunks would
		// otherwise accumulate duplicates on every re-index.
		const insertTx = this.db.transaction(() => {
			for (const doc of docs) {
				this.db.prepare('DELETE FROM chunks WHERE path_id = ?').run(doc.pathId)
			}
			for (let i = 0; i < allChunks.length; i++) {
				this.insertChunk(allChunks[i]!, new Float32Array(embeddings[i]!))
			}
		})
		insertTx()

		const now = new Date().toISOString()
		this.state.set('indexed', (this.state.get('indexed') ?? 0) + docs.length)
		this.state.set('embedded', (this.state.get('embedded') ?? 0) + allChunks.length)
		this.state.set('lastIndexedAt', now)

		this.emit('indexed', { documents: docs.length, chunks: allChunks.length })
	}

	/**
	 * Remove documents from the index so that they can be indexed again. The name
	 * misleads: this only DELETES. It does not embed or re-add anything. Call
	 * `indexDocuments()` afterwards.
	 *
	 * @param pathIds - The ids to remove. Leave it out to empty the whole index
	 *
	 * @example
	 * ```typescript
	 * const search = container.feature('semanticSearch', { dbPath: 'tmp/search.sqlite' })
	 * await search.initDb()
	 * search.insertDocument({ pathId: 'guides/repairs', content: 'How we fix a bicycle.' })
	 * await search.reindex(['guides/repairs']) // removes that one document
	 * await search.reindex()                   // removes every document
	 * console.log(search.getStats().documentCount) // 0
	 * ```
	 */
	async reindex(pathIds?: string[]): Promise<void> {
		if (pathIds) {
			for (const pathId of pathIds) {
				this.removeDocument(pathId)
			}
		} else {
			this.db.exec('DELETE FROM chunks')
			this.db.exec('DELETE FROM documents_fts')
			this.db.exec('DELETE FROM documents')
		}
	}

	/**
	 * Delete every indexed document whose id is NOT in the list. Pass the ids that
	 * still exist; an empty array empties the index.
	 *
	 * @param currentPathIds - The ids to keep
	 *
	 * @example
	 * ```typescript
	 * const search = container.feature('semanticSearch', { dbPath: 'tmp/search.sqlite' })
	 * await search.initDb()
	 * search.insertDocument({ pathId: 'guides/repairs', content: 'How we fix a bicycle.' })
	 * search.removeStale(['articles/spring-sale']) // 'guides/repairs' is not in the list, so it goes
	 * console.log(search.getStats().documentCount) // 0
	 * ```
	 */
	removeStale(currentPathIds: string[]): void {
		const existing = (this.db.query('SELECT path_id FROM documents').all() as any[])
			.map(r => r.path_id)

		const currentSet = new Set(currentPathIds)
		const stale = existing.filter((id: string) => !currentSet.has(id))

		for (const pathId of stale) {
			this.removeDocument(pathId)
		}
	}

	/**
	 * Check whether a document is new or its content changed since it was stored.
	 * Only `content` is compared: a change to `meta` or `title` alone returns false.
	 *
	 * @param doc - The document, with at least `pathId` and `content`
	 * @returns true when the document is not in the index or its content differs
	 *
	 * @example
	 * ```typescript
	 * const search = container.feature('semanticSearch', { dbPath: 'tmp/search.sqlite' })
	 * await search.initDb()
	 * const doc = { pathId: 'guides/repairs', content: 'How we fix a bicycle.' }
	 * console.log(search.needsReindex(doc)) // true (not stored yet)
	 * search.insertDocument(doc)
	 * console.log(search.needsReindex(doc)) // false
	 * ```
	 */
	needsReindex(doc: DocumentInput): boolean {
		const row = this.db.query('SELECT content_hash FROM documents WHERE path_id = ?').get(doc.pathId) as any
		if (!row) return true
		return row.content_hash !== contentHash(doc.content)
	}

	/**
	 * Same as `getStats()`.
	 */
	status(): IndexStatus {
		return this.getStats()
	}

	// ── Local Embeddings Install ────────────────────────────────────

	/**
	 * Download the .gguf weights for a supported local embedding model into
	 * ~/.cache/luca/models/. Skips the download when the weights already exist.
	 * Downloads to a temp file first, then renames atomically.
	 *
	 * @param modelName - Local model to fetch (default: the resolved embeddingModel)
	 * @returns The absolute path to the weights file
	 *
	 * @example
	 * ```typescript
	 * const search = container.feature('semanticSearch', { embeddingProvider: 'local' })
	 * await search.downloadModelWeights() // fetches embedding-gemma-300M-Q8_0 if missing
	 * ```
	 */
	async downloadModelWeights(modelName: string = this.embeddingModel): Promise<string> {
		const source = MODEL_SOURCES[modelName]
		if (!source) {
			throw new Error(
				`No download source for model "${modelName}". ` +
				`Valid local models: ${VALID_LOCAL_MODELS.join(', ')}`
			)
		}

		const modelPath = resolveModelPath(modelName)
		if (existsSync(modelPath)) return modelPath

		const { mkdir, rename, writeFile, rm } = await import('node:fs/promises')
		await mkdir(dirname(modelPath), { recursive: true })

		const response = await fetch(source)
		if (!response.ok) {
			throw new Error(`Failed to download ${modelName} weights from ${source}: HTTP ${response.status}`)
		}

		const tmpPath = `${modelPath}.download-${process.pid}`
		try {
			const data = new Uint8Array(await response.arrayBuffer())
			await writeFile(tmpPath, data)
			await rename(tmpPath, modelPath)
		} catch (err) {
			await rm(tmpPath, { force: true }).catch(() => {})
			throw err
		}

		return modelPath
	}

	/**
	 * Download the llama-server binary into `~/.luca/llama-cpp/` and the
	 * embedding model weights so local embeddings work turnkey. Runs once per
	 * machine, never touches the project. Same as `luca setup --local-embeddings`.
	 *
	 * @param _cwd - unused, accepted for backward compatibility (older versions installed into the project's node_modules)
	 *
	 * @example
	 * ```typescript
	 * // (no-run) downloads the llama-server binary and the model weights
	 * const search = container.feature('semanticSearch', { embeddingProvider: 'local' })
	 * await search.installLocalEmbeddings()
	 * const [vector] = await search.embed(['hello'])
	 * console.log(vector.length) // 768
	 * ```
	 */
	async installLocalEmbeddings(_cwd?: string): Promise<void> {
		// llama-server is the local inference substrate — the binary plus the
		// model weights are all local embeddings need.
		const llama = (this.container as any).feature('llamaServer')
		await llama.downloadBinary()

		const localModel = this.options.embeddingProvider === 'local'
			? this.embeddingModel
			: PROVIDER_DEFAULT_MODELS.local
		await this.downloadModelWeights(localModel)
	}

	// ── Lifecycle ───────────────────────────────────────────────────

	/**
	 * Close the database file and drop the embedding connection. After this the
	 * other methods throw until `initDb()` runs again.
	 *
	 * @example
	 * ```typescript
	 * const search = container.feature('semanticSearch', { dbPath: 'tmp/search.sqlite' })
	 * await search.initDb()
	 * await search.close()
	 * console.log(search.state.get('dbReady')) // false
	 * ```
	 */
	async close(): Promise<void> {
		await this.disposeModel()
		if (this._db) {
			this._db.close()
			this._db = null
		}
		this.state.set('dbReady', false)
	}
}

export default SemanticSearch
