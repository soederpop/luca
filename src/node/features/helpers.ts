import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import * as baseSchemas from '../../schemas/base.js'
import { Feature } from '../feature.js'
import { Feature as UniversalFeature } from '../../feature.js'
import { Client, clients } from '../../client.js'
import { allHelperInstances, Container } from '../../container.js'
import { NodeContainer } from '../container.js'
import { Bus } from '../../bus.js'
import { State } from '../../state.js'
import { SpeechToTextClient } from '../../clients/speech-to-text.js'
import { TextToSpeechClient } from '../../clients/text-to-speech.js'
import { TerminalCanvas, toRGB, lerpColor } from './terminal-canvas.js'
import * as voiceAudio from '../../voice/audio.js'
import * as voiceProtocol from '../../voice/protocol.js'
import type { Helper } from '../../helper.js'
import { RestClient } from '../../clients/rest.js'
import { GraphClient } from '../../clients/graph.js'
import { WebSocketClient } from '../../clients/websocket.js'
import { Server, servers } from '../../server.js'
import { ExpressServer } from '../../servers/express.js'
import { WebsocketServer } from '../../servers/socket.js'
import { Command, commands } from '../../command.js'
import { graftModule, isNativeHelperClass } from '../../graft.js'
import * as introspectionModule from '../../introspection/index.js'
import * as markdownEvalModule from '../../commands/lib/markdown-eval.js'
import { Endpoint, HttpError, endpoints } from '../../endpoint.js'
import { Selector, selectors } from '../../selector.js'
import type { Registry } from '../../registry.js'
import type { FileManager } from './file-manager.js'
import type { VM } from './vm.js'
import { resolve, isAbsolute } from 'path'

export const HelpersStateSchema = FeatureStateSchema.extend({
  discovered: z.record(z.string(), z.boolean()).default({}).describe('Which registry types have been discovered'),
  registered: z.array(z.string()).default([]).describe('Names of project-level helpers that were discovered (type.name)'),
})

export type HelpersState = z.infer<typeof HelpersStateSchema>

export const HelpersOptionsSchema = FeatureOptionsSchema.extend({
  rootDir: z.string().optional().describe('Root directory to scan for helper folders. Defaults to container.cwd'),
})

export type HelpersOptions = z.infer<typeof HelpersOptionsSchema>

export const HelpersEventsSchema = FeatureEventsSchema.extend({
  discovered: z.tuple([
    z.string().describe('Registry type that was discovered'),
    z.array(z.string()).describe('Names of newly registered helpers'),
  ]).describe('Emitted after a registry type has been discovered'),
  registered: z.tuple([
    z.string().describe('Registry type'),
    z.string().describe('Helper name'),
    z.any().describe('The helper class or module'),
  ]).describe('Emitted when a single helper is registered'),
})

type RegistryType = 'features' | 'clients' | 'servers' | 'commands' | 'endpoints' | 'selectors'

const ALL_TYPES: RegistryType[] = ['features', 'clients', 'servers', 'commands', 'endpoints', 'selectors']

const CLASS_BASED: RegistryType[] = ['features', 'clients', 'servers']

/** Entry-module filenames a plugin directory may provide, tried in order. */
const PLUGIN_ENTRY_CANDIDATES = ['luca.plugin.ts', 'plugin.ts']

/**
 * The Helpers feature is a unified gateway for discovering and registering
 * project-level helpers from conventional folder locations.
 *
 * It scans known folder names (features/, clients/, servers/, commands/, endpoints/, selectors/)
 * and handles registration differently based on the helper type:
 *
 * - Class-based (features, clients, servers): Dynamic import, validate subclass, register
 * - Config-based (commands, endpoints, selectors): Delegate to existing discovery mechanisms
 *
 * This is also the composition point for building your own plugin/registry systems
 * ("meta-discovery"): call `discover(type, { directory })` once per plugin folder to
 * load helpers from anywhere, not just the conventional locations. A missing directory
 * simply yields no helpers. See `assistantsManager` for a production example.
 *
 * Note: registries (`container.commands`, `container.features`, ...) are class
 * instances — enumerate them with `.available`, not `Object.keys()`.
 *
 * @example
 * ```typescript
 * const helpers = container.feature('helpers', { enable: true })
 *
 * // Discover all helper types
 * await helpers.discoverAll()
 *
 * // Discover a specific type
 * await helpers.discover('features')
 *
 * // Unified view of all available helpers
 * console.log(helpers.available)
 * ```
 *
 * @example
 * ```typescript
 * // Meta-discovery: load each plugin's commands from its own folder
 * for (const dir of ['./plugins/analytics/commands', './plugins/billing/commands']) {
 *   await container.helpers.discover('commands', { directory: dir })
 * }
 * console.log(container.commands.available) // all registered command names
 * ```
 */
export class Helpers extends Feature<HelpersState, HelpersOptions> {
  static override shortcut = 'features.helpers' as const
  static override description = 'Unified gateway for discovering and registering project-level helpers'
  static override stability = 'core' as const
  static override category = 'system' as const
  static override stateSchema = HelpersStateSchema
  static override optionsSchema = HelpersOptionsSchema
  static override eventsSchema = HelpersEventsSchema
  static { Feature.register(this, 'helpers') }

  /** In-flight or completed discovery promises, keyed by registry type */
  private _discoveryPromises: Map<string, Promise<string[]>> = new Map()
  /** Cached results from completed discoveries */
  private _discoveryResults: Map<string, string[]> = new Map()
  /** In-flight or completed discoverAll promise */
  private _discoverAllPromise: Promise<Record<string, string[]>> | null = null

  /**
   * Returns a mapping from registry type name to its registry singleton, base class, and conventional folder candidates.
   */
  private get registryMap(): Record<RegistryType, { registry: Registry<any>, baseClass: any, folders: string[] }> {
    return {
      features: { registry: this.container.features as any, baseClass: UniversalFeature, folders: ['features'] },
      clients: { registry: clients, baseClass: Client, folders: ['clients'] },
      servers: { registry: servers, baseClass: Server, folders: ['servers'] },
      commands: { registry: commands, baseClass: null, folders: ['commands'] },
      endpoints: { registry: endpoints, baseClass: null, folders: ['endpoints'] },
      selectors: { registry: selectors, baseClass: null, folders: ['selectors'] },
    }
  }

  /** The root directory to scan for helper folders. */
  get rootDir(): string {
    return this.options.rootDir || this.container.cwd
  }

  /**
   * Whether to use native `import()` for loading project helpers.
   * Never inside a compiled binary — a standalone executable cannot resolve
   * bare `import 'luca'` specifiers from disk files at runtime, so the VM's
   * virtual modules are the only working path there. In dev (running under
   * plain bun), native import is used when `luca` is resolvable in
   * `node_modules` under either package name.
   */
  get useNativeImport(): boolean {
    // Compiled binaries serve their bundled modules from a virtual filesystem
    // ($bunfs on posix, ~BUN on windows) — disk files imported natively from
    // there can't resolve bare package specifiers.
    if (import.meta.url.includes('$bunfs') || import.meta.url.includes('~BUN')) return false

    const nodeModules = resolve(this.rootDir, 'node_modules')
    return this.container.fs.exists(resolve(nodeModules, 'luca')) || this.container.fs.exists(resolve(nodeModules, '@soederpop', 'luca'))
  }

  /**
   * Whether a specific file or folder should load with native `import()`.
   * True only when {@link useNativeImport} is true AND the path sits inside
   * `rootDir`. The `node_modules` check is about the project root, so it says
   * nothing about files elsewhere: a native import of `~/.luca/commands/x.ts`
   * resolves `zod` from `~/.luca/node_modules`, which does not have it. Those
   * files go through the VM, which serves `zod` and `luca` itself, exactly as
   * the compiled binary does.
   *
   * @param target - Absolute path of the file or folder to load
   * @returns true to use native import, false to use the VM
   */
  shouldNativeImport(target: string): boolean {
    if (!this.useNativeImport) return false
    const root = resolve(this.rootDir)
    const abs = resolve(target)
    return abs === root || abs.startsWith(root.endsWith('/') ? root : root + '/')
  }


  /** Track whether we've seeded the VM with virtual modules */
  private _vmSeeded = false

  /**
   * Seeds the VM feature with virtual modules so that project-level files
   * can `import` / `require('luca')`, `zod`, etc. without
   * needing them in `node_modules`.
   *
   * Called automatically when `useNativeImport` is false.
   * Can also be called externally (e.g. from the CLI) to pre-seed before discovery.
   */
  seedVirtualModules(): void {
    if (this._vmSeeded) return
    this._vmSeeded = true

    const vm = this.container.feature('vm') as unknown as VM

    // Provide the full luca barrel — everything node.ts exports.
    // We build the exports object from the already-loaded modules in memory,
    // because importing node.ts here would construct a second container.
    // test/vm-luca-module-parity.test.ts fails when this list drifts from node.ts.
    const container = this.container
    const lucaExports: Record<string, any> = {
      // Core classes
      Feature: UniversalFeature,
      Container,
      NodeContainer,
      Bus,
      State,
      Endpoint,
      HttpError,
      TerminalCanvas,
      toRGB,
      lerpColor,
      createContainer() {
        console.warn(
          '[luca] createContainer() is unnecessary — import the default export instead.\n' +
          '       `import container from "luca"`\n' +
          '       For a separate instance, use container.subcontainer().'
        )
        return container
      },
      Helper: Object.getPrototypeOf(UniversalFeature.prototype).constructor,
      Client,
      Server,
      Command,
      Registry: Object.getPrototypeOf(this.container.features).constructor,

      // Utilities
      graftModule,
      isNativeHelperClass,

      // Registries
      features: this.container.features,
      clients,
      servers,
      commands,
      endpoints,
      selectors,

      // Registry classes
      ClientsRegistry: clients.constructor,
      CommandsRegistry: commands.constructor,
      EndpointsRegistry: endpoints.constructor,
      ServersRegistry: servers.constructor,
      SelectorsRegistry: selectors.constructor,
      FeaturesRegistry: this.container.features.constructor,

      // Helper subclasses
      Selector,
      RestClient,
      GraphClient,
      WebSocketClient,
      SpeechToTextClient,
      TextToSpeechClient,
      ExpressServer,
      WebsocketServer,

      // Voice audio and wire-protocol helpers
      ...voiceAudio,
      ...voiceProtocol,

      // The singleton container
      default: this.container,

      // Convenient feature instances
      fs: this.container.feature('fs'),
      ui: this.container.feature('ui'),
      vm,
      proc: this.container.feature('proc'),

      // Zod re-export
      z,
    }

    // Schemas
    // Every schema from schemas/base — statically imported so the compiled
    // binary bundles them. (A runtime require() here silently failed in the
    // binary, leaving CommandOptionsSchema undefined for VM-loaded commands.)
    const schemasModule: Record<string, any> = { CommandOptionsSchema: commands.baseClass?.optionsSchema || z.object({}) }
    Object.assign(lucaExports, baseSchemas)
    Object.assign(schemasModule, baseSchemas)

    vm.defineModule('luca', lucaExports)
    vm.defineModule('luca/schemas', schemasModule)
    vm.defineModule('luca/node', lucaExports)

    // Deep import paths AIs and developers might reach for.
    // luca/client must expose the concrete client classes too — the client
    // scaffold teaches `import { Client, RestClient } from 'luca/client'`.
    const clientModule = {
      Client, RestClient, GraphClient, WebSocketClient,
      clients,
      ClientsRegistry: clients.constructor,
      ClientStateSchema: (Client as any).stateSchema,
      ClientOptionsSchema: (Client as any).optionsSchema,
      ClientEventsSchema: (Client as any).eventsSchema,
      default: Client,
    }
    // Generated introspection files (`features/introspection.generated.ts`)
    // import setBuildTimeData from here. It must be the binary's own module so
    // the build-time data lands in the same __INTROSPECTION__ map that
    // interceptRegistration and `luca describe` read.
    vm.defineModule('luca/introspection', { ...introspectionModule, default: introspectionModule })
    vm.defineModule('@soederpop/luca/introspection', { ...introspectionModule, default: introspectionModule })

    // The fence classifier is the single source of truth for eval-mode
    // decisions; project endpoints (e.g. block-analysis surfaces) import it
    // by subpath, which the compiled binary can only serve as a virtual module.
    vm.defineModule('luca/commands/lib/markdown-eval', { ...markdownEvalModule, default: markdownEvalModule })

    vm.defineModule('luca/client', clientModule)
    vm.defineModule('luca/server', { Server, ServersRegistry: servers.constructor, default: Server })
    vm.defineModule('luca/clients/rest', { RestClient, default: RestClient })
    vm.defineModule('luca/clients/graph', { GraphClient, default: GraphClient })
    vm.defineModule('luca/clients/websocket', { WebSocketClient, default: WebSocketClient })
    vm.defineModule('luca/servers/express', { ExpressServer, default: ExpressServer })
    vm.defineModule('luca/servers/socket', { WebsocketServer, default: WebsocketServer })

    // Legacy package name aliases for backwards compatibility
    vm.defineModule('@soederpop/luca', lucaExports)
    vm.defineModule('@soederpop/luca/schemas', schemasModule)
    vm.defineModule('@soederpop/luca/node', lucaExports)
    vm.defineModule('@soederpop/luca/commands/lib/markdown-eval', { ...markdownEvalModule, default: markdownEvalModule })
    vm.defineModule('@soederpop/luca/client', clientModule)
    vm.defineModule('@soederpop/luca/server', { Server, ServersRegistry: servers.constructor, default: Server })
    vm.defineModule('@soederpop/luca/clients/rest', { RestClient, default: RestClient })
    vm.defineModule('@soederpop/luca/clients/graph', { GraphClient, default: GraphClient })
    vm.defineModule('@soederpop/luca/clients/websocket', { WebSocketClient, default: WebSocketClient })
    vm.defineModule('@soederpop/luca/servers/express', { ExpressServer, default: ExpressServer })
    vm.defineModule('@soederpop/luca/servers/socket', { WebsocketServer, default: WebsocketServer })

    // Full namespace so every zod v4 import style works in user code:
    // `import { z } from 'zod'`, `import * as z from 'zod'` (z.string() etc.),
    // and `import z from 'zod'` via the default export.
    vm.defineModule('zod', { ...z, z, default: z })

    // lodash-es — luca's own code already depends on it, so it's in the
    // binary. Expose it so VM-loaded project files (contentDb models,
    // docs/models.ts, luca run scripts) can `import { debounce } from 'lodash-es'`
    // without a local install.
    try {
      const lodash = require('lodash-es')
      vm.defineModule('lodash-es', { ...lodash, default: lodash })
      vm.defineModule('lodash', { ...lodash, default: lodash })
    } catch {}

    // contentbase — the document model library behind contentDb. Seeded here
    // (not only by contentDb's own lazy seeding) so ANY VM-loaded file can
    // `import { defineModel, z } from 'contentbase'` before contentDb has ever
    // been touched, and so the id is on the external list for the bundling
    // loader — otherwise a docs/models.ts bundled early inlines a second copy
    // of the library and its models register against a different Collection.
    try {
      const contentbase = require('contentbase')
      vm.defineModule('contentbase', { ...contentbase, default: contentbase })
    } catch {}

    // Note: 'luca/web' is deliberately NOT seeded. The VM runs in node, and
    // importing the web barrel executes the web features' static
    // Feature.register blocks, which write into the same global registries as
    // the node layer and clobber the node classes for shared ids ('helpers',
    // 'vm', 'esbuild', ...). Browser code should import luca/web via a real
    // bundler or esm.sh instead (see docs/tutorials/20-browser-esm.md).

    // React + ink must resolve to the binary's OWN copies. Without these,
    // the VM's bundling step inlines whatever react/ink it finds in a nearby
    // node_modules, and the ink feature's renderer and the user's components
    // end up on two different React instances — every hook then fails with
    // "Invalid hook call" / `isRawModeSupported === undefined`. Lazy so CLI
    // startup doesn't pay the react/ink import cost.
    vm.defineLazyModule('react', () => require('react'))
    vm.defineLazyModule('react/jsx-runtime', () => require('react/jsx-runtime'))
    vm.defineLazyModule('react/jsx-dev-runtime', () => require('react/jsx-dev-runtime'))
    // ink is async-only (top-level await in its dependency graph), so it can't
    // be required synchronously — the bridge hands out the ink feature's
    // already-loaded module. loadModuleExports() pre-loads it whenever a file
    // imports 'ink' directly, so this loader normally finds it ready.
    vm.defineLazyModule('ink', () => {
      const ink = this.container.feature('ink', { enable: true }) as any
      if (!ink.module) {
        throw new Error(
          "The 'ink' module loads asynchronously and isn't ready yet. " +
          "Run `await container.feature('ink', { enable: true }).loadModules()` before requiring 'ink', " +
          "or use the feature API directly (ink.components / ink.hooks / ink.render)."
        )
      }
      return ink.module
    })
  }

  /**
   * Returns all instantiated helper instances across all types, optionally filtered by class.
   *
   * @param FilterClass - When provided, only instances of this class are returned.
   *
   * @example
   * ```typescript
   * // All instances of any type
   * container.helpers.getInstances()
   *
   * // All Assistant instances
   * const assistants = container.helpers.getInstances(Assistant)
   * ```
   */
  getInstances(): Helper[]
  getInstances<T extends Helper>(FilterClass: new (...args: any[]) => T): T[]
  getInstances<T extends Helper>(FilterClass?: new (...args: any[]) => T): Helper[] | T[] {
    return FilterClass ? allHelperInstances(FilterClass) : allHelperInstances()
  }

  /**
   * Returns a unified view of all available helpers across all registries.
   * Each key is a registry type, each value is the list of helper names in that registry.
   *
   * @example
   * ```typescript
   * container.helpers.available
   * // { features: ['fs', 'git', ...], clients: ['rest', 'websocket'], ... }
   * ```
   */
  get available(): Record<string, string[]> {
    const result: Record<string, string[]> = {}
    for (const [type, { registry }] of Object.entries(this.registryMap)) {
      result[type] = registry.available
    }
    return result
  }

  /**
   * Resolves which conventional folder path exists for a given registry type.
   * Tries each candidate folder in order and returns the first one that exists.
   *
   * @param type - The registry type to resolve the folder for
   * @returns Absolute path to the folder, or null if none exist
   */
  private resolveFolderPath(type: RegistryType): string | null {
    const { folders } = this.registryMap[type]
    const { fs } = this.container

    for (const candidate of folders) {
      const dir = resolve(this.rootDir, candidate)
      if (fs.exists(dir)) {
        return dir
      }
    }

    return null
  }

  /**
   * Discover and register project-level helpers of the given type.
   *
   * Idempotent: the first caller triggers the actual scan. Subsequent callers
   * receive the cached results. If discovery is in-flight, callers await the
   * same promise — no duplicate work.
   *
   * @param type - Which type of helpers to discover
   * @param options - Optional overrides
   * @param options.directory - Override the directory to scan. A missing directory
   *   is not an error — it resolves to `[]`, same as when no conventional folder
   *   exists (a plugin that declares no commands/ folder is normal).
   * @returns Names of helpers that were discovered and registered
   *
   * @example
   * ```typescript
   * const names = await container.helpers.discover('features')
   * console.log(names) // ['myCustomFeature']
   * ```
   *
   * @example
   * ```typescript
   * // Meta-discovery: build a plugin system by scanning each plugin's folders.
   * // To enumerate a registry afterwards use `.available` — registries are class
   * // instances, so `Object.keys(container.commands)` will NOT list helper names.
   * const pluginDirs = [container.paths.resolve(container.feature('os').tmpdir, 'my-plugin')]
   * for (const plugin of pluginDirs) {
   *   await container.helpers.discover('commands', { directory: `${plugin}/commands` })
   * }
   * console.log(container.commands.available)
   * ```
   */
  async discover(type: RegistryType, options: { directory?: string } = {}): Promise<string[]> {
    // Key by type + resolved directory so that different directories
    // (e.g. project commands/ vs ~/.luca/commands/) are discovered independently
    // while concurrent calls to the same directory coalesce on one promise.
    // An explicit directory that doesn't exist behaves like the conventional
    // path with no folder: nothing to discover.
    const requestedDir = options.directory
    const dir = requestedDir
      ? (this.container.fs.exists(requestedDir) ? requestedDir : null)
      : this.resolveFolderPath(type)
    const cacheKey = requestedDir ? `${type}:${requestedDir}` : (dir ? `${type}:${dir}` : type)

    // Return cached results if already completed
    if (this._discoveryResults.has(cacheKey)) {
      return this._discoveryResults.get(cacheKey)!
    }

    // If in-flight, await the same promise
    if (this._discoveryPromises.has(cacheKey)) {
      return this._discoveryPromises.get(cacheKey)!
    }

    // An explicit directory that doesn't exist: nothing to discover — and no
    // falling back to the conventional folder, the caller asked for this one.
    if (requestedDir && !dir) {
      this._discoveryResults.set(cacheKey, [])
      return []
    }

    // First caller — start the work and store the promise
    const promise = this._doDiscover(type, { directory: dir || undefined })
    this._discoveryPromises.set(cacheKey, promise)

    const names = await promise

    // Cache the final results
    this._discoveryResults.set(cacheKey, names)

    return names
  }

  /**
   * Load one helper file written after discovery ran, and register it, with
   * no restart. For a feature, client or server whose file default-exports
   * its class. A helper that is registered already is not replaced: a new
   * version of it needs a new process.
   *
   * @param type - `features`, `clients` or `servers`
   * @param file - Absolute path of the source file
   * @returns The registry name of the helper
   *
   * @example
   * ```typescript
   * const { fs } = container
   * fs.ensureFolder('clients')
   * fs.writeFile('clients/shop.ts', [
   *   "import { Client, RestClient } from 'luca/client'",
   *   "export default class Shop extends RestClient {",
   *   "  static override shortcut = 'clients.shop'",
   *   "  static { Client.register(this, 'shop') }",
   *   "}",
   * ].join('\n'))
   * const name = await container.helpers.loadFile('clients', container.paths.resolve('clients/shop.ts'))
   * console.log(name, container.clients.has('shop')) // shop true
   * ```
   */
  async loadFile(type: RegistryType, file: string): Promise<string> {
    if (!CLASS_BASED.includes(type)) throw new Error(`loadFile takes features, clients or servers, not ${type}`)
    const { registry, baseClass } = this.registryMap[type]
    const mod = await this.loadModuleExports(file, { cacheBust: true })
    const ExportedClass = mod.default
    if (typeof ExportedClass !== 'function' || !isNativeHelperClass(ExportedClass, baseClass)) {
      throw new Error(`${file} does not default-export a ${type.replace(/s$/, '')} class`)
    }
    const shortcut = (ExportedClass as any).shortcut as string | undefined
    const name = shortcut ? shortcut.replace(`${type}.`, '') : this.fileNameToRegistryName(this.container.paths.parse(file).name)
    if (!registry.has(name)) registry.register(name, ExportedClass as any)
    const existing = this.state.get('registered') || []
    if (!existing.includes(`${type}.${name}`)) this.state.set('registered', [...existing, `${type}.${name}`])
    this.emit('registered' as any, type, name, ExportedClass)
    return name
  }

  /** Internal: performs the actual discovery work for a single type. */
  private async _doDiscover(type: RegistryType, options: { directory?: string } = {}): Promise<string[]> {
    const dir = options.directory || this.resolveFolderPath(type)

    if (!dir) {
      return []
    }

    let names: string[]

    if (CLASS_BASED.includes(type)) {
      names = await this.discoverClassBased(type, dir)
    } else {
      names = await this.discoverConfigBased(type, dir)
    }

    // Update state for observability
    const discovered = this.state.get('discovered') || {}
    this.state.set('discovered', { ...discovered, [type]: true })

    const existing = this.state.get('registered') || []
    this.state.set('registered', [...existing, ...names.map(n => `${type}.${n}`)])

    this.emit('discovered' as any, type, names)

    return names
  }

  /**
   * Discover all helper types from their conventional folder locations.
   *
   * Idempotent: safe to call from multiple places (luca.cli.ts, commands, etc.).
   * The first caller triggers discovery; all others receive the same results.
   *
   * @returns Map of registry type to discovered helper names
   *
   * @example
   * ```typescript
   * const results = await container.helpers.discoverAll()
   * // { features: ['myFeature'], clients: [], servers: [], commands: ['deploy'], endpoints: [] }
   * ```
   */
  async discoverAll(): Promise<Record<string, string[]>> {
    if (this._discoverAllPromise) {
      return this._discoverAllPromise
    }

    this._discoverAllPromise = this._doDiscoverAll()
    return this._discoverAllPromise
  }

  /** Internal: performs the actual discoverAll work. */
  private async _doDiscoverAll(): Promise<Record<string, string[]>> {
    const results: Record<string, string[]> = {}

    for (const type of ['features', 'clients', 'servers', 'commands', 'endpoints', 'selectors'] as RegistryType[]) {
      results[type] = await this.discover(type)
    }

    return results
  }

  /** In-flight or completed plugin loads, keyed by resolved plugin directory */
  private _pluginLoads: Map<string, Promise<Record<string, string[]>>> = new Map()

  /**
   * Resolve a plugin name or path to an existing plugin directory.
   *
   * Resolution order:
   * 1. Anything that looks like a path (absolute, `./relative`, `~/...`, or containing a slash)
   *    is resolved directly (relative paths against the container cwd)
   * 2. A bare name resolves to the `~/.luca/plugins/<name>` convention
   *
   * @param nameOrPath - Plugin name (looked up in ~/.luca/plugins) or a directory path
   * @returns The absolute plugin directory path, or null when no directory exists
   *
   * @example
   * ```typescript
   * container.helpers.resolvePluginDir('agentic-loop') // ~/.luca/plugins/agentic-loop (if it exists)
   * ```
   */
  resolvePluginDir(nameOrPath: string): string | null {
    if (!nameOrPath || typeof nameOrPath !== 'string') return null

    const expanded = nameOrPath.startsWith('~/')
      ? resolve(this.container.feature('os').homedir, nameOrPath.slice(2))
      : nameOrPath

    const looksLikePath = isAbsolute(expanded) || expanded.startsWith('.') || expanded.includes('/')
    const dir = looksLikePath
      ? resolve(this.container.cwd, expanded)
      : resolve(this.container.feature('os').homedir, '.luca', 'plugins', expanded)

    return this.container.fs.exists(dir) ? dir : null
  }

  /**
   * Load a plugin directory into the container. A plugin is any folder that follows
   * the standard luca project layout — its `features/`, `clients/`, `servers/`,
   * `commands/`, `endpoints/`, and `selectors/` subfolders are discovered and
   * registered, exactly as if they lived in the current project.
   *
   * If the plugin provides an entry module (`luca.plugin.ts` or `plugin.ts`), it is
   * loaded after discovery and its `attach(container, context)` (or `main(container,
   * context)`) export is called with `context.pluginDir` set to the plugin's absolute
   * directory — the hook for anything beyond the standard folders (assistants,
   * workflows, contexts, ...).
   *
   * Idempotent per resolved directory: concurrent and repeated calls coalesce on the
   * same load. Bare names resolve through the `~/.luca/plugins/<name>` convention
   * (see resolvePluginDir); the `LUCA_PLUGINS` env var and `container.use('<name>')`
   * both route here.
   *
   * @param nameOrPath - Plugin name (in ~/.luca/plugins) or a directory path
   * @param options - Extra options passed through to the plugin's entry module context
   * @returns Map of registry type to helper names discovered from the plugin
   *
   * @example
   * ```typescript
   * // (no-run) needs a plugin folder in ~/.luca/plugins
   * // ~/.luca/plugins/my-plugin is a checkout (or symlink) of a luca project
   * await container.helpers.usePlugin('my-plugin')
   * container.commands.available // now includes the plugin's commands
   * ```
   */
  async usePlugin(nameOrPath: string, options: any = {}): Promise<Record<string, string[]>> {
    const dir = this.resolvePluginDir(nameOrPath)

    if (!dir) {
      throw new Error(
        `Plugin '${nameOrPath}' not found. Expected a directory at ~/.luca/plugins/${nameOrPath} or a valid path.`
      )
    }

    if (this._pluginLoads.has(dir)) {
      return this._pluginLoads.get(dir)!
    }

    const load = this._doUsePlugin(nameOrPath, dir, options)
    this._pluginLoads.set(dir, load)
    return load
  }

  /** Internal: performs the actual plugin load for a resolved directory. */
  private async _doUsePlugin(name: string, dir: string, options: any): Promise<Record<string, string[]>> {
    const results: Record<string, string[]> = {}

    for (const type of ALL_TYPES) {
      results[type] = await this.discover(type, { directory: resolve(dir, type) })
    }

    for (const candidate of PLUGIN_ENTRY_CANDIDATES) {
      const entryPath = resolve(dir, candidate)
      if (!this.container.fs.exists(entryPath)) continue

      const mod = await this.loadModuleExports(entryPath)
      const exports = (mod?.default && (typeof mod.default.attach === 'function' || typeof mod.default.main === 'function'))
        ? mod.default
        : mod

      const context = { ...options, pluginName: name, pluginDir: dir, discovered: results }

      if (typeof exports?.attach === 'function') {
        await exports.attach(this.container, context)
      } else if (typeof exports?.main === 'function') {
        await exports.main(this.container, context)
      }
      break
    }

    return results
  }

  /**
   * Look up a helper class by type and name.
   *
   * @param type - The registry type (features, clients, servers, commands, endpoints)
   * @param name - The helper name within that registry
   * @returns The helper constructor
   *
   * @example
   * ```typescript
   * const FsClass = container.helpers.lookup('features', 'fs')
   * ```
   */
  lookup(type: RegistryType, name: string): any {
    const { registry } = this.registryMap[type]
    return registry.lookup(name)
  }

  /**
   * Get the introspection description for a specific helper.
   *
   * @param type - The registry type
   * @param name - The helper name
   * @returns Markdown description of the helper's interface
   *
   * `type` is the plural registry name: 'features', 'clients', 'servers', 'commands', 'endpoints' or 'selectors'.
   * Throws when the name is not registered; the error lists the names that are.
   *
   * @example
   * ```typescript
   * const helpers = container.feature('helpers')
   * const markdown = helpers.describeHelper('features', 'fs')
   * // => '# FS (features.fs)\n\n> Stability: `core`\n\nThe FS feature provides methods for ...'
   * ```
   */
  describeHelper(type: RegistryType, name: string): string {
    const { registry } = this.registryMap[type]
    return registry.describe(name)
  }

  /**
   * Load a module either via native `import()` or the VM's virtual module system.
   * Uses the same per-path `shouldNativeImport` check as discovery to decide the loading strategy.
   *
   * Prefer this over a raw dynamic `import()` when loading project files: it works
   * both in dev and inside the compiled `luca` binary (where project modules must
   * go through the VM), so plugin loaders built on it don't break in production.
   *
   * @param absPath - Absolute path to the module file
   * @param options - Optional settings
   * @param options.cacheBust - When true, appends a timestamp query to bypass the native import cache (useful for hot reload)
   * @returns The module's exports
   *
   * @example
   * ```typescript
   * const fs = container.feature('fs')
   * await fs.writeFileAsync('greeter.ts', 'export const greeting = "hello"\nexport function greet(name: string) { return greeting + " " + name }\n')
   *
   * // The path must be absolute
   * const mod = await container.helpers.loadModuleExports(container.paths.resolve('greeter.ts'))
   * console.log(mod.greet('Ada')) // 'hello Ada'
   * ```
   */
  async loadModuleExports(absPath: string, options?: { cacheBust?: boolean }): Promise<Record<string, any>> {
    if (this.shouldNativeImport(absPath)) {
      const importPath = options?.cacheBust ? `${absPath}?t=${Date.now()}` : absPath
      const mod = await import(importPath)
      return mod
    }

    this.seedVirtualModules()
    const vm = this.container.feature('vm') as unknown as VM

    // Direct `import ... from 'ink'` resolves through the lazy 'ink' virtual
    // module, which can only hand out an already-loaded instance (ink can't be
    // required synchronously). Pre-load it when the source references it.
    try {
      const src = String(this.container.fs.readFile(absPath) ?? '')
      if (/(from\s*['"]ink['"]|require\(\s*['"]ink['"]\s*\)|import\(\s*['"]ink['"]\s*\))/.test(src)) {
        await (this.container.feature('ink', { enable: true }) as any).loadModules()
      }
    } catch {
      // sniffing is best-effort — loadModule reports real read errors itself
    }

    return vm.loadModule(absPath)
  }

  /**
   * Discovers class-based helpers (features, clients, servers) from a directory.
   * Uses fileManager when available (fast in git repos), falls back to Glob.
   */
  private async discoverClassBased(type: RegistryType, dir: string): Promise<string[]> {
    const { registry, baseClass } = this.registryMap[type]
    const discovered: string[] = []

    // Load build-time introspection data before importing helpers so that
    // interceptRegistration() can merge JSDoc descriptions from the generated file.
    const introspectionFile = resolve(dir, 'introspection.generated.ts')
    try {
      if (this.container.fs.exists(introspectionFile)) {
        // loadModuleExports, not a raw import(): in the compiled binary project
        // TS files only load through the VM, and the generated file's
        // `luca/introspection` import must resolve to the binary's own module
        // so it writes into the live __INTROSPECTION__ map.
        await this.loadModuleExports(introspectionFile)
      }
    } catch {}

    // Use the fileManager index only if something else already built it —
    // discovery must not trigger a full-project index just to scan a few
    // helper dirs. Otherwise fall through to the dir-scoped fs.walk below.
    let files: string[] = []
    const defaultDir = this.resolveFolderPath(type)
    const isOverrideDir = !defaultDir || resolve(dir) !== resolve(defaultDir)
    try {
      const fm = this.container.feature('fileManager', { enable: true }) as unknown as FileManager
      if (!fm.isStarted) throw new Error('fileManager not started')
      const absPatterns = [`${dir}/*.ts`, `${dir}/**/*.ts`]
      // Only use relative patterns when rootDir matches the container cwd,
      // otherwise the fileManager (rooted in cwd) returns files from the
      // wrong project which then get resolved against this.rootDir.
      // Never use them for an explicit directory override — they would leak
      // the project's own helpers into the override scan.
      const useRelative = this.rootDir === this.container.cwd && !isOverrideDir
      const relPatterns = useRelative ? [`${type}/*.ts`, `${type}/**/*.ts`] : []
      const matched = fm.match([...absPatterns, ...relPatterns])
      files = matched.map((f: string) => f.startsWith('/') ? f : resolve(this.rootDir, f))
      // fileManager only indexes tracked files — keep only results under the
      // requested dir so untracked override dirs fall through to fs.walk.
      const dirPrefix = resolve(dir) + '/'
      files = files.filter((f: string) => resolve(f).startsWith(dirPrefix))
    } catch {}

    // Fall back to fs.walk if fileManager found nothing
    if (files.length === 0) {
      const { fs } = this.container
      const walked = await fs.walkAsync(dir, { include: ['**/*.ts'] })
      files = walked.files
    }

    for (const absPath of files) {
      const { name: fileName } = this.container.paths.parse(absPath)

      if (fileName.includes('.test.') || fileName.includes('.spec.') || fileName.includes('.generated')) {
        continue
      }
      try {
        const mod = await this.loadModuleExports(absPath)
        const ExportedClass = mod.default || mod

        // Class-based: default export is a subclass of the base
        if (typeof ExportedClass === 'function' && isNativeHelperClass(ExportedClass, baseClass)) {
          const shortcut = ExportedClass.shortcut as string | undefined
          const registryName = shortcut
            ? shortcut.replace(`${type}.`, '')
            : this.fileNameToRegistryName(fileName)

          discovered.push(registryName)

          if (!registry.has(registryName)) {
            registry.register(registryName, ExportedClass)
            this.emit('registered' as any, type, registryName, ExportedClass)
          }
        } else {
          // Module-based: graft exports onto a generated subclass
          const moduleExports = mod.default && typeof mod.default === 'object' ? mod.default : mod
          const isGraftable = (
            moduleExports.description !== undefined ||
            moduleExports.stateSchema !== undefined ||
            moduleExports.optionsSchema !== undefined ||
            typeof moduleExports.run === 'function' ||
            typeof moduleExports.handler === 'function'
          )

          if (isGraftable) {
            const registryName = this.fileNameToRegistryName(fileName)
            const GraftedClass = graftModule(baseClass, moduleExports, registryName, type as any)

            discovered.push(registryName)

            if (!registry.has(registryName)) {
              registry.register(registryName, GraftedClass as any)
              this.emit('registered' as any, type, registryName, GraftedClass)
            }
          }
        }

      } catch (err: any) {
        if (err.message?.includes('name collision')) {
          throw err
        }
        console.warn(`Helpers gateway: failed to load ${type} from ${absPath}: ${err.message}`)
      }
    }

    return discovered
  }

  /**
   * Discovers config-based helpers (commands, endpoints) by delegating
   * to existing discovery mechanisms.
   */
  private async discoverConfigBased(type: RegistryType, dir: string): Promise<string[]> {
    const { registry } = this.registryMap[type]
    const beforeNames = new Set(registry.available)

    if (type === 'commands') {
      if (this.shouldNativeImport(dir)) {
        await commands.discover({ directory: dir })
      } else {
        await this.discoverCommandsViaVM(dir)
      }
    } else if (type === 'endpoints') {
      await this.discoverEndpoints(dir)
    } else if (type === 'selectors') {
      if (this.shouldNativeImport(dir)) {
        await selectors.discover({ directory: dir })
      } else {
        await this.discoverSelectorsViaVM(dir)
      }
    }

    const afterNames = new Set(registry.available)
    return [...afterNames].filter(n => !beforeNames.has(n))
  }

  /**
   * Discovers commands using the VM's virtual module system.
   * Mirrors CommandsRegistry.discover() but uses vm.loadModule() instead of import().
   */
  private async discoverCommandsViaVM(dir: string): Promise<void> {
    this.seedVirtualModules()
    const { fs } = this.container
    // Commands are top-level only (not recursive) — walk and filter to *.ts in the immediate dir
    const walked = await fs.walkAsync(dir, { include: ['*.ts'] })
    const tsFiles = walked.files
      .map(f => this.container.paths.parse(f))
      .filter(p => p.dir === dir) // top-level only
      .map(p => p.base)

    for (const file of tsFiles) {
      if (file === 'index.ts') continue

      const absPath = resolve(dir, file)
      const name = file.replace(/\.ts$/, '')

      if (commands.has(name)) continue

      try {
        const mod = await this.loadModuleExports(absPath)

        // 1. Class-based: default export extends Command
        if (isNativeHelperClass(mod.default, Command)) {
          const ExportedClass = mod.default
          if (!ExportedClass.shortcut || ExportedClass.shortcut === 'commands.base') {
            ExportedClass.shortcut = `commands.${name}`
          }
          if (!ExportedClass.commandDescription && ExportedClass.description) {
            ExportedClass.commandDescription = ExportedClass.description
          }
          commands.register(name, ExportedClass)
          continue
        }

        const commandModule = mod.default || mod

        // 2. Module-based with `run` export (new SimpleCommand pattern)
        if (typeof commandModule.run === 'function') {
          const Grafted = graftModule(Command as any, commandModule, name, 'commands')
          commands.register(name, Grafted as any)
          continue
        }

        // 3. Legacy: `handler` export
        if (typeof commandModule.handler === 'function') {
          const Grafted = graftModule(Command as any, {
            description: commandModule.description,
            argsSchema: commandModule.argsSchema,
            positionals: commandModule.positionals ?? mod.positionals,
            handler: commandModule.handler,
          }, name, 'commands')
          commands.register(name, Grafted as any)
          continue
        }

        // 4. Plain default-exported function: export default async function name(options, context)
        if (typeof mod.default === 'function' && !isNativeHelperClass(mod.default, Command)) {
          const Grafted = graftModule(Command as any, {
            description: mod.description || '',
            argsSchema: mod.argsSchema,
            positionals: mod.positionals,
            handler: mod.default,
          }, name, 'commands')
          commands.register(name, Grafted as any)
        }
      } catch (err: any) {
        console.warn(`Helpers gateway: failed to load command from ${absPath}: ${err.message}`)
      }
    }
  }

  /**
   * Discovers selectors using the VM's virtual module system.
   * Mirrors discoverCommandsViaVM but uses selectors registry and Selector base class.
   */
  private async discoverSelectorsViaVM(dir: string): Promise<void> {
    this.seedVirtualModules()
    const { fs } = this.container
    const walked = await fs.walkAsync(dir, { include: ['*.ts'] })
    const tsFiles = walked.files
      .map(f => this.container.paths.parse(f))
      .filter(p => p.dir === dir)
      .map(p => p.base)

    for (const file of tsFiles) {
      if (file === 'index.ts') continue

      const absPath = resolve(dir, file)
      const name = file.replace(/\.ts$/, '')

      if (selectors.has(name)) continue

      try {
        const mod = await this.loadModuleExports(absPath)

        // 1. Class-based: default export extends Selector
        if (isNativeHelperClass(mod.default, Selector)) {
          const ExportedClass = mod.default
          if (!ExportedClass.shortcut || ExportedClass.shortcut === 'selectors.base') {
            ExportedClass.shortcut = `selectors.${name}`
          }
          selectors.register(name, ExportedClass)
          continue
        }

        const selectorModule = mod.default || mod

        // 2. Module-based with `run` export
        if (typeof selectorModule.run === 'function') {
          const Grafted = graftModule(Selector as any, selectorModule, name, 'selectors')
          selectors.register(name, Grafted as any)
        }
      } catch (err: any) {
        console.warn(`Helpers gateway: failed to load selector from ${absPath}: ${err.message}`)
      }
    }
  }

  /**
   * Discovers endpoints from a directory, registering them for discoverability.
   * Actual mounting to an express server is handled separately by ExpressServer.useEndpoints().
   */
  private async discoverEndpoints(dir: string): Promise<void> {
    const { fs } = this.container
    const walked = await fs.walkAsync(dir, { include: ['**/*.ts'] })

    for (const file of walked.files) {
      try {
        const mod = await this.loadModuleExports(file)
        const endpointModule = mod.default || mod

        if (endpointModule.path && typeof endpointModule.path === 'string') {
          const name = endpointModule.path.replace(/^\//, '').replace(/\//g, '_') || this.container.paths.parse(file).name

          if (!endpoints.has(name)) {
            // Import the module so it's available, but don't mount it to a server
            // The express server's useEndpoints() handles the actual mounting
          }
        }
      } catch (err: any) {
        console.warn(`Helpers gateway: failed to load endpoint from ${file}: ${err.message}`)
      }
    }
  }

  /**
   * Check if a class is a subclass of a given base class by walking the prototype chain.
   * Uses identity comparison first, then falls back to name comparison to handle
   * cross-module boundaries (e.g. compiled binary vs dynamically imported modules
   * that resolve to separate module instances of the same class).
   */
  private isSubclassOf(candidate: any, base: any): boolean {
    if (!candidate || !base) return false
    if (candidate === base) return true

    let proto = Object.getPrototypeOf(candidate)
    while (proto) {
      if (proto === base || (base.name && proto.name === base.name)) return true
      proto = Object.getPrototypeOf(proto)
    }
    return false
  }

  /**
   * Convert a kebab-case or snake_case filename to a camelCase registry name.
   */
  private fileNameToRegistryName(fileName: string): string {
    return fileName
      .replace(/[-_](.)/g, (_, c: string) => c.toUpperCase())
      .replace(/^(.)/, (_, c: string) => c.toLowerCase())
  }
}

export default Helpers