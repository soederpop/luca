/**
 * The servers of the project's `servers` registry, started and stopped
 * from the servers tile. Each start is a child `luca serve <name>` (or
 * `luca mcp --transport http`), the same way the CLI starts it, so the
 * project's luca.serve.ts, endpoints/ and public/ apply, and a crash in
 * the server never takes the host down.
 *
 * Servers the project's own code started inside the host's container are
 * listed too, and can be stopped from here.
 *
 * A server the workbench starts binds 127.0.0.1 unless a host is given,
 * and every one of them stops when the host closes.
 */
import { allHelperInstances } from '../container.js'
import type { CommandRuns, RunView } from './runs.js'
import type { Origins } from './views.js'

export type ServerOption = { name: string; type: string; description: string }

export type ServerKind = {
	id: string
	/** `servers.express`. */
	title: string
	summary: string
	options: ServerOption[]
	/** What the start prompt says: how to type the options. */
	optionsHint: string
	/** The inspector tile of this server class. */
	address: string
	/** How many instances of it are listening now. */
	running: number
	origin?: any
}

export type ServerInstance = {
	/** The instance's uuid. */
	key: string
	id: string
	/** `express :3000`. */
	title: string
	status: 'starting' | 'listening' | 'stopped' | 'failed'
	port: number | null
	host: string | null
	/** `http://localhost:3000`, when there is something to open. */
	url: string | null
	/** `workbench`: started from this tile. `project`: the project's own code made it. */
	by: 'workbench' | 'project'
	/** The run of the child process, for its log. Null for a project's own server. */
	runId: string | null
	/** The options it was made with, as one line. */
	optionsText: string
	/** Its state, as short `key value` pairs. */
	state: Array<{ name: string; value: string }>
	error: string | null
	startedAt: number | null
}

export type ServersView = { kinds: ServerKind[]; instances: ServerInstance[]; text: string }

type Tracked = {
	key: string
	id: string
	options: Record<string, any>
	port: number | null
	host: string
	runId: string | null
	display: string | null
	status: ServerInstance['status']
	error: string | null
	startedAt: number
	/** Hears the child's exit, for a stop that waits on it. */
	exited?: () => void
}

const START_TIMEOUT_MS = 120_000
const STOP_WAIT_MS = 5000

/** Servers `luca serve` refuses, and the command that starts them instead. */
const OWN_COMMAND: Record<string, string> = { mcp: 'mcp' }

/**
 * The options as command-line flags: `cors=false` is `--no-cors`, an array
 * is one comma list. An object has no flag form; it belongs in the setup
 * module's `options` export. Throws with a line to show.
 */
export function serverOptionFlags(options: Record<string, any>, kebab: (s: string) => string = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()): string[] {
	const out: string[] = []
	for (const [key, value] of Object.entries(options)) {
		if (value === undefined || value === null) continue
		const flag = `--${kebab(key)}`
		if (value === true) out.push(flag)
		else if (value === false) out.push(`--no-${kebab(key)}`)
		else if (Array.isArray(value)) out.push(flag, value.map(String).join(','))
		else if (typeof value === 'object') throw new Error(`${key} is an object, and a command line cannot carry it. Put it in luca.serve.ts as export const options`)
		else out.push(flag, String(value))
	}
	return out
}

function firstLine(text: unknown, max = 220): string {
	const s = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
	const m = /^(.{20,}?[.!?])(\s|$)/.exec(s)
	const line = m ? m[1]! : s
	return line.length > max ? line.slice(0, max - 1) + '…' : line
}

function short(value: any): string {
	if (value === null || value === undefined) return String(value)
	if (typeof value === 'string') return value.length > 80 ? value.slice(0, 79) + '…' : value
	if (typeof value === 'number' || typeof value === 'boolean') return String(value)
	try {
		const text = JSON.stringify(value)
		return text.length > 80 ? text.slice(0, 79) + '…' : text
	} catch {
		return '[object]'
	}
}

/**
 * The options the user typed, as an object. Empty: none. A number: the
 * port. A JSON object: as is. `port=3001 cors=false`: pairs, values read
 * as JSON when they are JSON. Throws with a line to show otherwise.
 */
export function parseServerOptions(text: unknown): Record<string, any> {
	if (text && typeof text === 'object' && !Array.isArray(text)) return { ...(text as any) }
	const raw = typeof text === 'string' ? text.trim() : typeof text === 'number' ? String(text) : ''
	if (!raw) return {}
	if (/^\d+$/.test(raw)) return { port: Number(raw) }
	if (raw.startsWith('{')) {
		let value: any
		try { value = JSON.parse(raw) } catch { throw new Error('The options are not valid JSON') }
		if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('The options must be a JSON object')
		return value
	}
	const out: Record<string, any> = {}
	for (const word of raw.split(/\s+/)) {
		const eq = word.indexOf('=')
		if (eq <= 0) throw new Error(`Cannot read "${word}". Type a port, name=value pairs, or a JSON object`)
		const value = word.slice(eq + 1)
		try { out[word.slice(0, eq)] = JSON.parse(value) } catch { out[word.slice(0, eq)] = value }
	}
	return out
}

export class ServerControl {
	private tracked = new Map<string, Tracked>()
	private notifyTimer: any

	constructor(private container: any, private runs: CommandRuns, private emit: (frame: any) => void, private origins?: () => Origins) {}

	private introspection(id: string): any {
		try { return this.container.servers.introspect(id) } catch { return undefined }
	}

	/** One `servers` frame after a burst of changes. */
	private changed() {
		clearTimeout(this.notifyTimer)
		this.notifyTimer = setTimeout(() => { try { this.emit({ type: 'servers', at: Date.now() }) } catch {} }, 60)
	}

	private urlOf(id: string, port: number | null, host: string | null, transport?: unknown): string | null {
		if (!port) return null
		const name = !host || host === '0.0.0.0' || host === '127.0.0.1' || host === '::' ? 'localhost' : host
		if (id === 'websocket') return `ws://${name}:${port}`
		if (id === 'mcp') return transport === 'http' ? `http://${name}:${port}/mcp` : null
		return `http://${name}:${port}`
	}

	private optionsText(options: Record<string, any>): string {
		const shown = { ...options }
		for (const key of ['cached', '_cacheKey', 'name']) delete shown[key]
		return Object.keys(shown).length ? Object.entries(shown).map(([k, v]) => `${k}=${short(v)}`).join('  ') : 'default options'
	}

	/** A child the servers tile started. */
	private trackedRow(t: Tracked): ServerInstance {
		const shown = t.status === 'listening' || t.status === 'starting'
		return {
			key: t.key,
			id: t.id,
			title: `${t.id}${shown && t.port ? ` :${t.port}` : ''}`,
			status: t.status,
			port: shown ? t.port : null,
			host: t.host,
			url: t.status === 'listening' ? this.urlOf(t.id, t.port, t.host, 'http') : null,
			by: 'workbench',
			runId: t.runId,
			optionsText: this.optionsText(t.options),
			state: t.display ? [{ name: 'command', value: t.display }] : [],
			error: t.error,
			startedAt: t.startedAt,
		}
	}

	/** A server instance the project's own code made in the host's container. */
	private projectRow(instance: any, id: string): ServerInstance {
		let state: Record<string, any> = {}
		try { state = { ...(instance.state?.current ?? {}) } } catch {}
		let options: Record<string, any> = {}
		try { options = { ...(instance.options ?? {}) } } catch {}
		const port = typeof state.port === 'number' ? state.port : typeof options.port === 'number' ? options.port : null
		const host = typeof options.host === 'string' ? options.host : null
		return {
			key: String(instance.uuid),
			id,
			title: `${id}${port ? ` :${port}` : ''}`,
			status: 'listening',
			port,
			host,
			url: this.urlOf(id, port, host, state.transport),
			by: 'project',
			runId: null,
			optionsText: this.optionsText(options),
			state: Object.entries(state).filter(([k]) => !['port', 'listening'].includes(k)).slice(0, 8).map(([name, value]) => ({ name, value: short(value) })),
			error: null,
			startedAt: null,
		}
	}

	/** Server instances the project's own code made, that listen now. */
	private others(): Array<{ instance: any; id: string }> {
		const out: Array<{ instance: any; id: string }> = []
		let all: any[] = []
		try { all = allHelperInstances() as any[] } catch {}
		for (const h of all) {
			try {
				const shortcut = String(h?.shortcut ?? '')
				if (!shortcut.startsWith('servers.')) continue
				if (h.context?.container && h.context.container !== this.container) continue
				if (!h.state?.get?.('listening')) continue
				out.push({ instance: h, id: shortcut.slice('servers.'.length) })
			} catch {}
		}
		return out
	}

	get view(): ServersView {
		const instances: ServerInstance[] = [
			...[...this.tracked.values()].map((t) => this.trackedRow(t)),
			...this.others().map((o) => this.projectRow(o.instance, o.id)),
		]
		const ids: string[] = [...(this.container.servers?.available ?? [])].sort()
		const origins = this.origins?.()
		const kinds: ServerKind[] = ids.map((id) => {
			const docs = this.introspection(id)
			const options: ServerOption[] = Object.entries<any>(docs?.options ?? {})
				// A function or a hook is not something to type on one line.
				.filter(([, raw]) => !['any', 'function'].includes(String(raw?.type ?? '')))
				.map(([name, raw]) => ({ name, type: String(raw?.type ?? 'unknown'), description: firstLine(raw?.description, 160) }))
			const names = options.map((o) => o.name)
			return {
				id,
				title: `servers.${id}`,
				summary: firstLine(docs?.description),
				options,
				optionsHint: `empty for defaults, a port, or ${names.slice(0, 3).map((n) => `${n}=…`).join(' ') || 'name=value'}`,
				address: `helper/servers/${encodeURIComponent(id)}`,
				running: instances.filter((i) => i.id === id && i.status === 'listening').length,
				...(origins ? { origin: origins.of('servers', id) } : {}),
			}
		})
		const up = instances.filter((i) => i.status === 'listening').length
		return { kinds, instances, text: up ? `${up} listening` : 'none listening' }
	}

	/** Start a child for this server. Answers at once; the start goes on and a `servers` frame follows. */
	start(id: string, optionsInput: unknown): { status: number; body: any } {
		if (!this.container.servers?.has?.(id)) return { status: 404, body: { error: `unknown server: ${id}` } }
		let options: Record<string, any>
		try { options = parseServerOptions(optionsInput) } catch (err: any) { return { status: 400, body: { error: String(err?.message ?? err) } } }
		const command = OWN_COMMAND[id] ?? 'serve'
		// The host's stdin and stdout are its line to the app. A stdio MCP server would take them.
		if (id === 'mcp') {
			if (options.transport !== undefined && options.transport !== 'http') return { status: 400, body: { error: 'The workbench cannot start an MCP server on stdio. Use transport=http.' } }
			delete options.transport
		}
		const { port, host = '127.0.0.1', ...rest } = options
		if (port !== undefined && typeof port !== 'number') return { status: 400, body: { error: 'port must be a number' } }
		let flags: string[]
		try { flags = serverOptionFlags(rest, this.container.utils?.stringUtils?.kebabCase) } catch (err: any) { return { status: 400, body: { error: String(err?.message ?? err) } } }

		const t: Tracked = {
			key: String(this.container.utils?.uuid?.() ?? `${Date.now()}-${Math.random()}`),
			id, options, port: port ?? null, host: String(host),
			runId: null, display: null, status: 'starting', error: null, startedAt: Date.now(),
		}
		this.tracked.set(t.key, t)
		void this.begin(t, command, flags).catch((err: any) => this.fail(t, String(err?.message ?? err)))
		this.changed()
		return { status: 200, body: { ok: true, instance: this.trackedRow(t) } }
	}

	private async begin(t: Tracked, command: string, flags: string[]) {
		const networking = this.container.feature('networking')
		// A port someone holds fails here, not after a child starts and the probe
		// mistakes the other process for it.
		if (t.port !== null) {
			if (!await networking.isPortOpen(t.port)) return this.fail(t, `Port ${t.port} is already in use.`)
		} else {
			// No port asked for: the first free one, so a second instance is not an error.
			t.port = Number(await networking.findOpenPort(command === 'mcp' ? 3001 : 3000))
		}
		if (!this.tracked.has(t.key)) return
		const args = command === 'mcp'
			? ['--transport', 'http', '--port', String(t.port), '--host', t.host, ...flags]
			: [t.id, '--port', String(t.port), '--host', t.host, '--no-open', ...flags]
		const run = this.runs.start(command, args, (v) => this.exited(t, v))
		t.runId = run.runId
		t.display = run.display
		this.changed()
		await this.probe(t, run.runId)
	}

	/** Listening once the port is taken while the child still runs. */
	private async probe(t: Tracked, runId: string) {
		const networking = this.container.feature('networking')
		const deadline = Date.now() + START_TIMEOUT_MS
		while (Date.now() < deadline) {
			if (t.runId !== runId || t.status !== 'starting') return
			if (t.port && !await networking.isPortOpen(t.port)) {
				if (t.status === 'starting') { t.status = 'listening'; this.changed() }
				return
			}
			await new Promise((r) => setTimeout(r, 150))
		}
		if (t.status === 'starting') {
			this.fail(t, `no answer on :${t.port} after ${START_TIMEOUT_MS / 1000}s`)
			this.runs.stop(runId)
		}
	}

	private fail(t: Tracked, error: string) {
		t.status = 'failed'
		t.error = error
		this.changed()
	}

	private exited(t: Tracked, v: RunView) {
		const wait = t.exited
		t.exited = undefined
		if (v.stopped) {
			this.tracked.delete(t.key)
			this.changed()
		} else if (t.status !== 'failed') {
			this.fail(t, this.runs.tail(v.runId) || v.statusText)
		}
		wait?.()
	}

	/** Stop an instance. One the workbench started leaves the list once its child is gone. */
	async stop(key: string): Promise<{ status: number; body: any }> {
		const t = this.tracked.get(key)
		if (t) {
			const running = t.runId ? this.runs.get(t.runId)?.status === 'running' : false
			if (!running) {
				this.tracked.delete(key)
				this.changed()
				return { status: 200, body: { ok: true } }
			}
			const gone = new Promise<void>((resolve) => { t.exited = resolve })
			this.runs.stop(t.runId!)
			await Promise.race([gone, new Promise((r) => setTimeout(r, STOP_WAIT_MS))])
			this.tracked.delete(key)
			this.changed()
			return { status: 200, body: { ok: true } }
		}
		const other = this.others().find((o) => String(o.instance.uuid) === key)
		if (!other) return { status: 404, body: { error: 'no such server instance' } }
		try {
			await other.instance.stop()
		} catch (err: any) {
			return { status: 500, body: { error: String(err?.message ?? err) } }
		} finally {
			this.changed()
		}
		return { status: 200, body: { ok: true } }
	}

	/** Stop everything the workbench started. For the host's close. */
	async stopAll(): Promise<void> {
		clearTimeout(this.notifyTimer)
		const all = [...this.tracked.values()]
		this.tracked.clear()
		for (const t of all) if (t.runId) this.runs.stop(t.runId)
	}
}
