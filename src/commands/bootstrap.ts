import { z } from 'zod'
import { commands } from '../command.js'
import { CommandOptionsSchema } from '../schemas/base.js'
import type { ContainerContext } from '../container.js'
import type { NodeContainer } from '../node/container.js'
import { bootstrapFiles, bootstrapTemplates, bootstrapExamples, bootstrapTutorials, bootstrapReferences } from '../bootstrap/generated.js'
import { generateScaffold } from '../scaffolds/template.js'
import { installBundledAssistants, describeInstall } from '../bootstrap/install-assistants.js'
import { PROJECT_FILE, projectFilePlugins, setProjectPlugins, splitPluginList } from '../node/project-manifest.js'
import { writeProjectTypes, TYPES_DIR } from '../setup/write-types.js'
import { setup as runSetup } from './setup.js'
import { localEmbeddingReadiness, hasDescribeEmbeddings } from '../describe-search.js'

declare module '../command.js' {
	interface AvailableCommands {
		bootstrap: ReturnType<typeof commands.registerHandler>
	}
}

export const argsSchema = CommandOptionsSchema.extend({
	output: z.string().default('.').describe('Output folder path (defaults to cwd)'),
	'update-skill': z.boolean().default(false).describe('Only update .claude/skills/luca-framework in the current project'),
	'use-plugins': z.string().optional().describe('Comma-separated plugins to auto-load; written to luca.yml, which is committed. List private plugins as LUCA_PLUGINS in .env instead'),
	setup: z.boolean().optional().describe('Run `luca setup` afterward to install local semantic search (native addon + embedding model). Use --no-setup to skip the prompt; omitted = ask in an interactive terminal.'),
})

async function bootstrap(options: z.infer<typeof argsSchema>, context: ContainerContext) {
	const container = context.container as unknown as NodeContainer
	const args = container.argv._ as string[]
	const fs = container.feature('fs')
	const ui = container.feature('ui')
	const proc = container.feature('proc')

	// ── --update-skill: refresh skill files in the current project ──
	if (options['update-skill']) {
		return await updateSkill(container, fs, ui)
	}

	// Require an explicit target — don't silently bootstrap into cwd
	let target = args[1] || (options.output !== '.' ? options.output : '')

	if (!target) {
		const answer = await ui.askQuestion('Project name (folder to create):')
		target = answer?.question?.trim()
		if (!target) {
			ui.print.red('\n  No project name given, aborting.')
			ui.print.dim('  Usage: luca bootstrap <name>   (or --output <path>)\n')
			return
		}
	}

	const outputDir = container.paths.resolve(target)
	await fs.ensureFolder(outputDir)
	const mkPath = (...segments: string[]) => container.paths.resolve(outputDir, ...segments)

	ui.print.cyan('\n  luca bootstrap\n')

	// ── Check for AI coding tools ──────────────────────────────────
	await checkToolAvailability(ui, proc)

	// ── 1. .env (only if missing) ──────────────────────────────────
	const envPath = mkPath('.env')
	if (!fs.exists(envPath)) {
		await writeFile(fs, ui, envPath, DEFAULT_ENV, '.env')
	} else {
		ui.print.dim('  .env already exists, skipping')
	}

	// ── 1a. luca.yml: the manifest and settings, instead of a package.json ──
	await ensureProjectFile(container, outputDir, splitPluginList(options['use-plugins'] && String(options['use-plugins'])))

	// ── 1b. .gitignore (create, or append missing entries) ─────────
	await ensureGitignore(fs, ui, mkPath('.gitignore'))

	// ── 2. AGENTS.md + CLAUDE.md shim ──────────────────────────────
	await writeFile(fs, ui, mkPath('AGENTS.md'), bootstrapFiles['AGENTS'] || '', 'AGENTS.md')
	await ensureClaudeShim(fs, ui, mkPath('CLAUDE.md'))

	// ── 3. .claude/skills/luca-framework/ ──────────────────────────
	const skillDir = mkPath('.claude', 'skills', 'luca-framework')
	await fs.ensureFolder(skillDir)
	await writeFile(fs, ui, container.paths.resolve(skillDir, 'SKILL.md'), bootstrapFiles['SKILL'] || '', '.claude/skills/luca-framework/SKILL.md')

	// ── 3b. examples and tutorials ─────────────────────────────────
	const examplesDir = container.paths.resolve(skillDir, 'references', 'examples')
	await fs.ensureFolder(examplesDir)
	for (const [filename, content] of Object.entries(bootstrapExamples)) {
		await fs.writeFileAsync(container.paths.resolve(examplesDir, filename), content)
	}
	ui.print.cyan(`  Writing ${Object.keys(bootstrapExamples).length} example docs...`)

	const tutorialsDir = container.paths.resolve(skillDir, 'references', 'tutorials')
	await fs.ensureFolder(tutorialsDir)
	for (const [filename, content] of Object.entries(bootstrapTutorials)) {
		await fs.writeFileAsync(container.paths.resolve(tutorialsDir, filename), content)
	}
	ui.print.cyan(`  Writing ${Object.keys(bootstrapTutorials).length} tutorial docs...`)

	// ── 3c. generated reference docs (helper-index.md, …) ─────────
	const referencesDir = container.paths.resolve(skillDir, 'references')
	for (const [filename, content] of Object.entries(bootstrapReferences)) {
		await fs.writeFileAsync(container.paths.resolve(referencesDir, filename), content)
	}
	ui.print.cyan(`  Writing ${Object.keys(bootstrapReferences).length} reference docs...`)

	// ── 4. docs/ folder ────────────────────────────────────────────
	await fs.ensureFolder(mkPath('docs'))
	await writeFile(fs, ui, mkPath('docs', 'models.ts'), bootstrapTemplates['docs-models'] || '', 'docs/models.ts')
	await writeFile(fs, ui, mkPath('docs', 'README.md'), bootstrapTemplates['docs-readme'] || '', 'docs/README.md')

	// ── 5. commands/about.ts ────────────────────────────────────────
	await fs.ensureFolder(mkPath('commands'))
	await writeFile(fs, ui, mkPath('commands', 'about.ts'), bootstrapTemplates['about-command'] || '', 'commands/about.ts')

	// ── 6. features/example.ts (scaffold-based) ────────────────────
	await fs.ensureFolder(mkPath('features'))
	const featureCode = generateScaffold('feature', 'example', 'An example feature demonstrating the luca feature pattern')
		|| bootstrapTemplates['example-feature'] || ''
	await writeFile(fs, ui, mkPath('features', 'example.ts'), featureCode, 'features/example.ts')

	// ── 7. endpoints/health.ts ─────────────────────────────────────
	await fs.ensureFolder(mkPath('endpoints'))
	await writeFile(fs, ui, mkPath('endpoints', 'health.ts'), bootstrapTemplates['health-endpoint'] || '', 'endpoints/health.ts')

	// ── 7b. public/index.html (served at / by `luca serve`) ───────
	await fs.ensureFolder(mkPath('public'))
	await writeFile(fs, ui, mkPath('public', 'index.html'), bootstrapTemplates['public-index'] || '', 'public/index.html')

	// ── 7c. assistants/lucaDocs/ (chat via `luca chat lucaDocs`) ─────────────
	const assistantDir = mkPath('assistants', 'lucaDocs')
	await fs.ensureFolder(assistantDir)
	await writeFile(fs, ui, container.paths.resolve(assistantDir, 'CORE.md'), bootstrapTemplates['assistant-core'] || '', 'assistants/lucaDocs/CORE.md')
	await writeFile(fs, ui, container.paths.resolve(assistantDir, 'tools.ts'), bootstrapTemplates['assistant-tools'] || '', 'assistants/lucaDocs/tools.ts')

	// lucaArchitect goes to ~/.luca/assistants, not the project: a project copy
	// would win the name and hide every later update.
	try {
		for (const line of describeInstall(await installBundledAssistants(container))) ui.print.cyan(`  ${line[0]!.toUpperCase()}${line.slice(1)}`)
	} catch (err: any) {
		ui.print.yellow(`  Could not install bundled assistants: ${err?.message ?? err}`)
	}

	// Workspace-level assistant config: options.yml (overrides) + hooks.ts
	// (lifecycle). Both ship as no-op templates so users have something to
	// uncomment when they want to customize.
	const assistantsRoot = mkPath('assistants')
	await writeFile(fs, ui, container.paths.resolve(assistantsRoot, 'options.yml'), bootstrapTemplates['assistants-options'] || '', 'assistants/options.yml')
	await writeFile(fs, ui, container.paths.resolve(assistantsRoot, 'hooks.ts'), bootstrapTemplates['assistants-hooks'] || '', 'assistants/hooks.ts')

	// ── 8. luca.cli.ts ─────────────────────────────────────────────
	await writeFile(fs, ui, mkPath('luca.cli.ts'), bootstrapTemplates['luca-cli'] || '', 'luca.cli.ts')

	// ── 9. RUNME.md ────────────────────────────────────────────────
	await writeFile(fs, ui, mkPath('RUNME.md'), bootstrapTemplates['runme'] || '', 'RUNME.md')

	// ── 9b. TypeScript declarations + tsconfig.json ────────────────
	const typesResult = await writeProjectTypes(fs, outputDir)
	ui.print.cyan(`  Writing ${typesResult.filesWritten} type declaration files to ${TYPES_DIR}/ ...`)
	if (typesResult.tsconfigWritten) {
		ui.print.cyan('  Writing tsconfig.json...')
	} else {
		ui.print.dim('  tsconfig.json already exists, skipping')
	}

	// ── 10. .claude/settings.json (permissions for AI coding tools) ──
	const settingsPath = mkPath('.claude', 'settings.json')
	const claudeSettings = {
		permissions: {
			allow: [
				'Bash(luca *)',
				'Bash(bun test *)',
			],
		},
	}

	if (!fs.exists(settingsPath)) {
		await fs.ensureFolder(mkPath('.claude'))
		await writeFile(fs, ui, settingsPath, JSON.stringify(claudeSettings, null, 2) + '\n', '.claude/settings.json')
	} else {
		// Merge luca permissions into existing settings
		try {
			const existing = JSON.parse(fs.readFile(settingsPath) as string)
			const perms = existing.permissions || {}
			const allow = new Set(perms.allow || [])
			for (const rule of claudeSettings.permissions.allow) {
				allow.add(rule)
			}
			existing.permissions = { ...perms, allow: [...allow] }
			await writeFile(fs, ui, settingsPath, JSON.stringify(existing, null, 2) + '\n', '.claude/settings.json (merged)')
		} catch {
			ui.print.yellow('  ⚠ Could not parse existing .claude/settings.json, skipping merge')
		}
	}

	// ── Summary ────────────────────────────────────────────────────
	ui.print('')
	ui.print.green('  ✓ Bootstrap complete!\n')
	ui.print('  Your project is ready. Here\'s what to try:\n')
	ui.print('    luca serve --open     — view an intro to luca in your browser')
	ui.print('    luca                  — see available commands')
	ui.print('    luca about            — project info + discovered helpers')
	ui.print('    luca describe fs      — learn about any built-in feature')
	ui.print('    luca RUNME            — run the interactive markdown demo')
	ui.print('    luca chat             — chat with your project assistant')
	ui.print('')
	ui.print('  Need to build something? Use scaffold:\n')
	ui.print('    luca scaffold command deploy    — add a CLI command')
	ui.print('    luca scaffold feature cache     — add a container feature')
	ui.print('    luca scaffold endpoint users    — add a REST route')
	ui.print('    luca scaffold client github     — add an API client')
	ui.print('    luca scaffold server mqtt       — add a server')
	ui.print('')
	ui.print.dim('    Run luca scaffold <type> --tutorial for a full guide on any type')
	ui.print('')

	// ── Offer to run `luca setup` (local semantic search) ──────────
	await offerSetup(container, context, ui, options)
}

/**
 * Offer to run `luca setup` so the new project has local semantic search
 * (and a working `luca describe --query`) out of the box. Honors --setup /
 * --no-setup; otherwise asks in a TTY and does nothing in a pipe.
 */
async function offerSetup(
	container: NodeContainer,
	context: ContainerContext,
	ui: any,
	options: z.infer<typeof argsSchema>,
) {
	const setupTip = () => {
		ui.print('  Want local semantic search? Run luca setup — a guided, once-per-machine')
		ui.print('  install of the native addon and embedding model (powers `luca describe --query`).')
		ui.print('')
	}

	// minimist collapses an absent boolean and `--no-setup` both to `false`,
	// so read the raw token to tell an explicit opt-out from "not passed".
	const rawArgs = process.argv
	const explicitNo = rawArgs.includes('--no-setup') || rawArgs.includes('--setup=false')
	const explicitYes = options.setup === true

	// Explicit opt-out
	if (explicitNo) {
		setupTip()
		return
	}

	// Already fully set up — nothing to do (idempotent, but skip the noise)
	const alreadyReady = (await localEmbeddingReadiness()) === 'ready' && hasDescribeEmbeddings()

	let runIt: boolean
	if (explicitYes) {
		runIt = true
	} else if (alreadyReady) {
		ui.print.green('  ✓ Local semantic search is already set up on this machine.')
		ui.print('')
		return
	} else if (process.stdin.isTTY) {
		ui.print('  Local semantic search (used by `luca describe --query`) needs a')
		ui.print('  once-per-machine native addon + embedding model (~300MB). This runs')
		ui.print('  `luca setup --local-embeddings` for you.')
		ui.print('')
		const { answer } = await ui.wizard([{ type: 'confirm', name: 'answer', message: 'Set up local semantic search now?', default: true }])
		runIt = answer
	} else {
		// Non-interactive with no flag — leave the tip, change nothing
		setupTip()
		return
	}

	if (!runIt) {
		ui.print.dim('  Skipped — run `luca setup --local-embeddings` any time.\n')
		return
	}

	// Reuse the setup handler in-process (no reliance on `luca` being on PATH,
	// works from the compiled binary). --local-embeddings installs the addon,
	// weights, and describe index; it does NOT touch project types (bootstrap
	// already wrote them).
	await runSetup({ 'local-embeddings': true } as any, context)
}

// ── Helpers ──────────────────────────────────────────────────────────

async function updateSkill(container: any, fs: any, ui: any) {
	const skillDir = container.paths.resolve('.claude', 'skills', 'luca-framework')

	// Wipe existing skill directory so stale files don't linger
	if (fs.exists(skillDir)) {
		await fs.rmdir(skillDir)
	}

	await fs.ensureFolder(skillDir)
	await writeFile(fs, ui, container.paths.resolve(skillDir, 'SKILL.md'), bootstrapFiles['SKILL'] || '', '.claude/skills/luca-framework/SKILL.md')

	const examplesDir = container.paths.resolve(skillDir, 'references', 'examples')
	await fs.ensureFolder(examplesDir)
	for (const [filename, content] of Object.entries(bootstrapExamples)) {
		await fs.writeFileAsync(container.paths.resolve(examplesDir, filename), content)
	}
	ui.print.cyan(`  Writing ${Object.keys(bootstrapExamples).length} example docs...`)

	const tutorialsDir = container.paths.resolve(skillDir, 'references', 'tutorials')
	await fs.ensureFolder(tutorialsDir)
	for (const [filename, content] of Object.entries(bootstrapTutorials)) {
		await fs.writeFileAsync(container.paths.resolve(tutorialsDir, filename), content)
	}
	ui.print.cyan(`  Writing ${Object.keys(bootstrapTutorials).length} tutorial docs...`)

	const referencesDir = container.paths.resolve(skillDir, 'references')
	for (const [filename, content] of Object.entries(bootstrapReferences)) {
		await fs.writeFileAsync(container.paths.resolve(referencesDir, filename), content)
	}
	ui.print.cyan(`  Writing ${Object.keys(bootstrapReferences).length} reference docs...`)

	ui.print('')
	ui.print.green('  ✓ Skill updated!')
	ui.print('')
}

async function writeFile(fs: any, ui: any, path: string, content: string, label: string) {
	ui.print.cyan(`  Writing ${label}...`)
	await fs.writeFileAsync(path, content)
}

// AGENTS.md is the one instruction file every coding agent reads. Claude Code
// reads it by itself only when no CLAUDE.md exists in the project or any parent
// folder (and not at all before v2.1.277), so a CLAUDE.md that imports it is
// the only form that loads everywhere.
export const CLAUDE_SHIM = '@AGENTS.md\n'

/** Write the CLAUDE.md import shim, but never replace a CLAUDE.md the project already wrote. */
export async function ensureClaudeShim(fs: any, ui: any, path: string) {
	if (!fs.exists(path)) {
		await writeFile(fs, ui, path, CLAUDE_SHIM, 'CLAUDE.md')
		return
	}
	if ((fs.readFile(path) as string).includes('@AGENTS.md')) {
		ui.print.dim('  CLAUDE.md already imports AGENTS.md, skipping')
		return
	}
	ui.print.yellow('  CLAUDE.md already exists and was left as is.')
	ui.print.dim('  Claude Code ignores AGENTS.md while a CLAUDE.md exists. Add the line @AGENTS.md to it,')
	ui.print.dim('  and remove any framework recipes it copied from an older luca template.')
}

// A guided tour of the env vars luca reads. Everything stays commented out on
// purpose: the CLI loads .env into process.env, and a live placeholder value
// (e.g. OPENAI_API_KEY=sk-...) would make the default-provider chain pick that
// provider and then fail auth, instead of falling back to the local model.
// Uncomment only the lines you actually set.
export const DEFAULT_ENV = [
	'# ─────────────────────────────────────────────────────────────────────',
	'# luca .env — the CLI loads this automatically before your luca.cli.ts runs.',
	'# Everything below is commented out; uncomment only what you set.',
	'# ─────────────────────────────────────────────────────────────────────',
	'',
	'# ── Model provider (chat / assistants) ──────────────────────────────',
	'# Pin the default provider. Omit to auto-detect: openai (if a key is set),',
	'# then local (if `luca setup` installed a model), then anthropic.',
	'# LUCA_DEFAULT_PROVIDER=local',
	'',
	'# Use OpenAI (or any OpenAI-compatible endpoint) as the model provider.',
	'# OPENAI_API_KEY=sk-...',
	'# Point the OpenAI client at a compatible server (Ollama, vLLM, LiteLLM).',
	'# OPENAI_BASE_URL=http://localhost:11434/v1',
	'# Default chat model when none is passed (default: gpt-5.4-mini).',
	'# OPENAI_DEFAULT_MODEL=gpt-5.4-mini',
	'',
	'# Use Anthropic as the model provider.',
	'# ANTHROPIC_API_KEY=sk-ant-...',
	'',
	'# ── Local inference (llama-server, via `luca setup`) ────────────────',
	'# Base URL + auth for the local chat endpoint (claude-code local mode).',
	'# LOCAL_CHAT_ENDPOINT=http://localhost:1234',
	'# LOCAL_CHAT_AUTH_TOKEN=sk-...',
	'# Model id used for local coding tasks (default: qwen/qwen3.6-27b).',
	'# LOCAL_CODER_MODEL=qwen/qwen3.6-27b',
	'# The local chat model: a supported name, or the path of any .gguf file.',
	'# LUCA_CHAT_MODEL=~/models/my-model-Q4_K_M.gguf',
	'# Vision projector for that model, so it can read images.',
	'# LUCA_CHAT_MMPROJ=~/models/mmproj-my-model.gguf',
	'# Context size of the local chat server, in tokens (default: 16384).',
	'# LUCA_CHAT_CONTEXT=32768',
	'# Override the pinned llama.cpp release tag / platform asset (advanced).',
	'# LUCA_LLAMA_RELEASE=b1234',
	'# LUCA_LLAMA_ASSET=llama-b1234-bin-macos-arm64.tar.gz',
	'',
	'# ── Semantic search / embeddings (`luca describe --query`) ──────────',
	'# Where `luca describe --query` generates embeddings: local (default, via',
	'# `luca setup --local-embeddings`) or openai (any OpenAI-compatible endpoint).',
	'# LUCA_EMBEDDING_PROVIDER=openai',
	'# For the openai provider, these override host / key / model just for',
	'# embeddings (else fall back to OPENAI_BASE_URL / OPENAI_API_KEY).',
	'# LUCA_EMBEDDING_BASE_URL=http://localhost:11434/v1',
	'# LUCA_EMBEDDING_API_KEY=sk-...',
	'# LUCA_EMBEDDING_MODEL=text-embedding-3-small',
	'',
	'# ── Plugins & command discovery ─────────────────────────────────────',
	'# Private or per-machine plugins, comma-separated (names under ~/.luca/plugins,',
	'# or paths). They load after the ones in luca.yml, which is committed.',
	'# LUCA_PLUGINS=my-plugin,../another-plugin',
	'# Limit helper discovery: disable | no-local | no-home | commands-only.',
	'# LUCA_COMMAND_DISCOVERY=no-home',
	'# Override where luca stores its home dir (binaries, models, indexes).',
	'# LUCA_HOME=~/.luca',
	'# Silence the skills-library warning when no skills are present.',
	'# LUCA_SKILLS_NO_WARN=1',
	'',
	'# ── MCP server compatibility ────────────────────────────────────────',
	'# Set to "codex" to serve MCP in OpenAI Codex-compatible mode.',
	'# MCP_HTTP_COMPAT=codex',
	'# stdio transport compatibility: codex | auto | standard.',
	'# MCP_STDIO_COMPAT=auto',
	'',
	'# ── Misc ────────────────────────────────────────────────────────────',
	'# Show full stack traces on errors (same as passing --verbose).',
	'# DEBUG=1',
	'# Connection string for the `postgres` feature.',
	'# DATABASE_URL=postgres://user:pass@localhost:5432/db',
	'',
	'# ── Optional third-party integrations (only if you use these helpers) ─',
	'# GITHUB_TOKEN=ghp_...',
	'# ELEVENLABS_API_KEY=...',
	'# RUNPOD_API_KEY=...',
	'# TELEGRAM_BOT_TOKEN=...',
	'# VOICEBOX_URL=http://127.0.0.1:17493',
	'# GOOGLE_CLIENT_ID=...',
	'# GOOGLE_CLIENT_SECRET=...',
	'',
].join('\n')

/** A new project's luca.yml. A folder with a package.json keeps its name and version there. */
export function projectFileTemplate(name: string, hasPackage = false): string {
	const identity = [`name: ${JSON.stringify(name)}`, 'version: 0.1.0', '# description: One line on what this project is for.']
	return [
		'# What this project is and how Luca runs it. Committed, so no secrets:',
		'# those go in .env. A package.json is only needed for npm packages.',
		...(hasPackage ? [] : identity),
		'',
		'# Plugins to load: names under ~/.luca/plugins, or folder paths.',
		'# List a private plugin as LUCA_PLUGINS in .env instead.',
		'# plugins:',
		'#   - my-plugin',
		'',
		'# Who `luca prompt file.md` sends to by default: claude, codex, hermes or antigravity.',
		'# codingAssistant: claude',
		'',
		'# Assistant options, in the format of assistants/options.yml, which goes',
		'# over this block. Any value can read the environment: ${VAR} or ${VAR:-fallback}.',
		'# assistants:',
		'#   defaults:',
		'#     provider: ${LUCA_PROVIDER:-openai}',
		'',
		'# What `luca bundle <name>` puts in the binary.',
		'# bundle:',
		'#   builtins: [serve]',
		'#   assets: [skills]',
		'',
	].join('\n')
}

/** Write luca.yml if there is none, and set its plugins when some are given. */
export async function ensureProjectFile(container: any, dir: string, plugins: string[] = []) {
	const fs = container.feature('fs')
	const ui = container.feature('ui')
	const path = container.paths.resolve(dir, PROJECT_FILE)
	const exists = fs.exists(path)
	const before = exists
		? String(fs.readFile(path))
		: projectFileTemplate(container.paths.basename(dir), fs.exists(container.paths.resolve(dir, 'package.json')))
	const added = plugins.filter((name) => !projectFilePlugins(container, dir).includes(name))
	const after = added.length ? setProjectPlugins(container, before, [...projectFilePlugins(container, dir), ...added]) : before
	if (exists && after === before) {
		ui.print.dim(`  ${PROJECT_FILE} already exists, skipping`)
		return
	}
	await writeFile(fs, ui, path, after, added.length ? `${PROJECT_FILE} (plugins: ${added.join(', ')})` : PROJECT_FILE)
	if (added.length) ui.print.dim(`  ${PROJECT_FILE} is committed. Move a private plugin to LUCA_PLUGINS in .env.`)
}

// .luca/ holds local runtime files (store, generated types, plugin output), so it is
// ignored by allowlist: only files meant to be shared, like the vault ID, are committed.
export const GITIGNORE_ENTRIES = ['.env', 'tmp', '*.log', 'node_modules', '.luca/*', '!.luca/vault.json']

// Older bootstraps ignored the whole folder, which also hides .luca/vault.json.
// A negation cannot re-include a file inside an ignored directory, so replace the line.
const LEGACY_LUCA_IGNORES = new Set(['.luca', '.luca/', '/.luca', '/.luca/'])

/** Create .gitignore with the standard entries, or append only the ones missing from an existing file. */
export async function ensureGitignore(fs: any, ui: any, path: string) {
	if (!fs.exists(path)) {
		await writeFile(fs, ui, path, GITIGNORE_ENTRIES.join('\n') + '\n', '.gitignore')
		return
	}
	const existing = fs.readFile(path) as string
	const migrated = existing
		.split('\n')
		.map((l: string) => (LEGACY_LUCA_IGNORES.has(l.trim()) ? '.luca/*\n!.luca/vault.json' : l))
		.join('\n')
	const lines = new Set(migrated.split('\n').map((l: string) => l.trim()))
	const missing = GITIGNORE_ENTRIES.filter(e => !lines.has(e))
	if (missing.length === 0 && migrated === existing) {
		ui.print.dim('  .gitignore already covers luca entries, skipping')
		return
	}
	const content = missing.length ? migrated.replace(/\n*$/, '\n') + missing.join('\n') + '\n' : migrated
	await writeFile(fs, ui, path, content, '.gitignore (merged)')
}

async function checkToolAvailability(ui: any, proc: any) {
	const tools: { name: string; found: boolean; envKey?: string; envFound?: boolean }[] = []

	for (const name of ['claude', 'codex']) {
		let found = false
		try {
			const result = proc.execSync(`which ${name}`, { silent: true })
			found = result.exitCode === 0 && result.stdout.trim().length > 0
		} catch {
			found = false
		}
		tools.push({ name, found })
	}

	const openaiKey = !!process.env.OPENAI_API_KEY
	const hasAnyCodingTool = tools.some(t => t.found)

	if (!hasAnyCodingTool) {
		ui.print.yellow('  ┌─────────────────────────────────────────────────────────────┐')
		ui.print.yellow('  │  No AI coding assistant detected (claude, codex)            │')
		ui.print.yellow('  │                                                             │')
		ui.print.yellow('  │  Luca works best with an AI coding assistant.               │')
		ui.print.yellow('  │                                                             │')
		ui.print.yellow('  │  Claude Code:  https://docs.anthropic.com/en/docs/claude-code│')
		ui.print.yellow('  │  Codex CLI:    https://github.com/openai/codex              │')
		ui.print.yellow('  └─────────────────────────────────────────────────────────────┘')
		ui.print('')
	} else {
		for (const t of tools) {
			if (t.found) ui.print.green(`  ✓ ${t.name} detected`)
		}
	}

	if (!openaiKey) {
		ui.print.dim('  ℹ OPENAI_API_KEY not set (only needed for codex/OpenAI features)')
	} else {
		ui.print.green('  ✓ OPENAI_API_KEY set')
	}

	ui.print('')
}

commands.registerHandler('bootstrap', {
	description: 'Scaffold a new luca project with commands, features, endpoints, docs, and AI assistant configuration',
	argsSchema,
	positionals: ['output'],
	examples: [
		'luca bootstrap my-project',
		{ command: 'luca bootstrap my-project --use-plugins my-plugin', description: 'Also list it under plugins in luca.yml' },
		{ command: 'luca bootstrap --update-skill', description: 'Refresh .claude/skills/luca-framework in the current project' },
	],
	handler: bootstrap,
})
