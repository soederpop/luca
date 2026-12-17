/**
 * Getting a helper from another project into this one (the project this
 * host serves): a hard copy of its file, or a borrow of its folder through
 * `luca.cli.ts`. And taking one of this project's own helpers out. Each is
 * a plan first (`changes.ts`), then made at once.
 *
 * Only this project's files are ever written. The source is read.
 */
import { addBorrow, removeBorrow, borrowEntries } from './cli-file.js'
import { newPlan, type Plan } from './changes.js'
import { displayPath, helpersInFolder, tildePath, HELPER_TYPES, type OriginIndex } from './origins.js'

/** Types `discover(type, { directory })` registers. Endpoints and assistants are not among them. */
export const BORROWABLE = ['features', 'clients', 'servers', 'commands', 'selectors']

const IMPORT_RE = /(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g
/** Packages every Luca project has through the CLI's virtual modules or the runtime. */
const PROVIDED = /^(luca|@soederpop\/luca|zod|bun|bun:.*|node:.*|fs|path|os|child_process|crypto|url|util|events|stream|http|https|net|tty|readline|zlib|assert|buffer|process|timers|worker_threads)(\/.*)?$/

function inside(path: string, root: string): boolean {
	const r = root.replace(/\/+$/, '')
	return path === r || path.startsWith(r + '/')
}

function realOr(container: any, path: string): string {
	try { return container.feature('fs').realpath(path) } catch { return path }
}

function read(container: any, path: string): string | null {
	const fs = container.feature('fs')
	try { return fs.isFile(path) ? String(fs.readFile(path)) : null } catch { return null }
}

/** The relative and bare specifiers a source file imports. */
export function importSpecifiers(text: string): string[] {
	const out: string[] = []
	for (const m of text.matchAll(IMPORT_RE)) {
		const spec = m[1] || m[2] || m[3] || m[4]
		if (spec && !out.includes(spec)) out.push(spec)
	}
	return out
}

/** The file a relative specifier means, trying the extensions Bun tries. */
function resolveImport(container: any, fromFile: string, spec: string): string | null {
	const fs = container.feature('fs')
	const base = container.paths.resolve(container.paths.dirname(fromFile), spec)
	const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, `${base}.json`, `${base}/index.ts`, `${base}/index.js`]
	// TypeScript ESM style: `./x.js` names `./x.ts`.
	if (/\.js$/.test(base)) candidates.splice(1, 0, base.replace(/\.js$/, '.ts'))
	return candidates.find((c) => fs.isFile(c)) ?? null
}

function hasPackage(container: any, cwd: string, name: string): boolean {
	const fs = container.feature('fs')
	const pkgName = name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : name.split('/')[0]!
	if (fs.exists(container.paths.resolve(cwd, 'node_modules', pkgName))) return true
	try {
		const pkg = fs.readJson(container.paths.resolve(cwd, 'package.json'))
		return !!(pkg?.dependencies?.[pkgName] || pkg?.devDependencies?.[pkgName] || pkg?.peerDependencies?.[pkgName])
	} catch { return false }
}

/** Where a copied file goes: the same place under the type folder, else `<registry>/<name>`. */
function destinationOf(container: any, registry: string, file: string, root: string, cwd: string): string {
	const rel = container.paths.relative(root, file) as string
	if (rel.startsWith(`${registry}/`)) return container.paths.resolve(cwd, rel)
	return container.paths.resolve(cwd, registry, container.paths.basename(file))
}

export type CopyRequest = { registry: string; id: string; file: string; root: string }

/**
 * A hard copy of one helper's source into this project's own folder for its
 * type, with the relative imports it needs: without them it would not load.
 */
export function planCopy(container: any, origins: OriginIndex, req: CopyRequest): Plan {
	const fs = container.feature('fs')
	const cwd = String(container.cwd)
	const home = String(container.feature('os').homedir)
	const name = `${req.registry}.${req.id}`
	const plan = newPlan('copy', `Copy ${name} into ${container.paths.basename(cwd)}`, [cwd])
	const block = (why: string) => { plan.blocked = why; return plan }

	const file = String(req.file || '')
	const root = String(req.root || '')
	if (!file.startsWith('/') || !root.startsWith('/')) return block('The source file and its project folder must be absolute paths')
	if (!fs.exists(file)) return block(`The source is gone: ${tildePath(file, home)}`)
	if (!inside(file, root)) return block('The source file is not inside its project folder')
	if (realOr(container, root) === realOr(container, cwd)) return block('The helper is in this project already')

	// An assistant is a folder: copy all of it.
	const isFolder = fs.isDirectory(file)
	const sources: string[] = isFolder ? fs.walk(file, { directories: false, exclude: ['node_modules', '.git'] }).files.sort() : [file]
	const destRoot = isFolder ? container.paths.resolve(cwd, req.registry, container.paths.basename(file)) : null
	const destOf = (src: string) => destRoot ? container.paths.resolve(destRoot, container.paths.relative(file, src)) : destinationOf(container, req.registry, src, root, cwd)

	const landing = new Set<string>()
	const put = (src: string, dest: string) => {
		landing.add(dest)
		const after = read(container, src) ?? ''
		const before = read(container, dest)
		if (before === after) return
		if (before !== null) plan.clashes.push({ path: dest, text: `${displayPath(dest, home, cwd)} exists in this project and is different` })
		plan.writes.push({ path: dest, content: after })
	}
	for (const src of sources) put(src, destOf(src))

	// The name: a registry keeps the first helper of a name.
	const reg = container[req.registry]
	let has = false
	try { has = !!reg?.has?.(req.id) } catch {}
	if (has) {
		const origin = origins.of(req.registry, req.id)
		const ownFile = origin.file && landing.has(origin.file)
		if (origin.kind === 'builtin') {
			return block(`${name} is built into Luca. A project helper of the same name never loads, so a copy would do nothing.`)
		} else if (!ownFile) {
			plan.clashes.push({ text: `${name} already comes from ${origin.label}. ${origin.kind === 'own' || origin.kind === 'home' ? 'The copy would replace nothing and might not load.' : 'That one loads first, so the copy would not load.'}` })
		}
	}

	// Relative imports, followed through the files they bring.
	if (!isFolder) {
		const packages = new Set<string>()
		const seen = new Set<string>([file])
		const queue: Array<{ src: string; dest: string }> = [{ src: file, dest: destOf(file) }]
		while (queue.length) {
			const { src, dest } = queue.shift()!
			for (const spec of importSpecifiers(read(container, src) ?? '')) {
				if (!spec.startsWith('.')) {
					if (!PROVIDED.test(spec)) packages.add(spec)
					continue
				}
				const found = resolveImport(container, src, spec)
				if (!found) { plan.notes.push(`${container.paths.basename(src)} imports ${spec}, which is missing in the source`); continue }
				if (seen.has(found)) continue
				seen.add(found)
				const target = container.paths.resolve(container.paths.dirname(dest), container.paths.relative(container.paths.dirname(src), found))
				if (!inside(found, root)) plan.notes.push(`${container.paths.basename(src)} imports ${spec}, which is outside its project: not copied`)
				else if (!inside(target, cwd)) plan.notes.push(`${container.paths.basename(src)} imports ${spec}, which would land outside this project: not copied`)
				else {
					put(found, target)
					queue.push({ src: found, dest: target })
				}
			}
		}
		const missing = [...packages].filter((p) => !hasPackage(container, cwd, p))
		if (missing.length) plan.notes.push(`It imports packages this project may not have: ${missing.join(', ')}`)
	}
	const extra = plan.writes.length - 1
	plan.done = `Copied ${name} into ${container.paths.basename(cwd)}${extra > 0 ? `, ${plan.writes.length} files` : ''}`
	return plan
}

export type BorrowRequest = { registry: string; dir: string }

/** Add a `discover(type, { directory })` for a source folder to this project's `luca.cli.ts`. */
export function planBorrow(container: any, origins: OriginIndex, req: BorrowRequest): Plan {
	const fs = container.feature('fs')
	const cwd = String(container.cwd)
	const home = String(container.feature('os').homedir)
	const dir = String(req.dir || '')
	const plan = newPlan('borrow', `Borrow ${req.registry} from ${container.paths.basename(container.paths.dirname(dir))}`, [cwd])
	const block = (why: string) => { plan.blocked = why; return plan }

	if (!BORROWABLE.includes(req.registry)) return block(`Luca does not load ${req.registry} through discover(). Hard copy it instead.`)
	if (!dir.startsWith('/') || !fs.isDirectory(dir)) return block(`Not a folder: ${tildePath(dir, home)}`)
	if (inside(realOr(container, dir), realOr(container, cwd))) return block('That folder is inside this project already')

	const names = [...helpersInFolder(container, req.registry, dir).keys()]
	const reg = container[req.registry]
	for (const name of names) {
		let has = false
		try { has = !!reg?.has?.(name) } catch {}
		if (!has) continue
		const origin = origins.of(req.registry, name)
		if (origin.kind === 'builtin') plan.notes.push(`${req.registry}.${name} is built in: the borrowed one will not load`)
		else if (origin.kind === 'plugin') plan.clashes.push({ text: `${req.registry}.${name} already comes from ${origin.label}. The plugin loads first, so the borrowed one will not load.` })
		else if (origin.kind === 'borrowed') plan.clashes.push({ text: `${req.registry}.${name} is borrowed already from ${tildePath(origin.dir || '', home)}. That one loads first.` })
		else plan.clashes.push({ text: `${req.registry}.${name} already comes from ${origin.label}. luca.cli.ts runs first, so the borrowed one would replace it.` })
	}

	const cliPath = container.paths.resolve(cwd, 'luca.cli.ts')
	const edit = addBorrow(read(container, cliPath), req.registry, dir)
	if ('error' in edit) return block(edit.error)
	plan.writes.push({ path: cliPath, content: edit.text })
	// discover() reads a whole folder, so say what came.
	plan.done = `Borrowed every ${req.registry.replace(/s$/, '')} in ${tildePath(dir, home)} (${names.join(', ') || 'none yet'}), in luca.cli.ts`
	return plan
}

/** Take one borrowed folder out of the app's block in `luca.cli.ts`. */
export function planUnborrow(container: any, req: { id: string }): Plan {
	const cwd = String(container.cwd)
	const cliPath = container.paths.resolve(cwd, 'luca.cli.ts')
	const what = String(req.id || '').replace(':', ' from ')
	const plan = newPlan('unborrow', `Stop borrowing ${what}`, [cwd])
	const before = read(container, cliPath)
	if (before === null) { plan.blocked = 'This project has no luca.cli.ts'; return plan }
	const edit = removeBorrow(before, String(req.id || ''))
	if ('error' in edit) { plan.blocked = edit.error; return plan }
	plan.writes.push({ path: cliPath, content: edit.text })
	plan.done = `No longer borrows ${what}`
	return plan
}

/**
 * Take one of this project's own helpers out: its source file goes to the
 * Trash. The host finds the file itself (the origin index), so a request can
 * name only a helper, never a path. A helper that comes from anywhere else is
 * blocked with the place to change it.
 */
export function planRemove(container: any, origins: OriginIndex, req: { registry: string; id: string }): Plan {
	const fs = container.feature('fs')
	const cwd = String(container.cwd)
	const home = String(container.feature('os').homedir)
	const registry = String(req.registry || '')
	const id = String(req.id || '')
	const name = `${registry}.${id}`
	const plan = newPlan('remove', `Remove ${name} from ${container.paths.basename(cwd)}`, [cwd])
	const block = (why: string) => { plan.blocked = why; return plan }

	let has = false
	try { has = !!container[registry]?.has?.(id) } catch {}
	const origin = origins.of(registry, id)
	if (origin.kind === 'builtin') return block(has ? `${name} is built into Luca. There is nothing in this project to remove.` : `This project has no ${name}`)
	if (origin.kind === 'borrowed') return block(`${name} is ${origin.label}. Stop the borrow in the plugins tile: that takes out every helper of the folder.`)
	if (origin.kind === 'plugin') return block(`${name} comes from ${origin.label}. Turn the plugin off in the plugins tile.`)
	if (origin.kind === 'home') return block(`${name} comes ${origin.label}, which every project on this machine loads. It is not this project's.`)
	const file = origin.file
	if (!file) return block(`${name} is registered by the project's code, not by a file in its ${registry}/ folder. Take it out where it is registered.`)
	if (!inside(file, cwd)) return block(`${tildePath(file, home)} is not inside this project`)
	if (read(container, file) === null) return block(`The file is gone already: ${displayPath(file, home, cwd)}. Restart the host.`)

	plan.writes.push({ path: file, content: null })
	plan.done = `Removed ${name}: ${container.paths.relative(cwd, file)} is in the Trash`

	// What still imports it: those files break when it goes.
	const others: string[] = [container.paths.resolve(cwd, 'luca.cli.ts')]
	for (const type of HELPER_TYPES) {
		try { others.push(...fs.walk(container.paths.resolve(cwd, type), { include: ['*.ts'], directories: false, exclude: ['node_modules'] }).files) } catch {}
	}
	for (const other of others.sort()) {
		if (other === file) continue
		const text = read(container, other)
		if (text === null) continue
		if (importSpecifiers(text).some((spec) => spec.startsWith('.') && resolveImport(container, other, spec) === file)) {
			plan.notes.push(`${displayPath(other, home, cwd)} imports it and will not load without it`)
		}
	}
	return plan
}

/** The folders this project borrows through the app's block. */
export function borrowedFolders(container: any) {
	const cwd = String(container.cwd)
	const home = String(container.feature('os').homedir)
	const fs = container.feature('fs')
	const text = read(container, container.paths.resolve(cwd, 'luca.cli.ts')) ?? ''
	return borrowEntries(text).map((e) => ({
		id: e.id,
		type: e.type,
		directory: e.directory,
		display: tildePath(e.directory, home),
		exists: fs.isDirectory(e.directory),
		helpers: [...helpersInFolder(container, e.type, e.directory).keys()],
	}))
}
