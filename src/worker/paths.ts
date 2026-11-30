/**
 * POSIX path functions with no Node dependency, for the Worker container.
 * They follow `node:path` semantics for the cases luca uses.
 */

function normalizeSegments(path: string, allowAboveRoot: boolean): string {
	const out: string[] = []
	for (const segment of path.split('/')) {
		if (!segment || segment === '.') continue
		if (segment === '..') {
			if (out.length && out[out.length - 1] !== '..') out.pop()
			else if (allowAboveRoot) out.push('..')
			continue
		}
		out.push(segment)
	}
	return out.join('/')
}

/** Resolve segments right to left into an absolute path, starting from `cwd` when none is absolute. */
export function resolvePath(cwd: string, ...segments: string[]): string {
	let resolved = ''
	for (let i = segments.length - 1; i >= -1; i--) {
		const segment = i >= 0 ? segments[i] : cwd
		if (!segment) continue
		resolved = resolved ? `${segment}/${resolved}` : segment
		if (segment.startsWith('/')) break
	}
	return '/' + normalizeSegments(resolved, false)
}

export function dirname(path: string): string {
	if (!path) return '.'
	const trimmed = path.length > 1 ? path.replace(/\/+$/, '') : path
	const index = trimmed.lastIndexOf('/')
	if (index === -1) return '.'
	if (index === 0) return '/'
	return trimmed.slice(0, index)
}

export function basename(path: string, suffix?: string): string {
	const trimmed = path.replace(/\/+$/, '')
	const base = trimmed.slice(trimmed.lastIndexOf('/') + 1)
	return suffix && base.endsWith(suffix) && base !== suffix ? base.slice(0, -suffix.length) : base
}

export function extname(path: string): string {
	const base = basename(path)
	const index = base.lastIndexOf('.')
	return index <= 0 ? '' : base.slice(index)
}

export function relativePath(from: string, to: string): string {
	const a = from.split('/').filter(Boolean)
	const b = to.split('/').filter(Boolean)
	let shared = 0
	while (shared < a.length && shared < b.length && a[shared] === b[shared]) shared++
	return [...a.slice(shared).map(() => '..'), ...b.slice(shared)].join('/')
}

export function parsePath(path: string): { root: string; dir: string; base: string; ext: string; name: string } {
	const base = basename(path)
	const ext = extname(path)
	const dir = dirname(path)
	return {
		root: path.startsWith('/') ? '/' : '',
		dir: dir === '.' && !path.includes('/') ? '' : dir,
		base,
		ext,
		name: ext ? base.slice(0, -ext.length) : base,
	}
}

export interface WorkerPaths {
	cwd: string
	dirname: (path: string) => string
	basename: (path: string, suffix?: string) => string
	extname: (path: string) => string
	join: (...paths: string[]) => string
	resolve: (...paths: string[]) => string
	relative: (...paths: string[]) => string
	parse: typeof parsePath
}

/** The `container.paths` object, scoped to a cwd. Same shape as the node container's. */
export function createPaths(cwd: string): WorkerPaths {
	return {
		cwd,
		dirname,
		basename,
		extname,
		parse: parsePath,
		// Same as the node container, where join() is resolve() against cwd.
		join: (...paths: string[]) => resolvePath(cwd, ...paths),
		resolve: (...paths: string[]) => resolvePath(cwd, ...paths),
		relative: (...paths: string[]) => {
			if (paths.length >= 2) {
				const [base, ...rest] = paths
				return relativePath(resolvePath(cwd, base!), resolvePath(cwd, ...rest))
			}
			return relativePath(cwd, resolvePath(cwd, ...paths))
		},
	}
}
