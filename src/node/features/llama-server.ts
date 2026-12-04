import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import { Feature } from '../feature.js'
import { spawn } from 'node:child_process'
import { subprocessEnv } from '../subprocess-env.js'
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync, rmSync, readdirSync, statSync, chmodSync, createWriteStream } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { join, dirname, resolve, basename } from 'node:path'
import { homedir } from 'node:os'
import { lucaHome } from '../../setup/paths.js'

declare module 'luca/feature' {
	interface AvailableFeatures {
		llamaServer: typeof LlamaServer
	}
}

// ── Schemas ─────────────────────────────────────────────────────────

export const LlamaServerOptionsSchema = FeatureOptionsSchema.extend({
	releaseTag: z.string().optional().describe('llama.cpp GitHub release tag to install (defaults to the pinned known-good build)'),
	chatModel: z.string().optional().describe('Local chat model: a supported model name, or the path of any .gguf file (defaults to LUCA_CHAT_MODEL, then the saved choice, then the pinned default)'),
	mmproj: z.string().optional().describe('Path of the vision projector .gguf for the chat model (defaults to LUCA_CHAT_MMPROJ)'),
	chatPort: z.number().default(8143).describe('Port the chat inference server listens on'),
	embeddingPort: z.number().default(8144).describe('Port the embedding server listens on'),
	contextSize: z.number().optional().describe('Context size (-c) passed to the chat server, in tokens (defaults to LUCA_CHAT_CONTEXT, then 16384)'),
	readyTimeoutMs: z.number().default(180_000).describe('Max time to wait for a spawned server to answer /health (model load can be slow)'),
	idleTimeoutMs: z.number().default(900_000).describe('Idle shutdown: a detached watchdog stops the server after this long with no requests, so it does not hog memory (default 15 minutes; 0 disables)'),
})

export const LlamaServerStateSchema = FeatureStateSchema.extend({
	chatContextSize: z.number().optional().describe('Context size the running chat server reported, in tokens'),
	chatServerRunning: z.boolean().default(false).describe('Whether the chat server answered its last health probe'),
	embeddingServerRunning: z.boolean().default(false).describe('Whether the embedding server answered its last health probe'),
})

export const LlamaServerEventsSchema = FeatureEventsSchema.extend({
	serverStarted: z.tuple([z.object({
		port: z.number().describe('Port the server is listening on'),
		modelPath: z.string().describe('Absolute path of the GGUF the server loaded'),
		embedding: z.boolean().describe('Whether this is an embedding server'),
	}).describe('Server start info')]).describe('When a llama-server process becomes healthy'),
	serverStopped: z.tuple([z.object({
		port: z.number().describe('Port the stopped server was listening on'),
	}).describe('Server stop info')]).describe('When a llama-server process is stopped via stopServer()'),
	downloadProgress: z.tuple([z.object({
		received: z.number().describe('Bytes received so far'),
		total: z.number().describe('Total bytes when known, else 0'),
		target: z.string().describe('What is being downloaded (binary or model name)'),
	}).describe('Download progress')]).describe('Progress events while downloading the binary or model weights'),
}).describe('llama-server lifecycle events')

export type LlamaServerOptions = z.infer<typeof LlamaServerOptionsSchema>
export type LlamaServerState = z.infer<typeof LlamaServerStateSchema>

// ── Pinned versions and sources ─────────────────────────────────────

/**
 * Known-good llama.cpp release tag. Override per-instance with the releaseTag option or the LUCA_LLAMA_RELEASE env var.
 *
 * Pin a b-tag, not a vX.Y.Z tag: llama.cpp's stable releases ship no binaries.
 * Looped models (Inkling 2) give wrong output on builds before b12611.
 * Qwen4 does not load on builds before its tokenizer support merged (b12973 has it).
 */
export const PINNED_LLAMA_RELEASE = 'b12973'

/** Default local chat model — Gemma 4 E2B instruction-tuned, Q4_K_M (~3.1GB). */
export const DEFAULT_CHAT_MODEL = 'gemma-4-E2B-it-Q4_K_M'

/** Where the .gguf weights for each supported local chat model can be downloaded. */
export const CHAT_MODEL_SOURCES: Record<string, { url: string; filename: string; approxSize: string }> = {
	'gemma-4-E2B-it-Q4_K_M': {
		url: 'https://huggingface.co/unsloth/gemma-4-E2B-it-GGUF/resolve/main/gemma-4-E2B-it-Q4_K_M.gguf',
		filename: 'hf_unsloth_gemma-4-E2B-it-Q4_K_M.gguf',
		approxSize: '~3.1GB',
	},
	'gemma-4-E4B-it-Q4_K_M': {
		url: 'https://huggingface.co/unsloth/gemma-4-E4B-it-GGUF/resolve/main/gemma-4-E4B-it-Q4_K_M.gguf',
		filename: 'hf_unsloth_gemma-4-E4B-it-Q4_K_M.gguf',
		approxSize: '~4.8GB',
	},
	// Non-thinking instruct variant on purpose: the zeroshotClassifier's one-token
	// grammar constraint fights the <think> blocks the hybrid Qwen3 models emit.
	'Qwen3-4B-Instruct-2507-Q4_K_M': {
		url: 'https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF/resolve/main/Qwen3-4B-Instruct-2507-Q4_K_M.gguf',
		filename: 'hf_unsloth_Qwen3-4B-Instruct-2507-Q4_K_M.gguf',
		approxSize: '~2.5GB',
	},
	// Inkling 2 Mini is a looped MoE (26.4B total, 3.4B active). The URLs point at
	// Mainline_Support on purpose: the files at the repo root use Unsloth's own
	// layout, which mainline llama-server cannot read. Resident memory at a full
	// 32K context is about the file size plus 2GB (measured: 15.7GB and 18.5GB).
	'Inkling-2-Mini-UD-Q3_K_XL': {
		url: 'https://huggingface.co/unsloth/Inkling-2-Mini-GGUF/resolve/main/Mainline_Support/Inkling-2-Mini-UD-Q3_K_XL.gguf_file',
		filename: 'hf_unsloth_Inkling-2-Mini-UD-Q3_K_XL.gguf',
		approxSize: '~13.6GB',
	},
	'Inkling-2-Mini-UD-Q4_K_XL': {
		url: 'https://huggingface.co/unsloth/Inkling-2-Mini-GGUF/resolve/main/Mainline_Support/Inkling-2-Mini-UD-Q4_K_XL.gguf_file',
		filename: 'hf_unsloth_Inkling-2-Mini-UD-Q4_K_XL.gguf',
		approxSize: '~17.6GB',
	},
}

/** GitHub release asset name per platform-arch, for the pinned tag. */
function releaseAssetName(tag: string): string {
	const key = `${process.platform}-${process.arch}`
	const assets: Record<string, string> = {
		'darwin-arm64': `llama-${tag}-bin-macos-arm64.tar.gz`,
		'darwin-x64': `llama-${tag}-bin-macos-x64.tar.gz`,
		'linux-x64': `llama-${tag}-bin-ubuntu-x64.tar.gz`,
		'linux-arm64': `llama-${tag}-bin-ubuntu-arm64.tar.gz`,
		'win32-x64': `llama-${tag}-bin-win-cpu-x64.zip`,
	}
	const asset = process.env.LUCA_LLAMA_ASSET || assets[key]
	if (!asset) {
		throw new Error(
			`No prebuilt llama-server asset is known for ${key}. ` +
			`Set LUCA_LLAMA_ASSET to a release asset name from https://github.com/ggml-org/llama.cpp/releases/tag/${tag}, ` +
			`or build llama.cpp from source and place llama-server at ${join(lucaHome(), 'llama-cpp', tag)}.`
		)
	}
	return asset
}

/** Where this machine's choice of local chat model is kept (`luca setup --chat-model-name`). */
export function chatModelChoicePath(): string {
	return join(lucaHome(), 'store', 'local-model.json')
}

/** The local chat model this machine chose, when it is one Luca can download. */
export function savedChatModel(): string | undefined {
	try {
		const name = JSON.parse(readFileSync(chatModelChoicePath(), 'utf8'))?.chatModel
		return typeof name === 'string' && CHAT_MODEL_SOURCES[name] ? name : undefined
	} catch {
		return undefined
	}
}

/** Keep `name` as this machine's local chat model. Throws for a model Luca has no source for. */
export function saveChatModel(name: string): string {
	if (!CHAT_MODEL_SOURCES[name]) throw new Error(`Unknown chat model "${name}". Supported models: ${Object.keys(CHAT_MODEL_SOURCES).join(', ')}`)
	const path = chatModelChoicePath()
	mkdirSync(dirname(path), { recursive: true })
	writeFileSync(path, JSON.stringify({ chatModel: name }, null, 2) + '\n')
	return path
}

/**
 * The local chat model in use: the option given, then `LUCA_CHAT_MODEL`, then
 * the machine's saved choice, then the default.
 */
export function resolvedChatModel(option?: string): string {
	return option || process.env.LUCA_CHAT_MODEL || savedChatModel() || DEFAULT_CHAT_MODEL
}

/** Whether a chat model value is the path of a .gguf file and not a model name. */
export function isGgufPath(model: string): boolean {
	return model.toLowerCase().endsWith('.gguf')
}

/** The model id for a chat model value. A .gguf path becomes its file name without the extension. */
export function chatModelIdOf(model: string): string {
	return isGgufPath(model) ? basename(model).slice(0, -'.gguf'.length) : model
}

/** Absolute form of a user-given path. `~` is expanded here because a value from a .env file never passes through a shell. */
function userPath(path: string): string {
	return resolve(path.startsWith('~/') ? join(homedir(), path.slice(2)) : path)
}

/** Default context size of the chat server, in tokens. */
export const DEFAULT_CHAT_CONTEXT = 16384

/** The chat server context size to ask for: the option given, then `LUCA_CHAT_CONTEXT`, then the default. */
export function resolvedChatContext(option?: number): number {
	if (option) return option
	const raw = process.env.LUCA_CHAT_CONTEXT?.trim()
	if (!raw) return DEFAULT_CHAT_CONTEXT
	if (!/^[1-9]\d*$/.test(raw)) throw new Error(`LUCA_CHAT_CONTEXT must be a whole number of tokens, such as 32768. It is "${raw}".`)
	return Number(raw)
}

/** The vision projector in use: the option given, then `LUCA_CHAT_MMPROJ`. */
export function resolvedMmproj(option?: string): string | undefined {
	const path = option || process.env.LUCA_CHAT_MMPROJ
	return path ? userPath(path) : undefined
}

/**
 * Where a chat model's weights are: a .gguf path is used as given, and a model
 * name maps to the cache dir the embedding weights use.
 */
export function chatModelPath(modelName: string): string {
	if (isGgufPath(modelName)) return userPath(modelName)
	const source = CHAT_MODEL_SOURCES[modelName]
	const filename = source?.filename ?? `${modelName}.gguf`
	const cacheBase = process.env.XDG_CACHE_HOME || join(homedir(), '.cache')
	return join(cacheBase, 'luca', 'models', filename)
}

/** Default port of the local chat inference server. */
export const DEFAULT_CHAT_PORT = 8143
/** Default port of the local embedding server. */
export const DEFAULT_EMBEDDING_PORT = 8144

/** The llama.cpp release tag in effect: env override, else the pinned build. */
export function resolvedReleaseTag(tag?: string): string {
	return tag || process.env.LUCA_LLAMA_RELEASE || PINNED_LLAMA_RELEASE
}

/** Absolute path to the installed llama-server binary for a release tag, or null. */
export function installedBinaryPath(tag?: string): string | null {
	return findBinary(join(lucaHome(), 'llama-cpp', resolvedReleaseTag(tag)))
}

export interface EnsureServerProcessOptions {
	/** Absolute path of the GGUF to serve. */
	modelPath: string
	/** Port to serve on. */
	port: number
	/** Vision projector GGUF for a chat server (--mmproj). */
	mmproj?: string
	/** Run as an embedding server (--embedding) instead of a chat server. */
	embedding?: boolean
	/** Context size for chat servers (-c). */
	contextSize?: number
	/** Max time to wait for /health to answer ok (model load can be slow). */
	readyTimeoutMs?: number
	/** llama.cpp release tag override. */
	releaseTag?: string
	/** Idle shutdown window enforced by the detached watchdog (default 15 minutes; 0 disables). */
	idleTimeoutMs?: number
	/** Called once when this call actually spawned (rather than reused) a server. */
	onStarted?: (info: { port: number; modelPath: string; embedding: boolean }) => void
}

/** Default idle window before an unused llama-server is stopped (15 minutes). */
export const DEFAULT_IDLE_TIMEOUT_MS = 900_000

/**
 * Ensure a llama-server process is healthy on a port, spawning a detached one
 * if needed. Reuses a server another luca process already started (first
 * healthy listener wins). Returns the OpenAI-compatible base URL.
 */
export async function ensureServerProcess(opts: EnsureServerProcessOptions): Promise<string> {
	const baseURL = `http://127.0.0.1:${opts.port}/v1`
	const idleMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
	if (opts.mmproj && !existsSync(opts.mmproj)) {
		throw new Error(`Vision projector not found at ${opts.mmproj} — check LUCA_CHAT_MMPROJ or the mmproj option.`)
	}
	if (await probeHealth(opts.port) === 'ok') {
		// Revive the idle watchdog if it died while the server kept running
		ensureWatchdog(opts.port, idleMs)
		return baseURL
	}

	const binary = installedBinaryPath(opts.releaseTag)
	if (!binary) throw new Error('The llama-server binary is not installed. Run `luca setup` to download it.')
	if (!existsSync(opts.modelPath)) {
		throw new Error(`Model weights not found at ${opts.modelPath} — run \`luca setup\` to download them.`)
	}

	mkdirSync(lucaHome(), { recursive: true })
	const logPath = join(lucaHome(), `llama-server-${opts.port}.log`)
	const logFd = openSync(logPath, 'a')
	const args = [
		'-m', opts.modelPath,
		'--host', '127.0.0.1',
		'--port', String(opts.port),
		// The idle watchdog reads request counters from /metrics to detect activity
		'--metrics',
		// Embedding servers must accept a whole chunk in one physical batch —
		// llama-server's default ubatch of 512 rejects the ~900-token section
		// chunks semanticSearch produces. 2048 matches embedding-gemma's context.
		...(opts.embedding
			? ['--embedding', '-c', '2048', '-b', '2048', '-ub', '2048']
			: ['--jinja', '-c', String(opts.contextSize ?? DEFAULT_CHAT_CONTEXT), ...(opts.mmproj ? ['--mmproj', opts.mmproj] : [])]),
	]
	const child = spawn(binary, args, {
		cwd: dirname(binary),
		detached: true,
		stdio: ['ignore', logFd, logFd],
		env: subprocessEnv(),
	})
	child.unref()
	writeFileSync(join(lucaHome(), `llama-server-${opts.port}.pid`), String(child.pid ?? ''))

	const deadline = Date.now() + (opts.readyTimeoutMs ?? 180_000)
	while (Date.now() < deadline) {
		await sleep(400)
		const health = await probeHealth(opts.port)
		if (health === 'ok') {
			ensureWatchdog(opts.port, idleMs)
			opts.onStarted?.({ port: opts.port, modelPath: opts.modelPath, embedding: !!opts.embedding })
			return baseURL
		}
		// A different process may have won a spawn race — that's fine, keep polling
		if (child.exitCode !== null && health === 'down') {
			throw new Error(`llama-server exited before becoming healthy (code ${child.exitCode}). Check the log at ${logPath}`)
		}
	}
	throw new Error(`llama-server on port ${opts.port} did not become healthy in time. Check the log at ${logPath}`)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ── Idle watchdog ───────────────────────────────────────────────────
//
// llama-server has no idle-shutdown of its own, and a resident chat model can
// hold several GB of memory. Every ensureServerProcess() therefore also
// ensures a tiny detached `luca llama-watchdog` process that polls the
// server's /metrics request counters and stops the server once they've been
// still for the idle window. Any request — chat or embedding, from any luca
// process — moves the counters and resets the clock.

/**
 * How the luca CLI re-invokes itself: the compiled binary directly, or
 * `bun <cli.ts>` in dev. Returns null when the current process is not the
 * luca CLI (e.g. a bun test file or a user script) — re-spawning argv there
 * would re-run that script, not luca.
 */
function lucaLauncher(): string[] | null {
	const entry = process.argv[1]
	if (entry && entry.endsWith('.ts')) {
		// The watchdog is spawned with a different cwd, so the dev entry must be absolute
		if (entry.endsWith('cli.ts') && existsSync(entry)) return [process.execPath, resolve(entry)]
		return null
	}
	return [process.execPath]
}

function watchdogPidFile(port: number): string {
	return join(lucaHome(), `llama-watchdog-${port}.pid`)
}

/** True when the pid in a pid file refers to a live process. */
function pidFileAlive(pidFile: string): boolean {
	if (!existsSync(pidFile)) return false
	try {
		const pid = Number(readFileSync(pidFile, 'utf8').trim())
		if (!(pid > 0)) return false
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

/** Spawn the detached idle watchdog for a port unless one is already running. */
export function ensureWatchdog(port: number, idleMs: number): void {
	if (idleMs <= 0) return
	// Never from inside a watchdog, and never under bun test (a respawn there
	// would re-run the test file, not luca)
	if (process.env.LUCA_INTERNAL || process.env.NODE_ENV === 'test') return
	if (pidFileAlive(watchdogPidFile(port))) return
	const launcher = lucaLauncher()
	if (!launcher) return // not running as the luca CLI — no reliable way to respawn
	const [cmd, ...preArgs] = launcher
	const logFd = openSync(join(lucaHome(), `llama-watchdog-${port}.log`), 'a')
	// Re-invoke luca through the LUCA_INTERNAL entrypoint (see src/cli/cli.ts)
	// rather than a user-visible CLI command.
	const child = spawn(cmd!, preArgs, {
		cwd: lucaHome(),
		detached: true,
		stdio: ['ignore', logFd, logFd],
		env: subprocessEnv({
			LUCA_INTERNAL: 'llama-watchdog',
			LUCA_WATCHDOG_PORT: String(port),
			LUCA_WATCHDOG_IDLE_MS: String(idleMs),
		}),
	})
	child.unref()
}

/** Activity snapshot parsed from llama-server's Prometheus /metrics output. */
export interface LlamaMetricsActivity {
	/** Sum of all monotonically increasing `*_total` counters — moves on every request. */
	counterSum: number
	/** Requests currently being processed — nonzero mid-generation. */
	processing: number
}

/** Parse llama-server /metrics text into an activity snapshot. */
export function parseMetricsActivity(text: string): LlamaMetricsActivity {
	let counterSum = 0
	let processing = 0
	for (const line of text.split('\n')) {
		if (!line || line.startsWith('#')) continue
		const match = line.match(/^([^\s{]+)(?:\{[^}]*\})?\s+([-+0-9.eE]+)/)
		if (!match) continue
		const [, name, raw] = match
		const value = Number(raw)
		if (!Number.isFinite(value)) continue
		if (name!.endsWith('_total')) counterSum += value
		if (name!.includes('requests_processing')) processing += value
	}
	return { counterSum, processing }
}

/** Stop the llama-server on a port via its pid file. Returns whether a kill was attempted. */
export function stopServerOnPort(port: number): boolean {
	const pidFile = join(lucaHome(), `llama-server-${port}.pid`)
	if (!existsSync(pidFile)) return false
	try {
		const pid = Number(readFileSync(pidFile, 'utf8').trim())
		if (pid > 0) process.kill(pid, 'SIGTERM')
	} catch { /* already gone */ }
	rmSync(pidFile, { force: true })
	return true
}

export interface WatchdogOptions {
	port: number
	idleMs: number
	/** Poll interval (default 30s). */
	pollMs?: number
	log?: (message: string) => void
}

/**
 * The idle-watchdog loop run by `luca llama-watchdog`. Polls /metrics; any
 * counter movement or in-flight request resets the idle clock. Returns when
 * the server has been stopped for idleness or is discovered already gone.
 */
export async function runWatchdog(opts: WatchdogOptions): Promise<'stopped-idle' | 'server-gone' | 'already-watched'> {
	const { port, idleMs } = opts
	const pollMs = opts.pollMs ?? 30_000
	const log = opts.log ?? (() => {})
	const pidFile = watchdogPidFile(port)

	if (pidFileAlive(pidFile)) return 'already-watched'
	mkdirSync(lucaHome(), { recursive: true })
	writeFileSync(pidFile, String(process.pid))

	let lastCounterSum: number | null = null
	let lastActivity = Date.now()
	let downMisses = 0

	const cleanup = () => rmSync(pidFile, { force: true })
	try {
		log(`watchdog for port ${port} started (idle window ${idleMs}ms, poll ${pollMs}ms)`)
		while (true) {
			await sleep(pollMs)

			let activity: LlamaMetricsActivity | null = null
			try {
				const res = await fetch(`http://127.0.0.1:${port}/metrics`, { signal: AbortSignal.timeout(3000) })
				// A server without --metrics (started by an older luca) answers 404:
				// no activity signal, so the idle window runs from watchdog start.
				activity = res.ok ? parseMetricsActivity(await res.text()) : null
				downMisses = 0
			} catch {
				// Two consecutive failed polls = the server is gone; stop watching.
				if (++downMisses >= 2) { log('server no longer answering — exiting'); return 'server-gone' }
				continue
			}

			if (activity && (activity.processing > 0 || activity.counterSum !== lastCounterSum)) {
				lastCounterSum = activity?.counterSum ?? lastCounterSum
				lastActivity = Date.now()
			}

			if (Date.now() - lastActivity >= idleMs) {
				log(`idle for ${idleMs}ms — stopping llama-server on port ${port}`)
				stopServerOnPort(port)
				return 'stopped-idle'
			}
		}
	} finally {
		cleanup()
	}
}

/** What a running llama-server says it loaded: the model file and the context size of one conversation. */
export async function servedProps(port: number): Promise<{ modelPath?: string; contextSize?: number }> {
	try {
		const res = await fetch(`http://127.0.0.1:${port}/props`, { signal: AbortSignal.timeout(2000) })
		const props = res.ok ? ((await res.json()) as any) : undefined
		const path = props?.model_path
		const size = props?.default_generation_settings?.n_ctx
		return {
			modelPath: typeof path === 'string' ? path : undefined,
			contextSize: typeof size === 'number' && size > 0 ? size : undefined,
		}
	} catch {
		return {}
	}
}

/** One /health round trip. llama-server answers 200 when the model is loaded, 503 while loading. */
export async function probeHealth(port: number, timeoutMs = 2000): Promise<'ok' | 'loading' | 'down'> {
	try {
		const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) })
		if (res.ok) return 'ok'
		return 'loading'
	} catch {
		return 'down'
	}
}

/**
 * Downloads, supervises, and health-checks local `llama-server` processes —
 * luca's local inference substrate. The llama.cpp server binary installs once
 * per machine into `~/.luca/llama-cpp/<tag>/` and serves GGUF models over an
 * OpenAI-compatible HTTP API on localhost. Chat and embedding models run as
 * separate server processes on separate ports, spawned on demand and shared by
 * every luca process on the machine.
 *
 * This is what backs the `local` model provider: a blank assistant with no
 * provider configured and no OPENAI_API_KEY resolves to `local`, which calls
 * `ensureChatServer()` here before the first request.
 *
 * @example
 * ```typescript
 * const llama = container.feature('llamaServer')
 * if (!llama.binaryInstalled) await llama.downloadBinary()
 * if (!llama.chatModelInstalled) await llama.downloadChatModel()
 * const baseURL = await llama.ensureChatServer() // http://127.0.0.1:8143/v1
 * ```
 */
export class LlamaServer extends Feature<LlamaServerState, LlamaServerOptions> {
	static override description = 'Download and supervise local llama-server processes serving GGUF models over an OpenAI-compatible API.'
	static override stateSchema = LlamaServerStateSchema
	static override optionsSchema = LlamaServerOptionsSchema
	static override eventsSchema = LlamaServerEventsSchema
	static override shortcut = 'features.llamaServer' as const
	static override stability = 'experimental' as const
	static override category = 'ai-assistants' as const
	static { Feature.register(this, 'llamaServer') }

	/** The llama.cpp release tag this instance installs and runs. */
	get releaseTag(): string {
		return resolvedReleaseTag(this.options.releaseTag)
	}

	/** The configured local chat model: a supported name, or the path of a .gguf file. */
	get chatModel(): string {
		return resolvedChatModel(this.options.chatModel)
	}

	/** The model id sent in requests. A .gguf path becomes its file name without the extension. */
	get chatModelId(): string {
		return chatModelIdOf(this.chatModel)
	}

	/**
	 * The chat server's context size in tokens: what the running server reported,
	 * else the size it will be started with. A reused server can have another size
	 * than the one configured here.
	 */
	get chatContextSize(): number {
		return this.state.get('chatContextSize') ?? resolvedChatContext(this.options.contextSize)
	}

	/** Directory the release archive is extracted into (binary + its shared libraries). */
	get installDir(): string {
		return join(lucaHome(), 'llama-cpp', this.releaseTag)
	}

	/** Absolute path to the llama-server binary, or null when not installed. */
	get binaryPath(): string | null {
		return findBinary(this.installDir)
	}

	/** Whether the llama-server binary is installed for the pinned release. */
	get binaryInstalled(): boolean {
		return this.binaryPath !== null
	}

	/** Absolute path where the configured chat model's weights live (whether or not downloaded yet). */
	get chatModelPath(): string {
		return chatModelPath(this.chatModel)
	}

	/** Whether the configured chat model's weights are downloaded. */
	get chatModelInstalled(): boolean {
		return existsSync(this.chatModelPath)
	}

	/** Whether local chat inference is fully installed (binary + chat model weights). */
	get chatReady(): boolean {
		return this.binaryInstalled && this.chatModelInstalled
	}

	/** The OpenAI-compatible base URL of the chat server. */
	get chatBaseURL(): string {
		return `http://127.0.0.1:${this.options.chatPort}/v1`
	}

	/** The OpenAI-compatible base URL of the embedding server. */
	get embeddingBaseURL(): string {
		return `http://127.0.0.1:${this.options.embeddingPort}/v1`
	}

	/**
	 * Download and extract the pinned llama.cpp release into ~/.luca/llama-cpp/<tag>/.
	 * Skips when the binary is already installed. Emits downloadProgress events.
	 *
	 * @returns The absolute path to the installed llama-server binary
	 *
	 * @example
	 * ```typescript
	 * const path = await container.feature('llamaServer').downloadBinary()
	 * ```
	 */
	async downloadBinary(): Promise<string> {
		const existing = this.binaryPath
		if (existing) return existing

		const tag = this.releaseTag
		const asset = releaseAssetName(tag)
		const url = `https://github.com/ggml-org/llama.cpp/releases/download/${tag}/${asset}`
		mkdirSync(this.installDir, { recursive: true })

		const archivePath = join(this.installDir, asset)
		await this.downloadFile(url, archivePath, `llama-server ${tag}`)

		try {
			// Spawned so a multi-second extract does not freeze the event loop.
			const [cmd, args]: [string, string[]] = asset.endsWith('.zip')
				? ['unzip', ['-o', '-q', archivePath, '-d', this.installDir]]
				: ['tar', ['-xzf', archivePath, '-C', this.installDir]]
			const result = await this.container.feature('proc').spawnAndCapture(cmd, args)
			if (result.exitCode !== 0 || result.error) {
				throw new Error(`Failed to extract ${asset} (${cmd} exited ${result.exitCode}): ${result.stderr.trim() || result.error?.message || ''}`)
			}
		} finally {
			rmSync(archivePath, { force: true })
		}

		const binary = this.binaryPath
		if (!binary) {
			throw new Error(`Extracted ${asset} but found no llama-server binary under ${this.installDir}`)
		}
		if (process.platform !== 'win32') chmodSync(binary, 0o755)
		return binary
	}

	/**
	 * Download the configured chat model's GGUF weights into the shared model
	 * cache. Streams to a temp file and renames atomically; skips when already
	 * present. Emits downloadProgress events (these files are large — the
	 * default model is ~3.1GB).
	 *
	 * @param modelName - Chat model to fetch (default: the configured chatModel)
	 * @returns The absolute path to the weights file
	 *
	 * @example
	 * ```typescript
	 * const llama = container.feature('llamaServer')
	 * llama.on('downloadProgress', ({ received, total }) => console.log(received, '/', total))
	 * await llama.downloadChatModel()
	 * ```
	 */
	async downloadChatModel(modelName: string = this.chatModel): Promise<string> {
		const source = CHAT_MODEL_SOURCES[modelName]
		if (isGgufPath(modelName)) {
			const path = chatModelPath(modelName)
			if (existsSync(path)) return path
			throw new Error(`No model file at ${path}. Check LUCA_CHAT_MODEL or the chatModel option.`)
		}
		if (!source) {
			throw new Error(
				`No download source for chat model "${modelName}". ` +
				`Supported models: ${Object.keys(CHAT_MODEL_SOURCES).join(', ')}`
			)
		}
		const dest = chatModelPath(modelName)
		if (existsSync(dest)) return dest
		await this.downloadFile(source.url, dest, modelName)
		return dest
	}

	/**
	 * Ensure a llama-server is healthy on the chat port, spawning one if needed.
	 * Reuses a server another luca process already started. Throws with setup
	 * guidance when the binary or model weights are missing. When the chat model
	 * is a .gguf path, it also throws if the running server loaded another file.
	 *
	 * @returns The OpenAI-compatible base URL of the chat server
	 */
	async ensureChatServer(): Promise<string> {
		await this.ensureServer({
			modelPath: this.requireChatInstalled(),
			port: this.options.chatPort,
			embedding: false,
			mmproj: resolvedMmproj(this.options.mmproj),
		})
		const served = await servedProps(this.options.chatPort)
		this.requireServedModel(served.modelPath)
		this.state.set('chatContextSize', served.contextSize)
		this.state.set('chatServerRunning', true)
		return this.chatBaseURL
	}

	/**
	 * Ensure a llama-server with --embedding is healthy on the embedding port,
	 * spawning one if needed.
	 *
	 * @param modelPath - Absolute path to the embedding GGUF to serve
	 * @returns The OpenAI-compatible base URL of the embedding server
	 */
	async ensureEmbeddingServer(modelPath: string): Promise<string> {
		if (!existsSync(modelPath)) {
			throw new Error(`Embedding model weights not found at ${modelPath} — run \`luca setup\` to download them.`)
		}
		await this.ensureServer({ modelPath, port: this.options.embeddingPort, embedding: true })
		this.state.set('embeddingServerRunning', true)
		return this.embeddingBaseURL
	}

	/**
	 * Stop the server on a port by pid file. No-op when no pid file exists.
	 *
	 * @param port - Port of the server to stop (default: the chat port)
	 */
	stopServer(port: number = this.options.chatPort): boolean {
		const pidFile = this.pidFilePath(port)
		if (!existsSync(pidFile)) return false
		try {
			const pid = Number(readFileSync(pidFile, 'utf8').trim())
			if (pid > 0) process.kill(pid, 'SIGTERM')
		} catch { /* already gone */ }
		rmSync(pidFile, { force: true })
		if (port === this.options.chatPort) {
			this.state.set('chatServerRunning', false)
			this.state.set('chatContextSize', undefined)
		}
		if (port === this.options.embeddingPort) this.state.set('embeddingServerRunning', false)
		this.emit('serverStopped', { port })
		return true
	}

	/**
	 * Install/runtime status snapshot — what's downloaded and what's answering
	 * health probes right now.
	 */
	async status(): Promise<{
		releaseTag: string
		binaryInstalled: boolean
		binaryPath: string | null
		chatModel: string
		chatModelInstalled: boolean
		chatModelPath: string
		chatServer: 'ok' | 'loading' | 'down'
		embeddingServer: 'ok' | 'loading' | 'down'
	}> {
		return {
			releaseTag: this.releaseTag,
			binaryInstalled: this.binaryInstalled,
			binaryPath: this.binaryPath,
			chatModel: this.chatModel,
			chatModelInstalled: this.chatModelInstalled,
			chatModelPath: this.chatModelPath,
			chatServer: await probeHealth(this.options.chatPort),
			embeddingServer: await probeHealth(this.options.embeddingPort),
		}
	}

	// ── Internals ─────────────────────────────────────────────────────

	private requireChatInstalled(): string {
		if (!this.binaryInstalled) {
			throw new Error('The llama-server binary is not installed. Run `luca setup` to download it.')
		}
		if (!this.chatModelInstalled && isGgufPath(this.chatModel)) {
			throw new Error(`No model file at ${this.chatModelPath}. Check LUCA_CHAT_MODEL or the chatModel option.`)
		}
		if (!this.chatModelInstalled) {
			throw new Error(
				`The local chat model (${this.chatModel}) is not downloaded. Run \`luca setup\` to download it ` +
				`(${CHAT_MODEL_SOURCES[this.chatModel]?.approxSize ?? 'large file'}).`
			)
		}
		return this.chatModelPath
	}

	/**
	 * The first healthy listener on the port wins, so a server that is already
	 * up may hold another model. Someone who named an exact file must not get
	 * answers from a different one. It is not restarted here, because another
	 * luca process may be using it.
	 */
	private requireServedModel(served?: string): void {
		if (!isGgufPath(this.chatModel)) return
		if (!served || resolve(served) === this.chatModelPath) return
		throw new Error(
			`Port ${this.options.chatPort} already serves ${served}, not ${this.chatModelPath}. ` +
			`Stop it with \`luca eval "container.feature('llamaServer').stopServer()"\`, then retry.`
		)
	}

	private pidFilePath(port: number): string {
		return join(lucaHome(), `llama-server-${port}.pid`)
	}

	private async ensureServer(opts: { modelPath: string; port: number; embedding: boolean; mmproj?: string }): Promise<void> {
		await ensureServerProcess({
			...opts,
			contextSize: opts.embedding ? undefined : resolvedChatContext(this.options.contextSize),
			readyTimeoutMs: this.options.readyTimeoutMs,
			releaseTag: this.options.releaseTag,
			idleTimeoutMs: this.options.idleTimeoutMs,
			onStarted: (info) => this.emit('serverStarted', info),
		})
	}

	/** Stream a URL to disk with progress events and an atomic rename. */
	private async downloadFile(url: string, dest: string, target: string): Promise<void> {
		mkdirSync(dirname(dest), { recursive: true })
		const response = await fetch(url, { redirect: 'follow' })
		if (!response.ok || !response.body) {
			throw new Error(`Failed to download ${target} from ${url}: HTTP ${response.status}`)
		}
		const total = Number(response.headers.get('content-length') ?? 0)
		let received = 0
		const tmpPath = `${dest}.download-${process.pid}`
		try {
			const progress = new TransformStream<Uint8Array, Uint8Array>({
				transform: (chunk, controller) => {
					received += chunk.byteLength
					this.emit('downloadProgress', { received, total, target })
					controller.enqueue(chunk)
				},
			})
			await pipeline(
				Readable.fromWeb(response.body.pipeThrough(progress) as any),
				createWriteStream(tmpPath),
			)
			await rename(tmpPath, dest)
		} catch (err) {
			await rm(tmpPath, { force: true }).catch(() => {})
			throw err
		}
	}
}

/** Recursively locate the llama-server binary inside an extracted release dir. */
function findBinary(root: string): string | null {
	if (!existsSync(root)) return null
	const name = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'
	const queue = [root]
	while (queue.length) {
		const dir = queue.shift()!
		let entries: string[]
		try { entries = readdirSync(dir) } catch { continue }
		for (const entry of entries) {
			const full = join(dir, entry)
			let stats
			try { stats = statSync(full) } catch { continue }
			if (stats.isDirectory()) queue.push(full)
			else if (entry === name) return full
		}
	}
	return null
}

export default LlamaServer
