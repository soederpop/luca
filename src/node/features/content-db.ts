import { Feature } from '../feature.js'
import * as contentbaseExports from 'contentbase'
import { parse, Collection, Document, extractSections, parseWhereClause, introspectMetaSchema, type ModelDefinition } from 'contentbase'
import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import type { GrepOptions } from './grep.js'
import type { Helper } from '../../helper.js'

const { defineModel } = contentbaseExports

export const ContentDbStateSchema = FeatureStateSchema.extend({
  tableOfContents: z.string().default('').describe('Generated table of contents string for the collection'),
  modelSummary: z.string().default('').describe('Summary of all discovered content models and their document counts'),
  modelLoadError: z.string().nullable().default(null).describe('Error message when the collection\'s models file exists but failed to evaluate during load(); null when models loaded cleanly'),
})

export const ContentDbOptionsSchema = FeatureOptionsSchema.extend({
  rootPath: z.string().default('docs').describe('Root directory path containing the structured markdown collection (resolved against the container cwd)'),
})

export type ContentDbState = z.infer<typeof ContentDbStateSchema>
export type ContentDbOptions = z.infer<typeof ContentDbOptionsSchema>

export const ContentDbEventsSchema = FeatureEventsSchema.extend({
  reloaded: z.tuple([]).describe('When the content collection is reloaded from disk'),
}).describe('ContentDb events')

type FileDocumentIO = {
  /** Reads and parses the file again; used by reload(). */
  read: (path: string) => Promise<{ content: string; meta: Record<string, unknown> }>
  write: (path: string, raw: string) => Promise<unknown>
  /** Runs after a write, so a loaded collection can refresh its own copy of the file. */
  afterSave?: (path: string) => Promise<void>
}

/**
 * A Document backed by one file and no collection.
 *
 * contentbase's Document can only save() and reload() through a collection,
 * and its section edits return a new Document that has lost the file path.
 * This subclass does file IO directly and keeps the path on every edit, so
 * `doc.replaceSectionContent(...).save()` works on any markdown file.
 */
class FileDocument extends Document {
  #io: FileDocumentIO

  constructor(options: ConstructorParameters<typeof Document>[0], io: FileDocumentIO) {
    super(options)
    this.#io = io
  }

  /** A section edit returns either `this` (mutate) or a plain Document; re-wrap the latter. */
  #keepPath(result: Document): Document {
    if (result === this) return this
    return new FileDocument({ id: this.id, content: result.content, meta: result.meta, path: this.path, ast: result.ast }, this.#io)
  }

  override removeSection(...args: Parameters<Document['removeSection']>) { return this.#keepPath(super.removeSection(...args)) }
  override replaceSectionContent(...args: Parameters<Document['replaceSectionContent']>) { return this.#keepPath(super.replaceSectionContent(...args)) }
  override insertBefore(...args: Parameters<Document['insertBefore']>) { return this.#keepPath(super.insertBefore(...args)) }
  override insertAfter(...args: Parameters<Document['insertAfter']>) { return this.#keepPath(super.insertAfter(...args)) }
  override appendToSection(...args: Parameters<Document['appendToSection']>) { return this.#keepPath(super.appendToSection(...args)) }
  override replaceContent(...args: Parameters<Document['replaceContent']>) { return this.#keepPath(super.replaceContent(...args)) }
  override appendContent(...args: Parameters<Document['appendContent']>) { return this.#keepPath(super.appendContent(...args)) }

  /**
   * Write the document back to its file. Like a collection save, this
   * normalizes heading depths first unless `normalize: false` is passed.
   * `extension` is ignored: the file path is already fixed.
   */
  override async save(options: { normalize?: boolean; extension?: string } = {}): Promise<this> {
    if (options.normalize !== false) this.normalizeHeadings()
    await this.#io.write(this.path, this.rawContent)
    await this.#io.afterSave?.(this.path)
    return this
  }

  /** Read the file again, dropping unsaved edits. */
  override async reload(): Promise<this> {
    const { content, meta } = await this.#io.read(this.path)
    // #meta is private to Document, so replace its keys in place.
    for (const key of Object.keys(this.meta)) delete this.meta[key]
    Object.assign(this.meta, meta)
    this.rerenderAST(content)
    return this
  }
}

/**
 * Provides access to a Contentbase Collection for a folder of structured markdown files.
 *
 * Models are defined in the collection's models.ts file and auto-discovered on load.
 * This feature is a thin wrapper that manages the collection lifecycle and provides
 * convenience accessors for models and documents.
 *
 * Call `await load()` before you read anything: until then `available` is `[]`
 * and `models` is empty. A document id is the file path under `rootPath`
 * without `.md`. Every markdown file is a document, so `docs/README.md` loads
 * too, with the id `'README'`.
 *
 * @extends Feature
 * @example
 * ```typescript
 * const fs = container.feature('fs')
 * await fs.ensureFolder('docs/guides')
 * await fs.writeFileAsync('docs/guides/repairs.md', '---\ntitle: Repairs\ntags: [workshop]\n---\n\n# Repairs\n\nHow we fix a bicycle.\n\n## Brakes\n\nAdjust the brake cable tension.\n')
 * await fs.writeFileAsync('docs/README.md', '# Bicycle Shop\n\nNotes for the workshop.\n')
 *
 * const contentDb = container.feature('contentDb', { rootPath: './docs' })
 * await contentDb.load()
 * console.log(contentDb.modelNames) // ['Base'] (add docs/models.ts for your own models)
 *
 * // Every document id, README included
 * console.log(contentDb.available) // ['README', 'guides/repairs']
 *
 * // One document: title, frontmatter and body
 * const doc = contentDb.collection.document('guides/repairs')
 * doc.id      // 'guides/repairs'
 * doc.title   // 'Repairs' (the H1)
 * doc.meta    // { title: 'Repairs', tags: ['workshop'] } (the YAML frontmatter)
 * doc.content // the markdown body, without the frontmatter
 * doc.path    // absolute path of the file
 * ```
 */
export class ContentDb extends Feature<ContentDbState, ContentDbOptions> {
  static override shortcut = 'features.contentDb' as const
  static override stability = 'core' as const
  static override category = 'data-storage' as const
  static override stateSchema = ContentDbStateSchema
  static override optionsSchema = ContentDbOptionsSchema
  static override eventsSchema = ContentDbEventsSchema
  static { Feature.register(this, 'contentDb') }

  /** Tools that any assistant can use to progressively explore this collection. */
  static override tools: Record<string, { schema: z.ZodType; handler?: Function }> = {
    getCollectionOverview: {
      schema: z.object({}).describe(
        'Get a high-level overview of the document collection: what models exist, how many documents each has, the directory tree, and search index status. Call this FIRST to understand the collection before exploring individual documents.'
      ),
    },
    listDocuments: {
      schema: z.object({
        model: z.string().optional().describe('Filter to documents of this model type (e.g. "Plan", "Task"). Get model names from getCollectionOverview.'),
        glob: z.string().optional().describe('Glob pattern to filter by document path (e.g. "guides/*", "apis/**/*.md")'),
      }).describe(
        'List document IDs in the collection. Use this to browse what\'s available before reading. Filter by model or glob to narrow results.'
      ),
    },
    readDocument: {
      schema: z.object({
        id: z.string().describe('The document path ID (e.g. "guides/intro", "apis/auth"). Get valid IDs from listDocuments.'),
        include: z.array(z.string()).optional().describe('Only return sections with these headings. Use to read specific parts of long documents without loading everything.'),
        exclude: z.array(z.string()).optional().describe('Skip sections with these headings. Use to filter out irrelevant parts.'),
        meta: z.boolean().optional().describe('Include the YAML frontmatter (title, status, tags, etc.) in the output. Useful for understanding document metadata.'),
      }).describe(
        'Read a document by its path ID. Use include/exclude to request only the sections you need — don\'t load an entire document when you only need one section.'
      ),
    },
    readMultipleDocuments: {
      schema: z.object({
        ids: z.array(z.string()).describe('Array of document path IDs to read. Get valid IDs from listDocuments.'),
        include: z.array(z.string()).optional().describe('Only return sections with these headings from each document.'),
        exclude: z.array(z.string()).optional().describe('Skip sections with these headings from each document.'),
        meta: z.boolean().optional().describe('Include YAML frontmatter for each document.'),
      }).describe(
        'Read multiple documents in one call. More efficient than calling readDocument in a loop. Returns documents concatenated with dividers.'
      ),
    },
    describeContentModel: {
      schema: z.object({
        model: z.string().optional().describe('The model name to describe (e.g. "Plan", "Task"). Omit to describe every model in the collection.'),
      }).describe(
        'Describe a content model\'s shape: its meta/frontmatter fields with types, required section headings, relationships, path prefix, and document count. Call this before queryDocuments to learn which fields you can filter on, or before writing a document to learn what structure it must have.'
      ),
    },
    queryDocuments: {
      schema: z.object({
        model: z.string().describe('The model name to query (e.g. "Plan", "Task", "Guide"). Must match a model defined in the collection — check getCollectionOverview.'),
        where: z.string().optional().describe('MongoDB-style filter as a JSON string. Dot notation for nested fields. A bare value means equals; wrap the value in an operator object for anything else. Full operator set: $eq, $neq, $in, $notIn, $gt, $lt, $gte, $lte, $contains, $startsWith, $endsWith, $regex, $exists. Examples: \'{"meta.status": "approved"}\', \'{"meta.priority": {"$gt": 3}}\', \'{"meta.tags": {"$in": ["urgent"]}}\', \'{"meta.title": {"$contains": "auth"}}\', \'{"meta.dueDate": {"$exists": true}}\''),
        sort: z.string().optional().describe('Sort as a JSON string. Example: \'{"meta.priority": "desc"}\', \'{"meta.createdAt": "asc"}\''),
        limit: z.number().optional().describe('Maximum number of results. Default: all matching documents.'),
        offset: z.number().optional().describe('Skip this many results (for pagination).'),
        select: z.array(z.string()).optional().describe('Only include these fields in output (e.g. ["id", "title", "meta.status"]). Reduces noise when you only need specific metadata.'),
      }).describe(
        'Query documents by model with filtering, sorting, and pagination. Use this when you need to find documents matching specific criteria (status, priority, tags, dates) rather than browsing by name.'
      ),
    },
    searchContent: {
      schema: z.object({
        pattern: z.string().describe('Regex pattern to search for across all document content. Examples: "TODO|FIXME", "authentication", "def.*handler"'),
        caseSensitive: z.boolean().optional().describe('Case-sensitive search. Default: false (case insensitive).'),
      }).describe(
        'Text/regex search (grep) across all documents. Use for exact pattern matching, code references, or finding specific terms. Returns matching lines with file context. For natural language questions, use semanticSearch instead.'
      ),
    },
    semanticSearch: {
      schema: z.object({
        query: z.string().describe('A natural language question or topic description. Example: "how does the authentication flow work?" or "deployment configuration options"'),
        limit: z.number().optional().describe('Maximum results to return. Default: 10.'),
      }).describe(
        'Search documents using natural language — combines keyword matching with semantic similarity. Best for questions and topic exploration. The search index (including embeddings) is built automatically on first use; falls back to text search only if no embedding provider is available. For exact pattern matching, use searchContent instead.'
      ),
    },
    validateDocument: {
      schema: z.object({
        id: z.string().describe('The document path ID to validate (e.g. "ideas/my-idea"). Get valid IDs from listDocuments.'),
      }).describe(
        'Validate a single document against its content model: required frontmatter fields, the H1 title, and required section headings. The document is re-read from disk first, so call this right after writing or editing a document and fix every reported error before moving on. Errors are returned in plain language.'
      ),
    },
    validateAllDocuments: {
      schema: z.object({
        model: z.string().optional().describe('Only validate documents of this model type (e.g. "Plan", "Idea"). Get model names from getCollectionOverview.'),
      }).describe(
        'Validate every document in the collection (or every document of one model) against its content model. Returns a summary with per-document plain-language errors for each invalid document. Useful for audits and periodic reports.'
      ),
    },
  }

  /**
   * When an assistant uses contentDb, inject system prompt guidance
   * about progressive document exploration.
   */
  override setupToolsConsumer(consumer: Helper) {
    if (typeof (consumer as any).addSystemPromptExtension === 'function') {
      (consumer as any).addSystemPromptExtension('contentDb', [
        '## Document Collection',
        '',
        'You have access to a structured document collection (markdown files with frontmatter, organized by model/type).',
        '',
        '**Progressive exploration — go broad to narrow:**',
        '1. `getCollectionOverview` — start here. Shows models, document counts, and directory structure.',
        '2. `listDocuments` — browse document IDs, optionally filtered by model or glob.',
        '3. `readDocument` — read a specific document. Use `include`/`exclude` to skip irrelevant sections.',
        '4. `describeContentModel` — inspect a model\'s shape: meta fields and types, required sections, relationships. Do this before filtering on metadata so you know which fields exist.',
        '5. `queryDocuments` — filter documents by metadata (status, priority, tags, etc.) with MongoDB-style queries.',
        '',
        '**Query syntax (`queryDocuments.where`):** a JSON object (passed as a string) mapping dot-notation field paths to values. A bare value means equals. Wrap the value in an operator object for anything else — the full set is `$eq`, `$neq`, `$in`, `$notIn`, `$gt`, `$lt`, `$gte`, `$lte`, `$contains`, `$startsWith`, `$endsWith`, `$regex`, `$exists`. Example: `{"meta.status": {"$neq": "draft"}, "meta.tags": {"$in": ["urgent"]}, "meta.title": {"$contains": "auth"}}`.',
        '',
        '**Recipes:**',
        '- Every document of a model: `listDocuments` with `{"model": "Plan"}` for just the IDs, or `queryDocuments` with `{"model": "Plan"}` for full documents.',
        '- Documents matching a status: `queryDocuments` with `{"model": "Plan", "where": "{\\"meta.status\\": \\"approved\\"}", "select": ["id", "title", "meta.status"]}` — use `select` to keep the output small.',
        '- One section from several documents: `readMultipleDocuments` with `{"ids": ["plans/q3", "plans/q4"], "include": ["Goals"]}` — reads just the `Goals` heading from each.',
        '',
        '**Searching:**',
        '- `semanticSearch` — best for natural language questions ("how does authentication work?")',
        '- `searchContent` — best for exact patterns, code references, or regex across all documents',
        '',
        '**Efficiency:** Don\'t read entire documents when you only need one section. Use `include` to request specific headings. Use `readMultipleDocuments` to batch reads instead of calling `readDocument` in a loop.',
        '',
        '**Writing:** Whenever you create or edit a document in this collection (by any means), call `validateDocument` with its path ID immediately afterward. If it reports errors, fix them before moving on — the errors are plain-language descriptions of missing frontmatter, titles, or required sections. For a full audit (e.g. in a periodic report), use `validateAllDocuments`.',
      ].join('\n'))
    }
  }

  override get initialState(): ContentDbState {
    return {
      ...super.initialState,
      modelLoadError: null
    }
  }

  /** Whether the content database has been loaded. */
  get isLoaded(): boolean {
    return !!this.state.get('started')
  }

  _collection?: Collection
  private _contentbaseSeeded = false

  /** Returns the lazily-initialized Collection instance for the configured rootPath. */
  get collection(): Collection {
    if (this._collection) return this._collection

    const opts: any = { rootPath: this.options.rootPath }

    // When contentbase isn't in node_modules (e.g. compiled luca binary),
    // provide a VM-based module loader so models.ts can resolve its imports
    if (!this._canNativeImportContentbase()) {
      opts.moduleLoader = (filePath: string) => {
        this._seedContentbaseVirtualModules()
        const vm = this.container.feature('vm') as any
        return vm.loadModule(filePath)
      }
    }

    return this._collection = new Collection(opts)
  }
 
  /** The contentbase library instance. */
  get contentbase() {
    return contentbaseExports
  }
  
  /**
   * Define a model in the collection at runtime. Usually models are defined in the docs/models.ts file but this allows you to do it at runtime for dynamic model definitions.
   *
   * @param name - The model name, for example `'Guide'`
   * @param config - The same config contentbase's `defineModel` takes: `prefix` (the folder under rootPath), `meta` (a zod object for the frontmatter), `description`, `sections`, `relationships`
   * @returns The model definition. It is also on `contentDb.models[name]` from now on
   * @example
   * ```typescript
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * await contentDb.load()
   * // `z` is zod. In a script it is a global; in a module, import it from 'zod'.
   * const Guide = contentDb.defineModel('Guide', {
   *   prefix: 'guides',
   *   meta: z.object({ title: z.string().optional() }),
   * })
   * console.log(contentDb.modelNames) // ['Article', 'Base', 'Guide']
   * const guides = await contentDb.query(Guide).fetchAll()
   * console.log(guides.map(g => g.id)) // ['guides/repairs']
   * ```
   */
  defineModel(name: string, config: any): ModelDefinition {
    const { collection } = this
    const def = defineModel(name, config)
    collection.register(def)
    return def
  }

  /** Check if contentbase is resolvable via native import from the project root */
  private _canNativeImportContentbase(): boolean {
    // Inside a compiled binary, disk files (models.ts) can't natively resolve
    // bare specifiers like 'contentbase' even when node_modules exists — the
    // VM module loader is the only working path there.
    if (import.meta.url.includes('$bunfs') || import.meta.url.includes('~BUN')) return false

    const cwd = this.container.cwd
    return this.container.fs.exists(this.container.paths.resolve(cwd, 'node_modules', 'contentbase'))
  }

  /** Seed the VM with virtual modules so models.ts can import from 'contentbase', 'zod', etc. */
  private _seedContentbaseVirtualModules(): void {
    if (this._contentbaseSeeded) return
    this._contentbaseSeeded = true

    const vm = this.container.feature('vm') as any

    // Seed luca modules first (helpers does this for luca)
    const helpers = this.container.feature('helpers') as any
    if (helpers?.seedVirtualModules) {
      helpers.seedVirtualModules()
    }

    // Register contentbase barrel — everything the library exports.
    // helpers.seedVirtualModules() normally seeds this already; only fill in
    // when it didn't (e.g. the require there failed) so we never replace a
    // richer registration with a thinner one.
    if (!vm.modules.has('contentbase')) {
      vm.defineModule('contentbase', contentbaseExports)
    }

    // Ensure 'luca' resolves for models.ts — but never clobber the full barrel
    // helpers.seedVirtualModules() registers (schemas, classes, registries).
    // Overwriting it with the bare container broke every later VM feature load
    // that did `import { FeatureStateSchema } from 'luca'`.
    if (!vm.modules.has('luca')) {
      vm.defineModule('luca', this.container)
    }

    // Common deps that models.ts files tend to use
    try { vm.defineModule('js-yaml', require('js-yaml')) } catch {}
    try { vm.defineModule('mdast-util-to-string', require('mdast-util-to-string')) } catch {}
  }

  /** Returns the absolute resolved path to the collection root directory. */
  get collectionPath(): string {
    return this.container.paths.resolve(this.options.rootPath)
  }

  /** Returns an object mapping model names to their model definitions, sourced from the collection. */
  get models(): Record<string, ModelDefinition> {
    const entries = this.collection.modelDefinitions.map((d) => [d.name, d] as const)
    return Object.fromEntries(entries)
  }

  /** Returns an array of all registered model names from the collection. */
  get modelNames(): string[] {
    return this.collection.modelDefinitions.map((d) => d.name)
  }

  /**
   * Returns the available document ids in the collection. Empty until `load()` has run.
   *
   * @example
   * ```typescript
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * console.log(contentDb.available) // [] (not loaded yet)
   * await contentDb.load()
   * console.log(contentDb.available)
   * // ['README', 'articles/spring-sale', 'articles/winter-hours', 'guides/repairs']
   * for (const id of contentDb.available) {
   *   const doc = contentDb.collection.document(id)
   *   console.log(id, doc.title, doc.meta)
   * }
   * ```
  */
  get available() : string[] {
	  return this.collection.available
  }
  
  /**
   * Render a tree view of the collection directory structure.
   * Built with container.fs so it works without the `tree` binary.
   * It reads the folder directly, so it works before `load()` and lists
   * every file, not only markdown. Names that start with a dot are left out.
   *
   * @param options.depth - How many folder levels to show (default: all)
   * @param options.dirsOnly - Show folders only (default: false)
   * @returns The tree as one string
   * @example
   * ```typescript
   * const fs = container.feature('fs')
   * await fs.ensureFolder('docs/guides')
   * await fs.writeFileAsync('docs/guides/repairs.md', '---\ntitle: Repairs\ntags: [workshop]\n---\n\n# Repairs\n\nHow we fix a bicycle.\n\n## Brakes\n\nAdjust the brake cable tension.\n')
   * await fs.writeFileAsync('docs/README.md', '# Bicycle Shop\n')
   *
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * console.log(contentDb.renderTree())
   * // docs
   * // ├── README.md
   * // └── guides
   * //     └── repairs.md
   * console.log(contentDb.renderTree({ depth: 1, dirsOnly: true }))
   * // docs
   * // └── guides
   * ```
   */
  renderTree(options?: { depth?: number; dirsOnly?: boolean }): string {
    const maxDepth = options?.depth ?? Infinity
    const dirsOnly = options?.dirsOnly ?? false
    const fs = this.container.fs
    const paths = this.container.paths
    const root = this.collectionPath
    const lines: string[] = [paths.basename(root)]

    const walk = (dir: string, prefix: string, currentDepth: number) => {
      if (currentDepth >= maxDepth) return
      const entries: string[] = fs.readdirSync(dir).sort()
      const filtered = entries.filter((e: string) => {
        if (e.startsWith('.')) return false
        if (dirsOnly) return fs.isDirectory(paths.resolve(dir, e))
        return true
      })

      filtered.forEach((entry: string, i: number) => {
        const isLast = i === filtered.length - 1
        const connector = isLast ? '└── ' : '├── '
        const fullPath = paths.resolve(dir, entry)
        lines.push(`${prefix}${connector}${entry}`)
        if (fs.isDirectory(fullPath)) {
          walk(fullPath, prefix + (isLast ? '    ' : '│   '), currentDepth + 1)
        }
      })
    }

    walk(root, '', 0)
    return lines.join('\n')
  }

  /**
   * Regex text search across the markdown files of the collection. It reads
   * the files on disk through the `grep` feature, so it needs no `load()`, no
   * search index and no embeddings.
   *
   * The search is case sensitive unless you pass `ignoreCase: true`.
   *
   * @param options - A regex pattern string, or grep options such as `{ pattern, ignoreCase, maxResults }`
   * @returns One match object per matching line: `{ file, line, column, content }`. `file` is relative to the project folder, not to rootPath
   * @example
   * ```typescript
   * const fs = container.feature('fs')
   * await fs.ensureFolder('docs/guides')
   * await fs.writeFileAsync('docs/guides/repairs.md', '---\ntitle: Repairs\ntags: [workshop]\n---\n\n# Repairs\n\nHow we fix a bicycle.\n\n## Brakes\n\nAdjust the brake cable tension.\n')
   *
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * const matches = await contentDb.grep('bicycle')
   * // [{ file: 'docs/guides/repairs.md', line: 8, column: 14, content: 'How we fix a bicycle.' }]
   * const loose = await contentDb.grep({ pattern: 'BRAKE|todo', ignoreCase: true, maxResults: 20 })
   * console.log(matches.length, loose.length) // 1 2
   * ```
   */
  async grep(options: string | GrepOptions) {
    if (typeof options === 'string') {
      options = { pattern: options }
    }
    return this.container.feature('grep').search({
      path: this.collectionPath,
      include: ['**/*.md'],
      exclude: ['.env', 'secrets'],
      ...options,
    })
  }

  /**
   * Query documents belonging to a specific model definition.
   *
   * The query's terminal methods (`fetchAll()`, `first()`, `count()`, ...)
   * auto-load the collection, so you don't need to call `load()` first when
   * you already hold a valid model definition. The usual pre-load failure is
   * the *argument*: `contentDb.models.MyModel` is `undefined` until models
   * are discovered at load time — this method throws a descriptive error in
   * that case instead of the opaque TypeError it used to surface downstream.
   *
   * @param model - The model definition to query against (e.g. `contentDb.models.Article`)
   * @returns A query builder scoped to the given model's documents
   * @throws {Error} When `model` is not a model definition — typically because the collection isn't loaded yet and `contentDb.models.X` was undefined
   * @example
   * ```typescript
   * const fs = container.feature('fs')
   * await fs.ensureFolder('docs/articles')
   * await fs.writeFileAsync('docs/models.ts', "import { defineModel, z } from 'contentbase'\nexport const Article = defineModel('Article', { prefix: 'articles', meta: z.object({ title: z.string().optional() }) })\n")
   * await fs.writeFileAsync('docs/articles/first.md', '---\ntitle: First\n---\n\n# First\n\nHello.\n')
   *
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * await contentDb.load()
   * const articles = await contentDb.query(contentDb.models.Article).fetchAll()
   * // Each result is a model instance: id (from the file path), title, slug,
   * // meta (the parsed frontmatter). The markdown body is on `.document.content`.
   * articles.forEach(doc => console.log(doc.id, doc.meta?.title, doc.document.content))
   *
   * // Filter, sort, count. Paths use dot notation into the instance.
   * const published = await contentDb.query(contentDb.models.Article)
   *   .where('meta.status', 'published')
   *   .sort('meta.title', 'asc')
   *   .fetchAll()
   * const total = await contentDb.query(contentDb.models.Article).count() // a number
   * ```
   */
  query<T extends ModelDefinition>(model: T) {
    if (!model || typeof (model as any).name !== 'string') {
      const got = model === undefined ? 'undefined' : model === null ? 'null' : typeof model
      const hint = this.isLoaded
        ? `Known models: ${this.modelNames.join(', ') || '(none)'}.`
        : `The collection is not loaded yet — models are discovered from models.ts during load(), ` +
          `so contentDb.models.X is undefined until then. Call \`await load()\` before looking up the model.`
      throw new Error(`contentDb.query() expects a model definition, got ${got}. ${hint}`)
    }
    return this.collection.query(model)
  }

  /**
   * Parse a markdown file at the given path without loading the full collection.
   *
   * @param path - Absolute or relative path to the markdown file
   * @returns The parsed markdown document with frontmatter and content
   * @example
   * ```typescript
   * const fs = container.feature('fs')
   * await fs.ensureFolder('docs')
   * await fs.writeFileAsync('docs/getting-started.md', '---\ntitle: Getting Started\ntags: [intro]\n---\n\n# Getting Started\n\nWelcome!\n')
   *
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * const doc = await contentDb.parseMarkdownAtPath('./docs/getting-started.md')
   * console.log(doc.meta?.title, doc.meta?.tags)
   * console.log(doc.content)
   * ```
   */
  parseMarkdownAtPath(path: string) {
    return parse(path)
  }

  /**
   * Get a document object by collection ID, file path, or inline markdown string.
   * Exactly one of `id`, `path`, or `content` must be provided.
   *
   * @param options.id - Collection document ID (e.g. `'guides/intro'`); auto-loads the collection if needed
   * @param options.path - Absolute or relative path to a markdown file on disk; the file does not need to be inside the collection. The returned Document can edit sections and `save()` back to that file
   * @param options.content - Raw markdown string; returned as an in-memory Document that cannot be saved
   * @returns The Document instance
   * @example
   * ```typescript
   * const fs = container.feature('fs')
   * await fs.ensureFolder('docs/guides')
   * await fs.writeFileAsync('docs/guides/intro.md', '# Intro\n\nWelcome.\n')
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   *
   * // By collection document ID (relative to the collection rootPath)
   * const byId = await contentDb.document({ id: 'guides/intro' })
   *
   * // By file path
   * const byPath = await contentDb.document({ path: './docs/guides/intro.md' })
   *
   * // Edit a section and write the file back. Section edits return a new
   * // Document unless you pass { mutate: true }.
   * await byPath.replaceSectionContent('Intro', 'Welcome back.').save()
   *
   * // In-memory from a markdown string
   * const inline = await contentDb.document({ content: '# Hello\n\nworld' })
   * console.log(inline.title) // 'Hello'
   * ```
   */
  async document(options: { id: string; path?: never; content?: never } | { path: string; id?: never; content?: never } | { content: string; id?: never; path?: never }): Promise<Document> {
    if ('content' in options && options.content != null) {
      return new Document({ content: options.content, path: '/virtual/document.md' })
    }

    if ('path' in options && options.path != null) {
      // Resolve first: contentbase's parse() treats a relative path with no
      // .md extension as raw markdown.
      const path = this.container.paths.resolve(options.path)
      const parsed = await parse(path)
      return new FileDocument({ content: parsed.content, meta: parsed.meta, path, ast: parsed.ast }, {
        read: (p) => parse(p),
        write: (p, raw) => this.container.fs.writeFileAsync(p, raw),
        afterSave: (p) => this.refreshCollectionCopy(p),
      })
    }

    if ('id' in options && options.id != null) {
      if (!this.isLoaded) await this.load()
      return this.collection.document(options.id) as unknown as Document
    }

    throw new Error('document() requires exactly one of: id, path, or content')
  }

  /**
   * A file saved by path may also be a document in the loaded collection.
   * Reload that copy, or a later read by id returns the old content.
   */
  private async refreshCollectionCopy(path: string): Promise<void> {
    if (!this.isLoaded) return
    const id = this.collection.getPathId(path)
    if (!this.collection.items.has(id)) return
    await this.collection.document(id).reload()
  }

  /**
   * Load the collection, discovering models from models.ts and parsing all documents.
   *
   * When a models file (models.ts/js/mjs) exists in the collection root but
   * fails to evaluate — a broken import, a syntax error — this throws a
   * descriptive error that includes the underlying failure, instead of
   * silently matching every document against the fallback `Base` model.
   * Pass `{ ignoreModelErrors: true }` to load anyway; the failure is still
   * recorded in the `modelLoadError` state field either way (also exposed
   * via the {@link modelLoadError} getter).
   *
   * @param options - Load options
   * @param options.ignoreModelErrors - When true, a broken models file is recorded in state but does not abort the load
   * @returns This ContentDb instance for chaining
   * @throws {Error} When the collection's models file exists but fails to evaluate (unless `ignoreModelErrors` is set)
   * @example
   * ```typescript
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * await contentDb.load()
   * console.log(contentDb.isLoaded) // true
   * console.log(contentDb.modelLoadError) // null when models.ts loaded cleanly
   *
   * // Tolerant load: a broken models.ts is recorded instead of thrown
   * // await contentDb.load({ ignoreModelErrors: true })
   * ```
   */
  async load(options: { ignoreModelErrors?: boolean } = {}): Promise<ContentDb> {
    if (this.isLoaded) {
      return this;
    }

    await this.installWorkspaceModels()
    await this.collection.load()
    await this._checkModelLoad(options.ignoreModelErrors)
    this.state.set('started', true)

    return this
  }

  /**
   * Error message from the last load()'s models-file evaluation, or null when
   * the models file loaded cleanly (or none exists).
   */
  get modelLoadError(): string | null {
    return (this.state.get('modelLoadError') as string | null) ?? null
  }

  /** Locate the collection's models file (models.ts/js/mjs), if any. */
  private _modelsFilePath(): string | null {
    for (const ext of ['ts', 'js', 'mjs']) {
      const candidate = this.container.paths.resolve(this.collectionPath, `models.${ext}`)
      if (this.container.fs.exists(candidate)) return candidate
    }
    return null
  }

  /**
   * Contentbase's own model discovery swallows evaluation errors, so a broken
   * models.ts silently degrades to Base-only. When that symptom appears (a
   * models file exists but only Base is registered), re-evaluate the file
   * ourselves to surface the real error.
   */
  private async _checkModelLoad(ignoreModelErrors = false): Promise<void> {
    const modelsFile = this._modelsFilePath()
    const hasCustomModels = this.collection.modelDefinitions.some((d) => d.name !== 'Base')

    if (!modelsFile || hasCustomModels) {
      this.state.set('modelLoadError', null)
      return
    }

    try {
      if (this._canNativeImportContentbase()) {
        await import(modelsFile)
      } else {
        this._seedContentbaseVirtualModules()
        ;(this.container.feature('vm') as any).loadModule(modelsFile)
      }
      // The file evaluates fine — it just defines no models. Legit, no error.
      this.state.set('modelLoadError', null)
    } catch (err: any) {
      const message = err?.message || String(err)
      this.state.set('modelLoadError', message)
      if (!ignoreModelErrors) {
        throw new Error(
          `contentDb: ${modelsFile} exists but failed to load: ${message}\n` +
          `Every document would silently match only the fallback 'Base' model. ` +
          `Fix the models file (run it directly to debug: bun ${modelsFile}), ` +
          `or call load({ ignoreModelErrors: true }) to load anyway.`
        )
      }
    }
  }

  /**
   * Hook the workspace model files (`docs/models.md`, `docs/models/*.md|ts`)
   * into the collection, so they register on every load and reload. Runs
   * once per collection; `load()` and `reload()` call it, so you do not
   * need to call it yourself.
   */
  async installWorkspaceModels(): Promise<void> {
    try {
      await (this.container.feature('markdownModels' as any) as any).install(this)
    } catch (error: any) {
      console.warn(`[contentDb] workspace models did not install: ${error?.message ?? error}`)
    }
  }

  /**
   * Force-reload the collection from disk, picking up new/changed/deleted documents.
   * A loaded collection does not see a file you write later until you call this.
   * Emits `reloaded`.
   *
   * @returns This ContentDb instance for chaining
   * @example
   * ```typescript
   * const fs = container.feature('fs')
   * await fs.ensureFolder('docs/guides')
   * await fs.writeFileAsync('docs/guides/repairs.md', '---\ntitle: Repairs\ntags: [workshop]\n---\n\n# Repairs\n\nHow we fix a bicycle.\n\n## Brakes\n\nAdjust the brake cable tension.\n')
   *
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * await contentDb.load()
   * await fs.writeFileAsync('docs/guides/wheels.md', '# Wheels\n\nTrue the wheel.\n')
   * console.log(contentDb.available.includes('guides/wheels')) // false
   * await contentDb.reload()
   * console.log(contentDb.available.includes('guides/wheels')) // true
   * ```
   */
  async reload(): Promise<ContentDb> {
    await this.installWorkspaceModels()
    await this.collection.load({ refresh: true })
    // New/changed documents may need (re-)embedding on the next search
    this._indexEnsured = false
    this._keywordIndexEnsured = false
    this.emit('reloaded')
    return this
  }

  /**
   * Read a single document by its path ID, optionally filtering to specific sections.
   *
   * The document title (H1) is always included in the output. When using `include`,
   * the leading content (paragraphs between the H1 and first H2) is also included
   * by default, controlled by the `leadingContent` option.
   *
   * When `include` is provided, only those sections are returned (via extractSections in flat mode).
   * When `exclude` is provided, those sections are removed from the full document.
   * If both are set, `include` takes precedence.
   *
   * @param idStringOrObject - Document path ID string, or an object with an `id` property
   * @param options - Optional filtering and formatting options
   * @param options.include - Only return sections matching these heading names
   * @param options.exclude - Remove sections matching these heading names
   * @param options.meta - Whether to include YAML frontmatter in the output (default: false)
   * @param options.leadingContent - Include content between the H1 and first H2 when using include filter (default: true)
   * @returns The document content as a markdown string
   * @example
   * ```typescript
   * const fs = container.feature('fs')
   * await fs.ensureFolder('docs/guides')
   * await fs.writeFileAsync('docs/guides/intro.md', [
   *   '---', 'title: Intro', '---', '',
   *   '# Intro', '', 'Welcome.', '',
   *   '## Installation', '', 'bun add luca', '',
   *   '## Usage', '', 'Use it.', '',
   *   '## API', '', 'See reference.', '',
   *   '## Changelog', '', '- 1.0', '',
   * ].join('\n'))
   *
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * await contentDb.read('guides/intro')
   * await contentDb.read('guides/intro', { include: ['Installation', 'Usage'] })
   * await contentDb.read('guides/intro', { exclude: ['Changelog'], meta: true })
   * await contentDb.read('guides/intro', { include: ['API'], leadingContent: false })
   * ```
   */
  async read(idStringOrObject: string | { id: string }, options?: { exclude?: string[], include?: string[], meta?: boolean, leadingContent?: boolean }): Promise<string> {
    const id = typeof idStringOrObject === 'string' ? idStringOrObject : idStringOrObject.id

    if (!id) {
      throw new Error('Must supply a document id to read')
    }

    if (!this.isLoaded) await this.load()

    const doc = this.collection.document(id)
    const { include, exclude, meta, leadingContent = true } = options ?? {}
    const hasFilters = (include?.length ?? 0) > 0 || (exclude?.length ?? 0) > 0

    if (!hasFilters) {
      return meta ? doc.rawContent : doc.content
    }

    let content: string

    if (include?.length) {
      const extracted = extractSections([{ source: doc, sections: include }], { mode: 'flat' })
      let prefix = `# ${doc.title}\n\n`
      if (leadingContent) {
        const leading = this._getLeadingContent(doc)
        if (leading) prefix += leading + '\n\n'
      }
      content = prefix + extracted.content
    } else {
      let modified = doc
      for (const heading of exclude!) {
        modified = modified.removeSection(heading)
      }
      content = modified.content
    }

    if (meta) {
      const raw = doc.rawContent
      const secondDashIndex = raw.indexOf('---', 3)
      if (secondDashIndex !== -1) {
        return raw.slice(0, secondDashIndex + 3) + '\n\n' + content
      }
    }

    return content
  }

  /**
   * Read multiple documents by their path IDs, concatenated into a single string.
   *
   * By default each document is wrapped in `<!-- BEGIN: id -->` / `<!-- END: id -->`
   * dividers for easy identification. Supports the same filtering options as {@link read}.
   *
   * @param ids - Array of document path ID strings or objects with `id` properties
   * @param options - Optional filtering and formatting options (applied to each document)
   * @param options.dividers - Wrap each document in BEGIN/END comment dividers showing the ID (default: true)
   * @returns The concatenated document contents as a single markdown string
   * @example
   * ```typescript
   * const fs = container.feature('fs')
   * await fs.ensureFolder('docs/guides')
   * await fs.writeFileAsync('docs/guides/intro.md', '# Intro\n\nWelcome.\n\n## Overview\n\nThe big picture.\n')
   * await fs.writeFileAsync('docs/guides/setup.md', '# Setup\n\nInstall it.\n')
   *
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * await contentDb.readMultiple(['guides/intro', 'guides/setup'])
   * await contentDb.readMultiple([{ id: 'guides/intro' }], { include: ['Overview'], dividers: false })
   * ```
   */
  async readMultiple(ids: string[] | { id: string }[], options?: { exclude?: string[], include?: string[], meta?: boolean, leadingContent?: boolean, dividers?: boolean }): Promise<string> {
    const { dividers = true, ...readOptions } = options ?? {}
    const results = await Promise.all(
      ids.map(async (idOrObj) => {
        const docId = typeof idOrObj === 'string' ? idOrObj : idOrObj.id
        const content = await this.read(idOrObj, readOptions)
        if (dividers) {
          return `<!-- BEGIN: ${docId} -->\n${content}\n<!-- END: ${docId} -->`
        }
        return content
      })
    )
    return results.join('\n\n')
  }

  /**
   * Extracts the content between the H1 heading and the first H2 heading.
   * Returns an empty string if there's no leading content or no H2 sections.
   */
  private _getLeadingContent(doc: ReturnType<Collection['document']>): string {
    const h1 = doc.astQuery.headingsAtDepth(1)[0]
    const firstH2 = doc.astQuery.headingsAtDepth(2)[0]

    if (!h1 || !firstH2) return ''

    const betweenNodes = doc.astQuery.findBetween(h1, firstH2)
    if (!betweenNodes.length) return ''

    return doc.stringify({ type: 'root', children: betweenNodes } as any).trim()
  }

  /**
   * Build a markdown table of contents: one `## <Model plural>` heading per
   * model with a link list of its documents. Loads the collection if needed.
   * It returns the string and writes no file; `summarize()` writes the files.
   *
   * @returns The table of contents as a markdown string
   * @example
   * ```typescript
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * const toc = await contentDb.generateTableOfContents()
   * // ## Articles
   * //
   * // - [Spring Sale](./articles/spring-sale.md)
   * // - [Winter Hours](./articles/winter-hours.md)
   * //
   * // ## Bases
   * //
   * // - [Bicycle Shop Docs](./README.md)
   * //
   * // ## Other
   * //
   * // - [Repairs](./guides/repairs.md)
   * ```
   */
  async generateTableOfContents() {
	  if (!this.isLoaded) await this.load()
	  return this.collection.tableOfContents()
  }

  /**
   * Build a plain-text summary of every model: description, path prefix,
   * meta fields, sections and relationships. Loads the collection if needed.
   * It returns the string and writes no file.
   *
   * @param options - Pass `{}` for the default, or `{ includeIds: true }` to list each model's document ids. The argument is required
   * @returns The summary text
   * @example
   * ```typescript
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * const summary = await contentDb.generateModelSummary({})
   * // Collection: ./docs
   * // Root: /path/to/project/docs
   * // Items: 4
   * //
   * //   Model: Article
   * //     Description: A shop announcement
   * //     Path prefix: docs/articles/*.md
   * //     Meta: title(string), status(enum(`draft`, `published`))
   * ```
   */
  async generateModelSummary(options: any) {
	  if (!this.isLoaded) await this.load()
	  return this.collection.generateModelSummary(options)
  }

  /**
   * Generate the collection's documentation files, mirroring the contentbase
   * CLI's `cnotes summary` command. Writes `README.md` (model definitions
   * summary — an existing `## Overview` section is preserved) and
   * `TABLE-OF-CONTENTS.md` (document listing grouped by model) to the
   * collection root, and records both in feature state.
   *
   * @param options.includeIds - Include each model's matching document IDs in the summary (default: false)
   * @param options.toc - Also write TABLE-OF-CONTENTS.md (default: true)
   * @param options.tocTitle - Title heading for the table of contents (default: 'Table of Contents')
   * @returns The written file paths plus the generated summary and toc strings
   * @example
   * ```typescript
   * const fs = container.feature('fs')
   * await fs.ensureFolder('docs/articles')
   * await fs.writeFileAsync('docs/models.ts', [
   *   "import { defineModel, z } from 'contentbase'",
   *   "export const Article = defineModel('Article', {",
   *   "  prefix: 'articles',",
   *   "  description: 'A published article',",
   *   "  meta: z.object({ title: z.string().optional() }),",
   *   "})",
   * ].join('\n'))
   * await fs.writeFileAsync('docs/articles/first.md', '---\ntitle: First\n---\n\n# First\n\nHello.\n')
   *
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * const { readmePath, tocPath } = await contentDb.summarize()
   * console.log(readmePath) // .../docs/README.md
   * console.log(tocPath)    // .../docs/TABLE-OF-CONTENTS.md
   * ```
   */
  async summarize(options: { includeIds?: boolean; toc?: boolean; tocTitle?: string } = {}): Promise<{ readmePath: string; tocPath?: string; summary: string; toc?: string }> {
    if (!this.isLoaded) await this.load()

    const { includeIds = false, toc: writeToc = true, tocTitle = 'Table of Contents' } = options

    const summary = await this.collection.saveModelSummary({ includeIds })
    const readmePath = this.container.paths.resolve(this.collectionPath, 'README.md')
    this.state.set('modelSummary', summary)

    const result: { readmePath: string; tocPath?: string; summary: string; toc?: string } = { readmePath, summary }

    if (writeToc) {
      const toc = this.collection.tableOfContents({ title: tocTitle })
      const tocPath = this.container.paths.resolve(this.collectionPath, 'TABLE-OF-CONTENTS.md')
      await this.container.fs.writeFileAsync(tocPath, toc)
      this.state.set('tableOfContents', toc)
      result.tocPath = tocPath
      result.toc = toc
    }

    return result
  }
  
  get modelDefinitionTable(): Record<string, { description: string; glob: string; routePatterns: string[] }> {
    return Object.fromEntries(this.collection.modelDefinitions.map(d => {
      
      const prefixPattern = this.container.paths.relative(this.collection.resolve(d.prefix))

      return [d.name, {
        description: d.name === 'Base' ? 'Any markdown document not matched to a model' : d.description,
        glob: `${prefixPattern}/**/*.md`,
        routePatterns: Array(d.pattern).flatMap(p => p).filter(Boolean).map(p => `${prefixPattern}/${p}`)
      }]
    }))
  }
  
  get fileTree(): string {
    return this.collection.renderFileTree()
  }

  // ── Search Integration ─────────────────────────────────────────────

  private _semanticSearch: any = null
  private _indexEnsured = false
  private _keywordIndexEnsured = false

  /**
   * Resolve which embedding provider to use when none was explicitly configured.
   * Order: LUCA_EMBEDDING_PROVIDER env var → the provider an existing index for
   * this collection was built with → local if the llama-server stack (binary +
   * weights) is installed → openai.
   */
  private async _resolveEmbeddingProvider(): Promise<'local' | 'openai'> {
    const env = process.env.LUCA_EMBEDDING_PROVIDER
    if (env === 'local' || env === 'openai') return env

    // Reuse the provider an existing index was built with so we open the same
    // db file (the sqlite filename is namespaced by provider-model)
    const existing = this._existingIndexProvider()
    if (existing) return existing

    const { resolveModelPath, DEFAULT_LOCAL_MODEL } = await import('./semantic-search.js')
    const { installedBinaryPath } = await import('./llama-server.js')
    const localReady = installedBinaryPath() !== null && this.container.fs.exists(resolveModelPath(DEFAULT_LOCAL_MODEL))
    return localReady ? 'local' : 'openai'
  }

  /** Whether the given provider can actually generate embeddings right now. */
  private async _embeddingProviderReady(provider: 'local' | 'openai'): Promise<boolean> {
    if (provider === 'local') {
      const { resolveModelPath, DEFAULT_LOCAL_MODEL } = await import('./semantic-search.js')
      const { installedBinaryPath } = await import('./llama-server.js')
      return installedBinaryPath() !== null && this.container.fs.exists(resolveModelPath(DEFAULT_LOCAL_MODEL))
    }
    return Boolean(
      process.env.LUCA_EMBEDDING_API_KEY || process.env.OPENAI_API_KEY ||
      process.env.LUCA_EMBEDDING_BASE_URL || process.env.OPENAI_BASE_URL
    )
  }

  /** The directory where this collection's search index lives. */
  private _searchIndexDir(): string {
    const realPath = this.container.fs.realpath(this.collectionPath)
    const pathHash = this.container.utils.hashObject(realPath).slice(0, 12)
    return this.container.paths.resolve(this.container.os.homedir, '.luca', 'contentbase', pathHash)
  }

  /** Infer the provider of an existing index from its `search.{provider}-{model}.sqlite` filename. */
  private _existingIndexProvider(): 'local' | 'openai' | null {
    const dbDir = this._searchIndexDir()
    if (!this.container.fs.exists(dbDir)) return null
    try {
      const files: string[] = this.container.fs.readdirSync(dbDir)
      for (const f of files) {
        const match = f.match(/^search\.(local|openai)-.+\.sqlite$/)
        if (match) return match[1] as 'local' | 'openai'
      }
    } catch {}
    return null
  }

  /**
   * Lazily initialize the semanticSearch feature, attaching it to the container if needed.
   * The dbPath defaults to `~/.luca/contentbase/{hash}/search.sqlite` where hash is derived from the resolved collection path.
   */
  private async _getSemanticSearch(options?: { dbPath?: string; embeddingProvider?: string; embeddingModel?: string }) {
    if (this._semanticSearch?.state?.get('dbReady')) return this._semanticSearch

    // Dynamically import and attach SemanticSearch if not already registered
    const { SemanticSearch } = await import('./semantic-search.js')
    if (!this.container.features.available.includes('semanticSearch')) {
      ;(SemanticSearch as any).attach(this.container as any)
    }

    // Store search index in ~/.luca/contentbase/{hash}/ keyed by the real (symlink-resolved) collection path
    const dbPath = options?.dbPath ?? this.container.paths.resolve(this._searchIndexDir(), 'search.sqlite')
    const embeddingProvider = options?.embeddingProvider ?? await this._resolveEmbeddingProvider()
    this._semanticSearch = (this.container as any).feature('semanticSearch', {
      dbPath,
      embeddingProvider,
      ...(options?.embeddingModel ? { embeddingModel: options.embeddingModel } : {}),
    })

    await this._semanticSearch.initDb()
    return this._semanticSearch
  }

  /**
   * Check if a search index exists for this collection.
   */
  private _hasSearchIndex(): boolean {
    const realPath = this.container.fs.realpath(this.collectionPath)
    const pathHash = this.container.utils.hashObject(realPath).slice(0, 12)
    const dbDir = this.container.paths.resolve(this.container.os.homedir, '.luca', 'contentbase', pathHash)

    if (!this.container.fs.exists(dbDir)) return false

    try {
      const files = this.container.fs.readdirSync(dbDir)
      return files.some((f: string) => f.startsWith('search.') && f.endsWith('.sqlite'))
    } catch {
      return false
    }
  }

  /**
   * Ensure the search index exists and is up to date, generating embeddings
   * in-process via the semanticSearch feature. Called automatically by the
   * search methods — no external `cbase embed` step is required.
   *
   * Runs at most once per feature instance (subsequent searches skip the
   * staleness scan). If no embedding provider is available but an index
   * already exists on disk, the existing (possibly stale) index is used.
   * With no provider and no index, this throws with setup instructions.
   *
   * The keyword `search()` does not call this when there is no provider: it
   * stores the text alone and works with no model. Only `vectorSearch` and
   * `hybridSearch` need embeddings. A provider is one of: the local stack
   * (`luca setup --local-embeddings`), or `OPENAI_API_KEY` /
   * `LUCA_EMBEDDING_API_KEY` / `LUCA_EMBEDDING_BASE_URL`. The index file lives in `~/.luca/contentbase/<hash>/`, not
   * in the project.
   *
   * @param options.embeddingProvider - `'local'` or `'openai'`. Default: `LUCA_EMBEDDING_PROVIDER`, then the provider of an existing index, then local when it is installed, then openai
   * @param options.embeddingModel - Embedding model name (default: the provider's default)
   * @param options.onProgress - Called after each batch of 5 documents with `(indexed, total)`
   * @returns `{ indexed, total }`: documents embedded by this call, and documents in the collection. `{ indexed: 0, total: 0 }` when this instance already ran the check
   * @example
   * ```typescript
   * // (no-run) needs an embedding provider: local embeddings or an OpenAI-compatible key
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * try {
   *   const { indexed, total } = await contentDb.ensureSearchIndex()
   *   console.log(indexed, total) // 4 4 on the first run
   * } catch (error) {
   *   // 'No search index exists and no embedding provider is available to build one. ...'
   *   const matches = await contentDb.grep('bicycle') // works with no index
   * }
   * ```
   */
  async ensureSearchIndex(options?: { embeddingProvider?: string; embeddingModel?: string; onProgress?: (indexed: number, total: number) => void }): Promise<{ indexed: number; total: number }> {
    if (this._indexEnsured) return { indexed: 0, total: 0 }

    const provider = (options?.embeddingProvider as 'local' | 'openai' | undefined) ?? await this._resolveEmbeddingProvider()
    if (!await this._embeddingProviderReady(provider)) {
      if (this._hasSearchIndex()) {
        // Can't refresh embeddings, but the existing index is still searchable
        this._indexEnsured = true
        return { indexed: 0, total: 0 }
      }
      throw new Error(
        'No search index exists and no embedding provider is available to build one.\n' +
        'To fix, either:\n' +
        '  1. Run: luca setup --local-embeddings — installs the local embedding stack (llama-server + weights)\n' +
        '  2. Set OPENAI_API_KEY (or LUCA_EMBEDDING_API_KEY / LUCA_EMBEDDING_BASE_URL) to use an OpenAI-compatible endpoint'
      )
    }

    const result = await this.buildSearchIndex({ ...options, embeddingProvider: provider })
    this._indexEnsured = true
    return result
  }

  /**
   * BM25 keyword search across indexed documents.
   * Builds the search index automatically if it doesn't exist yet. It needs no
   * embedding provider: with none, the index holds the text only, and the
   * embeddings are added the first time a provider is there.
   *
   * The query is tried as SQLite FTS5 syntax first: words are ANDed and `OR`
   * works. Text that is not valid FTS5, such as a question with a `?` or a
   * word with a hyphen, is searched as plain words instead, any of them, best
   * match first. So a person's question can go in as it is.
   *
   * @param query - Keywords (`'bicycle'`, `'brake OR tube'`) or a plain question
   * @param options.limit - Maximum results (default: 10)
   * @param options.model - Only documents of this model name, for example `'Article'`
   * @param options.where - Exact match on top-level frontmatter fields, for example `{ status: 'draft' }`
   * @returns An array of `{ pathId, model, title, meta, score, snippet }`, best match first. `pathId` is the document id. `snippet` marks each matched word as `>>>word<<<`. `model` is `''` for a document that matches no model
   * @example
   * ```typescript
   * // (no-run) reads a docs folder
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * const results = await contentDb.search('bicycle', { limit: 5 })
   * // [
   * //   {
   * //     pathId: 'articles/spring-sale',
   * //     model: 'Article',
   * //     title: 'Spring Sale',
   * //     meta: { title: 'Spring Sale', status: 'published' },
   * //     score: 0.0000014660320207702294, // higher is better
   * //     snippet: '\n# Spring Sale\n\nEvery >>>bicycle<<< is ten percent off in April.\n',
   * //   },
   * //   ...
   * // ]
   * const body = await contentDb.read(results[0].pathId)
   * const drafts = await contentDb.search('shop', { model: 'Article', where: { status: 'draft' } })
   * ```
   */
  async search(query: string, options?: { limit?: number; model?: string; where?: Record<string, any> }) {
    await this._ensureKeywordIndex()
    const ss = await this._getSemanticSearch()
    return ss.search(query, options)
  }

  /**
   * Make the index good enough for a keyword search. With an embedding
   * provider this is the full `ensureSearchIndex()`. With none, it stores the
   * text of each new or changed document and no embeddings: matching words
   * needs only the text, so a keyword search must not fail for want of a model.
   */
  private async _ensureKeywordIndex(): Promise<void> {
    const provider = await this._resolveEmbeddingProvider()
    if (await this._embeddingProviderReady(provider)) {
      await this.ensureSearchIndex({ embeddingProvider: provider })
      return
    }
    if (this._keywordIndexEnsured) return
    if (!this.isLoaded) await this.load()

    const ss = await this._getSemanticSearch()
    const docs = this._collectDocumentInputs()
    ss.removeStale(docs.map((d: any) => d.pathId))
    for (const doc of docs) {
      if (!ss.needsReindex(doc)) continue
      // Drop the old row with its chunks: they hold embeddings of the old text.
      // `_needsEmbedding` then sees no chunks and embeds the document once a provider is there.
      ss.removeDocument(doc.pathId)
      ss.insertDocument(doc)
    }
    this._keywordIndexEnsured = true
  }

  /**
   * A search by meaning embeds the query, so it cannot run with no provider
   * even when an index is on disk. Say that, and what does work, before the
   * embedding call fails with an error about a missing client.
   */
  private async _requireEmbeddings(method: string): Promise<void> {
    if (await this._embeddingProviderReady(await this._resolveEmbeddingProvider())) return
    throw new Error(
      `${method} needs an embedding provider and none is available. search() matches words and works without one.\n` +
      'To fix, either:\n' +
      '  1. Run: luca setup --local-embeddings — installs the local embedding stack (llama-server + weights)\n' +
      '  2. Set OPENAI_API_KEY (or LUCA_EMBEDDING_API_KEY / LUCA_EMBEDDING_BASE_URL) to use an OpenAI-compatible endpoint'
    )
  }

  /** True when a document's text is stored but it has no embedded chunk: a keyword-only build put it there. */
  private _needsEmbedding(ss: any, doc: { pathId: string; content?: string }): boolean {
    if (!String(doc.content ?? '').trim()) return false
    return !ss.db.query('SELECT 1 FROM chunks WHERE path_id = ? AND embedding IS NOT NULL LIMIT 1').get(doc.pathId)
  }

  /**
   * Vector similarity search using embeddings.
   * Finds conceptually related documents even without keyword matches.
   * Builds the search index automatically if it doesn't exist yet. Every call
   * embeds the query, so it always needs a working embedding provider.
   *
   * @param query - Free text. Punctuation is fine here
   * @param options.limit - Maximum results (default: 10)
   * @param options.model - Only documents of this model name
   * @param options.where - Exact match on top-level frontmatter fields
   * @returns An array of `{ pathId, model, title, meta, score, snippet, matchedSection, headingPath }`, one entry per document. `score` is the cosine similarity. `snippet` is the first 200 characters of the best chunk, with no `>>>` markers
   * @example
   * ```typescript
   * // (no-run) needs an embedding provider
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * const results = await contentDb.vectorSearch('fixing a puncture', { limit: 2 })
   * // [
   * //   {
   * //     pathId: 'guides/repairs',
   * //     model: '',
   * //     title: 'Repairs',
   * //     meta: { title: 'Repairs', tags: ['workshop'] },
   * //     score: 0.5441439086770495,
   * //     snippet: 'Repairs > Flat Tires\n\nPatch the tube or replace it.',
   * //     matchedSection: 'Flat Tires',
   * //     headingPath: 'Flat Tires',
   * //   },
   * //   ...
   * // ]
   * ```
   */
  async vectorSearch(query: string, options?: { limit?: number; model?: string; where?: Record<string, any> }) {
    await this._requireEmbeddings('vectorSearch')
    await this.ensureSearchIndex()
    const ss = await this._getSemanticSearch()
    return ss.vectorSearch(query, options)
  }

  /**
   * Combined keyword + semantic search with Reciprocal Rank Fusion.
   * Best for general questions about the collection.
   * Builds the search index automatically if it doesn't exist yet. It needs a
   * working embedding provider. A query the keyword side cannot parse (a
   * question mark, a hyphen) is not an error here: the vector side still answers.
   *
   * @param query - Free text or a question
   * @param options.limit - Maximum results (default: 10)
   * @param options.model - Only documents of this model name
   * @param options.where - Exact match on top-level frontmatter fields
   * @returns An array with the same fields as `search`: `{ pathId, model, title, meta, score, snippet }`, plus `matchedSection` and `headingPath` when the vector side matched a section. `score` is the fused rank score (about 0.03 at most), not a similarity. A snippet has `>>>word<<<` markers only when the keyword side found the document
   * @example
   * ```typescript
   * // (no-run) needs an embedding provider
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * const results = await contentDb.hybridSearch('when does the shop close?', { limit: 3 })
   * for (const r of results) console.log(r.pathId, r.title, r.score)
   * // articles/winter-hours Winter Hours 0.01639344262295082
   * // README Bicycle Shop Docs 0.016129032258064516
   * // articles/spring-sale Spring Sale 0.015873015873015872
   * ```
   */
  async hybridSearch(query: string, options?: { limit?: number; model?: string; where?: Record<string, any>; ftsWeight?: number; vecWeight?: number }) {
    await this._requireEmbeddings('hybridSearch')
    await this.ensureSearchIndex()
    const ss = await this._getSemanticSearch()
    return ss.hybridSearch(query, options)
  }

  /**
   * Build the search index from all documents in the collection.
   * Chunks documents and generates embeddings. Only new and changed documents
   * are embedded unless `force` is set. Unlike `ensureSearchIndex`, it does not
   * check for a provider first: with none, the embedding call itself fails.
   *
   * @param options.force - Embed every document again, changed or not
   * @param options.embeddingProvider - `'local'` or `'openai'`
   * @param options.embeddingModel - Embedding model name
   * @param options.onProgress - Called after each batch of 5 documents with `(indexed, total)`
   * @returns `{ indexed, total }`: documents embedded by this call, and documents in the collection
   * @example
   * ```typescript
   * // (no-run) needs an embedding provider
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * const first = await contentDb.buildSearchIndex({
   *   onProgress: (indexed, total) => console.log(`${indexed}/${total}`),
   * })
   * console.log(first)  // { indexed: 4, total: 4 }
   * const second = await contentDb.buildSearchIndex()
   * console.log(second) // { indexed: 0, total: 4 } (nothing changed)
   * ```
   */
  async buildSearchIndex(options?: { force?: boolean; embeddingProvider?: string; embeddingModel?: string; onProgress?: (indexed: number, total: number) => void }) {
    if (!this.isLoaded) await this.load()

    const ss = await this._getSemanticSearch({
      embeddingProvider: options?.embeddingProvider,
      embeddingModel: options?.embeddingModel,
    })

    const docs = this._collectDocumentInputs()
    const toIndex = options?.force ? docs : docs.filter((doc: any) => ss.needsReindex(doc) || this._needsEmbedding(ss, doc))

    if (toIndex.length === 0) {
      this._indexEnsured = true
      return { indexed: 0, total: docs.length }
    }

    // Remove stale documents
    ss.removeStale(docs.map((d: any) => d.pathId))

    // Index in batches for progress reporting
    const batchSize = 5
    let indexed = 0
    for (let i = 0; i < toIndex.length; i += batchSize) {
      const batch = toIndex.slice(i, i + batchSize)
      await ss.indexDocuments(batch)
      indexed += batch.length
      options?.onProgress?.(indexed, toIndex.length)
    }

    this._indexEnsured = true
    return { indexed, total: docs.length }
  }

  /**
   * Rebuild the entire search index from scratch: empty it, then embed every document again.
   *
   * @param options - Same as `buildSearchIndex`, without `force`
   * @returns `{ indexed, total }`
   * @example
   * ```typescript
   * // (no-run) needs an embedding provider
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * const result = await contentDb.rebuildSearchIndex()
   * console.log(result) // { indexed: 4, total: 4 }
   * ```
   */
  async rebuildSearchIndex(options?: { embeddingProvider?: string; embeddingModel?: string; onProgress?: (indexed: number, total: number) => void }) {
    const ss = await this._getSemanticSearch({
      embeddingProvider: options?.embeddingProvider,
      embeddingModel: options?.embeddingModel,
    })
    await ss.reindex()
    return this.buildSearchIndex({ force: true, ...options })
  }

  /**
   * Get the current search index status. It reads only; it never builds.
   * Before the first search in this process, an index that exists on disk
   * reports `-1` for the three counts.
   *
   * @example
   * ```typescript
   * const fs = container.feature('fs')
   * await fs.ensureFolder('docs/guides')
   * await fs.writeFileAsync('docs/guides/repairs.md', '---\ntitle: Repairs\ntags: [workshop]\n---\n\n# Repairs\n\nHow we fix a bicycle.\n\n## Brakes\n\nAdjust the brake cable tension.\n')
   *
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * console.log(contentDb.searchIndexStatus.exists) // false until an index is built
   * // After a search or a build:
   * // { exists: true, documentCount: 4, chunkCount: 5, embeddingCount: 5,
   * //   lastIndexedAt: '2026-01-15T10:00:00.000Z', provider: 'local',
   * //   model: 'embedding-gemma-300M-Q8_0', dimensions: 768, dbSizeBytes: 4096 }
   * ```
   */
  get searchIndexStatus(): { exists: boolean; documentCount: number; chunkCount: number; embeddingCount: number; lastIndexedAt: any; provider: any; model: any; dimensions: number; dbSizeBytes: number } {
    if (!this._semanticSearch?.state?.get('dbReady')) {
      if (!this._hasSearchIndex()) {
        return { exists: false, documentCount: 0, chunkCount: 0, embeddingCount: 0, lastIndexedAt: null, provider: null, model: null, dimensions: 0, dbSizeBytes: 0 }
      }
      return { exists: true, documentCount: -1, chunkCount: -1, embeddingCount: -1, lastIndexedAt: null, provider: null, model: null, dimensions: 0, dbSizeBytes: 0 }
    }
    const stats = this._semanticSearch.getStats()
    return { exists: true, ...stats }
  }

  /**
   * Convert collection documents to DocumentInput format for the semantic search feature.
   */
  private _collectDocumentInputs() {
    const inputs: any[] = []
    for (const pathId of this.collection.available) {
      const doc = this.collection.document(pathId) as any
      const modelDef = (this.collection as any).findModelDefinition?.(pathId)

      // Extract sections from the document content using heading markers
      const sections: any[] = []
      const lines = doc.content.split('\n')
      let currentHeading: string | null = null
      let currentContent: string[] = []

      for (const line of lines) {
        const h2Match = line.match(/^## (.+)/)
        if (h2Match) {
          if (currentHeading) {
            sections.push({
              heading: currentHeading,
              headingPath: currentHeading,
              content: currentContent.join('\n').trim(),
              level: 2,
            })
          }
          currentHeading = h2Match[1].trim()
          currentContent = []
        } else if (currentHeading) {
          currentContent.push(line)
        }
      }
      if (currentHeading) {
        sections.push({
          heading: currentHeading,
          headingPath: currentHeading,
          content: currentContent.join('\n').trim(),
          level: 2,
        })
      }

      inputs.push({
        pathId,
        model: modelDef?.name ?? undefined,
        title: doc.title,
        slug: doc.slug,
        meta: doc.meta,
        content: doc.content,
        sections: sections.length > 0 ? sections : undefined,
      })
    }
    return inputs
  }

  /**
   * Returns an object with query builders keyed by model name (singular and plural, lowercased).
   *
   * Provides a convenient shorthand for querying without looking up model definitions manually.
   * Throws when the collection has not been loaded yet — models are discovered
   * at load time, so accessing `queries` earlier would return a silently empty map.
   *
   * @throws {Error} When the collection has not been loaded (call `await load()` first)
   * @example
   * ```typescript
   * // Given a collection whose models.ts defines an Article model:
   * const fs = container.feature('fs')
   * await fs.ensureFolder('docs/articles')
   * await fs.writeFileAsync('docs/models.ts', [
   *   "import { defineModel, z } from 'contentbase'",
   *   "export const Article = defineModel('Article', {",
   *   "  prefix: 'articles',",
   *   "  description: 'A published article',",
   *   "  meta: z.object({ title: z.string().optional() }),",
   *   "})",
   * ].join('\n'))
   * await fs.writeFileAsync('docs/articles/first.md', '---\ntitle: First\n---\n\n# First\n\nHello.\n')
   *
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * await contentDb.load()
   * // Keys are the lowercased model names, singular and plural
   * const allArticles = await contentDb.queries.articles.fetchAll()
   * const firstArticle = await contentDb.queries.article.first()
   * console.log(allArticles.map(doc => doc.id)) // ['articles/first']
   * ```
   */
  get queries(): Record<string, ReturnType<typeof this.query>> {
    if (!this.isLoaded) {
      throw new Error(
        'contentDb.queries: collection not loaded — call `await load()` first. ' +
        '`queries` is built from the models discovered at load time, so before load() it would be silently empty.'
      )
    }
    const queryChains: [string, ReturnType<typeof this.query>][] = []
    for (const modelName of this.modelNames) {
      const queryChain = this.query(this.models[modelName]!)
      const pluralized = this.container.utils.stringUtils.pluralize(modelName).toLowerCase()
      queryChains.push([modelName.toLowerCase(), queryChain])
      queryChains.push([pluralized, queryChain])
    }
    return Object.fromEntries(queryChains)
  }
  // ── Tool Methods ─────────────────────────────────────────────────
  // These methods are auto-bound as tool handlers by toTools() because
  // their names match the keys in static tools above.

  /**
   * Returns a high-level overview of the collection. Loads it if needed.
   * `models` counts documents per model; a document in a subfolder that
   * matches no model is in `totalDocuments` but in no model count.
   *
   * @returns `{ rootPath, totalDocuments, models, tree, hasSearchIndex }`
   * @example
   * ```typescript
   * const fs = container.feature('fs')
   * await fs.ensureFolder('docs/guides')
   * await fs.writeFileAsync('docs/guides/repairs.md', '---\ntitle: Repairs\ntags: [workshop]\n---\n\n# Repairs\n\nHow we fix a bicycle.\n\n## Brakes\n\nAdjust the brake cable tension.\n')
   *
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * const overview = await contentDb.getCollectionOverview()
   * // {
   * //   rootPath: '/path/to/project/docs',
   * //   totalDocuments: 1,
   * //   models: { Base: 1 },
   * //   tree: 'docs\n└── guides\n    └── repairs.md',
   * //   hasSearchIndex: false,
   * // }
   * console.log(overview.totalDocuments, overview.models)
   * ```
   */
  async getCollectionOverview() {
    if (!this.isLoaded) await this.load()

    const modelCounts: Record<string, number> = {}
    for (const def of this.collection.modelDefinitions) {
      const count = await this.collection.query(def).count()
      modelCounts[def.name] = count
    }

    return {
      rootPath: this.collectionPath,
      totalDocuments: this.available.length,
      models: modelCounts,
      tree: this.renderTree({ depth: 2 }),
      hasSearchIndex: this._hasSearchIndex(),
    }
  }

  /**
   * List document IDs, optionally filtered by model or glob. Loads the
   * collection if needed. The argument object is required: pass `{}` for all.
   *
   * @param args.model - Only documents of this model name
   * @param args.glob - Only ids that match this glob, relative to rootPath
   * @returns An array of document ids. An unknown model does not throw: it returns `{ error }`
   * @example
   * ```typescript
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * await contentDb.listDocuments({})
   * // ['README', 'articles/spring-sale', 'articles/winter-hours', 'guides/repairs']
   * await contentDb.listDocuments({ model: 'Article' })
   * // ['articles/spring-sale', 'articles/winter-hours']
   * await contentDb.listDocuments({ glob: 'guides/*' })
   * // ['guides/repairs']
   * await contentDb.listDocuments({ model: 'Nope' })
   * // { error: 'Unknown model "Nope". Available: Article, Base' }
   * ```
   */
  async listDocuments(args: { model?: string; glob?: string }) {
    if (!this.isLoaded) await this.load()

    let ids = this.available

    if (args.model) {
      const def = this.models[args.model]
      if (!def) return { error: `Unknown model "${args.model}". Available: ${this.modelNames.join(', ')}` }
      const instances = await this.collection.query(def).fetchAll()
      ids = instances.map((inst: any) => inst.id)
    }

    if (args.glob) {
      const matched = this.collection.matchPaths(args.glob)
      ids = ids.filter((id: string) => matched.includes(id))
    }

    return ids
  }

  /**
   * Read a single document with optional section filtering. This is the tool
   * form of `read()`: one args object in, the markdown string out.
   *
   * @param args.id - The document id, for example `'guides/repairs'`
   * @param args.include - Only these section headings
   * @param args.exclude - Leave out these section headings
   * @param args.meta - Include the YAML frontmatter (default: false)
   * @returns The document as a markdown string
   * @example
   * ```typescript
   * const fs = container.feature('fs')
   * await fs.ensureFolder('docs/guides')
   * await fs.writeFileAsync('docs/guides/repairs.md', '---\ntitle: Repairs\ntags: [workshop]\n---\n\n# Repairs\n\nHow we fix a bicycle.\n\n## Brakes\n\nAdjust the brake cable tension.\n')
   *
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * const text = await contentDb.readDocument({ id: 'guides/repairs', include: ['Brakes'] })
   * // '# Repairs\n\nHow we fix a bicycle.\n\n# Brakes\n\nAdjust the brake cable tension.\n'
   * // Note: an included section comes back one heading level up (## becomes #).
   * ```
   */
  async readDocument(args: { id: string; include?: string[]; exclude?: string[]; meta?: boolean }) {
    return this.read(args.id, args)
  }

  /**
   * Read multiple documents with optional section filtering. This is the tool
   * form of `readMultiple()`.
   *
   * @param args.ids - The document ids to read
   * @param args.include - Only these section headings, from each document
   * @param args.exclude - Leave out these section headings
   * @param args.meta - Include the YAML frontmatter
   * @returns One string: each document between `<!-- BEGIN: id -->` and `<!-- END: id -->` lines
   * @example
   * ```typescript
   * const fs = container.feature('fs')
   * await fs.ensureFolder('docs/guides')
   * await fs.writeFileAsync('docs/guides/repairs.md', '---\ntitle: Repairs\ntags: [workshop]\n---\n\n# Repairs\n\nHow we fix a bicycle.\n\n## Brakes\n\nAdjust the brake cable tension.\n')
   * await fs.writeFileAsync('docs/guides/wheels.md', '# Wheels\n\nTrue the wheel.\n')
   *
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * const text = await contentDb.readMultipleDocuments({ ids: ['guides/repairs', 'guides/wheels'] })
   * // <!-- BEGIN: guides/repairs -->
   * //
   * // # Repairs
   * // ...
   * // <!-- END: guides/repairs -->
   * //
   * // <!-- BEGIN: guides/wheels -->
   * // # Wheels
   * // ...
   * // <!-- END: guides/wheels -->
   * ```
   */
  async readMultipleDocuments(args: { ids: string[]; include?: string[]; exclude?: string[]; meta?: boolean }) {
    return this.readMultiple(args.ids, args)
  }

  /**
   * Describe one content model's shape (or every model when none is given).
   *
   * @param args.model - The model name. Leave it out to get an array with every model
   * @returns One description object, or an array of them. An unknown model returns `{ error }`
   * @example
   * ```typescript
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * const shape = await contentDb.describeContentModel({ model: 'Article' })
   * // {
   * //   name: 'Article',
   * //   description: 'A shop announcement',
   * //   pathPrefix: 'articles',
   * //   documentCount: 2,
   * //   metaFields: [
   * //     { name: 'title', type: 'string', required: false },
   * //     { name: 'status', type: 'enum(`draft`, `published`)', required: false, defaultValue: 'draft' },
   * //   ],
   * //   sections: [],
   * //   relationships: [],
   * // }
   * const all = await contentDb.describeContentModel() // an array, one entry per model
   * ```
   */
  async describeContentModel(args: { model?: string } = {}) {
    if (!this.isLoaded) await this.load()

    const describe = async (def: ModelDefinition) => ({
      name: def.name,
      description: def.name === 'Base' ? 'Any markdown document not matched to a model' : def.description,
      pathPrefix: def.prefix,
      documentCount: await this.collection.query(def).count(),
      metaFields: introspectMetaSchema(def.meta),
      sections: Object.keys(def.sections ?? {}),
      relationships: Object.keys(def.relationships ?? {}),
    })

    if (args.model) {
      const def = this.models[args.model]
      if (!def) return { error: `Unknown model "${args.model}". Available: ${this.modelNames.join(', ')}` }
      return describe(def)
    }

    return Promise.all(this.collection.modelDefinitions.map(describe))
  }

  /**
   * Query documents by model with filters, sort, limit. This is the tool form
   * of `query()`: the model is a NAME, and `where` and `sort` are JSON strings
   * (plain objects also work). It returns plain objects, not model instances,
   * and they do not carry the body: read that with `read(id)`.
   *
   * @param args.model - The model name, for example `'Article'`
   * @param args.where - Filter. Dot paths to values; a bare value means equals. Operators: $eq, $neq, $in, $notIn, $gt, $lt, $gte, $lte, $contains, $startsWith, $endsWith, $regex, $exists
   * @param args.sort - Sort, for example `'{"meta.title": "desc"}'`
   * @param args.limit - Maximum results
   * @param args.offset - Skip this many results
   * @param args.select - Only these fields; each key in the result is the path as you wrote it
   * @returns An array of `{ id, title, meta, createdAt, updatedAt, size }`. An unknown model returns `{ error }`
   * @example
   * ```typescript
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * await contentDb.queryDocuments({ model: 'Article', where: '{"meta.status": "published"}' })
   * // [{
   * //   id: 'articles/spring-sale',
   * //   title: 'Spring Sale',
   * //   meta: { title: 'Spring Sale', status: 'published' },
   * //   createdAt: '2026-01-15T10:00:00.000Z',
   * //   updatedAt: '2026-01-15T10:00:00.000Z',
   * //   size: 104,
   * // }]
   * await contentDb.queryDocuments({
   *   model: 'Article',
   *   sort: '{"meta.title": "desc"}',
   *   select: ['id', 'title', 'meta.status'],
   * })
   * // [{ id: 'articles/winter-hours', title: 'Winter Hours', 'meta.status': 'draft' },
   * //  { id: 'articles/spring-sale', title: 'Spring Sale', 'meta.status': 'published' }]
   * ```
   */
  async queryDocuments(args: { model: string; where?: string; sort?: string; limit?: number; offset?: number; select?: string[] }) {
    if (!this.isLoaded) await this.load()

    const def = this.models[args.model]
    if (!def) return { error: `Unknown model "${args.model}". Available: ${this.modelNames.join(', ')}` }

    let q = this.collection.query(def)

    if (args.where) {
      const where: Record<string, any> = typeof args.where === 'string' ? JSON.parse(args.where) : args.where
      // parseWhereClause turns operator objects ({"$in": [...]}) into conditions;
      // plain q.where(path, objectValue) would silently compare them as literal eq
      for (const cond of parseWhereClause(where)) {
        q = q.where(cond.path, cond.operator, cond.value)
      }
    }
    if (args.sort) {
      const sort: Record<string, string> = typeof args.sort === 'string' ? JSON.parse(args.sort) : args.sort
      for (const [path, dir] of Object.entries(sort)) {
        q = q.sort(path, dir as 'asc' | 'desc')
      }
    }
    if (args.limit) q = q.limit(args.limit)
    if (args.offset) q = q.offset(args.offset)

    const results = await q.fetchAll()

    return results.map((inst: any) => {
      const json = inst.toJSON()
      if (args.select?.length) {
        const picked: Record<string, any> = {}
        for (const field of args.select) {
          picked[field] = this.container.utils.lodash.get(json, field)
        }
        return picked
      }
      return json
    })
  }

  /**
   * Grep/text search across the collection. This is the tool form of `grep()`.
   * It needs no search index and no embeddings.
   *
   * @param args.pattern - A regex pattern
   * @param args.caseSensitive - Has no effect today: the search is always case sensitive. Call `grep({ pattern, ignoreCase: true })` for a case-insensitive search
   * @returns One `{ file, line, column, content }` object per matching line
   * @example
   * ```typescript
   * const fs = container.feature('fs')
   * await fs.ensureFolder('docs/guides')
   * await fs.writeFileAsync('docs/guides/repairs.md', '---\ntitle: Repairs\ntags: [workshop]\n---\n\n# Repairs\n\nHow we fix a bicycle.\n\n## Brakes\n\nAdjust the brake cable tension.\n')
   *
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * await contentDb.searchContent({ pattern: 'brake' })
   * // [{ file: 'docs/guides/repairs.md', line: 12, column: 12, content: 'Adjust the brake cable tension.' }]
   * ```
   */
  async searchContent(args: { pattern: string; caseSensitive?: boolean }) {
    return this.grep({
      pattern: args.pattern,
      caseSensitive: args.caseSensitive ?? false,
    } as GrepOptions)
  }

  /**
   * Hybrid semantic search that falls back to keyword search when there is
   * no embedding provider. The return shape depends on which one ran, so
   * check for `note` before you read the results.
   *
   * @param args.query - A question or topic in plain language
   * @param args.limit - Maximum results (default: 10)
   * @returns With an embedding provider: the `hybridSearch` array of `{ pathId, title, meta, score, snippet, ... }`. With none: `{ results, note }`, where `results` are keyword matches of the same shape (the words of the query, any of them, best match first)
   * @example
   * ```typescript
   * const fs = container.feature('fs')
   * await fs.ensureFolder('docs/guides')
   * await fs.writeFileAsync('docs/guides/repairs.md', '---\ntitle: Repairs\ntags: [workshop]\n---\n\n# Repairs\n\nHow we fix a bicycle.\n\n## Brakes\n\nAdjust the brake cable tension.\n')
   *
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * const found = await contentDb.semanticSearch({ query: 'how do I adjust the brakes', limit: 3 })
   * if (Array.isArray(found)) {
   *   for (const r of found) console.log(r.pathId, r.title) // guides/repairs Repairs
   * } else {
   *   console.log(found.note)    // 'Semantic search unavailable (no embedding provider) ...'
   *   console.log(found.results) // grep matches, often [] for a whole sentence
   * }
   * ```
   */
  async semanticSearch(args: { query: string; limit?: number }) {
    try {
      return await this.hybridSearch(args.query, { limit: args.limit ?? 10 })
    } catch {
      // A whole sentence as a grep pattern matches almost nothing. Match its words instead.
      const results = await this.search(args.query, { limit: args.limit ?? 10 })
      return {
        results,
        note: 'Semantic search unavailable (no embedding provider), so this is a keyword search on the words of the query. Run `luca setup --local-embeddings` or set OPENAI_API_KEY to search by meaning.',
      }
    }
  }

  /**
   * Validate a single document against its content model, returning
   * plain-language errors instead of raw Zod issues.
   *
   * The collection is refresh-loaded first so a document that was just
   * written or edited (by a file tool, an assistant, or another process)
   * is validated against its current on-disk content, and brand-new
   * documents are discovered.
   *
   * @param args.id - The document's path ID (a trailing `.md` is tolerated)
   * @returns `{ valid, model, errors }` where errors are human-readable strings
   * @example
   * ```typescript
   * const fs = container.feature('fs')
   * await fs.ensureFolder('docs/articles')
   * await fs.writeFileAsync('docs/models.ts', [
   *   "import { defineModel, z } from 'contentbase'",
   *   "export const Article = defineModel('Article', {",
   *   "  prefix: 'articles',",
   *   "  description: 'A published article',",
   *   "  meta: z.object({ status: z.enum(['draft', 'published']) }),",
   *   "})",
   * ].join('\n'))
   * await fs.writeFileAsync('docs/articles/first.md', '# First\n\nHello.\n')
   *
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * const result = await contentDb.validateDocument({ id: 'articles/first' })
   * console.log(result.valid)  // false
   * console.log(result.errors) // ['Missing required frontmatter field "status" ...']
   * ```
   */
  async validateDocument(args: { id: string }): Promise<{ valid: boolean; model: string | null; errors: string[]; note?: string }> {
    const id = args.id.replace(/\.md$/i, '').replace(/^\.?\/+/, '')

    if (!this.isLoaded) await this.load()
    await this.reload()

    if (!this.available.includes(id)) {
      return {
        valid: false,
        model: null,
        errors: [`Document "${id}" was not found in the collection. Check the path ID with listDocuments — IDs are relative to the collection root, without the .md extension.`],
      }
    }

    const def = this.collection.findModelDefinition(id)
    if (!def || def.name === 'Base') {
      return {
        valid: true,
        model: def?.name ?? null,
        errors: [],
        note: 'No content model matched this document, so there is no schema to validate against.',
      }
    }

    const errors = await this._validateAgainstModel(id, def)

    return {
      valid: errors.length === 0,
      model: def.name,
      errors,
    }
  }

  /**
   * Validate every document in the collection against its matched content
   * model, returning a summary with plain-language errors per invalid document.
   *
   * Documents that don't match any model (or only match the catch-all Base
   * model) are counted as skipped — there is no schema to check them against.
   *
   * @param args.model - Optionally restrict validation to one model's documents
   * @returns `{ valid, checked, skipped, invalid }` — `invalid` lists `{ id, model, errors }` per failing document
   * @example
   * ```typescript
   * const contentDb = container.feature('contentDb', { rootPath: './docs' })
   * const report = await contentDb.validateAllDocuments()
   * if (!report.valid) {
   *   for (const doc of report.invalid) console.log(doc.id, doc.errors)
   * }
   * ```
   */
  async validateAllDocuments(args: { model?: string } = {}): Promise<{ valid: boolean; checked: number; skipped: number; invalid: { id: string; model: string; errors: string[] }[] }> {
    if (!this.isLoaded) await this.load()
    await this.reload()

    if (args.model && !this.models[args.model]) {
      return {
        valid: false,
        checked: 0,
        skipped: 0,
        invalid: [{ id: '', model: args.model, errors: [`Unknown model "${args.model}". Available: ${this.modelNames.join(', ')}`] }],
      }
    }

    const invalid: { id: string; model: string; errors: string[] }[] = []
    let checked = 0
    let skipped = 0

    for (const id of this.available) {
      const def = this.collection.findModelDefinition(id)
      if (!def || def.name === 'Base') {
        skipped++
        continue
      }
      if (args.model && def.name !== args.model) continue

      const errors = await this._validateAgainstModel(id, def)
      checked++
      if (errors.length) invalid.push({ id, model: def.name, errors })
    }

    return { valid: invalid.length === 0, checked, skipped, invalid }
  }

  /**
   * Validate one document against a model definition, returning humanized
   * error strings. Uses contentbase's standalone validator (rather than the
   * model instance's validate()) because it also checks the H1 title and
   * prefixes section issues with their section key.
   */
  private async _validateAgainstModel(id: string, def: ModelDefinition): Promise<string[]> {
    const doc = this.collection.document(id)
    const result = (contentbaseExports as any).validateDocument(doc, def)
    return result.errors.map((issue: any) => this._humanizeValidationIssue(issue, def, doc.meta))
  }

  /**
   * Rewrite a Zod issue from contentbase's validator into plain language,
   * so non-developer consumers (assistants) can act on it without knowing
   * Zod's output format or the model definition internals.
   */
  private _humanizeValidationIssue(issue: any, def: ModelDefinition, docMeta?: Record<string, any>): string {
    const path: (string | number)[] = Array.isArray(issue.path) ? issue.path : []
    const message: string = issue.message ?? 'Invalid value'

    // Section-schema issues arrive prefixed with ['sections', key, ...]
    if (path[0] === 'sections') {
      const key = String(path[1] ?? '')
      const heading = (def as any).sections?.[key]?.heading ?? key
      const rest = path.slice(2).join('.')
      // An issue on the section's whole extracted value almost always means
      // the "## Heading" is absent or has no usable content
      if (!rest && (issue.code === 'too_small' || issue.code === 'invalid_type')) {
        return `Missing or empty required section "## ${heading}"`
      }
      return `Section "## ${heading}"${rest ? ` (${rest})` : ''}: ${message}`
    }

    // The validator's custom title issue is already human-readable
    if (path.length === 1 && path[0] === 'title' && issue.code === 'custom') {
      return message
    }

    const field = path.join('.') || '(document)'
    const expected = issue.expected
      ? String(issue.expected)
      : Array.isArray(issue.values) ? `one of ${issue.values.map((v: any) => JSON.stringify(v)).join(' | ')}` : ''
    const fieldAbsent = docMeta ? this.container.utils.lodash.get(docMeta, field) === undefined : false
    const isMissing = fieldAbsent || /required/i.test(message) || /received undefined/i.test(message)

    if (isMissing) {
      return `Missing required frontmatter field "${field}"${expected ? ` — expected ${expected}` : ''}`
    }
    return `Frontmatter field "${field}": ${message}`
  }
}

export default ContentDb
