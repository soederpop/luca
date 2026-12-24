import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import { Feature } from '../feature.js'
import type { FS } from '../../node/features/fs.js'
import type { Grep, GrepMatch } from '../../node/features/grep.js'
import type { Helper } from '../../helper.js'

declare module 'luca/feature' {
	interface AvailableFeatures {
		fileTools: typeof FileTools
	}
}

export const FileToolsStateSchema = FeatureStateSchema.extend({})
export const FileToolsOptionsSchema = FeatureOptionsSchema.extend({
	lockToFolder: z.string().optional().describe('When set, all file operations are restricted to this folder. Paths outside it are rejected.'),
	forbid: z.array(z.union([z.string(), z.instanceof(RegExp)])).optional().describe('Patterns (strings or RegExps) that block access to any matching path.'),
})

/** Longest matched line searchFiles returns. A match is for locating text, not for reading the file. */
const MAX_MATCH_LINE_CHARS = 500

/**
 * Cut a matched line to MAX_MATCH_LINE_CHARS. One line of a JSONL or minified
 * file can be megabytes, and 50 of them would fill the context window.
 */
function clipLine(content: string): string {
	if (content.length <= MAX_MATCH_LINE_CHARS) return content
	return `${content.slice(0, MAX_MATCH_LINE_CHARS)} [... ${content.length - MAX_MATCH_LINE_CHARS} more characters on this line. Use readFile to see it.]`
}

/**
 * Curated file-system and code-search tools for AI assistants.
 *
 * Wraps the container's `fs` and `grep` features into a focused tool surface
 * modeled on the tools that coding assistants (Claude Code, Cursor, etc.) rely on:
 * read, write, edit, list, search, find, stat, mkdir, move, copy, delete.
 *
 * Every method takes ONE args object and returns a string, because the result goes back to a model.
 * `listDirectory`, `searchFiles`, `findFiles` and `fileInfo` return JSON text: call `JSON.parse` on it.
 * Paths are relative to the container cwd.
 *
 * @extends Feature
 *
 * @example
 * ```typescript
 * // (no-run) needs an assistant
 * const fileTools = container.feature('fileTools')
 * assistant.use(fileTools)
 * // or selectively:
 * assistant.use(fileTools.toTools({ only: ['readFile', 'searchFiles', 'listDirectory'] }))
 * // or keep the assistant inside one folder and away from secrets:
 * assistant.use(container.feature('fileTools', { lockToFolder: 'notes', forbid: ['.env'] }))
 * ```
 *
 * @example
 * ```typescript
 * // Call the tools yourself, with no assistant
 * const fileTools = container.feature('fileTools')
 * await fileTools.writeFile({ path: 'notes/todo.md', content: '# Todo\n- fix brakes\n' })
 * const text = await fileTools.readFile({ path: 'notes/todo.md' })           // => '# Todo\n- fix brakes\n'
 * const found = JSON.parse(await fileTools.findFiles({ pattern: '*.md' }))   // => ['README.md', 'notes/todo.md']
 * ```
 */
export class FileTools extends Feature {
	static override shortcut = 'features.fileTools' as const
	static override stability = 'stable' as const
	static override category = 'ai-assistants' as const
	static override stateSchema = FileToolsStateSchema
	static override optionsSchema = FileToolsOptionsSchema

	static { Feature.register(this, 'fileTools') }

	static override tools: Record<string, { schema: z.ZodType; description?: string }> = {
		readFile: {
			description: 'Read the contents of a file. Returns the text content. Use offset/limit to read portions of large files.',
			schema: z.object({
				path: z.string().describe('File path relative to the project root'),
				offset: z.number().int().positive().optional().describe('Line number to start reading from (1-based, positive integer)'),
				limit: z.number().int().positive().optional().describe('Maximum number of lines to read (positive integer)'),
			}).describe('Read the contents of a file. Returns the text content. Use offset/limit to read portions of large files.'),
		},
		writeFile: {
			description: 'Create a new file or completely overwrite an existing file. WARNING: this replaces the entire file — use editFile instead for modifying existing files. Use writeFile only for creating new files or intentional full rewrites.',
			schema: z.object({
				path: z.string().describe('File path relative to the project root. Parent directories are created automatically.'),
				content: z.string().describe('The complete file content. This replaces everything in the file — there is no merge or append.'),
			}).describe('Create a new file or completely overwrite an existing file. WARNING: this replaces the entire file — use editFile instead for modifying existing files. Use writeFile only for creating new files or intentional full rewrites.'),
		},
		editFile: {
			description: 'Make a surgical edit to a file by replacing an exact string match. The preferred way to modify existing files — always use this over writeFile for changes to existing code.',
			schema: z.object({
				path: z.string().describe('File path relative to the project root'),
				oldString: z.string().min(1).describe('The nonempty EXACT text to find, copied verbatim from the file — including whitespace and indentation. Must appear exactly once in the file (unless replaceAll is true). If the match fails, read the file again and copy the exact text.'),
				newString: z.string().describe('The replacement text. Preserve the same indentation style as the surrounding code.'),
				replaceAll: z.boolean().optional().describe('Replace all occurrences instead of requiring uniqueness. Use for renaming a variable across a file. Default: false.'),
			}).describe('Make a surgical edit to a file by replacing an exact string match. The preferred way to modify existing files — always use this over writeFile for changes to existing code.'),
		},
		listDirectory: {
			description: 'List files and directories at a path. Returns arrays of file and directory names.',
			schema: z.object({
				path: z.string().optional().describe('Directory path relative to project root (defaults to ".")'),
				recursive: z.boolean().optional().describe('Whether to list recursively (default: false)'),
				include: z.string().optional().describe('Glob pattern to filter results (e.g. "*.ts")'),
				exclude: z.string().optional().describe('Glob pattern to exclude (e.g. "node_modules")'),
			}).describe('List files and directories at a path. Returns arrays of file and directory names.'),
		},
		searchFiles: {
			description: 'Search inside file contents for a pattern (like grep/ripgrep). Returns matching lines with file path and line number. Lines longer than 500 characters are cut. Use this to find where code is defined, where a function is called, or any text pattern across the codebase.',
			schema: z.object({
				pattern: z.string().describe('Search pattern — supports regex. Examples: "function handleAuth", "TODO|FIXME", "import.*from.*react"'),
				path: z.string().optional().describe('Directory to search in (defaults to project root). Narrow this to avoid searching node_modules or irrelevant directories.'),
				include: z.string().optional().describe('Glob to filter which files to search (e.g. "*.ts", "*.tsx"). Use this to scope to specific file types.'),
				exclude: z.string().optional().describe('Glob to exclude files (e.g. "node_modules", "dist"). node_modules is excluded by default.'),
				ignoreCase: z.boolean().optional().describe('Case insensitive search. Default: false.'),
				maxResults: z.number().optional().describe('Maximum results to return. Default: 50. Use a smaller number for broad patterns.'),
			}).describe('Search inside file contents for a pattern (like grep/ripgrep). Returns matching lines with file path and line number. Use this to find where code is defined, where a function is called, or any text pattern across the codebase.'),
		},
		findFiles: {
			description: 'Find files by name or glob pattern. Returns file paths, not contents. Use this to locate files ("where is the config?"), not to search inside them (use searchFiles for that).',
			schema: z.object({
				pattern: z.string().describe('Glob pattern to match file names. Examples: "**/*.test.ts", "src/**/*.tsx", "**/config.*"'),
				path: z.string().optional().describe('Directory to search from (defaults to project root)'),
				exclude: z.string().optional().describe('Glob pattern to exclude. node_modules and .git are excluded by default.'),
			}).describe('Find files by name or glob pattern. Returns file paths, not contents. Use this to locate files ("where is the config?"), not to search inside them (use searchFiles for that).'),
		},
		fileInfo: {
			description: 'Get information about a file or directory: whether it exists, its type (file/directory), size, and modification time.',
			schema: z.object({
				path: z.string().describe('File path relative to the project root'),
			}).describe('Get information about a file or directory: whether it exists, its type, size, and modification time.'),
		},
		createDirectory: {
			description: 'Create a directory and all parent directories if they do not exist.',
			schema: z.object({
				path: z.string().describe('Directory path relative to the project root'),
			}).describe('Create a directory and all parent directories if they do not exist.'),
		},
		moveFile: {
			description: 'Move or rename a file or directory.',
			schema: z.object({
				source: z.string().describe('Source path relative to the project root'),
				destination: z.string().describe('Destination path relative to the project root'),
			}).describe('Move or rename a file or directory.'),
		},
		copyFile: {
			description: 'Copy a file or directory (recursive for directories).',
			schema: z.object({
				source: z.string().describe('Source path relative to the project root'),
				destination: z.string().describe('Destination path relative to the project root'),
			}).describe('Copy a file or directory (recursive for directories).'),
		},
		deleteFile: {
			description: 'Delete a file. Does not delete directories — use with care.',
			schema: z.object({
				path: z.string().describe('File path relative to the project root'),
			}).describe('Delete a file. Does not delete directories — use with care.'),
		},
	}

	private get fs(): FS {
		return this.container.feature('fs') as unknown as FS
	}

	private get grep(): Grep {
		return this.container.feature('grep') as unknown as Grep
	}

	/**
	 * Resolve a user-supplied path to an absolute path and validate it against
	 * `lockToFolder` and `forbid` constraints. Throws if the path is blocked.
	 */
	private validatePath(inputPath: string): string {
		const resolved = this.container.paths.resolve(inputPath)

		const { lockToFolder, forbid } = this.options as { lockToFolder?: string; forbid?: (string | RegExp)[] }

		if (lockToFolder) {
			const folder = this.container.paths.resolve(lockToFolder)
			// The resolved path must be inside the locked folder (or be the folder itself)
			if (resolved !== folder && !resolved.startsWith(folder + '/')) {
				throw new Error(`Access denied: "${inputPath}" is outside the allowed folder "${lockToFolder}"`)
			}
		}

		if (forbid && forbid.length) {
			for (const pattern of forbid) {
				const matches = pattern instanceof RegExp
					? pattern.test(resolved)
					: resolved.includes(pattern)
				if (matches) {
					throw new Error(`Access denied: "${inputPath}" matches forbidden pattern "${pattern}"`)
				}
			}
		}

		return resolved
	}

	// -------------------------------------------------------------------------
	// Tool implementations — each matches a static tools key by name
	// -------------------------------------------------------------------------

	/**
	 * Read UTF-8 text. Without a range, returns the file verbatim; offset/limit
	 * return numbered lines. Both range values must be positive integers.
	 * @param args - File path and optional 1-based offset and maximum line count
	 * @returns File text, or lines prefixed with their number and a tab
	 *
	 * @example
	 * ```typescript
	 * const fileTools = container.feature('fileTools')
	 * await fileTools.writeFile({ path: 'notes/todo.md', content: '# Todo\n- fix brakes\n- order tires\n' })
	 * await fileTools.readFile({ path: 'notes/todo.md' })
	 * // => '# Todo\n- fix brakes\n- order tires\n'
	 * await fileTools.readFile({ path: 'notes/todo.md', offset: 2, limit: 1 })
	 * // => '2\t- fix brakes'   (line number, a tab, then the line)
	 * ```
	 */
	async readFile(args: { path: string; offset?: number; limit?: number }): Promise<string> {
		this.validatePath(args.path)
		for (const key of ['offset', 'limit'] as const) {
			const value = args[key]
			if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
				throw new Error(`readFile ${key} must be a positive integer`)
			}
		}
		const content = await this.fs.readFileAsync(args.path) as string

		if (args.offset || args.limit) {
			const lines = content.split('\n')
			const start = Math.max(0, (args.offset || 1) - 1)
			const end = args.limit ? start + args.limit : lines.length
			return lines.slice(start, end).map((line, i) => `${start + i + 1}\t${line}`).join('\n')
		}

		return content
	}

	/**
	 * Replace a file with UTF-8 text, creating parent directories as needed.
	 * @param args - Destination path and complete replacement content
	 * @returns Confirmation with the number of UTF-8 bytes written
	 *
	 * @example
	 * ```typescript
	 * const fileTools = container.feature('fileTools')
	 * await fileTools.writeFile({ path: 'notes/todo.md', content: '# Todo\n- fix brakes\n' })
	 * // => 'Wrote 20 bytes to notes/todo.md'
	 * ```
	 */
	async writeFile(args: { path: string; content: string }): Promise<string> {
		this.validatePath(args.path)
		await this.fs.ensureFolderAsync(args.path.includes('/') ? args.path.split('/').slice(0, -1).join('/') : '.')
		await this.fs.writeFileAsync(args.path, args.content)
		return `Wrote ${new TextEncoder().encode(args.content).byteLength} bytes to ${args.path}`
	}

	/**
	 * Replace an exact, nonempty text match. Matching is literal, including
	 * whitespace. Requires one occurrence unless replaceAll is true. An empty,
	 * absent, or ambiguous match returns an Error: message without changing the file.
	 * @param args - File path, exact existing text, replacement text, and optional replaceAll
	 * @returns Confirmation, or an Error: message explaining how to correct the match
	 *
	 * A failed match does not throw: check whether the returned string starts with `Error:`.
	 *
	 * @example
	 * ```typescript
	 * const fileTools = container.feature('fileTools')
	 * await fileTools.writeFile({ path: 'notes/todo.md', content: '# Todo\n- fix brakes\n- order tires\n' })
	 * await fileTools.editFile({ path: 'notes/todo.md', oldString: 'fix brakes', newString: 'fix gears' })
	 * // => 'Edited notes/todo.md'
	 * await fileTools.editFile({ path: 'notes/todo.md', oldString: '- ', newString: '* ' })
	 * // => 'Error: "- " appears 2 times in notes/todo.md. Use replaceAll or provide a more specific string.'
	 * await fileTools.editFile({ path: 'notes/todo.md', oldString: '- ', newString: '* ', replaceAll: true })
	 * // => 'Replaced 2 occurrence(s) in notes/todo.md'
	 * ```
	 */
	async editFile(args: { path: string; oldString: string; newString: string; replaceAll?: boolean }): Promise<string> {
		this.validatePath(args.path)
		if (!args.oldString.length) return 'Error: oldString must be nonempty. Read the file and provide the exact text to replace.'
		const content = await this.fs.readFileAsync(args.path) as string

		if (args.replaceAll) {
			const updated = content.split(args.oldString).join(args.newString)
			const count = (content.split(args.oldString).length - 1)
			if (count === 0) return `Error: "${args.oldString}" not found in ${args.path}`
			await this.fs.writeFileAsync(args.path, updated)
			return `Replaced ${count} occurrence(s) in ${args.path}`
		}

		const idx = content.indexOf(args.oldString)
		if (idx === -1) return `Error: "${args.oldString}" not found in ${args.path}`

		const lastIdx = content.lastIndexOf(args.oldString)
		if (idx !== lastIdx) {
			const count = content.split(args.oldString).length - 1
			return `Error: "${args.oldString}" appears ${count} times in ${args.path}. Use replaceAll or provide a more specific string.`
		}

		const updated = content.slice(0, idx) + args.newString + content.slice(idx + args.oldString.length)
		await this.fs.writeFileAsync(args.path, updated)
		return `Edited ${args.path}`
	}

	/**
	 * List the files and directories under a path. Names are relative to `path`. Not recursive unless
	 * `recursive` is true. node_modules and .git are skipped unless you pass your own `exclude`.
	 * @param args - Optional directory path, recursive flag, and include / exclude globs
	 * @returns JSON text of `{ files: string[], directories: string[] }`
	 *
	 * @example
	 * ```typescript
	 * const fileTools = container.feature('fileTools')
	 * await fileTools.writeFile({ path: 'notes/todo.md', content: '# Todo\n' })
	 * JSON.parse(await fileTools.listDirectory({}))
	 * // => { files: ['README.md', 'package.json', 'data.json'], directories: ['notes', 'src', 'config'] }
	 * JSON.parse(await fileTools.listDirectory({ path: 'notes', recursive: true }))
	 * // => { files: ['todo.md'], directories: [] }
	 * ```
	 */
	async listDirectory(args: { path?: string; recursive?: boolean; include?: string; exclude?: string }): Promise<string> {
		const dir = args.path || '.'
		this.validatePath(dir)
		const result = await this.fs.walkAsync(dir, {
			files: true,
			directories: true,
			relative: true,
			include: args.include ? [args.include] : undefined,
			exclude: args.exclude ? [args.exclude] : ['node_modules', '.git'],
		})

		// For non-recursive, filter to top-level only
		if (!args.recursive) {
			result.files = result.files.filter(f => !f.includes('/'))
			result.directories = result.directories.filter(d => !d.includes('/'))
		}

		return JSON.stringify({ files: result.files, directories: result.directories })
	}

	/**
	 * Search inside file contents for a regex pattern (ripgrep). At most `maxResults` matches (default 50).
	 * Matched lines longer than 500 characters are cut.
	 * @param args - Regex pattern, plus optional path, include / exclude globs, ignoreCase and maxResults
	 * @returns JSON text of an array of `{ file, line, content }`. `file` is relative to the cwd, `line` is 1-based.
	 *
	 * @example
	 * ```typescript
	 * const fileTools = container.feature('fileTools')
	 * await fileTools.writeFile({ path: 'notes/todo.md', content: '# Todo\n- fix brakes\n- order tires\n' })
	 * const matches = JSON.parse(await fileTools.searchFiles({ pattern: 'tires', include: '*.md' }))
	 * // => [{ file: 'notes/todo.md', line: 3, content: '- order tires' }]
	 * // No match gives [] (it does not throw).
	 * ```
	 */
	async searchFiles(args: { pattern: string; path?: string; include?: string; exclude?: string; ignoreCase?: boolean; maxResults?: number }): Promise<string> {
		if (args.path) this.validatePath(args.path)
		const results: GrepMatch[] = await this.grep.search({
			pattern: args.pattern,
			path: args.path,
			include: args.include,
			exclude: args.exclude || 'node_modules',
			ignoreCase: args.ignoreCase,
			maxResults: args.maxResults || 50,
		})

		return JSON.stringify(results.map(r => ({
			file: r.file,
			line: r.line,
			content: clipLine(r.content),
		})))
	}

	/**
	 * Find files by name. The pattern is a glob: one with no slash matches the file name at any depth
	 * (`*.md` also finds `notes/todo.md`). Returns files only, never directories.
	 * @param args - Glob pattern, plus optional start directory and exclude glob
	 * @returns JSON text of an array of file paths, relative to `path`
	 *
	 * @example
	 * ```typescript
	 * const fileTools = container.feature('fileTools')
	 * await fileTools.writeFile({ path: 'notes/todo.md', content: '# Todo\n' })
	 * JSON.parse(await fileTools.findFiles({ pattern: '*.md' }))          // => ['README.md', 'notes/todo.md']
	 * JSON.parse(await fileTools.findFiles({ pattern: 'notes/**\/*.md' })) // => ['notes/todo.md']
	 * ```
	 */
	async findFiles(args: { pattern: string; path?: string; exclude?: string }): Promise<string> {
		const dir = args.path || '.'
		this.validatePath(dir)
		const result = await this.fs.walkAsync(dir, {
			files: true,
			directories: false,
			relative: true,
			include: [args.pattern],
			exclude: args.exclude ? [args.exclude, 'node_modules', '.git'] : ['node_modules', '.git'],
		})
		return JSON.stringify(result.files)
	}

	/**
	 * Report whether a path exists and what it is. A missing path does not throw.
	 * @param args - The path to check
	 * @returns JSON text of `{ exists, isFile, isDirectory, size, modified }`, or `{ exists: false }`
	 *
	 * @example
	 * ```typescript
	 * const fileTools = container.feature('fileTools')
	 * JSON.parse(await fileTools.fileInfo({ path: 'package.json' }))
	 * // => { exists: true, isFile: true, isDirectory: false, size: 79, modified: '2026-01-15T09:30:00.000Z' }
	 * JSON.parse(await fileTools.fileInfo({ path: 'missing.txt' }))
	 * // => { exists: false }
	 * ```
	 */
	async fileInfo(args: { path: string }): Promise<string> {
		this.validatePath(args.path)
		const exists = await this.fs.existsAsync(args.path)
		if (!exists) return JSON.stringify({ exists: false })

		const stat = await this.fs.statAsync(args.path)
		return JSON.stringify({
			exists: true,
			isFile: stat.isFile(),
			isDirectory: stat.isDirectory(),
			size: stat.size,
			modified: stat.mtime.toISOString(),
		})
	}

	/**
	 * Create a directory and any missing parents. No error if it already exists.
	 * @param args - The directory path
	 * @returns Confirmation text
	 *
	 * @example
	 * ```typescript
	 * const fileTools = container.feature('fileTools')
	 * await fileTools.createDirectory({ path: 'notes/archive' }) // => 'Created notes/archive'
	 * ```
	 */
	async createDirectory(args: { path: string }): Promise<string> {
		this.validatePath(args.path)
		await this.fs.ensureFolderAsync(args.path)
		return `Created ${args.path}`
	}

	/**
	 * Move or rename a file or directory. Parent directories of the destination are created.
	 * @param args - Source path and destination path
	 * @returns Confirmation text
	 *
	 * @example
	 * ```typescript
	 * const fileTools = container.feature('fileTools')
	 * await fileTools.writeFile({ path: 'notes/todo.md', content: '# Todo\n' })
	 * await fileTools.moveFile({ source: 'notes/todo.md', destination: 'notes/archive/todo.md' })
	 * // => 'Moved notes/todo.md → notes/archive/todo.md'
	 * ```
	 */
	async moveFile(args: { source: string; destination: string }): Promise<string> {
		this.validatePath(args.source)
		this.validatePath(args.destination)
		await this.fs.moveAsync(args.source, args.destination)
		return `Moved ${args.source} → ${args.destination}`
	}

	/**
	 * Copy a file or a whole directory. An existing destination file is overwritten.
	 * @param args - Source path and destination path
	 * @returns Confirmation text
	 *
	 * @example
	 * ```typescript
	 * const fileTools = container.feature('fileTools')
	 * await fileTools.copyFile({ source: 'README.md', destination: 'notes/readme-copy.md' })
	 * // => 'Copied README.md → notes/readme-copy.md'
	 * ```
	 */
	async copyFile(args: { source: string; destination: string }): Promise<string> {
		this.validatePath(args.source)
		this.validatePath(args.destination)
		await this.fs.copyAsync(args.source, args.destination)
		return `Copied ${args.source} → ${args.destination}`
	}

	/**
	 * Delete one file. A directory is refused with an `Error:` string and nothing is removed.
	 * A missing file is not an error.
	 * @param args - The file path
	 * @returns Confirmation text, or an `Error:` message for a directory
	 *
	 * @example
	 * ```typescript
	 * const fileTools = container.feature('fileTools')
	 * await fileTools.writeFile({ path: 'notes/old.md', content: 'x' })
	 * await fileTools.deleteFile({ path: 'notes/old.md' }) // => 'Deleted notes/old.md'
	 * await fileTools.deleteFile({ path: 'notes' })
	 * // => 'Error: "notes" is a directory. Use deleteFile only for files.'
	 * ```
	 */
	async deleteFile(args: { path: string }): Promise<string> {
		this.validatePath(args.path)
		const isDir = await this.fs.isDirectoryAsync(args.path)
		if (isDir) return `Error: "${args.path}" is a directory. Use deleteFile only for files.`
		await this.fs.rm(args.path)
		return `Deleted ${args.path}`
	}

	/**
	 * When an assistant uses fileTools, inject system prompt guidance
	 * about how to use the tools effectively. The guidance names only the
	 * tools the assistant was given, so a read-only bundle from
	 * `toTools({ only })` is not told to edit or write.
	 */
	override setupToolsConsumer(consumer: Helper, tools?: string[]) {
		if (typeof (consumer as any).addSystemPromptExtension !== 'function') return
		const has = (name: string) => !tools || tools.includes(name)
		const both = (a: string, b: string) => has(a) && has(b)
		const sections: string[] = ['All paths are relative to the project root unless they start with /.']

		if (has('editFile') || has('writeFile')) {
			const lookFirst = [
				has('searchFiles') ? 'Use `searchFiles` to find where something is defined before making changes.' : '',
				has('listDirectory') ? 'Use `listDirectory` to verify paths exist before assuming.' : '',
			].filter(Boolean).join(' ')
			const advice = `${has('readFile') ? 'Always read the file first. ' : ''}${lookFirst}`.trim()
			if (advice) sections.push(`**Before modifying code:** ${advice}`)
		}
		if (has('editFile')) {
			sections.push(`**Editing files:** ${has('writeFile') ? 'Prefer \`editFile\` over \`writeFile\` for existing files — it makes surgical replacements. ' : 'Use \`editFile\` for surgical replacements. '}The \`oldString\` must appear exactly once in the file (unless using \`replaceAll\`). If your match isn't unique, include more surrounding context to make it unique. Never guess at file contents — read first, then edit.`)
		}
		if (both('findFiles', 'searchFiles')) {
			sections.push('**Finding things:** Use `findFiles` to locate files by name or glob pattern (e.g. "**/*.test.ts"). Use `searchFiles` to find specific content inside files (grep). These are different tools for different questions: "where is the file?" vs "where is this code?".')
		} else if (has('findFiles')) {
			sections.push('**Finding things:** Use `findFiles` to locate files by name or glob pattern (e.g. "**/*.test.ts").')
		} else if (has('searchFiles')) {
			sections.push('**Finding things:** Use `searchFiles` to find specific content inside files (grep).')
		}
		if (has('readFile')) {
			sections.push("**Large files:** Use `readFile` with `offset` and `limit` to read portions. Don't load a 5000-line file when you only need lines 100-150.")
		}
		if (has('writeFile')) {
			sections.push('**`writeFile` is destructive** — it overwrites the entire file. Only use it for creating new files or when you intend a complete rewrite.')
		}

		;(consumer as any).addSystemPromptExtension('fileTools', ['## File Tools', ...sections].join('\n\n'))
	}
}

export default FileTools
