import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema } from '../../schemas/base.js'
import { Feature } from '../../node/feature.js'
import type { SpeechAudioChunk, SpeechSynthesisTransport } from './speech-turn.js'
import { wavToPcm16, isWav, pcm16ToWav } from '../../voice/audio.js'
import { lucaHome } from '../../setup/paths.js'
import { envNameFor, saveProjectKey } from '../lib/env-file.js'

declare module 'luca/feature' {
	interface AvailableFeatures {
		voiceProviders: typeof VoiceProviders
	}
}

/** One engine that turns speech into text. */
export interface SpeechToTextEngine {
	/** The spec it was made from, such as `whisper` or `whisper-cli`. */
	readonly name: string
	transcribe(pcm: Uint8Array, options: { sampleRate: number; language?: string; signal?: AbortSignal }): Promise<string>
}

/** One engine that turns text into PCM16 speech. It is a SpeechTurn transport. */
export interface TextToSpeechEngine extends SpeechSynthesisTransport {
	readonly name: string
	/** The voice it speaks with. */
	readonly voice: string
	synthesize(text: string, options: { signal: AbortSignal }): Promise<SpeechAudioChunk>
}

/** What `list()` says about one engine. */
export interface VoiceEngineSummary {
	/** The spec to pass to speechToText() / textToSpeech(). */
	id: string
	kind: 'stt' | 'tts'
	label: string
	/** openai-audio, whisper-cli, elevenlabs, voicebox or telnyx. */
	engine: string
	/** Where it runs: a URL, or `local`. */
	where: string
	/** Why it cannot run now, or null when it can be tried. */
	problem: string | null
}

/** One kind of engine a person can set up, and where to get it. */
export interface VoiceEngineGuide {
	id: string
	kinds: Array<'stt' | 'tts'>
	label: string
	/** One or two sentences: what it is and what it needs. */
	summary: string
	/** What setting it up takes: an API key, a server URL, an app, or a command. */
	needs: 'key' | 'server' | 'app' | 'install'
	/** The key voice setup saves for it. OpenAI's key is the AI setup's. */
	keyEnv?: string
	link: { title: string; url: string }
	/** A command that installs it. */
	command?: string
	/** The Luca Desktop terminal start command that installs it (`?run=<name>`). */
	terminal?: string
}

/** Every engine Luca can talk to, for a setup screen. */
export const VOICE_ENGINE_GUIDES: VoiceEngineGuide[] = [
	{ id: 'elevenlabs', kinds: ['tts'], label: 'ElevenLabs', summary: 'Hosted voices with the most natural sound. Needs an ElevenLabs API key.', needs: 'key', keyEnv: 'ELEVENLABS_API_KEY', link: { title: 'Get an ElevenLabs API key', url: 'https://elevenlabs.io/app/settings/api-keys' } },
	{ id: 'telnyx', kinds: ['stt', 'tts'], label: 'Telnyx', summary: 'Hosted speech-to-text (Deepgram nova-3) and voices. Needs a Telnyx API key.', needs: 'key', keyEnv: 'TELNYX_API_KEY', link: { title: 'Get a Telnyx API key (Account > API Keys)', url: 'https://portal.telnyx.com' } },
	{ id: 'voicebox', kinds: ['tts'], label: 'VoiceBox', summary: 'A free app that clones voices and speaks on this Mac. Open it and Luca finds it at http://127.0.0.1:17493.', needs: 'app', link: { title: 'Download VoiceBox', url: 'https://voicebox.sh' } },
	{ id: 'kokoro', kinds: ['tts'], label: 'Kokoro or another OpenAI-compatible voice server', summary: 'A small open voice model you run as a server, here or on another machine. Add it by its URL.', needs: 'server', link: { title: 'Kokoro-FastAPI', url: 'https://github.com/remsky/Kokoro-FastAPI' } },
	{ id: 'whisper-server', kinds: ['stt'], label: 'Whisper or another OpenAI-compatible transcription server', summary: 'Speech-to-text on a server you run, such as Speaches. Add it by its URL.', needs: 'server', link: { title: 'Speaches', url: 'https://github.com/speaches-ai/speaches' } },
	{ id: 'whisper-cli', kinds: ['stt'], label: 'whisper.cpp', summary: 'Speech-to-text on this Mac with no server and no key. Install it, then download a model.', needs: 'install', command: 'brew install whisper-cpp', terminal: 'whisper-cpp', link: { title: 'whisper.cpp', url: 'https://github.com/ggml-org/whisper.cpp' } },
	{ id: 'openai', kinds: ['stt', 'tts'], label: 'OpenAI', summary: 'Whisper and tts-1 on OpenAI. Uses OPENAI_API_KEY, which the AI setup saves.', needs: 'key', link: { title: 'Get an OpenAI API key', url: 'https://platform.openai.com/api-keys' } },
]

/** The engines a chat uses when it names none. Kept in `~/.luca/store/voice.json`. */
export interface VoicePreferences {
	stt?: string
	tts?: string
	/** A voice of the chosen text-to-speech engine. */
	voice?: string
	language?: string
}

/** One engine with what a setup screen shows about it. */
export interface VoiceEngineStatus extends VoiceEngineSummary {
	/** `ready`, `needs key`, `not running`, `not installed`. */
	status: string
	statusText: string
	/** Declared in the machine's model-providers.yml, so it can be removed there. */
	configured: boolean
	/** The key voice setup can save for it, when it takes one. */
	keyEnv: string | null
	/** The guide id that says how to get it. */
	guide: string | null
}

/** Everything a voice setup screen shows. */
export interface VoiceSetupView {
	preferences: VoicePreferences
	/** What a chat gets now: the preference, else the default. */
	active: { stt: string | null; tts: string | null; voice: string | null }
	engines: VoiceEngineStatus[]
	guides: Array<VoiceEngineGuide & { ready: boolean }>
	configFile: string
	preferencesFile: string
}

const PROVIDER_ID = /^[a-z0-9][a-z0-9-]{0,40}$/
const KEY_ENGINES: Record<string, { kind: 'stt' | 'tts'; apiMode: string; label: string; env: string }> = {
	elevenlabs: { kind: 'tts', apiMode: 'elevenlabs', label: 'ElevenLabs', env: 'ELEVENLABS_API_KEY' },
	telnyx: { kind: 'tts', apiMode: 'telnyx', label: 'Telnyx', env: 'TELNYX_API_KEY' },
}
const CLOUD = /^https:\/\/api\.(openai|elevenlabs|telnyx)\.(com|io)/

/**
 * A model-providers.yml text with the top-level entry `id` set to `block`
 * (already YAML, starting `id:`). The entry's old lines go; every other
 * line, comments included, stays byte for byte. A new entry goes at the end.
 * Pure.
 */
export function setConfigEntry(text: string, id: string, block: string): string {
	const lines = text.split('\n')
	const range = entryRange(lines, id)
	const body = block.replace(/\n+$/, '').split('\n')
	if (!range) {
		const head = text.replace(/\n+$/, '')
		return (head ? head + '\n\n' : '') + body.join('\n') + '\n'
	}
	return [...lines.slice(0, range[0]), ...body, ...lines.slice(range[1])].join('\n')
}

/** A model-providers.yml text without the top-level entry `id`. Pure. */
export function removeConfigEntry(text: string, id: string): string {
	const lines = text.split('\n')
	const range = entryRange(lines, id)
	if (!range) return text
	let [start, end] = range
	// Take one blank line with it, so no gap of two is left.
	if (start > 0 && lines[start - 1] === '' && (end >= lines.length || lines[end] === '')) start--
	return [...lines.slice(0, start), ...lines.slice(end)].join('\n')
}

/** The lines `[start, end)` of a top-level entry: its key line and the indented lines under it. */
function entryRange(lines: string[], id: string): [number, number] | null {
	const start = lines.findIndex((l) => l === `${id}:` || l.startsWith(`${id}: `) || l.startsWith(`${id}:\t`))
	if (start < 0) return null
	let end = start + 1
	const indented = (l: string | undefined) => l !== undefined && /^\s+\S/.test(l)
	while (end < lines.length && (indented(lines[end]) || (lines[end]!.trim() === '' && indented(lines[end + 1])))) end++
	return [start, end]
}

export const VoiceProvidersOptionsSchema = FeatureOptionsSchema.extend({
	stt: z.string().optional().describe('Default speech-to-text spec: a provider id from model-providers.yml (kind: stt), openai, or whisper-cli[:model]. Default: the first stt provider configured, else whisper-cli'),
	tts: z.string().optional().describe('Default text-to-speech spec: a provider id from model-providers.yml (kind: tts), openai, elevenlabs, or voicebox. Default: the first tts provider configured'),
	voice: z.string().optional().describe('Default voice for text-to-speech. Each engine has its own default'),
	language: z.string().optional().describe('Spoken language hint for speech-to-text, such as en'),
	configFile: z.string().optional().describe('The model-providers.yml that saveKey() and addServer() write to. Default: ~/.luca/model-providers.yml'),
})
export type VoiceProvidersOptions = z.infer<typeof VoiceProvidersOptionsSchema>

export const VoiceProvidersStateSchema = FeatureStateSchema.extend({})

/** Removes stage directions such as `[laughs]` and markdown leftovers that should not be spoken. */
export function spokenText(text: string): string {
	return text.replace(/\[[^\]]*\]/g, '').replace(/[*_`#>]+/g, '').replace(/\s{2,}/g, ' ').trim()
}

const ELEVENLABS_PCM_RATE = 24_000

/** Whether anything answers at a URL within 1.5 s. Any HTTP status counts: the server is up. */
async function answers(url: string): Promise<boolean> {
	try {
		await fetch(url, { signal: AbortSignal.timeout(1500) })
		return true
	} catch {
		return false
	}
}

/**
 * One utterance through Telnyx's streaming speech-to-text: open the stream,
 * send the PCM, close it, and join the final transcripts. The stream ends
 * after CloseStream; if it never does, what came in 8 s is the answer.
 */
export async function transcribeWithTelnyx(connector: any, pcm: Uint8Array, options: { sampleRate: number; language?: string; signal?: AbortSignal }): Promise<string> {
	// Telnyx wants a region code (en-US); a bare `en` keeps its default.
	const language = options.language && options.language.includes('-') ? options.language : undefined
	const stream: any = await connector.createTranscriptionStream({ sampleRate: options.sampleRate, ...(language ? { language } : {}) })
	return new Promise<string>((resolve, reject) => {
		const finals: string[] = []
		let done = false
		let timer: ReturnType<typeof setTimeout> | undefined
		const finish = (error?: Error) => {
			if (done) return
			done = true
			if (timer) clearTimeout(timer)
			options.signal?.removeEventListener('abort', onAbort)
			try { stream.close() } catch {}
			if (error) reject(error)
			else resolve(finals.join(' ').replace(/\s+/g, ' ').trim())
		}
		const onAbort = () => finish(new Error('aborted'))
		if (options.signal?.aborted) return finish(new Error('aborted'))
		options.signal?.addEventListener('abort', onAbort)
		stream.on('event', (frame: any) => {
			if (frame?.type === 'transcript' && frame.is_final && frame.transcript) finals.push(String(frame.transcript))
		})
		stream.on('error', (err: any) => finish(err instanceof Error ? err : new Error(String(err?.message ?? err))))
		stream.socket?.on?.('close', () => finish())
		stream.waitForOpen().then(() => {
			const step = 32_000
			for (let at = 0; at < pcm.byteLength; at += step) stream.send(Buffer.from(pcm.subarray(at, at + step)))
			stream.socket.send(JSON.stringify({ type: 'CloseStream' }))
			timer = setTimeout(() => finish(), 8_000)
		}, (err: any) => finish(err instanceof Error ? err : new Error(String(err))))
	})
}

/**
 * Picks and builds speech engines. One place that knows every speech-to-text
 * and text-to-speech engine Luca has, and reads which ones this machine has
 * set up from `~/.luca/model-providers.yml` (entries with `kind: stt` or
 * `kind: tts`).
 *
 * A spec names an engine:
 * - a provider id from model-providers.yml, such as `whisper` or `kokoro`
 *   (OpenAI-compatible audio servers, or apiMode elevenlabs / voicebox)
 * - `openai`: OpenAI's own whisper-1 and tts-1, with OPENAI_API_KEY
 * - `whisper-cli` or `whisper-cli:base.en`: local whisper.cpp, no server
 * - `elevenlabs`, `voicebox`: those clients with their own defaults
 * - `telnyx`: Telnyx speech-to-text (streaming) and voices, with TELNYX_API_KEY
 *
 * Both kinds of engine take and give PCM16 mono, so voiceChat and SpeechTurn
 * never see a file format.
 *
 * It also sets voice up: `setupView()` says what runs and how to get the
 * rest, `choose()` saves which engines a chat uses when it names none
 * (`~/.luca/store/voice.json`, for every project), `saveKey()` and
 * `addServer()` write the machine's model-providers.yml, and `sample()`
 * speaks a line to hear a voice.
 *
 * @example
 * ```typescript
 * const voices = container.feature('voiceProviders')
 * const stt = voices.speechToText('whisper')
 * const text = await stt.transcribe(pcm, { sampleRate: 16000 })
 * const tts = voices.textToSpeech('kokoro', { voice: 'af_heart' })
 * const { pcm: speech, sampleRate } = await tts.synthesize('Hello', { signal: new AbortController().signal })
 * ```
 */
export class VoiceProviders extends Feature<z.infer<typeof VoiceProvidersStateSchema>, VoiceProvidersOptions> {
	static override shortcut = 'features.voiceProviders' as const
	static override stability = 'experimental' as const
	static override category = 'media-browser' as const
	static override stateSchema = VoiceProvidersStateSchema
	static override optionsSchema = VoiceProvidersOptionsSchema
	static { Feature.register(this, 'voiceProviders') }

	private get modelProviders(): any {
		return this.container.feature('modelProviders' as any)
	}

	/** Provider profiles of one kind from model-providers.yml. */
	private profilesOf(kind: 'stt' | 'tts'): any[] {
		return (this.modelProviders.list() as any[]).filter((p) => p.kind === kind)
	}

	/**
	 * The spec used when none is given. Order: this feature's `stt` or `tts` option, the
	 * saved choice (`choose()`), then the first provider of that kind in model-providers.yml.
	 * With none of those, speech-to-text falls back to `'whisper-cli'` and text-to-speech is `null`.
	 *
	 * @example
	 * ```typescript
	 * const voices = container.feature('voiceProviders')
	 * voices.defaultSpec('stt')   // 'whisper-cli' on a machine with nothing set up
	 * voices.defaultSpec('tts')   // null: no engine can speak yet
	 * ```
	 */
	defaultSpec(kind: 'stt' | 'tts'): string | null {
		const configured = (kind === 'stt' ? this.options.stt : this.options.tts) || this.preferences()[kind]
		if (configured) return configured
		const first = this.profilesOf(kind)[0]
		if (first) return first.id
		return kind === 'stt' ? 'whisper-cli' : null
	}

	/**
	 * Every engine this machine knows of, with what stops each from running.
	 *
	 * @example
	 * ```typescript
	 * container.feature('voiceProviders').list().filter(e => !e.problem)
	 * ```
	 */
	list(): VoiceEngineSummary[] {
		const out: VoiceEngineSummary[] = []
		for (const kind of ['stt', 'tts'] as const) {
			for (const p of this.profilesOf(kind)) {
				out.push({ id: p.id, kind, label: p.label || p.id, engine: p.apiMode, where: p.baseURL || this.whereOf(p.apiMode), problem: this.problemOf(p, kind) })
			}
		}
		const has = (id: string, kind: 'stt' | 'tts') => out.some((e) => e.id === id && e.kind === kind)
		const whisper = this.container.feature('whisperCli' as any)
		out.push({ id: 'whisper-cli', kind: 'stt', label: 'whisper.cpp (local)', engine: 'whisper-cli', where: 'local', problem: whisper.problem })
		const openai = process.env.OPENAI_API_KEY ? null : 'OPENAI_API_KEY is not set'
		out.push({ id: 'openai', kind: 'stt', label: 'OpenAI Whisper', engine: 'openai-audio', where: 'https://api.openai.com', problem: openai })
		out.push({ id: 'openai', kind: 'tts', label: 'OpenAI TTS', engine: 'openai-audio', where: 'https://api.openai.com', problem: openai })
		const telnyx = this.modelProviders.get('telnyx') || { apiMode: 'telnyx', auth: 'apiKey', apiKeyEnv: 'TELNYX_API_KEY' }
		if (!has('telnyx', 'stt')) out.push({ id: 'telnyx', kind: 'stt', label: 'Telnyx', engine: 'telnyx', where: this.whereOf('telnyx'), problem: this.problemOf(telnyx, 'stt') })
		if (!has('telnyx', 'tts')) out.push({ id: 'telnyx', kind: 'tts', label: 'Telnyx', engine: 'telnyx', where: this.whereOf('telnyx'), problem: this.problemOf(telnyx, 'tts') })
		if (!has('elevenlabs', 'tts')) out.push({ id: 'elevenlabs', kind: 'tts', label: 'ElevenLabs', engine: 'elevenlabs', where: this.whereOf('elevenlabs'), problem: process.env.ELEVENLABS_API_KEY ? null : 'ELEVENLABS_API_KEY is not set' })
		if (!has('voicebox', 'tts')) out.push({ id: 'voicebox', kind: 'tts', label: 'VoiceBox (local)', engine: 'voicebox', where: this.whereOf('voicebox'), problem: null })
		return out
	}

	/**
	 * True when an engine is a paid cloud service, where each extra request
	 * costs money. False for one on this Mac or on your own server.
	 *
	 * @param kind - stt or tts
	 * @param spec - Engine spec. Default: defaultSpec(kind)
	 *
	 * @example
	 * ```typescript
	 * container.feature('voiceProviders').isCloud('stt', 'whisper-cli')   // false
	 * ```
	 */
	isCloud(kind: 'stt' | 'tts', spec?: string): boolean {
		const id = (spec || this.defaultSpec(kind) || '').split(':')[0]
		return CLOUD.test(this.list().find((e) => e.kind === kind && e.id === id)?.where ?? '')
	}

	private whereOf(apiMode: string): string {
		if (apiMode === 'elevenlabs') return 'https://api.elevenlabs.io'
		if (apiMode === 'telnyx') return 'https://api.telnyx.com'
		if (apiMode === 'voicebox') return process.env.VOICEBOX_URL || 'http://127.0.0.1:17493'
		return ''
	}

	/** Why one profile cannot run now, or null. */
	private problemOf(p: any, kind: 'stt' | 'tts'): string | null {
		if (p.apiMode === 'telnyx' || p.id === 'telnyx') {
			if (!this.telnyxKey(p)) return 'TELNYX_API_KEY is not set'
			if (kind === 'tts' && !this.audioDecoder) return 'needs afconvert or ffmpeg to decode its audio'
			return null
		}
		if (p.auth === 'apiKey' && !this.keyOf(p)) return `${p.apiKeyEnv || 'its API key'} is not set`
		return null
	}

	/**
	 * Build a speech-to-text engine.
	 *
	 * @param spec - Provider id, `openai`, or `whisper-cli[:model]`. Default: defaultSpec('stt')
	 *
	 * @example
	 * ```typescript
	 * const text = await voices.speechToText('whisper-cli:base.en').transcribe(pcm, { sampleRate: 16000 })
	 * ```
	 */
	speechToText(spec?: string): SpeechToTextEngine {
		const name = spec || this.defaultSpec('stt')
		if (!name) throw new Error('No speech-to-text engine. Add a kind: stt entry to ~/.luca/model-providers.yml, or install whisper-cpp')
		const language = this.options.language || this.preferences().language
		if (name === 'telnyx' || this.modelProviders.get(name)?.apiMode === 'telnyx') {
			const connector = this.telnyx(this.modelProviders.get(name) || this.modelProviders.get('telnyx'))
			return { name, transcribe: (pcm, o) => transcribeWithTelnyx(connector, pcm, { ...o, language: o.language || language }) }
		}
		if (name === 'whisper-cli' || name.startsWith('whisper-cli:')) {
			const model = name.split(':')[1]
			const whisper = this.container.feature('whisperCli' as any, model ? { model } : {})
			return { name, transcribe: (pcm, o) => whisper.transcribe(pcm, { sampleRate: o.sampleRate, language: o.language || language, signal: o.signal }) }
		}
		const profile = name === 'openai' ? { baseURL: 'https://api.openai.com', apiMode: 'openai-audio' } : this.profile(name)
		if (profile.apiMode !== 'openai-audio') throw new Error(`${name} is a ${profile.apiMode} provider; speech-to-text needs an openai-audio one`)
		const client = this.container.client('speechToText' as any, {
			baseURL: profile.baseURL,
			...(profile.defaultModel ? { model: profile.defaultModel } : {}),
			...(this.keyOf(profile) ? { apiKey: this.keyOf(profile) } : {}),
		})
		return { name, transcribe: (pcm, o) => client.transcribe(pcm, { sampleRate: o.sampleRate, language: o.language || language, signal: o.signal }) }
	}

	/**
	 * Build a text-to-speech engine. Its `synthesize()` gives PCM16 mono.
	 *
	 * @param spec - Provider id, `openai`, `elevenlabs` or `voicebox`. Default: defaultSpec('tts')
	 * @param options - `voice` to speak with
	 *
	 * @example
	 * ```typescript
	 * const tts = voices.textToSpeech('kokoro', { voice: 'af_heart' })
	 * ```
	 */
	textToSpeech(spec?: string, options: { voice?: string } = {}): TextToSpeechEngine {
		const name = spec || this.defaultSpec('tts')
		if (!name) throw new Error('No text-to-speech engine. Add a kind: tts entry to ~/.luca/model-providers.yml, or set OPENAI_API_KEY and use openai')
		const builtin: Record<string, any> = {
			openai: { baseURL: 'https://api.openai.com', apiMode: 'openai-audio' },
			elevenlabs: { apiMode: 'elevenlabs', apiKeyEnv: 'ELEVENLABS_API_KEY', auth: 'apiKey' },
			voicebox: { apiMode: 'voicebox', auth: 'none' },
			telnyx: { apiMode: 'telnyx', auth: 'apiKey', apiKeyEnv: 'TELNYX_API_KEY' },
		}
		// A configured provider of the same name wins over the built-in defaults.
		const profile = builtin[name] ? { ...builtin[name], ...(this.modelProviders.get(name) || {}) } : this.profile(name)
		// A saved voice belongs to the engine it was picked for.
		const saved = this.preferences()
		const voice = options.voice || this.options.voice || (saved.tts === name ? saved.voice : undefined) || profile.voice
		const key = this.keyOf(profile)
		const pcmChunk = (pcm: Uint8Array, sampleRate: number): SpeechAudioChunk => ({ pcm, sampleRate, channels: 1, encoding: 'pcm16le' })

		if (profile.apiMode === 'elevenlabs') {
			const client = this.container.client('elevenlabs' as any, {
				...(key ? { apiKey: key } : {}),
				...(voice ? { defaultVoiceId: voice } : {}),
				...(profile.defaultModel ? { defaultModelId: profile.defaultModel } : {}),
				outputFormat: `pcm_${ELEVENLABS_PCM_RATE}`,
			})
			return {
				name,
				voice: voice || client.options.defaultVoiceId || 'default',
				// The ElevenLabs client takes no abort signal: a barge-in drops the audio but the request finishes.
				synthesize: async (text) => {
					const audio: Uint8Array = await client.synthesize(spokenText(text), { outputFormat: `pcm_${ELEVENLABS_PCM_RATE}`, disableCache: true })
					return pcmChunk(new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength), ELEVENLABS_PCM_RATE)
				},
			}
		}

		if (profile.apiMode === 'voicebox') {
			const client = this.container.client('voicebox' as any, { ...(profile.baseURL ? { baseURL: profile.baseURL } : {}), ...(voice ? { defaultProfileId: voice } : {}) })
			return {
				name,
				voice: voice || '',
				synthesize: async (text) => {
					const wav: Uint8Array = await client.synthesize(spokenText(text), { disableCache: true })
					const { pcm, sampleRate } = wavToPcm16(new Uint8Array(wav.buffer, wav.byteOffset, wav.byteLength), 24_000)
					return pcmChunk(pcm, sampleRate)
				},
			}
		}

		if (profile.apiMode === 'telnyx') {
			const connector = this.telnyx(profile)
			return {
				name,
				voice: voice || 'default',
				// Telnyx answers a whole clip (mp3); it takes no abort signal.
				synthesize: async (text) => {
					const audio: Uint8Array = await connector.speak(spokenText(text), voice ? { voice } : {})
					const { pcm, sampleRate } = await this.decodeAudio(new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength))
					return pcmChunk(pcm, sampleRate)
				},
			}
		}

		if (profile.apiMode !== 'openai-audio') throw new Error(`${name} is a ${profile.apiMode} provider, not a text-to-speech one`)
		const client = this.container.client('textToSpeech' as any, {
			baseURL: profile.baseURL,
			...(profile.defaultModel ? { model: profile.defaultModel } : {}),
			...(voice ? { voice } : {}),
			...(key ? { apiKey: key } : {}),
		})
		return {
			name,
			voice: client.voice,
			synthesize: async (text, { signal }) => {
				const { pcm, sampleRate } = await client.synthesizePcm(spokenText(text), { signal })
				return pcmChunk(pcm, sampleRate)
			},
		}
	}

	/**
	 * Voices a text-to-speech engine offers. Empty with an error when it cannot say.
	 *
	 * @example
	 * ```typescript
	 * await voices.listVoices('kokoro')
	 * ```
	 */
	async listVoices(spec?: string): Promise<{ voices: Array<{ id: string; label: string }>; error?: string }> {
		try {
			const name = spec || this.defaultSpec('tts')
			if (!name) return { voices: [], error: 'no text-to-speech engine' }
			const profile = name === 'openai' ? { baseURL: 'https://api.openai.com', apiMode: 'openai-audio' } : (this.modelProviders.get(name) || { apiMode: name })
			if (profile.apiMode === 'voicebox') {
				const client = this.container.client('voicebox' as any, profile.baseURL ? { baseURL: profile.baseURL } : {})
				const listed: any[] = await client.listProfiles()
				return { voices: listed.filter((v) => v?.id).map((v) => ({ id: String(v.id), label: [v.name || v.id, v.language].filter(Boolean).join(' · ') })) }
			}
			if (profile.apiMode === 'telnyx') {
				const listed: any[] = await this.telnyx(profile).listVoices()
				return { voices: listed.filter((v) => v.voice).map((v) => ({ id: String(v.voice), label: [v.name, v.provider, v.language].filter(Boolean).join(' · ') || String(v.voice) })) }
			}
			if (profile.apiMode === 'elevenlabs') {
				const listed = await this.container.client('elevenlabs' as any, this.keyOf(profile) ? { apiKey: this.keyOf(profile) } : {}).listVoices()
				const voices = Array.isArray(listed) ? listed : listed?.voices || []
				return { voices: voices.map((v: any) => ({ id: v.voice_id || v.id, label: v.name || v.voice_id })).filter((v: any) => v.id) }
			}
			if (profile.apiMode !== 'openai-audio') return { voices: [] }
			const client = this.container.client('textToSpeech' as any, { baseURL: profile.baseURL, ...(this.keyOf(profile) ? { apiKey: this.keyOf(profile) } : {}) })
			return { voices: await client.listVoices() }
		} catch (err: any) {
			return { voices: [], error: String(err?.message || err) }
		}
	}

	private profile(id: string): any {
		const p = this.modelProviders.get(id)
		if (!p) throw new Error(`No voice provider ${id}. Known: ${this.list().map((e) => e.id).join(', ')}`)
		return p
	}

	// ── Setup: what a person chose, keys, servers ─────────────────────────────

	/** Where the chosen engines are kept: `~/.luca/store/voice.json`, one file for every project. */
	get preferencesStore(): { read(): Promise<any>; update(fn: (draft: any) => void): Promise<any>; path: string } {
		return this.container.store('voice', { scope: 'machine', initial: {} })
	}

	/** The model-providers.yml that keys and servers are written to. */
	get configFile(): string {
		return this.options.configFile || this.container.paths.resolve(lucaHome(), 'model-providers.yml')
	}

	/**
	 * The engines a chat uses when it names none, as saved by choose(). Read
	 * from disk each time, so a choice made in one project's host reaches all.
	 *
	 * @example
	 * ```typescript
	 * container.feature('voiceProviders').preferences() // { stt: 'whisper', tts: 'kokoro', voice: 'af_heart' }
	 * ```
	 */
	preferences(): VoicePreferences {
		try {
			const fs = this.container.feature('fs')
			const path = this.preferencesStore.path
			if (!fs.exists(path)) return {}
			const raw = fs.readJson(path)
			const out: VoicePreferences = {}
			for (const key of ['stt', 'tts', 'voice', 'language'] as const) if (typeof raw?.[key] === 'string' && raw[key]) out[key] = raw[key]
			return out
		} catch {
			return {}
		}
	}

	/**
	 * Save which engines and voice a chat uses when it names none. A field
	 * that is null or empty goes back to the default; a field left out stays.
	 * Changing the text-to-speech engine drops a voice of the old one.
	 *
	 * @example
	 * ```typescript
	 * await voices.choose({ tts: 'elevenlabs', voice: '21m00Tcm4TlvDq8ikWAM' })
	 * await voices.choose({ stt: null }) // back to the first configured one
	 * ```
	 */
	async choose(changes: { stt?: string | null; tts?: string | null; voice?: string | null; language?: string | null }): Promise<VoicePreferences> {
		const known = this.list()
		for (const kind of ['stt', 'tts'] as const) {
			const spec = changes[kind]
			if (!spec) continue
			const base = kind === 'stt' && spec.startsWith('whisper-cli:') ? 'whisper-cli' : spec
			if (!known.some((e) => e.kind === kind && e.id === base)) throw new Error(`${spec} is not a ${kind === 'stt' ? 'speech-to-text' : 'text-to-speech'} engine. Known: ${known.filter((e) => e.kind === kind).map((e) => e.id).join(', ')}`)
		}
		const before = this.preferences()
		await this.preferencesStore.update((draft: any) => {
			for (const key of ['stt', 'tts', 'voice', 'language'] as const) {
				if (!(key in changes)) continue
				const value = changes[key]
				if (value) draft[key] = String(value)
				else delete draft[key]
			}
			if ('tts' in changes && changes.tts !== before.tts && !('voice' in changes)) delete draft.voice
		})
		return this.preferences()
	}

	/**
	 * Save an API key for ElevenLabs, Telnyx or a speech server. The value
	 * goes in the project's `.env` (readable by you only) and in this
	 * process's environment. The machine's model-providers.yml gets only the
	 * variable's name (`apiKeyEnv`), never the value, and a value an older
	 * version wrote there is taken out.
	 *
	 * @example
	 * ```typescript
	 * const saved = await voices.saveKey('elevenlabs', 'sk_...')
	 * saved.env // 'ELEVENLABS_API_KEY'
	 * ```
	 */
	async saveKey(engine: string, apiKey: string): Promise<{ file: string; id: string; env: string; envFile: string }> {
		const existing = this.configEntry(engine)
		const spec = KEY_ENGINES[engine] ?? (['stt', 'tts'].includes(existing.kind) ? { kind: existing.kind, apiMode: existing.apiMode || 'openai-audio', label: existing.label || engine, env: '' } : undefined)
		if (!spec) throw new Error(`Voice setup saves keys for ${Object.keys(KEY_ENGINES).join(', ')} and the speech servers in ${this.configFile}. OpenAI's key is in the AI setup`)
		const key = String(apiKey ?? '').trim()
		if (!key || /\s/.test(key)) throw new Error('The key must be one word with no spaces')
		const env = String(existing.apiKeyEnv || spec.env || envNameFor(engine))
		const envFile = await saveProjectKey(this.container, env, key)
		const entry = { ...existing, kind: existing.kind || spec.kind, apiMode: spec.apiMode, label: existing.label || spec.label, apiKeyEnv: env }
		delete (entry as any).apiKey
		await this.writeEntry(engine, entry)
		return { file: this.configFile, id: engine, env, envFile }
	}

	/**
	 * Add an OpenAI-compatible speech server (Kokoro, Speaches, a whisper
	 * server) to the machine's model-providers.yml.
	 *
	 * @param server - `id`, `kind` stt or tts, `baseURL` (with or without /v1), optional `model`, `voice` and `apiKey`
	 *
	 * @example
	 * ```typescript
	 * await voices.addServer({ id: 'kokoro', kind: 'tts', baseURL: 'http://chief:8880', model: 'kokoro', voice: 'af_heart' })
	 * ```
	 */
	async addServer(server: { id: string; kind: string; baseURL: string; model?: string; voice?: string; apiKey?: string; label?: string }): Promise<{ file: string; id: string }> {
		const id = String(server.id || '').trim()
		if (!PROVIDER_ID.test(id)) throw new Error('A provider id is lowercase letters, digits and dashes, such as kokoro')
		if (server.kind !== 'stt' && server.kind !== 'tts') throw new Error('kind is stt (speech-to-text) or tts (text-to-speech)')
		const baseURL = String(server.baseURL || '').trim().replace(/\/+$/, '')
		try {
			const url = new URL(baseURL)
			if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('not http')
		} catch {
			throw new Error(`"${baseURL}" is not a URL. It looks like http://chief:8880`)
		}
		const existing = this.modelProviders.get(id)
		if (existing && (existing.kind || 'llm') !== server.kind) throw new Error(`${id} is already a ${existing.kind || 'model'} provider. Pick another id`)
		const entry: Record<string, string> = { kind: server.kind, baseURL }
		if (server.label?.trim()) entry.label = server.label.trim()
		if (server.model?.trim()) entry.defaultModel = server.model.trim()
		if (server.voice?.trim()) entry.voice = server.voice.trim()
		// The key's value goes in the project's .env; the entry names the variable.
		if (server.apiKey?.trim()) {
			entry.apiKeyEnv = envNameFor(id)
			await saveProjectKey(this.container, entry.apiKeyEnv, server.apiKey)
		}
		await this.writeEntry(id, entry)
		return { file: this.configFile, id }
	}

	/**
	 * Take a speech provider out of the machine's model-providers.yml. A
	 * choice of it goes back to the default.
	 *
	 * @example
	 * ```typescript
	 * await voices.removeProvider('kokoro')
	 * ```
	 */
	async removeProvider(id: string): Promise<{ file: string; id: string }> {
		const entry = this.configEntry(id)
		if (!entry.kind || !['stt', 'tts'].includes(entry.kind)) throw new Error(`${id} is not a speech provider in ${this.configFile}`)
		const fs = this.container.feature('fs')
		fs.writeFileSync(this.configFile, removeConfigEntry(String(fs.readFile(this.configFile, 'utf8')), id))
		this.reloadProviders(id)
		const saved = this.preferences()
		const clear: Record<string, null> = {}
		if (saved.stt === id) clear.stt = null
		if (saved.tts === id) { clear.tts = null; clear.voice = null }
		if (Object.keys(clear).length) await this.choose(clear)
		return { file: this.configFile, id }
	}

	/**
	 * A short spoken sample as WAV bytes, to hear a voice before choosing it.
	 *
	 * @example
	 * ```typescript
	 * const wav = await voices.sample('kokoro', { voice: 'af_bella' })
	 * ```
	 */
	async sample(spec?: string, options: { voice?: string; text?: string } = {}): Promise<{ wav: Uint8Array; ms: number; engine: string; voice: string }> {
		const started = Date.now()
		const tts = this.textToSpeech(spec, options.voice ? { voice: options.voice } : {})
		const { pcm, sampleRate } = await tts.synthesize(options.text || 'Hello. This is how I sound when I talk to you.', { signal: AbortSignal.timeout(30_000) })
		return { wav: pcm16ToWav(pcm, sampleRate), ms: Date.now() - started, engine: tts.name, voice: tts.voice }
	}

	/**
	 * Everything a voice setup screen shows: each engine with whether it can
	 * run (local servers are asked, for at most 1.5 s), what is chosen, and
	 * how to get the engines that are not set up.
	 *
	 * @example
	 * ```typescript
	 * const view = await container.feature('voiceProviders').setupView()
	 * view.engines.filter(e => e.status === 'ready')
	 * ```
	 */
	async setupView(): Promise<VoiceSetupView> {
		const engines = this.list()
		const declared = new Set(Object.keys(this.configSection()))
		const reachable = new Map<string, boolean>()
		await Promise.all([...new Set(engines.filter((e) => /^https?:\/\//.test(e.where) && !CLOUD.test(e.where) && !e.problem).map((e) => e.where))].map(async (where) => {
			reachable.set(where, await answers(where))
		}))
		const rows: VoiceEngineStatus[] = engines.map((e) => {
			let status = 'ready'
			let statusText = e.where === 'local' ? 'runs on this Mac' : `at ${e.where.replace(/^https?:\/\//, '')}`
			if (e.problem) {
				status = /not set/.test(e.problem) ? 'needs key' : 'not installed'
				statusText = e.problem
			} else if (reachable.has(e.where) && !reachable.get(e.where)) {
				status = 'not running'
				statusText = `${e.where.replace(/^https?:\/\//, '')} did not answer`
			}
			const guide = VOICE_ENGINE_GUIDES.find((g) => g.id === e.id || g.id === e.engine)?.id
				?? (e.engine === 'openai-audio' ? (e.kind === 'tts' ? 'kokoro' : 'whisper-server') : null)
			const configured = declared.has(e.id)
			const own = configured ? this.modelProviders.get(e.id) : undefined
			const keyEnv = KEY_ENGINES[e.id] && e.engine === KEY_ENGINES[e.id]!.apiMode ? KEY_ENGINES[e.id]!.env
				: own && e.engine === 'openai-audio' ? (own.apiKeyEnv || (own.apiKey ? 'apiKey' : null)) : null
			return { ...e, status, statusText, configured, keyEnv, guide }
		})
		const preferences = this.preferences()
		// VoiceBox answers, but speaks only with a model it has downloaded: say which one, or what to get.
		await Promise.all(rows.filter((r) => r.engine === 'voicebox' && r.status === 'ready').map(async (row) => {
			const profile = this.modelProviders.get(row.id)
			const profileId = preferences.tts === row.id && preferences.voice ? preferences.voice : profile?.voice
			try {
				const client = this.container.client('voicebox' as any, profile?.baseURL ? { baseURL: profile.baseURL } : {})
				const pick = await client.pickEngine(profileId)
				row.statusText = `${row.statusText} · speaks with ${pick.model}`
			} catch (err: any) {
				// An older VoiceBox has no model list: leave it as ready.
				if (err?.status === 404) return
				row.status = 'not installed'
				row.statusText = String(err?.message ?? err).split('\n')[0]!
			}
		}))
		const active = { stt: this.defaultSpec('stt'), tts: this.defaultSpec('tts'), voice: null as string | null }
		if (active.tts) active.voice = preferences.tts === active.tts && preferences.voice ? preferences.voice : (this.modelProviders.get(active.tts)?.voice ?? null)
		const guides = VOICE_ENGINE_GUIDES.map((g) => ({ ...g, ready: rows.some((r) => r.guide === g.id && r.status === 'ready') }))
		return { preferences, active, engines: rows, guides, configFile: this.configFile, preferencesFile: this.preferencesStore.path }
	}

	/** The machine file's top-level map, or empty. */
	private configSection(): Record<string, any> {
		const fs = this.container.feature('fs')
		if (!fs.exists(this.configFile)) return {}
		try {
			const doc = this.container.feature('yaml').parse(String(fs.readFile(this.configFile, 'utf8')))
			return doc && typeof doc === 'object' ? doc : {}
		} catch {
			return {}
		}
	}

	private configEntry(id: string): Record<string, any> {
		const entry = this.configSection()[id]
		return entry && typeof entry === 'object' ? { ...entry } : {}
	}

	/** Write one entry, keeping the rest of the file as it is, then load it. */
	private async writeEntry(id: string, entry: Record<string, any>) {
		const fs = this.container.feature('fs')
		const path = this.configFile
		const text = fs.exists(path) ? String(fs.readFile(path, 'utf8')) : '# Machine-wide model providers, available to every luca project on this Mac.\n# Shape: luca describe modelProviders\n'
		let doc: any
		try { doc = this.container.feature('yaml').parse(text) } catch { throw new Error(`${path} does not parse as YAML. Fix it first`) }
		// Comments only parse as nothing: that is an empty file, not a broken one.
		if (doc != null && typeof doc !== 'object') throw new Error(`${path} is not a map of providers. Fix it first`)
		if (doc?.providers && typeof doc.providers === 'object') throw new Error(`${path} nests providers under providers:. Add ${id} there by hand`)
		const block = this.container.feature('yaml').stringify({ [id]: entry })
		fs.ensureFolder(this.container.paths.dirname(path))
		fs.writeFileSync(path, setConfigEntry(text, id, block))
		this.reloadProviders()
	}

	private reloadProviders(removed?: string) {
		const mp = this.modelProviders
		if (removed) { try { mp.removeProfile(removed) } catch {} }
		// A configFile option stands in for the machine file (the one source with no key).
		try { mp.loadConfigFiles(mp.configSources.map((s: any) => (!s.key && this.options.configFile ? { path: this.configFile } : s))) } catch {}
	}

	// ── Telnyx ────────────────────────────────────────────────────────────────

	private telnyxKey(profile?: any): string | undefined {
		return profile?.apiKey || process.env[profile?.apiKeyEnv || 'TELNYX_API_KEY'] || process.env.TELNYX_API_KEY || undefined
	}

	private telnyx(profile?: any): any {
		const apiKey = this.telnyxKey(profile)
		return this.container.feature('telnyxConnector' as any, { noTools: true, ...(apiKey ? { apiKey } : {}) })
	}

	/** afconvert (macOS) or ffmpeg, to turn a compressed clip into PCM. */
	get audioDecoder(): string | null {
		const os = this.container.feature('os')
		for (const bin of ['afconvert', 'ffmpeg']) {
			const found = os.whichCommand(bin)
			if (found && found.startsWith('/')) return found
		}
		return null
	}

	/** Any audio clip as PCM16 mono at 24 kHz. A WAV is read as is. */
	private async decodeAudio(bytes: Uint8Array): Promise<{ pcm: Uint8Array; sampleRate: number }> {
		if (isWav(bytes)) return wavToPcm16(bytes, 24_000)
		const decoder = this.audioDecoder
		if (!decoder) throw new Error('Decoding this audio needs afconvert or ffmpeg')
		const fs = this.container.feature('fs')
		const dir = this.container.paths.resolve(this.container.feature('os').tmpdir, `luca-voice-${this.container.utils.uuid()}`)
		fs.ensureFolder(dir)
		const input = this.container.paths.resolve(dir, 'in')
		const output = this.container.paths.resolve(dir, 'out.wav')
		try {
			fs.writeFileSync(input, Buffer.from(bytes))
			const args = decoder.endsWith('afconvert')
				? ['-f', 'WAVE', '-d', 'LEI16@24000', '-c', '1', input, output]
				: ['-y', '-loglevel', 'error', '-i', input, '-ac', '1', '-ar', '24000', '-f', 'wav', output]
			const run = await this.container.feature('proc').spawnAndCapture(decoder, args)
			if (run.exitCode !== 0 || !fs.exists(output)) throw new Error(`${decoder} could not decode the audio: ${String(run.stderr || '').trim().slice(0, 200)}`)
			const wav = fs.readFile(output, null) as Buffer
			return wavToPcm16(new Uint8Array(wav.buffer, wav.byteOffset, wav.byteLength), 24_000)
		} finally {
			try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
		}
	}

	private keyOf(profile: any): string | undefined {
		if (!profile || profile.auth === 'none') return undefined
		if (profile.apiKey) return profile.apiKey
		if (profile.apiKeyEnv) return process.env[profile.apiKeyEnv]
		if (/^https:\/\/api\.openai\.com/.test(String(profile.baseURL || ''))) return process.env.OPENAI_API_KEY
		return undefined
	}
}

export default VoiceProviders
