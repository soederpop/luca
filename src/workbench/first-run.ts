/**
 * The host tasks behind the `first-time-user` guide: find out whether this
 * Mac already has a way to reach a model, and make the best one Luca's
 * default.
 *
 * In order of preference: Claude Code (signed in), Codex (signed in), an
 * OpenAI or Anthropic key, a model server already running (LM Studio,
 * Ollama, on this Mac or the tailnet), and last the local llama-server model.
 *
 * The guide never types into a shell itself. Installs and sign-ins run in a
 * terminal tile that the app starts from its own short list of commands.
 *
 * Last, `tailscale-check` says whether this Mac is on a tailnet, so the guide
 * can offer Tailscale to a user who does not have it.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, statfsSync } from 'node:fs'
import { dirname } from 'node:path'
import { homedir, totalmem, arch, platform } from 'node:os'
import type { AiEnvironment } from './ai.js'
import type { GuideTask } from './guide.js'
import { providersDestinations } from '../commands/setup.js'
import { CHAT_MODEL_SOURCES, DEFAULT_CHAT_MODEL, resolvedChatModel } from '../node/features/llama-server.js'

const CHECK_MS = 8000
/** Built-in profiles whose model is a stand-in, not one the server has. */
const PLACEHOLDER_PROFILES = new Set(['lmstudio', 'ollama'])

/**
 * Where the guide's own installers put the CLIs, in this user's home. A host
 * started before the install does not have these on PATH yet.
 *
 * Shared folders like /opt/homebrew/bin are left out on purpose: a CLI there
 * that is not on this user's PATH cannot be run from their terminal, so the
 * guide must not call it installed.
 */
export function binaryDirs(home: string): string[] {
	return [
		`${home}/.local/bin`,
		`${home}/.claude/local`,
		`${home}/.bun/bin`,
		`${home}/.npm-global/bin`,
	]
}

/** The first `name` on PATH, else in `binaryDirs`. Null when it is nowhere. */
export function findBinary(name: string, path: string, home: string, exists: (p: string) => boolean = existsSync): string | null {
	const dirs = [...String(path || '').split(':').filter(Boolean), ...binaryDirs(home)]
	for (const dir of dirs) {
		const full = `${dir.replace(/\/+$/, '')}/${name}`
		if (exists(full)) return full
	}
	return null
}

/** Put `dir` on this host's PATH, so features that spawn by name find a CLI installed after the host started. */
function addToPath(dir: string) {
	const parts = String(process.env.PATH || '').split(':')
	if (!parts.includes(dir)) process.env.PATH = [dir, ...parts.filter(Boolean)].join(':')
}

/** The provider id to make the default, from what the check found. Null when nothing works. Pure. */
export function pickDefault(found: {
	claudeLoggedIn?: boolean
	codexLoggedIn?: boolean
	openaiKey?: boolean
	anthropicKey?: boolean
	endpointProvider?: string
	serverProvider?: string
	localReady?: boolean
}): string | null {
	if (found.claudeLoggedIn) return 'claude-code'
	if (found.codexLoggedIn) return 'codex'
	if (found.openaiKey) return 'openai'
	if (found.anthropicKey) return 'anthropic'
	if (found.endpointProvider) return found.endpointProvider
	if (found.serverProvider) return found.serverProvider
	if (found.localReady) return 'local'
	return null
}

/** The local chat model for a 16 GB Mac: better at conversation than the default. */
export const GOOD_LOCAL_MODEL = 'gemma-4-E4B-it-Q4_K_M'

/**
 * The `good` models by memory, largest first. The Inkling floors leave about
 * 6 GB (24 GB Mac) and 12 GB (32 GB Mac) for macOS and apps at a full 32K
 * context. A 16 GB Mac can load a smaller Inkling quant, but with too little
 * left over, so it stays on Gemma.
 */
export const GOOD_LOCAL_MODELS: Array<{ minMemoryGB: number; model: string }> = [
	{ minMemoryGB: 31.5, model: 'Inkling-2-Mini-UD-Q4_K_XL' },
	{ minMemoryGB: 23.5, model: 'Inkling-2-Mini-UD-Q3_K_XL' },
	{ minMemoryGB: 15.5, model: GOOD_LOCAL_MODEL },
]

/**
 * Which local chat model this machine can run, from its memory, chip and free
 * disk. `good` is a model that holds a conversation, `bare` is the small
 * default (it runs, but tool use and long tasks are weak), `none` means a
 * local model is not worth the download here. Pure.
 */
export function localModelAdvice(machine: { memoryGB: number; appleSilicon: boolean; freeDiskGB?: number }) {
	const memory = Math.round(machine.memoryGB)
	const chip = machine.appleSilicon ? 'Apple silicon' : 'no Apple silicon'
	const sizeOf = (model: string) => String(CHAT_MODEL_SOURCES[model]?.approxSize ?? '').replace('~', 'about ').replace('GB', ' GB')
	// The weights plus llama-server need room, and a full disk makes the whole Mac slow.
	const needs = (name: string) => Number.parseFloat(String(CHAT_MODEL_SOURCES[name]?.approxSize ?? '').replace(/[^\d.]/g, '')) + 2
	const free = machine.freeDiskGB
	const fitsDisk = (name: string) => free === undefined || free >= needs(name)
	// The largest good model that fits both memory and disk. A full disk steps down the list.
	const good = machine.appleSilicon ? GOOD_LOCAL_MODELS.find(m => machine.memoryGB >= m.minMemoryGB && fitsDisk(m.model))?.model : undefined
	let tier: 'good' | 'bare' | 'none' = good ? 'good' : machine.memoryGB >= 7.5 ? 'bare' : 'none'
	let model = good ?? (tier === 'bare' ? DEFAULT_CHAT_MODEL : '')
	let why = ''
	if (tier === 'bare' && !fitsDisk(DEFAULT_CHAT_MODEL)) { tier = 'none'; model = ''; why = `only ${Math.floor(free!)} GB of disk is free` }
	if (tier === 'none' && !why) why = `${memory} GB of memory is too little`
	const ability = model.startsWith('Inkling')
		? 'It holds a conversation and calls tools reliably. It is still behind Claude Code or Codex on long tasks, and a long first prompt takes a minute or more to read.'
		: 'It holds a conversation and handles simple tool use. It is still well behind Claude Code or Codex on long tasks.'
	const text = {
		good: `This Mac (${memory} GB, ${chip}) can run **${model}** (${sizeOf(model)}). ${ability}`,
		bare: `This Mac (${memory} GB, ${chip}) can run only the small model, **${model}** (${sizeOf(model)}). **Expect a bare-bones experience**: short answers work, but tool use and multi-step tasks often fail.`,
		none: `A local model is not a good idea on this Mac: ${why}. Use a hosted model instead. Cloudflare Workers AI is free to start.`,
	}[tier]
	return { localTier: tier, localModel: model, localSize: model ? sizeOf(model) : '', localText: text, memoryGB: memory }
}

/** Where the Tailscale app lives when its CLI is not on PATH. */
const TAILSCALE_APPS = ['/Applications/Tailscale.app', `${homedir()}/Applications/Tailscale.app`]

/**
 * What the guide says about Tailscale, from what the check saw. `backendState`
 * is the daemon's own word (`Running`, `Stopped`, `NeedsLogin`, …). Pure.
 */
export function tailscaleFacts(seen: { installed: boolean; backendState?: string; dnsName?: string }) {
	const name = String(seen.dnsName ?? '').replace(/\.$/, '')
	const state = !seen.installed ? 'missing' : seen.backendState === 'Running' ? 'running' : seen.backendState === 'NeedsLogin' ? 'signed-out' : 'stopped'
	const text = {
		missing: 'not installed',
		running: name ? `connected as ${name}` : 'connected',
		'signed-out': 'installed, but not signed in',
		stopped: 'installed, but not connected',
	}[state]
	return {
		tailscaleInstalled: seen.installed,
		tailscaleRunning: state === 'running',
		tailscaleState: state,
		tailscaleName: state === 'running' ? name : '',
		tailscaleText: text,
	}
}

const mark = (ok: boolean) => (ok ? '✓' : '·')

export class FirstRun {
	constructor(private container: any, private ai: AiEnvironment) {}

	private get mp(): any { return this.container.feature('modelProviders') }

	private async run(bin: string, args: string[]): Promise<{ exitCode: number; stdout: string }> {
		const proc = this.container.feature('proc')
		const timeout = new Promise<{ exitCode: number; stdout: string }>((resolve) => setTimeout(() => resolve({ exitCode: -1, stdout: '' }), CHECK_MS))
		const done = proc.spawnAndCapture(bin, args).then((r: any) => ({ exitCode: Number(r?.exitCode ?? -1), stdout: String(r?.stdout ?? '') })).catch(() => ({ exitCode: -1, stdout: '' }))
		return Promise.race([done, timeout])
	}

	private async claude() {
		const bin = findBinary('claude', String(process.env.PATH), homedir())
		if (!bin) return { installed: false, loggedIn: false, detail: 'not installed' }
		addToPath(dirname(bin))
		const status = await this.run(bin, ['auth', 'status', '--json'])
		let loggedIn = false
		let method = ''
		try { const j = JSON.parse(status.stdout); loggedIn = !!j.loggedIn; method = String(j.authMethod || '') } catch {}
		return { installed: true, loggedIn, detail: loggedIn ? `signed in${method ? ` (${method})` : ''}` : 'installed, not signed in' }
	}

	private async codex() {
		const bin = findBinary('codex', String(process.env.PATH), homedir())
		if (!bin) return { installed: false, loggedIn: false, detail: 'not installed' }
		addToPath(dirname(bin))
		const status = await this.run(bin, ['login', 'status'])
		const loggedIn = status.exitCode === 0
		const line = status.stdout.trim().split('\n')[0] || ''
		return { installed: true, loggedIn, detail: loggedIn ? (line || 'signed in') : 'installed, not signed in' }
	}

	/**
	 * `ai-check`: what this Mac has. Sets `aiReady`, one flag per way in,
	 * `defaultProvider` (what works today, or '') and `found` (a markdown list).
	 */
	check: GuideTask = async () => {
		// A terminal tile may have written a provider or a default since the host started.
		try { this.mp.loadConfigFiles() } catch {}
		const [claude, codex, view] = await Promise.all([this.claude(), this.codex(), this.ai.discover()])
		const key = (env: string) => view.keys.find((k) => k.env === env)?.set === true && process.env[env] !== 'set-your-own'
		const openaiKey = key('OPENAI_API_KEY')
		const anthropicKey = key('ANTHROPIC_API_KEY')
		// A running server: this Mac first, then the tailnet. LM Studio and Ollama by name.
		const servers = [...view.servers].sort((a, b) => Number(b.source === 'localhost') - Number(a.source === 'localhost'))
		const server = servers.find((s) => s.models.length > 0)
		const lmstudio = servers.find((s) => s.source === 'localhost' && s.port === 1234)
		// A hosted endpoint added with `luca setup --endpoint`: a provider from a config file that has a key.
		const configured = new Set<string>((this.mp.configuredProviderIds as string[] | undefined) ?? [])
		const endpoint = view.providers.find((p: any) => configured.has(String(p.id)) && /^https:/.test(String(p.baseURL ?? '')) && p.status === 'ready')
		const localReady = view.local.find((c) => c.id === 'binary')?.ok === true && view.local.find((c) => c.id === 'chat')?.ok === true
		const lmstudioApp = existsSync('/Applications/LM Studio.app') || existsSync(`${homedir()}/Applications/LM Studio.app`)
		const defaultProvider = view.defaultProvider ?? ''

		const lines = [
			`${mark(claude.loggedIn)} **Claude Code**: ${claude.detail}`,
			`${mark(codex.loggedIn)} **Codex**: ${codex.detail}`,
			`${mark(openaiKey || anthropicKey)} **API keys**: ${[openaiKey && 'OPENAI_API_KEY', anthropicKey && 'ANTHROPIC_API_KEY'].filter(Boolean).join(', ') || 'none set'}`,
			`${mark(!!endpoint)} **Hosted endpoint**: ${endpoint ? `${endpoint.id} (${String(endpoint.baseURL).replace(/^https:\/\//, '').split('/')[0]})` : 'none added'}`,
			`${mark(!!server)} **Model server**: ${server ? `${server.title}, ${server.models.length} model${server.models.length === 1 ? '' : 's'}` : lmstudioApp ? 'LM Studio is installed but its server is not running' : 'none running'}`,
			`${mark(localReady)} **Local model**: ${localReady ? `installed (${resolvedChatModel()})` : 'not installed'}`,
		]
		const advice = this.hardware()
		return {
			claudeInstalled: claude.installed,
			claudeLoggedIn: claude.loggedIn,
			codexInstalled: codex.installed,
			codexLoggedIn: codex.loggedIn,
			openaiKey,
			anthropicKey,
			serverRunning: !!server,
			serverTitle: server?.title ?? '',
			serverURL: server?.baseURL ?? '',
			serverModel: server?.models[0] ?? '',
			serverProvider: server?.profileId ?? '',
			lmstudioRunning: !!lmstudio,
			lmstudioApp,
			localReady,
			...advice,
			endpointReady: !!endpoint,
			endpointProvider: endpoint ? String(endpoint.id) : '',
			defaultProvider,
			aiReady: claude.loggedIn || codex.loggedIn || openaiKey || anthropicKey || !!endpoint || !!server || localReady,
			found: lines.map((l) => `- ${l}`).join('\n'),
		}
	}

	/** What this machine can run locally: memory, chip and the free disk under the home folder. */
	private hardware() {
		let freeDiskGB: number | undefined
		try { const st = statfsSync(homedir()); freeDiskGB = (Number(st.bavail) * Number(st.bsize)) / 1024 ** 3 } catch {}
		return localModelAdvice({ memoryGB: totalmem() / 1024 ** 3, appleSilicon: platform() === 'darwin' && arch() === 'arm64', freeDiskGB })
	}

	/**
	 * `ai-use-best`: make the best way in Luca's default, in
	 * `~/.luca/model-providers.yml`. Runs `ai-check` first. A found server
	 * that no provider serves yet is added as one. Sets `chosen` and
	 * `chosenText`; `chosen` is '' when nothing works.
	 */
	useBest: GuideTask = async (vars) => {
		const found = await this.check(vars)
		let serverProvider = String(found.serverProvider || '')
		let chosen = pickDefault({ ...(found as any), serverProvider: found.serverRunning ? serverProvider || 'server' : '' })
		// The built-in lmstudio and ollama profiles name a placeholder model.
		// When the server is the pick, write a provider with a model it really has.
		if (chosen && (chosen === 'server' || PLACEHOLDER_PROFILES.has(chosen))) {
			const added = await this.ai.addServer(found.serverURL, 'machine', found.serverModel || undefined)
			if (added.status !== 200) throw new Error(String(added.body?.error ?? 'could not add the server'))
			serverProvider = String(added.body?.added?.[0] ?? serverProvider)
			chosen = serverProvider || null
		}
		if (!chosen) return { ...found, chosen: '', chosenText: '' }
		const file = this.writeDefault(chosen)
		const label: Record<string, string> = {
			'claude-code': 'Claude Code, with your Claude sign-in',
			codex: 'Codex, with your ChatGPT sign-in',
			openai: 'OpenAI, with OPENAI_API_KEY',
			anthropic: 'Anthropic, with ANTHROPIC_API_KEY',
			local: 'the local model on this Mac',
			cloudflare: 'Cloudflare Workers AI, with your API token',
			openrouter: 'OpenRouter, with your API key',
		}
		return { ...found, serverProvider, chosen, chosenText: `${label[chosen] ?? (chosen === found.endpointProvider ? `the hosted endpoint ${chosen}` : `${found.serverTitle} (${chosen})`)}. Saved as \`default: ${chosen}\` in \`${file}\`.`, defaultProvider: chosen }
	}

	/**
	 * `tailscale-check`: whether this Mac has Tailscale and is connected. Sets
	 * `tailscaleInstalled`, `tailscaleRunning`, `tailscaleState` (`missing`,
	 * `signed-out`, `stopped`, `running`), `tailscaleName` (this Mac's tailnet
	 * name) and `tailscaleText` (one phrase). Never throws: a CLI that hangs
	 * or fails reads as not connected.
	 */
	tailscale: GuideTask = async () => {
		const ts = this.container.feature('tailscale')
		const late = <T>(value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), CHECK_MS))
		const bin: string | null = await Promise.race([ts.ensureAvailable().catch(() => null), late(null)])
		let status: any = null
		if (bin) {
			// A stopped daemon still prints its state as JSON, so read stdout whatever the exit code.
			const out = await Promise.race([ts.run(['status', '--json']).catch(() => null), late(null)])
			try { status = JSON.parse(String(out?.stdout ?? '')) } catch {}
		}
		return tailscaleFacts({
			installed: !!bin || TAILSCALE_APPS.some((app) => existsSync(app)),
			backendState: status?.BackendState,
			dnsName: status?.Self?.DNSName,
		})
	}

	/** Write `default: <id>` to the machine file and load it. Returns the file, with `~`. */
	private writeDefault(id: string): string {
		const yaml = this.container.feature('yaml')
		const dest = providersDestinations(this.container).find((d) => d.kind === 'machine')!
		let doc: any = {}
		if (existsSync(dest.path)) {
			try { doc = yaml.parse(readFileSync(dest.path, 'utf8')) ?? {} } catch { throw new Error(`${dest.path} does not parse as YAML. Fix it first.`) }
		}
		if (!doc || typeof doc !== 'object' || Array.isArray(doc)) doc = {}
		// The machine file is the providers map itself, unless it nests one under `providers:`.
		if (doc.providers && typeof doc.providers === 'object') doc.providers.default = id
		else doc.default = id
		mkdirSync(dirname(dest.path), { recursive: true })
		writeFileSync(dest.path, yaml.stringify(doc))
		try { this.mp.loadConfigFiles() } catch {}
		const home = homedir()
		return dest.path.startsWith(home) ? '~' + dest.path.slice(home.length) : dest.path
	}

	/** The tasks, by the names a guide's `task:` uses. */
	tasks(): Record<string, GuideTask> {
		return { 'ai-check': this.check, 'ai-use-best': this.useBest, 'tailscale-check': this.tailscale }
	}
}
