/**
 * The plugins of this project: which it loads, which are installed (folders
 * and links in the plugins folder), and what each adds. A project names its
 * plugins in two files: `luca.yml`, which is committed, and the
 * `LUCA_PLUGINS` line of `.env`, which is not and so holds private ones.
 * Turning one on writes `luca.yml` unless it is asked to stay private.
 *
 * The plugins folder is `~/.luca/plugins`, where the CLI looks for a bare
 * name. `LUCA_WORKBENCH_PLUGINS_DIR` moves it for tests and check runs; a
 * project then names a plugin by its full path, which the CLI also reads.
 */
import { envPlugins, newPlan, setEnvPlugins, type Plan } from './changes.js'
import { PROJECT_FILE, projectPlugins, readProjectFile, setProjectPlugins, type PluginEntry } from '../node/project-manifest.js'
import { HELPER_TYPES, displayPath, helpersInFolder, pluginNameOf, tildePath } from './origins.js'
import { borrowedFolders } from './borrow.js'

const ENTRY_FILES = ['luca.plugin.ts', 'plugin.ts']

export function pluginsDir(container: any): { dir: string; isDefault: boolean } {
	const fromEnv = String(process.env.LUCA_WORKBENCH_PLUGINS_DIR || '').trim()
	if (fromEnv) return { dir: container.paths.resolve(fromEnv), isDefault: false }
	return { dir: container.paths.resolve(String(container.feature('os').homedir), '.luca', 'plugins'), isDefault: true }
}

function realOr(container: any, path: string): string {
	try { return container.feature('fs').realpath(path) } catch { return path }
}

function readText(container: any, path: string): string | null {
	const fs = container.feature('fs')
	try { return fs.isFile(path) ? String(fs.readFile(path)) : null } catch { return null }
}

/** What a plugin folder adds, by type, from its helper folders. */
function addsOf(container: any, dir: string) {
	const adds: Array<{ type: string; names: string[] }> = []
	for (const type of HELPER_TYPES) {
		const names = [...helpersInFolder(container, type, container.paths.resolve(dir, type)).keys()]
		if (names.length) adds.push({ type, names })
	}
	const fs = container.feature('fs')
	const entry = ENTRY_FILES.find((f) => fs.isFile(container.paths.resolve(dir, f))) ?? null
	const parts = adds.map((a) => `${a.names.length} ${a.names.length === 1 ? a.type.replace(/s$/, '') : a.type}`)
	if (entry) parts.push(`${entry} attach()`)
	return { adds, entry, addsText: parts.length ? parts.join(' · ') : 'no helper folders' }
}

/** The entry that names an installed plugin. */
function entryFor(name: string, linkPath: string, isDefault: boolean): string {
	return isDefault ? name : linkPath
}

/** Does an entry mean this plugin? By name, or by a path to it. */
function entryMatches(container: any, entry: string, name: string, linkPath: string): boolean {
	if (entry === name) return true
	if (!entry.includes('/') && !entry.startsWith('.') && !entry.startsWith('~')) return false
	const home = String(container.feature('os').homedir)
	const path = entry.startsWith('~/') ? container.paths.resolve(home, entry.slice(2)) : container.paths.resolve(String(container.cwd), entry)
	return path === linkPath || realOr(container, path) === realOr(container, linkPath)
}

/** Both lists as the files have them now, `luca.yml` first. */
function listed(container: any) {
	const cwd = String(container.cwd)
	const file = readProjectFile(container, cwd)
	const envPath = container.paths.resolve(cwd, '.env')
	const envText = readText(container, envPath)
	const fromFile: PluginEntry[] = [file.data.plugins ?? []].flat().map((entry: string) => ({ entry: entry.trim(), source: 'luca.yml' as const }))
	const fromEnv: PluginEntry[] = (envPlugins(envText) ?? []).map((entry) => ({ entry, source: '.env' as const }))
	return { file, envPath, envText, entries: [...fromFile, ...fromEnv] }
}

export function pluginsView(container: any) {
	const fs = container.feature('fs')
	const cwd = String(container.cwd)
	const home = String(container.feature('os').homedir)
	const { dir, isDefault } = pluginsDir(container)
	const { file, entries } = listed(container)
	// What the CLI loaded when this host started, not what the files say now.
	const failures = new Map<string, string>(((container._pluginFailures ?? []) as Array<{ entry: string; error: string }>).map((f) => [f.entry, f.error]))
	const loaded = ((container._projectPlugins ?? projectPlugins(container)) as PluginEntry[]).map((p) => p.entry).filter((e) => !failures.has(e))

	let names: string[] = []
	try { names = fs.isDirectory(dir) ? fs.readdirSync(dir).filter((n: string) => !n.startsWith('.')).sort() : [] } catch {}
	const matched = new Set<string>()
	const plugins = names.flatMap((name) => {
		const linkPath = container.paths.resolve(dir, name)
		if (!fs.isDirectory(linkPath)) return []
		const link = fs.isSymlink(linkPath)
		const target = realOr(container, linkPath)
		const mine = entries.filter((e) => entryMatches(container, e.entry, name, linkPath))
		for (const e of mine) matched.add(e.entry)
		const { adds, entry, addsText } = addsOf(container, linkPath)
		return [{
			name,
			path: linkPath,
			display: tildePath(linkPath, home),
			link,
			target: tildePath(target, home),
			isThisProject: target === realOr(container, cwd),
			entry,
			on: mine.length > 0,
			// In both files it is public: the committed one counts.
			source: mine[0]?.source ?? null,
			loaded: loaded.some((e) => entryMatches(container, e, name, linkPath)),
			/** Why it did not load at startup, when it threw. */
			error: mine.map((e) => failures.get(e.entry)).find(Boolean) ?? null,
			entryValue: entryFor(name, linkPath, isDefault),
			adds,
			addsText,
		}]
	})
	const missing = entries.filter((e) => !matched.has(e.entry)).map(({ entry, source }) => {
		let resolved: string | null = null
		try { resolved = container.feature('helpers').resolvePluginDir(entry) } catch {}
		return { entry, source, resolved: resolved ? tildePath(resolved, home) : null, note: resolved ? 'a folder outside the plugins folder' : 'not found: the CLI warns and skips it' }
	})
	const cliPath = container.paths.resolve(cwd, 'luca.cli.ts')
	return {
		listed: entries,
		/** Why `luca.yml` is not used, when it does not parse. */
		problem: file.error ? `${PROJECT_FILE} does not parse, so its plugins are off: ${file.error.split('\n')[0]}` : null,
		pluginsDir: tildePath(dir, home),
		pluginsDirIsDefault: isDefault,
		loaded,
		plugins,
		missing,
		cliFile: displayPath(cliPath, home, cwd),
		cliExists: fs.isFile(cliPath),
		borrowed: borrowedFolders(container),
	}
}

/** `private` and `shared` turn a plugin on in `.env` or `luca.yml`, and take it out of the other one. */
export type PluginRequest = { op: 'on' | 'off' | 'private' | 'shared' | 'link'; name?: string; entry?: string; folder?: string }

export const PLUGIN_OPS = ['on', 'off', 'private', 'shared', 'link']

/** Turn a plugin on or off, move it between `luca.yml` and `.env`, or link a folder as a plugin. */
export function planPlugin(container: any, req: PluginRequest): Plan {
	const cwd = String(container.cwd)
	const home = String(container.feature('os').homedir)
	const fs = container.feature('fs')
	const { dir, isDefault } = pluginsDir(container)

	if (req.op === 'link') {
		const folder = String(req.folder || '').startsWith('~/') ? container.paths.resolve(home, String(req.folder).slice(2)) : container.paths.resolve(cwd, String(req.folder || ''))
		const name = slugName(req.name || pluginNameOf(folder))
		const linkPath = container.paths.resolve(dir, name)
		const plan = newPlan('link', `Link ${container.paths.basename(folder)} as plugin ${name}`, [dir])
		if (!req.folder || !fs.isDirectory(folder)) plan.blocked = `Not a folder: ${tildePath(folder, home)}`
		else if (!ENTRY_FILES.some((f) => fs.isFile(container.paths.resolve(folder, f)))) plan.blocked = `${tildePath(folder, home)} has no luca.plugin.ts, so it is not a plugin`
		else if (!name) plan.blocked = 'The plugin needs a name'
		else if (fs.linkExists(linkPath)) {
			plan.blocked = realOr(container, linkPath) === realOr(container, folder)
				? `Linked already as ${name}`
				: `A plugin named ${name} exists already (${tildePath(realOr(container, linkPath), home)}). Link it under another name.`
		} else {
			plan.writes.push({ path: linkPath, link: folder })
			plan.done = `Linked ${tildePath(folder, home)} as plugin ${name}. It adds: ${addsOf(container, folder).addsText}`
		}
		return plan
	}

	const name = String(req.name || req.entry || '')
	const linkPath = container.paths.resolve(dir, name)
	const plan = newPlan(req.op, `Turn ${name} ${req.op === 'off' ? 'off' : 'on'} for ${container.paths.basename(cwd)}`, [cwd])
	const { file, envPath, envText, entries } = listed(container)
	const isMine = (e: PluginEntry) => e.entry === req.entry || entryMatches(container, e.entry, name, linkPath)
	const mine = entries.filter(isMine)

	if (req.op === 'off') {
		if (!mine.length) { plan.blocked = `${name} is not on`; return plan }
	} else {
		if (!name || !fs.isDirectory(linkPath)) { plan.blocked = `No plugin ${name} in ${tildePath(dir, home)}`; return plan }
		if (req.op === 'on' && mine.length) { plan.blocked = `${name} is on already`; return plan }
	}

	const target = req.op === 'off' ? null : req.op === 'private' ? '.env' : PROJECT_FILE
	const next = (source: PluginEntry['source']) => {
		const kept = entries.filter((e) => e.source === source && (!isMine(e) || source === target)).map((e) => e.entry)
		const has = mine.some((e) => e.source === source)
		return source === target && !has ? [...kept, entryFor(name, linkPath, isDefault)] : kept
	}
	const changed = (source: PluginEntry['source']) => next(source).length !== entries.filter((e) => e.source === source).length

	if (changed('luca.yml')) {
		if (file.error) { plan.blocked = `${PROJECT_FILE} does not parse. Fix it first: ${file.error.split('\n')[0]}`; return plan }
		try { plan.writes.push({ path: file.path, content: setProjectPlugins(container, file.text, next('luca.yml')) }) } catch (err: any) { plan.blocked = String(err?.message ?? err); return plan }
	}
	if (changed('.env')) plan.writes.push({ path: envPath, content: setEnvPlugins(envText, next('.env')) })
	if (!plan.writes.length) plan.blocked = `${name} is in ${target} already`
	plan.done = req.op === 'off'
		? `${name} is off, saved to ${plan.writes.map((w) => container.paths.basename(w.path)).join(' and ')}`
		: `${name} is on, saved to ${target}${target === '.env' ? ', which is not committed' : ''}`
	return plan
}

/** `@agentic-loop` -> `agentic-loop`. */
export function slugName(name: string): string {
	return name.replace(/^@+/, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
}
