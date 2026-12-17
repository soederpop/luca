/**
 * The workbench host: a token-guarded, 127.0.0.1-only HTTP + WebSocket server
 * that exposes the project's container (registries, helper docs, eval, live state).
 *
 * It never touches process.stdin or stdout, so tests can run it in-process.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'
import { z } from 'zod'
import { allHelperInstances } from '../container.js'
import { project, registryNames, registryStacks, allRegistryStacks, helperView, findLiveInstance, methodsOf, parseArgs, displayText, commandView } from './views.js'
import { ConsoleSessions } from './console.js'
import { ServerControl } from './servers.js'
import { ChatServiceControl } from './chat-services.js'
import { AiEnvironment } from './ai.js'
import { FirstRun } from './first-run.js'
import { WELCOME_SCENE, welcomeScene } from './welcome-scene.js'
import { CommandRuns, buildArgs } from './runs.js'
import { runTools, mergeTools } from './run-tools.js'
import { OriginIndex } from './origins.js'
import { planCopy, planBorrow, planUnborrow, planRemove, applyPlan } from './borrow.js'
import { pluginsView, planPlugin } from './plugins.js'
import type { Plan } from './changes.js'
import { EndpointIndex, ServeControl, endpointsView } from './endpoints.js'
import { DocsIndex, docsView, modelsView, docView, saveDoc, createDoc } from './docs.js'
import { ModelsEditor, runQuery } from './models.js'
import { ChatSessions, parseAbout } from './chat.js'
import { WorkbenchVoice } from './voice.js'
import { fileView, saveFile, listFiles } from './files.js'
import { ToolIndex, plainParams } from './tools.js'
import { CanvasHost } from './canvas.js'
import { Guides } from './guide.js'
import { recipesView, withoutRecipes } from './recipes.js'
// A side-effect import too: the module registers the `manuals` and `manualSession` features.
import './manual.js'
import type { Manuals } from './manual.js'
// A side-effect import too: the module registers the `clientWorkbench` feature.
import './clients.js'
import type { ClientWorkbench } from './clients.js'
import { AssistantEditor } from './assistant-editor.js'
import { helperSourceView, saveHelperSource } from './helper-source.js'
import { helperBrief } from './helper-brief.js'
import { refreshHelperDocs } from './helper-docs.js'
import { serveDesktopKit } from '../web/desktop/index.js'

export type WorkbenchHostOptions = {
	lucaVersion?: string
	/** Fixed token. Defaults to a fresh uuid without dashes. */
	token?: string
	/** Port to bind. Defaults to 0 (the OS picks a free one). */
	port?: number
	/** How to start a command child. Defaults to how this process started (`childPrefix()`). */
	childPrefix?: string[]
}

export type WorkbenchHost = {
	port: number
	token: string
	close(): Promise<void>
	/** Kill every command child now. Safe in a process `exit` handler. */
	killChildren(): void
}

const MAX_DEPTH = 6
const MAX_KEYS = 100
const MAX_ARRAY = 200
const MAX_STRING = 20_000
const MAX_BODY = 1_000_000
/** A chat send with attachments: base64 grows bytes by a third. */
const MAX_SEND_BODY = 700_000_000
/** A method call from the inspector gives up after this long. The call itself keeps running. */
const CALL_TIMEOUT_MS = 30_000

/** Turn any value into plain JSON. Handles cycles, functions, bigint, errors, maps, sets. Never throws. */
export function toJsonSafe(value: any, depth = 0, seen: WeakSet<object> = new WeakSet()): any {
	try {
		switch (typeof value) {
			case 'undefined': return null
			case 'function': return `[Function ${value.name || 'anonymous'}]`
			case 'symbol': return value.toString()
			case 'bigint': return value.toString()
			case 'number': return Number.isFinite(value) ? value : String(value)
			case 'string': return value.length > MAX_STRING ? value.slice(0, MAX_STRING) + `... [${value.length - MAX_STRING} more chars]` : value
			case 'boolean': return value
		}
		if (value === null) return null
		if (seen.has(value)) return '[Circular]'
		if (depth >= MAX_DEPTH) return `[${value?.constructor?.name || 'Object'}]`
		seen.add(value)
		try {
			if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack }
			if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString()
			if (value instanceof RegExp) return value.toString()
			if (value instanceof Map) return { __type: 'Map', entries: [...value.entries()].slice(0, MAX_ARRAY).map(([k, v]) => [toJsonSafe(k, depth + 1, seen), toJsonSafe(v, depth + 1, seen)]) }
			if (value instanceof Set) return { __type: 'Set', values: [...value.values()].slice(0, MAX_ARRAY).map((v) => toJsonSafe(v, depth + 1, seen)) }
			if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return `[${value.constructor.name} ${(value as any).byteLength} bytes]`
			if (Array.isArray(value)) {
				const out = value.slice(0, MAX_ARRAY).map((v) => toJsonSafe(v, depth + 1, seen))
				if (value.length > MAX_ARRAY) out.push(`... ${value.length - MAX_ARRAY} more items`)
				return out
			}
			// Helpers and the container are huge graphs. Show a short tag, not the graph.
			if (typeof value.shortcut === 'string' && value.state && typeof value.emit === 'function') return `[Helper ${value.shortcut}]`
			const out: Record<string, any> = {}
			let n = 0
			for (const key of Object.keys(value)) {
				if (n++ >= MAX_KEYS) { out['...'] = 'more keys omitted'; break }
				let v: any
				try { v = value[key] } catch (e: any) { v = `[Getter threw: ${e?.message}]` }
				out[key] = toJsonSafe(v, depth + 1, seen)
			}
			return out
		} finally {
			seen.delete(value)
		}
	} catch (err: any) {
		return `[Unserializable: ${err?.message}]`
	}
}

function describeType(value: any): string {
	if (value === null) return 'null'
	if (Array.isArray(value)) return 'array'
	if (typeof value === 'object') return value.constructor?.name || 'object'
	return typeof value
}

/** Same approach as `luca eval`: strip TS, scope container + enabled features + z, top-level await. */
async function runEval(container: any, code: string): Promise<any> {
	const vm = container.feature('vm')
	try {
		code = container.feature('transpiler').transformSync(code, { loader: 'ts' }).code
	} catch {
		// vm.run reports the real syntax error against the user's own code.
	}
	container.helpers.seedVirtualModules()
	const ctx: Record<string, any> = {
		container,
		z,
		require: vm.createRequireFor(container.paths.resolve('__workbench__.ts')),
	}
	for (const [name, instance] of Object.entries(container.enabledFeatures ?? {})) ctx[name] = instance

	try {
		const result = await vm.run(code, ctx)
		return { ok: true, result: toJsonSafe(result), type: describeType(result) }
	} catch (err: any) {
		const message = String(err?.message ?? err)
		let hint: string | undefined
		try { hint = vm.hintForEvalError(message, code) } catch {}
		return hint ? { ok: false, error: message, hint } : { ok: false, error: message }
	}
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
	const text = JSON.stringify(body)
	res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
	res.end(text)
}

function readBody(req: IncomingMessage, max = MAX_BODY): Promise<string> {
	return new Promise((resolve, reject) => {
		let size = 0
		const chunks: Buffer[] = []
		req.on('data', (c: Buffer) => {
			size += c.length
			if (size > max) { reject(new Error('body too large')); req.destroy(); return }
			chunks.push(c)
		})
		req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
		req.on('error', reject)
	})
}

export async function createWorkbenchHost(container: any, opts: WorkbenchHostOptions = {}): Promise<WorkbenchHost> {
	const token = opts.token || String(container.utils.uuid()).replace(/-/g, '')
	const lucaVersion = opts.lucaVersion || '0.0.0'

	await container.helpers.discoverAll()

	let boundPort = 0
	// `chat-<conversationId>` is a chat's console (`/console` in the chat):
	// `assistant` is that chat's live instance, looked up on every entry.
	// `client-<key>` is a client tile's console: `api` is that client instance.
	const consoles = new ConsoleSessions(container, (session) => {
		if (session.startsWith('client-')) {
			const instance = clientTile.instanceOf(session.slice('client-'.length))
			return instance ? { api: instance } : undefined
		}
		if (!session.startsWith('chat-')) return undefined
		const instance = chats.liveInstance(session.slice('chat-'.length))
		return instance ? { assistant: instance } : undefined
	})
	// Origins are read from disk once: a change to the project restarts the host.
	let originIndex: OriginIndex | undefined
	const origins = () => (originIndex ??= new OriginIndex(container))
	// Frames go through `broadcast`, which is defined below; runs start after it is.
	const runs = new CommandRuns(String(container.cwd), (frame) => broadcast(frame), opts.childPrefix)
	const endpointIndex = new EndpointIndex(container)
	const serve = new ServeControl(container, runs, (frame) => broadcast(frame))
	const docsIndex = new DocsIndex(container)
	const modelsEditor = new ModelsEditor(container, docsIndex)
	const chats = new ChatSessions(container, (frame) => broadcast(frame))
	const voice = new WorkbenchVoice(container, chats)
	const ai = new AiEnvironment(container)
	const servers = new ServerControl(container, runs, (frame) => broadcast(frame), () => origins())
	const clientTile = container.feature('clientWorkbench') as ClientWorkbench
	clientTile.origins = () => origins()
	clientTile.originsChanged = () => { originIndex = undefined }
	let clientsTimer: any
	clientTile.on('changed', () => {
		// One `clients` frame after a burst of calls.
		clearTimeout(clientsTimer)
		clientsTimer = setTimeout(() => { try { broadcast({ type: 'clients', at: Date.now() }) } catch {} }, 120)
	})
	clientTile.on('entry', (key: string, entry: any) => { try { broadcast({ type: 'clientLog', key, entry, at: Date.now() }) } catch {} })
	const chatServices = new ChatServiceControl(container, (frame) => broadcast(frame))
	const tools = new ToolIndex(container)
	const canvases = (container.feature('canvasHost') as CanvasHost).configure({
		broadcast: (frame) => broadcast(frame),
		lucaVersion,
		port: () => boundPort,
		callingChat: () => chats.callingChat,
		onlyBusyChat: () => chats.onlyBusyChat,
	})
	// The run tools: a chat starts, reads and stops shell commands as host runs.
	const fsFeature = container.feature('fs')
	const runToolsFor = (chat?: string) => runTools(runs, (frame) => broadcast(frame), {
		chat,
		projectDir: String(container.cwd),
		resolve: (...parts) => container.paths.resolve(...parts),
		isDirectory: (p) => { try { return fsFeature.isDirectory(p) } catch { return false } },
	})
	canvases.moreTools = runToolsFor
	chats.extraTools = (conversationId) => {
		// The canvas bundle's setup adds the canvas note to this chat's turns: keep it through the merge.
		const canvasTools = canvases.toTools({ chat: conversationId })
		return { ...mergeTools(canvasTools, runToolsFor(conversationId)), ...(canvasTools.setup ? { setup: canvasTools.setup } : {}) }
	}
	chats.agentMcpServers = (conversationId) => canvases.agentMcpServers(conversationId)
	chats.chatMcpUrl = (key) => `http://127.0.0.1:${boundPort}/mcp/chat/${key}`
	chats.computer = ai.computer
	// Guides: scripted chats with no model. They look like assistants named `guide:<id>`.
	const guides = new Guides(container, (frame) => broadcast(frame))
	guides.attach(canvases)
	// The first-time-user guide checks this Mac for a way to reach a model and picks the default.
	for (const [name, task] of Object.entries(new FirstRun(container, ai).tasks())) guides.tasks.set(name, task)
	guides.scenes.set(WELCOME_SCENE, welcomeScene())
	chats.extraAssistants = (firstSlot) => guides.entries(firstSlot)
	// Manuals: each one is an assistant named `manual:<id>` that holds the booklet and hands each step to the architect.
	const manuals = container.feature('manuals') as Manuals
	manuals.watchCanvases()
	await manuals.refresh().catch((err: any) => console.error(`[workbench] could not read the manuals: ${err?.message}`))
	chats.sessionTools = (assistant, conversationId) => manuals.toolsFor(assistant, conversationId) as any
	// The build button on the booklet is a message in its chat.
	manuals.on('buildRequested', (ask) => { void chats.send(ask.assistant, ask.conversation, ask.text).catch(() => {}) })
	// The architect a manual starts is not a chat of its own: give it the run tools a chat would have.
	manuals.on('architectStarted', (architect, where) => { try { architect.use(runToolsFor(where.conversation)) } catch {} })
	// The assistant editor: one assistant's folder for the editor tile, and the brief and tools of a chat about an assistant.
	const editor = new AssistantEditor(container, {
		manager: () => chats.manager(),
		infoInstance: (name) => chats.infoInstance(name),
		reloadAssistant: (name) => chats.reloadAssistant(name),
		providers: () => chats.extensionsIndex.available().map(({ name, description, tools }) => ({ name, description, tools: tools.map(({ name, description }) => ({ name, description })) })),
	}, (frame) => broadcast(frame))
	chats.editor = editor
	// The inspector: a chat about a helper gets its docs and source as a brief.
	chats.helperBrief = async (registry, id) => {
		await refreshHelperDocs(container, registry, origins().of(registry, id))
		return helperBrief(container, origins(), registry, id, toJsonSafe)
	}

	/** Refuses Host headers that are not loopback (DNS rebinding). */
	const loopbackHost = (req: IncomingMessage): boolean => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(String(req.headers.host || ''))

	/** Token from a header or ?token=. A canvas key opens the read-only routes only. */
	const authorized = (req: IncomingMessage, url: URL): boolean => {
		if (!loopbackHost(req)) return false
		if (canvases.keyOpensReadRoute(req, url)) return true
		const auth = String(req.headers.authorization || '')
		const supplied =
			(auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '') ||
			String(req.headers['x-workbench-token'] || '') ||
			url.searchParams.get('token') ||
			''
		return supplied.length > 0 && supplied === token
	}

	// --- WebSocket fan-out ---
	const sockets = new Set<WebSocket>()
	const attached = new Map<string, () => void>() // helper uuid -> detach
	const pendingSubscriptions = new Set<string>() // "registry.id" asked for before an instance existed

	const broadcast = (message: unknown) => {
		const text = JSON.stringify(message)
		for (const ws of sockets) {
			if (ws.readyState === 1) { try { ws.send(text) } catch {} }
		}
	}

	const splitShortcut = (shortcut: string): [string, string] | undefined => {
		const i = shortcut.indexOf('.')
		return i > 0 ? [shortcut.slice(0, i), shortcut.slice(i + 1)] : undefined
	}

	const attach = (helper: any) => {
		try {
			if (!helper || attached.has(helper.uuid)) return
			if (helper.context?.container && helper.context.container !== container) return
			const parts = splitShortcut(String(helper.shortcut || ''))
			if (!parts || typeof helper.on !== 'function') return
			const [registry, id] = parts
			if (!registryNames(container).includes(registry)) return

			// `text` is what the inspector draws; `state` / `args` stay for other readers.
			const onState = (state: any) => {
				const safe = toJsonSafe(helper.state?.current ?? state)
				broadcast({ type: 'state', registry, id, state: safe, text: displayText(safe), at: Date.now() })
			}
			helper.on('stateChange', onState)
			const offs: Array<() => void> = [() => helper.off?.('stateChange', onState)]

			const reg = container[registry]
			let names: string[] = []
			try {
				names = Object.keys(reg.introspect(id)?.events || {})
				const shape = reg.lookup(id)?.eventsSchema?.shape
				if (shape) names.push(...Object.keys(shape))
			} catch {}
			for (const name of new Set(names)) {
				if (name === 'stateChange') continue
				const fn = (...args: any[]) => {
					const safe = toJsonSafe(args)
					const text = safe.length === 0 ? '' : displayText(safe.length === 1 ? safe[0] : safe)
					broadcast({ type: 'event', registry, id, name, args: safe, text: text.length > 2000 ? text.slice(0, 2000) + '…' : text, at: Date.now() })
				}
				helper.on(name, fn)
				offs.push(() => helper.off?.(name, fn))
			}
			attached.set(helper.uuid, () => offs.forEach((f) => { try { f() } catch {} }))
		} catch (err: any) {
			console.error(`[workbench] could not attach to helper: ${err?.message}`)
		}
	}

	const attachExisting = () => {
		try { allHelperInstances().forEach(attach) } catch {}
	}

	const onFeatureEnabled = (_id: string, feature: any) => {
		attach(feature)
		pendingSubscriptions.forEach((key) => {
			const parts = splitShortcut(key)
			const live = parts && findLiveInstance(container, parts[0], parts[1])
			if (live) { attach(live); pendingSubscriptions.delete(key) }
		})
	}
	try { container.on('featureEnabled', onFeatureEnabled) } catch {}

	/**
	 * Call a method on a helper's live instance. A feature with no instance
	 * yet is created (`container.feature(id)`), as the console would. Other
	 * registries need an instance that already exists.
	 */
	const callMethod = async (registry: string, id: string, name: string, rawArgs: any): Promise<{ status: number; body: any }> => {
		const reg = registryNames(container).includes(registry) ? container[registry] : undefined
		if (!reg || !reg.has?.(id)) return { status: 404, body: { error: `unknown helper: ${registry}.${id}` } }
		let instance = findLiveInstance(container, registry, id)
		let created = false
		if (!instance && registry === 'features') {
			try { instance = container.feature(id); created = true } catch (err: any) {
				return { status: 200, body: { ok: false, error: `could not create ${registry}.${id}: ${err?.message ?? err}` } }
			}
		}
		if (!instance) return { status: 409, body: { error: `${registry}.${id} has no instance. Create one in the console first.` } }
		attach(instance)
		const fn = instance[name]
		if (typeof fn !== 'function') return { status: 404, body: { error: `${registry}.${id} has no method ${name}` } }
		let ctor: any
		try { ctor = reg.lookup(id) } catch {}
		const documented = methodsOf(ctor, introspection(registry, id)).find((m) => m.name === name)
		const args = parseArgs(rawArgs, documented ? documented.params.length : fn.length)
		const started = Date.now()
		try {
			let timer: any
			const result = await Promise.race([
				Promise.resolve(fn.apply(instance, args)),
				new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer after ${CALL_TIMEOUT_MS / 1000}s`)), CALL_TIMEOUT_MS) }),
			]).finally(() => clearTimeout(timer))
			const safe = toJsonSafe(result)
			return { status: 200, body: { ok: true, call: `${id}.${name}(${args.map((a) => JSON.stringify(toJsonSafe(a))).join(', ')})`, result: safe, type: describeType(result), text: displayText(safe), ms: Date.now() - started, created } }
		} catch (err: any) {
			return { status: 200, body: { ok: false, call: `${id}.${name}(…)`, error: String(err?.message ?? err), ms: Date.now() - started, created } }
		}
	}

	const introspection = (registry: string, id: string): any => {
		try { return container[registry]?.introspect?.(id) } catch { return undefined }
	}

	// --- HTTP ---
	const routes = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
		const method = req.method || 'GET'
		const path = url.pathname.replace(/\/+$/, '') || '/'
		const seg = path.split('/').filter(Boolean).map((s) => decodeURIComponent(s))

		if (method === 'GET' && path === '/project') {
			return sendJson(res, 200, project(container, lucaVersion))
		}

		if (method === 'GET' && path === '/registries') {
			return sendJson(res, 200, allRegistryStacks(container, origins()))
		}

		if (method === 'GET' && seg[0] === 'registry' && seg.length === 2) {
			const view = registryStacks(container, seg[1]!, origins())
			return view ? sendJson(res, 200, view) : sendJson(res, 404, { error: `unknown registry: ${seg[1]}` })
		}

		if (method === 'GET' && seg[0] === 'helper' && seg.length === 3) {
			await refreshHelperDocs(container, seg[1]!, origins().of(seg[1]!, seg[2]!))
			const view = await helperView(container, seg[1]!, seg[2]!, toJsonSafe, origins())
			return view ? sendJson(res, 200, view) : sendJson(res, 404, { error: `unknown helper: ${seg[1]}.${seg[2]}` })
		}

		// The helper's source file: read for the inspector's source view, saved with the file tile's digest rule.
		if (seg[0] === 'helper' && seg[3] === 'source' && (seg.length === 4 || (seg.length === 5 && seg[4] === 'save'))) {
			const reg: any = (container as any)[seg[1]!]
			if (!reg?.has?.(seg[2]!)) return sendJson(res, 404, { error: `unknown helper: ${seg[1]}.${seg[2]}` })
			const origin = origins().of(seg[1]!, seg[2]!)
			const home = String(container.feature('os').homedir)
			if (method === 'GET' && seg.length === 4) {
				const answer = helperSourceView(origin, home)
				return sendJson(res, answer.status, answer.body)
			}
			if (method === 'POST' && seg.length === 5) {
				let body: any
				try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
				const answer = saveHelperSource(origin, home, body)
				return sendJson(res, answer.status, answer.body)
			}
		}

		if (method === 'POST' && seg[0] === 'helper' && seg.length === 4 && seg[3] === 'call') {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			if (!body || typeof body.method !== 'string' || !body.method) return sendJson(res, 400, { error: 'method is required' })
			const answer = await callMethod(seg[1]!, seg[2]!, body.method, body.args)
			return sendJson(res, answer.status, answer.body)
		}

		if (method === 'POST' && path === '/eval') {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			if (!body || typeof body.code !== 'string' || !body.code.trim()) return sendJson(res, 400, { error: 'code is required' })
			return sendJson(res, 200, await runEval(container, body.code))
		}

		// --- Console ---
		if (method === 'POST' && path === '/console') {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			if (!body || typeof body.code !== 'string' || !body.code.trim()) return sendJson(res, 400, { error: 'code is required' })
			const session = typeof body.session === 'string' && body.session ? body.session : 'default'
			return sendJson(res, 200, await consoles.run(body.code, session))
		}

		if (method === 'POST' && path === '/console/complete') {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			if (!body || typeof body.code !== 'string') return sendJson(res, 400, { error: 'code is required' })
			const session = typeof body.session === 'string' && body.session ? body.session : 'default'
			const cursor = Number.isInteger(body.cursor) ? body.cursor : body.code.length
			return sendJson(res, 200, consoles.complete(body.code, cursor, session))
		}

		if (method === 'POST' && path === '/console/describe') {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			if (!body || typeof body.target !== 'string' || !body.target.trim()) return sendJson(res, 400, { error: 'target is required' })
			const session = typeof body.session === 'string' && body.session ? body.session : 'default'
			const doc = consoles.describe(body.target, session)
			return doc ? sendJson(res, 200, { doc }) : sendJson(res, 404, { error: `no docs for ${body.target}` })
		}

		if (method === 'POST' && path === '/console/reset') {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			const session = typeof body?.session === 'string' && body.session ? body.session : 'default'
			return sendJson(res, 200, { ok: true, session, existed: consoles.reset(session) })
		}

		// --- Commands ---
		if (method === 'GET' && seg[0] === 'command' && seg.length === 2) {
			const view = commandView(container, seg[1]!, origins())
			return view ? sendJson(res, 200, view) : sendJson(res, 404, { error: `unknown command: ${seg[1]}` })
		}

		if (method === 'POST' && seg[0] === 'command' && seg.length === 3 && seg[2] === 'run') {
			const view = commandView(container, seg[1]!)
			if (!view) return sendJson(res, 404, { error: `unknown command: ${seg[1]}` })
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			const values = body?.values && typeof body.values === 'object' && !Array.isArray(body.values) ? body.values : {}
			const missing = view.fields.filter((f) => f.required && f.type !== 'boolean' && (values[f.name] === undefined || String(values[f.name]).trim() === ''))
			if (missing.length) return sendJson(res, 400, { error: `required: ${missing.map((f) => f.name).join(', ')}` })
			return sendJson(res, 200, runs.start(view.id, buildArgs(view.fields, values)))
		}

		if (method === 'GET' && seg[0] === 'runs' && seg.length === 1) {
			return sendJson(res, 200, { runs: runs.list().map(({ chunks, ...rest }) => rest) })
		}

		if (method === 'GET' && seg[0] === 'runs' && seg.length === 2) {
			const view = runs.get(seg[1]!)
			return view ? sendJson(res, 200, view) : sendJson(res, 404, { error: `unknown run: ${seg[1]}` })
		}

		if (method === 'POST' && seg[0] === 'runs' && seg.length === 3 && seg[2] === 'stop') {
			return runs.stop(seg[1]!) ? sendJson(res, 200, { ok: true, runId: seg[1] }) : sendJson(res, 404, { error: `unknown run: ${seg[1]}` })
		}

		// --- The AI environment ---
		if (method === 'GET' && path === '/ai') {
			return sendJson(res, 200, await ai.view())
		}

		if (method === 'POST' && (path === '/ai/discover' || path === '/ai/agents' || path === '/ai/providers/add' || path === '/ai/key')) {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			if (path === '/ai/discover') return sendJson(res, 200, await ai.discover())
			if (path === '/ai/agents') return sendJson(res, 200, await ai.view({ refreshAgents: true }))
			const answer = path === '/ai/key' ? await ai.setKey(body?.env, body?.value) : await ai.addServer(body?.baseURL, body?.target, body?.model)
			return sendJson(res, answer.status, answer.body)
		}

		// The machine switch for computer use. Off cuts every chat's cua-driver at once.
		if (method === 'POST' && path === '/ai/computer-use') {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			const answer = await ai.computer.setEnabled(body?.enabled)
			if (answer.status !== 200) return sendJson(res, answer.status, answer.body)
			await chats.computerSwitched(answer.body.computerUse.enabled)
			return sendJson(res, 200, { ...answer.body, view: await ai.view() })
		}

		// What `luca prompt` can run a doc or a file with, and the path to give it.
		if (method === 'POST' && path === '/prompt/targets') {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			const cwd = String(container.cwd).replace(/\/+$/, '')
			let abs: string | undefined
			if (typeof body?.doc === 'string' && body.doc) {
				if (docsIndex.exists) { await docsIndex.refresh(); abs = docsIndex.fileOf(body.doc) }
				if (!abs) return sendJson(res, 404, { error: `no doc ${body.doc}` })
			} else if (typeof body?.file === 'string' && body.file) {
				abs = container.paths.resolve(body.file)
			} else {
				return sendJson(res, 400, { error: 'doc or file is required' })
			}
			if (!abs!.startsWith(cwd + '/')) return sendJson(res, 400, { error: 'the file is outside the project' })
			let list: any[] = []
			try { list = withoutRecipes(await chats.assistantsView()).assistants ?? [] } catch {}
			return sendJson(res, 200, { file: abs!.slice(cwd.length + 1), ...(await ai.promptTargets(list)) })
		}

		// --- Servers of the registry, run in this container ---
		if (method === 'GET' && path === '/servers') {
			return sendJson(res, 200, servers.view)
		}

		if (method === 'POST' && path === '/servers/start') {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			if (!body || typeof body.id !== 'string' || !body.id) return sendJson(res, 400, { error: 'id is required' })
			const answer = servers.start(body.id, body.options)
			return sendJson(res, answer.status, answer.body)
		}

		if (method === 'POST' && seg[0] === 'servers' && seg.length === 3 && seg[2] === 'stop') {
			const answer = await servers.stop(seg[1]!)
			return sendJson(res, answer.status, answer.body)
		}

		// --- Clients of the registry, made and watched in this container ---
		if (method === 'GET' && path === '/clients') {
			await clientTile.refreshDocs()
			return sendJson(res, 200, clientTile.view)
		}

		if (method === 'POST' && path === '/clients/create') {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			if (!body || typeof body.id !== 'string' || !body.id) return sendJson(res, 400, { error: 'id is required' })
			const answer = clientTile.create(body.id, body.options)
			return sendJson(res, answer.status, answer.body)
		}

		// --- A new client class from an OpenAPI spec ---
		if (method === 'POST' && seg[0] === 'clients' && seg[1] === 'openapi' && seg.length === 3) {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			const answer = seg[2] === 'inspect' ? await clientTile.inspectSpec(body?.url, body?.again === true)
				: seg[2] === 'preview' ? await clientTile.previewNew(body)
				: seg[2] === 'apply' ? await clientTile.applyNew(body)
				: { status: 404, body: { error: 'not found' } }
			return sendJson(res, answer.status, answer.body)
		}

		if (seg[0] === 'clients' && seg.length >= 2 && seg[1] !== 'create' && seg[1] !== 'openapi') {
			const key = seg[1]!
			if (method === 'GET' && seg.length === 2) {
				await clientTile.refreshDocs()
				const detail = clientTile.detail(key)
				return detail ? sendJson(res, 200, detail) : sendJson(res, 404, { error: 'no such client instance' })
			}
			if (method === 'POST' && seg.length === 3) {
				let body: any
				try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
				if (seg[2] === 'remove') {
					const answer = await clientTile.remove(key)
					return sendJson(res, answer.status, answer.body)
				}
				if (seg[2] === 'clear') {
					return clientTile.clearLog(key) ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: 'no such client instance' })
				}
				if (seg[2] === 'send') {
					const answer = await clientTile.send(key, body ?? {})
					return sendJson(res, answer.status, answer.body)
				}
				if (seg[2] === 'call') {
					if (!body || typeof body.method !== 'string' || !body.method) return sendJson(res, 400, { error: 'method is required' })
					const answer = await clientTile.call(key, body.method, body.args)
					return sendJson(res, answer.status, answer.body)
				}
			}
		}

		// --- Chat service instances, run in this container ---
		if (method === 'GET' && path === '/chat-services') {
			return sendJson(res, 200, chatServices.view)
		}

		if (method === 'POST' && path === '/chat-services/start') {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			const answer = await chatServices.start(body)
			return sendJson(res, answer.status, answer.body)
		}

		if (method === 'POST' && seg[0] === 'chat-services' && seg.length === 3 && seg[2] === 'stop') {
			const answer = await chatServices.stop(seg[1]!)
			return sendJson(res, answer.status, answer.body)
		}

		if (method === 'GET' && seg[0] === 'chat-services' && seg.length === 3 && seg[2] === 'sessions') {
			const answer = chatServices.sessions(seg[1]!)
			return sendJson(res, answer.status, answer.body)
		}

		// --- Endpoints and the serve child ---
		if (method === 'GET' && path === '/endpoints') {
			return sendJson(res, 200, await endpointsView(endpointIndex, serve))
		}

		if (method === 'GET' && path === '/endpoints/route') {
			const m = url.searchParams.get('method') || ''
			const p = url.searchParams.get('path') || ''
			const route = await endpointIndex.find(m, p)
			return route ? sendJson(res, 200, { route, server: serve.view }) : sendJson(res, 404, { error: `no route ${m.toUpperCase()} ${p}` })
		}

		if (method === 'POST' && path === '/endpoints/request') {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			const route = await endpointIndex.find(String(body?.method || ''), String(body?.path || ''))
			if (!route) return sendJson(res, 404, { error: `no route ${String(body?.method || '').toUpperCase()} ${body?.path || ''}` })
			const values = body?.values && typeof body.values === 'object' && !Array.isArray(body.values) ? body.values : {}
			return sendJson(res, 200, await serve.send(route, values, typeof body?.body === 'string' ? body.body : undefined))
		}

		if (method === 'GET' && path === '/serve') {
			return sendJson(res, 200, serve.view)
		}

		if (method === 'POST' && path === '/serve/start') {
			return sendJson(res, 200, await serve.start())
		}

		if (method === 'POST' && path === '/serve/stop') {
			return sendJson(res, 200, serve.stop())
		}

		// --- Docs (contentbase) ---
		if (method === 'GET' && path === '/docs') {
			return sendJson(res, 200, await docsView(docsIndex))
		}

		if (method === 'GET' && path === '/docs/models') {
			return sendJson(res, 200, await modelsView(docsIndex))
		}

		if (method === 'GET' && path === '/docs/item') {
			const id = url.searchParams.get('id') || ''
			const view = id ? await docView(docsIndex, id) : undefined
			return view ? sendJson(res, 200, view) : sendJson(res, 404, { error: `no doc ${id}` })
		}

		if (method === 'POST' && path === '/docs/save') {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			const answer = await saveDoc(docsIndex, body)
			return sendJson(res, answer.status, answer.body)
		}

		if (method === 'POST' && path === '/docs/create') {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			const answer = await createDoc(docsIndex, body)
			return sendJson(res, answer.status, answer.body)
		}

		// --- Contentbase tile: define models, run queries (models.ts) ---
		if (method === 'GET' && path === '/contentbase') {
			return sendJson(res, 200, await modelsEditor.overview())
		}

		if (method === 'GET' && path === '/contentbase/model') {
			const view = await modelsEditor.modelView(url.searchParams.get('name') || '')
			return view ? sendJson(res, 200, view) : sendJson(res, 404, { error: `no model ${url.searchParams.get('name') || ''}` })
		}

		if (method === 'POST' && (path === '/contentbase/preview' || path === '/contentbase/save' || path === '/contentbase/delete' || path === '/contentbase/query')) {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			if (path === '/contentbase/preview') { await docsIndex.refresh(); return sendJson(res, 200, modelsEditor.preview(body)) }
			const answer = path === '/contentbase/save' ? await modelsEditor.save(body)
				: path === '/contentbase/delete' ? await modelsEditor.remove(body)
				: await runQuery(docsIndex, modelsEditor, body)
			return sendJson(res, answer.status, answer.body)
		}

		// --- Files in the project folder (the file tile) ---
		if (method === 'GET' && path === '/files') {
			return sendJson(res, 200, listFiles(String(container.cwd)))
		}

		if (method === 'GET' && path === '/file') {
			const answer = fileView(String(container.cwd), url.searchParams.get('path') || '')
			return sendJson(res, answer.status, answer.body)
		}

		if (method === 'POST' && path === '/file/save') {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			const answer = saveFile(String(container.cwd), body)
			return sendJson(res, answer.status, answer.body)
		}

		// --- Canvases: pages an assistant draws on ---
		if (seg[0] === 'canvases') {
			if (method === 'GET' && seg.length === 1) return sendJson(res, 200, { canvases: canvases.list() })
			if (method === 'POST' && seg.length === 1) {
				let body: any
				try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
				const answer = canvases.create({ id: body?.id, title: body?.title, open: body?.open })
				return sendJson(res, answer.status, answer.body)
			}
			const id = seg[1] || ''
			if (method === 'GET' && seg.length === 2) {
				const view = canvases.get(id)
				return view ? sendJson(res, 200, view) : sendJson(res, 404, { error: `no canvas ${id}` })
			}
			if (method === 'GET' && seg.length === 3 && seg[2] === 'events') {
				const answer = canvases.events(id, Number(url.searchParams.get('since')) || 0)
				return sendJson(res, answer.status, answer.body)
			}
			if (method === 'POST' && seg.length === 3) {
				let body: any
				// Luca Desktop posts a whole screenshot here.
				try { body = JSON.parse(await readBody(req, seg[2] === 'snapshot' ? 40_000_000 : MAX_BODY) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
				if (seg[2] === 'eval') return sendJson(res, 200, await canvases.eval(id, String(body?.code || ''), { timeoutMs: body?.timeoutMs, keep: body?.keep }))
				if (seg[2] === 'shot') return sendJson(res, 200, await canvases.snapshot(id))
				if (seg[2] === 'snapshot') { const answer = canvases.answerSnapshot(body); return sendJson(res, answer.status, answer.body) }
				if (seg[2] === 'reset') return canvases.reset(id) ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: `no canvas ${id}` })
				if (seg[2] === 'replace') return sendJson(res, 200, await canvases.replace(id, String(body?.from || ''), { title: body?.title }))
				if (seg[2] === 'remove') return canvases.remove(id) ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: `no canvas ${id}` })
			}
			return sendJson(res, 404, { error: 'not found' })
		}

		// --- Assistants and chat ---
		// Manuals and guides run on assistants, but they are not in this list: they have `/recipes`.
		if (method === 'GET' && path === '/assistants') {
			return sendJson(res, 200, withoutRecipes(await chats.assistantsView()))
		}
		// Recipes: the manuals and the scripted guides, each with the builds a person started.
		if (method === 'GET' && path === '/recipes') {
			await manuals.refresh().catch(() => {})
			const scanned = guides.scan()
			const guideRows = [...scanned.guides.values()].map((g) => ({ id: g.id, title: g.title, description: g.description, file: g.file }))
			const manualRows = manuals.list()
			const conversations: Record<string, any[]> = {}
			// A guide's conversations are not in the history the manager lists, so only manuals have starts.
			for (const m of manualRows) conversations[m.assistant] = await chats.conversations(m.assistant, 20).catch(() => [])
			return sendJson(res, 200, recipesView({ manuals: manualRows, guides: guideRows, conversations, errors: [...manuals.errors, ...scanned.errors] }))
		}
		// The manuals, and where each conversation's build is.
		if (method === 'GET' && path === '/manuals') {
			await manuals.refresh().catch(() => {})
			return sendJson(res, 200, { manuals: manuals.list(), errors: manuals.errors, folders: manuals.folders() })
		}
		if (method === 'GET' && seg[0] === 'manuals' && seg.length === 2) {
			const manual = manuals.find(seg[1]!)
			if (!manual) return sendJson(res, 404, { error: `no manual ${seg[1]}` })
			const conversationId = url.searchParams.get('conversationId') || ''
			return sendJson(res, 200, { manual, assistant: `manual:${manual.id}`, ...(conversationId ? { place: await manuals.session(manual.id, conversationId).manualStatus() } : {}) })
		}

		// The assistant editor: `/assistant/<name>`, its files, pure edits, copy and rollback.
		if (seg[0] === 'assistant' && seg.length >= 2) {
			const name = seg[1]!
			if (method === 'GET' && seg.length === 2) { const answer = await editor.view(name); return sendJson(res, answer.status, answer.body) }
			if (method === 'GET' && seg.length === 3 && seg[2] === 'file') {
				const answer = await editor.file(name, url.searchParams.get('path') || '')
				return sendJson(res, answer.status, answer.body)
			}
			if (method === 'POST') {
				let body: any
				try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
				const answer = seg.length === 4 && seg[2] === 'file' && seg[3] === 'save' ? await editor.save(name, body)
					: seg.length === 3 && seg[2] === 'edit' ? editor.edit(body)
					: seg.length === 3 && seg[2] === 'copy' ? await editor.copyIn(name)
					: seg.length === 3 && seg[2] === 'rollback' ? await editor.rollback(name, String(body?.path || ''))
					: null
				if (answer) return sendJson(res, answer.status, answer.body)
			}
			return sendJson(res, 404, { error: 'not found' })
		}

		if (method === 'GET' && seg[0] === 'assistants' && seg.length === 3 && seg[2] === 'conversations') {
			if (guides.owns(seg[1]!)) return sendJson(res, 200, { assistant: seg[1], conversations: [] })
			const manager = await chats.manager()
			if (!manager.list().some((e: any) => e.name === seg[1])) return sendJson(res, 404, { error: `no assistant ${seg[1]}` })
			return sendJson(res, 200, { assistant: seg[1], conversations: await chats.conversations(seg[1]!) })
		}

		// --- Voice: engines here, audio on the /voice socket ---
		if (method === 'GET' && path === '/voice/engines') return sendJson(res, 200, voice.engines())
		if (method === 'GET' && path === '/voice/voices') return sendJson(res, 200, await voice.voices(url.searchParams.get('tts') || undefined))
		if (method === 'GET' && path === '/voice/setup') return sendJson(res, 200, await voice.setup())
		if (method === 'POST' && seg[0] === 'voice' && seg.length === 2 && ['choose', 'key', 'add', 'remove', 'sample'].includes(seg[1]!)) {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			const answer = await voice.change(seg[1]!, body)
			return sendJson(res, answer.status, answer.body)
		}

		if (method === 'POST' && seg[0] === 'chat' && seg.length === 2 && ['open', 'send', 'stop'].includes(seg[1]!)) {
			let body: any
			// A send may carry attachments (base64 files, movies included).
			try { body = JSON.parse(await readBody(req, seg[1] === 'send' ? MAX_SEND_BODY : MAX_BODY) || '{}') } catch (err: any) {
				return sendJson(res, err?.message === 'body too large' ? 413 : 400, { error: err?.message === 'body too large' ? 'the attachments are too large (500 MB at most per message)' : 'invalid JSON body' })
			}
			const assistant = typeof body?.assistant === 'string' ? body.assistant : ''
			const conversationId = typeof body?.conversationId === 'string' ? body.conversationId : ''
			if (!assistant) return sendJson(res, 400, { error: 'assistant is required' })
			if (guides.owns(assistant)) {
				if (seg[1] === 'open') { const answer = await guides.open(assistant, conversationId); return sendJson(res, answer.status, answer.body) }
				if (!conversationId || conversationId === 'new') return sendJson(res, 400, { error: 'conversationId is required (from POST /chat/open)' })
				if (seg[1] === 'send') { const answer = await guides.send(assistant, conversationId, typeof body?.text === 'string' ? body.text : ''); return sendJson(res, answer.status, answer.body) }
				return sendJson(res, 200, { ok: true, stopped: guides.stop(conversationId) })
			}
			if (seg[1] === 'open') {
				const t = body?.target
				const target = t && typeof t.assistant === 'string' && typeof t.conversationId === 'string' && t.assistant && t.conversationId ? { assistant: t.assistant, conversationId: t.conversationId } : null
				const answer = await chats.open(assistant, conversationId, target, parseAbout(body?.about) ?? null)
				return sendJson(res, answer.status, answer.body)
			}
			if (!conversationId || conversationId === 'new') return sendJson(res, 400, { error: 'conversationId is required (from POST /chat/open)' })
			if (seg[1] === 'send') {
				const answer = await chats.send(assistant, conversationId, typeof body?.text === 'string' ? body.text : '', body?.attachments)
				return sendJson(res, answer.status, answer.body)
			}
			// A manual's step runs in the architect, not in the chat's own assistant: stop that too.
			const stoppedStep = manuals.stop(assistant, conversationId)
			return sendJson(res, 200, { ok: true, stopped: chats.stop(assistant, conversationId) || stoppedStep })
		}

		// A card's answer: its fields and button, one line of text, or a skip.
		if (method === 'POST' && path === '/chat/card') {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			const assistant = typeof body?.assistant === 'string' ? body.assistant : ''
			const conversationId = typeof body?.conversationId === 'string' ? body.conversationId : ''
			if (!assistant || !conversationId) return sendJson(res, 400, { error: 'assistant and conversationId are required' })
			const answer = chats.answerCard(assistant, conversationId, body)
			return sendJson(res, answer.status, answer.body)
		}

		// Computer use for one conversation: its own cua-driver, on or off.
		if (method === 'POST' && path === '/chat/computer-use') {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			const assistant = typeof body?.assistant === 'string' ? body.assistant : ''
			const conversationId = typeof body?.conversationId === 'string' ? body.conversationId : ''
			if (!assistant || !conversationId || conversationId === 'new') return sendJson(res, 400, { error: 'assistant and conversationId are required' })
			if (guides.owns(assistant)) return sendJson(res, 200, { ok: false, error: 'A guide is scripted: it has no tools.' })
			const answer = await chats.setComputerUse(assistant, conversationId, body?.enabled)
			return sendJson(res, answer.status, answer.body)
		}

		// One conversation's settings and its history: retry, clear, rename, delete.
		if (method === 'POST' && seg[0] === 'chat' && seg.length === 2 && ['settings', 'retry', 'clear', 'rename', 'delete'].includes(seg[1]!)) {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			const assistant = typeof body?.assistant === 'string' ? body.assistant : ''
			const conversationId = typeof body?.conversationId === 'string' ? body.conversationId : ''
			if (!assistant || !conversationId || conversationId === 'new') return sendJson(res, 400, { error: 'assistant and conversationId are required' })
			if (guides.owns(assistant)) {
				const answer = seg[1] === 'settings' ? guides.noModel()
					: seg[1] === 'retry' ? await guides.retry(assistant, conversationId)
					: seg[1] === 'clear' ? await guides.clear(assistant, conversationId)
					: seg[1] === 'rename' ? await guides.rename(assistant, conversationId, body?.title)
					: await guides.remove(assistant, conversationId)
				return sendJson(res, answer.status, answer.body)
			}
			const answer = seg[1] === 'settings' ? await chats.setSettings(assistant, conversationId, body)
				: seg[1] === 'retry' ? await chats.retry(assistant, conversationId)
				: seg[1] === 'clear' ? await chats.clear(assistant, conversationId)
				: seg[1] === 'rename' ? await chats.rename(assistant, conversationId, body?.title)
				: await chats.remove(assistant, conversationId)
			return sendJson(res, answer.status, answer.body)
		}

		if (method === 'GET' && seg[0] === 'chat' && seg.length === 2 && (seg[1] === 'models' || seg[1] === 'export')) {
			const assistant = String(url.searchParams.get('assistant') || '')
			const conversationId = String(url.searchParams.get('conversationId') || '')
			if (!assistant || !conversationId || conversationId === 'new') return sendJson(res, 400, { error: 'assistant and conversationId are required' })
			if (guides.owns(assistant)) {
				const answer = seg[1] === 'export' ? await guides.exportView(assistant, conversationId) : guides.noModel()
				return sendJson(res, answer.status, answer.body)
			}
			const answer = seg[1] === 'export' ? await chats.exportView(assistant, conversationId)
				: await chats.modelsView(assistant, conversationId, await ai.view())
			return sendJson(res, answer.status, answer.body)
		}

		// Extra tools for one conversation: GET the picker's list, POST a new list.
		if (seg[0] === 'chat' && seg[1] === 'extensions' && seg.length === 2 && (method === 'GET' || method === 'POST')) {
			let body: any = {}
			if (method === 'POST') {
				try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			}
			const assistant = String((method === 'GET' ? url.searchParams.get('assistant') : body?.assistant) || '')
			const conversationId = String((method === 'GET' ? url.searchParams.get('conversationId') : body?.conversationId) || '')
			if (!assistant || !conversationId || conversationId === 'new') return sendJson(res, 400, { error: 'assistant and conversationId are required' })
			if (guides.owns(assistant)) {
				if (method === 'GET') return sendJson(res, 200, { features: [], extensions: [] })
				return sendJson(res, 200, guides.noModel().body)
			}
			const manager = await chats.manager()
			if (!manager.list().some((e: any) => e.name === assistant)) return sendJson(res, 404, { error: `no assistant ${assistant}` })
			const target = { assistant, conversationId }
			if (method === 'GET') return sendJson(res, 200, await chats.extensionsView(target))
			try {
				const list = await chats.setExtensions(target, body?.extensions)
				return sendJson(res, 200, { ok: true, extensions: list })
			} catch (err: any) {
				const issues = err?.issues ? err.issues.map((i: any) => `${i.path.join('.')}: ${i.message}`).join('; ') : ''
				return sendJson(res, 200, { ok: false, error: issues || String(err?.message ?? err) })
			}
		}

		// --- The project's own tools (workbench/ in the project and its plugins) ---
		if (method === 'GET' && path === '/tools') {
			return sendJson(res, 200, await tools.view())
		}

		if (method === 'GET' && seg[0] === 'tools' && seg.length === 2) {
			const answer = await tools.data(seg[1]!, Object.fromEntries([...url.searchParams.entries()].filter(([k]) => k !== 'token')))
			return sendJson(res, answer.status, answer.body)
		}

		if (method === 'POST' && seg[0] === 'tools' && seg[1] === 'actions' && seg.length === 4 && (seg[3] === 'answer' || seg[3] === 'cancel')) {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			const answer = seg[3] === 'cancel' ? await tools.cancel(seg[2]!) : await tools.answer(seg[2]!, body)
			return sendJson(res, answer.status, answer.body)
		}

		if (method === 'POST' && seg[0] === 'tools' && seg.length === 4 && seg[2] === 'actions') {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			const answer = await tools.startAction(seg[1]!, seg[3]!, { ...body, params: plainParams(body?.params) })
			return sendJson(res, answer.status, answer.body)
		}

		// --- Borrowing and plugins: a plan to show, then the same plan applied ---
		const planFor = (kind: 'borrow' | 'plugins', body: any): Plan | { error: string } => {
			if (kind === 'plugins') {
				if (!['on', 'off', 'link'].includes(body?.op)) return { error: 'op must be on, off or link' }
				return planPlugin(container, body)
			}
			switch (body?.op) {
				case 'copy': return planCopy(container, origins(), body)
				case 'borrow': return planBorrow(container, origins(), body)
				case 'unborrow': return planUnborrow(container, body)
				case 'remove': return planRemove(container, origins(), body)
				default: return { error: 'op must be copy, borrow, unborrow or remove' }
			}
		}

		if (method === 'GET' && path === '/plugins') {
			return sendJson(res, 200, pluginsView(container))
		}

		if (method === 'POST' && (seg[0] === 'borrow' || seg[0] === 'plugins') && seg.length === 2 && (seg[1] === 'preview' || seg[1] === 'apply')) {
			let body: any
			try { body = JSON.parse(await readBody(req) || '{}') } catch { return sendJson(res, 400, { error: 'invalid JSON body' }) }
			const plan = planFor(seg[0] as 'borrow' | 'plugins', body)
			if ('error' in plan) return sendJson(res, 400, { error: plan.error })
			if (seg[1] === 'preview') return sendJson(res, 200, plan.view)
			if (body.digest !== plan.view.digest) return sendJson(res, 409, { error: 'The files changed since the preview. Look at it again.', view: plan.view })
			if (!plan.view.ok) return sendJson(res, 409, { error: plan.view.blocked || 'Clashes need a confirm (overwrite) first', view: plan.view })
			const written = applyPlan(container, plan)
			const home = String(container.feature('os').homedir)
			const shown = written.map((p) => (p.startsWith(home + '/') ? '~' + p.slice(home.length) : p))
			const text = plan.view.op === 'remove'
				? `${plan.view.title}: ${shown.length} file${shown.length === 1 ? '' : 's'} deleted. It is gone on the project's next start.`
				: `${plan.view.title}: ${shown.length} change${shown.length === 1 ? '' : 's'} written. The project loads it on its next start.`
			return sendJson(res, 200, { ok: true, op: plan.view.op, written: shown, restart: true, text })
		}

		return sendJson(res, 404, { error: 'not found' })
	}

	const server = createServer((req, res) => {
		let url: URL
		try { url = new URL(req.url || '/', 'http://127.0.0.1') } catch { return sendJson(res, 400, { error: 'bad request' }) }
		// The canvas tools for a coding agent, behind their own token.
		if (url.pathname === '/mcp/canvas') {
			if (!loopbackHost(req) || !canvases.mcpAuthorized(req)) return sendJson(res, 401, { error: 'unauthorized' })
			canvases.mcpHandler(url.searchParams.get('chat') ?? '').then((handle) => handle(req, res)).catch((err: any) => {
				if (!res.headersSent) sendJson(res, 500, { error: String(err?.message ?? err) })
			})
			return
		}
		// One coding-agent chat's own tools (its extensions, tech support tools), behind that chat's token.
		if (url.pathname.startsWith('/mcp/chat/')) {
			const key = url.pathname.slice('/mcp/chat/'.length)
			const auth = String(req.headers.authorization || '')
			const session = chats.sessionForToken(key)
			if (!loopbackHost(req) || !session || auth !== `Bearer ${key}`) return sendJson(res, 401, { error: 'unauthorized' })
			chats.mcpHandler(session, lucaVersion).then((handle) => handle(req, res)).catch((err: any) => {
				if (!res.headersSent) sendJson(res, 500, { error: String(err?.message ?? err) })
			})
			return
		}
		// The Luca Desktop kit is public: a canvas or guide page loads it from its own origin.
		if (loopbackHost(req) && serveDesktopKit(req, res)) return
		// Canvas pages carry their own key, never the host's token.
		if (url.pathname.startsWith('/canvas/')) {
			if (!loopbackHost(req)) return sendJson(res, 401, { error: 'unauthorized' })
			try { if (canvases.servePage(req, res, url)) return } catch (err: any) { return sendJson(res, 500, { error: String(err?.message ?? err) }) }
		}
		if (!authorized(req, url)) return sendJson(res, 401, { error: 'unauthorized' })
		routes(req, res, url).catch((err: any) => {
			console.error(`[workbench] ${req.method} ${req.url} failed: ${err?.stack || err}`)
			if (!res.headersSent) sendJson(res, 500, { error: String(err?.message ?? err) })
			else res.end()
		})
	})

	// --- WS upgrade ---
	const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })
	// A canvas page sends results and snapshots, which can be large.
	const canvasWss = new WebSocketServer({ noServer: true, maxPayload: 40 * 1024 * 1024 })
	// Mic audio comes in 40-100 ms frames; 1 MB leaves room for a slow client's backlog.
	const voiceWss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })
	const openSockets = new Set<Socket>()
	server.on('connection', (s: Socket) => { openSockets.add(s); s.on('close', () => openSockets.delete(s)) })

	server.on('upgrade', (req, socket, head) => {
		let url: URL
		try { url = new URL(req.url || '/', 'http://127.0.0.1') } catch { socket.destroy(); return }
		const canvasId = loopbackHost(req) ? canvases.linkTarget(url) : undefined
		if (canvasId) {
			canvasWss.handleUpgrade(req, socket, head, (ws) => canvases.attachLink(canvasId, ws))
			return
		}
		if (!authorized(req, url)) {
			const body = JSON.stringify({ error: 'unauthorized' })
			socket.write(`HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`)
			socket.destroy()
			return
		}
		if (url.pathname === '/voice') {
			voiceWss.handleUpgrade(req, socket, head, (ws) => voice.attach(ws, url))
			return
		}
		if (url.pathname !== '/ws') {
			socket.write('HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n')
			socket.destroy()
			return
		}
		wss.handleUpgrade(req, socket, head, (ws) => {
			sockets.add(ws)
			ws.on('close', () => sockets.delete(ws))
			ws.on('error', () => sockets.delete(ws))
			ws.on('message', (raw) => {
				try {
					const msg = JSON.parse(String(raw))
					if (msg?.type === 'subscribe' && typeof msg.registry === 'string' && typeof msg.id === 'string') {
						const live = findLiveInstance(container, msg.registry, msg.id)
						if (live) attach(live)
						else pendingSubscriptions.add(`${msg.registry}.${msg.id}`)
						ws.send(JSON.stringify({ type: 'subscribed', registry: msg.registry, id: msg.id, live: !!live }))
					}
				} catch {
					// Ignore malformed client messages.
				}
			})
			attachExisting()
			ws.send(JSON.stringify({ type: 'hello' }))
		})
	})

	await new Promise<void>((resolve, reject) => {
		server.once('error', reject)
		server.listen(opts.port ?? 0, '127.0.0.1', () => { server.off('error', reject); resolve() })
	})
	boundPort = (server.address() as any).port

	let closed: Promise<void> | undefined
	const close = () => (closed ??= new Promise<void>((resolve) => {
		try { container.off?.('featureEnabled', onFeatureEnabled) } catch {}
		runs.killAll()
		voice.closeAll()
		chats.closeAll()
		guides.closeAll()
		tools.closeAll()
		canvases.closeAll()
		void servers.stopAll()
		serve.close()
		clearTimeout(clientsTimer)
		void clientTile.closeAll()
		void chatServices.stopAll()
		attached.forEach((detach) => detach())
		attached.clear()
		for (const ws of sockets) { try { ws.terminate() } catch {} }
		sockets.clear()
		wss.close()
		canvasWss.close()
		voiceWss.close()
		server.close(() => resolve())
		for (const s of openSockets) { try { s.destroy() } catch {} }
	}))

	return { port: boundPort, token, close, killChildren: () => runs.killAll() }
}
