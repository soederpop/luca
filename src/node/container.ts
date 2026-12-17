import { Container, type ContainerState } from "../container";
import { ContainerDescriber } from "../container-describer";
import { State } from "../state";
import type { FeatureOptions } from "./feature";
import { features, Feature } from "./feature";
import type { AvailableFeatures } from "../feature";
import { Client, type ClientsInterface } from "../client";
import "../clients/rest";
import "../clients/graph";
import "../clients/websocket";
import "../clients/socketio";
import "../clients/speech-to-text";
import "../clients/text-to-speech";
import { Server, type ServersInterface } from "../server";
import "../servers/express";
import "../servers/socket";
import "../servers/mcp";
import "../servers/llm-proxy";
import { Command, type CommandsInterface } from "../command";
import { Endpoint, type EndpointsInterface } from "../endpoint";
import { Selector, type SelectorsInterface } from "../selector";

import minimist from "minimist";
import { omit, kebabCase, camelCase, mapKeys, castArray } from "lodash-es";
import { PROJECT_FILE, fallbackManifest, readManifestIn } from "./project-manifest";
import { basename, dirname as nodeDirname, parse, relative, resolve, join } from "path";

// All feature side-effect imports, type re-exports, and the
// GeneratedNodeFeatures interface come from the generated barrel.
// Regenerate with `bun run build:feature-barrel` after adding a feature.
import "./features.generated";

// describe --query runs on bun:sqlite, so only the node container can load it.
ContainerDescriber.searchLoader = () => import('../describe-search.js')

export * from "./features.generated";
import type {
  GeneratedNodeFeatures,
  ChildProcess,
  ContainerLink,
  DiskCache,
  FileManager,
  FS,
  Git,
  GoogleAuth,
  GoogleCalendar,
  GoogleDocs,
  GoogleDrive,
  GoogleMail,
  GoogleSheets,
  Grep,
  Helpers,
  Ink,
  IpcSocket,
  Networking,
  NLP,
  Opener,
  OS,
  PackageFinder,
  Postgres,
  ProcessManager,
  Python,
  Redis,
  Repl,
  Scheduler,
  Sqlite,
  Store,
  StoreHandle,
  StoreHandleOptions,
  Telegram,
  Transpiler,
  TTS,
  UI,
  Vault,
  VM,
  YamlTree,
} from "./features.generated";

export { State };

export { features, Feature };

export type { FeatureOptions };

const baseArgv = minimist(process.argv.slice(2)) as Record<string, any> & {
  _: string[];
  cwd?: string;
};
const argv = {
  ...baseArgv,
  ...mapKeys(omit(baseArgv, "_"), (_, key) => camelCase(kebabCase(key))),
};

declare module "../container" {
  interface ContainerArgv {
    cwd?: string;
    _?: string[];
    enable?: string | string[];
  }
}

export interface NodeFeatures extends GeneratedNodeFeatures {}

export type ClientsAndServersInterface = ClientsInterface & ServersInterface & CommandsInterface & EndpointsInterface & SelectorsInterface;

export interface NodeContainer extends ClientsAndServersInterface {}

/*
export interface NodeContainerState extends ContainerState {
  // in luca.cli.ts you can set this to true and instead of displaying the help screen
  // it will emit a 'commandMissing' event with the command name and args
  // so that you can handle it however you want.  This allows for a CLI dx like
  // luca literally type whatever you want and if your project wants to try and do
  // something with it, it will try and do it.
  captureMissingCommands?: boolean;
}
*/

/**
 * Server-side container for Node.js and Bun environments. Extends the base Container with
 * file system access, process management, git integration, and other server-side capabilities.
 *
 * Auto-enables core features on construction: fs, proc, git, grep, os, networking, ui, vm, transpiler, helpers.
 * Also attaches Client, Server, Command, Endpoint, and Selector helper types, providing
 * `container.client()`, `container.server()`, `container.command()`, etc. factory methods.
 *
 * @example
 * ```ts
 * import container from 'luca/node'
 *
 * // File operations
 * const content = container.fs.readFile('README.md')
 *
 * // Path utilities (scoped to cwd)
 * const full = container.paths.resolve('src/index.ts')
 *
 * // Create a REST client
 * const api = container.client('rest', { baseURL: 'https://api.example.com' })
 *
 * // Start an Express server
 * const app = container.server('express', { port: 3000 })
 * await app.start()
 * ```
 */
export class NodeContainer<
  Features extends NodeFeatures = NodeFeatures,
  K extends ContainerState = ContainerState
> extends Container<Features, K> {
  fs!: FS;
  git!: Git;
  grep!: Grep;
  proc!: ChildProcess;
  os!: OS;
  networking!: Networking;
  ui!: UI;

  vm!: VM;

  fileManager?: FileManager;
  ipcSocket?: IpcSocket;
  yamlTree?: YamlTree;
  packageFinder?: PackageFinder;
  repl?: Repl;
  transpiler?: Transpiler;
  diskCache?: DiskCache;
  scheduler?: Scheduler;
  vault?: Vault;
  python?: Python;
  ink?: Ink;
  telegram?: Telegram;
  opener?: Opener;
  postgres?: Postgres;
  sqlite?: Sqlite;
  googleAuth?: GoogleAuth;
  googleDrive?: GoogleDrive;
  googleSheets?: GoogleSheets;
  googleCalendar?: GoogleCalendar;
  googleDocs?: GoogleDocs;
  googleMail?: GoogleMail;
  nlp?: NLP;
  processManager?: ProcessManager;
  tts?: TTS;
  helpers!: Helpers;
  containerLink?: ContainerLink;
  redis?: Redis;
  /** The enabled store feature instance attaches here (plural — `store()` is the factory method) */
  stores?: Store;

  constructor(options: any = {}) {
    super({ cwd: process.cwd(), ...argv, ...options });

    // Bun loads .env from cwd automatically; no dotenv needed.

    this.feature("fs", { enable: true });
    this.feature("proc", { enable: true });
    this.feature("git", { enable: true });
    this.feature("grep", { enable: true });
    this.feature("os", { enable: true });
    this.feature("networking", { enable: true });
    this.feature("ui", { enable: true });
    this.feature("vm", { enable: true, context: {} });
    this.feature("transpiler", { enable: true });
    this.feature("helpers", { enable: true });

    const enable = castArray(this.options.enable)
      .filter((v) => v && v?.length)
      .map((v) => v as keyof AvailableFeatures);

    enable.forEach((feature) => {
      if (this.features.has(feature)) {
        this.feature(feature, { enable: true });
      }
    });

    if (this.isBun) {
	    this.addContext('Bun', Bun)
    }

    this.use(Client).use(Server).use(Command).use(Endpoint).use(Selector);
  }

  override get Feature() {
    return Feature;
  }

  /** Returns the current working directory, from options or process.cwd(). */
  get cwd(): string {
    return this.options.cwd || process.cwd();
  }

  /**
   * Open a named cross-process store — durable JSON state shared safely
   * between separate luca invocations (a server and its sibling CLI commands,
   * a fleet manager and its `stop` command, etc.).
   *
   * Sugar for `container.feature('store').open(name, options)`. The backing
   * file is plain JSON under `.luca/store/` (project scope by default), and
   * `update()` does a locked read-modify-write so concurrent processes can't
   * clobber each other's writes. See `luca describe store` for the full API
   * and the state-store decision guide.
   *
   * @param name - The store's name; becomes the filename `<name>.json`
   * @param options - Schema, initial value, scope ('project' | 'machine' | 'tmp'), lock tuning
   * @returns A store handle with `read` / `write` / `update` / `delete`
   *
   * @example
   * ```typescript
   * const stats = container.store('proxy-stats', {
   *   schema: z.object({ hits: z.number().default(0) }),
   * })
   * await stats.update(s => { s.hits++ })
   * console.log((await stats.read()).hits)
   * ```
   */
  store<T = any>(name: string, options: StoreHandleOptions<T> = {}): StoreHandle<T> {
    return (this.feature('store') as Store).open<T>(name, options)
  }

  /**
   * What this project is and how it is set up: `luca.yml` over `package.json`,
   * from the nearest folder, at or above the cwd, that has either file.
   * Settings are also under `luca` (`manifest.luca.codingAssistant`), whichever
   * file they came from. With no file, the folder name and version 0.0.0.
   */
  get manifest(): Record<string, any> {
    const found = [PROJECT_FILE, 'package.json']
      .map((file) => this.fs.findUp(file))
      .filter((path): path is string => !!path)
      .map((path) => nodeDirname(path))
      // Both are the cwd or above it, so the longer path is the nearer folder.
      .sort((a, b) => b.length - a.length)[0]
    const manifest = found ? readManifestIn(this, found) : null
    return manifest ?? { ...fallbackManifest(this, this.cwd), _loadingError: 'No luca.yml or package.json found' }
  }

  /**
   * The manifest of one folder, without looking in the folders above it.
   *
   * @param dir - The folder to read (defaults to the cwd)
   * @returns `luca.yml` over `package.json`, or null when the folder has neither
   *
   * @example
   * ```ts
   * container.readManifest()?.name // 'bike-shop', or undefined with no manifest here
   * container.readManifest('/path/with/no/manifest') // => null
   * ```
   */
  readManifest(dir: string = this.cwd): Record<string, any> | null {
    return readManifestIn(this, resolve(this.cwd, dir));
  }

  /** Returns the parsed command-line arguments (from minimist). */
  get argv(): Record<string, any> & { _: string[] } {
    return this.options as any;
  }

  /** @internal shared shutdown promise + cleanup stack for runUntilShutdown */
  private _shutdownState?: { promise: Promise<void>; cleanups: Array<() => void | Promise<void>> };

  /**
   * Keep the process alive until SIGINT/SIGTERM, then run cleanup and exit 0.
   *
   * The blessed pattern for long-running commands (servers, watchers, daemons):
   * call it as the last statement of your handler instead of hand-rolling
   * `await new Promise(() => {})` plus signal wiring. Multiple calls share one
   * shutdown promise; cleanups run LIFO with a 5s guard, and a second signal
   * exits immediately.
   *
   * Command handlers receive it on their context: `context.runUntilShutdown(cleanup)`.
   *
   * @param cleanup - Optional async cleanup to run on shutdown (close servers, remove state files)
   *
   * @example
   * ```typescript
   * const server = container.server('express', { port: 4000 })
   * await server.start()
   * await container.runUntilShutdown(async () => { await server.stop() })
   * ```
   */
  runUntilShutdown(cleanup?: () => void | Promise<void>): Promise<void> {
    if (!this._shutdownState) {
      const cleanups: Array<() => void | Promise<void>> = [];
      const promise = new Promise<void>(() => {}); // held open until a signal exits the process

      let shuttingDown = false;
      const onSignal = async () => {
        if (shuttingDown) process.exit(1); // second signal: exit immediately
        shuttingDown = true;

        const timer = setTimeout(() => process.exit(0), 5000);
        // LIFO — later-registered cleanups depend on earlier-started resources
        for (const fn of [...cleanups].reverse()) {
          try {
            await fn();
          } catch (err: any) {
            console.error(`Cleanup error: ${err?.message || err}`);
          }
        }
        clearTimeout(timer);
        process.exit(0);
      };

      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);

      this._shutdownState = { promise, cleanups };
    }

    if (cleanup) this._shutdownState.cleanups.push(cleanup);
    return this._shutdownState.promise;
  }

  /** Returns URL utility functions for parsing URIs. */
  get urlUtils(): { parse: (uri: string) => ParsedUrl } {
    return { parse: parseUrl }
  }

  /** Returns path utility functions scoped to the current working directory (cwd, join, resolve, relative, dirname, parse). */
  get paths(): { cwd: string; dirname: (path: string) => string; join: (...paths: string[]) => string; resolve: (...paths: string[]) => string; relative: (...paths: string[]) => string; basename: typeof basename; parse: typeof parse } {
    const { cwd } = this;
    return {
      // Agents reach for paths.cwd instead of container.cwd — make both work.
      cwd,
      // Node's dirname semantics: dirname('foo.txt') === '.' (never '' —
      // parse(path).dir returns '' for bare filenames, which is falsy and
      // silently breaks branches like `if (paths.dirname(f))`).
      dirname(path: string) {
        return nodeDirname(path)
      },
      join(...paths: string[]) {
        return resolve(cwd, ...paths)
      },
      resolve(...paths: string[]) {
        return resolve(cwd, ...paths);
      },
      relative(...paths: string[]) {
        // Two-arg form behaves like Node's path.relative(from, to):
        // relative('/tmp/a', '/tmp/a/b') === 'b'. Relative bases resolve against cwd.
        if (paths.length >= 2) {
          const [base, ...rest] = paths;
          return relative(resolve(cwd, base!), resolve(cwd, ...rest));
        }
        // Single-arg form: target relative to the container cwd.
        return relative(cwd, resolve(cwd, ...paths));
      },
      basename,
      parse
    };
  }
  
  /** 
   * In your project's luca.cli.ts you can call this method and pass it a function
  *  and when you call an invalid command, the function will be called with the command name and args
  *  this allows you to define your own DX behavior for handling unknown commands in your project
    *  
    * This is a special luca cli hook.  The function will be called with { words: string[], phrase: string, argv: any } 
  */
  private onMissingCommand(handler: any) {
    // @ts-ignore
    this.state.set('missingCommandHandler', handler)
    
    return this
  }
}

/** The legacy url.parse() result shape, kept so urlUtils.parse callers don't break. */
export type ParsedUrl = {
  protocol: string | null
  slashes: boolean | null
  auth: string | null
  host: string | null
  port: string | null
  hostname: string | null
  hash: string | null
  search: string | null
  query: string | null
  pathname: string | null
  path: string | null
  href: string
}

// Same shape as node's url.parse(), built on WHATWG URL. url.parse() is
// deprecated (DEP0169) and prints a warning the first time it runs.
// WHATWG URL rejects relative input, so relative URIs parse against a
// throwaway base and the host fields stay null, matching the legacy output.
function parseUrl(uri: string): ParsedUrl {
  const isAbsolute = /^[a-z][a-z0-9+.-]*:/i.test(uri)
  let u: URL
  try {
    u = isAbsolute ? new URL(uri) : new URL(uri, 'http://relative.invalid')
  } catch {
    return { protocol: null, slashes: null, auth: null, host: null, port: null, hostname: null, hash: null, search: null, query: null, pathname: uri, path: uri, href: uri }
  }
  const search = u.search || null
  const hash = u.hash || null
  if (!isAbsolute) {
    const pathname = uri.startsWith('/') ? u.pathname : u.pathname.slice(1)
    const path = pathname + (search ?? '')
    return { protocol: null, slashes: null, auth: null, host: null, port: null, hostname: null, hash, search, query: search ? search.slice(1) : null, pathname, path, href: path + (hash ?? '') }
  }
  const auth = u.username ? decodeURIComponent(u.username) + (u.password ? ':' + decodeURIComponent(u.password) : '') : null
  const pathname = u.pathname || null
  // Legacy keeps an empty host ('') for slashed URLs like file:///x, null otherwise.
  const slashes = uri.slice(u.protocol.length).startsWith('//') || null
  return {
    protocol: u.protocol,
    slashes,
    auth,
    host: slashes ? u.host : u.host || null,
    port: u.port || null,
    hostname: slashes ? u.hostname : u.hostname || null,
    hash,
    search,
    query: search ? search.slice(1) : null,
    pathname,
    path: pathname === null ? null : pathname + (search ?? ''),
    href: u.href,
  }
}
