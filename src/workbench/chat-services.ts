/**
 * Chat service instances (`container.server('chatService')`) started and
 * stopped inside the workbench host's own container, for the chat services
 * tile. Each instance offers a chosen list of the project's assistants on
 * its own port. More than one may run at once.
 *
 * An instance binds 127.0.0.1, and every one of them stops when the host
 * closes.
 *
 * Each instance gets an express server of its own, made here and passed in
 * (`express`). Left to make one, the chat server asks the container for
 * `express` with its port and host, and the container hands a second chat
 * server on that port the first one's express, routes and token check
 * included, also after the first one stopped.
 *
 * That express server also serves the chat example at its root
 * (`chat-example.ts`): a one-file frontend for the instance, `exampleUrl`.
 */
import { mountChatExample } from './chat-example.js'

export type ChatServiceIsolation = 'inline' | 'process'

export type ChatServiceInstance = {
	/** The instance's uuid. */
	key: string
	/** `chat :4410`. */
	title: string
	status: 'starting' | 'listening' | 'stopped' | 'failed'
	port: number | null
	host: string
	/** `http://127.0.0.1:4410`: what a chatService client takes as `baseURL`. */
	url: string | null
	/** `ws://127.0.0.1:4410/api/chat/ws`. */
	wsUrl: string | null
	/** `http://127.0.0.1:4410/api/chat/health`. */
	healthUrl: string | null
	/** `http://127.0.0.1:4410/`: the example chat page this instance serves. */
	exampleUrl: string | null
	/** The assistants this instance offers. */
	assistants: string[]
	defaultAssistant: string
	isolation: ChatServiceIsolation
	/** A token is set. Its value is never in an answer. */
	hasToken: boolean
	sessions: number
	connections: number
	runningTurns: number
	error: string | null
	startedAt: number
}

export type ChatServiceSession = {
	sessionId: string
	assistant: string
	/** `idle` or `running`. */
	status: string
	subscribers: number
}

export type ChatServicesView = {
	instances: ChatServiceInstance[]
	isolations: ChatServiceIsolation[]
	defaultIsolation: ChatServiceIsolation
	/** One line when this luca's chat server lacks an option the tile sets. */
	notice: string | null
	text: string
}

export type ChatServiceSessionsView = { key: string; title: string; sessions: ChatServiceSession[]; text: string }

type Settings = { assistants: string[]; defaultAssistant: string; isolation: ChatServiceIsolation; token?: string; port?: number }
type Tracked = { instance: any; express: any; settings: Settings; status: ChatServiceInstance['status']; error: string | null; startedAt: number; off?: () => void }

const START_TIMEOUT_MS = 120_000
const HOST = '127.0.0.1'
/** Where the search for a free port starts. */
const FIRST_PORT = 4410
const ISOLATIONS: ChatServiceIsolation[] = ['process', 'inline']
/** Events of the server that change what a sessions list shows. */
const SESSION_EVENTS = ['sessionCreated', 'sessionClosed', 'subscribersChanged', 'turnStart', 'turnComplete', 'turnFailed']

/**
 * What a start request asks for, checked. `assistants` may be an array or
 * names split by commas or spaces. Throws with a line to show.
 */
export function readChatServiceStart(body: any, available: string[]): Settings {
	const raw = Array.isArray(body?.assistants) ? body.assistants : typeof body?.assistants === 'string' ? body.assistants.split(/[\s,]+/) : []
	const assistants = [...new Set<string>(raw.map((name: unknown) => String(name ?? '').trim()).filter(Boolean))]
	if (!assistants.length) throw new Error('Pick at least one assistant')
	const unknown = assistants.filter((name) => !available.includes(name))
	if (unknown.length) throw new Error(`No assistant named ${unknown.join(', ')}. This project has: ${available.join(', ') || '(none)'}`)

	const asked = typeof body?.defaultAssistant === 'string' ? body.defaultAssistant.trim() : ''
	if (asked && !assistants.includes(asked)) throw new Error(`The default assistant ${asked} is not one of ${assistants.join(', ')}`)

	const isolation = body?.isolation === undefined || body?.isolation === null || body?.isolation === '' ? 'process' : body.isolation
	if (!ISOLATIONS.includes(isolation)) throw new Error('isolation is inline or process')

	const settings: Settings = { assistants, defaultAssistant: asked || assistants[0]!, isolation }

	if (body?.port !== undefined && body?.port !== null && body?.port !== '') {
		const port = Number(body.port)
		if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The port is a number from 1 to 65535')
		settings.port = port
	}
	if (typeof body?.token === 'string' && body.token.trim()) settings.token = body.token.trim()
	return settings
}

/** One session of a chat server, in the shape of its own `GET /sessions`. */
export function sessionRow(session: any): ChatServiceSession {
	const subscribers = session?.subscribers
	return {
		sessionId: String(session?.id ?? session?.sessionId ?? ''),
		assistant: String(session?.assistantName ?? (typeof session?.assistant === 'string' ? session.assistant : '') ?? ''),
		status: typeof session?.status === 'string' ? session.status : session?.turn ? 'running' : 'idle',
		subscribers: typeof subscribers === 'number' ? subscribers : Number(subscribers?.size ?? subscribers?.length ?? 0),
	}
}

export class ChatServiceControl {
	private tracked = new Map<string, Tracked>()
	private notifyTimer: any
	private discovered?: Promise<any>
	/** Starts run one after another, so two of them never find the same free port. */
	private queue: Promise<unknown> = Promise.resolve()

	constructor(private container: any, private emit: (frame: any) => void, private opts: { lucaVersion?: string } = {}) {}

	/** One `chat-services` frame after a burst of changes. */
	private changed() {
		clearTimeout(this.notifyTimer)
		this.notifyTimer = setTimeout(() => { try { this.emit({ type: 'chat-services', at: Date.now() }) } catch {} }, 60)
	}

	private async available(): Promise<string[]> {
		const manager = this.container.feature('assistantsManager')
		this.discovered ??= Promise.resolve(manager.discover())
		try { await this.discovered } catch { this.discovered = undefined }
		return [...(manager.available ?? [])]
	}

	/** The option names this luca's chat server reads. */
	private get knownOptions(): string[] {
		try {
			const shape = this.container.servers.lookup('chatService')?.optionsSchema?.shape
			if (shape) return Object.keys(shape)
		} catch {}
		try { return Object.keys(this.container.servers.introspect('chatService')?.options ?? {}) } catch {}
		return []
	}

	private row(t: Tracked): ChatServiceInstance {
		let state: Record<string, any> = {}
		try { state = { ...(t.instance.state?.current ?? {}) } } catch {}
		const status: ChatServiceInstance['status'] = t.status === 'starting' || t.status === 'failed' ? t.status : state.listening ? 'listening' : 'stopped'
		const shown = status === 'listening' || status === 'starting'
		let bound: any
		try { bound = t.express.state?.get?.('listening') ? t.express.port : undefined } catch {}
		const port = !shown ? null : typeof bound === 'number' ? bound : t.settings.port ?? null
		let basePath = '/api/chat'
		try { basePath = String(t.instance.basePath || basePath) } catch {}
		const up = status === 'listening' && !!port
		const count = (name: string) => (typeof state[name] === 'number' ? state[name] : 0)
		return {
			key: String(t.instance.uuid),
			title: `chat${port ? ` :${port}` : ''}`,
			status,
			port,
			host: HOST,
			url: up ? `http://${HOST}:${port}` : null,
			wsUrl: up ? `ws://${HOST}:${port}${basePath}/ws` : null,
			healthUrl: up ? `http://${HOST}:${port}${basePath}/health` : null,
			exampleUrl: up ? `http://${HOST}:${port}/` : null,
			assistants: [...t.settings.assistants],
			defaultAssistant: t.settings.defaultAssistant,
			isolation: t.settings.isolation,
			hasToken: !!t.settings.token,
			sessions: count('sessions'),
			connections: count('connections'),
			runningTurns: count('runningTurns'),
			error: t.error,
			startedAt: t.startedAt,
		}
	}

	get view(): ChatServicesView {
		const instances = [...this.tracked.values()].map((t) => this.row(t))
		const known = this.knownOptions
		const missing = known.length ? ['assistants', 'isolation'].filter((name) => !known.includes(name)) : []
		const up = instances.filter((i) => i.status === 'listening').length
		return {
			instances,
			isolations: [...ISOLATIONS],
			defaultIsolation: 'process',
			notice: missing.length
				? `This luca's chat server has no ${missing.join(' or ')} option yet. ${missing.includes('assistants') ? 'An instance can open every assistant of the project, not only the ones picked. ' : ''}${missing.includes('isolation') ? 'Every session runs inline.' : ''}`.trim()
				: null,
			text: up ? `${up} listening` : 'none listening',
		}
	}

	/** Make an instance and start it. Answers once it is made; the start goes on and a `chat-services` frame follows. */
	async start(body: any): Promise<{ status: number; body: any }> {
		if (!this.container.servers?.has?.('chatService')) return { status: 404, body: { error: 'this luca has no chatService server' } }
		let settings: Settings
		try { settings = readChatServiceStart(body, await this.available()) } catch (err: any) { return { status: 400, body: { error: String(err?.message ?? err) } } }

		if (settings.port) {
			const holder = [...this.tracked.values()].map((t) => this.row(t)).find((row) => row.port === settings.port)
			if (holder) return { status: 409, body: { error: `${holder.title} already has port ${settings.port}` } }
		}

		let instance: any
		let express: any
		try {
			express = this.container.server('express', { host: HOST, cached: false })
			mountChatExample(express.app, this.container, this.opts)
			instance = this.container.server('chatService', {
				host: HOST,
				cached: false,
				express,
				defaultAssistant: settings.defaultAssistant,
				assistants: settings.assistants,
				isolation: settings.isolation,
				...(settings.token ? { token: settings.token } : {}),
			})
		} catch (err: any) {
			return { status: 400, body: { error: String(err?.message ?? err) } }
		}

		const t: Tracked = { instance, express, settings, status: 'starting', error: null, startedAt: Date.now() }
		const onChange = () => this.changed()
		try {
			instance.on?.('stateChange', onChange)
			for (const name of SESSION_EVENTS) instance.on?.(name, onChange)
			t.off = () => {
				instance.off?.('stateChange', onChange)
				for (const name of SESSION_EVENTS) instance.off?.(name, onChange)
			}
		} catch {}
		const key = String(instance.uuid)
		this.tracked.set(key, t)

		// No port asked for: the first free one, so a second instance, or a
		// port something else holds, is not an error.
		const begin = async () => {
			if (!this.tracked.has(key)) return
			let timer: any
			const run = async () => {
				let port = settings.port
				if (port) {
					if (!(await this.container.feature('networking').isPortOpen(port))) throw new Error(`Port ${port} is taken. Stop what holds it, or leave the port empty for a free one.`)
				} else {
					port = await this.freePort()
				}
				await express.start({ port, host: HOST })
				await instance.start()
			}
			try {
				await Promise.race([
					run(),
					new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer after ${START_TIMEOUT_MS / 1000}s`)), START_TIMEOUT_MS) }),
				])
				// Stopped while it started: do not leave it listening.
				if (!this.tracked.has(key)) { await this.halt(t); return }
				t.status = 'listening'
			} catch (err: any) {
				t.status = 'failed'
				t.error = String(err?.message ?? err)
				await this.halt(t)
			} finally {
				clearTimeout(timer)
				this.changed()
			}
		}
		this.queue = this.queue.then(begin, begin)
		this.changed()
		return { status: 200, body: { ok: true, instance: this.row(t) } }
	}

	/** The first port from 4410 that nothing holds. */
	private async freePort(): Promise<number> {
		return this.container.feature('networking').findOpenPort(FIRST_PORT)
	}

	/** Stop the chat server, then the express server it is mounted on. */
	private async halt(t: Tracked): Promise<void> {
		try { await t.instance.stop() } catch {}
		try { await t.express.stop() } catch {}
	}

	/** The instance by its key, or by its port. */
	private find(keyOrPort: string): [string, Tracked] | undefined {
		const direct = this.tracked.get(keyOrPort)
		if (direct) return [keyOrPort, direct]
		for (const [key, t] of this.tracked) if (String(this.row(t).port ?? '') === keyOrPort) return [key, t]
		return undefined
	}

	/** Stop an instance; it leaves the list. A failed one is only cleared. */
	async stop(keyOrPort: string): Promise<{ status: number; body: any }> {
		const found = this.find(keyOrPort)
		if (!found) return { status: 404, body: { error: 'no such chat service' } }
		const [key, t] = found
		// Out of the list first, so a start still in the queue does not go on.
		this.tracked.delete(key)
		try { t.off?.() } catch {}
		if (t.status !== 'failed') await this.halt(t)
		this.changed()
		return { status: 200, body: { ok: true } }
	}

	/** The sessions an instance holds in memory now. */
	sessions(keyOrPort: string): { status: number; body: any } {
		const found = this.find(keyOrPort)
		if (!found) return { status: 404, body: { error: 'no such chat service' } }
		const [key, t] = found
		let sessions: ChatServiceSession[] = []
		try {
			const held = t.instance.sessions
			const list: any[] = held instanceof Map ? [...held.values()] : Array.isArray(held) ? held : []
			sessions = list.map(sessionRow)
		} catch {}
		const running = sessions.filter((s) => s.status === 'running').length
		const view: ChatServiceSessionsView = {
			key,
			title: this.row(t).title,
			sessions,
			text: sessions.length ? `${sessions.length} session${sessions.length === 1 ? '' : 's'}${running ? `, ${running} running` : ''}` : 'no sessions',
		}
		return { status: 200, body: view }
	}

	/** Stop everything. For the host's close. */
	async stopAll(): Promise<void> {
		clearTimeout(this.notifyTimer)
		const all = [...this.tracked.values()]
		this.tracked.clear()
		await Promise.all(all.map(async (t) => {
			try { t.off?.() } catch {}
			try { await Promise.race([this.halt(t), new Promise((r) => setTimeout(r, 3000))]) } catch {}
		}))
	}
}
