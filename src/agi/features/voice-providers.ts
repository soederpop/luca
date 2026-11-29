import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema } from '../../schemas/base.js'
import { Feature } from '../../node/feature.js'
import type { SpeechAudioChunk, SpeechSynthesisTransport } from './speech-turn.js'
import { wavToPcm16 } from '../../voice/audio.js'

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
	/** openai-audio, whisper-cli, elevenlabs or voicebox. */
	engine: string
	/** Where it runs: a URL, or `local`. */
	where: string
	/** Why it cannot run now, or null when it can be tried. */
	problem: string | null
}

export const VoiceProvidersOptionsSchema = FeatureOptionsSchema.extend({
	stt: z.string().optional().describe('Default speech-to-text spec: a provider id from model-providers.yml (kind: stt), openai, or whisper-cli[:model]. Default: the first stt provider configured, else whisper-cli'),
	tts: z.string().optional().describe('Default text-to-speech spec: a provider id from model-providers.yml (kind: tts), openai, elevenlabs, or voicebox. Default: the first tts provider configured'),
	voice: z.string().optional().describe('Default voice for text-to-speech. Each engine has its own default'),
	language: z.string().optional().describe('Spoken language hint for speech-to-text, such as en'),
})
export type VoiceProvidersOptions = z.infer<typeof VoiceProvidersOptionsSchema>

export const VoiceProvidersStateSchema = FeatureStateSchema.extend({})

/** Removes stage directions such as `[laughs]` and markdown leftovers that should not be spoken. */
export function spokenText(text: string): string {
	return text.replace(/\[[^\]]*\]/g, '').replace(/[*_`#>]+/g, '').replace(/\s{2,}/g, ' ').trim()
}

const ELEVENLABS_PCM_RATE = 24_000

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
 *
 * Both kinds of engine take and give PCM16 mono, so voiceChat and SpeechTurn
 * never see a file format.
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

	/** The spec used when none is given. */
	defaultSpec(kind: 'stt' | 'tts'): string | null {
		const configured = kind === 'stt' ? this.options.stt : this.options.tts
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
				const key = this.keyOf(p)
				out.push({ id: p.id, kind, label: p.label || p.id, engine: p.apiMode, where: p.baseURL || '', problem: p.auth === 'apiKey' && !key ? `${p.apiKeyEnv || 'its API key'} is not set` : null })
			}
		}
		const whisper = this.container.feature('whisperCli' as any)
		out.push({ id: 'whisper-cli', kind: 'stt', label: 'whisper.cpp (local)', engine: 'whisper-cli', where: 'local', problem: whisper.problem })
		const openai = process.env.OPENAI_API_KEY ? null : 'OPENAI_API_KEY is not set'
		out.push({ id: 'openai', kind: 'stt', label: 'OpenAI Whisper', engine: 'openai-audio', where: 'https://api.openai.com', problem: openai })
		out.push({ id: 'openai', kind: 'tts', label: 'OpenAI TTS', engine: 'openai-audio', where: 'https://api.openai.com', problem: openai })
		if (!out.some((e) => e.id === 'elevenlabs')) out.push({ id: 'elevenlabs', kind: 'tts', label: 'ElevenLabs', engine: 'elevenlabs', where: 'https://api.elevenlabs.io', problem: process.env.ELEVENLABS_API_KEY ? null : 'ELEVENLABS_API_KEY is not set' })
		if (!out.some((e) => e.id === 'voicebox')) out.push({ id: 'voicebox', kind: 'tts', label: 'VoiceBox (local)', engine: 'voicebox', where: process.env.VOICEBOX_URL || 'http://127.0.0.1:17493', problem: null })
		return out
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
		const language = this.options.language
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
		}
		// A configured provider of the same name wins over the built-in defaults.
		const profile = builtin[name] ? { ...builtin[name], ...(this.modelProviders.get(name) || {}) } : this.profile(name)
		const voice = options.voice || this.options.voice || profile.voice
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

	private keyOf(profile: any): string | undefined {
		if (!profile || profile.auth === 'none') return undefined
		if (profile.apiKey) return profile.apiKey
		if (profile.apiKeyEnv) return process.env[profile.apiKeyEnv]
		if (/^https:\/\/api\.openai\.com/.test(String(profile.baseURL || ''))) return process.env.OPENAI_API_KEY
		return undefined
	}
}

export default VoiceProviders
