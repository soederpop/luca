/**
 * Map tiles for canvas pages.
 *
 * A canvas page cannot load a public tile server: its CSP and Luca Desktop's
 * content rules allow only the host, loopback, Tailscale and unpkg. So the
 * host fetches each tile and the page reads it from its own origin
 * (`/canvas/tiles/<source>/<z>/<x>/<y>.png`).
 *
 * Tiles are kept on disk, one cache folder per source, shared by every
 * project: `<cacheDir>/map-tiles/<source>` (`~/.cache/luca/map-tiles/openstreetmap`).
 *
 * This is for light viewing. A tile server's usage policy forbids bulk
 * downloads, so fetches go two at a time and a budget stops a page that asks
 * for too many new tiles.
 */

/** A tile server the host may fetch from. */
export type TileSource = {
	id: string
	title: string
	/** URL template with `{z}`, `{x}`, `{y}`. */
	url: string
	/** Text the map must show. A tile server's license asks for it. */
	attribution: string
	maxZoom: number
}

export const TILE_SOURCES: Record<string, TileSource> = {
	openstreetmap: {
		id: 'openstreetmap',
		title: 'OpenStreetMap standard tiles',
		url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
		attribution: '© OpenStreetMap contributors',
		maxZoom: 19,
	},
}

export const DEFAULT_TILE_SOURCE = 'openstreetmap'

/** OpenStreetMap's tile policy asks for at least 7 days. Tiles change slowly. */
const TILE_TTL_SECONDS = 30 * 24 * 60 * 60
const MAX_TILE_BYTES = 2_000_000
const FETCH_TIMEOUT_MS = 15_000
/** Fetches from one tile server at a time. */
const MAX_PARALLEL = 2
/** New tiles (not in the cache) a host may fetch per window. Viewing needs far fewer; a download loop hits it. */
const BUDGET_TILES = 600
const BUDGET_WINDOW_MS = 5 * 60 * 1000

export type TileRequest = { source: string; z: number; x: number; y: number }

/**
 * `['openstreetmap', '3', '1', '2.png']` as a tile request. Undefined for
 * anything else: a source that is not in the table, a number out of range. Pure.
 */
export function parseTilePath(segments: string[], sources: Record<string, TileSource> = TILE_SOURCES): TileRequest | undefined {
	if (segments.length !== 4) return undefined
	const [source, zText, xText, yFile] = segments as [string, string, string, string]
	const known = Object.prototype.hasOwnProperty.call(sources, source) ? sources[source] : undefined
	if (!known) return undefined
	const yText = /^(\d{1,7})\.png$/.exec(yFile)?.[1]
	if (!yText || !/^\d{1,2}$/.test(zText) || !/^\d{1,7}$/.test(xText)) return undefined
	const z = Number(zText), x = Number(xText), y = Number(yText)
	if (z > known.maxZoom) return undefined
	const size = 2 ** z
	if (x >= size || y >= size) return undefined
	return { source, z, x, y }
}

/** A source's URL for one tile. Pure. */
export function tileUrl(template: string, z: number, x: number, y: number): string {
	return template.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y))
}

/** What a page needs to draw a source: no server URL, the page never sees it. Pure. */
export function tileSourcesForPage(sources: Record<string, TileSource> = TILE_SOURCES): Record<string, { title: string; attribution: string; maxZoom: number }> {
	const out: Record<string, { title: string; attribution: string; maxZoom: number }> = {}
	for (const s of Object.values(sources)) out[s.id] = { title: s.title, attribution: s.attribution, maxZoom: s.maxZoom }
	return out
}

export type TileAnswer = { status: number; type: string; body: Buffer | string; cached?: boolean }

type Fetcher = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; headers: { get(name: string): string | null }; arrayBuffer(): Promise<ArrayBuffer> }>

export class MapTiles {
	private sources: Record<string, TileSource>
	private fetcher: Fetcher
	/** Tiles being fetched now, so two requests for one tile make one fetch. */
	private inFlight = new Map<string, Promise<TileAnswer>>()
	private running = 0
	private waiting: Array<() => void> = []
	/** When each recent upstream fetch started, for the budget. */
	private fetched: number[] = []

	constructor(
		private container: any,
		private opts: {
			lucaVersion: string
			sources?: Record<string, TileSource>
			fetch?: Fetcher
			/** Where the source folders go. Default `<cacheDir>/map-tiles`. */
			cacheRoot?: string
		},
	) {
		this.sources = opts.sources ?? sourcesFromEnv()
		this.fetcher = opts.fetch ?? ((url, init) => fetch(url, init))
	}

	/** The cache folder of one source. The folder is named after the source, so it is clear whose tiles it holds. */
	cacheDir(source: string): string {
		const root = this.opts.cacheRoot ?? this.container.paths.resolve(this.container.feature('os').cacheDir, 'map-tiles')
		return this.container.paths.resolve(root, source)
	}

	private cache(source: string) {
		return this.container.feature('diskCache', { path: this.cacheDir(source), ttl: TILE_TTL_SECONDS })
	}

	/** One tile: from the disk cache, else from the source (and then kept). */
	async get(want: TileRequest): Promise<TileAnswer> {
		const source = this.sources[want.source]
		if (!source) return { status: 404, type: 'text/plain', body: `no tile source ${want.source}` }
		const key = `${want.z}/${want.x}/${want.y}`
		const cache = this.cache(source.id)
		// A miss rejects. diskCache gives bytes back as the Buffer they were stored as.
		try {
			const kept = await cache.get(key)
			if (Buffer.isBuffer(kept) && kept.length) return { status: 200, type: 'image/png', body: kept, cached: true }
		} catch {}

		const flightKey = `${source.id}/${key}`
		const flying = this.inFlight.get(flightKey)
		if (flying) return flying
		const flight = this.fetchTile(source, want, cache, key).finally(() => this.inFlight.delete(flightKey))
		this.inFlight.set(flightKey, flight)
		return flight
	}

	private async fetchTile(source: TileSource, want: TileRequest, cache: any, key: string): Promise<TileAnswer> {
		const now = Date.now()
		this.fetched = this.fetched.filter((at) => now - at < BUDGET_WINDOW_MS)
		if (this.fetched.length >= BUDGET_TILES) {
			return { status: 429, type: 'text/plain', body: `too many new map tiles: at most ${BUDGET_TILES} in ${BUDGET_WINDOW_MS / 60000} minutes. Tiles already seen still load.` }
		}
		this.fetched.push(now)

		await this.takeSlot()
		const abort = new AbortController()
		const timer = setTimeout(() => abort.abort(), FETCH_TIMEOUT_MS)
		try {
			const res = await this.fetcher(tileUrl(source.url, want.z, want.x, want.y), {
				// A tile server needs to know which application asks.
				headers: { 'user-agent': `luca-workbench/${this.opts.lucaVersion} (Luca Desktop canvas map tiles)`, accept: 'image/png' },
				signal: abort.signal,
			})
			if (!res.ok) return { status: res.status === 404 ? 404 : 502, type: 'text/plain', body: `${source.id} answered ${res.status}` }
			const type = String(res.headers.get('content-type') || '')
			if (!type.startsWith('image/')) return { status: 502, type: 'text/plain', body: `${source.id} did not answer with an image` }
			const bytes = Buffer.from(await res.arrayBuffer())
			if (!bytes.length || bytes.length > MAX_TILE_BYTES) return { status: 502, type: 'text/plain', body: `${source.id} answered a tile of ${bytes.length} bytes` }
			try { await cache.set(key, bytes) } catch (err: any) {
				console.error(`[workbench] could not cache map tile ${source.id}/${key}: ${err?.message}`)
			}
			return { status: 200, type: 'image/png', body: bytes, cached: false }
		} catch (err: any) {
			return { status: 502, type: 'text/plain', body: `could not reach ${source.id}: ${err?.name === 'AbortError' ? 'timed out' : String(err?.message ?? err)}` }
		} finally {
			clearTimeout(timer)
			this.freeSlot()
		}
	}

	private takeSlot(): Promise<void> {
		if (this.running < MAX_PARALLEL) { this.running++; return Promise.resolve() }
		return new Promise((resolve) => this.waiting.push(resolve))
	}

	private freeSlot() {
		const next = this.waiting.shift()
		if (next) next()
		else this.running--
	}
}

/**
 * The sources, with `LUCA_WORKBENCH_TILE_URL` in place of OpenStreetMap's
 * address when it is set. Tests and check runs use it to point the host at a
 * stand-in tile server.
 */
function sourcesFromEnv(): Record<string, TileSource> {
	const url = process.env.LUCA_WORKBENCH_TILE_URL
	if (!url) return TILE_SOURCES
	return { ...TILE_SOURCES, openstreetmap: { ...TILE_SOURCES.openstreetmap!, url } }
}
