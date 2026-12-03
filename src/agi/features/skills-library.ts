import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import { type AvailableFeatures } from 'luca/feature'
import { Feature } from '../feature.js'
import { parse } from 'contentbase'
import type { DocsReader } from './docs-reader.js'
import Assistant from './assistant.js'

declare module 'luca/feature' {
	interface AvailableFeatures {
		skillsLibrary: typeof SkillsLibrary
	}
}

export interface SkillInfo {
	/** Skill name derived from folder name or frontmatter */
	name: string
	/** Description from frontmatter */
	description: string
	/** Absolute path to the skill folder (dirname of SKILL.md) */
	path: string
	/** Absolute path to SKILL.md */
	skillFilePath: string
	/** Which location this skill was found in */
	locationPath: string
	/** All frontmatter metadata */
	meta: Record<string, unknown>
}

/** Which skills to compose into a generated Claude Code plugin. */
export interface SkillsPluginSpec {
	/** Skill names to resolve out of the library (requires the library to be started). */
	skills?: string[]
	/** Folders containing skill subfolders; every subfolder with a SKILL.md is included. */
	folders?: string[]
	/** Plugin name, which becomes the `<pluginName>:<skill>` namespace. Defaults to "luca-skills". */
	pluginName?: string
}

/** Outcome of linking one skill into a target folder. */
export interface SkillInstallResult {
	/** Skill name, which is also the folder name inside the target. */
	name: string
	/** Absolute path to the source skill folder. */
	path: string
	/** Absolute path to the link inside the target folder. */
	linkPath: string
	/** False when something was already at `linkPath` and was left untouched. */
	installed: boolean
}

export const SkillsLibraryStateSchema = FeatureStateSchema.extend({
	loaded: z.boolean().describe('Whether skill locations have been scanned'),
	locations: z.array(z.string()).describe('Tracked skill location folder paths'),
	skillCount: z.number().describe('Total number of discovered skills'),
	skills: z.record(z.string(), z.any()).describe('Discovered skills keyed by name'),
})

export const SkillsLibraryOptionsSchema = FeatureOptionsSchema.extend({
	configPath: z.string().optional().describe('Override path for skills.json (defaults to ~/.luca/skills.json)'),
	only: z.array(z.string()).optional().describe('Glob patterns to filter which skills are exposed. When set, only matching skills are available. Supports * wildcards (e.g. "luca-*", "react-ink").'),
	locations: z.array(z.string()).optional().describe('Additional skill location directories to scan for this instance only. Not persisted to skills.json — other consumers will not see these.'),
	useAgentsFolders: z.boolean().optional().default(false).describe('When true, automatically scan conventional agent skill folders: .claude/skills and .agents/skills in both the home directory and project cwd.'),
})

export const SkillsLibraryEventsSchema = FeatureEventsSchema.extend({
	started: z.tuple([]).describe('Fired after all skill locations have been scanned'),
	locationAdded: z.tuple([z.string().describe('The absolute path of the added location')]).describe('Fired when a new skill location is registered'),
	skillDiscovered: z.tuple([z.any().describe('The SkillInfo object')]).describe('Fired when a skill is discovered during scanning'),
}).describe('SkillsLibrary events')

export type SkillsLibraryState = z.infer<typeof SkillsLibraryStateSchema>
export type SkillsLibraryOptions = z.infer<typeof SkillsLibraryOptionsSchema>

/**
 * Manages a registry of skill locations — folders containing SKILL.md files.
 *
 * Persists known locations to ~/.luca/skills.json and scans them on start.
 * Each skill folder can be opened as a DocsReader for AI-assisted Q&A.
 * Exposes tools for assistant integration via assistant.use(skillsLibrary).
 *
 * A local `skills/` folder in the project cwd is scanned automatically when it
 * exists. Beyond that, callers must explicitly provide locations via the
 * `locations` option or `addLocation()`. Set `useAgentsFolders: true` to also
 * scan conventional agent skill folders (.claude/skills and .agents/skills in
 * both $HOME and cwd).
 *
 * @extends Feature
 * @example
 * ```typescript
 * const lib = container.feature('skillsLibrary', { locations: ['./my-skills'] })
 * await lib.start()
 * lib.list() // => SkillInfo[]
 *
 * // Or opt in to conventional agent folders:
 * const lib2 = container.feature('skillsLibrary', { useAgentsFolders: true })
 * await lib2.start()
 * ```
 */
export class SkillsLibrary extends Feature<SkillsLibraryState, SkillsLibraryOptions> {
	static override stateSchema = SkillsLibraryStateSchema
	static override optionsSchema = SkillsLibraryOptionsSchema
	static override eventsSchema = SkillsLibraryEventsSchema
	static override shortcut = 'features.skillsLibrary' as const
	static override stability = 'stable' as const
	static override category = 'content-nlp' as const

	static { Feature.register(this, 'skillsLibrary') }

	/** Tools for assistant integration via assistant.use(skillsLibrary). */
	static override tools: Record<string, { schema: z.ZodType; handler?: Function }> = {
		searchAvailableSkills: {
			schema: z.object({
				query: z.string().optional().describe('A keyword or phrase to filter skills by name or description. Omit to list all available skills.'),
			}).describe('Discover what skills are available. Call this first when you need specialized knowledge — skills are curated guides and reference material for specific domains (frameworks, tools, patterns). Returns skill names and descriptions so you can decide which to load.'),
		},
		loadSkill: {
			schema: z.object({
				skillName: z.string().describe('The exact skill name as returned by searchAvailableSkills'),
			}).describe('Load a skill\'s full reference content (SKILL.md). This gives you detailed guidance, examples, and best practices for that domain. Load a skill before attempting work in an unfamiliar area — the content is curated to prevent common mistakes.'),
		},
		askSkillBasedQuestion: {
			schema: z.object({
				skillName: z.string().describe('The exact skill name to query'),
				question: z.string().describe('A specific question about the skill\'s domain. Be precise — "how do I add a new feature to the container?" is better than "tell me about features".'),
			}).describe('Ask a focused question about a skill\'s domain using AI-assisted document reading. Use this when you need a specific answer from a skill rather than reading the whole thing. More efficient than loadSkill for targeted lookups.'),
		},
	}

	/** @returns Default state. */
	override get initialState(): SkillsLibraryState {
		return {
			...super.initialState,
			started: false,
			locations: [],
			skillCount: 0,
			skills: {},
		}
	}
	
	/** Emit a warning unless LUCA_SKILLS_NO_WARN silences it. */
	private warn(message: string) {
		if (process.env.LUCA_SKILLS_NO_WARN) return
		this.container.feature('ui').print.yellow(`SkillsLibrary: ${message}`)
	}

	/** Emit an informational note, gated by the same env var as warn(). */
	private info(message: string) {
		if (process.env.LUCA_SKILLS_NO_WARN) return
		this.container.feature('ui').print.dim(`SkillsLibrary: ${message}`)
	}

	/**
	 * Report `only` patterns that match no discovered skill.
	 *
	 * A filter is a claim about what should be available, so a pattern matching nothing
	 * is almost always a typo or a location that failed to scan. Silently narrowing to
	 * nothing is the failure mode that hides both.
	 *
	 * @returns The patterns that matched nothing
	 */
	warnAboutUnmatchedFilters(): string[] {
		const only = this.options.only
		if (!only?.length) return []

		const names = Object.keys(this.skills)
		const unmatched = only.filter(pattern => !names.some(name => this.matchPattern(pattern, name)))

		if (unmatched.length) {
			this.warn(`\`only\` ${unmatched.length === 1 ? 'pattern matches' : 'patterns match'} no known skill: ${unmatched.join(', ')}. ${
				names.length ? `Discovered skills: ${names.slice(0, 20).join(', ')}${names.length > 20 ? `, …(${names.length} total)` : ''}` : 'No skills were discovered at all — check `locations`.'
			}`)
		}

		return unmatched
	}

	override setupToolsConsumer(assistant: Feature) {
		if (!(assistant instanceof Assistant)) {
			throw new Error('Skills library tools require an Assistant instance (including subclasses).')
		}

		const a : Assistant = assistant as Assistant

		// The library has to be scanned before any of this can be decided — an unstarted
		// library reports zero skills, which silently picks the small-set branch, injects
		// an empty table, and hides the no-filter warning. use() with an async function
		// defers us into pendingPlugins, which assistant.start() awaits before the system
		// prompt is finalized.
		if (!this.isStarted) {
			a.use(async () => {
				await this.start()
				this.attachSkillsToAssistant(a)
			})
			return assistant
		}

		return this.attachSkillsToAssistant(a)
	}

	/**
	 * Wire a started library into an assistant: describe the available skills in the
	 * system prompt, and inject any preload list as already-loaded system prompt
	 * extensions.
	 *
	 * Preload deliberately uses system prompt extensions rather than simulated tool
	 * calls or question rewrites — extensions are the framework's durable channel.
	 * They are copied on fork() (every history mode), swapped in fresh on thread
	 * resume, and preserved through compaction; history messages survive none of
	 * those. Framing the content as "already loaded" also means the model answers
	 * the opening question directly instead of narrating a loadSkill round-trip.
	 *
	 * @param a - The assistant to attach to
	 */
	private attachSkillsToAssistant(a: Assistant) {
		const skillCount = Object.keys(this.filteredSkills).length
		const isSmallSet = skillCount <= 10

		this.warnAboutUnmatchedFilters()

		if (!isSmallSet && !this.options.only) {
			this.warn(`${skillCount} skills loaded with no \`only\` filter. Use container.feature('skillsLibrary', { only: ['pattern*'] }) to limit, or set LUCA_SKILLS_NO_WARN=1 to silence.`)
		}

		if (isSmallSet) {
			const table = Object.entries(this.skillsTable)
				.map(([name, desc]) => `- **${name}**: ${desc}`)
				.join('\n')

			a.addSystemPromptExtension('skillsLibrary', [
				'## Skills Library',
				'',
				'You have access to the following curated skills — domain-specific reference guides with examples, patterns, and best practices.',
				'',
				'**Available skills:**',
				table,
				'',
				'Load a skill with `loadSkill` when its domain is relevant to the task at hand. Use `askSkillBasedQuestion` for a targeted lookup when you don\'t need the whole guide.',
				'',
				'**Skills are authoritative.** When a loaded skill contradicts your general knowledge, follow the skill — it reflects project-specific conventions and decisions.',
			].join('\n'))
		} else {
			a.addSystemPromptExtension('skillsLibrary', [
				'## Skills Library',
				'',
				`You have access to a large library of ${skillCount} curated skills — domain-specific reference guides with examples, patterns, and best practices.`,
				'',
				'When a task touches a domain that might have a matching skill, use `searchAvailableSkills` to find it, then `loadSkill` for the full guide. Use `askSkillBasedQuestion` for a targeted lookup when you don\'t need the whole guide.',
				'',
				'**Skills are authoritative.** When a loaded skill contradicts your general knowledge, follow the skill — it reflects project-specific conventions and decisions.',
			].join('\n'))
		}

		// effectiveOptions merges CORE.md frontmatter under create() options, so this
		// honours `skills:` in an assistant's own frontmatter and `create(name, { skills })`
		// alike, with the caller's list winning.
		const configured = a.effectiveOptions.skills
		const requested : string[] = configured
			? (Array.isArray(configured) ? configured : [configured])
			: []

		const preloadSkills = requested.filter(name => this.find(name))
		const unknown = requested.filter(name => !this.find(name))
		if (unknown.length) {
			const names = Object.keys(this.filteredSkills)
			// An explicit `name` option can differ from the folder; the folder is what
			// identifies which one of a workspace's assistants is misconfigured.
			const label = a.options.folder ? this.container.paths.basename(a.options.folder) : a.name
			this.warn(`assistant "${label}" asks to preload ${unknown.length === 1 ? 'a skill that is' : 'skills that are'} not available: ${unknown.join(', ')}. ${
				names.length ? `Available: ${names.slice(0, 20).join(', ')}${names.length > 20 ? `, …(${names.length} total)` : ''}` : 'No skills are available — check `locations` and `only`.'
			}`)
		}

		for (const name of preloadSkills) {
			const skill = this.find(name)!
			const content = String(this.container.fs.readFile(skill.skillFilePath))

			a.addSystemPromptExtension(`skill:${name}`, [
				`## Loaded Skill: ${name}`,
				'',
				'This skill is already loaded — treat it as active context. Do not call `loadSkill` for it.',
				'',
				'---',
				'',
				content,
			].join('\n'))

			// Preloaded content rides every request — make the cost visible at attach
			// time so bloat is a decision rather than a surprise.
			this.info(`preloading skill "${name}" into system prompt (~${(Math.round(content.length / 4) / 1000).toFixed(1)}k tokens)`)
		}

		return a
	}

	/** Discovered skills keyed by name (unfiltered). */
	get skills(): Record<string, SkillInfo> {
		return (this.state.get('skills') || {}) as Record<string, SkillInfo>
	}

	/** Skills filtered by the `only` option when set. */
	get filteredSkills(): Record<string, SkillInfo> {
		const all = this.skills
		const only = this.options.only
		if (!only || only.length === 0) return all

		const result: Record<string, SkillInfo> = {}
		for (const [name, info] of Object.entries(all)) {
			if (only.some(pattern => this.matchPattern(pattern, name))) {
				result[name] = info
			}
		}
		return result
	}

	get availableSkills() {
		return Object.keys(this.filteredSkills)
	}

	get skillsTable() : Record<string, string> {
		const skills = this.filteredSkills

		return Object.fromEntries(
			Object.keys(skills).map((name) => [name, skills[name]!.description])
		)
	}

	/** Match a name against a glob pattern (* wildcards). */
	private matchPattern(pattern: string, name: string): boolean {
		if (pattern === '*') return true
		if (!pattern.includes('*')) return pattern === name
		const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
		return new RegExp(`^${escaped}$`).test(name)
	}

	/** Resolved path to the skills.json config file. */
	get configPath(): string {
		if (this.options.configPath) return this.options.configPath
		const { os, paths } = this.container
		return paths.resolve(os.homedir, '.luca', 'skills.json')
	}

	/** Whether the library has been loaded. */
	get isStarted(): boolean {
		return !!this.state.get('started')
	}
	
	/** Expand ~ to home directory in a path. */
	private expandHome(p: string): string {
		return p.replace(/^\~/, this.container.os.homedir)
	}

	/** Read the persisted config, creating it if it doesn't exist. */
	private readConfig(): { locations: string[] } {
		const { fs } = this.container

		if (!fs.exists(this.configPath)) {
			const defaultConfig = { locations: [] as string[] }
			this.writeConfig(defaultConfig)
			return defaultConfig
		}

		return fs.readJson(this.configPath)
	}

	/** Write the config back to disk. */
	private writeConfig(config: { locations: string[] }): void {
		const { fs, os, paths } = this.container
		fs.mkdirp(paths.resolve(os.homedir, '.luca'))
		fs.writeJson(this.configPath, config, 2)
	}

	/**
	 * Start the skills library: read config, scan all locations.
	 * `list()` and `find()` return nothing before this runs. It reads
	 * `~/.luca/skills.json` and creates that file when it is missing. Set the
	 * `configPath` option to keep a script away from the home folder.
	 *
	 * @returns This instance for chaining
	 *
	 * @example
	 * ```typescript
	 * const lib = container.feature('skillsLibrary', { locations: [container.paths.resolve('my-skills')] })
	 * lib.list()   // [] before start
	 * await lib.start()
	 * lib.availableSkills   // ['tire-repair', 'invoicing']
	 * lib.skillsTable       // { 'tire-repair': 'How to fix a flat tire', invoicing: 'How to write an invoice' }
	 * ```
	 */
	async start(): Promise<SkillsLibrary> {
		if (this.isStarted) return this

	  const { uniq } = this.container.utils.lodash
		const config = this.readConfig()
		const configLocations = config.locations.map(l => this.expandHome(l))
		const instanceLocations = (this.options.locations || []).map(l => this.expandHome(l))
		const localSkillsFolder = (this.container as any).paths.resolve((this.container as any).cwd, 'skills')
		const agentsFolders: string[] = []
		if (this.options.useAgentsFolders) {
			const { paths, os, cwd } = this.container as any
			// Check conventional agent skill locations (home + project cwd)
			const candidates = [
				paths.resolve(os.homedir, '.claude', 'skills'),
				paths.resolve(os.homedir, '.agents', 'skills'),
				paths.resolve(cwd, '.claude', 'skills'),
				paths.resolve(cwd, '.agents', 'skills'),
			]
			agentsFolders.push(...candidates)
		}

		// Locations already registered on this instance (e.g. a plugin's
		// non-persisted addLocation before start) survive the rebuild.
		const preStartLocations = (this.state.get('locations') as string[]) || []

		const allLocations = uniq([
			...configLocations,
			...instanceLocations,
			localSkillsFolder,
			...agentsFolders,
			...preStartLocations,
		]).filter(Boolean).filter(l => (this.container as any).fs.exists(l))
		this.state.set('locations', allLocations)

		for (const loc of allLocations) {
			await this.scanLocation(loc)
		}

		this.state.set('started', true)
		this.state.set('skillCount', Object.keys(this.skills).length)
		this.emit('started')

		return this
	}

	/**
	 * Add a new skill location folder and scan it for skills.
	 *
	 * @param locationPath - Path to a directory containing skill subfolders with SKILL.md
	 * @param options - Optional settings
	 * @param options.persist - When false, the location applies to this process only and
	 *   is not written to ~/.luca/skills.json. Use for plugin-provided skill folders that
	 *   should only be active when the plugin is loaded.
	 *
	 * @example
	 * ```typescript
	 * // A plugin lending its skills for this run only
	 * await lib.addLocation(`${pluginDir}/skills`, { persist: false })
	 * ```
	 */
	async addLocation(locationPath: string, options: { persist?: boolean } = {}): Promise<void> {
		const { persist = true } = options
		const resolved = this.expandHome(locationPath)
		const current = this.state.get('locations') as string[]

		if (current.includes(resolved)) return

		const updated = [...current, resolved]
		this.state.set('locations', updated)

		// Persist — store the original (unexpanded) path for portability
		if (persist) {
			const config = this.readConfig()
			if (!config.locations.includes(locationPath)) {
				config.locations.push(locationPath)
				this.writeConfig(config)
			}
		}

		await this.scanLocation(resolved)
		this.state.set('skillCount', Object.keys(this.skills).length)
		this.emit('locationAdded', resolved)
	}

	/**
	 * Remove a skill location and its skills from the library. This also removes
	 * the location from `~/.luca/skills.json`, so later processes lose it too.
	 *
	 * @param locationPath - The location path to remove
	 *
	 * @example
	 * ```typescript
	 * await lib.removeLocation(container.paths.resolve('my-skills'))
	 * lib.list()   // no longer has the skills from that folder
	 * ```
	 */
	async removeLocation(locationPath: string): Promise<void> {
		const resolved = this.expandHome(locationPath)
		const current = this.state.get('locations') as string[]
		this.state.set('locations', current.filter(l => l !== resolved))

		// Remove skills from this location
		const remaining: Record<string, SkillInfo> = {}
		for (const [name, info] of Object.entries(this.skills)) {
			if (info.locationPath !== resolved) {
				remaining[name] = info
			}
		}
		this.state.set('skills', remaining)
		this.state.set('skillCount', Object.keys(remaining).length)

		// Persist
		const config = this.readConfig()
		config.locations = config.locations.filter(l => this.expandHome(l) !== resolved)
		this.writeConfig(config)
	}

	/**
	 * Scan a location folder for skill subfolders containing SKILL.md.
	 * `start()` and `addLocation()` call this. On its own it adds the skills but
	 * does not record the folder in `state.locations` or update `state.skillCount`,
	 * so prefer `addLocation(path, { persist: false })`.
	 *
	 * @param locationPath - Absolute path to scan
	 *
	 * @example
	 * ```typescript
	 * await lib.scanLocation(container.paths.resolve('my-skills'))   // pick up a skill written after start
	 * lib.find('tire-repair')?.description   // 'How to fix a flat tire'
	 * ```
	 */
	async scanLocation(locationPath: string): Promise<void> {
		const { fs, paths } = this.container
		if (!fs.exists(locationPath)) return

		const entries = fs.readdirSync(locationPath)

		for (const entry of entries) {
			const skillDir = paths.resolve(locationPath, entry)
			const skillFile = paths.resolve(skillDir, 'SKILL.md')

			if (!fs.exists(skillFile)) continue

			try {
				const parsed = await parse(skillFile)
				const meta = (parsed.meta || {}) as Record<string, unknown>
				const name = entry

				const info: SkillInfo = {
					name,
					description: (meta.description as string) || '',
					path: skillDir,
					skillFilePath: skillFile,
					locationPath,
					meta,
				}

				this.state.set('skills', { ...this.skills, [name]: info })
				this.emit('skillDiscovered', info)
			} catch {
				// Skip unparseable skill files
			}
		}
	}

	/**
	 * Return all discovered skills (respects the `only` filter). Empty until `start()` has run.
	 * A skill's `name` is its folder name, not a `name` field in the SKILL.md frontmatter.
	 *
	 * @example
	 * ```typescript
	 * const lib = await container.feature('skillsLibrary', { locations: [container.paths.resolve('my-skills')] }).start()
	 * lib.list()
	 * // => [{ name: 'tire-repair', description: 'How to fix a flat tire',
	 * //       path: '/project/my-skills/tire-repair', skillFilePath: '/project/my-skills/tire-repair/SKILL.md',
	 * //       locationPath: '/project/my-skills', meta: { description: 'How to fix a flat tire' } }, ...]
	 * ```
	 */
	list(): SkillInfo[] {
		return Object.values(this.filteredSkills)
	}

	/**
	 * Find a skill by name (the folder name). Returns undefined for an unknown name
	 * and before `start()`. It does not apply the `only` filter.
	 *
	 * @example
	 * ```typescript
	 * const skill = lib.find('tire-repair')
	 * if (skill) console.log(container.fs.readFile(skill.skillFilePath))
	 * ```
	 */
	find(skillName: string): SkillInfo | undefined {
		return this.skills[skillName]
	}

	/**
	 * Create a DocsReader for a skill's folder, enabling AI-assisted Q&A.
	 *
	 * @param skillName - Name of the skill to create a reader for
	 * @returns A DocsReader instance rooted at the skill's folder
	 *
	 * @example
	 * ```typescript
	 * // (no-run) reader.ask needs a model
	 * const reader = lib.createSkillReader('tire-repair')   // throws for an unknown skill
	 * const answer = await reader.ask('Which tools do I need?')
	 * ```
	 */
	createSkillReader(skillName: string): DocsReader {
		const skill = this.find(skillName)
		if (!skill) throw new Error(`Skill "${skillName}" not found in the library`)

		return this.container.feature('docsReader', { contentDb: skill.path })
	}

	/**
	 * Create a tmp directory containing symlinked/copied skill folders by name,
	 * suitable for passing to claude --add-dir.
	 *
	 * The folders are copied once. The same list of names returns the same folder
	 * again without a new copy, so later edits to a skill do not show up there.
	 *
	 * @param skillNames - Array of skill names to include
	 * @returns Absolute path to the created directory
	 *
	 * @example
	 * ```typescript
	 * const dir = lib.ensureFolderCreatedWithSkillsByName(['tire-repair'])
	 * // => '<os tmpdir>/luca-skills/i2g24h', which holds a tire-repair/ folder
	 * // Throws 'Skill "x" not found in the library' for an unknown name.
	 * ```
	 */
	ensureFolderCreatedWithSkillsByName(skillNames: string[]): string {
		const { fs, paths, os } = this.container
		const hash = this.container.utils.hashObject(skillNames.sort())
		const dir = paths.resolve(os.tmpdir, 'luca-skills', hash)

		if (fs.exists(dir)) return dir

		fs.mkdirp(dir)

		for (const name of skillNames) {
			const skill = this.find(name)
			if (!skill) throw new Error(`Skill "${name}" not found in the library`)

			const dest = paths.resolve(dir, name)
			if (!fs.exists(dest)) {
				fs.copy(skill.path, dest)
			}
		}

		return dir
	}

	/**
	 * Resolve skill folders out of a set of skill names and/or location folders.
	 *
	 * Names are looked up in the library (so it must be started). Folders are scanned
	 * directly for subfolders containing a SKILL.md, which needs no library state — a
	 * folder can be turned into a plugin before `start()` has ever run.
	 *
	 * @param spec - Skill names and/or folders containing skill subfolders
	 * @returns Skill folders keyed by skill name, sorted by name
	 *
	 * @example
	 * ```typescript
	 * lib.resolveSkillFolders({ skills: ['invoicing'] })
	 * // => [{ name: 'invoicing', path: '/project/my-skills/invoicing' }]
	 * lib.resolveSkillFolders({ folders: [container.paths.resolve('my-skills')] }).map(s => s.name)
	 * // => ['invoicing', 'tire-repair']. Folders work before start(); an unknown name throws.
	 * ```
	 */
	resolveSkillFolders(spec: SkillsPluginSpec): Array<{ name: string; path: string }> {
		const { fs, paths } = this.container
		const resolved = new Map<string, string>()

		for (const folder of spec.folders ?? []) {
			const locationPath = this.expandHome(folder)
			if (!fs.exists(locationPath)) continue

			for (const entry of fs.readdirSync(locationPath)) {
				const skillDir = paths.resolve(locationPath, entry)
				if (!fs.exists(paths.resolve(skillDir, 'SKILL.md'))) continue
				resolved.set(entry, skillDir)
			}
		}

		for (const name of spec.skills ?? []) {
			const skill = this.find(name)
			if (!skill) {
				const known = Object.keys(this.skills)
				const hint = known.length
					? ` Known skills: ${known.slice(0, 20).join(', ')}${known.length > 20 ? `, …(${known.length} total)` : ''}`
					: ' The library has no skills — did you call await skillsLibrary.start()?'
				throw new Error(`Skill "${name}" not found in the library.${hint}`)
			}
			resolved.set(skill.name, skill.path)
		}

		return [...resolved.entries()]
			.map(([name, path]) => ({ name, path }))
			.sort((a, b) => a.name.localeCompare(b.name))
	}

	/**
	 * Symlink resolved skill folders into a target folder, leaving anything already
	 * present alone. This is the building block behind {@link ensurePluginWithSkills},
	 * and is useful on its own for laying skills into a `.claude/skills` folder, a
	 * scratch directory, or any other place a tool expects to find them.
	 *
	 * @param skills - Skill names, or a spec mixing names and folders to scan
	 * @param folder - Target folder; created if missing
	 * @returns One entry per resolved skill, with `installed` false when it was already there
	 *
	 * @example
	 * ```typescript
	 * const lib = await container.feature('skillsLibrary').start()
	 * lib.installToFolder(['luca-framework', 'react-ink'], './.claude/skills')
	 * // => [{ name: 'luca-framework', path: '/…/skills/luca-framework', linkPath: '…', installed: true }, …]
	 * ```
	 */
	installToFolder(skills: string[] | SkillsPluginSpec, folder: string): SkillInstallResult[] {
		const { fs, paths } = this.container
		const spec = Array.isArray(skills) ? { skills } : skills
		const target = this.expandHome(folder)

		fs.mkdirp(target)

		return this.resolveSkillFolders(spec).map(({ name, path }) => {
			const linkPath = paths.resolve(target, name)
			// Never disturb a skill that is already there — it may be hand-authored.
			if (fs.exists(linkPath) || fs.isSymlink(linkPath)) {
				return { name, path, linkPath, installed: false }
			}
			fs.symlink(path, linkPath)
			return { name, path, linkPath, installed: true }
		})
	}

	/**
	 * Build a Claude Code plugin directory that exposes the given skills, and return
	 * its path for passing to `claude --plugin-dir`.
	 *
	 * Unlike {@link ensureFolderCreatedWithSkillsByName} — which only makes skill files
	 * *readable* via `--add-dir` — a plugin actually registers the skills, so Claude
	 * lists them and can invoke them as `<pluginName>:<skill>`.
	 *
	 * The plugin lives at `~/.luca/skills-plugins/<hash>`, where the hash covers each
	 * skill's **absolute path**, not just its name: two projects can each have a
	 * `contentbase` skill with different content, and they must not collide on one
	 * cached plugin. Skill folders are symlinked rather than copied, so edits to the
	 * source skill show up immediately and never go stale.
	 *
	 * @param spec - Skill names to resolve from the library and/or folders to scan
	 * @returns Absolute path to the plugin directory, or undefined when nothing resolved
	 *
	 * @example
	 * ```typescript
	 * const lib = await container.feature('skillsLibrary').start()
	 * const dir = lib.ensurePluginWithSkills({ skills: ['luca-framework', 'react-ink'] })
	 * // => ~/.luca/skills-plugins/ab12cd…  (pass as claude --plugin-dir <dir>)
	 * ```
	 */
	ensurePluginWithSkills(spec: SkillsPluginSpec): string | undefined {
		const { fs, paths, os } = this.container
		const entries = this.resolveSkillFolders(spec)
		if (!entries.length) return undefined

		const pluginName = spec.pluginName ?? 'luca-skills'
		const hash = this.container.utils.hashObject({
			pluginName,
			skills: entries.map(e => [e.name, e.path]),
		})
		const dir = paths.resolve(os.homedir, '.luca', 'skills-plugins', hash)

		fs.mkdirp(paths.resolve(dir, 'skills'))
		fs.mkdirp(paths.resolve(dir, '.claude-plugin'))
		fs.writeJson(paths.resolve(dir, '.claude-plugin', 'plugin.json'), {
			name: pluginName,
			version: '1.0.0',
			description: `Skills provided by the Luca skills library (${entries.map(e => e.name).join(', ')})`,
		}, 2)

		// Resolves to the same entries the hash was built from.
		this.installToFolder(spec, paths.resolve(dir, 'skills'))

		return dir
	}

	// --- Tool handlers for assistant.use(skillsLibrary) ---

	/**
	 * Search available skills, optionally filtered by a query string. Respects the `only` filter.
	 * This is the tool handler, so it takes one args object and returns markdown text, not an array.
	 * For data use `list()`. The query is a substring match on name and description. Starts the library if needed.
	 *
	 * @example
	 * ```typescript
	 * await lib.searchAvailableSkills({ query: 'tire' })
	 * // => '- **tire-repair**: How to fix a flat tire\n  Path: /project/my-skills/tire-repair'
	 * await lib.searchAvailableSkills({ query: 'zzz' })   // 'No skills found.'
	 * ```
	 */
	async searchAvailableSkills({ query }: { query?: string } = {}): Promise<string> {
		if (!this.isStarted) await this.start()

		let skills = Object.values(this.filteredSkills)

		if (query) {
			const q = query.toLowerCase()
			skills = skills.filter(s =>
				s.name.toLowerCase().includes(q) ||
				s.description.toLowerCase().includes(q)
			)
		}

		if (skills.length === 0) return 'No skills found.'

		return skills.map(s => `- **${s.name}**: ${s.description || '(no description)'}\n  Path: ${s.path}`).join('\n')
	}

	/**
	 * Load a skill's full SKILL.md content and metadata as one string: a short header
	 * (name, description, path), a `---` line, then the whole file with its frontmatter.
	 * An unknown name does not throw. It returns the text `Skill "x" not found.`
	 *
	 * @example
	 * ```typescript
	 * const text = await lib.loadSkill({ skillName: 'tire-repair' })
	 * // => '# Skill: tire-repair\n\n**Description:** How to fix a flat tire\n**Path:** /project/my-skills/tire-repair\n\n---\n\n...'
	 * ```
	 */
	async loadSkill({ skillName }: { skillName: string }): Promise<string> {
		if (!this.isStarted) await this.start()

		const skill = this.find(skillName)
		if (!skill) return `Skill "${skillName}" not found.`

		const content = this.container.fs.readFile(skill.skillFilePath)

		return `# Skill: ${skill.name}\n\n**Description:** ${skill.description}\n**Path:** ${skill.path}\n\n---\n\n${content}`
	}

	/**
	 * Ask a question about a specific skill using a DocsReader. Returns the answer text.
	 * Throws for an unknown skill name.
	 *
	 * @example
	 * ```typescript
	 * // (no-run) needs a model
	 * const answer = await lib.askSkillBasedQuestion({ skillName: 'tire-repair', question: 'Which tools do I need?' })
	 * ```
	 */
	async askSkillBasedQuestion({ skillName, question }: { skillName: string; question: string }): Promise<string> {
		if (!this.isStarted) await this.start()

		const reader = this.createSkillReader(skillName)
		const answer = await reader.ask(question)
		return answer
	}

}

export default SkillsLibrary
