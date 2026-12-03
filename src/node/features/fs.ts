import { Feature } from "../feature.js";
import { FeatureStateSchema, FeatureOptionsSchema } from '../../schemas/base.js'
import {
  mkdirSync,
  writeFileSync,
  appendFileSync,
  readdirSync,
  statSync,
  readFileSync,
  cpSync,
  renameSync,
  lstatSync,
  realpathSync,
  symlinkSync,
  unlinkSync as nodeUnlinkSync,

  rmSync as nodeRmSync,
  type Stats,
} from "fs";
import { join, resolve, dirname, relative } from "path";
import { readFile, stat, lstat, realpath, unlink, mkdir, writeFile, appendFile, readdir, cp, rename, rm as nodeRm, open } from "fs/promises";
import { native as rimraf } from 'rimraf'
import micromatch from 'micromatch'

type WalkOptions = {
  directories?: boolean;
  files?: boolean;
  exclude?: string | string[];
  include?: string | string[];
  /** When true, returned paths are relative to `baseDir` instead of absolute. */
  relative?: boolean;
};

type GlobOptions = {
  /** Directory to scan from. Defaults to the container's cwd; relative values resolve against it. */
  cwd?: string;
  /** Glob patterns to exclude; slash-free patterns match any path segment (e.g. 'node_modules', '*.test.ts'). */
  exclude?: string | string[];
  /** When true, returned paths are absolute. Default false (paths relative to cwd). */
  absolute?: boolean;
  /** Match dotfiles. Default false. */
  dot?: boolean;
  /** Only return files, not directories. Default true. */
  onlyFiles?: boolean;
  /** Follow symlinked directories while scanning. Default false. */
  followSymlinks?: boolean;
};

/**
 * Checks whether a path matches any of the given glob-like patterns.
 * Delegates to micromatch for correct glob semantics (**, *, {}, etc.).
 */
function matchesPattern(filePath: string, patterns: string[]): boolean {
  return micromatch.isMatch(filePath, patterns, { dot: true })
}

/**
 * Walk-specific pattern matching with gitignore-ish semantics: a pattern with
 * no '/' matches the entry's basename at any depth (`'*.ts'` finds nested
 * files, `'node_modules'` prunes nested copies), while a pattern containing
 * '/' keeps plain relative-path matching against the walk root.
 */
function matchesWalkPattern(relativePath: string, entryName: string, patterns: string[]): boolean {
  if (!patterns.length) return false
  if (matchesPattern(relativePath, patterns)) return true
  const basenamePatterns = patterns.filter(p => !p.includes('/'))
  return basenamePatterns.length > 0 && matchesPattern(entryName, basenamePatterns)
}

/**
 * Exclude matching for glob results, mirroring walk's gitignore-ish semantics:
 * a slash-free pattern matches any path segment at any depth ('node_modules'
 * drops node_modules/pkg/index.ts, '*.test.ts' drops nested test files), while
 * a pattern containing '/' matches against the whole cwd-relative path.
 */
function matchesGlobExclude(relativePath: string, patterns: string[]): boolean {
  if (!patterns.length) return false
  if (matchesPattern(relativePath, patterns)) return true
  const basenamePatterns = patterns.filter(p => !p.includes('/'))
  if (!basenamePatterns.length) return false
  const expanded = basenamePatterns.flatMap(p => [`**/${p}`, `**/${p}/**`])
  return matchesPattern(relativePath, expanded)
}

/** Sync: check if a symlink target is a directory */
function lstatFollowIsDir(fullPath: string): boolean {
  try { return statSync(fullPath).isDirectory() } catch { return false }
}

/** Async: check if a symlink target is a directory */
async function lstatFollowIsDirAsync(fullPath: string): Promise<boolean> {
  try { return (await stat(fullPath)).isDirectory() } catch { return false }
}

/**
 * The FS feature provides methods for interacting with the file system, relative to the
 * container's cwd.
 *
 * @extends Feature
 *
 * @example
 * ```typescript
 * const fs = container.feature('fs')
 * const content = fs.readFile('package.json')
 * const exists = fs.exists('tsconfig.json')
 * await fs.writeFileAsync('output.txt', 'Hello World')
 * fs.writeFile('sync-output.txt', 'Hello Sync')
 * fs.copy('src', 'backup/src')
 * ```
 */
export class FS extends Feature {
  static override shortcut = "features.fs" as const
  static override stability = 'core' as const
  static override category = 'filesystem' as const
  static override stateSchema = FeatureStateSchema
  static override optionsSchema = FeatureOptionsSchema
  static { Feature.register(this, 'fs') }

  // ---------------------------------------------------------------------------
  // Read
  // ---------------------------------------------------------------------------

  /**
   * Synchronously reads a file and returns its contents as a string.
   *
   * **Binary files: pass `null` as the encoding to get a raw Buffer.** The default
   * encoding is utf-8, which silently corrupts binary content (images, zips, PDFs,
   * compiled binaries) — invalid byte sequences are replaced and the data cannot be
   * round-tripped. `fs.readFile('image.png')` returns garbage;
   * `fs.readFile('image.png', null)` returns the real bytes.
   *
   * @param {string} path - The file path relative to the container's working directory
   * @param {BufferEncoding | null} [encoding='utf-8'] - The encoding to use. Pass null to get a raw Buffer (required for binary files).
   * @returns {string | Buffer} The file contents as a string (default) or Buffer if encoding is null
   * @throws {Error} Throws an error if the file doesn't exist or cannot be read
   *
   * @example
   * ```typescript
   * const content = fs.readFile('README.md')          // string (utf-8)
   * fs.writeFile('logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]))
   * const buffer = fs.readFile('logo.png', null)      // Buffer — safe for binary data
   * ```
   */
  readFile(path: string, encoding?: BufferEncoding | null): string | Buffer {
    const filePath = this.container.paths.resolve(path);
    if (encoding === null) {
      return readFileSync(filePath)
    }
    return readFileSync(filePath, encoding ?? 'utf-8')
  }

  /**
   * Synchronously reads a file and returns its contents as a string.
   * added this method because AI Assistants are understandly confused by this deviation from 2000's era node style
   * @alias readFile
   *
   * @example
   * ```typescript
   * const text = fs.readFileSync('README.md') // same as fs.readFile: a utf-8 string
   * ```
   */
  readFileSync(path: string, encoding?: BufferEncoding | null): string | Buffer {
    return this.readFile(path,encoding)
  }
  

  /**
   * Asynchronously reads a file and returns its contents as a string.
   *
   * @param {string} path - The file path relative to the container's working directory
   * @param {BufferEncoding | null} [encoding='utf-8'] - The encoding to use. Pass null to get a raw Buffer.
   * @returns {Promise<string | Buffer>} A promise that resolves to the file contents as a string (default) or Buffer
   * @throws {Error} Throws an error if the file doesn't exist or cannot be read
   *
   * @example
   * ```typescript
   * const content = await fs.readFileAsync('README.md')
   * const buffer = await fs.readFileAsync('data.json', null) // pass null for a raw Buffer
   * ```
   */
  async readFileAsync(path: string, encoding?: BufferEncoding | null): Promise<string | Buffer> {
    const filePath = this.container.paths.resolve(path);
    if (encoding === null) {
      return await readFile(filePath)
    }
    return await readFile(filePath, encoding ?? 'utf-8')
  }

  /**
   * Asynchronously reads just the first line of a file without loading the whole
   * file into memory. Reads in chunks until a newline is found or `maxBytes` is
   * reached, so it is safe to call on very large files (e.g. multi-megabyte JSONL
   * logs where only the header line is needed).
   *
   * @param {string} path - The file path relative to the container's working directory
   * @param {number} [maxBytes=262144] - Maximum number of bytes to scan for a newline before giving up and returning what was read
   * @returns {Promise<string>} The first line of the file (without the trailing newline)
   * @throws {Error} Throws an error if the file doesn't exist or cannot be read
   *
   * @example
   * ```typescript
   * await fs.writeFileAsync('log.jsonl', '{"type":"meta"}\n{"type":"event"}\n')
   * const header = await fs.readFirstLineAsync('log.jsonl')
   * // header => '{"type":"meta"}'
   * ```
   */
  async readFirstLineAsync(path: string, maxBytes: number = 262144): Promise<string> {
    const filePath = this.container.paths.resolve(path)
    const handle = await open(filePath, 'r')
    try {
      const chunkSize = 16384
      const chunks: Buffer[] = []
      let position = 0
      while (position < maxBytes) {
        const buffer = Buffer.alloc(Math.min(chunkSize, maxBytes - position))
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
        if (bytesRead === 0) break
        const chunk = buffer.subarray(0, bytesRead)
        const newlineIndex = chunk.indexOf(0x0a)
        if (newlineIndex !== -1) {
          chunks.push(chunk.subarray(0, newlineIndex))
          break
        }
        chunks.push(chunk)
        position += bytesRead
      }
      return Buffer.concat(chunks).toString('utf-8').replace(/\r$/, '')
    } finally {
      await handle.close()
    }
  }

  /**
   * Synchronously reads and parses a JSON file.
   *
   * @param {string} path - The path to the JSON file
   * @returns {any} The parsed JSON content
   * @throws {Error} Throws an error if the file doesn't exist, cannot be read, or contains invalid JSON
   *
   * @example
   * ```typescript
   * const pkg = fs.readJson('package.json')
   * console.log(pkg.version)
   * ```
   */
  readJson(path: string): any {
    return JSON.parse(this.readFile(path) as string)
  }
  
  /**
    * Read and parse a JSON file synchronously
    * @alias readJson
   *
   * @example
   * ```typescript
   * const pkg = fs.readJsonSync('package.json') // same as fs.readJson: the parsed object
   * ```
   */
  readJsonSync(path: string): any {
    return this.readJson(path)
  }

  /**
   * Asynchronously reads and parses a JSON file.
   *
   * @param {string} path - The path to the JSON file
   * @returns {Promise<any>} A promise that resolves to the parsed JSON content
   * @throws {Error} Throws an error if the file doesn't exist, cannot be read, or contains invalid JSON
   *
   * @example
   * ```typescript
   * const pkg = await fs.readJsonAsync('package.json')
   * console.log(pkg.version)
   * ```
   */
  async readJsonAsync(path: string): Promise<any> {
    const content = await this.readFileAsync(path)
    return JSON.parse(content as string)
  }

  /**
   * Synchronously reads the contents of a directory.
   *
   * @param {string} path - The directory path relative to the container's working directory
   * @returns {string[]} An array of file and directory names
   * @throws {Error} Throws an error if the directory doesn't exist or cannot be read
   *
   * @example
   * ```typescript
   * const entries = fs.readdirSync('src')
   * console.log(entries) // ['index.ts', 'utils.ts', 'components']
   * ```
   */
  readdirSync(path: string): string[] {
    return readdirSync(this.container.paths.resolve(path))
  }

  /**
   * Asynchronously reads the contents of a directory.
   *
   * @param {string} path - The directory path relative to the container's working directory
   * @returns {Promise<string[]>} A promise that resolves to an array of file and directory names
   * @throws {Error} Throws an error if the directory doesn't exist or cannot be read
   *
   * @example
   * ```typescript
   * const entries = await fs.readdir('src')
   * console.log(entries) // ['index.ts', 'utils.ts', 'components']
   * ```
   */
  async readdir(path: string): Promise<string[]> {
    return await readdir(this.container.paths.resolve(path))
  }

  /**
   * Asynchronously reads the contents of a directory.
   * @alias readdir
   *
   * @example
   * ```typescript
   * const names = await fs.readdirAsync('src') // => ['index.ts'] (names, not paths)
   * ```
   */
  async readdirAsync(path: string): Promise<string[]> {
    return this.readdir(path)
  }

  /**
   * Asynchronously reads the contents of a directory (camelCase spelling).
   * @alias readdir
   *
   * @example
   * ```typescript
   * const names = await fs.readDir('src') // => ['index.ts'] (names, not paths)
   * ```
   */
  async readDir(path: string): Promise<string[]> {
    return this.readdir(path)
  }

  /**
   * Synchronously reads the contents of a directory (camelCase spelling).
   * @alias readdirSync
   *
   * @example
   * ```typescript
   * const names = fs.readDirSync('src') // => ['index.ts'] (names, not paths)
   * ```
   */
  readDirSync(path: string): string[] {
    return this.readdirSync(path)
  }

  // ---------------------------------------------------------------------------
  // Write
  // ---------------------------------------------------------------------------

  /**
   * Synchronously writes content to a file.
   *
   * @param {string} path - The file path where content should be written
   * @param {Buffer | string} content - The content to write to the file
   * @param {object} [options] - Write options
   * @param {number} [options.mode] - Permission bits for a newly created file (e.g. 0o600 for secrets). An existing file keeps its mode.
   * @throws {Error} Throws an error if the file cannot be written
   *
   * @example
   * ```typescript
   * fs.writeFile('output.txt', 'Hello World')
   * fs.writeFile('data.bin', Buffer.from([1, 2, 3, 4]))
   * fs.writeFile('token.json', '{}', { mode: 0o600 })
   * ```
   */
  writeFile(path: string, content: Buffer | string, options?: { mode?: number }): void {
    writeFileSync(this.container.paths.resolve(path), content, options?.mode === undefined ? undefined : { mode: options.mode })
  }

  /**
   * Synchronously writes content to a file (node's name).
   * @alias writeFile
   *
   * @example
   * ```typescript
   * fs.writeFileSync('output.txt', 'Hello World') // same as fs.writeFile. The parent folder must exist.
   * ```
   */
  writeFileSync(path: string, content: Buffer | string, options?: { mode?: number }): void {
    this.writeFile(path, content, options)
  }

  /**
   * Asynchronously writes content to a file.
   *
   * @param {string} path - The file path where content should be written
   * @param {Buffer | string} content - The content to write to the file
   * @returns {Promise<void>} A promise that resolves when the file is written
   * @throws {Error} Throws an error if the file cannot be written
   *
   * @example
   * ```typescript
   * await fs.writeFileAsync('output.txt', 'Hello World')
   * await fs.writeFileAsync('data.bin', Buffer.from([1, 2, 3, 4]))
   * ```
   */
  async writeFileAsync(path: string, content: Buffer | string) {
    return writeFile(this.container.paths.resolve(path), content)
  }

  /**
   * Synchronously writes an object to a file as JSON.
   *
   * @param {string} path - The file path where the JSON should be written
   * @param {any} data - The data to serialize as JSON
   * @param {number} [indent=2] - The number of spaces to use for indentation
   * @throws {Error} Throws an error if the file cannot be written
   *
   * @example
   * ```typescript
   * fs.writeJson('config.json', { version: '1.0.0', debug: false })
   *
   * // Round trip: write an object, read it back
   * fs.writeJson('shop.json', { name: 'Bicycle Shop', open: true })
   * const shop = fs.readJson('shop.json') // => { name: 'Bicycle Shop', open: true }
   * ```
   */
  writeJson(path: string, data: any, indent: number = 2): void {
    this.writeFile(path, JSON.stringify(data, null, indent) + '\n')
  }

  /**
   * Synchronously writes an object to a file as JSON.
   * @alias writeJson
   *
   * @example
   * ```typescript
   * fs.writeJsonSync('config.json', { version: '1.0.0' }) // same as fs.writeJson
   * ```
   */
  writeJsonSync(path: string, data: any, indent: number = 2): void {
    this.writeJson(path, data, indent)
  }

  /**
   * Asynchronously writes an object to a file as JSON.
   *
   * @param {string} path - The file path where the JSON should be written
   * @param {any} data - The data to serialize as JSON
   * @param {number} [indent=2] - The number of spaces to use for indentation
   * @returns {Promise<void>} A promise that resolves when the file is written
   * @throws {Error} Throws an error if the file cannot be written
   *
   * @example
   * ```typescript
   * await fs.writeJsonAsync('config.json', { version: '1.0.0', debug: false })
   * ```
   */
  async writeJsonAsync(path: string, data: any, indent: number = 2) {
    return this.writeFileAsync(path, JSON.stringify(data, null, indent) + '\n')
  }

  /**
   * Synchronously appends content to a file.
   *
   * @param {string} path - The file path to append to
   * @param {Buffer | string} content - The content to append
   *
   * @example
   * ```typescript
   * fs.appendFile('log.txt', 'New line\n')
   * ```
   */
  appendFile(path: string, content: Buffer | string): void {
    appendFileSync(this.container.paths.resolve(path), content)
  }

  /**
   * Synchronously appends content to a file (node's name).
   * @alias appendFile
   *
   * @example
   * ```typescript
   * fs.appendFileSync('log.txt', 'New line\n') // same as fs.appendFile. Creates the file if it is missing.
   * ```
   */
  appendFileSync(path: string, content: Buffer | string): void {
    this.appendFile(path, content)
  }

  /**
   * Asynchronously appends content to a file.
   *
   * @param {string} path - The file path to append to
   * @param {Buffer | string} content - The content to append
   * @returns {Promise<void>} A promise that resolves when the content is appended
   *
   * @example
   * ```typescript
   * await fs.appendFileAsync('log.txt', 'New line\n')
   * ```
   */
  async appendFileAsync(path: string, content: Buffer | string) {
    return appendFile(this.container.paths.resolve(path), content)
  }

  // ---------------------------------------------------------------------------
  // Ensure (create if missing)
  // ---------------------------------------------------------------------------

  /**
   * Synchronously ensures a file exists with the specified content, creating directories as needed.
   *
   * @param {string} path - The file path where the file should be created
   * @param {string} content - The content to write to the file
   * @param {boolean} [overwrite=false] - Whether to overwrite the file if it already exists
   * @returns {string} The resolved file path
   * @throws {Error} Throws an error if the file cannot be created or written
   *
   * @example
   * ```typescript
   * fs.ensureFile('logs/app.log', '', false)
   * ```
   */
  ensureFile(path: string, content: string, overwrite = false): string {
    path = this.container.paths.resolve(path);

    if (this.exists(path) && !overwrite) {
      return path;
    }

    const { dir } = this.container.paths.parse(path);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, content);
    return path;
  }

  /**
   * Asynchronously ensures a file exists with the specified content, creating directories as needed.
   *
   * @param {string} path - The file path where the file should be created
   * @param {string} content - The content to write to the file
   * @param {boolean} [overwrite=false] - Whether to overwrite the file if it already exists
   * @returns {Promise<string>} A promise that resolves to the absolute file path
   * @throws {Error} Throws an error if the file cannot be created or written
   *
   * @example
   * ```typescript
   * await fs.ensureFileAsync('config/settings.json', '{}', true)
   * ```
   */
  async ensureFileAsync(path: string, content: string, overwrite = false): Promise<string> {
    path = this.container.paths.resolve(path);

    if (this.exists(path) && !overwrite) {
      return path;
    }

    const { dir } = this.container.paths.parse(path);
    await mkdir(dir, { recursive: true });
    await writeFile(path, content);
    return path;
  }

  /**
   * Synchronously ensures a directory exists, creating parent directories as needed.
   *
   * @param {string} path - The directory path to create
   * @returns {string} The resolved directory path
   * @throws {Error} Throws an error if the directory cannot be created
   *
   * @example
   * ```typescript
   * fs.ensureFolder('logs/debug')
   * ```
   */
  ensureFolder(path: string): string {
    mkdirSync(this.container.paths.resolve(path), { recursive: true });
    return this.container.paths.resolve(path);
  }

  /**
   * Asynchronously ensures a directory exists, creating parent directories as needed.
   *
   * @param {string} path - The directory path to create
   * @returns {Promise<string>} A promise that resolves to the resolved directory path
   * @throws {Error} Throws an error if the directory cannot be created
   *
   * @example
   * ```typescript
   * await fs.ensureFolderAsync('logs/debug')
   * ```
   */
  async ensureFolderAsync(path: string): Promise<string> {
    const resolved = this.container.paths.resolve(path);
    await mkdir(resolved, { recursive: true });
    return resolved;
  }

  /**
   * Alias for ensureFolder. Synchronously creates a directory and all parent directories.
   *
   * @param {string} folder - The directory path to create
   * @returns {string} The resolved directory path
   *
   * @example
   * ```typescript
   * fs.mkdirp('deep/nested/path')
   * ```
   */
  mkdirp(folder: string): string {
    return this.ensureFolder(folder)
  }

  /**
   * Synchronously creates a directory, including parent directories — always recursive.
   * Node-style options are accepted and ignored (`recursive` is always on).
   * @alias ensureFolder
   *
   * @param {string} path - The directory path to create
   * @param {object} [_options] - Accepted for node compatibility; creation is always recursive
   * @returns {string} The resolved directory path
   *
   * @example
   * ```typescript
   * fs.mkdir('logs/debug')
   * ```
   */
  mkdir(path: string, _options: { recursive?: boolean } = {}): string {
    return this.ensureFolder(path)
  }

  /**
   * Synchronously creates a directory, including parent directories — always recursive.
   * @alias ensureFolder
   *
   * @example
   * ```typescript
   * const dir = fs.mkdirSync('logs/debug') // => absolute path. Creates parents, no error if it exists.
   * ```
   */
  mkdirSync(path: string, _options: { recursive?: boolean } = {}): string {
    return this.ensureFolder(path)
  }

  /**
   * Asynchronously creates a directory, including parent directories — always recursive.
   * @alias ensureFolderAsync
   *
   * @example
   * ```typescript
   * const dir = await fs.mkdirAsync('logs/debug') // => absolute path. Creates parents, no error if it exists.
   * ```
   */
  async mkdirAsync(path: string, _options: { recursive?: boolean } = {}): Promise<string> {
    return this.ensureFolderAsync(path)
  }

  /**
   * Synchronously ensures a directory exists (fs-extra's name).
   * @alias ensureFolder
   *
   * @example
   * ```typescript
   * const dir = fs.ensureDir('logs/debug') // => absolute path of the folder
   * ```
   */
  ensureDir(path: string): string {
    return this.ensureFolder(path)
  }

  /**
   * Asynchronously ensures a directory exists (fs-extra's name).
   * @alias ensureFolderAsync
   *
   * @example
   * ```typescript
   * const dir = await fs.ensureDirAsync('logs/debug') // => absolute path of the folder
   * ```
   */
  async ensureDirAsync(path: string): Promise<string> {
    return this.ensureFolderAsync(path)
  }

  // ---------------------------------------------------------------------------
  // Existence & stat
  // ---------------------------------------------------------------------------

  /**
   * Synchronously checks if a file or directory exists.
   *
   * NOTE: this stats *through* symlinks, so a dangling symlink (one whose
   * target is missing) reports `false` — and then `symlink()` at the same
   * path throws EEXIST. Symlink-aware callers should use {@link linkExists},
   * which is lstat-based and returns `true` for dangling links.
   *
   * @param {string} path - The path to check for existence
   * @returns {boolean} True if the path exists, false otherwise
   *
   * @example
   * ```typescript
   * if (fs.exists('config.json')) {
   *   console.log('Config file exists!')
   * }
   * ```
   */
  exists(path: string): boolean {
    const filePath = this.container.paths.resolve(path);
    try {
      statSync(filePath);
      return true;
    } catch (error) {
      return false;
    }
  }

  /**
   * Alias for exists. Synchronously checks if a file or directory exists.
   *
   * @param {string} path - The path to check for existence
   * @returns {boolean} True if the path exists, false otherwise
   *
   * @example
   * ```typescript
   * if (fs.existsSync('config.json')) {
   *   console.log('Config file exists!')
   * }
   * ```
   */
  existsSync(path: string): boolean {
    return this.exists(path)
  }

  /**
   * Asynchronously checks if a file or directory exists.
   *
   * @param {string} path - The path to check for existence
   * @returns {Promise<boolean>} A promise that resolves to true if the path exists, false otherwise
   *
   * @example
   * ```typescript
   * if (await fs.existsAsync('config.json')) {
   *   console.log('Config file exists!')
   * }
   * ```
   */
  async existsAsync(path: string): Promise<boolean> {
    const filePath = this.container.paths.resolve(path);
    return stat(filePath).then(() => true).catch(() => false)
  }

  /**
   * Asynchronously checks if a path exists (fs-extra's name).
   * @alias existsAsync
   *
   * @example
   * ```typescript
   * const found = await fs.pathExists('package.json') // => true
   * ```
   */
  async pathExists(path: string): Promise<boolean> {
    return this.existsAsync(path)
  }

  /**
   * Synchronously checks if a path exists (fs-extra's name).
   * @alias exists
   *
   * @example
   * ```typescript
   * const found = fs.pathExistsSync('missing.txt') // => false
   * ```
   */
  pathExistsSync(path: string): boolean {
    return this.exists(path)
  }

  /**
   * Synchronously checks whether anything exists at a path *without following
   * symlinks* (lstat-based, fs-extra style). Unlike {@link exists} — which
   * stats through links and reports `false` for a dangling symlink — this
   * returns `true` for a symlink whose target is missing, so it is the right
   * check before creating or replacing a link.
   *
   * @param {string} path - The path to check
   * @returns {boolean} True if a file, directory, or symlink (dangling or not) exists at the path
   *
   * @example
   * ```typescript
   * fs.symlink('missing-target.txt', 'dangling-link')
   * fs.exists('dangling-link')     // false — stats through to the missing target
   * fs.linkExists('dangling-link') // true — the link entry itself is there
   * ```
   */
  linkExists(path: string): boolean {
    const filePath = this.container.paths.resolve(path);
    try {
      lstatSync(filePath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Asynchronously checks whether anything exists at a path *without following
   * symlinks* (lstat-based). The async counterpart of {@link linkExists}:
   * returns `true` for dangling symlinks that {@link existsAsync} reports as
   * missing.
   *
   * @param {string} path - The path to check
   * @returns {Promise<boolean>} Resolves true if a file, directory, or symlink (dangling or not) exists at the path
   *
   * @example
   * ```typescript
   * fs.symlink('missing-target.txt', 'dangling-link')
   * await fs.linkExistsAsync('dangling-link') // true
   * ```
   */
  async linkExistsAsync(path: string): Promise<boolean> {
    const filePath = this.container.paths.resolve(path);
    return lstat(filePath).then(() => true).catch(() => false)
  }

  /**
   * Checks if a path is a symbolic link.
   *
   * @param {string} path - The path to check
   * @returns {boolean} True if the path is a symlink
   *
   * @example
   * ```typescript
   * fs.symlink('README.md', 'readme-link')
   * fs.isSymlink('readme-link') // => true
   * fs.isSymlink('README.md')   // => false
   * fs.isSymlink('missing.txt') // => false (never throws)
   * ```
   */
  isSymlink(path: string): boolean {
    const filePath = this.container.paths.resolve(path);
    try { return lstatSync(filePath).isSymbolicLink() } catch { return false }
  }

  /**
   * Resolves a symlink to its real path. Returns the resolved path as-is if not a symlink.
   *
   * @param {string} path - The path to resolve
   * @returns {string} The real path after resolving all symlinks
   *
   * Synchronous. Throws ENOENT when the path (or a link's target) does not exist.
   *
   * @example
   * ```typescript
   * fs.symlink('README.md', 'readme-link')
   * const real = fs.realpath('readme-link') // => absolute path that ends in 'README.md'
   * ```
   */
  realpath(path: string): string {
    const filePath = this.container.paths.resolve(path);
    return realpathSync(filePath)
  }

  /**
   * Creates a symbolic link at `linkPath` pointing at `target`. Parent directories
   * of the link are created as needed. Throws if `linkPath` already exists — use
   * {@link ensureSymlink} for the idempotent version.
   *
   * @param {string} target - The path the link should point at
   * @param {string} linkPath - Where to create the link
   *
   * @example
   * ```typescript
   * fs.symlink('/abs/path/to/skills/react-ink', 'plugin/skills/react-ink')
   * fs.isSymlink('plugin/skills/react-ink') // => true
   * ```
   */
  symlink(target: string, linkPath: string): void {
    const resolvedTarget = this.container.paths.resolve(target)
    const resolvedLink = this.container.paths.resolve(linkPath)
    mkdirSync(dirname(resolvedLink), { recursive: true })
    symlinkSync(resolvedTarget, resolvedLink, this.isDirectory(resolvedTarget) ? 'dir' : 'file')
  }

  /**
   * Creates a symbolic link, replacing any existing link at `linkPath`. Idempotent:
   * a link already pointing at `target` is left alone, a link pointing somewhere else
   * (or a dangling one) is repointed. Returns false when `linkPath` exists as a real
   * file or directory, since replacing real content is never implied by "ensure".
   *
   * @param {string} target - The path the link should point at
   * @param {string} linkPath - Where the link should live
   * @returns {boolean} True if the link exists and points at target when this returns
   *
   * @example
   * ```typescript
   * fs.ensureSymlink('/skills/react-ink', 'plugin/skills/react-ink') // => true (created)
   * fs.ensureSymlink('/skills/react-ink', 'plugin/skills/react-ink') // => true (already correct)
   * ```
   */
  ensureSymlink(target: string, linkPath: string): boolean {
    const resolvedTarget = this.container.paths.resolve(target)
    const resolvedLink = this.container.paths.resolve(linkPath)

    if (this.isSymlink(resolvedLink)) {
      // A correct link is a no-op; a stale or dangling one gets repointed.
      let current: string | undefined
      try { current = realpathSync(resolvedLink) } catch { current = undefined }
      let wanted = resolvedTarget
      try { wanted = realpathSync(resolvedTarget) } catch { /* target may not exist yet */ }
      if (current && current === wanted) return true
      nodeUnlinkSync(resolvedLink)
    } else if (this.exists(resolvedLink)) {
      return false
    }

    this.symlink(resolvedTarget, resolvedLink)
    return true
  }

  /**
   * Synchronously returns the stat object for a file or directory.
   *
   * @param {string} path - The path to stat
   * @returns {import('fs').Stats} The Stats object with size, timestamps, and type checks
   * @throws {Error} Throws an error if the path doesn't exist
   *
   * @example
   * ```typescript
   * const info = fs.stat('package.json')
   * console.log(info.size, info.mtime)
   * ```
   */
  stat(path: string): Stats {
    return statSync(this.container.paths.resolve(path))
  }

  /**
   * Synchronously returns the stat object for a file or directory (node's name).
   * @alias stat
   *
   * @example
   * ```typescript
   * const info = fs.statSync('package.json') // same as fs.stat: info.size, info.mtime, info.isDirectory()
   * ```
   */
  statSync(path: string): Stats {
    return this.stat(path)
  }

  /**
   * Asynchronously returns the stat object for a file or directory.
   *
   * @param {string} path - The path to stat
   * @returns {Promise<import('fs').Stats>} A promise that resolves to the Stats object
   * @throws {Error} Throws an error if the path doesn't exist
   *
   * @example
   * ```typescript
   * const info = await fs.statAsync('package.json')
   * console.log(info.size, info.mtime)
   * ```
   */
  async statAsync(path: string): Promise<Stats> {
    return stat(this.container.paths.resolve(path))
  }

  /**
   * Synchronously checks if a path is a file.
   *
   * @param {string} path - The path to check
   * @returns {boolean} True if the path is a file, false otherwise
   *
   * @example
   * ```typescript
   * if (fs.isFile('package.json')) {
   *   console.log('It is a file')
   * }
   * ```
   */
  isFile(path: string): boolean {
    try {
      return statSync(this.container.paths.resolve(path)).isFile()
    } catch {
      return false
    }
  }

  /**
   * Asynchronously checks if a path is a file.
   *
   * @param {string} path - The path to check
   * @returns {Promise<boolean>} A promise that resolves to true if the path is a file
   *
   * @example
   * ```typescript
   * if (await fs.isFileAsync('package.json')) {
   *   console.log('It is a file')
   * }
   * ```
   */
  async isFileAsync(path: string): Promise<boolean> {
    return stat(this.container.paths.resolve(path)).then(s => s.isFile()).catch(() => false)
  }

  /**
   * Synchronously checks if a path is a directory.
   *
   * @param {string} path - The path to check
   * @returns {boolean} True if the path is a directory, false otherwise
   *
   * @example
   * ```typescript
   * if (fs.isDirectory('src')) {
   *   console.log('It is a directory')
   * }
   * ```
   */
  isDirectory(path: string): boolean {
    try {
      return statSync(this.container.paths.resolve(path)).isDirectory()
    } catch {
      return false
    }
  }

  /**
   * Asynchronously checks if a path is a directory.
   *
   * @param {string} path - The path to check
   * @returns {Promise<boolean>} A promise that resolves to true if the path is a directory
   *
   * @example
   * ```typescript
   * if (await fs.isDirectoryAsync('src')) {
   *   console.log('It is a directory')
   * }
   * ```
   */
  async isDirectoryAsync(path: string): Promise<boolean> {
    return stat(this.container.paths.resolve(path)).then(s => s.isDirectory()).catch(() => false)
  }

  // ---------------------------------------------------------------------------
  // Delete
  // ---------------------------------------------------------------------------

  /**
   * Synchronously removes a file. Accepts node-style `{ recursive, force }` options,
   * so `fs.rmSync('dir', { recursive: true })` works on directories too.
   *
   * `force` defaults to `true` — a missing path is silently ignored, matching
   * {@link rm} and {@link removeSync}. Pass `{ force: false }` to get an
   * ENOENT error for missing paths.
   *
   * @param {string} path - The path of the file to remove
   * @param {object} [options={}] - Node-compatible options
   * @param {boolean} [options.recursive=false] - Remove directories and their contents
   * @param {boolean} [options.force=true] - Don't throw if the path doesn't exist
   * @throws {Error} Throws an error if the path cannot be removed
   *
   * @example
   * ```typescript
   * fs.rmSync('temp/cache.tmp')
   * fs.rmSync('temp/cache', { recursive: true })
   * ```
   */
  rmSync(path: string, options: { recursive?: boolean; force?: boolean } = {}): void {
    const { recursive = false, force = true } = options
    nodeRmSync(this.container.paths.resolve(path), { recursive, force })
  }

  /**
   * Asynchronously removes a file. Accepts node-style `{ recursive, force }` options,
   * so `await fs.rm('dir', { recursive: true })` works on directories too.
   *
   * `force` defaults to `true` — a missing path is silently ignored, matching
   * {@link rmSync} and {@link remove} (the sync and async halves of the pair
   * used to disagree here). Pass `{ force: false }` to get an ENOENT error for
   * missing paths, or use {@link unlink} for node's strict semantics.
   *
   * @param {string} path - The path of the file to remove
   * @param {object} [options={}] - Node-compatible options
   * @param {boolean} [options.recursive=false] - Remove directories and their contents
   * @param {boolean} [options.force=true] - Don't throw if the path doesn't exist
   * @returns {Promise<void>} A promise that resolves when the file is removed
   * @throws {Error} Throws an error if the path cannot be removed, or (with `force: false`) doesn't exist
   *
   * @example
   * ```typescript
   * fs.ensureFile('temp/cache.tmp', '')
   * await fs.rm('temp/cache.tmp')
   * await fs.rm('temp/never-existed')             // silent — force defaults true
   * await fs.rm('temp/cache', { recursive: true })
   * ```
   */
  async rm(path: string, options: { recursive?: boolean; force?: boolean } = {}) {
    const resolved = this.container.paths.resolve(path)
    return await nodeRm(resolved, { recursive: options.recursive ?? false, force: options.force ?? true })
  }

  /**
   * Synchronously removes a directory and all its contents. Already recursive —
   * node-style options are accepted and ignored for compatibility.
   *
   * @param {string} dirPath - The path of the directory to remove
   * @param {object} [_options] - Accepted for node compatibility; removal is always recursive and forced
   * @throws {Error} Throws an error if the directory cannot be removed
   *
   * @example
   * ```typescript
   * fs.rmdirSync('temp/cache')
   * ```
   */
  rmdirSync(dirPath: string, _options: { recursive?: boolean; force?: boolean } = {}): void {
    nodeRmSync(this.container.paths.resolve(dirPath), { recursive: true, force: true })
  }

  /**
   * Asynchronously removes a directory and all its contents. Already recursive —
   * node-style options are accepted and ignored for compatibility.
   *
   * @param {string} dirPath - The path of the directory to remove
   * @param {object} [_options] - Accepted for node compatibility; removal is always recursive and forced
   * @returns {Promise<void>} A promise that resolves when the directory is removed
   * @throws {Error} Throws an error if the directory cannot be removed
   *
   * @example
   * ```typescript
   * await fs.rmdir('temp/cache')
   * ```
   */
  async rmdir(dirPath: string, _options: { recursive?: boolean; force?: boolean } = {}) {
    await rimraf(this.container.paths.resolve(dirPath));
  }

  /**
   * Removes a file or directory recursively — whatever the path is, it's gone
   * (fs-extra's `remove`). No error if the path doesn't exist.
   *
   * @param {string} path - The file or directory to remove
   * @returns {Promise<void>} A promise that resolves when the path is removed
   *
   * @example
   * ```typescript
   * await fs.remove('temp')          // directory
   * await fs.remove('temp/file.txt') // or file — both fine
   * ```
   */
  async remove(path: string) {
    await rimraf(this.container.paths.resolve(path))
  }

  /**
   * Synchronously removes a file or directory recursively (fs-extra's `removeSync`).
   * No error if the path doesn't exist.
   *
   * @param {string} path - The file or directory to remove
   *
   * @example
   * ```typescript
   * fs.removeSync('temp')
   * ```
   */
  removeSync(path: string): void {
    nodeRmSync(this.container.paths.resolve(path), { recursive: true, force: true })
  }

  /**
   * Synchronously deletes a file.
   * @alias rmSync
   *
   * @param {string} path - The path of the file to delete
   *
   * @example
   * ```typescript
   * fs.deleteFile('temp/cache.tmp')
   * ```
   */
  deleteFile(path: string): void {
    this.rmSync(path)
  }

  /**
   * Asynchronously deletes a file.
   * @alias rm
   *
   * @param {string} path - The path of the file to delete
   * @returns {Promise<void>} A promise that resolves when the file is deleted
   *
   * @example
   * ```typescript
   * await fs.deleteFileAsync('temp/cache.tmp')
   * ```
   */
  async deleteFileAsync(path: string) {
    return this.rm(path, { force: true })
  }

  /**
   * Asynchronously removes a file (node's `fs/promises` name). NOTE: unlike
   * node's `unlink`, this follows {@link rm}'s idempotent default — a missing
   * path is silently ignored (matching {@link unlinkSync}). Pass through
   * `rm(path, { force: false })` for strict ENOENT behavior.
   * @alias rm
   *
   * @example
   * ```typescript
   * fs.writeFile('old.txt', 'x')
   * await fs.unlink('old.txt')
   * await fs.unlink('old.txt') // no error: a missing path is ignored
   * ```
   */
  async unlink(path: string) {
    return this.rm(path)
  }

  /**
   * Synchronously removes a file (node's name).
   * @alias rmSync
   *
   * @example
   * ```typescript
   * fs.writeFile('old.txt', 'x')
   * fs.unlinkSync('old.txt') // a missing path is ignored
   * ```
   */
  unlinkSync(path: string): void {
    this.rmSync(path)
  }

  /**
   * Asynchronously removes a file.
   * @alias rm
   *
   * @example
   * ```typescript
   * fs.ensureFile('temp/cache/a.tmp', '')
   * await fs.rmAsync('temp/cache', { recursive: true }) // same as fs.rm
   * ```
   */
  async rmAsync(path: string, options: { recursive?: boolean; force?: boolean } = {}) {
    return this.rm(path, options)
  }

  /**
   * Asynchronously removes a directory and all its contents.
   * @alias rmdir
   *
   * @example
   * ```typescript
   * fs.ensureFile('temp/cache/a.tmp', '')
   * await fs.rmdirAsync('temp/cache') // removes the folder and everything in it
   * ```
   */
  async rmdirAsync(dirPath: string) {
    return this.rmdir(dirPath)
  }

  // ---------------------------------------------------------------------------
  // Copy & Move
  // ---------------------------------------------------------------------------

  /**
   * Synchronously copies a file or directory. Auto-detects whether the source is a file or directory
   * and handles each appropriately (recursive for directories).
   *
   * @param {string} src - The source path to copy from
   * @param {string} dest - The destination path to copy to
   * @param {object} [options={}] - Copy options
   * @param {boolean} [options.overwrite=true] - Whether to overwrite existing files at the destination
   * @throws {Error} Throws an error if the source doesn't exist or the copy fails
   *
   * @example
   * ```typescript
   * fs.copy('src/index.ts', 'backup/index.ts')
   * fs.copy('src', 'backup/src')
   * ```
   */
  copy(src: string, dest: string, options: { overwrite?: boolean } = {}): void {
    const { overwrite = true } = options
    const resolvedSrc = this.container.paths.resolve(src)
    const resolvedDest = this.container.paths.resolve(dest)
    cpSync(resolvedSrc, resolvedDest, { recursive: true, force: overwrite })
  }

  /**
   * Synchronously copies a file or directory.
   * @alias copy
   *
   * @example
   * ```typescript
   * fs.copySync('src', 'backup/src') // same as fs.copy: file or folder, creates parent folders
   * ```
   */
  copySync(src: string, dest: string, options: { overwrite?: boolean } = {}): void {
    this.copy(src, dest, options)
  }

  /**
   * Asynchronously copies a file or directory (node's `fs/promises` name).
   * @alias copyAsync
   *
   * @example
   * ```typescript
   * await fs.cp('src', 'backup/src') // same as fs.copyAsync. Always recursive, no { recursive: true } needed.
   * ```
   */
  async cp(src: string, dest: string, options: { overwrite?: boolean } = {}) {
    return this.copyAsync(src, dest, options)
  }

  /**
   * Synchronously copies a file or directory (node's name).
   * @alias copy
   *
   * @example
   * ```typescript
   * fs.cpSync('src/index.ts', 'backup/index.ts') // same as fs.copy. Always recursive for folders.
   * ```
   */
  cpSync(src: string, dest: string, options: { overwrite?: boolean } = {}): void {
    this.copy(src, dest, options)
  }

  /**
   * Asynchronously copies a file or directory. Auto-detects whether the source is a file or directory
   * and handles each appropriately (recursive for directories).
   *
   * @param {string} src - The source path to copy from
   * @param {string} dest - The destination path to copy to
   * @param {object} [options={}] - Copy options
   * @param {boolean} [options.overwrite=true] - Whether to overwrite existing files at the destination
   * @returns {Promise<void>} A promise that resolves when the copy is complete
   * @throws {Error} Throws an error if the source doesn't exist or the copy fails
   *
   * @example
   * ```typescript
   * await fs.copyAsync('src/index.ts', 'backup/index.ts')
   * await fs.copyAsync('src', 'backup/src')
   * ```
   */
  async copyAsync(src: string, dest: string, options: { overwrite?: boolean } = {}) {
    const { overwrite = true } = options
    const resolvedSrc = this.container.paths.resolve(src)
    const resolvedDest = this.container.paths.resolve(dest)
    await cp(resolvedSrc, resolvedDest, { recursive: true, force: overwrite })
  }

  /**
   * Synchronously moves (renames) a file or directory. Falls back to copy + delete for cross-device moves.
   *
   * @param {string} src - The source path to move from
   * @param {string} dest - The destination path to move to
   * @throws {Error} Throws an error if the source doesn't exist or the move fails
   *
   * @example
   * ```typescript
   * fs.ensureFile('temp/draft.txt', 'work in progress')
   * fs.move('temp/draft.txt', 'final/document.txt')
   *
   * fs.ensureFolder('old-dir')
   * fs.move('old-dir', 'new-dir')
   * ```
   */
  move(src: string, dest: string): void {
    const resolvedSrc = this.container.paths.resolve(src)
    const resolvedDest = this.container.paths.resolve(dest)
    const destDir = dirname(resolvedDest)
    mkdirSync(destDir, { recursive: true })
    try {
      renameSync(resolvedSrc, resolvedDest)
    } catch (err: any) {
      if (err.code === 'EXDEV') {
        cpSync(resolvedSrc, resolvedDest, { recursive: true, force: true })
        nodeRmSync(resolvedSrc, { recursive: true, force: true })
      } else {
        throw err
      }
    }
  }

  /**
   * Asynchronously moves (renames) a file or directory. Falls back to copy + delete for cross-device moves.
   *
   * @param {string} src - The source path to move from
   * @param {string} dest - The destination path to move to
   * @returns {Promise<void>} A promise that resolves when the move is complete
   * @throws {Error} Throws an error if the source doesn't exist or the move fails
   *
   * @example
   * ```typescript
   * await fs.ensureFileAsync('temp/draft.txt', 'work in progress')
   * await fs.moveAsync('temp/draft.txt', 'final/document.txt')
   *
   * await fs.ensureFolderAsync('old-dir')
   * await fs.moveAsync('old-dir', 'new-dir')
   * ```
   */
  async moveAsync(src: string, dest: string) {
    const resolvedSrc = this.container.paths.resolve(src)
    const resolvedDest = this.container.paths.resolve(dest)
    const destDir = dirname(resolvedDest)
    await mkdir(destDir, { recursive: true })
    try {
      await rename(resolvedSrc, resolvedDest)
    } catch (err: any) {
      if (err.code === 'EXDEV') {
        await cp(resolvedSrc, resolvedDest, { recursive: true, force: true })
        await nodeRm(resolvedSrc, { recursive: true, force: true })
      } else {
        throw err
      }
    }
  }

  /**
   * Synchronously moves a file or directory.
   * @alias move
   *
   * @example
   * ```typescript
   * fs.writeFile('draft.txt', 'work in progress')
   * fs.moveSync('draft.txt', 'final/document.txt') // same as fs.move: creates 'final/' if needed
   * ```
   */
  moveSync(src: string, dest: string): void {
    this.move(src, dest)
  }

  /**
   * Asynchronously moves (renames) a file or directory (node's `fs/promises` name).
   * @alias moveAsync
   *
   * @example
   * ```typescript
   * fs.writeFile('draft.txt', 'work in progress')
   * await fs.rename('draft.txt', 'final/document.txt') // same as fs.moveAsync: creates 'final/' if needed
   * ```
   */
  async rename(src: string, dest: string) {
    return this.moveAsync(src, dest)
  }

  /**
   * Synchronously moves (renames) a file or directory (node's name).
   * @alias move
   *
   * @example
   * ```typescript
   * fs.writeFile('draft.txt', 'work in progress')
   * fs.renameSync('draft.txt', 'final/document.txt') // same as fs.move
   * ```
   */
  renameSync(src: string, dest: string): void {
    this.move(src, dest)
  }

  // ---------------------------------------------------------------------------
  // Walk
  // ---------------------------------------------------------------------------

  /**
   * Recursively walks a directory and returns arrays of file and directory paths.
   * By default paths are absolute. Pass `relative: true` to get paths relative to `basePath`.
   * Supports filtering with exclude and include glob patterns.
   *
   * Pattern semantics are gitignore-ish: a pattern with no `/` matches the
   * basename at any depth — `include: ['*.ts']` finds nested `.ts` files, and
   * `exclude: ['node_modules']` prunes every `node_modules` directory in the
   * tree, not just the top-level one. A pattern containing `/` (e.g.
   * `'src/**\/*.ts'`) matches against the path relative to `basePath`.
   *
   * @param {string} basePath - The base directory path to start walking from
   * @param {WalkOptions} options - Options to configure the walk behavior
   * @param {boolean} [options.directories=true] - Whether to include directories in results
   * @param {boolean} [options.files=true] - Whether to include files in results
   * @param {string | string[]} [options.exclude=[]] - Glob patterns to exclude; slash-free patterns match basenames at any depth and prune matching directories (e.g. 'node_modules', '*.log')
   * @param {string | string[]} [options.include=[]] - Glob patterns to include (only matching paths are returned); slash-free patterns match basenames at any depth
   * @param {boolean} [options.relative=false] - When true, returned paths are relative to basePath
   * @returns {{ directories: string[], files: string[] }} Object containing arrays of directory and file paths
   *
   * @example
   * ```typescript
   * const result = fs.walk('src', { files: true, directories: false })
   * // '*.ts' matches nested files too; 'node_modules' prunes nested copies
   * const filtered = fs.walk('.', { exclude: ['node_modules', '.git'], include: ['*.ts'] })
   *
   * fs.ensureFile('inbox/contact-1.json', '{}')
   * const relative = fs.walk('inbox', { relative: true })
   * // => { directories: [], files: ['contact-1.json'] }
   * // Without relative: true each entry is an absolute path.
   * ```
   */
  walk(basePath: string, options: WalkOptions = {}): { directories: string[], files: string[] } {
    const {
      directories = true,
      files = true,
      exclude = [],
      include = [],
      relative: useRelative = false,
    } = options;

    const excludePatterns = Array.isArray(exclude) ? exclude : [exclude]
    const includePatterns = Array.isArray(include) ? include : [include]
    const resolvedBase = this.container.paths.resolve(basePath)

    const walk = (baseDir: string) => {
      const results = {
        directories: [] as string[],
        files: [] as string[],
      };

      const entries = readdirSync(baseDir, { withFileTypes: true });

      for (const entry of entries) {
        const name = entry.name;
        const fullPath = join(baseDir, name);
        const relativePath = relative(resolvedBase, fullPath)
        const outputPath = useRelative ? relativePath : fullPath;
        // Follow symlinks: isDirectory() returns false for symlinks,
        // so check isSymbolicLink() and resolve to the real target
        const isDir = entry.isDirectory() || (entry.isSymbolicLink() && lstatFollowIsDir(fullPath));

        // Slash-free patterns match the basename at any depth (gitignore-ish),
        // so exclude: ['node_modules'] prunes nested copies too — the continue
        // below skips recursion into an excluded directory entirely.
        if (excludePatterns.length && matchesWalkPattern(relativePath, name, excludePatterns)) {
          continue
        }

        const passes = !includePatterns.length || matchesWalkPattern(relativePath, name, includePatterns)

        if (isDir && directories && passes) {
          results.directories.push(outputPath);
        }

        if (!isDir && files && passes) {
          results.files.push(outputPath);
        }

        if (isDir) {
          const subResults = walk(fullPath);
          results.files.push(...subResults.files);
          results.directories.push(...subResults.directories);
        }
      }

      return results;
    };

    return walk(resolvedBase);
  }

  /**
   * Asynchronously and recursively walks a directory and returns arrays of file and directory paths.
   * By default paths are absolute. Pass `relative: true` to get paths relative to `baseDir`.
   * Supports filtering with exclude and include glob patterns.
   *
   * Pattern semantics match {@link walk} (gitignore-ish): slash-free patterns
   * match basenames at any depth, patterns with `/` match the relative path.
   *
   * @param {string} baseDir - The base directory path to start walking from
   * @param {WalkOptions} options - Options to configure the walk behavior
   * @param {boolean} [options.directories=true] - Whether to include directories in results
   * @param {boolean} [options.files=true] - Whether to include files in results
   * @param {string | string[]} [options.exclude=[]] - Glob patterns to exclude; slash-free patterns match basenames at any depth and prune matching directories (e.g. 'node_modules', '.git')
   * @param {string | string[]} [options.include=[]] - Glob patterns to include (only matching paths are returned); slash-free patterns match basenames at any depth
   * @param {boolean} [options.relative=false] - When true, returned paths are relative to baseDir
   * @returns {Promise<{ directories: string[], files: string[] }>} Promise resolving to object with directory and file paths
   * @throws {Error} Throws an error if the directory cannot be accessed
   *
   * @example
   * ```typescript
   * const result = await fs.walkAsync('src', { exclude: ['node_modules'] })
   *
   * await fs.ensureFileAsync('inbox/contact-1.json', '{}')
   * const files = await fs.walkAsync('inbox', { relative: true })
   * // files => { directories: [], files: ['contact-1.json'] }
   * ```
   */
  async walkAsync(baseDir: string, options: WalkOptions = {}): Promise<{ directories: string[], files: string[] }> {
    const {
      directories = true,
      files = true,
      exclude = [],
      include = [],
      relative: useRelative = false,
    } = options;

    const excludePatterns = Array.isArray(exclude) ? exclude : [exclude]
    const includePatterns = Array.isArray(include) ? include : [include]
    const resolvedBase = this.container.paths.resolve(baseDir)

    const walk = async (currentDir: string) => {
      const results = {
        directories: [] as string[],
        files: [] as string[],
      };

      const entries = await readdir(currentDir, { withFileTypes: true });

      for (const entry of entries) {
        const name = entry.name;
        const fullPath = join(currentDir, name);
        const relativePath = relative(resolvedBase, fullPath)
        const outputPath = useRelative ? relativePath : fullPath;
        // Follow symlinks: isDirectory() returns false for symlinks,
        // so check isSymbolicLink() and resolve to the real target
        const isDir = entry.isDirectory() || (entry.isSymbolicLink() && await lstatFollowIsDirAsync(fullPath));

        // Slash-free patterns match the basename at any depth (gitignore-ish),
        // so exclude: ['node_modules'] prunes nested copies too — the continue
        // below skips recursion into an excluded directory entirely.
        if (excludePatterns.length && matchesWalkPattern(relativePath, name, excludePatterns)) {
          continue
        }

        const passes = !includePatterns.length || matchesWalkPattern(relativePath, name, includePatterns)

        if (isDir && directories && passes) {
          results.directories.push(outputPath);
        }

        if (!isDir && files && passes) {
          results.files.push(outputPath);
        }

        if (isDir) {
          const subResults = await walk(fullPath);
          results.files.push(...subResults.files);
          results.directories.push(...subResults.directories);
        }
      }

      return results;
    };

    return walk(resolvedBase);
  }

  // ---------------------------------------------------------------------------
  // Glob
  // ---------------------------------------------------------------------------

  /**
   * Synchronously finds files matching one or more glob patterns, powered by
   * Bun's native glob engine. Returns paths relative to `cwd` (the container's
   * cwd by default), sorted; pass `absolute: true` for absolute paths.
   *
   * Exclude semantics match {@link walk} (gitignore-ish): a slash-free pattern
   * like `'node_modules'` or `'*.test.ts'` matches at any depth, while a
   * pattern containing `/` matches the cwd-relative path.
   *
   * @param {string | string[]} pattern - Glob pattern(s) to match (e.g. 'src/**\/*.ts', ['*.md', 'docs/**\/*.md'])
   * @param {GlobOptions} [options={}] - Options to configure the scan
   * @param {string} [options.cwd] - Directory to scan from; defaults to the container's cwd
   * @param {string | string[]} [options.exclude=[]] - Glob patterns to exclude; slash-free patterns match any path segment
   * @param {boolean} [options.absolute=false] - When true, returned paths are absolute
   * @param {boolean} [options.dot=false] - Match dotfiles
   * @param {boolean} [options.onlyFiles=true] - Only return files, not directories
   * @param {boolean} [options.followSymlinks=false] - Follow symlinked directories while scanning
   * @returns {string[]} Sorted array of matching paths
   *
   * @example
   * ```typescript
   * fs.ensureFile('glob-demo/a.ts', '')
   * fs.ensureFile('glob-demo/nested/b.ts', '')
   * fs.ensureFile('glob-demo/nested/b.test.ts', '')
   * const files = fs.glob('glob-demo/**\/*.ts', { exclude: ['*.test.ts'] })
   * // => ['glob-demo/a.ts', 'glob-demo/nested/b.ts']
   * ```
   */
  glob(pattern: string | string[], options: GlobOptions = {}): string[] {
    const { cwd, exclude = [], absolute = false, dot = false, onlyFiles = true, followSymlinks = false } = options
    const resolvedCwd = this.container.paths.resolve(cwd ?? '.')
    const patterns = Array.isArray(pattern) ? pattern : [pattern]
    const excludePatterns = Array.isArray(exclude) ? exclude : [exclude]

    const seen = new Set<string>()
    for (const p of patterns) {
      for (const match of new Bun.Glob(p).scanSync({ cwd: resolvedCwd, dot, onlyFiles, followSymlinks })) {
        if (excludePatterns.length && matchesGlobExclude(match, excludePatterns)) continue
        seen.add(match)
      }
    }

    const results = [...seen].sort()
    return absolute ? results.map(m => resolve(resolvedCwd, m)) : results
  }

  /**
   * Asynchronously finds files matching one or more glob patterns, powered by
   * Bun's native glob engine. Returns paths relative to `cwd` (the container's
   * cwd by default), sorted; pass `absolute: true` for absolute paths.
   *
   * Exclude semantics match {@link glob} and {@link walk}.
   *
   * @param {string | string[]} pattern - Glob pattern(s) to match (e.g. 'src/**\/*.ts', ['*.md', 'docs/**\/*.md'])
   * @param {GlobOptions} [options={}] - Options to configure the scan (same as glob)
   * @returns {Promise<string[]>} Promise resolving to a sorted array of matching paths
   *
   * @example
   * ```typescript
   * await fs.ensureFileAsync('glob-async-demo/nested/c.ts', '')
   * const files = await fs.globAsync('glob-async-demo/**\/*.ts')
   * // => ['glob-async-demo/nested/c.ts']
   * ```
   */
  async globAsync(pattern: string | string[], options: GlobOptions = {}): Promise<string[]> {
    const { cwd, exclude = [], absolute = false, dot = false, onlyFiles = true, followSymlinks = false } = options
    const resolvedCwd = this.container.paths.resolve(cwd ?? '.')
    const patterns = Array.isArray(pattern) ? pattern : [pattern]
    const excludePatterns = Array.isArray(exclude) ? exclude : [exclude]

    const seen = new Set<string>()
    for (const p of patterns) {
      for await (const match of new Bun.Glob(p).scan({ cwd: resolvedCwd, dot, onlyFiles, followSymlinks })) {
        if (excludePatterns.length && matchesGlobExclude(match, excludePatterns)) continue
        seen.add(match)
      }
    }

    const results = [...seen].sort()
    return absolute ? results.map(m => resolve(resolvedCwd, m)) : results
  }

  // ---------------------------------------------------------------------------
  // Find Up
  // ---------------------------------------------------------------------------

  /**
   * Synchronously finds a file by walking up the directory tree from the current working directory.
   *
   * @param {string} fileName - The name of the file to search for
   * @param {object} [options={}] - Options for the search
   * @param {string} [options.cwd] - The directory to start searching from (defaults to container.cwd)
   * @returns {string | null} The absolute path to the found file, or null if not found
   *
   * @example
   * ```typescript
   * const packageJson = fs.findUp('package.json')
   * if (packageJson) {
   *   console.log(`Found package.json at: ${packageJson}`)
   * }
   * ```
   */
  findUp(fileName: string, options: { cwd?: string } = {}): string | null {
    const { cwd = this.container.cwd } = options;
    let startAt = cwd;

    if (this.exists(join(startAt, fileName))) {
      return resolve(startAt, fileName);
    }

    while (startAt !== dirname(startAt)) {
      startAt = dirname(startAt);
      if (this.exists(join(startAt, fileName))) {
        return resolve(startAt, fileName);
      }
    }

    return null;
  }

  /**
   * Asynchronously finds a file by walking up the directory tree.
   *
   * @param {string} fileName - The name of the file to search for
   * @param {object} [options={}] - Options for the search
   * @param {string} [options.cwd] - The directory to start searching from (defaults to container.cwd)
   * @param {boolean} [options.multiple=false] - Whether to find multiple instances of the file
   * @returns {Promise<string | string[] | null>} The path(s) to the found file(s), or null if not found
   *
   * @example
   * ```typescript
   * const packageJson = await fs.findUpAsync('package.json')
   * const allPackageJsons = await fs.findUpAsync('package.json', { multiple: true })
   * ```
   */
  async findUpAsync(
    fileName: string,
    options: { cwd?: string; multiple?: boolean } = {}
  ): Promise<string | string[] | null> {
    const { cwd = this.container.cwd, multiple = false } = options;
    let startAt = cwd;
    const foundFiles = [];

    const fileExistsInDir = async (dir: string, file: string) => {
      try {
        await stat(join(dir, file));
        return true;
      } catch (error) {
        return false;
      }
    };

    if (await fileExistsInDir(startAt, fileName)) {
      if (multiple) {
        foundFiles.push(resolve(startAt, fileName));
      } else {
        return resolve(startAt, fileName);
      }
    }

    while (startAt !== dirname(startAt)) {
      startAt = dirname(startAt);
      if (await fileExistsInDir(startAt, fileName)) {
        if (multiple) {
          foundFiles.push(resolve(startAt, fileName));
        } else {
          return resolve(startAt, fileName);
        }
      }
    }

    if (multiple && foundFiles.length > 0) {
      return foundFiles;
    }

    return null;
  }
}

export default FS
