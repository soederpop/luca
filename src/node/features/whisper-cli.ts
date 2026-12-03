import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import { Feature } from '../feature.js'
import { lucaHome } from '../../setup/paths.js'
import { isWav, pcm16ToWav } from '../../voice/audio.js'

declare module 'luca/feature' {
	interface AvailableFeatures {
		whisperCli: typeof WhisperCli
	}
}

/** Models whisper.cpp publishes, by short name. */
export const WHISPER_CLI_MODELS = ['tiny', 'tiny.en', 'base', 'base.en', 'small', 'small.en', 'medium', 'medium.en', 'large-v3', 'large-v3-turbo'] as const

export const WhisperCliOptionsSchema = FeatureOptionsSchema.extend({
	binary: z.string().default('whisper-cli').describe('The whisper.cpp CLI to run (a name on PATH or a path). `brew install whisper-cpp` puts it on PATH'),
	model: z.string().optional().describe('A ggml model: a path, or a short name such as base.en looked up in modelsDir. Defaults to the first model found, smallest English first'),
	modelsDir: z.string().optional().describe('Where models live. Default ~/.luca/models/whisper'),
	language: z.string().default('en').describe('Spoken language, or auto to detect'),
	threads: z.number().optional().describe('CPU threads (-t). Default is whisper-cli\'s own'),
	timeoutMs: z.number().default(120_000).describe('Kill a transcription that runs longer than this'),
})
export type WhisperCliOptions = z.infer<typeof WhisperCliOptionsSchema>

export const WhisperCliStateSchema = FeatureStateSchema.extend({
	transcriptions: z.number().default(0).describe('Transcriptions run'),
	lastLatencyMs: z.number().optional().describe('How long the last transcription took, in milliseconds'),
})
export type WhisperCliState = z.infer<typeof WhisperCliStateSchema>

export const WhisperCliEventsSchema = FeatureEventsSchema.extend({
	transcribed: z.tuple([z.object({
		text: z.string().describe('The recognized text'),
		ms: z.number().describe('How long it took'),
	}).describe('A transcription finished')]),
})

/** Per-call options for `transcribe()`. */
export interface WhisperCliTranscribeOptions {
	/** Rate of raw PCM16 input. Ignored for WAV input. Default 16000. */
	sampleRate?: number
	language?: string
	/** Words to bias toward (--prompt). */
	prompt?: string
	/** Kills the process. */
	signal?: AbortSignal
}

/**
 * Local speech-to-text through the whisper.cpp CLI. Each call writes a WAV to
 * a temp file, runs `whisper-cli` on it and reads the text from stdout.
 * Nothing leaves the machine.
 *
 * Gotcha: every call loads the model again. On Apple silicon the first run
 * after boot also compiles Metal kernels, which can take 10 seconds. For
 * low-latency voice chat, a Whisper server behind the speechToText client is
 * faster; this is the no-server option.
 *
 * Input is bytes, not a file path: read the file first. A WAV, FLAC, OGG or
 * ID3-tagged MP3 file is passed through as it is. Any other bytes are treated
 * as raw PCM16 mono. m4a and webm are not detected, so convert those to WAV.
 * The result is one plain string. There are no timestamps or segments.
 *
 * @example
 * ```typescript
 * // (no-run) needs the whisper-cli program and a downloaded model
 * const whisper = container.feature('whisperCli', { model: 'base.en' })
 * if (whisper.problem) throw new Error(whisper.problem) // says what to install
 * const wavBytes = await container.feature('fs').readFileAsync('recordings/memo.wav', null)
 * const text = await whisper.transcribe(wavBytes)
 * // "Remember to order two inner tubes for the shop."
 * ```
 */
export class WhisperCli extends Feature<WhisperCliState, WhisperCliOptions> {
	static override shortcut = 'features.whisperCli' as const
	static override stability = 'experimental' as const
	static override category = 'media-browser' as const
	static override stateSchema = WhisperCliStateSchema
	static override optionsSchema = WhisperCliOptionsSchema
	static override eventsSchema = WhisperCliEventsSchema
	static { Feature.register(this, 'whisperCli') }

	/** Where models live. */
	get modelsDir(): string {
		return this.options.modelsDir || this.container.paths.resolve(lucaHome(), 'models', 'whisper')
	}

	/** The `ggml-*.bin` files in modelsDir. */
	get installedModels(): string[] {
		const fs = this.container.feature('fs')
		if (!fs.exists(this.modelsDir)) return []
		return (fs.readdirSync(this.modelsDir) as string[]).filter((f) => /^ggml-.+\.bin$/.test(f)).sort()
	}

	/** The model file a transcription will load, or null when there is none. */
	get modelPath(): string | null {
		const fs = this.container.feature('fs')
		const named = this.options.model
		if (named) {
			if (named.includes('/')) return fs.exists(named) ? named : null
			const file = this.container.paths.resolve(this.modelsDir, `ggml-${named}.bin`)
			return fs.exists(file) ? file : null
		}
		const installed = this.installedModels
		const preference = ['ggml-base.en.bin', 'ggml-small.en.bin', 'ggml-tiny.en.bin', 'ggml-large-v3-turbo.bin']
		const pick = preference.find((p) => installed.includes(p)) || installed[0]
		return pick ? this.container.paths.resolve(this.modelsDir, pick) : null
	}

	/** The CLI's absolute path, or null when it is not installed. */
	get binaryPath(): string | null {
		const bin = this.options.binary
		if (bin.includes('/')) return this.container.feature('fs').exists(bin) ? bin : null
		const found = this.container.feature('os').whichCommand(bin)
		return found.startsWith('/') ? found : null
	}

	/** What is missing before `transcribe()` can run, or null when ready. */
	get problem(): string | null {
		if (!this.binaryPath) return `${this.options.binary} is not on PATH. Install it with: brew install whisper-cpp`
		if (!this.modelPath) return this.options.model
			? `No whisper model ${this.options.model} in ${this.modelsDir}`
			: `No whisper model in ${this.modelsDir}. Get one with: luca eval "await container.feature('whisperCli').downloadModel('base.en')"`
		return null
	}

	/**
	 * Transcribe audio and return the text, trimmed. Returns a plain string,
	 * and an empty string for silence. Throws the `problem` message when the
	 * program or the model is missing.
	 *
	 * An MP3 is recognized only when it starts with an ID3 tag. An MP3 with no
	 * tag, and any m4a or webm file, is read as raw PCM and gives garbage:
	 * convert those to WAV first.
	 *
	 * @param audio - Raw PCM16 mono, or a WAV/mp3/flac/ogg file's bytes
	 * @param options - Language, prompt, sample rate for raw PCM, abort signal
	 *
	 * @example
	 * ```typescript
	 * // (no-run) needs the whisper-cli program and a downloaded model
	 * const whisper = container.feature('whisperCli')
	 * // a whole audio file: pass its bytes, not its path
	 * const bytes = await container.feature('fs').readFileAsync('recordings/memo.wav', null)
	 * const text = await whisper.transcribe(bytes, { language: 'en', prompt: 'derailleur, Shimano' })
	 * // "The rear derailleur needs a new Shimano cable."
	 *
	 * // raw PCM16 mono from a microphone stream: say the sample rate
	 * const heard = await whisper.transcribe(pcm, { sampleRate: 16000 })
	 * console.log(whisper.state.get('lastLatencyMs')) // 840
	 * ```
	 */
	async transcribe(audio: Uint8Array, options: WhisperCliTranscribeOptions = {}): Promise<string> {
		const problem = this.problem
		if (problem) throw new Error(problem)
		const fs = this.container.feature('fs')
		const os = this.container.feature('os')
		const ext = audioFileExtension(audio)
		const file = this.container.paths.resolve(os.tmpdir, `luca-whisper-${this.container.utils.uuid()}.${ext || 'wav'}`)
		const bytes = ext ? audio : pcm16ToWav(audio, options.sampleRate ?? 16_000)
		await fs.writeFileAsync(file, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
		const startedAt = Date.now()
		try {
			const args = ['-m', this.modelPath!, '-f', file, '-nt', '-np', '-l', options.language || this.options.language]
			if (this.options.threads) args.push('-t', String(this.options.threads))
			if (options.prompt) args.push('--prompt', options.prompt)
			const stdout = await this.run(args, options.signal)
			const text = stdout.split('\n').map((l) => l.trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
			const ms = Date.now() - startedAt
			this.setState({ transcriptions: (this.state.get('transcriptions') || 0) + 1, lastLatencyMs: ms })
			this.emit('transcribed', { text, ms })
			return isSilenceMarker(text) ? '' : text
		} finally {
			await fs.rm(file, { force: true }).catch(() => {})
		}
	}

	/**
	 * Download a ggml model from the whisper.cpp Hugging Face repo into modelsDir.
	 *
	 * @param name - A short name such as base.en (see WHISPER_CLI_MODELS)
	 * @returns The model's path
	 *
	 * @example
	 * ```typescript
	 * // (no-run) downloads a model file from Hugging Face (base.en is about 150 MB)
	 * const path = await container.feature('whisperCli').downloadModel('base.en')
	 * // "/Users/you/.luca/models/whisper/ggml-base.en.bin"
	 * // Returns at once when the file is already there.
	 * ```
	 */
	async downloadModel(name: (typeof WHISPER_CLI_MODELS)[number] | string = 'base.en'): Promise<string> {
		const fs = this.container.feature('fs')
		fs.ensureFolder(this.modelsDir)
		const target = this.container.paths.resolve(this.modelsDir, `ggml-${name}.bin`)
		if (fs.exists(target)) return target
		const url = `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${name}.bin`
		await this.container.feature('downloader').downloadFile(url, target)
		return target
	}

	private run(args: string[], signal?: AbortSignal): Promise<string> {
		return new Promise((resolve, reject) => {
			const child = this.container.feature('proc').spawn(this.binaryPath!, args, { stdio: ['ignore', 'pipe', 'pipe'] } as any)
			let stdout = ''
			let stderr = ''
			const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`whisper-cli took longer than ${this.options.timeoutMs}ms`)) }, this.options.timeoutMs)
			const onAbort = () => { child.kill('SIGKILL'); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) }
			if (signal?.aborted) return onAbort()
			signal?.addEventListener('abort', onAbort, { once: true })
			child.stdout?.on('data', (d: Buffer) => { stdout += d.toString() })
			child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
			child.on('error', (err: Error) => { clearTimeout(timer); reject(err) })
			child.on('close', (code: number | null) => {
				clearTimeout(timer)
				signal?.removeEventListener('abort', onAbort)
				if (code === 0) resolve(stdout)
				else reject(new Error(`whisper-cli exited ${code}: ${stderr.trim().split('\n').slice(-3).join(' ')}`))
			})
		})
	}
}

/**
 * The extension for bytes that are a whole audio file whisper-cli can read,
 * or null for raw PCM. Only tagged headers count: a bare mp3 frame sync is
 * two bytes that raw speech samples can also start with.
 */
function audioFileExtension(bytes: Uint8Array): 'wav' | 'flac' | 'ogg' | 'mp3' | null {
	if (isWav(bytes)) return 'wav'
	const head = String.fromCharCode(...bytes.subarray(0, 4))
	if (head === 'fLaC') return 'flac'
	if (head === 'OggS') return 'ogg'
	if (head.startsWith('ID3')) return 'mp3'
	return null
}

/** whisper.cpp prints these for silence or noise. They are not speech. */
function isSilenceMarker(text: string): boolean {
	return /^[\[(](blank_audio|silence|music|no speech|inaudible)[\])]$/i.test(text.trim())
}

export default WhisperCli
