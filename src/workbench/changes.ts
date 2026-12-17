/**
 * Every edit the workbench makes to a project goes through a plan: what it
 * would write, worked out in full before the first write. The app makes the
 * edit at once and says what it did. It asks one question first only when
 * the edit would lose something: a different file of the same name.
 *
 * A deleted file goes to the Trash, since git cannot bring back one that was
 * never committed.
 */

/** What apply does: write content (null: to the Trash), or make a link. */
export type Write =
	| { path: string; content: string | null }
	| { path: string; link: string }

/**
 * Something in the way that only a person can decide on. With a `path`, the
 * plan replaces that file, whose contents are different.
 */
export type Clash = { text: string; path?: string }

export type Plan = {
	op: string
	/** `Turn media-studio on for bike-shop`. */
	title: string
	/** What was done, in one line, for after the write. */
	done: string
	/** Why it cannot be made at all. */
	blocked: string | null
	clashes: Clash[]
	/** What the person should know afterwards. */
	notes: string[]
	writes: Write[]
	/** Nothing outside these folders can be written. */
	allowedRoots: string[]
}

/** `true` accepts every clash; a list accepts replacing just those files. */
export type Overwrite = boolean | string[] | undefined

export type ChangeAnswer =
	| { ok: true; op: string; written: string[]; restart: boolean; text: string }
	/** Not made: ask the person, then send the request again with `overwrite: true`. */
	| { ok: false; op: string; question: string }

export function newPlan(op: string, title: string, allowedRoots: string[]): Plan {
	return { op, title, done: title, blocked: null, clashes: [], notes: [], writes: [], allowedRoots }
}

/** The clashes a request has not accepted. */
export function openClashes(plan: Plan, overwrite: Overwrite): Clash[] {
	if (overwrite === true) return []
	const accepted = Array.isArray(overwrite) ? overwrite : []
	return plan.clashes.filter((c) => !c.path || !accepted.includes(c.path))
}

/** One plain question for the clashes: `Replace features/counter.ts in shop?` */
export function questionFor(clashes: Clash[], project: string, display: (path: string) => string): string {
	const files = clashes.filter((c) => c.path).map((c) => display(c.path!))
	const others = clashes.filter((c) => !c.path).map((c) => c.text)
	const replace = files.length ? `Replace ${files.length > 1 ? `these ${files.length} files: ` : ''}${files.join(', ')} in ${project}? The version there is different.` : ''
	return [...others, replace || 'Do it anyway?'].join(' ')
}

/**
 * Make a plan's edit, or return the question it needs answered first. Throws
 * when the plan is blocked or a path is outside its allowed roots, before
 * anything is written.
 */
export async function makeChange(container: any, plan: Plan, overwrite?: Overwrite): Promise<ChangeAnswer> {
	if (plan.blocked) throw new Error(plan.blocked)
	const home = String(container.feature('os').homedir)
	const cwd = String(container.cwd)
	const open = openClashes(plan, overwrite)
	if (open.length) return { ok: false, op: plan.op, question: questionFor(open, container.paths.basename(cwd), (p) => (p.startsWith(`${cwd}/`) ? p.slice(cwd.length + 1) : p)) }
	if (!plan.writes.length) throw new Error('Nothing to write: it is there already')
	const written = await applyPlan(container, plan)
	return {
		ok: true,
		op: plan.op,
		written: written.map((p) => (p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p)),
		restart: true,
		text: [plan.done, ...plan.notes].join('. '),
	}
}

/**
 * Write a plan. Every path must sit inside one of the plan's allowed roots
 * (the receiving project, or the plugins folder for a link), so nothing
 * else on disk, and never the source project, can change.
 */
export async function applyPlan(container: any, plan: Plan): Promise<string[]> {
	const fs = container.feature('fs')
	const inside = (path: string) => plan.allowedRoots.some((root) => path === root || path.startsWith(root.replace(/\/+$/, '') + '/'))
	for (const w of plan.writes) {
		if (!w.path.startsWith('/') || w.path.split('/').includes('..') || !inside(w.path)) throw new Error(`refusing to write outside the receiving project: ${w.path}`)
	}
	const done: string[] = []
	for (const w of plan.writes) {
		if ('link' in w) {
			fs.symlink(w.link, w.path)
		} else if (w.content === null) {
			if (fs.exists(w.path)) await moveToTrash(container, w.path)
		} else {
			fs.ensureFolder(container.paths.dirname(w.path))
			fs.writeFile(w.path, w.content)
		}
		done.push(w.path)
	}
	return done
}

/**
 * Put a file in the Trash of the machine this host runs on. Throws, and
 * leaves the file where it is, when that does not work: it never deletes.
 * `LUCA_WORKBENCH_TRASH_DIR` moves the Trash for tests and check runs.
 */
export async function moveToTrash(container: any, path: string): Promise<void> {
	const fs = container.feature('fs')
	const os = container.feature('os')
	const paths = container.paths
	const override = String(process.env.LUCA_WORKBENCH_TRASH_DIR || '').trim()
	// macOS's own command gives the file "Put Back" and a free name.
	if (!override && os.platform === 'darwin' && fs.exists('/usr/bin/trash')) {
		const { exitCode, stderr } = await container.feature('proc').spawnAndCapture('/usr/bin/trash', [path])
		if (exitCode !== 0 || fs.exists(path)) throw new Error(`Could not move ${path} to the Trash: ${String(stderr || '').trim() || `exit ${exitCode}`}`)
		return
	}
	const home = String(os.homedir)
	const linux = !override && os.platform !== 'darwin'
	const root = override || (linux ? paths.resolve(home, '.local/share/Trash') : paths.resolve(home, '.Trash'))
	const dir = linux ? paths.resolve(root, 'files') : root
	// Always a name of its own: the Trash may not be readable, so a check for a free one can lie.
	const { name, ext } = paths.parse(path)
	const trashed = `${name} ${new Date().toISOString().replace(/[:.]/g, '-')}${ext}`
	fs.ensureFolder(dir)
	if (linux) {
		// What a Linux file manager needs to restore it.
		const deleted = new Date().toISOString().slice(0, 19)
		fs.ensureFolder(paths.resolve(root, 'info'))
		fs.writeFile(paths.resolve(root, 'info', `${trashed}.trashinfo`), `[Trash Info]\nPath=${encodeURI(path)}\nDeletionDate=${deleted}\n`)
	}
	fs.move(path, paths.resolve(dir, trashed))
}

// --- .env ---

const PLUGINS_LINE = /^LUCA_PLUGINS=(.*)$/m

/** The entries of the `LUCA_PLUGINS=` line, or null when there is no such line. */
export function envPlugins(text: string | null): string[] | null {
	const m = (text ?? '').match(PLUGINS_LINE)
	if (!m) return null
	return unquote(m[1]!).split(',').map((s) => s.trim()).filter(Boolean)
}

function unquote(value: string): string {
	const v = value.trim()
	return (v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")) ? v.slice(1, -1) : v.replace(/\s+#.*$/, '')
}

/**
 * `.env` text with the `LUCA_PLUGINS` line set to `entries`. Only that line
 * changes: it is replaced in place, added at the end, or (no entries left)
 * removed. Null text means no file yet.
 */
export function setEnvPlugins(text: string | null, entries: string[]): string {
	const source = text ?? ''
	const line = `LUCA_PLUGINS=${entries.join(',')}`
	if (PLUGINS_LINE.test(source)) {
		if (entries.length) return source.replace(PLUGINS_LINE, line)
		return source.replace(/^LUCA_PLUGINS=.*(?:\n|$)/m, '')
	}
	if (!entries.length) return source
	return source + (source && !source.endsWith('\n') ? '\n' : '') + line + '\n'
}
