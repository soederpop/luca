import { z } from 'zod'
import { Feature } from '../../feature.js'
import { FeatureStateSchema, FeatureOptionsSchema } from '../../schemas/base.js'
import { resolvePath, dirname } from '../paths.js'

export const BundleFsStateSchema = FeatureStateSchema.extend({
	fileCount: z.number().describe('How many files the bundle holds'),
})
export type BundleFsState = z.infer<typeof BundleFsStateSchema>

export const BundleFsOptionsSchema = FeatureOptionsSchema.extend({})
export type BundleFsOptions = z.infer<typeof BundleFsOptionsSchema>

/**
 * The file system of a Worker: the text files that were bundled at deploy time.
 *
 * A Worker has no disk. `luca deploy` reads the project's assistant folders
 * (CORE.md, ABOUT.md, docs, options.yml) and ships their text inside the
 * Worker; this feature serves them back through the same method names the node
 * `fs` feature has, so code such as the assistant feature reads its CORE.md
 * without knowing where it runs. The Worker container answers
 * `container.feature('fs')` and `container.fs` with this feature.
 *
 * Writes go to memory only. They last until Cloudflare recycles the isolate,
 * and other isolates never see them. Keep durable data in D1 through
 * `container.feature('diskCache')`.
 *
 * @example
 * ```ts
 * const fs = container.feature('fs')
 * fs.exists('assistants/concierge/CORE.md')   // true when it was bundled
 * const prompt = fs.readFile('assistants/concierge/CORE.md')
 * ```
 */
export class BundleFs extends Feature<BundleFsState, BundleFsOptions> {
	static override shortcut = 'features.bundleFs' as const
	static override stability = 'experimental' as const
	static override category = 'filesystem' as const
	static override stateSchema = BundleFsStateSchema
	static override optionsSchema = BundleFsOptionsSchema
	static { Feature.register(this as any, 'bundleFs') }

	private _files = new Map<string, string>()

	override get initialState(): BundleFsState {
		return { ...super.initialState, fileCount: 0 }
	}

	private _abs(path: string): string {
		return resolvePath((this.container as any).cwd || '/', path)
	}

	/** Add one file. Relative paths resolve against the container cwd. */
	addFile(path: string, content: string): this {
		this._files.set(this._abs(path), content)
		this.state.set('fileCount', this._files.size)
		return this
	}

	/** Add many files from a `{ path: content }` map. */
	addFiles(files: Record<string, string>): this {
		for (const [path, content] of Object.entries(files)) this._files.set(this._abs(path), content)
		this.state.set('fileCount', this._files.size)
		return this
	}

	/** Every file path in the bundle, sorted. */
	get filePaths(): string[] {
		return [...this._files.keys()].sort()
	}

	/** True for a bundled file, or for a folder that holds one. */
	exists(path: string): boolean {
		const abs = this._abs(path)
		return this._files.has(abs) || this.isDirectory(abs)
	}

	existsSync(path: string): boolean {
		return this.exists(path)
	}

	async existsAsync(path: string): Promise<boolean> {
		return this.exists(path)
	}

	isFile(path: string): boolean {
		return this._files.has(this._abs(path))
	}

	isDirectory(path: string): boolean {
		const abs = this._abs(path)
		if (abs === '/') return this._files.size > 0
		const prefix = abs + '/'
		for (const key of this._files.keys()) if (key.startsWith(prefix)) return true
		return false
	}

	/**
	 * Read a bundled file as text. The encoding argument exists for parity with
	 * the node `fs` feature and is ignored: bundled files are always strings.
	 *
	 * @throws When the file was not bundled
	 */
	readFile(path: string, _encoding?: string | null): string {
		const abs = this._abs(path)
		const content = this._files.get(abs)
		if (content === undefined) {
			const error: any = new Error(`ENOENT: ${abs} is not in this Worker's bundle`)
			error.code = 'ENOENT'
			throw error
		}
		return content
	}

	readFileSync(path: string, encoding?: string | null): string {
		return this.readFile(path, encoding)
	}

	async readFileAsync(path: string, encoding?: string | null): Promise<string> {
		return this.readFile(path, encoding)
	}

	readJson(path: string): any {
		return JSON.parse(this.readFile(path))
	}

	async readJsonAsync(path: string): Promise<any> {
		return this.readJson(path)
	}

	/** Write to memory. Gone when the isolate is recycled. */
	writeFile(path: string, content: string | Uint8Array): void {
		this.addFile(path, typeof content === 'string' ? content : new TextDecoder().decode(content))
	}

	writeFileSync(path: string, content: string | Uint8Array): void {
		this.writeFile(path, content)
	}

	async writeFileAsync(path: string, content: string | Uint8Array): Promise<void> {
		this.writeFile(path, content)
	}

	/** Remove a file, or every file under a folder. */
	rm(path: string): void {
		const abs = this._abs(path)
		const prefix = abs + '/'
		for (const key of [...this._files.keys()]) if (key === abs || key.startsWith(prefix)) this._files.delete(key)
		this.state.set('fileCount', this._files.size)
	}

	/** Names of the files and folders directly inside a folder, sorted. */
	readdirSync(path: string): string[] {
		const abs = this._abs(path)
		const prefix = abs === '/' ? '/' : abs + '/'
		const names = new Set<string>()
		for (const key of this._files.keys()) {
			if (key.startsWith(prefix)) names.add(key.slice(prefix.length).split('/')[0]!)
		}
		return [...names].sort()
	}

	async readdir(path: string): Promise<string[]> {
		return this.readdirSync(path)
	}

	/** Every file and folder under a base path, as absolute paths. */
	walk(basePath: string): { directories: string[]; files: string[] } {
		const abs = this._abs(basePath)
		const prefix = abs === '/' ? '/' : abs + '/'
		const files = this.filePaths.filter((key) => key.startsWith(prefix))
		const directories = new Set<string>()
		for (const file of files) {
			for (let dir = dirname(file); dir.length > abs.length; dir = dirname(dir)) directories.add(dir)
		}
		return { directories: [...directories].sort(), files }
	}

	/**
	 * Match bundled files against a glob. Supports `*`, `**`, `?` and `{a,b}`.
	 *
	 * @param pattern - One glob or several
	 * @param options.cwd - Folder the pattern is relative to. Default: the container cwd
	 * @param options.absolute - Return absolute paths instead of paths relative to cwd
	 */
	glob(pattern: string | string[], options: { cwd?: string; absolute?: boolean } = {}): string[] {
		const base = this._abs(options.cwd || '.')
		const prefix = base === '/' ? '/' : base + '/'
		const matchers = (Array.isArray(pattern) ? pattern : [pattern]).map(globToRegExp)
		const out: string[] = []
		for (const key of this.filePaths) {
			if (!key.startsWith(prefix)) continue
			const relative = key.slice(prefix.length)
			if (matchers.some((re) => re.test(relative))) out.push(options.absolute ? key : relative)
		}
		return out
	}

	/** Walk up from `options.cwd` and return the first folder or file with this name, or null. */
	findUp(fileName: string, options: { cwd?: string } = {}): string | null {
		let dir = this._abs(options.cwd || '.')
		for (;;) {
			const candidate = resolvePath(dir, fileName)
			if (this.exists(candidate)) return candidate
			if (dir === '/') return null
			dir = dirname(dir)
		}
	}
}

function globToRegExp(glob: string): RegExp {
	let re = ''
	for (let i = 0; i < glob.length; i++) {
		const ch = glob[i]!
		if (ch === '*') {
			if (glob[i + 1] === '*') {
				// "**/" matches zero or more folders
				if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2 } else { re += '.*'; i += 1 }
			} else re += '[^/]*'
		} else if (ch === '?') re += '[^/]'
		else if (ch === '{') {
			const close = glob.indexOf('}', i)
			if (close === -1) { re += '\\{'; continue }
			re += '(?:' + glob.slice(i + 1, close).split(',').map(escapeRegExp).join('|') + ')'
			i = close
		} else re += escapeRegExp(ch)
	}
	return new RegExp(`^${re}$`)
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export default BundleFs
