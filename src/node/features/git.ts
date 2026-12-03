import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema } from '../../schemas/base.js'
import { State } from '../../state.js';
import { Feature } from '../feature.js'

type LsFilesOptions = {
    cached?: boolean;
    deleted?: boolean;
    modified?: boolean;
    others?: boolean;
    ignored?: boolean;
    status?: boolean;
    includeIgnored?: boolean;
    exclude?: string | string[];
    baseDir?: string;
}

const GitStateSchema = FeatureStateSchema.extend({
    /** Absolute path to the Git repository root directory */
    repoRoot: z.string().optional().describe('Absolute path to the Git repository root directory'),
})

type GitState = z.infer<typeof GitStateSchema>

/**
 * The Git feature provides utilities for interacting with Git repositories.
 * 
 * This feature allows you to check repository status, list files, get branch information,
 * and access Git metadata for projects within a Git repository.
 * 
 * @example
 * ```typescript
 * const git = container.feature('git')
 * 
 * if (git.isRepo) {
 *   console.log(`Current branch: ${git.branch}`)
 *   console.log(`Repository root: ${git.repoRoot}`)
 *   
 *   const allFiles = await git.lsFiles()
 *   const modifiedFiles = await git.lsFiles({ modified: true })
 * }
 * ```
 * 
 * @extends Feature
 */
export class Git extends Feature {
    static override shortcut = 'features.git' as const
    static override stability = 'core' as const
    static override category = 'dev-tools' as const
    static override stateSchema = GitStateSchema
    static override optionsSchema = FeatureOptionsSchema
    static { Feature.register(this, 'git') }
    override state: State<GitState> = new State()

    private _resolvedGitPath: string | null = null

    /** Resolve the git binary path, caching the result. */
    get gitPath(): string {
        if (this._resolvedGitPath) return this._resolvedGitPath
        this._resolvedGitPath = this.container.feature('os').whichCommand('git')
        return this._resolvedGitPath
    }

    /**
     * Lists files in the Git repository using git ls-files command.
     * 
     * This method provides a flexible interface to the git ls-files command,
     * allowing you to filter files by various criteria such as cached, deleted,
     * modified, untracked, and ignored files.
     * 
     * @param {LsFilesOptions} [options={}] - Options to control which files are listed
     * @param {boolean} [options.cached=false] - Show cached/staged files
     * @param {boolean} [options.deleted=false] - Show deleted files
     * @param {boolean} [options.modified=false] - Show modified files
     * @param {boolean} [options.others=false] - Show untracked files
     * @param {boolean} [options.ignored=false] - Show ignored files
     * @param {boolean} [options.status=false] - Show file status information
     * @param {boolean} [options.includeIgnored=false] - Include ignored files when showing others
     * @param {string | string[]} [options.exclude] - Patterns to exclude from results
     * @param {string} [options.baseDir=''] - Base directory to list files from
     * @returns {Promise<string[]>} Promise that resolves to an array of file paths
     * 
     * @example
     * ```typescript
     * // ls-files needs a repository — guard with isRepo when the cwd might not be one
     * if (git.isRepo) {
     *   // Get all tracked files
     *   const allFiles = await git.lsFiles()
     *
     *   // Get only modified files
     *   const modified = await git.lsFiles({ modified: true })
     *
     *   // Get untracked files excluding certain patterns
     *   const untracked = await git.lsFiles({
     *     others: true,
     *     exclude: ['*.log', 'node_modules']
     *   })
     *
     *   // Scope the listing to a subdirectory
     *   const srcFiles = await git.lsFiles({ baseDir: 'src' })
     * }
     * ```
     */
    async lsFiles(options: LsFilesOptions = {}): Promise<string[]> {
        const { 
            cached = false, 
            deleted = false, 
            modified = false, 
            others = false,
            ignored = false, 
            status = false, 
            baseDir = '',
            includeIgnored = false
        } = options || {}
        
        const exclude = Array.isArray(options.exclude) ? options.exclude : [options.exclude || ''].filter(v => v?.length)
        
        const flags = [
            cached ? '--cached' : '',
            deleted ? '--deleted' : '',
            modified ? '--modified' : '',
            others ? '--others' : '',
            ignored ? '--ignored' : '',
            status ? '-t' : '',
        ].filter(v => v?.length).flat()
        
        if (others && exclude.length) {
            flags.push(
                ...exclude.map((p:string) =>['--exclude', p]).flat()
            )
        }

        // --exclude-standard applies all .gitignore files (at every level),
        // .git/info/exclude, and the user's global excludes file — the union
        // a git user means by "ignored." Preferable to --exclude-from with a
        // single findUp'd .gitignore, which misses nested/global/info excludes.
        if (others && !includeIgnored) {
            flags.push('--exclude-standard')
        }
        
        
        return this.container.feature('proc').execSync(`${this.gitPath} ls-files ${baseDir} ${flags.join(' ')}`, { 
            cwd: this.repoRoot,
            maxBuffer: 1024 * 1024 * 100,
        }).trim().split(/\r?\n/)
    }

    /**
     * Gets the current Git branch name.
     * 
     * @returns {string | null} The current branch name, or null if not in a Git repository
     * 
     * @example
     * ```typescript
     * const currentBranch = git.branch
     * if (currentBranch) {
     *   console.log(`Currently on branch: ${currentBranch}`)
     * }
     * ```
     */
    get branch(): string | null {
        if(!this.isRepo) { return null }
        return this.container.feature('proc').execSync(`${this.gitPath} branch`).split(/\r?\n/).filter(line => line.startsWith('*')).map(line => line.replace('*', '').trim()).pop() ?? null
    }
    
    /**
     * Gets the current Git commit SHA hash.
     * 
     * @returns {string | null} The current commit SHA, or null if not in a Git repository
     * 
     * @example
     * ```typescript
     * const commitSha = git.sha
     * if (commitSha) {
     *   console.log(`Current commit: ${commitSha}`)
     * }
     * ```
     */
    get sha(): string | null {
        if(!this.isRepo) { return null }
        return this.container.feature('proc').execSync(`${this.gitPath} rev-parse HEAD`, { cwd: this.repoRoot })
    }
    
    /**
     * Checks if the current directory is within a Git repository.
     * 
     * @returns {boolean} True if currently in a Git repository, false otherwise
     * 
     * @example
     * ```typescript
     * if (git.isRepo) {
     *   console.log('This is a Git repository!')
     * } else {
     *   console.log('Not in a Git repository')
     * }
     * ```
     */
    get isRepo(): boolean {
        return !!this.repoRoot
    }
    
    /**
     * Checks if the current working directory is the root of the Git repository.
     * 
     * @returns {boolean} True if currently at the repository root, false otherwise
     * 
     * @example
     * ```typescript
     * if (git.isRepoRoot) {
     *   console.log('At the repository root')
     * } else {
     *   console.log('In a subdirectory of the repository')
     * }
     * ```
     */
    get isRepoRoot(): boolean {
        return this.repoRoot == this.container.cwd
    }
    
    /**
     * Gets the absolute path to the Git repository root directory.
     * 
     * This method caches the repository root path for performance. It searches upward
     * from the current directory to find the .git directory.
     * 
     * @returns {string | null} The absolute path to the repository root, or null if not in a Git repository
     * 
     * @example
     * ```typescript
     * const repoRoot = git.repoRoot
     * if (repoRoot) {
     *   console.log(`Repository root: ${repoRoot}`)
     * }
     * ```
     */
    get repoRoot(): string | null {
        if (this.state.has('repoRoot')) {
            return this.state.get('repoRoot') ?? null
        }

        const repoRoot = this.container.fs.findUp('.git')

        if(typeof repoRoot === 'string') {
            this.state.set('repoRoot', this.container.paths.dirname(repoRoot))
            return this.container.paths.dirname(repoRoot)
        }

        return null
    }

    /**
     * Gets the latest commits from the repository.
     *
     * Returns an array of commit objects containing the title (first line of commit message),
     * full message body, and author name for each commit.
     *
     * @param {number} [numberOfChanges=10] - The number of recent commits to return
     * @returns {Promise<Array<{ title: string, message: string, author: string }>>} Array of commit objects
     *
     * @example
     * ```typescript
     * const changes = await git.getLatestChanges(5)
     * for (const commit of changes) {
     *   console.log(`${commit.author}: ${commit.title}`)
     * }
     * ```
     */
    async getLatestChanges(numberOfChanges: number = 10): Promise<Array<{ title: string, message: string, author: string }>> {
        if (!this.isRepo) return []

        const separator = '---COMMIT---'
        const fieldSep = '---FIELD---'

        const output = this.container.feature('proc').execSync(
            `${this.gitPath} log -n ${numberOfChanges} --pretty=format:"%s${fieldSep}%b${fieldSep}%an${separator}"`,
            { cwd: this.repoRoot }
        )

        return output
            .split(separator)
            .filter((entry: string) => entry.trim().length > 0)
            .map((entry: string) => {
                const [title = '', message = '', author = ''] = entry.split(fieldSep).map((s: string) => s.trim())
                return { title, message, author }
            })
    }

    /**
     * Gets a lightweight commit log for one or more files.
     *
     * Returns the SHA and message for each commit that touched the given files,
     * without the per-commit overhead of resolving which specific files matched.
     * For richer per-file matching, see {@link getChangeHistoryForFiles}.
     *
     * @param {...string} files - File paths (absolute or relative to container.cwd)
     * @returns {Array<{ sha: string, message: string }>} Array of commits
     *
     * @example
     * ```typescript
     * const log = git.fileLog('package.json')
     * const multiFileLog = git.fileLog('src/index.ts', 'src/helper.ts')
     * for (const entry of log) {
     *   console.log(`${entry.sha.slice(0, 8)} ${entry.message}`)
     * }
     * ```
     */
    fileLog(...files: string[]): Array<{ sha: string, message: string }> {
        if (!this.isRepo || !files.length) return []

        const proc = this.container.feature('proc')
        const root = this.repoRoot!

        const resolved = files.map(p =>
            this.container.paths.resolve(p)
        )

        const separator = '---COMMIT---'
        const fieldSep = '---FIELD---'

        const output = proc.execSync(
            `${this.gitPath} log --pretty=format:"%H${fieldSep}%s${separator}" -- ${resolved.map(p => `"${p}"`).join(' ')}`,
            { cwd: root }
        )

        if (!output.trim()) return []

        return output
            .split(separator)
            .filter((entry: string) => entry.trim().length > 0)
            .map((entry: string) => {
                const [sha = '', message = ''] = entry.split(fieldSep).map((s: string) => s.trim())
                return { sha, message }
            })
    }

    /**
     * Gets the diff for a file between two refs.
     *
     * By default compares from the current HEAD to the given ref. You can
     * supply both `compareTo` and `compareFrom` to diff between any two commits,
     * branches, or tags.
     *
     * @param {string} file - File path (absolute or relative to container.cwd)
     * @param {string} compareTo - The target ref (commit SHA, branch, tag) to compare to
     * @param {string} [compareFrom] - The base ref to compare from (defaults to current HEAD)
     * @returns {string} The diff output, or an empty string if there are no changes
     *
     * @example
     * ```typescript
     * // Diff package.json between HEAD and a specific commit
     * const fromHead = git.diff('package.json', 'abc1234')
     *
     * // Diff between two branches
     * const betweenBranches = git.diff('src/index.ts', 'feature-branch', 'main')
     * ```
     */
    diff(file: string, compareTo: string, compareFrom?: string): string {
        if (!this.isRepo) return ''

        const proc = this.container.feature('proc')
        const root = this.repoRoot!
        const from = compareFrom ?? this.sha!
        const resolved = this.container.paths.resolve(file)

        return proc.execSync(
            `${this.gitPath} diff ${from} ${compareTo} -- "${resolved}"`,
            { cwd: root }
        ).trim()
    }

    /**
     * Pretty prints a unified diff string to the terminal using colors.
     *
     * Parses the diff output and applies color coding:
     * - File headers (`diff --git`, `---`, `+++`) are rendered bold
     * - Hunk headers (`@@ ... @@`) are rendered in cyan
     * - Added lines (`+`) are rendered in green
     * - Removed lines (`-`) are rendered in red
     * - Context lines are rendered dim
     *
     * Can be called with a raw diff string, or with the same arguments as
     * {@link diff} to fetch and display in one step.
     *
     * @param diffOrFile - A raw diff string, or a file path to pass to {@link diff}
     * @param compareTo - When diffOrFile is a file path, the target ref to compare to
     * @param compareFrom - When diffOrFile is a file path, the base ref to compare from
     * @returns The colorized diff string (also prints to stdout)
     *
     * @example
     * ```typescript
     * // Display a pre-fetched diff
     * const raw = git.diff('src/index.ts', 'main')
     * git.displayDiff(raw)
     *
     * // Fetch and display in one call
     * git.displayDiff('src/index.ts', 'abc1234')
     * ```
     */
    displayDiff(diffOrFile: string, compareTo?: string, compareFrom?: string): string {
        const raw = compareTo
            ? this.diff(diffOrFile, compareTo, compareFrom)
            : diffOrFile

        if (!raw.trim()) return ''

        const { colors } = this.container.feature('ui')

        const lines = raw.split(/\r?\n/)
        const colored = lines.map(line => {
            if (line.startsWith('diff --git') || line.startsWith('index ')) {
                return colors.bold(line)
            }
            if (line.startsWith('--- ') || line.startsWith('+++ ')) {
                return colors.bold(line)
            }
            if (line.startsWith('@@')) {
                return colors.cyan(line)
            }
            if (line.startsWith('+')) {
                return colors.green(line)
            }
            if (line.startsWith('-')) {
                return colors.red(line)
            }
            return colors.dim(line)
        })

        const output = colored.join('\n')
        console.log(output)
        return output
    }

    /**
     * Extracts a folder (or entire repo) from a remote GitHub repository without cloning.
     *
     * Downloads the repo as a tarball and extracts only the specified subfolder,
     * similar to how degit works. No .git history is included — just the files.
     *
     * Supports shorthand (`user/repo/path`), branch refs (`user/repo/path#branch`),
     * and full GitHub URLs (`https://github.com/user/repo/tree/branch/path`).
     *
     * @param {object} options
     * @param {string} options.source - Repository source in degit-style shorthand
     * @param {string} options.destination - Local path to extract files into
     * @param {string} [options.branch] - Branch, tag, or commit ref (overrides ref in source string)
     * @returns {Promise<{ files: string[], source: { user: string, repo: string, ref: string, subdir: string } }>}
     *
     * @example
     * ```typescript
     * // (no-run) downloads tarballs from GitHub — requires network access
     *
     * // Extract a subfolder
     * await git.extractFolder({ source: 'soederpop/luca/docs/examples', destination: './examples' })
     *
     * // Specific branch
     * await git.extractFolder({ source: 'sveltejs/template', destination: './my-app', branch: 'master' })
     *
     * // Full GitHub URL
     * await git.extractFolder({ source: 'https://github.com/soederpop/luca/tree/main/docs/examples', destination: './examples' })
     * ```
     */
    async extractFolder({ source, destination, branch }: { source: string, destination: string, branch?: string }) {
        const parsed = this._parseRemoteSource(source)
        if (branch) parsed.ref = branch

        const tarballUrl = `https://github.com/${parsed.user}/${parsed.repo}/archive/${parsed.ref}.tar.gz`
        const stamp = Date.now()
        const fs = this.container.feature('fs')
        const proc = this.container.feature('proc')
        const tmpBase = this.container.paths.resolve(this.container.feature('os').tmpdir, 'luca-degit')
        fs.ensureFolder(tmpBase)
        const tarPath = this.container.paths.resolve(tmpBase, `.degit-${stamp}.tar.gz`)
        const tmpExtract = this.container.paths.resolve(tmpBase, `.degit-extract-${stamp}`)
        const dest = destination.startsWith('/') ? destination : this.container.paths.resolve(destination)

        const dl = this.container.feature('downloader')

        await dl.download(tarballUrl, tarPath)

        // Extract everything, strip the root archive directory (e.g. repo-commitsha/)
        fs.ensureFolder(tmpExtract)
        const extractResult = await proc.execAndCapture(`tar xzf ${tarPath} -C ${tmpExtract} --strip-components=1`)
        if (extractResult.exitCode !== 0) {
            await fs.rmdir(tmpExtract)
            await fs.rm(tarPath)
            throw new Error(`Failed to extract tarball: ${extractResult.stderr}`)
        }

        // Copy the subfolder (or everything) to destination
        const sourceDir = parsed.subdir ? `${tmpExtract}/${parsed.subdir}` : tmpExtract
        if (fs.existsSync(dest)) await fs.rmdir(dest)
        fs.ensureFolder(dest)
        fs.copy(sourceDir, dest, { overwrite: true })

        // Cleanup temp files
        await fs.rm(tarPath)
        await fs.rmdir(tmpExtract)

        const files = fs.readdirSync(dest)
        return { files, source: parsed }
    }

    /** Parses degit-style source strings into components. */
    private _parseRemoteSource(input: string) {
        let ref = 'HEAD'
        let str = input.replace(/^https?:\/\//, '')

        // Handle github.com/user/repo/tree/branch/path URLs
        const treeMatch = str.match(/^github\.com\/([^/]+)\/([^/]+)\/tree\/([^/]+)(?:\/(.+))?$/)
        if (treeMatch) {
            return { user: treeMatch[1], repo: treeMatch[2], ref: treeMatch[3], subdir: treeMatch[4] || '' }
        }

        if (str.startsWith('github.com/')) str = str.replace('github.com/', '')
        if (str.includes('#')) {
            const parts = str.split('#')
            str = parts[0] ?? str
            ref = parts[1] ?? ref
        }

        const parts = str.split('/')
        return { user: parts[0] ?? '', repo: parts[1] ?? '', ref, subdir: parts.slice(2).join('/') }
    }

    /**
     * Gets the commit history for a set of files or glob patterns.
     *
     * Accepts absolute paths, relative paths (resolved from container.cwd),
     * or glob patterns. Returns commits that touched any of the matched files,
     * with each entry noting which of your queried files were in that commit.
     *
     * @param {...string} paths - File paths or glob patterns to get history for
     * @returns {Array<{ sha: string, message: string, longMessage: string, filesMatched: string[] }>}
     *
     * @example
     * ```typescript
     * const history = git.getChangeHistoryForFiles('src/container.ts', 'src/helper.ts')
     * const globHistory = git.getChangeHistoryForFiles('src/node/features/*.ts')
     * ```
     */
    getChangeHistoryForFiles(...paths: string[]): Array<{ sha: string, message: string, longMessage: string, filesMatched: string[] }> {
        if (!this.isRepo || !paths.length) return []

        const proc = this.container.feature('proc')
        const root = this.repoRoot!

        // resolve each path relative to cwd (globs stay as-is for git, but we resolve for matching)
        const resolved = paths.map(p =>
            this.container.paths.resolve(p)
        )

        const separator = '---COMMIT---'
        const fieldSep = '---FIELD---'

        const output = proc.execSync(
            `${this.gitPath} log --pretty=format:"%H${fieldSep}%s${fieldSep}%b${separator}" -- ${resolved.map(p => `"${p}"`).join(' ')}`,
            { cwd: root }
        )

        if (!output.trim()) return []

        const commits = output
            .split(separator)
            .filter((entry: string) => entry.trim().length > 0)
            .map((entry: string) => {
                const [sha = '', message = '', longMessage = ''] = entry.split(fieldSep).map((s: string) => s.trim())
                return { sha, message, longMessage }
            })

        // build matchers: Bun.Glob for patterns with wildcards, exact match otherwise
        const matchers = resolved.map(p => {
            const hasGlob = /[*?{}\[\]]/.test(p)
            return {
                original: p,
                match: hasGlob
                    ? (file: string) => new Bun.Glob(p).match(file)
                    : (file: string) => file === p,
            }
        })

        return commits.map(commit => {
            const changedFiles = proc.execSync(
                `${this.gitPath} diff-tree --no-commit-id --name-only -r ${commit.sha}`,
                { cwd: root }
            ).trim().split(/\r?\n/).filter(Boolean)

            const changedAbsolute = changedFiles.map(f => this.container.paths.resolve(root, f))

            const filesMatched = matchers
                .filter(m => changedAbsolute.some(f => m.match(f)))
                .map(m => m.original)

            return {
                sha: commit.sha,
                message: commit.message,
                longMessage: commit.longMessage,
                filesMatched,
            }
        })
    }

    // ── Async variants ──────────────────────────────────────────────────────
    // The methods above run git through execSync, so they block the event loop
    // until git exits. That includes lsFiles and getLatestChanges, which are
    // declared async but still block. A server in the same process cannot read
    // or send anything while they run. The variants below spawn git and await
    // it instead.
    //
    // The sync methods stay unchanged on purpose. Some callers depend on the
    // result being ready before any other event runs, for example the getters
    // and code that reads shared state right after the call. Move a caller to
    // an async variant only after checking that state it reads after the await
    // can safely change while git runs.

    /**
     * Runs git without blocking the event loop.
     *
     * Arguments go to git as an array, so nothing is split or shell-expanded.
     * Rejects when git exits non-zero, in the same cases where execSync throws.
     *
     * @param {string[]} args - Arguments for git
     * @param {{ cwd?: string }} [options] - cwd defaults to the repository root
     * @returns {Promise<string>} git's stdout, trimmed
     *
     * @example
     * ```typescript
     * await git.execAsync(['init']) // only so the example also runs in a folder that is not a repository yet
     * const status = await git.execAsync(['status', '--porcelain'])
     * console.log(status)
     * ```
     */
    async execAsync(args: string[], options: { cwd?: string } = {}): Promise<string> {
        const result = await this.container.feature('proc').spawnAndCapture(this.gitPath, args, {
            cwd: options.cwd ?? this.repoRoot ?? this.container.cwd,
        })
        if (result.exitCode !== 0 || result.error) {
            const detail = result.stderr.trim() || result.error?.message || ''
            throw new Error(`git ${args.join(' ')} failed with exit code ${result.exitCode}${detail ? `: ${detail}` : ''}`)
        }
        return result.stdout.trim()
    }

    /**
     * Async variant of {@link lsFiles}. Takes the same options.
     *
     * One difference: when git lists nothing, this returns `[]`. The sync
     * lsFiles returns `['']` in that case, so its `.length` is never 0.
     * Exclude patterns also reach git literally here, with no shell globbing.
     *
     * @param {LsFilesOptions} [options={}] - Same options as lsFiles
     * @returns {Promise<string[]>} Repository-relative file paths
     *
     * @example
     * ```typescript
     * await git.execAsync(['init']) // only so the example also runs in a folder that is not a repository yet
     * const modified = await git.lsFilesAsync({ modified: true })
     * const untracked = await git.lsFilesAsync({ others: true, exclude: ['tmp'] })
     * console.log(modified, untracked)
     * ```
     */
    async lsFilesAsync(options: LsFilesOptions = {}): Promise<string[]> {
        const {
            cached = false,
            deleted = false,
            modified = false,
            others = false,
            ignored = false,
            status = false,
            baseDir = '',
            includeIgnored = false,
        } = options || {}

        const exclude = Array.isArray(options.exclude) ? options.exclude : [options.exclude || ''].filter(v => v?.length)

        const args = ['ls-files']
        if (baseDir) args.push(baseDir)
        if (cached) args.push('--cached')
        if (deleted) args.push('--deleted')
        if (modified) args.push('--modified')
        if (others) args.push('--others')
        if (ignored) args.push('--ignored')
        if (status) args.push('-t')
        if (others) for (const pattern of exclude) args.push('--exclude', pattern)
        if (others && !includeIgnored) args.push('--exclude-standard')

        const output = await this.execAsync(args)
        return output ? output.split(/\r?\n/) : []
    }

    /**
     * Async variant of the {@link branch} getter.
     *
     * @returns {Promise<string | null>} The current branch name, or null outside a repository
     *
     * @example
     * ```typescript
     * const branch = await git.getBranch()
     * ```
     */
    async getBranch(): Promise<string | null> {
        if (!this.isRepo) return null
        const output = await this.execAsync(['branch'], { cwd: this.container.cwd })
        return output.split(/\r?\n/).filter(line => line.startsWith('*')).map(line => line.replace('*', '').trim()).pop() ?? null
    }

    /**
     * Async variant of the {@link sha} getter.
     *
     * @returns {Promise<string | null>} The HEAD commit SHA, or null outside a repository
     *
     * @example
     * ```typescript
     * const sha = await git.getSha()
     * ```
     */
    async getSha(): Promise<string | null> {
        if (!this.isRepo) return null
        return await this.execAsync(['rev-parse', 'HEAD'])
    }

    /**
     * Async variant of {@link getLatestChanges}.
     *
     * @param {number} [numberOfChanges=10] - How many recent commits to return
     * @returns {Promise<Array<{ title: string, message: string, author: string }>>} Recent commits
     *
     * @example
     * ```typescript
     * const changes = await git.getLatestChangesAsync(5)
     * ```
     */
    async getLatestChangesAsync(numberOfChanges: number = 10): Promise<Array<{ title: string, message: string, author: string }>> {
        if (!this.isRepo) return []

        const separator = '---COMMIT---'
        const fieldSep = '---FIELD---'
        const output = await this.execAsync(['log', '-n', String(numberOfChanges), `--pretty=format:%s${fieldSep}%b${fieldSep}%an${separator}`])

        return output
            .split(separator)
            .filter((entry: string) => entry.trim().length > 0)
            .map((entry: string) => {
                const [title = '', message = '', author = ''] = entry.split(fieldSep).map((s: string) => s.trim())
                return { title, message, author }
            })
    }

    /**
     * Async variant of {@link fileLog}.
     *
     * @param {...string} files - File paths, absolute or relative to container.cwd
     * @returns {Promise<Array<{ sha: string, message: string }>>} Commits that touched the files
     *
     * @example
     * ```typescript
     * const log = await git.fileLogAsync('package.json')
     * ```
     */
    async fileLogAsync(...files: string[]): Promise<Array<{ sha: string, message: string }>> {
        if (!this.isRepo || !files.length) return []

        const resolved = files.map(p => this.container.paths.resolve(p))
        const separator = '---COMMIT---'
        const fieldSep = '---FIELD---'
        const output = await this.execAsync(['log', `--pretty=format:%H${fieldSep}%s${separator}`, '--', ...resolved])

        if (!output) return []

        return output
            .split(separator)
            .filter((entry: string) => entry.trim().length > 0)
            .map((entry: string) => {
                const [sha = '', message = ''] = entry.split(fieldSep).map((s: string) => s.trim())
                return { sha, message }
            })
    }

    /**
     * Async variant of {@link diff}.
     *
     * @param {string} file - File path, absolute or relative to container.cwd
     * @param {string} compareTo - The target ref
     * @param {string} [compareFrom] - The base ref, HEAD by default
     * @returns {Promise<string>} The diff, or an empty string when nothing changed
     *
     * @example
     * ```typescript
     * const changes = await git.diffAsync('package.json', 'abc1234')
     * ```
     */
    async diffAsync(file: string, compareTo: string, compareFrom?: string): Promise<string> {
        if (!this.isRepo) return ''

        const from = compareFrom ?? (await this.getSha())!
        const resolved = this.container.paths.resolve(file)
        return await this.execAsync(['diff', from, compareTo, '--', resolved])
    }

    /**
     * Async variant of {@link getChangeHistoryForFiles}.
     *
     * The sync version runs one blocking git call per commit. This one runs
     * them one at a time without blocking, so a long history no longer
     * freezes the process.
     *
     * @param {...string} paths - File paths or glob patterns
     * @returns {Promise<Array<{ sha: string, message: string, longMessage: string, filesMatched: string[] }>>} Matching commits
     *
     * @example
     * ```typescript
     * const history = await git.getChangeHistoryForFilesAsync('src/node/features/*.ts')
     * ```
     */
    async getChangeHistoryForFilesAsync(...paths: string[]): Promise<Array<{ sha: string, message: string, longMessage: string, filesMatched: string[] }>> {
        if (!this.isRepo || !paths.length) return []

        const root = this.repoRoot!
        const resolved = paths.map(p => this.container.paths.resolve(p))
        const separator = '---COMMIT---'
        const fieldSep = '---FIELD---'
        const output = await this.execAsync(['log', `--pretty=format:%H${fieldSep}%s${fieldSep}%b${separator}`, '--', ...resolved])

        if (!output) return []

        const commits = output
            .split(separator)
            .filter((entry: string) => entry.trim().length > 0)
            .map((entry: string) => {
                const [sha = '', message = '', longMessage = ''] = entry.split(fieldSep).map((s: string) => s.trim())
                return { sha, message, longMessage }
            })

        const matchers = resolved.map(p => {
            const hasGlob = /[*?{}\[\]]/.test(p)
            return {
                original: p,
                match: hasGlob
                    ? (file: string) => new Bun.Glob(p).match(file)
                    : (file: string) => file === p,
            }
        })

        const results: Array<{ sha: string, message: string, longMessage: string, filesMatched: string[] }> = []
        for (const commit of commits) {
            const changed = await this.execAsync(['diff-tree', '--no-commit-id', '--name-only', '-r', commit.sha])
            const changedAbsolute = changed.split(/\r?\n/).filter(Boolean).map(f => this.container.paths.resolve(root, f))
            const filesMatched = matchers
                .filter(m => changedAbsolute.some(f => m.match(f)))
                .map(m => m.original)
            results.push({ ...commit, filesMatched })
        }
        return results
    }
}

export default Git