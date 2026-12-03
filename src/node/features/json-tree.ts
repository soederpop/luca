import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema } from '../../schemas/base.js'
import { Feature } from "../feature.js";
import { camelCase, omit, set } from 'lodash-es';

/**
 * Zod schema for the JsonTree feature state.
 * Extends FeatureStateSchema and allows any additional string-keyed properties for tree data.
 */
export const JsonTreeStateSchema = FeatureStateSchema.extend({}).catchall(z.any())
export type JsonTreeState = z.infer<typeof JsonTreeStateSchema>

/**
 * JsonTree Feature - A powerful JSON file tree loader and processor
 * 
 * This feature provides functionality to recursively load JSON files from a directory structure
 * and build a hierarchical tree representation. It automatically processes file paths to create
 * a nested object structure where file paths become object property paths.
 * 
 * **Key Features:**
 * - Recursive JSON file discovery in directory trees
 * - Automatic path-to-property mapping using camelCase conversion
 * - Integration with FileManager for efficient file operations
 * - State-based tree storage and retrieval
 * - Native JSON parsing for optimal performance
 * 
 * **Path Processing:**
 * Files are processed to create a nested object structure:
 * - Directory names become object properties (camelCased)
 * - File names become the final property names (without .json extension)
 * - Nested directories create nested objects
 * 
 * This feature is on-demand: enable it explicitly before use. The tree starts
 * empty and stays empty until you call `loadTree`. The `tree` getter returns a
 * clean view of your loaded data — it filters out the internal `enabled` state
 * property, so you only ever see JSON you loaded, never framework bookkeeping.
 *
 * **Directory Structure Example:**
 * ```
 * data/
 *   users/
 *     profiles.json    -> tree.data.users.profiles
 *     settings.json    -> tree.data.users.settings
 *   config/
 *     app-config.json  -> tree.data.config.appConfig
 * ```
 *
 * @example
 * ```typescript
 * const fs = container.feature('fs')
 * fs.ensureFile('data/users/profiles.json', '[{ "name": "Ada" }]')
 * fs.ensureFile('data/shop-hours.json', '{ "open": true }')
 *
 * // On-demand: enable it explicitly first.
 * const jsonTree = container.feature('jsonTree', { enable: true })
 * jsonTree.tree // => {} (empty until loaded)
 *
 * // loadTree(folder, key): each file becomes a camelCased property path under `key`.
 * // It returns the whole tree, the same object as jsonTree.tree.
 * const tree = await jsonTree.loadTree('data', 'appData')
 * // => { appData: { shopHours: { open: true }, users: { profiles: [{ name: 'Ada' }] } } }
 * jsonTree.tree.appData.users.profiles[0].name // => 'Ada'
 *
 * // Without a key, the first segment of the folder path is used: tree.data
 * await jsonTree.loadTree('data')
 * ```
 * 
 * @template T - The state type, defaults to JsonTreeState
 * @extends {Feature<T>}
 */
export class JsonTree<T extends JsonTreeState = JsonTreeState> extends Feature<T> {
  static { Feature.register(this, 'jsonTree') }
  /** The shortcut path for accessing this feature */
  static override shortcut = "features.jsonTree" as const
  static override stability = 'stable' as const
  static override category = 'content-nlp' as const
  static override stateSchema = JsonTreeStateSchema
  static override optionsSchema = FeatureOptionsSchema

  /**
   * Loads a tree of JSON files from the specified base path and stores them in state.
   * 
   * This method recursively scans the provided directory for JSON files, processes their
   * content, and builds a hierarchical object structure. File paths are converted to
   * camelCase property names, and the resulting tree is stored in the feature's state.
   * 
   * **Processing Steps:**
   * 1. Uses FileManager to discover all .json files recursively
   * 2. Reads each file's content using the file system feature
   * 3. Parses JSON content using native JSON.parse()
   * 4. Converts file paths to nested object properties
   * 5. Stores the complete tree in feature state
   * 
   * **Path Transformation:**
   * - Removes the base path prefix from file paths
   * - Converts directory/file names to camelCase
   * - Creates nested objects based on directory structure
   * - Removes .json file extension
   * 
   * **Example Transformation:**
   * ```
   * config/
   *   database/
   *     production.json  -> tree.config.database.production
   *     staging.json     -> tree.config.database.staging
   *   api/
   *     endpoints.json   -> tree.config.api.endpoints
   * ```
   * 
   * @param basePath - The root directory path to scan for JSON files
   * @param key - The key to store the tree under in state (defaults to first segment of basePath)
   * @returns Promise resolving to the complete tree object
   *
   * @throws {Error} When `basePath` does not exist (a typo'd path is not the same as an empty directory — use {@link loadTreeIfExists} for the tolerant version), or when FileManager fails to start or files cannot be read/parsed
   *
   * @example
   * ```typescript
   * // Given a directory of JSON files (create one for the demo —
   * // writeFile does not create parent dirs, so ensure the folder first):
   * const fs = container.feature('fs')
   * fs.ensureFolder('settings/database')
   * fs.writeFile('settings/database/production.json', JSON.stringify({ host: 'db.example.com', port: 5432 }))
   *
   * // Load all JSON files from the 'settings' directory into state.settings
   * await jsonTree.loadTree('settings');
   *
   * // Access the loaded data — file paths become camelCased property paths
   * const dbConfig = jsonTree.tree.settings.database.production;
   * console.log(dbConfig.host); // 'db.example.com'
   *
   * // Load the same folder again under a custom key
   * await jsonTree.loadTree('settings', 'configuration');
   * ```
   */
  async loadTree(basePath: string, key: string = basePath.split('/')[0]!) {
    const { container } = this  ;
    const fileManager = container.feature("fileManager");
    const fileSystem = container.feature("fs");

    if (!fileSystem.exists(basePath)) {
      throw new Error(
        `jsonTree.loadTree: base path does not exist: '${basePath}' (resolved to '${container.paths.resolve(basePath)}'). ` +
        `Use loadTreeIfExists() if a missing directory should yield an empty tree.`
      )
    }

    await fileManager.start()

    // Use the FileManager to find all JSON files in the tree.
    const jsonFiles = fileManager.matchFiles([`${basePath}/**/*.json`]);

    let filePaths: string[] = jsonFiles.filter(Boolean).flatMap((f: any) => f?.relativePath ? [f.relativePath] : [])

    // fileManager only indexes git-tracked files — fall back to fs.walk so
    // untracked files and non-git directories load too
    if (filePaths.length === 0 && fileSystem.exists(basePath)) {
      const walked = fileSystem.walk(basePath, { include: ['**/*.json'], relative: true })
      filePaths = walked.files.map((f: string) => `${basePath}/${f}`)
    }

    const tree: any = {};

    for (const relativePath of filePaths) {
      const fileContent = fileSystem.readFile(relativePath);
      const fileData = JSON.parse(String(fileContent));
      const path = relativePath
        .replace(/\.json$/, "")
        .replace(basePath + "/", "")
        .split("/")
        .filter((v) => v?.length)
        .map((p) => camelCase(p));
      set(tree, path, fileData);
    }

    // @ts-ignore-next-line
    this.setState({ ...this.tree, [key]: tree });

    return this.tree;
  }

  /**
   * Like {@link loadTree}, but tolerant of a missing base path: when
   * `basePath` does not exist, an empty tree is stored under `key` and no
   * error is thrown. Use this for optional config directories; use
   * `loadTree()` when the directory is expected to exist, so a typo'd path
   * fails loudly instead of returning a silent empty tree.
   *
   * @param basePath - The root directory path to scan for JSON files
   * @param key - The key to store the tree under in state (defaults to first segment of basePath)
   * @returns Promise resolving to the complete tree object (with `tree[key]` empty when the path is missing)
   *
   * @example
   * ```typescript
   * // A missing directory yields an empty tree instead of throwing
   * await jsonTree.loadTreeIfExists('optional-overrides', 'overrides');
   * console.log(jsonTree.tree.overrides); // {}
   * ```
   */
  async loadTreeIfExists(basePath: string, key: string = basePath.split('/')[0]!) {
    const fileSystem = this.container.feature("fs");

    if (!fileSystem.exists(basePath)) {
      // @ts-ignore-next-line
      this.setState({ ...this.tree, [key]: {} });
      return this.tree;
    }

    return this.loadTree(basePath, key);
  }

  /**
   * Gets the current tree data, excluding the 'enabled' state property.
   * 
   * Returns a clean copy of the tree data without internal state management properties.
   * This provides access to only the JSON tree data that has been loaded through loadTree().
   * 
   * @returns The tree object containing all loaded JSON data, organized by keys
   * 
   * @example
   * ```typescript
   * const fs = container.feature('fs')
   * fs.ensureFile('data/users.json', '[{ "name": "Ada" }]')
   * fs.ensureFile('settings/database.json', '{ "host": "localhost" }')
   *
   * await jsonTree.loadTree('data');
   * await jsonTree.loadTree('settings', 'appConfig');
   *
   * const allTrees = jsonTree.tree;
   * // Returns: {
   * //   data: { users: [{ name: 'Ada' }] },
   * //   appConfig: { database: { host: 'localhost' } }
   * // }
   *
   * // Access specific trees
   * const userData = jsonTree.tree.data.users;
   * const dbConfig = jsonTree.tree.appConfig.database;
   * console.log(allTrees)
   * ```
   */
  get tree() {
    return omit(this.state.current, 'enabled');
  }
}

export default JsonTree