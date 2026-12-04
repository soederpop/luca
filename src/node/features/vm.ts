import { subprocessEnv } from '../subprocess-env.js'
import { z } from 'zod'
import { createRequire } from 'module'
import { FeatureStateSchema, FeatureOptionsSchema } from '../../schemas/base.js'
import vm from 'vm'
import { Feature } from "../feature.js";
import { computeNonCodeMask } from './transpiler.js'

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as FunctionConstructor

export const VMStateSchema = FeatureStateSchema.extend({})
export type VMState = z.infer<typeof VMStateSchema>

export const VMOptionsSchema = FeatureOptionsSchema.extend({
  /** Default context object to inject into the VM execution environment */
  context: z.any().optional().describe('Default context object to inject into the VM execution environment'),
})
export type VMOptions = z.infer<typeof VMOptionsSchema>

/** Per-run options accepted by `run`, `runSync`, `perform`, `performSync`, and `runCaptured`. */
export interface VMRunOptions {
  /**
   * The file the code came from, used as the referrer for dynamic `import()`:
   * relative specifiers resolve against its directory, and bare specifiers
   * fall back to its `node_modules` resolution. Defaults to a synthetic file
   * in `container.cwd`, so eval-style snippets resolve relative to the cwd.
   */
  filePath?: string
}

/**
 * @internal State shared by one unbundled load chain: the user context every
 * recursively loaded file receives, plus a cache so a file required from two
 * places in the graph executes once.
 */
export interface VMLoadChain {
  ctx: any
  cache: Map<string, any>
  /** Files currently executing on this chain — a require back into one of them is a cycle. */
  loading: Set<string>
}

/** @internal Options for {@link VMFeature.createRequireFor}. */
export interface VMRequireOptions {
  /** When set, relative source imports are routed back through `loadModule` on this chain. */
  chain?: VMLoadChain
}

/** Source extensions the unbundled fallback will load through the VM itself. */
const VM_SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']

/**
 * The VM feature provides Node.js virtual machine capabilities for executing JavaScript code.
 *
 * This feature wraps Node.js's built-in `vm` module to provide secure code execution
 * in isolated contexts. It is how ALL user code runs under the luca binary — commands,
 * endpoints, `luca eval` snippets, `luca run` scripts, and runnable markdown blocks all
 * execute through it, which is why a bare folder of .ts files needs no install step.
 *
 * Three capabilities compose the module system:
 * - `run(code, ctx)` — execute a snippet; top-level `await` is auto-wrapped and the
 *   final expression's value is returned. TypeScript is accepted as-is.
 * - `loadModule(filePath)` — load a .ts/.js file as a CommonJS module (ESM syntax is
 *   transpiled; `export default` becomes `module.exports.default`).
 * - `defineModule(id, exports)` — register a virtual module that `require()`/`import`
 *   resolve BEFORE Node's native resolution. The runtime seeds `'luca'`, its subpaths,
 *   and `'zod'` this way, so user code can `import { z } from 'zod'` with zero installs.
 *
 * Contexts start near-empty by design: JS built-ins (Promise, Date, Math, JSON) come
 * free from the realm, and luca injects console, timers, process, Buffer, fetch and
 * friends, crypto, TextEncoder/TextDecoder, atob/btoa, plus every enabled container helper.
 *
 * **Shared container model.** A snippet run through `evalCode` (or `run`) is a live
 * handle on the container, not a sandbox. Shared: every feature, command, helper,
 * server, endpoint, the event bus, container state and context, and every file on
 * disk; every assistant instance in this process (every session, channel, scheduled
 * run) shares that one container, so a write from one session is visible to the next.
 * Reset: only the snippet's own scope (variables, closures, imports, `globalThis`),
 * fresh on every call. Boundary: the container is per process; a `luca` CLI call is a
 * different process that shares only the filesystem, and separate daemons are separate
 * containers, so never assume cross-daemon sharing. Carrying state: write it to the
 * container and name it (`container.addContext('name', value)` puts it in scope for
 * every later snippet; feature state and `container.store()` outlive the snippet;
 * files outlive the process).
 *
 * `evalCode` errors come back as `{ error }` with a `Hint:` line when the failure is a
 * guessed method name, `.then`/`.catch` on a synchronous method, an unregistered
 * feature id, or an options object passed to `proc.spawnAndCapture`. The hint is built
 * from the helpers' own introspection data, so it names the real method and marks it
 * sync or async.
 *
 * @example
 * ```typescript
 * const vm = container.feature('vm')
 *
 * // Execute simple code
 * const result = await vm.run('1 + 2 + 3')
 * console.log(result) // 6
 *
 * // Execute code with custom context
 * const result2 = await vm.run('greeting + " " + name', {
 *   greeting: 'Hello',
 *   name: 'World'
 * })
 * console.log(result2) // 'Hello World'
 *
 * // Virtual modules take precedence over native require
 * vm.defineModule('answers', { magic: 42 })
 * ```
 *
 * @extends Feature
 */
export class VM<
  T extends VMState = VMState,
  K extends VMOptions = VMOptions
> extends Feature<T, K> {
  static override shortcut = "features.vm" as const
  static override stability = 'core' as const
  static override category = 'dev-tools' as const
  static override stateSchema = VMStateSchema
  static override optionsSchema = VMOptionsSchema
  static { Feature.register(this, 'vm') }

  static override tools: Record<string, { schema: z.ZodType; description?: string }> = {
    evalCode: {
      description: 'Execute a JavaScript/TypeScript snippet in THIS live process, with the luca container in scope as `container` and every enabled feature in scope by bare name. Top-level await works; the final expression is the result; console output is captured and returned with it. Use it to inspect live state, call any container feature, or prototype code against the real runtime. Nothing is sandboxed away from the real process: side effects are real, and the container (features, state, context, files) is shared with every other instance of this assistant in the process. Only the snippet\'s own variables are gone by the next call.',
      schema: z.object({
        code: z.string().describe('The snippet to run. `container` and every enabled feature (`fs`, `proc`, …) are in scope; TypeScript and `import { z } from "zod"` work. The last expression is returned — end with the value you want to see.'),
        purpose: z.string().optional().describe('Optional but encouraged: one sentence on why you are running this snippet — what question it answers or what step it performs.'),
        expectation: z.string().optional().describe('Optional but encouraged: what you expect the result to look like (a value, a shape, an error). Compare it to what comes back; a mismatch means your model of the runtime is wrong, so stop and investigate before building on it.'),
      }).describe('Execute a snippet in the live process with the container in scope.'),
    },
  }

  /** Map of virtual module IDs to their exports, consulted before Node's native require */
  modules: Map<string, any> = new Map()

  /** Map of lazy virtual module IDs to loader functions, invoked on first require */
  lazyModules: Map<string, () => any> = new Map()

  /**
   * Register a virtual module that will be available to `require()` inside VM-executed code.
   * Modules registered here take precedence over Node's native resolution.
   *
   * @param id - The module specifier (e.g. `'luca'`, `'zod'`)
   * @param exports - The module's exports object
   *
   * @example
   * ```typescript
   * const vm = container.feature('vm')
   *
   * // Expose container helpers (or anything else) under a virtual module id
   * vm.defineModule('luca', { fs: container.fs, proc: container.feature('proc') })
   * vm.defineModule('answers', { magic: 42 })
   *
   * // Now loadModule can resolve these in user code:
   * // const { magic } = require('answers')  → works
   * ```
   */
  defineModule(id: string, exports: any): void {
    this.modules.set(id, exports)
  }

  /**
   * Register a virtual module whose exports are produced on first `require()`.
   *
   * Like {@link defineModule}, the id is treated as external during bundling and
   * resolves before Node's native require — but the loader only runs when (and if)
   * VM-executed code actually requires the module, and its result is cached.
   *
   * This is how the runtime bridges `react` and `ink` into user code: registering
   * them lazily keeps CLI startup free of their import cost, while guaranteeing
   * that code which does `import React from 'react'` receives the SAME module
   * instance the container's ink feature renders with. (A second React copy —
   * e.g. inlined from a stray `node_modules` at bundle time — breaks all ink
   * hooks with "Invalid hook call" / raw-mode errors.)
   *
   * @param id - The module specifier (e.g. `'react'`)
   * @param loader - Synchronous function returning the module's exports; called once, then cached
   *
   * @example
   * ```typescript
   * const vm = container.feature('vm')
   *
   * let built = 0
   * vm.defineLazyModule('expensive', () => ({ builds: ++built }))
   *
   * // The loader hasn't run yet — only code that requires 'expensive' triggers it
   * console.log(built) // 0
   * ```
   */
  defineLazyModule(id: string, loader: () => any): void {
    this.lazyModules.set(id, loader)
  }

  /** @internal All virtual module ids (eager + lazy) — the external list for bundling. */
  get virtualModuleIds(): string[] {
    return [...new Set([...this.modules.keys(), ...this.lazyModules.keys()])]
  }

  /**
   * Build a require function that resolves from the virtual modules map first,
   * falling back to Node's native `createRequire` for everything else.
   *
   * @param filePath - The file path to scope native require resolution to
   * @returns A require function with `.resolve` preserved from the native require
   *
   * `vm.run` and `vm.loadModule` build this for you. Call it only when you run code in a context of your own.
   *
   * @example
   * ```typescript
   * const vm = container.feature('vm')
   * vm.defineModule('shop-config', { currency: 'EUR' })
   * const require = vm.createRequireFor(container.paths.resolve('package.json'))
   * require('shop-config').currency  // => 'EUR' (a virtual module)
   * typeof require('path').join      // => 'function' (falls back to Node resolution)
   * ```
   */
  createRequireFor(filePath: string, opts: VMRequireOptions = {}): ((id: string) => any) & { resolve: RequireResolve } {
    const nodeRequire = createRequire(filePath)
    const modules = this.modules
    const lazyModules = this.lazyModules
    const chain = opts.chain

    const customRequire = (id: string) => {
      if (modules.has(id)) return modules.get(id)
      const loader = lazyModules.get(id)
      if (loader) {
        const exports = loader()
        modules.set(id, exports)
        return exports
      }
      // Unbundled fallback: a relative source file must come back through
      // loadModule, so its own `import 'luca'` hits the virtual module instead
      // of Node resolution (which has nothing to find inside the compiled binary).
      if (chain && (id.startsWith('./') || id.startsWith('../'))) {
        const resolved = this._resolveRelativeSource(this.container.paths.dirname(filePath), id)
        if (resolved) {
          if (chain.cache.has(resolved)) return chain.cache.get(resolved)
          if (chain.loading.has(resolved)) {
            throw new Error(
              `vm.loadModule: circular import ${filePath} -> ${resolved} cannot be loaded unbundled ` +
              `(bundling would have resolved the cycle; fix the bundler error above).`,
            )
          }
          const exports = this.loadModule(resolved, chain.ctx, { chain })
          chain.cache.set(resolved, exports)
          return exports
        }
      }
      return nodeRequire(id)
    }

    customRequire.resolve = nodeRequire.resolve.bind(nodeRequire)
    return customRequire
  }

  /**
   * @internal Convert a virtual module's exports into an import-namespace-shaped
   * object. Property descriptors are copied (preserving getters and member
   * identity — critical for modules like React where hook identity matters),
   * and `default` points at the original exports object when it isn't already
   * defined, matching how `require('x').default ?? require('x')` behaves in
   * the static-import rewrite.
   */
  private _toNamespace(exports: any): any {
    if (exports === null || (typeof exports !== 'object' && typeof exports !== 'function')) {
      return { default: exports }
    }
    if ('default' in exports) return exports
    const ns = Object.create(null)
    Object.defineProperties(ns, Object.getOwnPropertyDescriptors(exports))
    ns.default = exports
    return ns
  }

  /**
   * @internal Referrer path for dynamic import resolution. Falls back to a
   * synthetic file directly inside `container.cwd` so `dirname()` of it is
   * the cwd — eval snippets then resolve `./x` relative to the project.
   */
  private _referrerPath(filePath?: string): string {
    return filePath ?? this.container.paths.resolve(this.container.cwd, '__vm_eval__.ts')
  }

  /**
   * @internal Build the `importModuleDynamically` callback for a script.
   *
   * Mirrors {@link createRequireFor} resolution order so `await import(x)`
   * and `require(x)` see the same module graph:
   * 1. virtual modules (eager, then lazy — lazy results are cached)
   * 2. relative/absolute specifiers, resolved against the referrer's directory
   * 3. native `import()`, falling back to the referrer's `node_modules`
   *    resolution when the host realm can't resolve the bare specifier
   *    (the compiled binary's own realm has no user node_modules).
   */
  private _createImportModuleDynamically(filePath: string): (specifier: string) => Promise<any> {
    return async (specifier: string) => {
      if (this.modules.has(specifier)) return this._toNamespace(this.modules.get(specifier))

      const loader = this.lazyModules.get(specifier)
      if (loader) {
        const exports = loader()
        this.modules.set(specifier, exports)
        return this._toNamespace(exports)
      }

      if (specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/')) {
        return import(this.container.paths.resolve(this.container.paths.dirname(filePath), specifier))
      }

      try {
        return await import(specifier)
      } catch (err) {
        return import(createRequire(filePath).resolve(specifier))
      }
    }
  }

  /** @internal Script options carrying the dynamic-import callback for the given run options. */
  private _scriptOptions(opts: VMRunOptions = {}): vm.ScriptOptions {
    return {
      importModuleDynamically: this._createImportModuleDynamically(this._referrerPath(opts.filePath)),
    } as vm.ScriptOptions
  }

  /**
   * Creates a new VM script from the provided code.
   * 
   * This method compiles JavaScript code into a VM script that can be executed
   * multiple times in different contexts. The script is pre-compiled for better
   * performance when executing the same code repeatedly.
   * 
   * @param {string} code - The JavaScript code to compile into a script
   * @param {vm.ScriptOptions} [options] - Options for script compilation
   * @returns {vm.Script} A compiled VM script ready for execution
   * 
   * @example
   * ```typescript
   * const script = vm.createScript('Math.max(a, b)')
   * 
   * // Execute the script multiple times with different contexts
   * const result1 = script.runInContext(vm.createContext({ a: 5, b: 3 }))
   * const result2 = script.runInContext(vm.createContext({ a: 10, b: 20 }))
   * ```
   */
  createScript(code: string, options?: vm.ScriptOptions): vm.Script {
    return new vm.Script(code, {
      ...options
    })
  }

  /**
   * Detect the engine's "return outside a function" SyntaxError. Detection is
   * the parser's own verdict, never a source regex: strings, comments, and
   * nested functions make pattern-matching `return` unreliable. The check is
   * by error NAME rather than instanceof — the error is constructed inside
   * the vm context's realm, whose SyntaxError is a different constructor.
   * Message text covers both engines (JSC under bun, V8 under node).
   */
  private _isTopLevelReturnError(err: any): boolean {
    return err?.name === 'SyntaxError' &&
      /return statements are only valid inside functions|illegal return statement/i.test(err?.message || '')
  }

  /**
   * Accept TypeScript (and ESM `import`s) anywhere plain JS is accepted.
   *
   * Code that already parses as JS is returned untouched, so valid JS pays one
   * parse probe and nothing more, and its completion value is never changed by
   * a rewrite. Only code that fails to parse goes through the transpiler
   * (`loader: 'ts'`, `format: 'cjs'`, so imports become `require` calls). If
   * the transpiled output still doesn't parse, the ORIGINAL code is returned so
   * the run reports the caller's own syntax error, not one in our rewrite.
   *
   * The transpiler rejects a top-level `return`, which agents write in nearly
   * every snippet. When the plain transpile fails, the code is transpiled again
   * as the body of an async IIFE, where `return` and `await` are both legal.
   * Top-level `import` statements are lifted out first, since they are not
   * legal inside a function.
   *
   * The probe has to happen before running: a SyntaxError thrown at run time
   * can't be told apart from user code calling `JSON.parse` on bad input, and
   * re-running after that would repeat side effects.
   */
  private _acceptSource(code: string): string {
    if (this._parsesAsJs(code)) return code
    const plain = this._tryTranspile(code)
    if (plain !== undefined) return plain
    const { imports, body } = this._liftImports(code)
    const asBody = this._tryTranspile(`${imports}\n(async () => {\n${body}\n})()`)
    return asBody ?? code
  }

  /** Transpile TS to CJS; undefined when it fails or the output still doesn't parse. */
  private _tryTranspile(code: string): string | undefined {
    try {
      const out = this.container.feature('transpiler').transformSync(code, { loader: 'ts', format: 'cjs' }).code
      return this._parsesAsJs(out) ? out : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Split out top-level `import` statements (static only, not `import(...)`)
   * so the rest can be wrapped in a function. Only statements that start a
   * line outside strings and comments count.
   */
  private _liftImports(code: string): { imports: string; body: string } {
    const mask = computeNonCodeMask(code)
    const re = /^[ \t]*import\s*(?:[\w*{][\s\S]*?\bfrom\s*)?(['"])[^'"\n]+\1[ \t]*;?/gm
    const imports: string[] = []
    let body = ''
    let last = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(code))) {
      const start = m.index + m[0].length - m[0].trimStart().length
      if (mask[start]) continue
      imports.push(m[0].trim())
      body += code.slice(last, m.index)
      last = m.index + m[0].length
    }
    body += code.slice(last)
    return { imports: imports.join('\n'), body }
  }

  /**
   * Parse-only probe (never invoked). An async function body accepts top-level
   * `await` and `return`; the plain body covers sloppy code that uses `await`
   * as an identifier.
   */
  private _parsesAsJs(code: string): boolean {
    try {
      // eslint-disable-next-line no-new-func
      new AsyncFunction(code)
      return true
    } catch {}
    try {
      // eslint-disable-next-line no-new-func
      new Function(code)
      return true
    } catch {
      return false
    }
  }

  /**
   * Run a script, recovering from a top-level `return` by re-running the
   * snippet as an IIFE body — where the `return` is legal and produces the
   * completion value the user meant. REPL users write `return x` constantly
   * because it IS legal in a function body; meeting them there beats a
   * SyntaxError.
   *
   * Recovery happens at run time because bun's vm.Script defers parsing to
   * runInContext — a parse error there means NO user code executed, so the
   * wrapped re-run cannot double side effects. If the wrapped form still
   * fails to parse, the ORIGINAL error is rethrown so genuine syntax
   * mistakes surface unchanged. When recovery fires, declarations stay
   * inside the wrapper instead of landing on a shared context — previously
   * the snippet didn't run at all, so nothing regresses.
   */
  private async _runInContextWithReturnRecovery<T>(code: string, context: vm.Context, opts: VMRunOptions): Promise<T> {
    try {
      return (await this.createScript(code, this._scriptOptions(opts)).runInContext(context)) as T
    } catch (err: any) {
      if (!this._isTopLevelReturnError(err)) throw err
      const wrapped = `(async () => {\n${code}\n})()`
      try {
        return (await this.createScript(wrapped, this._scriptOptions(opts)).runInContext(context)) as T
      } catch (retryErr: any) {
        throw retryErr?.name === 'SyntaxError' ? err : retryErr
      }
    }
  }

  /** Synchronous twin of {@link _runInContextWithReturnRecovery} (plain IIFE, no await support). */
  private _runInContextSyncWithReturnRecovery<T>(code: string, context: vm.Context, opts: VMRunOptions): T {
    try {
      return this.createScript(code, this._scriptOptions(opts)).runInContext(context) as T
    } catch (err: any) {
      if (!this._isTopLevelReturnError(err)) throw err
      const wrapped = `(() => {\n${code}\n})()`
      try {
        return this.createScript(wrapped, this._scriptOptions(opts)).runInContext(context) as T
      } catch (retryErr: any) {
        throw retryErr?.name === 'SyntaxError' ? err : retryErr
      }
    }
  }
 
  /**
   * Check whether an object has already been contextified by `vm.createContext()`.
   *
   * Useful to avoid double-contextifying when you're not sure if the caller
   * passed a plain object or an existing context.
   *
   * @param ctx - The object to check
   * @returns True if the object is a VM context
   *
   * @example
   * ```typescript
   * const ctx = vm.createContext({ x: 1 })
   * vm.isContext(ctx)   // true
   * vm.isContext({ x: 1 }) // false
   * ```
   */
  isContext(ctx: unknown): ctx is vm.Context {
    return typeof ctx === 'object' && ctx !== null && vm.isContext(ctx as vm.Context)
  }

  /**
   * Create an isolated JavaScript execution context.
   *
   * Combines the container's context with any additional variables provided.
   * If the input is already a VM context, it is returned as-is.
   *
   * @param ctx - Additional context variables to include
   * @returns A VM context ready for script execution
   *
   * @example
   * ```typescript
   * const context = vm.createContext({ user: { name: 'John' } })
   * const result = vm.runSync('user.name', context)
   *
   * // Reuse the same context to share state across runs — variables accumulate
   * const ctx = vm.createContext({ counter: 0 })
   * vm.runSync('counter += 1', ctx)
   * vm.runSync('counter += 10', ctx)
   * vm.runSync('counter', ctx) // 11
   * ```
   */
  createContext(ctx: any = {}): vm.Context {
    if (this.isContext(ctx)) return ctx
    const sandbox: any = {
      console,
      setTimeout,
      setInterval,
      clearTimeout,
      clearInterval,
      setImmediate,
      clearImmediate,
      queueMicrotask,
      structuredClone,
      performance,
      EventTarget,
      Event,
      process,
      Buffer,
      URL,
      URLSearchParams,
      AbortController,
      AbortSignal,
      FormData,
      Blob,
      File,
      Headers,
      Request,
      Response,
      fetch,
      crypto: globalThis.crypto,
      TextEncoder,
      TextDecoder,
      atob,
      btoa,
      ...this.container.context,
      ...ctx
    }
    // Bundled npm deps (imapflow, nodemailer, ...) reference `global`. Bind it to the
    // sandbox itself — the same object vm.createContext contextifies — so writes to
    // `global.x` and bare `x` stay consistent, like Node's real self-referential global.
    if (!('global' in sandbox)) sandbox.global = sandbox
    return vm.createContext(sandbox)
  }
  
  /**
   * Wrap code containing top-level `await` in an async IIFE, injecting
   * `return` before the final expression so its value is not lost.
   *
   * Resolution order:
     * 1. No `await` substring → returned unchanged (native `vm.Script`
   *    completion-value semantics apply).
   * 2. Code parses as a plain (non-async) function body via `new Function` →
   *    the `await` is inside a string, comment, or nested async function, not
   *    at the top level → returned unchanged.
   * 3. Otherwise the code is scanned for top-level statement boundaries
   *    (string/comment-aware via {@link computeNonCodeMask}, depth-tracked) and,
   *    working from the last boundary backwards, the first `head / tail` split
   *    whose wrapped form parses gets `return (tail)` injected.
   * 4. If no boundary yields a returnable tail (code ends in a declaration,
   *    loop, etc.), the whole body is wrapped with no injected return and the
   *    run resolves `undefined` — matching native completion semantics for
   *    declaration-final programs.
   *
   * `new Function` is used for *parsing only* — it is never invoked. Under bun,
   * `new vm.Script` compiles lazily, so it cannot serve as an eager parse probe.
   *
   * @example
   * ```typescript
   * const vm = container.feature('vm')
   * vm.wrapTopLevelAwait('const x = await Promise.resolve(2)\nx * 21')
   * // => '(async () => {\nconst x = await Promise.resolve(2)\n\nreturn (x * 21\n)})()'
   * vm.wrapTopLevelAwait('1 + 1') // => '1 + 1' (no await: returned unchanged)
   * // vm.run() calls this for you: await vm.run('const x = await Promise.resolve(2)\nx * 21') => 42
   * ```
   */
  wrapTopLevelAwait(code: string): string {
    // No "already starts with async" shortcut: `async function f() {}` at the
    // top is a declaration, and top-level awaits after it still need the
    // wrapper. Real `(async () => ...)()` wrappers pass the parse probe below.
    if (!/\bawait\b/.test(code)) {
      return code
    }

    // Parse-first fast path: if the code is a valid plain function body, any
    // `await` in it is not top-level (string, comment, or nested async fn).
    // Running it unwrapped preserves its declarations in shared contexts.
    //
    // Ambiguity guard: in sloppy mode `await` is a legal IDENTIFIER, so
    // top-level `await (x)` / `await [x]` / await`x` parse as a call,
    // subscript, or tagged template on an identifier named `await` — the
    // plain parse succeeds even though the user meant top-level await. When
    // an unmasked `await` is followed by `(`, `[`, or a backtick, skip the
    // fast path and let the wrapping path treat it as the keyword.
    if (!this._hasAmbiguousAwait(code)) {
      try {
        // eslint-disable-next-line no-new-func
        new Function(code)
        return code
      } catch {}
    }

    // Never inject `return` before a non-expression: statement keywords, or
    // pure closing-delimiter tails (`}`, `)`, `]`) that end a multi-line block.
    // `return }` would parse as a bare `return;` INSIDE the block (ASI),
    // silently exiting the wrapper mid-loop.
    const isNotReturnable = (stmt: string) =>
      /^\s*(var|let|const|if|for|while|switch|try|throw|class|function|return)\b/.test(stmt) ||
      /^[\s}\]);]*$/.test(stmt)

    // Tokens that, at the start of a newline-delimited tail, indicate the line
    // continues the previous expression (ASI hazard): `a\n+ b` must not become
    // `a\nreturn (+ b)`. Semicolon boundaries are exempt — no ASI ambiguity.
    const asiContinuation = /^[+\-*/%,.([`?:=<>&|^]/

    const wrap = (head: string, tail: string) =>
      `(async () => {\n${head}\nreturn (${tail}\n)})()`

    for (const boundary of this._topLevelBoundaries(code).reverse()) {
      // Strip trailing semicolons — `return (expr;)` never parses, and the
      // transpiler normalizes final expression statements to end with `;`.
      const tail = code.slice(boundary.index).trim().replace(/;+\s*$/, '')
      if (!tail || isNotReturnable(tail)) continue
      if (boundary.kind === 'newline' && asiContinuation.test(tail)) continue

      const head = code.slice(0, boundary.index)
      // `for (...)\nexpr` parses fine with `return` injected, but the return
      // becomes the loop body and exits on the first pass. The transpiler
      // emits exactly this shape for brace-less bodies.
      if (this._endsWithBodylessHeader(head)) continue
      try {
        // Parse probe only — parenthesized tail rejects multi-statement tails
        // and disambiguates `{...}` as an object literal.
        // eslint-disable-next-line no-new-func
        new Function(`return ${wrap(head, tail)}`)
        return wrap(head, tail)
      } catch {}
    }

    // No returnable final expression (declaration/loop-final program, or
    // nothing parsed) — wrap without injection; the run resolves undefined.
    return `(async () => {\n${code}\n})()`
  }

  /**
   * True when `head` ends in a control-flow header still waiting for its body
   * statement: `for (...)`, `for await (...)`, `while (...)`, `if (...)`,
   * `with (...)`, `else`, or `do`. Injecting `return` right after one would
   * make the return that statement's body.
   */
  private _endsWithBodylessHeader(head: string): boolean {
    const mask = computeNonCodeMask(head)
    let end = head.length - 1
    while (end >= 0 && (mask[end] || /\s/.test(head[end]!))) end--
    if (end < 0) return false
    if (/\b(else|do)$/.test(head.slice(0, end + 1))) return true
    if (head[end] !== ')') return false

    let depth = 0
    for (let i = end; i >= 0; i--) {
      if (mask[i]) continue
      if (head[i] === ')') depth++
      else if (head[i] === '(' && --depth === 0) {
        return /\b(for(\s+await)?|while|if|with)\s*$/.test(head.slice(0, i))
      }
    }
    return false
  }

  /**
   * True when an unmasked (non-string/comment) `await` is immediately followed
   * by `(`, `[`, or a backtick — the forms where sloppy-mode parsing would
   * silently treat `await` as an identifier instead of the keyword. Used by
   * {@link wrapTopLevelAwait} to bypass its parse-first fast path.
   */
  private _hasAmbiguousAwait(code: string): boolean {
    const mask = computeNonCodeMask(code)
    const re = /\bawait\s*[(\[`]/g
    let m: RegExpExecArray | null
    while ((m = re.exec(code))) {
      if (!mask[m.index]) return true
    }
    return false
  }

  /**
   * Scan `code` for top-level statement boundaries: positions immediately
   * after a `;` or newline that sits at combined `(){}[]` depth 0 and outside
   * strings, template literals, and comments. Each boundary is a candidate
   * split point for `return` injection in {@link wrapTopLevelAwait}.
   */
  private _topLevelBoundaries(code: string): Array<{ index: number; kind: 'semi' | 'newline' }> {
    const mask = computeNonCodeMask(code)
    // Synthetic start-of-code boundary so single-expression input (no `;` or
    // newline at all, e.g. `await fetch(url)`) still gets a return candidate.
    const boundaries: Array<{ index: number; kind: 'semi' | 'newline' }> = [{ index: 0, kind: 'semi' }]
    let depth = 0

    for (let i = 0; i < code.length; i++) {
      if (mask[i]) continue
      const ch = code[i]
      if (ch === '(' || ch === '{' || ch === '[') depth++
      else if (ch === ')' || ch === '}' || ch === ']') depth = Math.max(0, depth - 1)
      else if (depth === 0 && (ch === ';' || ch === '\n')) {
        boundaries.push({ index: i + 1, kind: ch === ';' ? 'semi' : 'newline' })
      }
    }

    return boundaries
  }

  /**
   * Executes JavaScript code asynchronously in a controlled environment.
   *
   * This method creates a script from the provided code, sets up an execution context
   * with the specified variables, and runs the code. Code containing top-level `await`
   * is automatically wrapped in an async IIFE so the final expression's value is returned.
   *
   * TypeScript is accepted too, with no flag: code that doesn't parse as JS is
   * transpiled (type syntax stripped, `import` rewritten to `require`) and run.
   * Valid JS is never rewritten. The same applies to `runSync`, `runCaptured`,
   * `perform`, and `performSync`.
   *
   * Dynamic `import()` is supported: virtual modules resolve first (same as `require`),
   * relative specifiers resolve against `opts.filePath` (or `container.cwd` when omitted),
   * and everything else falls through to native import.
   *
   * Errors thrown by the evaluated code propagate to the caller — wrap the call in
   * try/catch if the snippet might throw.
   *
   * @param {string} code - The JavaScript code to execute
   * @param {any} [ctx={}] - Context variables to make available to the executing code
   * @param {VMRunOptions} [opts={}] - Run options, e.g. the referrer `filePath` for dynamic imports
   * @returns {Promise<any>} A promise resolving to the result of the code execution
   *
   * @example
   * ```typescript
   * // Simple calculation
   * const result = await vm.run('2 + 3 * 4')
   * console.log(result) // 14
   *
   * // Using context variables
   * const greeting = await vm.run('`Hello ${name}!`', { name: 'Alice' })
   * console.log(greeting) // 'Hello Alice!'
   *
   * // Array operations — any JS value can be passed through the context
   * const sum = await vm.run('numbers.reduce((a, b) => a + b, 0)', {
   *   numbers: [10, 20, 30, 40]
   * })
   * console.log(sum) // 100
   *
   * // Error handling — a throwing snippet rejects, so catch it
   * try {
   *   await vm.run('undefinedFunction()')
   * } catch (err) {
   *   console.log('Execution failed:', err.message)
   * }
   * ```
   */
  async run<T extends any>(code: string, ctx: any = {}, opts: VMRunOptions = {}): Promise<T> {
    const wrapped = this.wrapTopLevelAwait(this._acceptSource(code))
    const context = this.isContext(ctx) ? ctx : this.createContext(ctx)

    return this._runInContextWithReturnRecovery<T>(wrapped, context, opts)
  }

  /**
   * Execute code and capture all console output as structured JSON.
   *
   * Returns both the execution result and an array of every `console.*` call
   * made during execution, each entry recording the method name and arguments.
   *
   * @param code - The JavaScript code to execute
   * @param ctx - Context variables to make available to the executing code
   * @param opts - Run options, e.g. the referrer `filePath` for dynamic imports
   * @returns The result, an array of captured console calls, and the context
   *
   * @example
   * ```typescript
   * const snippet = 'console.log("hi")\nconsole.warn("oh")\n42'
   * const { result, console: calls } = await vm.runCaptured(snippet)
   * // result === 42
   * // calls === [{ method: 'log', args: ['hi'] }, { method: 'warn', args: ['oh'] }]
   * ```
   */
  async runCaptured<T extends any>(code: string, ctx: any = {}, opts: VMRunOptions = {}): Promise<{
    result: T
    console: Array<{ method: string, args: any[] }>
    context: vm.Context
  }> {
    const calls: Array<{ method: string, args: any[] }> = []
    const captureConsole: Record<string, (...args: any[]) => void> = {}

    for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'table'] as const) {
      captureConsole[method] = (...args: any[]) => {
        calls.push({ method, args })
      }
    }

    const isExisting = this.isContext(ctx)
    const context = isExisting ? ctx : this.createContext({ ...ctx, console: captureConsole })

    // For existing contexts, swap console in for the run and restore after
    const prevConsole = isExisting ? ctx.console : undefined
    if (isExisting) ctx.console = captureConsole

    const wrapped = this.wrapTopLevelAwait(this._acceptSource(code))
    try {
      const result = await this._runInContextWithReturnRecovery<T>(wrapped, context, opts)
      return { result, console: calls, context }
    } finally {
      if (isExisting) ctx.console = prevConsole
    }
  }

  /**
   * Execute JavaScript code synchronously in a controlled environment.
   *
   * @param code - The JavaScript code to execute
   * @param ctx - Context variables to make available to the executing code
   * @param opts - Run options, e.g. the referrer `filePath` for dynamic imports
   * @returns The result of the code execution
   *
   * @example
   * ```typescript
   * const sum = vm.runSync('a + b', { a: 2, b: 3 })
   * console.log(sum) // 5
   * ```
   */
  runSync<T extends any = any>(code: string, ctx: any = {}, opts: VMRunOptions = {}): T {
    const context = this.isContext(ctx) ? ctx : this.createContext(ctx)

    return this._runInContextSyncWithReturnRecovery<T>(this._acceptSource(code), context, opts)
  }

  /**
   * Execute code asynchronously and return both the result and the execution context.
   *
   * Unlike `run`, this method also returns the context object, allowing you to inspect
   * variables set during execution.
   *
   * @param code - The JavaScript code to execute
   * @param ctx - Context variables to make available to the executing code
   * @param opts - Run options, e.g. the referrer `filePath` for dynamic imports
   * @returns The execution result and the context object
   *
   * @example
   * ```typescript
   * const { result, context } = await vm.perform('x = 42; x * 2', { x: 0 })
   * console.log(result)     // 84
   * console.log(context.x)  // 42
   * ```
   */
  async perform<T extends any>(code: string, ctx: any = {}, opts: VMRunOptions = {}): Promise<{ result: T, context: vm.Context }> {
    const context = this.isContext(ctx) ? ctx : this.createContext(ctx)

    return { result: await this._runInContextWithReturnRecovery<T>(this._acceptSource(code), context, opts), context }
  }

  /**
   * Executes JavaScript code synchronously and returns both the result and the execution context.
   *
   * Unlike `runSync`, this method also returns the context object, allowing you to inspect
   * variables set during execution (e.g. `module.exports`). This is the synchronous equivalent
   * of `perform()`.
   *
   * @param {string} code - The JavaScript code to execute
   * @param {any} [ctx={}] - Context variables to make available to the executing code
   * @param {VMRunOptions} [opts={}] - Run options, e.g. the referrer `filePath` for dynamic imports
   * @returns {{ result: T, context: vm.Context }} The execution result and the context object
   *
   * @example
   * ```typescript
   * const code = 'module.exports = { double: (n) => n * 2 }'
   * const { result, context } = vm.performSync(code, {
   *   exports: {},
   *   module: { exports: {} },
   * })
   * const moduleExports = context.module?.exports || context.exports
   * console.log(moduleExports.double(21)) // 42
   * ```
   */
  performSync<T extends any = any>(code: string, ctx: any = {}, opts: VMRunOptions = {}): { result: T, context: vm.Context } {
    return this._performSyncRaw<T>(this._acceptSource(code), ctx, opts)
  }

  /** @internal performSync without the TS probe, for code we already transpiled. */
  private _performSyncRaw<T extends any = any>(code: string, ctx: any = {}, opts: VMRunOptions = {}): { result: T, context: vm.Context } {
    const context = this.isContext(ctx) ? ctx : this.createContext(ctx)

    return { result: this._runInContextSyncWithReturnRecovery<T>(code, context, opts), context }
  }

  /**
   * Synchronously loads a JavaScript/TypeScript module from a file path, executing it
   * in an isolated VM context and returning its exports. The module gets `require`,
   * `exports`, and `module` globals automatically, plus any additional context you provide.
   *
   * Throws when the file does not exist — a typo'd path should fail here, not
   * later as "tool X is not a function". Use {@link tryLoadModule} when a
   * missing file is expected and should yield `null` instead.
   *
   * @param {string} filePath - Absolute path to the module file to load
   * @param {any} [ctx={}] - Additional context variables to inject into the module's execution environment
   * @returns {Record<string, any>} The module's exports (from `module.exports` or `exports`)
   * @throws {Error} When no file exists at `filePath`, or when the module fails to transpile or execute
   *
   * @example
   * ```typescript
   * const vm = container.feature('vm')
   *
   * // Write a module to disk, then load it with extra context injected
   * container.fs.writeFile('tools.ts', 'module.exports = { greet: (name) => "hi " + name }')
   * const tools = vm.loadModule(container.paths.resolve('tools.ts'), { container })
   * console.log(tools.greet('luca')) // 'hi luca'
   * ```
   */
  loadModule(filePath: string, ctx: any = {}, opts: { chain?: VMLoadChain } = {}): Record<string, any> {
    const { fs } = this.container

    if (!fs.exists(filePath)) {
      throw new Error(
        `vm.loadModule: module file not found: ${filePath}. ` +
        `Use tryLoadModule() if a missing file should be tolerated.`
      )
    }

    // If we have virtual modules defined, use bundling to inline all other imports.
    // Virtual module IDs are marked external so they resolve via our custom require.
    // Once an entry has fallen back to unbundled loading, everything it reaches
    // loads the same way: one VM module per file, cached on the chain. Bundling a
    // sub-tree here would inline copies of files the chain already executed.
    if (opts.chain) return this._loadModuleUnbundled(filePath, ctx, opts.chain)

    if (this.modules.size > 0 || this.lazyModules.size > 0) {
      return this._loadModuleBundled(filePath, ctx)
    }

    const raw = fs.readFile(filePath)
    const { code } = this.container.feature('transpiler').transformSync(String(raw), { format: 'cjs' })

    return this._execModule(code, filePath, ctx)
  }

  /**
   * Tolerant counterpart to {@link loadModule}: returns `null` when no file
   * exists at `filePath` instead of throwing. Use it for optional modules
   * (a project-level hooks file, an optional config module). Errors from a
   * file that *does* exist but fails to transpile or execute still propagate
   * — only the missing-file case is softened.
   *
   * @param {string} filePath - Absolute path to the module file to load
   * @param {any} [ctx={}] - Additional context variables to inject into the module's execution environment
   * @returns {Record<string, any> | null} The module's exports, or `null` when the file does not exist
   *
   * @example
   * ```typescript
   * const vm = container.feature('vm')
   *
   * const optional = vm.tryLoadModule(container.paths.resolve('luca.hooks.ts'))
   * if (optional) {
   *   console.log('hooks loaded:', Object.keys(optional))
   * } else {
   *   console.log('no hooks file — that is fine')
   * }
   * ```
   */
  tryLoadModule(filePath: string, ctx: any = {}): Record<string, any> | null {
    if (!this.container.fs.exists(filePath)) return null
    return this.loadModule(filePath, ctx)
  }

  /**
   * @internal Bundle a file with `bun build`, keeping virtual modules external, then execute it.
   *
   * When bundling fails, or `bun` is not installed, the file is loaded unbundled instead: each file is
   * transpiled on its own, and every relative source import is routed back
   * through {@link loadModule} on a shared chain (cached, cycle-checked). That
   * keeps `import 'luca'` anywhere in the dependency graph pointed at the virtual
   * module — the only copy that exists inside the compiled binary — instead of
   * handing it to Node resolution, which fails there with "Cannot find package".
   * The bundler's stderr is never swallowed: it is warned when the fallback
   * succeeds and attached to the error when it does not.
   */
  private _loadModuleBundled(filePath: string, ctx: any): Record<string, any> {
    const external = this.virtualModuleIds

    const cached = this._readBundleCache(filePath, external)
    if (cached !== null) return this._execModule(this._stripCjsWrapper(cached), filePath, ctx)

    let metafile: string | null = null
    const cacheDir = this._bundleCacheDir
    if (cacheDir) {
      try {
        this.container.fs.mkdirp(cacheDir)
        metafile = this.container.paths.resolve(cacheDir, `${this.container.utils.uuid()}.meta.json`)
      } catch {
        // unwritable cache folder: bundle without caching
      }
    }

    let result: ReturnType<typeof Bun.spawnSync> | null = null
    let bunMissing = false
    try {
      result = Bun.spawnSync({
        cmd: [
          'bun', 'build', filePath, '--target=bun', '--format=cjs',
          ...external.flatMap(e => ['--external', e]),
          ...(metafile ? [`--metafile=${metafile}`] : []),
        ],
        stdout: 'pipe',
        stderr: 'pipe',
        env: subprocessEnv(),
      })
    } catch (err: any) {
      if (!(err?.code === 'ENOENT' || /ENOENT/.test(String(err?.message)))) throw err
      // The compiled binary on a machine without bun (a container, a fresh
      // install). The unbundled loader needs no bun and handles 'luca' and
      // relative imports, so try it before giving up.
      bunMissing = true
    }

    if (bunMissing || result!.exitCode !== 0) {
      if (metafile) try { this.container.fs.rmSync(metafile, { force: true }) } catch {}
      const stderr = bunMissing ? '' : (result!.stderr?.toString() ?? "").trim()
      const chain: VMLoadChain = { ctx, cache: new Map(), loading: new Set() }
      try {
        const exports = this._loadModuleUnbundled(filePath, ctx, chain)
        // No bun is a normal setup for the standalone binary, so it loads quietly.
        if (!bunMissing) {
          console.warn(
            `vm.loadModule: \`bun build\` failed for ${filePath}; loaded it unbundled instead ` +
            `(one VM module per file, relative imports resolved through the VM).\n` +
            `bun build said:\n${stderr}`,
          )
        }
        return exports
      } catch (err: any) {
        if (bunMissing) {
          throw new Error(
            `vm.loadModule: failed to load ${filePath} without bundling, and \`bun\` is not on PATH ` +
            `to bundle it. Files that import npm packages are bundled with \`bun build\`, so install ` +
            `bun alongside the luca binary (https://bun.sh).\n\n` +
            `Unbundled load said:\n${err?.message ?? err}`,
            { cause: err },
          )
        }
        throw new Error(
          `vm.loadModule: failed to load ${filePath}.\n\n` +
          `bun build said:\n${stderr}\n\n` +
          `Unbundled fallback said:\n${err?.message ?? err}`,
          { cause: err },
        )
      }
    }

    const code = result!.stdout?.toString() ?? ""
    if (metafile) this._writeBundleCache(filePath, external, code, metafile)

    return this._execModule(this._stripCjsWrapper(code), filePath, ctx)
  }

  /**
   * Bun's CJS output wraps everything in (function(exports, require, module, __filename, __dirname) { ... }).
   * Strip the wrapper so the inner code runs directly in our VM context, which already provides these globals.
   */
  private _stripCjsWrapper(code: string): string {
    const wrapperStart = '(function(exports, require, module, __filename, __dirname) {'
    if (!code.includes(wrapperStart)) return code
    const startIdx = code.indexOf(wrapperStart) + wrapperStart.length
    const endIdx = code.lastIndexOf('})')
    return code.substring(startIdx, endIdx)
  }

  /**
   * @internal Folder for cached `bun build` output, or null when caching is off.
   *
   * Every bundled load spawns a `bun build` (about 10ms each), and a large plugin
   * loads hundreds of files at startup, so the spawns dominated CLI boot time.
   * Off with LUCA_VM_BUNDLE_CACHE=0. Lives under LUCA_HOME like the rest of luca's
   * per-machine state.
   */
  private get _bundleCacheDir(): string | null {
    if (process.env.LUCA_VM_BUNDLE_CACHE === '0') return null
    const { paths } = this.container
    const home = process.env.LUCA_HOME || paths.resolve(this.container.feature('os').homedir, '.luca')
    return paths.resolve(home, 'cache', 'vm-bundles')
  }

  /** @internal Cache key: the same file bundled with different externals or a different bun is different output. */
  private _bundleCacheKey(filePath: string, external: string[]): string {
    const bunVersion = typeof Bun !== 'undefined' ? Bun.version : 'unknown'
    return String(this.container.utils.hashObject({ filePath, external: [...external].sort(), bunVersion }))
  }

  /** @internal mtime + size of a file, or null when it is gone. */
  private _fileSignature(path: string): string | null {
    try {
      const stat = this.container.fs.statSync(path)
      return `${stat.mtimeMs}:${stat.size}`
    } catch {
      return null
    }
  }

  /**
   * @internal Return cached bundle output when every file the bundler inlined is
   * unchanged. The input list comes from bun's own metafile, so an edit to any
   * relative import or node_modules file invalidates the entry, not only the entry file.
   */
  private _readBundleCache(filePath: string, external: string[]): string | null {
    const dir = this._bundleCacheDir
    if (!dir) return null
    const { fs, paths } = this.container
    const base = paths.resolve(dir, this._bundleCacheKey(filePath, external))
    try {
      if (!fs.existsSync(`${base}.json`)) return null
      const meta = JSON.parse(String(fs.readFileSync(`${base}.json`)))
      const inputs = meta?.inputs as Record<string, string> | undefined
      if (!inputs || !Object.keys(inputs).length) return null
      for (const [input, signature] of Object.entries(inputs)) {
        if (this._fileSignature(input) !== signature) return null
      }
      return String(fs.readFileSync(`${base}.js`))
    } catch {
      return null
    }
  }

  /**
   * @internal Store bundle output with the signatures of its inputs. Best effort:
   * a cache that can't be written only costs the next run a spawn. Files are
   * written to a temp name then renamed, so a concurrent luca process never
   * reads a half-written entry.
   */
  private _writeBundleCache(filePath: string, external: string[], code: string, metafile: string): void {
    const dir = this._bundleCacheDir
    if (!dir) return
    const { fs, paths } = this.container
    try {
      if (!fs.existsSync(metafile)) return
      const metaInputs = JSON.parse(String(fs.readFileSync(metafile)))?.inputs || {}
      const inputs: Record<string, string> = {}
      // Metafile paths are relative to the bundler's cwd, which is this process's cwd.
      for (const rel of Object.keys(metaInputs)) {
        const abs = paths.resolve(process.cwd(), rel)
        const signature = this._fileSignature(abs)
        if (!signature) return
        inputs[abs] = signature
      }
      const base = paths.resolve(dir, this._bundleCacheKey(filePath, external))
      const tmp = `${base}.${process.pid}.tmp`
      fs.writeFileSync(`${tmp}.js`, code)
      fs.renameSync(`${tmp}.js`, `${base}.js`)
      fs.writeFileSync(`${tmp}.json`, JSON.stringify({ filePath, inputs }))
      fs.renameSync(`${tmp}.json`, `${base}.json`)
    } catch {
      // best effort
    } finally {
      try { fs.rmSync(metafile, { force: true }) } catch {}
    }
  }

  /** @internal Transpile a single file (no bundling) and execute it with relative imports routed through the chain. */
  private _loadModuleUnbundled(filePath: string, ctx: any, chain: VMLoadChain): Record<string, any> {
    const raw = this.container.fs.readFile(filePath)
    const { code } = this.container.feature('transpiler').transformSync(String(raw), { format: 'cjs' })
    chain.loading.add(filePath)
    try {
      return this._execModule(code, filePath, ctx, { chain })
    } finally {
      chain.loading.delete(filePath)
    }
  }

  /**
   * @internal Resolve a relative import to a source file the VM can load itself,
   * probing extensions and index files like a bundler would. `./x.js` also finds
   * `./x.ts` (the ESM-in-TypeScript convention). Returns `null` for anything that
   * isn't a source file (JSON, directories without an index, missing files) so the
   * caller can hand it to Node's require, which then reports the real failure.
   */
  private _resolveRelativeSource(fromDir: string, id: string): string | null {
    const { fs, paths } = this.container
    const base = paths.resolve(fromDir, id)
    const isSource = (p: string) => VM_SOURCE_EXTENSIONS.some(ext => p.endsWith(ext)) && fs.isFile(p)

    if (isSource(base)) return base
    const stripped = base.replace(/\.(js|mjs|cjs|jsx)$/, '')
    for (const ext of VM_SOURCE_EXTENSIONS) {
      if (fs.isFile(stripped + ext)) return stripped + ext
    }
    for (const ext of VM_SOURCE_EXTENSIONS) {
      const index = paths.resolve(base, 'index' + ext)
      if (fs.isFile(index)) return index
    }
    return null
  }

  /** @internal Execute CJS code in a VM context and return its exports. */
  private _execModule(code: string, filePath: string, ctx: any, requireOpts: VMRequireOptions = {}): Record<string, any> {
    const sharedExports = {}
    // Already transpiled by the caller, so skip the TS probe.
    const { context } = this._performSyncRaw(code, {
      require: this.createRequireFor(filePath, requireOpts),
      exports: sharedExports,
      module: { exports: sharedExports },
      __filename: filePath,
      __dirname: this.container.paths.dirname(filePath),
      console,
      setTimeout,
      setInterval,
      clearTimeout,
      clearInterval,
      setImmediate,
      clearImmediate,
      queueMicrotask,
      structuredClone,
      performance,
      EventTarget,
      Event,
      // `global` is bound self-referentially in createContext(), which this
      // context flows through via performSync — don't bind it to host globalThis here.
      process,
      Buffer,
      URL,
      URLSearchParams,
      AbortController,
      AbortSignal,
      FormData,
      Blob,
      File,
      Headers,
      Request,
      Response,
      fetch,
      crypto: globalThis.crypto,
      TextEncoder,
      TextDecoder,
      atob,
      btoa,
      ...ctx,
    }, { filePath })

    return context.module?.exports || context.exports || {}
  }

  /**
   * Tool-facing live eval: run a snippet in this process with the container in
   * scope, returning the result plus any console output. Values that can't
   * survive JSON (circular graphs, functions, class instances) are rendered
   * shallowly instead of throwing — the tool must always report *something*
   * useful about what the snippet produced.
   *
   * @param args - Arguments
   * @param args.code - The snippet to execute
   * @param extraContext - Additional context entries (e.g. the consuming assistant)
   * @returns The serialized result and captured console calls, or the error
   *
   * @example
   * ```typescript
   * await vm.evalCode({ code: 'container.features.enabled.length' })
   * // => { result: 42, console: [] }
   * ```
   */
  async evalCode(args: { code: string }, extraContext: Record<string, any> = {}): Promise<{ result: any; console: Array<{ method: string; args: any[] }> } | { error: string }> {
    try {
      // Give the snippet the same environment `luca eval` gives a human:
      // virtual modules seeded (so 'zod', 'luca', 'contentbase' resolve),
      // `require` in scope, TS syntax accepted, and imports rewritten to
      // require calls. Without this the tool's own description — "TypeScript,
      // `import { z } from 'zod'` works" — was a promise it couldn't keep.
      if (this.container.features.has('helpers')) {
        const helpers = this.container.feature('helpers') as any
        helpers.seedVirtualModules?.()
      }

      // runCaptured accepts TypeScript, top-level return, and imports on its
      // own (see _acceptSource). Transpiling here first used to break exactly
      // the snippets agents write most: the transpiler rejects top-level
      // `return`, and the fallback ran the raw TypeScript.
      const code = args.code

      // Shared so a snippet that does export something sees one consistent
      // view, the same contract loadModule follows.
      const sharedExports: Record<string, any> = {}

      // createContext already spreads container.context, which is where enabled
      // features (`fs`, `proc`, …) and anything stashed via addContext come
      // from — so `assistant` has to be pinned here rather than filtered out of
      // that spread. A snippet asking about `assistant` must get the calling
      // assistant or nothing, never a context entry that shares the name.
      const scope: Record<string, any> = {
        container: this.container,
        require: this.createRequireFor(this.container.paths.resolve('__evalCode__.ts')),
        z,
        exports: sharedExports,
        module: { exports: sharedExports },
        ...extraContext,
      }
      if (!('assistant' in scope)) scope.assistant = undefined

      const { result, console: calls } = await this.runCaptured(code, scope)
      return { result: safeSerialize(result), console: calls.map((c) => ({ method: c.method, args: c.args.map((a) => safeSerialize(a)) })) }
    } catch (err: any) {
      const message = err?.message || String(err)
      const hint = this.hintForEvalError(message, args.code, extraContext)
      return { error: hint ? `${message}\n\nHint: ${hint}` : message }
    }
  }

  /**
   * Turn the common classes of evalCode failure into a one-line hint that
   * carries the answer, so the agent does not spend a second model turn on a
   * guessed API. Field data from production loops showed 10-14% of snippets
   * failing on exactly these shapes: a method name that does not exist on a
   * helper, `.then`/`.catch` on a synchronous method, a feature id that is
   * not registered, and an options object passed where `proc.spawnAndCapture`
   * takes positional arguments. Everything here is derived from the helpers'
   * own introspection data, so it never drifts from the real surface.
   *
   * @param message - The error message the snippet produced
   * @param code - The snippet source, used to spot which helper was called
   * @param extraContext - Extra scope entries given to evalCode (e.g. `assistant`)
   * @returns A single-line hint, or undefined when the error is not a recognised shape
   *
   * @example
   * ```typescript
   * vm.hintForEvalError('fs.readDirectoryAsync is not a function', 'fs.readDirectoryAsync(".")')
   * // => 'fs has no readDirectoryAsync. Closest: readdirAsync (async), readdir (async), readDir (async). Signature: luca describe fs.readdirAsync ...'
   * ```
   */
  hintForEvalError(message: string, code = '', extraContext: Record<string, any> = {}): string | undefined {
    const features = this.container.features

    // (d) proc.spawnAndCapture({ cmd, args }) — Node validates the `file` arg before we ever see it.
    if (/"file" argument must be of type string/.test(message)) {
      const used = (code.match(/\b(spawnAndCapture|execAndCapture|spawn)\s*\(/) || [])[1] || 'spawnAndCapture'
      return `proc.${used}() takes positional arguments, not an options object: proc.${used}('cmd', ['arg1', 'arg2'], { cwd, env, ... }).`
    }

    // (c) container.feature('docs') with no such id.
    const unregistered = message.match(/^(\w+) "([^"]+)" is not registered/)
    if (unregistered) {
      const [, registry, id] = unregistered
      const pool: string[] = (this.container as any)[registry!]?.available ?? features.available
      const near = nearestNames(id!, pool, 3)
      return near.length
        ? `No ${registry} named "${id}". Did you mean: ${near.join(', ')}? Full index: luca describe ${registry} (describe_registry in an assistant).`
        : undefined
    }

    // (b) f.stat(...).catch is not a function — the method is synchronous.
    const syncMisuse = message.match(/\.(\w+)\((?:[^()]*|\.\.\.)\)\.(then|catch|finally) is not a function/)
    if (syncMisuse) {
      const [, method, chained] = syncMisuse
      const owner = this.findMethodOwner(method!, code, extraContext)
      if (owner) {
        const asyncName = ['Async', 'Sync'].map((suffix) => method!.replace(/(Async|Sync)$/, '') + suffix).find((n) => n !== method && owner.methods[n] && isAsyncMethod(owner.methods[n]))
        const alt = asyncName ? ` Use ${owner.id}.${asyncName}() if you need a promise.` : ' It returns the value directly; do not await it.'
        return `${owner.id}.${method}() is synchronous, so there is no .${chained}() on its result.${alt}`
      }
    }

    // (a) fs.readDirectoryAsync is not a function — the method name is a guess.
    const missing = message.match(/^(?:\(intermediate value\)|[\w$.]+?)\.(\w+) is not a function/) || message.match(/^(\w+)\.(\w+) is not a function/)
    if (missing) {
      const parts = message.match(/^([\w$]+)\.(\w+) is not a function/)
      const receiver = parts?.[1]
      const method = (parts?.[2] ?? missing[1])!
      const candidates = this.helpersInScope(receiver, code, extraContext)
      let best: { id: string; names: string[] } | undefined
      for (const id of candidates) {
        const methods = features.introspect(id)?.methods ?? {}
        if (methods[method]) continue
        const names = nearestNames(method, Object.keys(methods), 3)
        if (names.length && (!best || nameDistance(method, names[0]!) < nameDistance(method, best.names[0]!))) best = { id, names }
      }
      if (best) {
        const methods = features.introspect(best.id)!.methods
        const listed = best.names.map((n) => `${n} (${isAsyncMethod(methods[n]) ? 'async' : 'sync'})`).join(', ')
        return `${best.id} has no ${method}. Closest: ${listed}. Signature: luca describe ${best.id}.${best.names[0]} (describe_helper in an assistant).`
      }
    }
    return undefined
  }

  /**
   * Feature ids worth searching for a method named in an error. A receiver
   * that is itself a feature in scope wins; otherwise fall back to every
   * feature the snippet mentions by name, then everything in scope. Aliases
   * (`const f = fs`) are why the fallback exists.
   */
  private helpersInScope(receiver: string | undefined, code: string, extraContext: Record<string, any>): string[] {
    const features = this.container.features
    const scope: Record<string, any> = { ...this.container.context, ...extraContext }
    const idOf = (value: any): string | undefined => {
      const shortcut = value?.constructor?.shortcut
      const id = typeof shortcut === 'string' ? shortcut.replace(/^features\./, '') : undefined
      return id && features.available.includes(id) ? id : undefined
    }
    if (receiver && receiver !== 'container') {
      const direct = idOf(scope[receiver]) ?? (features.available.includes(receiver) ? receiver : undefined)
      if (direct) return [direct]
    }
    const inScope = Object.keys(scope).filter((k) => features.available.includes(k))
    const mentioned = inScope.filter((id) => new RegExp(`\\b${id}\\b`).test(code))
    return mentioned.length ? mentioned : inScope
  }

  /** The feature in scope that has a method of this exact name, preferring ones the snippet mentions. */
  private findMethodOwner(method: string, code: string, extraContext: Record<string, any>): { id: string; methods: Record<string, any> } | undefined {
    for (const id of this.helpersInScope(undefined, code, extraContext)) {
      const methods = this.container.features.introspect(id)?.methods ?? {}
      if (methods[method] && !isAsyncMethod(methods[method])) return { id, methods }
    }
    return undefined
  }

  /**
   * When a consumer mounts the vm via `use()`, rebind evalCode so the snippet
   * context includes that consumer as `assistant`, and inject the tool's
   * operating notes — scope, quirks, and limits — into its system prompt.
   * The guidance here is deliberately generic: what evalCode does and how it
   * behaves. Doctrine about a particular JOB (authoring assistants, editing
   * definitions) belongs on the feature that owns that job.
   */
  override setupToolsConsumer(consumer: any) {
    if (typeof consumer.addTool === 'function') {
      const vm = this
      // purpose/expectation are for the agent's reasoning and the transcript;
      // the method only needs the code.
      consumer.addTool('evalCode', function evalCode(args: { code: string; purpose?: string; expectation?: string }) {
        return vm.evalCode(args, { assistant: consumer })
      }, VM.tools.evalCode!.schema)
    }
    if (typeof consumer.addSystemPromptExtension === 'function') {
      consumer.addSystemPromptExtension('vm', [
        '## Live Eval (evalCode)',
        '',
        '`evalCode` is a live handle on a shared container, not a sandbox. It runs a snippet in THIS process: real container, real filesystem, real side effects.',
        '',
        '**What is shared:** every feature, command, helper, server, endpoint, the event bus, container state and context, and every file on disk. Every instance of this assistant in this process (every session, channel, scheduled run) shares the same container, so a write from one session is visible to the next, and state you find was often left by a sibling.',
        '',
        '**Your snippet\'s scope does not persist. The container does, and every instance of this assistant in this process shares it.** Each call gets fresh variables, closures, imports, and globalThis. Nothing else resets.',
        '',
        '**The boundary is the process.** A `luca` CLI call (`runLucaCommand`, or a shell) is a different process that shares only the filesystem. Separate loop daemons are separate containers. Never assume cross-daemon sharing; prefer evalCode over the CLI when you need live state.',
        '',
        '**Carry state by writing it to the container**, and name what you stash: `container.addContext(\'scratch\', value)` makes `scratch` a bare name in every later snippet (any instance), feature state and `container.store(name)` outlive the snippet, files outlive the process. Check for an existing value before re-deriving it.',
        '',
        '**Concurrency etiquette:** independent probes may go out together in one message. State writes across instances are unordered and last-write-wins, so dependent probes stay sequential, and a write another instance may also make should be idempotent.',
        '',
        '**Discover before guessing.** For any helper whose signature you are not sure of, read its docs first: `describe_helper(\'fs\')` for a helper, `describe_helper(\'fs.readFile\')` for one member, `describe_registry(\'features\')` for the index. From inside a snippet: `(await container.describer.describeHelper(\'fs\')).text`, or `container.features.introspect(\'fs\', \'methods\')` as JSON. A guessed method name costs a full turn; an error that comes back with a `Hint:` line names the real method, so read it before retrying.',
        '',
        '**In scope:** `container`, every enabled feature by bare name (`fs.readFile(...)`, `proc.execSync(...)`), `z` (zod), and `require`. Anything not enabled yet: `container.feature(\'x\')`.',
        '',
        '**The code is TypeScript.** Type annotations are fine, `import { x } from \'pkg\'` is rewritten to require, and top-level `await` works. `luca`, `zod`, `contentbase` and friends resolve with nothing installed.',
        '',
        '**The result is the last expression**, so end with the value you want back. A snippet ending in a declaration, assignment, or loop returns null. `console.*` is captured and returned beside the result, not printed.',
        '',
        '**Results are serialized shallowly**: past 4 levels deep collapses to `[object X]`, functions render as `[function name]`, cycles as `[circular]`, and arrays/objects stop at 100 entries. Return the specific values you need rather than a whole helper.',
        '',
        '**Errors are returned, not thrown.** A failing snippet gives you `{ error }`, often with a `Hint:` line that names the method, signature, or feature id you were after.',
        '',
        '**Say why and what you expect.** Fill `purpose` (why you are running it) and `expectation` (what you think comes back). When the result does not match the expectation, investigate before moving on.',
      ].join('\n'))
    }
  }
}

/** Introspection marks async methods by their return type; sync ones return the value itself. */
function isAsyncMethod(meta: any): boolean {
  return typeof meta?.returns === 'string' && /^Promise\b/.test(meta.returns)
}

/** Case-insensitive Levenshtein distance, the usual "did you mean" measure. */
function nameDistance(a: string, b: string): number {
  a = a.toLowerCase(); b = b.toLowerCase()
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!
    prev[0] = i
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1))
      diag = tmp
    }
  }
  return prev[b.length]!
}

/**
 * The closest names to a guess, nearest first. Names are compared by their
 * stem (`Async`/`Sync` stripped) with a one-point penalty when the suffix
 * differs, so `readDirectoryAsync` lands on `readdirAsync` before `readdir`.
 * A stem that contains the other counts as close regardless of edit distance,
 * which is what catches `docs` → `docsReader`; very short names are exempt
 * from that rule so `os` does not match everything with an "os" in it.
 */
function nearestNames(guess: string, names: string[], limit: number): string[] {
  const split = (name: string) => {
    const m = name.match(/^(.*?)(Async|Sync)?$/)!
    return { stem: m[1]!.toLowerCase(), suffix: m[2] ?? '' }
  }
  const g = split(guess)
  const scored = names.map((name) => {
    const n = split(name)
    const contains = n.stem.includes(g.stem) || (n.stem.length >= 4 && g.stem.includes(n.stem))
    const stemScore = contains ? Math.min(nameDistance(g.stem, n.stem), 1) : nameDistance(g.stem, n.stem)
    return { name, score: stemScore + (g.suffix === n.suffix ? 0 : 1) }
  })
  const threshold = Math.max(2, g.stem.length / 2)
  return scored.filter((x) => x.score < threshold).sort((a, b) => a.score - b.score || a.name.length - b.name.length).slice(0, limit).map((x) => x.name)
}

/**
 * Render a value JSON-safe without throwing: primitives pass through, circular
 * references and functions are replaced with tags, depth is capped so a
 * container-sized object graph comes back as a readable shallow summary.
 *
 * Plain data (object literals, arrays) gets a much deeper cap than class
 * instances. Introspection JSON nests past 4 levels (methods → name →
 * parameters → param → type), and the old flat cap turned every parameter
 * into "[object Object]", so agents could never read it back.
 */
function safeSerialize(value: any, depth = 0, seen = new WeakSet()): any {
  if (value === undefined) return null
  if (value === null || typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'function') return `[function ${value.name || 'anonymous'}]`
  if (typeof value !== 'object') return String(value)
  if (seen.has(value)) return '[circular]'
  const proto = Object.getPrototypeOf(value)
  const isPlain = Array.isArray(value) || proto === Object.prototype || proto === null
  if (depth >= (isPlain ? 12 : 4)) return Array.isArray(value) ? `[array of ${value.length}]` : `[object ${value.constructor?.name || 'Object'}]`
  seen.add(value)
  if (Array.isArray(value)) return value.slice(0, 100).map((v) => safeSerialize(v, depth + 1, seen))
  const out: Record<string, any> = {}
  for (const key of Object.keys(value).slice(0, 100)) {
    try { out[key] = safeSerialize(value[key], depth + 1, seen) } catch { out[key] = '[unreadable]' }
  }
  return out
}

export default VM