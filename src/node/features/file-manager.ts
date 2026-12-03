import { z } from 'zod'
import { FeatureEventsSchema, FeatureStateSchema, FeatureOptionsSchema } from '../../schemas/base.js'
import { State } from "../../state.js";
import { Feature } from "../feature.js";
import { parse, relative, join as pathJoin } from "path";
import { statSync, readFileSync, existsSync, readdirSync, lstatSync } from "fs";
import micromatch from "micromatch";
import { castArray } from "lodash-es";
import chokidar from "chokidar";
import type { FSWatcher } from "chokidar";

type File = {
  absolutePath: string;
  relativePath: string;
  relativeDirname: string;
  dirname: string;
  name: string;
  extension: string;
  size: number;
  modifiedAt: Date;
  createdAt: Date;
};

export const FileManagerStateSchema = FeatureStateSchema.extend({
  /** Whether the file manager has completed its initial scan */
  started: z.boolean().optional().describe('Whether the file manager has completed its initial scan'),
  /** Whether the file manager is currently scanning files */
  starting: z.boolean().optional().describe('Whether the file manager is currently scanning files'),
  /** Whether the file watcher is actively monitoring for changes */
  watching: z.boolean().optional().describe('Whether the file watcher is actively monitoring for changes'),
  /** Whether the initial scan failed */
  failed: z.boolean().optional().describe('Whether the initial file scan failed'),
})

export const FileManagerOptionsSchema = FeatureOptionsSchema.extend({
  /** Glob patterns to exclude from file scanning */
  exclude: z.union([z.string(), z.array(z.string())]).optional().describe('Glob patterns to exclude from file scanning'),
})

export const FileManagerEventsSchema = FeatureEventsSchema.extend({
  'file:change': z.tuple([
    z.object({
      type: z.enum(['add', 'change', 'delete']).describe('The type of file change'),
      path: z.string().describe('Absolute path to the changed file'),
    }).describe('File change event payload'),
  ]).describe('Emitted when a watched file is added, changed, or deleted'),
}).describe('FileManager events')

export type FileManagerState = z.infer<typeof FileManagerStateSchema>
export type FileManagerOptions = z.infer<typeof FileManagerOptionsSchema>

/**
 * The FileManager feature creates a database-like, in-memory index of all of the files in
 * the project, provides metadata about these files, and can watch for changes to them.
 * Think of it as a fast, queryable snapshot of your file tree — useful for code analysis
 * tools, documentation generators, or any script that needs to reason about project
 * structure.
 *
 * After `start()` completes, every file is indexed under its project-relative path (its
 * "file ID"). The scan skips common build/dependency folders (node_modules, dist, out) by
 * default; pass `exclude` patterns to skip more. In a git repo the index is also cached on
 * disk keyed by the current commit SHA and directory mtimes, so repeat scans of a clean
 * repo are nearly instant.
 *
 * Each indexed file carries metadata: `relativePath`, `absolutePath`, `name`, `extension`
 * (with leading dot, e.g. `.ts`), `dirname`, `relativeDirname`, `size`, `modifiedAt`,
 * and `createdAt`.
 *
 * @example
 * ```typescript
 * const fm = container.feature('fileManager')
 * await fm.start()
 * console.log('Scan complete:', fm.isStarted)
 * console.log('Total files indexed:', fm.fileIds.length)
 *
 * // Glob matching returns relative paths...
 * const tsFiles = fm.match('**' + '/*.ts')
 * console.log('TypeScript files:', tsFiles.length)
 *
 * // ...or full metadata objects
 * for (const f of fm.matchFiles('package.json')) {
 *   console.log(f?.relativePath, f?.extension, f?.size)
 * }
 *
 * // Understand the project at a glance
 * console.log('Extensions:', fm.uniqueExtensions.join(', ')) // e.g. .ts, .md, .json
 * console.log('Directories:', fm.directoryIds.length)
 * ```
*/
export class FileManager<
  T extends FileManagerState = FileManagerState,
  K extends FileManagerOptions = FileManagerOptions
> extends Feature<T, K> {

  static override shortcut = 'features.fileManager' as const
  static override stability = 'core' as const
  static override category = 'filesystem' as const
  static override stateSchema = FileManagerStateSchema
  static override optionsSchema = FileManagerOptionsSchema
  static override eventsSchema = FileManagerEventsSchema
  static { Feature.register(this, 'fileManager') }
  
  files: State<Record<string, File>> = new State<Record<string, File>>({
    initialState: {},
  });

  /** Returns an array of all relative file paths indexed by the file manager. */
  get fileIds(): string[] {
    return Array.from(this.files.keys());
  }

  /** Returns an array of all file metadata objects indexed by the file manager. */
  get fileObjects(): File[] {
    return Array.from(this.files.values());
  }

  /** 
   * Matches the file IDs against the pattern(s) provided
   * @param {string | string[]} patterns - The patterns to match against the file IDs
   * @returns {string[]} The file IDs that match the patterns
  *
  * Call `start()` first: before the scan the index is empty and this returns `[]`. The IDs are
  * paths relative to the cwd.
  *
  * @example
  * ```typescript
  * const fm = container.feature('fileManager')
  * await fm.start()
  * fm.match('src/**\/*.ts')      // => ['src/index.ts']
  * fm.match(['*.json', '*.md']) // => ['package.json', 'README.md']
  * ```
  */
  match(patterns: string | string[]): string[] {
    return micromatch(this.files.keys(), patterns);
  }

  /** 
   * Matches the file IDs against the pattern(s) provided and returns the file objects for each.
   * 
   * @param {string | string[]} patterns - The patterns to match against the file IDs
   * @returns {File[]} The file objects that match the patterns
  *
  * @example
  * ```typescript
  * const fm = container.feature('fileManager')
  * await fm.start()
  * const [pkg] = fm.matchFiles('package.json')
  * // pkg => { relativePath: 'package.json', absolutePath: '/project/package.json', name: 'package',
  * //          extension: '.json', dirname: '/project', relativeDirname: '', size: 3,
  * //          modifiedAt: Date, createdAt: Date }
  * ```
  */
  matchFiles(patterns: string | string[]): (File | undefined)[] {
    const fileIds = this.match(Array.isArray(patterns) ? patterns : [patterns]);
    return fileIds.map((fileId) => this.files.get(fileId));
  }

  /** 
   * Returns the directory IDs for all of the files in the project.
  */
  get directoryIds(): string[] {
    return Array.from(
      new Set(
        this.files
          .values()
          .map((file) => this.container.paths.relative(file.dirname))
          .filter(v => v.length)
      )
    );
  }

  /** Returns an array of unique file extensions found across all indexed files. */
  get uniqueExtensions(): string[] {
    return Array.from(
      new Set(
        this.files.values().map((file) => file.extension)
      )
    );
  }

  /** Whether the file manager has completed its initial scan. */
  get isStarted(): boolean {
    return !!this.state.get("started");
  }

  /** Whether the file manager is currently performing its initial scan. */
  get isStarting(): boolean {
    return !!this.state.get("starting");
  }

  /** Whether the file watcher is actively monitoring for changes. */
  get isWatching(): boolean {
    return !!this.state.get("watching");
  }

  /** Returns the list of directories currently being watched. */
  get watchedPaths(): string[] {
    return (this.state.get("watchedPaths") as string[] | undefined) || [];
  }

  /** 
   * Starts the file manager and scans the files in the project.
   * @param {object} [options={}] - Options for the file manager
   * @param {string | string[]} [options.exclude] - The patterns to exclude from the scan
   * @returns {Promise<FileManager>} The file manager instance
  *
  * It does not throw when the scan fails: check `fm.state.get('failed')`. node_modules, dist and out
  * are always skipped.
  *
  * @example
  * ```typescript
  * const fm = await container.feature('fileManager').start({ exclude: ['coverage'] })
  * fm.isStarted      // => true
  * fm.fileIds.length // number of files in the index
  * // start() returns the same instance and scans only once. Later calls are no-ops.
  * ```
  */
  async start(options: { exclude?: string | string[] } = {}): Promise<this> {
    if (this.isStarted) {
      return this;
    }

    if (this.isStarting) {
      await this.waitFor("started");
      return this;
    } else {
      this.state.set("starting", true);
    }

    try {
      const loaded = await this.loadFromCache();
      if (!loaded) {
        await this.scanFiles(options);
        await this.writeToCache();
      }
    } catch (error) {
      console.error(error);
      this.state.set("failed", true);
    } finally {
      this.state.set("started", true);
      this.state.set("starting", false);
    }

    return this;
  }

  /**
   * Attempts to load the file index from disk cache.
   * Only uses cache when in a clean git repo (sha hasn't changed, no dirty files).
   * @returns true if cache was loaded successfully, false otherwise
   */
  /**
   * Reads the current git SHA by reading .git/HEAD directly,
   * avoiding the ~19ms cost of shelling out to `git rev-parse HEAD`.
   */
  private readGitShaFast(): string | null {
    try {
      const { git } = this.container;
      if (!git.isRepo) return null;

      const gitDir = pathJoin(git.repoRoot!, '.git');
      const head = readFileSync(pathJoin(gitDir, 'HEAD'), 'utf8').trim();

      // Detached HEAD — already a sha
      if (!head.startsWith('ref: ')) return head;

      // Resolve the ref
      const refPath = pathJoin(gitDir, head.slice(5));
      if (existsSync(refPath)) {
        return readFileSync(refPath, 'utf8').trim();
      }

      // Packed refs fallback
      const packedRefsPath = pathJoin(gitDir, 'packed-refs');
      if (existsSync(packedRefsPath)) {
        const ref = head.slice(5);
        const packed = readFileSync(packedRefsPath, 'utf8');
        const match = packed.match(new RegExp(`^([0-9a-f]{40}) ${ref}`, 'm'));
        if (match) return match[1] ?? null;
      }

      return null;
    } catch {
      return null;
    }
  }

  private async loadFromCache(): Promise<boolean> {
    try {
      const sha = this.readGitShaFast();
      if (!sha) return false;

      const cache = this.container.feature('diskCache') as any;
      const cacheKey = `file-index:${sha}`;

      if (!(await cache.has(cacheKey))) return false;

      const cached = await cache.get(cacheKey, true) as { dirs: Record<string, number>, files: Record<string, any> };
      if (!cached?.files || !cached?.dirs) return false;

      // Check if any directory mtime has changed — catches new/deleted/renamed files
      for (const [dir, cachedMtimeMs] of Object.entries(cached.dirs)) {
        try {
          const current = statSync(dir).mtimeMs;
          if (current !== cachedMtimeMs) return false;
        } catch {
          // Directory no longer exists
          return false;
        }
      }

      for (const [relativePath, file] of Object.entries(cached.files)) {
        this.files.set(relativePath, {
          ...file as File,
          modifiedAt: new Date((file as any).modifiedAt),
          createdAt: new Date((file as any).createdAt),
        });
      }

      return true;
    } catch {
      return false;
    }
  }

  /**
   * Writes the current file index to disk cache, keyed by git sha.
   * Stores directory mtimes alongside file data so the cache can be
   * invalidated when files are added/removed without a new commit.
   */
  private async writeToCache(): Promise<void> {
    try {
      const sha = this.readGitShaFast();
      if (!sha) return;

      const cache = this.container.feature('diskCache') as any;
      const cacheKey = `file-index:${sha}`;

      // Collect unique directories and their mtimes
      const dirs: Record<string, number> = {};
      const files: Record<string, any> = {};

      for (const [key, file] of this.files.entries()) {
        files[key] = file;
        if (!dirs[file.dirname]) {
          try {
            dirs[file.dirname] = statSync(file.dirname).mtimeMs;
          } catch {}
        }
      }

      await cache.set(cacheKey, { dirs, files });
    } catch {
      // Cache write failure is non-fatal
    }
  }

  /** 
   * Scans the files in the project and updates the file manager state.
   * @param {object} [options={}] - Options for the file manager
   * @param {string | string[]} [options.exclude] - The patterns to exclude from the scan
   * @returns {Promise<FileManager>} The file manager instance
  *
  * `start()` calls this for you. Call it directly only to scan again; it skips the on-disk cache.
  * Outside a git repo it walks the cwd with the same excludes, and the IDs are relative to the cwd there too.
  *
  * @example
  * ```typescript
  * const fm = await container.feature('fileManager').start()
  * // Later, after files were added on disk, scan again (start() will not rescan)
  * await fm.scanFiles()
  * fm.fileIds.includes('src/index.ts') // => true in a git repo
  * ```
  */
  async scanFiles(options: { exclude?: string | string[] } = {}): Promise<this> {
    const { cwd, git, fs } = this.container;

    const fileIds: string[] = [];

    if (!Array.isArray(options.exclude)) {
      options.exclude = [options.exclude!].filter((v) => v?.length);
    }

    const { exclude = ["dist", "node_modules", "out"] } = options;

    exclude.push(...castArray(this.options.exclude!).filter((v) => v?.length));

    exclude.push("node_modules");
    exclude.push("out");
    exclude.push("dist");

    if (git.isRepo) {
      const repoRoot = git.repoRoot;
      const cwdRelative = repoRoot ? relative(repoRoot, cwd) : '';
      const baseDir = cwdRelative || '';

      // Async variants so a big repo scan does not freeze the event loop. They
      // return [] for an empty listing, so no '' file id slips in.
      const [deletedList, tracked, untracked] = await Promise.all([
        git.lsFilesAsync({ deleted: true, baseDir }),
        git.lsFilesAsync({ baseDir }),
        git.lsFilesAsync({ others: true, includeIgnored: true, exclude, baseDir }),
      ])
      const deleted = new Set(deletedList)
      fileIds.push(...tracked.filter((id: string) => !deleted.has(id)))
      fileIds.push(...untracked.filter((id: string) => !deleted.has(id)))

      // git ls-files returns paths relative to repo root; make them relative to cwd
      if (cwdRelative) {
        const prefix = cwdRelative + '/';
        for (let i = 0; i < fileIds.length; i++) {
          if (fileIds[i]!.startsWith(prefix)) {
            fileIds[i] = fileIds[i]!.slice(prefix.length);
          }
        }
      }

      // git ls-files doesn't traverse symlinked directories — walk them via fs
      // to pick up their contents. fs.walk now follows symlinks natively.
      try {
        const topEntries = readdirSync(cwd, { withFileTypes: true });
        for (const entry of topEntries) {
          if (entry.isSymbolicLink()) {
            const fullPath = pathJoin(cwd, entry.name);
            try {
              const target = statSync(fullPath);
              if (target.isDirectory()) {
                const walked = await fs.walkAsync(fullPath, { exclude });
                for (const absFile of walked.files) {
                  fileIds.push(relative(cwd, absFile));
                }
              }
            } catch {}
          }
        }
      } catch {}
    } else {
      // fs.walkAsync follows symlinks, so non-git repos get symlink support for free
      // Same rules as in a git repo: the excludes apply and the IDs are relative to the cwd.
      await fs.walkAsync(cwd, { exclude, relative: true }).then(({ files } : { files: string[] }) => fileIds.push(...files));
    }

    fileIds.forEach((relativePath) => {
      const absolutePath = this.container.paths.resolve(relativePath);
      const { name, ext, dir } = parse(absolutePath);

      let size = 0
      let modifiedAt = new Date(0)
      let createdAt = new Date(0)

      try {
        const stats = statSync(absolutePath);
        size = stats.size;
        modifiedAt = stats.mtime;
        createdAt = stats.birthtime;
      } catch (error) {
      }

      this.files.set(relativePath, {
        dirname: dir,
        absolutePath,
        relativePath,
	relativeDirname: this.container.paths.relative(dir),
        name,
        extension: ext,
        size,
        modifiedAt,
        createdAt,
      });
    });

    return this;
  }

  watcher: FSWatcher | null = null;

  /**
   * Excludes that always apply to the watcher. `.git` and `node_modules` match at any
   * depth; `dist`, `out` and `build` match only at the project root.
   */
  static defaultWatchExcludes = ["**/.git/**", "**/node_modules/**", "dist/**", "out/**", "build/**"];

  private _watchExcludes: string[] = [];
  private _watchExcludeMatchers: Array<(path: string) => boolean> = [];

  /** Returns the directories and files currently being watched by chokidar. */
  get watchedFiles(): Record<string, string[]> {
    return this.watcher?.getWatched() || {};
  }

  /** The exclude patterns the watcher applies: the defaults plus every pattern passed to `watch()`. */
  get watchExcludes(): string[] {
    return [...this._watchExcludes];
  }

  /**
   * Whether the watcher ignores this path. Relative patterns match the path relative
   * to the container cwd; absolute patterns match the absolute path.
   *
   * @param {string} path - Absolute path, or a path relative to the container cwd
   * @returns {boolean} True when an exclude pattern matches the path
   *
   * Returns false for every path until `watch()` has been called, because the exclude patterns are loaded there.
   *
   * @example
   * ```typescript
   * const fm = container.feature('fileManager')
   * await fm.watch({ paths: ['src'], exclude: ['src/tmp/**'] })
   * fm.isWatchExcluded('src/tmp/a.txt')          // => true
   * fm.isWatchExcluded('node_modules/x/index.js') // => true (a default exclude)
   * fm.isWatchExcluded('src/index.ts')           // => false
   * await fm.stopWatching()
   * ```
   */
  isWatchExcluded(path: string): boolean {
    const absolute = this.container.paths.resolve(path).replace(/\\/g, "/");
    return this._watchExcludeMatchers.some((matches) => matches(absolute));
  }

  /** Adds exclude patterns to the shared watcher. Returns only the patterns that were new. */
  private _addWatchExcludes(patterns: string[]): string[] {
    const cwd = this.container.cwd.replace(/\\/g, "/");
    const added = patterns
      .map((pattern) => pattern.replace(/\\/g, "/").replace(/^\.\//, ""))
      .filter((pattern) => pattern.length && !this._watchExcludes.includes(pattern));

    for (const pattern of [...new Set(added)]) {
      this._watchExcludes.push(pattern);
      const isMatch = micromatch.matcher(pattern, { dot: true });

      if (pattern.startsWith("/")) {
        this._watchExcludeMatchers.push((absolute) => isMatch(absolute));
      } else if (pattern.startsWith("**/")) {
        // Depth-free patterns also apply to watched paths outside the cwd.
        this._watchExcludeMatchers.push((absolute) => isMatch(absolute) || isMatch(relativeTo(cwd, absolute)));
      } else {
        this._watchExcludeMatchers.push((absolute) => {
          const rel = relativeTo(cwd, absolute);
          return !rel.startsWith("../") && isMatch(rel);
        });
      }
    }

    return added;
  }

  /**
   * Watches directories for file changes. Can be called multiple times to add
   * more directories to an existing watcher. Tracks all watched paths in state.
   *
   * When called without `paths`, watches the project's `directoryIds` (default behavior).
   * When called with `paths`, watches only those specific directories/globs.
   * Subsequent calls add to the existing watcher — they never replace what's already watched.
   *
   * There is one watcher per fileManager, so excludes are shared: patterns from every
   * call, plus the `exclude` option, apply to all watched paths. Relative patterns are
   * relative to the container cwd (`tmp/**` skips `<cwd>/tmp`). Start a pattern
   * with a globstar segment to match at any depth, or use an absolute pattern. The defaults are in
   * `FileManager.defaultWatchExcludes`.
   *
   * @param {object} [options={}] - Options for the file manager
   * @param {string | string[]} [options.paths] - Specific directories or globs to watch. Defaults to project directoryIds.
   * @param {string | string[]} [options.exclude] - The patterns to exclude from the watch
   * @returns {Promise<void>}
  *
  * Events arrive as `file:change` with `{ type, path }`. `isWatching` turns true a moment after this resolves,
  * when the first scan of the watched folders is done.
  *
  * @example
  * ```typescript
  * const fm = container.feature('fileManager')
  * fm.on('file:change', ({ type, path }) => {
  *   // type is 'add' | 'change' | 'delete'. path is ABSOLUTE.
  *   console.log(type, path)
  * })
  * await fm.watch({ paths: ['src'], exclude: ['src/tmp/**'] })
  * fm.watchedPaths // => ['/project/src']
  * // The watcher keeps the process alive. Stop it when you are done.
  * await fm.stopWatching()
  * ```
  */
  async watch(options: { paths?: string | string[]; exclude?: string | string[] } = {}): Promise<void> {
    const pathsToWatch = castArray(options.paths || this.directoryIds.map(id => this.container.paths.resolve(id)))
      .map(p => this.container.paths.resolve(p));

    const exclude = castArray(options.exclude || []).filter((v) => v?.length);

    // If already watching, add the new excludes and paths to the shared watcher
    if (this.watcher) {
      const added = this._addWatchExcludes(exclude);
      if (added.length) {
        // The ignore check also runs when chokidar emits, so this stops events at
        // once. Directories it already descended into keep their OS handles until
        // the watcher restarts.
        this.watcher.unwatch(added.map((pattern) => pattern.startsWith("/") || pattern.startsWith("**/") ? pattern : this.container.paths.resolve(pattern)));
      }

      const currentPaths: string[] = (this.state.get("watchedPaths") as string[] | undefined) || [];
      const newPaths = pathsToWatch.filter(p => !currentPaths.includes(p));

      if (newPaths.length) {
        this.watcher.add(newPaths);
        this.state.set("watchedPaths", [...currentPaths, ...newPaths] as any);
      }

      return;
    }

    this._addWatchExcludes([
      ...FileManager.defaultWatchExcludes,
      ...castArray(this.options.exclude || []).filter((v) => v?.length),
      ...exclude,
    ]);

    const watcher = chokidar.watch(pathsToWatch, {
      ignoreInitial: true,
      persistent: true,
      // chokidar passes absolute paths; a function lets later watch() calls add excludes.
      ignored: (path: string) => this.isWatchExcluded(path),
    });

    watcher
      .on("add", (path) => {
        if (this.isWatchExcluded(path)) return;
        this.updateFile(path);
        this.emit("file:change", {
          type: "add",
          path,
        });
      })
      .on("change", (path) => {
        if (this.isWatchExcluded(path)) return;
        this.updateFile(path);
        this.emit("file:change", {
          type: "change",
          path,
        });
      })
      .on("unlink", (path) => {
        if (this.isWatchExcluded(path)) return;
        this.removeFile(path);
        this.emit("file:change", {
          type: "delete",
          path,
        });
      });

    watcher.on("ready", () => {
      this.state.set("watching", true);
    });

    // Set now, not on ready, so a watch() call before ready adds to this list.
    this.state.set("watchedPaths", pathsToWatch as any);
    this.watcher = watcher;
  }

  /**
   * Stops the file watcher and forgets the watched paths and exclude patterns. Safe to call when
   * nothing is being watched. `file:change` listeners stay attached.
   *
   * @returns {Promise<void>}
   *
   * @example
   * ```typescript
   * const fm = container.feature('fileManager')
   * await fm.watch({ paths: ['src'] })
   * await fm.stopWatching()
   * fm.isWatching   // => false
   * fm.watchedPaths // => []
   * ```
   */
  async stopWatching(): Promise<void> {
    // Check the watcher, not `watching`: that flag is only set once chokidar is ready.
    if (!this.watcher) {
      return;
    }

    this.watcher.close();
    this.state.set("watching", false);
    this.state.set("watchedPaths", [] as any);
    this.watcher = null;
    this._watchExcludes = [];
    this._watchExcludeMatchers = [];
  }

  /**
   * Adds one file to the index, or refreshes its size and timestamps. The watcher calls this for you.
   * The `path` you pass becomes the file ID as-is, so pass a path relative to the cwd to match the
   * IDs that `start()` creates. A file that no longer exists is removed from the index.
   *
   * @param {string} path - The file path, relative to the container cwd
   * @returns {Promise<void>}
   *
   * @example
   * ```typescript
   * const fm = await container.feature('fileManager').start()
   * container.feature('fs').writeFile('src/new.ts', 'export {}')
   * await fm.updateFile('src/new.ts')
   * fm.files.get('src/new.ts')?.size // => 9
   * ```
   */
  async updateFile(path: string): Promise<void> {
    const absolutePath = this.container.paths.resolve(path);
    const { name, ext, dir } = parse(absolutePath);
    // The watcher reports absolute paths. The index is keyed by the path relative to the cwd,
    // so a changed file must update its own entry, not add a second one.
    path = this.container.paths.relative(absolutePath);

    try {
      const stats = statSync(absolutePath);
      this.files.set(path, {
        dirname: dir,
        relativeDirname: this.container.paths.relative(dir),
        absolutePath,
        relativePath: path,
        name,
        extension: ext,
        size: stats.size,
        modifiedAt: stats.mtime,
        createdAt: stats.birthtime,
      });
    } catch (err: any) {
      // File may have been moved or deleted by an event handler — remove from index gracefully
      if (err.code === 'ENOENT') {
        this.files.delete(path);
      } else {
        throw err;
      }
    }
  }

  /**
   * Removes one file from the index. It does not delete the file on disk.
   *
   * @param {string} path - The file ID to drop (the same string used as the key in `files`)
   * @returns {Promise<void>}
   *
   * @example
   * ```typescript
   * const fm = await container.feature('fileManager').start()
   * await fm.removeFile('README.md')
   * fm.files.has('README.md') // => false (the file is still on disk)
   * ```
   */
  async removeFile(path: string): Promise<void> {
    this.files.delete(this.container.paths.relative(this.container.paths.resolve(path)));
  }
}

export default FileManager
/** Forward-slash path of `absolute` relative to `cwd`. */
function relativeTo(cwd: string, absolute: string): string {
  return relative(cwd, absolute).replace(/\\/g, "/");
}
