import { z } from 'zod'
import { Feature } from '../../feature.js'
import { FeatureStateSchema, FeatureOptionsSchema } from '../../schemas/base.js'

export const WorkerCacheStateSchema = FeatureStateSchema.extend({
	backend: z.enum(['d1', 'memory']).describe('Where values are kept: a D1 database, or isolate memory when no database is bound'),
})
export type WorkerCacheState = z.infer<typeof WorkerCacheStateSchema>

export const WorkerCacheOptionsSchema = FeatureOptionsSchema.extend({
	binding: z.string().default('DB').describe('Name of the D1 binding on the Worker env'),
	table: z.string().default('luca_cache').describe('Table that holds the key/value rows. Created on first use'),
	path: z.string().optional().describe('Accepted for parity with the node diskCache and ignored: a Worker has no folders'),
})
export type WorkerCacheOptions = z.infer<typeof WorkerCacheOptionsSchema>

/** The part of the D1 binding this feature uses. */
export interface D1Like {
	prepare(sql: string): {
		bind(...values: any[]): {
			first<T = any>(): Promise<T | null>
			run(): Promise<any>
			all<T = any>(): Promise<{ results: T[] }>
		}
	}
}

/**
 * A key/value store for a Worker, kept in a Cloudflare D1 database.
 *
 * It has the methods of the node `diskCache` feature that luca's own code
 * uses (`get`, `set`, `has`, `rm`, `keys`, `clearAll`), and the Worker
 * container answers `container.feature('diskCache')` with it. That is how the
 * `conversationHistory` feature saves conversations at the edge with no change.
 *
 * D1 is used and not KV because KV is eventually consistent: a turn saved in
 * one location can be missing from a read in another for up to a minute, which
 * loses chat history. D1 reads see the last write.
 *
 * With no D1 binding the store falls back to isolate memory and warns once.
 * Memory is lost when Cloudflare recycles the isolate.
 *
 * @example
 * ```ts
 * const cache = container.feature('diskCache')
 * await cache.set('greeting', { text: 'hello' })
 * const value = await cache.get('greeting', true)   // { text: 'hello' }
 * ```
 */
export class WorkerCache extends Feature<WorkerCacheState, WorkerCacheOptions> {
	static override shortcut = 'features.workerCache' as const
	static override stability = 'experimental' as const
	static override category = 'data-storage' as const
	static override stateSchema = WorkerCacheStateSchema
	static override optionsSchema = WorkerCacheOptionsSchema
	static { Feature.register(this as any, 'workerCache') }

	private _memory = new Map<string, { value: string; expiresAt: number | null }>()
	private _ready?: Promise<void>
	private _readyFor?: D1Like
	private _warned = false

	override get initialState(): WorkerCacheState {
		return { ...super.initialState, backend: 'memory' }
	}

	private get _table(): string {
		const table = this.options.table || 'luca_cache'
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) throw new Error(`workerCache: "${table}" is not a valid table name`)
		return table
	}

	/** The D1 database bound to this Worker, or undefined. */
	get db(): D1Like | undefined {
		const db = (this.container as any).env?.[this.options.binding || 'DB']
		return db && typeof db.prepare === 'function' ? db : undefined
	}

	private async _database(): Promise<D1Like | undefined> {
		const db = this.db
		if (!db) {
			if (!this._warned) {
				this._warned = true
				console.warn(`[luca] no D1 binding named "${this.options.binding || 'DB'}": the cache is in memory and will not survive an isolate restart`)
			}
			this.state.set('backend', 'memory')
			return undefined
		}
		// The env object can differ between requests, so key the table check on the binding itself.
		if (this._readyFor !== db) {
			this._readyFor = db
			this._ready = db.prepare(
				`CREATE TABLE IF NOT EXISTS ${this._table} (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER, updated_at INTEGER NOT NULL)`,
			).bind().run().then(() => undefined)
			this._ready.catch(() => { this._readyFor = undefined })
		}
		await this._ready
		this.state.set('backend', 'd1')
		return db
	}

	/** Whether a key holds a value that has not expired. */
	async has(key: string): Promise<boolean> {
		const db = await this._database()
		if (!db) {
			const entry = this._memory.get(key)
			if (!entry) return false
			if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) { this._memory.delete(key); return false }
			return true
		}
		const row = await db.prepare(`SELECT 1 AS found FROM ${this._table} WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)`).bind(key, Date.now()).first()
		return !!row
	}

	/**
	 * Read a value.
	 *
	 * @param key - The key
	 * @param json - Parse the stored text as JSON
	 * @throws When the key is missing or expired, like the node diskCache. Call has() first
	 */
	async get(key: string, json = false): Promise<any> {
		const db = await this._database()
		let text: string | undefined
		if (!db) {
			if (await this.has(key)) text = this._memory.get(key)!.value
		} else {
			const row = await db.prepare(`SELECT value FROM ${this._table} WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)`).bind(key, Date.now()).first<{ value: string }>()
			text = row?.value
		}
		if (text === undefined) throw new Error(`No cache entry found for key "${key}"`)
		if (!json) return text
		try {
			return JSON.parse(text)
		} catch {
			return { error: 'parse error ' }
		}
	}

	/**
	 * Store a value. Anything that is not a string is stored as JSON.
	 *
	 * @param key - The key
	 * @param value - A string, or any JSON-serializable value
	 * @param meta - `{ ttl }` in seconds makes the entry expire. Other keys are ignored
	 */
	async set(key: string, value: any, meta?: { ttl?: number } & Record<string, any>): Promise<void> {
		const text = typeof value === 'string' ? value : JSON.stringify(value)
		const expiresAt = typeof meta?.ttl === 'number' ? Date.now() + meta.ttl * 1000 : null
		const db = await this._database()
		if (!db) {
			this._memory.set(key, { value: text, expiresAt })
			return
		}
		await db.prepare(
			`INSERT INTO ${this._table} (key, value, expires_at, updated_at) VALUES (?, ?, ?, ?) ` +
			`ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
		).bind(key, text, expiresAt, Date.now()).run()
	}

	/** Remove a key. Removing a missing key is not an error. */
	async rm(key: string): Promise<void> {
		const db = await this._database()
		if (!db) { this._memory.delete(key); return }
		await db.prepare(`DELETE FROM ${this._table} WHERE key = ?`).bind(key).run()
	}

	/**
	 * Every key that has not expired.
	 *
	 * @param prefix - Only keys that start with this text
	 */
	async keys(prefix = ''): Promise<string[]> {
		const db = await this._database()
		if (!db) {
			const now = Date.now()
			return [...this._memory.entries()]
				.filter(([key, entry]) => key.startsWith(prefix) && (entry.expiresAt === null || entry.expiresAt > now))
				.map(([key]) => key)
				.sort()
		}
		// substr and not LIKE, so "%" and "_" in a prefix are plain characters.
		const { results } = await db.prepare(
			`SELECT key FROM ${this._table} WHERE substr(key, 1, ?) = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY key`,
		).bind(prefix.length, prefix, Date.now()).all<{ key: string }>()
		return results.map((row) => row.key)
	}

	/** Alias for keys(). */
	async listKeys(prefix = ''): Promise<string[]> {
		return this.keys(prefix)
	}

	/**
	 * Remove every entry.
	 *
	 * @param confirm - Must be true
	 */
	async clearAll(confirm = false): Promise<this> {
		if (confirm !== true) throw new Error('Must confirm with clearAll(true)')
		const db = await this._database()
		if (!db) this._memory.clear()
		else await db.prepare(`DELETE FROM ${this._table}`).bind().run()
		return this
	}
}

export default WorkerCache
