import type { WebSocket } from 'ws'
import { CONVERSATION_ID, type ChatSessions } from './chat.js'
import './voice-commands.js'
import type { VoiceCommands } from './voice-commands.js'

/**
 * Voice for workbench chats. The client (Luca Desktop) opens one socket per
 * chat at `/voice?assistant=&conversationId=` and speaks the luca voice
 * protocol on it (src/voice/protocol.ts). Turns run through ChatSessions, so
 * the chat tile sees a spoken turn as ordinary chat frames on `/ws`.
 *
 * Engines come from the query (`stt`, `tts`, `voice`, `language`), else
 * voiceProviders' defaults (the first kind: stt / kind: tts entries in
 * ~/.luca/model-providers.yml).
 *
 * A chat with computer use on also gets spoken commands that skip the model
 * (`voiceCommands`, src/workbench/voice-commands.ts).
 */
export class WorkbenchVoice {
	/** The commands of each chat that has voice on. */
	private commands = new Map<string, { feature: VoiceCommands; ws: WebSocket }>()

	constructor(private container: any, private chats: ChatSessions) {
		chats.computerChanged = (key) => { void this.commands.get(key)?.feature.refresh() }
	}

	private get providers(): any {
		return this.container.feature('voiceProviders')
	}

	private get voiceChat(): any {
		return this.container.feature('voiceChat')
	}

	/** `GET /voice/engines`: every engine, what stops each, and the defaults. */
	engines() {
		const list = this.providers.list()
		return { engines: list, defaults: { stt: this.providers.defaultSpec('stt'), tts: this.providers.defaultSpec('tts') } }
	}

	/** `GET /voice/voices?tts=`: the voices one text-to-speech engine offers. */
	async voices(tts?: string) {
		return this.providers.listVoices(tts || undefined)
	}

	/** `GET /voice/setup`: the voice setup tile's view, paths shown with `~`. */
	async setup() {
		const view = await this.providers.setupView()
		const home = this.container.feature('os').homedir as string
		const tilde = (p: string) => (p.startsWith(home) ? '~' + p.slice(home.length) : p)
		return { ...view, configFile: tilde(view.configFile), preferencesFile: tilde(view.preferencesFile) }
	}

	/**
	 * The voice setup's writes. Each answers `{ok, ..., view}` or a 400 with
	 * one line. A key's value is written, never sent back.
	 */
	async change(action: string, body: any): Promise<{ status: number; body: any }> {
		const text = (v: unknown) => (typeof v === 'string' ? v : undefined)
		try {
			let answer: any
			if (action === 'choose') {
				const changes: Record<string, string | null> = {}
				for (const key of ['stt', 'tts', 'voice', 'language']) if (key in (body ?? {})) changes[key] = text(body[key]) || null
				answer = { preferences: await this.providers.choose(changes) }
			} else if (action === 'key') {
				answer = await this.providers.saveKey(String(body?.engine ?? ''), String(body?.value ?? ''))
			} else if (action === 'add') {
				answer = await this.providers.addServer({ id: String(body?.id ?? ''), kind: String(body?.kind ?? ''), baseURL: String(body?.baseURL ?? ''), model: text(body?.model), voice: text(body?.voice), apiKey: text(body?.apiKey), label: text(body?.label) })
			} else if (action === 'remove') {
				answer = await this.providers.removeProvider(String(body?.id ?? ''))
			} else if (action === 'sample') {
				const sample = await this.providers.sample(text(body?.tts) || undefined, { voice: text(body?.voice) })
				return { status: 200, body: { ok: true, engine: sample.engine, voice: sample.voice, ms: sample.ms, wav: Buffer.from(sample.wav).toString('base64') } }
			} else {
				return { status: 404, body: { error: `unknown voice action: ${action}` } }
			}
			return { status: 200, body: { ok: true, ...answer, view: await this.setup() } }
		} catch (err: any) {
			return { status: 400, body: { error: String(err?.message ?? err).split('\n')[0] } }
		}
	}

	/** The query a `/voice` upgrade must carry, or an error. */
	target(url: URL): { assistant: string; conversationId: string } | { error: string } {
		const assistant = url.searchParams.get('assistant') || ''
		const conversationId = url.searchParams.get('conversationId') || ''
		if (!assistant || !conversationId || conversationId === 'new') return { error: 'assistant and conversationId are required' }
		if (!CONVERSATION_ID.test(conversationId)) return { error: 'bad conversationId' }
		return { assistant, conversationId }
	}

	/** Bind an upgraded `/voice` socket to its chat. */
	attach(ws: WebSocket, url: URL) {
		const target = this.target(url)
		if ('error' in target) { ws.close(1008, target.error); return }
		const { assistant, conversationId } = target
		const pick = (key: string) => url.searchParams.get(key) || undefined
		const chats = this.chats
		const peer = {
			get isOpen() { return ws.readyState === 1 },
			sendText: (text: string) => ws.send(text),
			sendBinary: (bytes: Uint8Array) => ws.send(bytes, { binary: true }),
		}
		const id = `${assistant}|${conversationId}`
		const commands = this.startCommands(id, assistant, conversationId, ws)
		const session = this.voiceChat.open({
			id,
			peer,
			engines: { stt: pick('stt'), tts: pick('tts'), voice: pick('voice'), language: pick('language') },
			host: {
				runTurn: (text: string, o: any) => chats.voiceTurn(assistant, conversationId, text, o),
				abort: () => { chats.stop(assistant, conversationId) },
				...(commands ? { commands } : {}),
			},
		})
		ws.on('message', (data: any, isBinary: boolean) => {
			const payload = isBinary ? new Uint8Array(data as Buffer) : String(data)
			session.receive(payload).catch(() => {})
		})
		const gone = () => {
			session.disconnect()
			// A second window that was turned away must not stop the first one's commands.
			const mine = this.commands.get(id)
			if (mine?.ws !== ws) return
			this.commands.delete(id)
			void mine.feature.stop()
		}
		ws.on('close', gone)
		ws.on('error', gone)
	}

	/** This chat's spoken commands, as voiceChat wants them. They connect only while the chat has computer use on. */
	private startCommands(id: string, assistant: string, conversationId: string, ws: WebSocket) {
		const computer = this.chats.computer
		if (!computer) return undefined
		const feature = this.container.feature('voiceCommands', { chat: id }) as VoiceCommands
		if (this.commands.get(id)?.ws.readyState !== 1) {
			this.commands.set(id, { feature, ws })
			feature.configure({ computer, wanted: () => this.commands.get(id)?.feature === feature && this.chats.wantsComputer(assistant, conversationId) })
			void feature.refresh()
		}
		return {
			get ready() { return feature.ready },
			match: (text: string) => {
				const command = feature.match(text)
				return command ? { run: () => feature.run(command, text) } : null
			},
		}
	}

	closeAll() {
		try { this.voiceChat.closeAll() } catch {}
		for (const { feature } of this.commands.values()) void feature.stop()
		this.commands.clear()
	}
}
