import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema } from '../../schemas/base.js'
import { Feature } from '../feature.js'
import type { Helper } from '../../helper.js'
import type { ChildProcess } from '../../node/features/proc.js'

declare module 'luca/feature' {
	interface AvailableFeatures {
		codingTools: typeof CodingTools
	}
}

export const CodingToolsStateSchema = FeatureStateSchema.extend({})
export const CodingToolsOptionsSchema = FeatureOptionsSchema.extend({})

/**
 * Shell primitives for AI coding assistants: rg, ls, cat, sed, awk.
 *
 * Wraps standard Unix tools into the assistant tool surface with
 * LLM-optimized descriptions and system prompt guidance. These are
 * the raw, flexible tools for reading, searching, and exploring code.
 *
 * Compose with other features (fileTools, processManager, skillsLibrary)
 * in assistant hooks for a complete coding tool surface.
 *
 * Every method takes ONE object, `{ args, cwd? }`, where `args` is the argument string, and returns
 * the command's stdout as a string. A failed command does not throw: the string holds stdout,
 * `[stderr] ...` and `[exit code: N]`.
 *
 * `args` is split the way a shell splits it: spaces separate, quotes group, a backslash keeps the
 * next character. No shell runs, so variables, globs, pipes and `;` are plain text to the program.
 *
 * @extends Feature
 *
 * @example
 * ```typescript
 * // (no-run) needs an assistant
 * assistant.use(container.feature('codingTools'))
 * ```
 *
 * @example
 * ```typescript
 * // Call the tools yourself, with no assistant
 * const codingTools = container.feature('codingTools')
 * await codingTools.rg({ args: '-n TODO src' })    // => 'src/index.ts:2:// TODO: expand the fixture\n'
 * await codingTools.cat({ args: 'missing.txt' })
 * // => '[stderr] cat: missing.txt: No such file or directory\n[exit code: 1]'
 * ```
 */
export class CodingTools extends Feature {
	static override shortcut = 'features.codingTools' as const
	static override stability = 'stable' as const
	static override category = 'ai-assistants' as const
	static override stateSchema = CodingToolsStateSchema
	static override optionsSchema = CodingToolsOptionsSchema

	static { Feature.register(this, 'codingTools') }

	static override tools: Record<string, { schema: z.ZodType; description?: string }> = {
		rg: {
			description: 'ripgrep — fast content search across files. The fastest way to find where something is defined, referenced, or used. Supports regex, file type filtering, context lines, and everything ripgrep supports.',
			schema: z.object({
				args: z.string().describe(
					'Arguments to pass to rg, exactly as you would on the command line. ' +
					'Examples: "TODO --type ts", "-n "function handleAuth" src/", ' +
					'"import.*lodash -g "*.ts" --count", "-C 3 "class User" src/models/". ' +
					'Lines longer than 500 characters are cut to a preview unless you pass --max-columns.'
				),
				cwd: z.string().optional().describe('Working directory. Defaults to project root.'),
			}).describe('ripgrep — fast content search across files. Supports regex, file type filtering, context lines. Use this as your primary search tool for finding code.'),
		},
		ls: {
			description: 'List files and directories. Use to orient yourself in the project structure, check what exists in a directory, or verify paths before operating on them.',
			schema: z.object({
				args: z.string().optional().describe(
					'Arguments to pass to ls. Examples: "-la src/", "-R --color=never commands/", "-1 *.ts". ' +
					'Defaults to listing the project root.'
				),
				cwd: z.string().optional().describe('Working directory. Defaults to project root.'),
			}).describe('List files and directories. Use to orient yourself, check directory contents, or verify paths.'),
		},
		cat: {
			description: 'Read file contents. Use for reading entire files or specific line ranges. For large files, prefer reading specific ranges with sed or use rg to find the relevant section first.',
			schema: z.object({
				args: z.string().describe(
					'Arguments to pass to cat. Typically just a file path. ' +
					'Examples: "src/index.ts", "-n src/index.ts" (with line numbers). ' +
					'For line ranges, use sed instead: sed -n "10,20p" file.ts'
				),
				cwd: z.string().optional().describe('Working directory. Defaults to project root.'),
			}).describe('Read file contents. Best for reading entire files or viewing file content with line numbers.'),
		},
		sed: {
			description: 'Stream editor for extracting or transforming text. Use for reading specific line ranges from files, or performing find-and-replace operations.',
			schema: z.object({
				args: z.string().describe(
					'Arguments to pass to sed. Examples: ' +
					'"-n \\"10,30p\\" src/index.ts" (print lines 10-30), ' +
					'"-n \\"1,5p\\" package.json" (first 5 lines), ' +
					'"s/oldName/newName/g src/config.ts" (find-and-replace)'
				),
				cwd: z.string().optional().describe('Working directory. Defaults to project root.'),
			}).describe('Stream editor for extracting line ranges or transforming text in files.'),
		},
		awk: {
			description: 'Pattern scanning and text processing. Use for extracting specific fields from structured output, summarizing data, or complex text transformations.',
			schema: z.object({
				args: z.string().describe(
					'Arguments to pass to awk. Examples: ' +
					'"\'{print $1}\' file.txt" (first column), ' +
					'"-F: \'{print $1, $3}\' /etc/passwd" (colon-delimited fields), ' +
					'"\'/pattern/ {print}\' file.txt" (lines matching pattern)'
				),
				cwd: z.string().optional().describe('Working directory. Defaults to project root.'),
			}).describe('Pattern scanning and text processing. Extract fields, summarize data, or perform complex text transformations.'),
		},
	}

	private get proc(): ChildProcess {
		return this.container.feature('proc') as unknown as ChildProcess
	}

	// -------------------------------------------------------------------------
	// Shell tool implementations
	// -------------------------------------------------------------------------

	/**
	 * Split an argument string the way a shell does: spaces separate, single
	 * and double quotes group, a backslash keeps the next character. Nothing
	 * else a shell does happens (no variables, globs, pipes), so the string
	 * cannot start a second command.
	 */
	private _splitArgs(text: string): string[] {
		const out: string[] = []
		let current = ''
		let has = false
		let quote: '"' | "'" | null = null
		for (let i = 0; i < text.length; i++) {
			const ch = text[i]!
			if (quote) {
				if (ch === quote) quote = null
				else if (ch === '\\' && quote === '"' && (text[i + 1] === '"' || text[i + 1] === '\\')) current += text[++i]
				else current += ch
			} else if (ch === '"' || ch === "'") {
				quote = ch
				has = true
			} else if (ch === '\\' && i + 1 < text.length) {
				current += text[++i]
				has = true
			} else if (/\s/.test(ch)) {
				if (has || current) out.push(current)
				current = ''
				has = false
			} else {
				current += ch
			}
		}
		if (has || current) out.push(current)
		return out
	}

	private async _exec(command: string, args: string, cwd?: string): Promise<string> {
		// stdin is closed: a tool that reads stdin when it gets no path (rg, cat, sed, awk) would wait forever.
		const result = await this.proc.spawnAndCapture(command, this._splitArgs(args || ''), {
			cwd: cwd ?? this.container.cwd,
			stdio: ['ignore', 'pipe', 'pipe'],
		} as any)

		if (result.exitCode !== 0) {
			const parts: string[] = []
			if (result.stdout?.trim()) parts.push(result.stdout.trim())
			if (result.stderr?.trim()) parts.push(`[stderr] ${result.stderr.trim()}`)
			// A program that is not installed writes nothing: say why there is no output.
			else if (result.error && !result.stdout?.trim()) parts.push(`[stderr] ${String(result.error?.message ?? result.error)}`)
			parts.push(`[exit code: ${result.exitCode}]`)
			return parts.join('\n')
		}

		return result.stdout || '(no output)'
	}

	/**
	 * Run ripgrep. Unless the caller sets its own column limit, lines longer
	 * than 500 characters are cut to a preview: one line of a JSONL or minified
	 * file can be megabytes.
	 * @param args - Raw rg arguments and an optional working directory
	 * @returns rg stdout, or stdout, stderr and the exit code on failure
	 *
	 * With no path rg searches the working directory.
	 *
	 * @example
	 * ```typescript
	 * const codingTools = container.feature('codingTools')
	 * await codingTools.rg({ args: '-n TODO src' })
	 * // => 'src/index.ts:2:// TODO: expand the fixture\n'
	 * await codingTools.rg({ args: '-n "expand the" src' })   // a quoted pattern is one argument
	 * // => 'src/index.ts:2:// TODO: expand the fixture\n'
	 * await codingTools.rg({ args: '-n nothinghere src' })
	 * // => '[exit code: 1]'   (rg exits 1 when nothing matches)
	 * ```
	 */
	async rg(args: { args: string; cwd?: string }): Promise<string> {
		const hasColumnLimit = /(^|\s)(-M\s*\d|--max-columns(=|\s))/.test(args.args)
		const flags = hasColumnLimit ? args.args : `--max-columns=500 --max-columns-preview ${args.args}`
		return this._exec('rg', flags, args.cwd)
	}

	/**
	 * Run `ls`. With no args it lists the working directory.
	 * @param args - Optional raw ls arguments and an optional working directory
	 * @returns ls stdout, or stdout, stderr and the exit code on failure
	 *
	 * @example
	 * ```typescript
	 * const codingTools = container.feature('codingTools')
	 * await codingTools.ls({})                          // => 'README.md\nconfig\ndata.json\npackage.json\nsrc\n'
	 * await codingTools.ls({ args: '-1', cwd: 'src' })  // => 'index.ts\n'
	 * ```
	 */
	async ls(args: { args?: string; cwd?: string }): Promise<string> {
		return this._exec('ls', args.args || '', args.cwd)
	}

	/**
	 * Run `cat` to read a file. Pass `-n` for line numbers.
	 * @param args - Raw cat arguments (a file path) and an optional working directory
	 * @returns The file text, or stderr and the exit code when the file cannot be read
	 *
	 * @example
	 * ```typescript
	 * const codingTools = container.feature('codingTools')
	 * await codingTools.cat({ args: '-n src/index.ts' })
	 * // => '     1\texport const hello = () => "world"\n     2\t// TODO: expand the fixture\n'
	 * ```
	 */
	async cat(args: { args: string; cwd?: string }): Promise<string> {
		return this._exec('cat', args.args, args.cwd)
	}

	/**
	 * Run `sed`. Most useful to print a line range. Quote a script that holds a space.
	 * @param args - Raw sed arguments and an optional working directory
	 * @returns sed stdout, or stderr and the exit code on failure
	 *
	 * @example
	 * ```typescript
	 * const codingTools = container.feature('codingTools')
	 * await codingTools.sed({ args: '-n 2,2p src/index.ts' })
	 * // => '// TODO: expand the fixture\n'
	 * ```
	 */
	async sed(args: { args: string; cwd?: string }): Promise<string> {
		return this._exec('sed', args.args, args.cwd)
	}

	/**
	 * Run `awk`. Put the awk program in single quotes.
	 * @param args - Raw awk arguments and an optional working directory
	 * @returns awk stdout, or stderr and the exit code on failure
	 *
	 * @example
	 * ```typescript
	 * const codingTools = container.feature('codingTools')
	 * await codingTools.awk({ args: "'{print $2}' src/index.ts" })
	 * // => 'const\nTODO:\n'   (second word of each line)
	 * ```
	 */
	async awk(args: { args: string; cwd?: string }): Promise<string> {
		return this._exec('awk', args.args, args.cwd)
	}

	override setupToolsConsumer(consumer: Helper) {
		if (typeof (consumer as any).addSystemPromptExtension === 'function') {
			(consumer as any).addSystemPromptExtension('codingTools', SYSTEM_PROMPT_EXTENSION)
		}
	}
}

// ─── System Prompt Extension ──────────────────────────────────────────────────

const SYSTEM_PROMPT_EXTENSION = [
	'## Shell Tools',
	'',
	'You have direct access to standard Unix tools. These are your primary read/search/explore tools:',
	'',
	'**`rg` (ripgrep) — your most important tool.** Use it before guessing where anything is.',
	'- `rg -n "pattern" --type ts` — search TypeScript files with line numbers',
	'- `rg -C 3 "pattern"` — show 3 lines of context around matches',
	'- `rg -l "pattern"` — list only filenames that match',
	'- `rg "TODO|FIXME" --type ts --count` — count matches per file',
	'',
	'**`cat` — read files.** Use `cat -n` for line numbers. For large files, use `sed -n "10,30p"` to read a range.',
	'',
	'**`ls` — orient yourself.** `ls -la src/` for details, `ls -R` for recursive listing.',
	'',
	'**`sed` — extract line ranges.** `sed -n "50,80p" file.ts` reads lines 50-80.',
	'',
	'**`awk` — structured text processing.** Extract columns, summarize, transform.',
	'',
	'**Workflow:** `rg` to find → `cat -n` to read → `editFile` to change → `runCommand` to verify.',
].join('\n')

export default CodingTools
