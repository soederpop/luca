import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import { Feature } from '../../node/feature.js'
import { SpeechTurn } from './speech-turn.js'
import type { VoiceProviders } from './voice-providers.js'
import {
	VOICE_INPUT_SAMPLE_RATE,
	VOICE_PROTOCOL_VERSION,
	decodeVoiceFrame,
	encodeVoiceFrame,
	isVoiceClientMessage,
	type VoiceClientMessage,
	type VoiceServerMessage,
	type VoiceState,
} from '../../voice/protocol.js'

declare module 'luca/feature' {
	interface AvailableFeatures {
		voiceChat: typeof VoiceChat
	}
}

/** One connected voice client (a socket). */
export interface VoicePeer {
	readonly isOpen: boolean
	sendText(text: string): void
	sendBinary(bytes: Uint8Array): void
}

/**
 * The chat a voice session talks to. voiceChat owns the audio; the host owns
 * the conversation, its history and its text frames.
 */
export interface VoiceChatHost {
	/**
	 * Run one turn with the user's transcribed words. Call `onTextDelta` with
	 * the reply as it streams. Resolve when the reply is done. Reject when the
	 * chat is busy or fails; an aborted `signal` should stop the reply.
	 */
	runTurn(text: string, options: { turnId: string; signal: AbortSignal; onTextDelta: (delta: string) => void }): Promise<void>
	/** Stop the reply now (barge-in). */
	abort(): void
	/** Commands that run with no model. Leave it out when the chat has none. */
	commands?: VoiceChatCommands
}

/** Spoken commands a host runs itself, so the words never reach the model. */
export interface VoiceChatCommands {
	/** True when a command can run now. While false, voiceChat does no early work. */
	readonly ready: boolean
	/** The command these words are, or null when they are for the model. `run` answers what it did, or throws one line. */
	match(text: string): { run(): Promise<string> } | null
}

/** Per-session engine choice. Missing fields use voiceProviders' defaults. */
export interface VoiceSessionOptions {
	stt?: string
	tts?: string
	voice?: string
	language?: string
}

export const VoiceChatOptionsSchema = FeatureOptionsSchema.extend({
	minUtteranceSeconds: z.number().default(0.25).describe('Shorter captured audio is dropped without transcribing'),
	maxOutputLeadSeconds: z.number().default(3).describe('Most synthesized audio sent ahead of real time, so an interrupt does not leave a long tail queued on the client'),
	outputFrameMilliseconds: z.number().default(40).describe('Duration of each output PCM frame'),
	minChunkLength: z.number().default(12).describe('Shortest text clause sent to text-to-speech'),
	commandPauseMilliseconds: z.number().default(180).describe('How long the user must stay quiet after voice.input.paused before a spoken command runs'),
	maxCommandSeconds: z.number().default(4).describe('Longer utterances are not transcribed early: they are not commands'),
	maxEarlyTranscriptions: z.number().default(2).describe('Early transcriptions per utterance, so a speaker who pauses often does not load the engine'),
})
export type VoiceChatOptions = z.infer<typeof VoiceChatOptionsSchema>

export const VoiceChatStateSchema = FeatureStateSchema.extend({
	sessionCount: z.number().default(0).describe('Open voice sessions'),
	activeTurnCount: z.number().default(0).describe('Turns transcribing, thinking or speaking'),
})
export type VoiceChatState = z.infer<typeof VoiceChatStateSchema>

export const VoiceChatEventsSchema = FeatureEventsSchema.extend({
	transcript: z.tuple([z.string().describe('turnId'), z.string().describe('What the user said')]).describe('Speech was turned into text'),
	command: z.tuple([z.string().describe('turnId'), z.string().describe('What the user said'), z.boolean().describe('Whether it worked'), z.string().describe('What it did, or why it failed')]).describe('Spoken words ran as a command, with no model'),
	voiceError: z.tuple([z.string().describe('code'), z.string().describe('message')]).describe('A voice step failed'),
})

/** One voice session: a peer talking to one chat. */
export interface VoiceSession {
	readonly id: string
	readonly state: VoiceState
	/** Feed every message the peer sends: JSON text or a binary audio frame. */
	receive(data: string | Uint8Array): Promise<void>
	/** The peer went away. A turn past listening finishes; one still recording is dropped. */
	disconnect(): void
	/** End the session and stop anything running. */
	close(): void
}

interface Runtime {
	id: string
	peer: VoicePeer | null
	host: VoiceChatHost
	engines: VoiceSessionOptions
	state: VoiceState
	turnId: string | null
	sampleRate: number
	inputChunks: Uint8Array[]
	abort: AbortController | null
	speechTurn: SpeechTurn | null
	/** True while host.runTurn runs, so an interrupt never stops a reply this session did not start. */
	hostTurn: boolean
	audioStarted: boolean
	audioEnded: boolean
	outputStartedAt: number
	outputSecondsSent: number
	/** A transcription started while the user paused. Dropped when they talk again. */
	early: EarlyTranscript | null
	earlyCount: number
}

interface EarlyTranscript {
	abort: AbortController
	/** The words, or null when it failed or was dropped. */
	text: Promise<string | null>
}

/**
 * Realtime voice for any chat. A client streams 16 kHz PCM16 from the mic,
 * says where each utterance starts and ends, and gets the reply back as
 * PCM16 frames. In between, the host transcribes (voiceProviders' speech-to-
 * text), runs the chat turn, and speaks the reply clause by clause as it
 * streams (SpeechTurn), so audio starts before the reply is done.
 *
 * The host decides turn state: idle, listening, transcribing, thinking,
 * speaking. Barge-in is `voice.turn.interrupt`, or simply starting a new
 * utterance: it aborts synthesis and the chat reply at once.
 *
 * A host with `commands` gets a fast path. When the client says the user
 * paused (`voice.input.paused`), transcription starts at once. If the words
 * are a command and the user stays quiet, it runs with no model, no speech
 * and no wait for the end of the utterance. Any other words take the normal
 * turn, which uses the same early transcript.
 *
 * The wire protocol is `luca/voice/protocol` (VOICE_PROTOCOL_VERSION). The
 * transport is the host's: hand `open()` a peer for each socket.
 *
 * @example
 * ```typescript
 * const voice = container.feature('voiceChat')
 * const session = voice.open({ id: 'chat-1', peer, host, engines: { stt: 'whisper', tts: 'kokoro' } })
 * ws.on('message', (data, isBinary) => session.receive(isBinary ? new Uint8Array(data) : String(data)))
 * ws.on('close', () => session.disconnect())
 * ```
 */
export class VoiceChat extends Feature<VoiceChatState, VoiceChatOptions> {
	static override shortcut = 'features.voiceChat' as const
	static override stability = 'experimental' as const
	static override category = 'media-browser' as const
	static override stateSchema = VoiceChatStateSchema
	static override optionsSchema = VoiceChatOptionsSchema
	static override eventsSchema = VoiceChatEventsSchema
	static { Feature.register(this, 'voiceChat') }

	private runtimes = new Map<string, Runtime>()

	private get providers(): VoiceProviders {
		return this.container.feature('voiceProviders' as any) as VoiceProviders
	}

	/**
	 * Open (or take over) the voice session with this id.
	 *
	 * @param options.id - The chat's key. One live peer per id.
	 * @param options.peer - Where messages to the client go
	 * @param options.host - The chat to run turns on
	 * @param options.engines - stt, tts, voice, language
	 *
	 * @example
	 * ```typescript
	 * const session = container.feature('voiceChat').open({ id, peer, host })
	 * ```
	 */
	open(options: { id: string; peer: VoicePeer; host: VoiceChatHost; engines?: VoiceSessionOptions }): VoiceSession {
		const { id, peer, host } = options
		const self = this
		const session: VoiceSession = {
			id,
			get state() { return self.runtimes.get(id)?.state ?? 'idle' },
			receive: async (data) => {
				if (typeof data === 'string') {
					let parsed: unknown
					try { parsed = JSON.parse(data) } catch { return }
					await self.control(id, peer, host, options.engines || {}, parsed)
				} else {
					self.audio(id, peer, data)
				}
			},
			disconnect: () => self.disconnect(id, peer),
			close: () => self.closeSession(id),
		}
		return session
	}

	/**
	 * Stop every session (host shutdown). Aborts the turns in progress. Does nothing when no session is open.
	 *
	 * @example
	 * ```typescript
	 * const voice = container.feature('voiceChat')
	 * voice.closeAll()   // returns nothing
	 * ```
	 */
	closeAll(): void {
		for (const id of [...this.runtimes.keys()]) this.closeSession(id)
	}

	private closeSession(id: string) {
		const runtime = this.runtimes.get(id)
		if (!runtime) return
		this.interrupt(runtime, false)
		this.runtimes.delete(id)
		this.updateCounts()
	}

	private async control(id: string, peer: VoicePeer, host: VoiceChatHost, engines: VoiceSessionOptions, parsed: unknown): Promise<void> {
		if (!isVoiceClientMessage(parsed)) return
		const message = parsed as VoiceClientMessage
		try {
			await this.route(id, peer, host, engines, message)
		} catch (error) {
			this.sendError(peer, this.runtimes.get(id)?.turnId ?? null, 'voice-failed', error)
		}
	}

	private async route(id: string, peer: VoicePeer, host: VoiceChatHost, engines: VoiceSessionOptions, message: VoiceClientMessage): Promise<void> {
		if (message.type === 'voice.session.start') {
			if (message.protocolVersion !== VOICE_PROTOCOL_VERSION) {
				this.send(peer, { type: 'voice.error', turnId: null, code: 'unsupported-protocol', message: `Voice protocol ${message.protocolVersion} is unsupported; expected ${VOICE_PROTOCOL_VERSION}` })
				return
			}
			let runtime = this.runtimes.get(id)
			if (runtime?.peer && runtime.peer !== peer && runtime.peer.isOpen) {
				this.send(peer, { type: 'voice.error', turnId: runtime.turnId, code: 'voice-busy', message: 'Voice is already on for this chat somewhere else' })
				return
			}
			if (!runtime) {
				runtime = this.createRuntime(id, peer, host, engines)
				this.runtimes.set(id, runtime)
			} else {
				runtime.peer = peer
				runtime.host = host
				runtime.engines = engines
				if (runtime.audioEnded && runtime.state === 'speaking') this.toListening(runtime)
			}
			this.updateCounts()
			if (runtime.state === 'idle') runtime.state = 'listening'
			this.send(peer, { type: 'voice.session.started', protocolVersion: VOICE_PROTOCOL_VERSION, turnId: runtime.turnId, state: runtime.state })
			this.sendSync(runtime)
			return
		}

		const runtime = this.runtimes.get(id)
		if (!runtime || runtime.peer !== peer) {
			this.send(peer, { type: 'voice.error', turnId: runtime?.turnId ?? null, code: 'voice-not-active', message: 'Start a voice session before sending voice controls' })
			return
		}

		switch (message.type) {
			case 'voice.session.stop':
				this.closeSession(id)
				return
			case 'voice.sync.request':
				this.sendSync(runtime)
				return
			case 'voice.input.started':
				this.beginInput(runtime, message.turnId, message.sampleRate)
				return
			case 'voice.input.paused':
				if (runtime.turnId === message.turnId) this.pauseInput(runtime, message.turnId)
				return
			case 'voice.input.resumed':
				if (runtime.turnId === message.turnId) this.dropEarly(runtime)
				return
			case 'voice.input.ended':
				if (runtime.turnId === message.turnId) await this.processInput(runtime, message.turnId)
				return
			case 'voice.turn.interrupt':
				if (runtime.turnId === message.turnId) {
					this.interrupt(runtime, true)
					this.toListening(runtime)
				}
				return
			case 'voice.playback.completed':
				if (runtime.turnId === message.turnId && runtime.state === 'speaking') {
					this.toListening(runtime)
					this.sendSync(runtime)
				}
				return
		}
	}

	private audio(id: string, peer: VoicePeer, data: Uint8Array): void {
		const runtime = this.runtimes.get(id)
		if (!runtime || runtime.peer !== peer || !runtime.turnId) return
		try {
			const frame = decodeVoiceFrame(data)
			if (frame.kind !== 'input-pcm' || frame.turnId !== runtime.turnId) return
			if (frame.sampleRate !== runtime.sampleRate) {
				this.sendError(peer, runtime.turnId, 'sample-rate-mismatch', new Error(`Expected ${runtime.sampleRate} Hz input; got ${frame.sampleRate} Hz`))
				return
			}
			runtime.inputChunks.push(frame.pcm.slice())
		} catch (error) {
			this.sendError(peer, runtime.turnId, 'invalid-audio-frame', error)
		}
	}

	private disconnect(id: string, peer: VoicePeer): void {
		const runtime = this.runtimes.get(id)
		if (!runtime || runtime.peer !== peer) return
		runtime.peer = null
		// An utterance that never got input.ended cannot be finished. Once
		// transcription has started the host owns the turn and lets it finish,
		// so the reply still lands in the chat history.
		if (runtime.state === 'listening') {
			this.interrupt(runtime, false)
			runtime.state = 'idle'
		}
	}

	private createRuntime(id: string, peer: VoicePeer, host: VoiceChatHost, engines: VoiceSessionOptions): Runtime {
		return { id, peer, host, engines, state: 'listening', turnId: null, sampleRate: VOICE_INPUT_SAMPLE_RATE, inputChunks: [], abort: null, speechTurn: null, hostTurn: false, audioStarted: false, audioEnded: false, outputStartedAt: 0, outputSecondsSent: 0, early: null, earlyCount: 0 }
	}

	private beginInput(runtime: Runtime, turnId: string, sampleRate: number): void {
		// A new utterance while a reply runs is a barge-in.
		if (runtime.turnId) this.interrupt(runtime, true)
		runtime.turnId = turnId
		runtime.sampleRate = sampleRate || VOICE_INPUT_SAMPLE_RATE
		runtime.inputChunks = []
		runtime.abort = new AbortController()
		runtime.audioStarted = false
		runtime.audioEnded = false
		runtime.outputStartedAt = 0
		runtime.outputSecondsSent = 0
		runtime.earlyCount = 0
		runtime.state = 'listening'
		this.send(runtime.peer, { type: 'voice.sync', turnId, state: 'listening' })
		this.updateCounts()
	}

	private dropEarly(runtime: Runtime): void {
		runtime.early?.abort.abort()
		runtime.early = null
	}

	/**
	 * The user paused. Transcribe what there is now, and run it if it is a
	 * command and they stay quiet. Nothing happens for a chat with no commands,
	 * or with a paid engine, where a guess would cost a request.
	 */
	private pauseInput(runtime: Runtime, turnId: string): void {
		const commands = runtime.host.commands
		if (!commands?.ready || runtime.state !== 'listening' || runtime.early) return
		if (runtime.earlyCount >= this.options.maxEarlyTranscriptions) return
		const seconds = runtime.inputChunks.reduce((n, c) => n + c.byteLength, 0) / (runtime.sampleRate * 2)
		if (seconds < this.options.minUtteranceSeconds || seconds > this.options.maxCommandSeconds) return
		if (this.providers.isCloud('stt', runtime.engines.stt)) return

		const pausedAt = Date.now()
		const pcm = concat(runtime.inputChunks)
		const abort = new AbortController()
		const text = (async () => {
			try {
				return String(await this.providers.speechToText(runtime.engines.stt).transcribe(pcm, { sampleRate: runtime.sampleRate, language: runtime.engines.language, signal: abort.signal }) || '').trim()
			} catch {
				return null
			}
		})()
		const early: EarlyTranscript = { abort, text }
		runtime.early = early
		runtime.earlyCount++

		void text.then(async (said) => {
			// voice.input.ended takes `early` away: from there processInput decides.
			const mine = () => runtime.early === early && runtime.turnId === turnId && runtime.state === 'listening'
			if (!said || !mine() || !commands.match(said)) return
			await delay(this.options.commandPauseMilliseconds - (Date.now() - pausedAt), abort.signal)
			if (!mine()) return
			const command = commands.match(said)
			if (command) await this.runCommand(runtime, turnId, said, command)
		}).catch((error) => this.sendError(runtime.peer, turnId, 'voice-failed', error))
	}

	private async runCommand(runtime: Runtime, turnId: string, text: string, command: { run(): Promise<string> }): Promise<void> {
		const abort = runtime.abort
		if (!abort) return
		runtime.early = null
		runtime.inputChunks = []
		// Leaving `listening` first makes a late voice.input.ended do nothing.
		runtime.state = 'thinking'
		this.emit('transcript', turnId, text)
		this.send(runtime.peer, { type: 'voice.transcript', turnId, text })
		this.send(runtime.peer, { type: 'voice.command', turnId, status: 'running', text: '' })
		let ok = true
		let result = ''
		try {
			result = await command.run()
		} catch (error) {
			ok = false
			result = error instanceof Error ? error.message : String(error)
		}
		this.emit('command', turnId, text, ok, result)
		this.send(runtime.peer, { type: 'voice.command', turnId, status: ok ? 'done' : 'failed', text: result })
		if (this.isCurrent(runtime, turnId, abort)) this.finishEmptyTurn(runtime, turnId)
	}

	private async processInput(runtime: Runtime, turnId: string): Promise<void> {
		const abort = runtime.abort
		if (!abort || runtime.turnId !== turnId || runtime.state !== 'listening') return
		const early = runtime.early
		runtime.early = null

		const pcm = concat(runtime.inputChunks)
		runtime.inputChunks = []
		if (pcm.byteLength / (runtime.sampleRate * 2) < this.options.minUtteranceSeconds) {
			this.finishEmptyTurn(runtime, turnId)
			return
		}

		this.setVoiceState(runtime, 'transcribing')
		let transcript = ''
		try {
			// The user stayed quiet since the early transcription, so its words are all there is.
			transcript = (early && await early.text) || ''
			if (!this.isCurrent(runtime, turnId, abort)) return
			const stt = transcript ? null : this.providers.speechToText(runtime.engines.stt)
			if (stt) transcript = String(await stt.transcribe(pcm, { sampleRate: runtime.sampleRate, language: runtime.engines.language, signal: abort.signal }) || '').trim()
		} catch (error) {
			if (abort.signal.aborted) return
			this.sendError(runtime.peer, turnId, 'stt-unavailable', error)
			this.finishEmptyTurn(runtime, turnId)
			return
		}
		if (!this.isCurrent(runtime, turnId, abort)) return
		if (!transcript) {
			this.finishEmptyTurn(runtime, turnId)
			return
		}

		// An engine too slow for the pause, or a paid one, finds its command here.
		const command = runtime.host.commands?.ready ? runtime.host.commands.match(transcript) : null
		if (command) {
			await this.runCommand(runtime, turnId, transcript, command)
			return
		}

		this.emit('transcript', turnId, transcript)
		this.send(runtime.peer, { type: 'voice.transcript', turnId, text: transcript })
		this.setVoiceState(runtime, 'thinking')

		let speechTurn: SpeechTurn
		try {
			const transport = this.providers.textToSpeech(runtime.engines.tts, { voice: runtime.engines.voice })
			speechTurn = new SpeechTurn({
				transport,
				minChunkLength: this.options.minChunkLength,
				signal: abort.signal,
				sink: {
					write: async (chunk) => {
						if (!this.isCurrent(runtime, turnId, abort)) return
						await this.sendAudio(runtime, turnId, chunk.pcm, chunk.sampleRate, abort.signal)
					},
					finish: () => {
						if (!this.isCurrent(runtime, turnId, abort)) return
						runtime.audioEnded = true
						if (!runtime.audioStarted) return
						this.send(runtime.peer, { type: 'voice.audio.ended', turnId })
						// Nobody is there to say playback finished.
						if (!runtime.peer) this.toListening(runtime)
					},
				},
			})
		} catch (error) {
			this.sendError(runtime.peer, turnId, 'tts-unavailable', error)
			this.finishEmptyTurn(runtime, turnId)
			return
		}
		runtime.speechTurn = speechTurn

		try {
			runtime.hostTurn = true
			try {
				await runtime.host.runTurn(transcript, { turnId, signal: abort.signal, onTextDelta: (delta) => speechTurn.consume(delta) })
			} finally {
				runtime.hostTurn = false
			}
			if (!this.isCurrent(runtime, turnId, abort)) return
			await speechTurn.finish()
			if (!runtime.audioStarted && this.isCurrent(runtime, turnId, abort)) this.toListening(runtime)
		} catch (error) {
			if (abort.signal.aborted) return
			this.sendError(runtime.peer, turnId, 'turn-failed', error)
			this.toListening(runtime)
		} finally {
			if (runtime.speechTurn === speechTurn) runtime.speechTurn = null
			this.updateCounts()
		}
	}

	private async sendAudio(runtime: Runtime, turnId: string, pcm: Uint8Array, sampleRate: number, signal: AbortSignal): Promise<void> {
		if (!runtime.audioStarted) {
			runtime.audioStarted = true
			runtime.outputStartedAt = Date.now()
			runtime.outputSecondsSent = 0
			this.send(runtime.peer, { type: 'voice.audio.started', turnId, sampleRate })
			this.setVoiceState(runtime, 'speaking')
		}
		const frameBytes = Math.max(2, Math.floor(sampleRate * 2 * (this.options.outputFrameMilliseconds / 1000)) & ~1)
		for (let offset = 0; offset < pcm.byteLength; offset += frameBytes) {
			if (signal.aborted || runtime.turnId !== turnId) return
			const framePcm = pcm.subarray(offset, Math.min(offset + frameBytes, pcm.byteLength))
			// Pace the stream: never more than maxOutputLeadSeconds ahead of real time.
			const lead = runtime.outputSecondsSent - (Date.now() - runtime.outputStartedAt) / 1000
			if (lead > this.options.maxOutputLeadSeconds) await delay((lead - this.options.maxOutputLeadSeconds) * 1000, signal)
			if (runtime.peer?.isOpen) runtime.peer.sendBinary(encodeVoiceFrame({ kind: 'output-pcm', turnId, sampleRate, flags: 0, pcm: framePcm }))
			runtime.outputSecondsSent += framePcm.byteLength / (sampleRate * 2)
		}
	}

	private finishEmptyTurn(runtime: Runtime, turnId: string): void {
		if (runtime.turnId !== turnId) return
		runtime.abort = null
		this.toListening(runtime)
	}

	private toListening(runtime: Runtime): void {
		runtime.state = 'listening'
		runtime.turnId = null
		runtime.audioStarted = false
		runtime.audioEnded = false
		this.send(runtime.peer, { type: 'voice.state', turnId: null, state: 'listening' })
		this.updateCounts()
	}

	private interrupt(runtime: Runtime, notify: boolean): void {
		const turnId = runtime.turnId
		const abort = runtime.abort
		runtime.abort = null
		abort?.abort()
		this.dropEarly(runtime)
		runtime.speechTurn?.interrupt()
		runtime.speechTurn = null
		if (runtime.hostTurn) { try { runtime.host.abort() } catch {} }
		runtime.inputChunks = []
		runtime.audioStarted = false
		runtime.audioEnded = false
		runtime.turnId = null
		if (turnId && notify) this.send(runtime.peer, { type: 'voice.turn.interrupted', turnId })
	}

	private isCurrent(runtime: Runtime, turnId: string, abort: AbortController): boolean {
		return runtime.turnId === turnId && runtime.abort === abort && !abort.signal.aborted
	}

	private setVoiceState(runtime: Runtime, state: VoiceState): void {
		runtime.state = state
		this.send(runtime.peer, { type: 'voice.state', turnId: runtime.turnId, state })
		this.updateCounts()
	}

	private sendSync(runtime: Runtime): void {
		this.send(runtime.peer, { type: 'voice.sync', turnId: runtime.turnId, state: runtime.state })
	}

	private send(peer: VoicePeer | null, message: VoiceServerMessage): void {
		if (peer?.isOpen) { try { peer.sendText(JSON.stringify(message)) } catch {} }
	}

	private sendError(peer: VoicePeer | null, turnId: string | null, code: string, error: unknown): void {
		const message = error instanceof Error ? error.message : String(error)
		this.emit('voiceError', code, message)
		this.send(peer, { type: 'voice.error', turnId, code, message })
	}

	private updateCounts(): void {
		this.state.set('sessionCount', this.runtimes.size)
		this.state.set('activeTurnCount', [...this.runtimes.values()].filter((r) => r.turnId).length)
	}
}

function concat(chunks: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0))
	let offset = 0
	for (const c of chunks) { out.set(c, offset); offset += c.byteLength }
	return out
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
	if (ms <= 0 || signal.aborted) return Promise.resolve()
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms)
		signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
	})
}

export default VoiceChat
