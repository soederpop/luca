# LUCA

Lightweight Universal Conversational Architecture. Runtime is bun.

The runtime is bun, that means no vitest.

> **Note for agents:** references to `.claude/skills/luca-framework/SKILL.md` apply to *bootstrapped consumer projects* (created via `luca bootstrap`). In this framework repo that path does not exist — the source of that skill lives at [docs/bootstrap/SKILL.md](docs/bootstrap/SKILL.md).

Luca provides a system for building runtime `container` objects which provide server and browser applications with all of the dependencies they need to build complete applications.  A `container` is a per process global singleton, event bus, state machine, and dependency injector.  A `container` is either based on a node or browser runtime, and comes with features optimized for that environment.  You can build your own container on top of it, with your own features, clients, servers.  It is very much inspired by docker layer caching.

A `container` could be used for all "business logic" and state, and be a headless provider for an entire application.  The UI, Scripting output, input, etc, are all just functional interfaces and event bindings to the core container and all of its helpers, and their state.

Dependencies consist of Helpers - Features, Clients, Servers, as well as primitives like event buses, observable state.  The `container` contains registries of all available components: `container.features`, `container.clients`, `container.servers`, `container.commands`, `container.endpoints` as well as factory functions to create instances of them: `container.feature('fileManager')`, `container.server('express')`. 

The `container` and its helpers are perfect for scripts and long running services on the backend, or highly reactive and stateful applications on the frontend.  The components can easily talk to eachother, as the `container` on the server provides servers like `container.server('express')` and `container.server('websocket')` as well as `container.client('rest')` and `container.client('websocket')` and others.  

On the frontend the browser container is perfect for highly reactive, stateful web applications, especially works well with React.

## Developer Standards

- Please try not to have broken tests committed to the build and let them slide.  Encourage me to fix them so they dont grow out of control.
- When working on features, clients, servers, or other helpers, the introspection system relies on good zod descriptions, and good jsdoc descriptions


## The `luca` CLI

The `luca` binary on this system is the compiled binary in `dist/luca`.  The system aliases / paths this to be the compiled binary and makes it available system wide.  This is mimicking what a user who downloads the luca binary would have.  Consider this the "production" environment. 

The `lucadev` shell alias on this system is the equivalent to running `bun run src/cli/cli.ts` in this project.  Use this to test your live code changes without compiling.  

- The `luca` cli is an extremely helpful tool.
	- it runs code `luca eval "container.features.available"`
	- it generates docs:
		- `luca describe diskCache`
		- `luca describe` describe the container itself
		- `luca describe servers` describe which servers are available
		- `luca describe ui.banner` describe a specific method or getter on a helper
		- the arguments to describe are pretty forgiving and permissive
	- `luca chat` — start an interactive chat session with an assistant
	- `luca scaffold assistant <name>` — generate boilerplate for a new assistant

## OpenAI Tool Schemas (Zod → JSON Schema)

**OpenAI requires `required` to list ALL property keys in `properties`**, even optional ones. Zod's `toJSONSchema()` only puts non-optional fields in `required`, which OpenAI rejects with "Missing 'X'" errors. The `assistant.addTool()` method handles this automatically by always setting `required: Object.keys(properties)`. Do NOT use `z.any()` or `z.record(z.any())` in tool schemas — Zod v4's `toJSONSchema()` cannot serialize `z.any()` and will throw `schema._zod is undefined`. Use concrete types like `z.string()` instead (e.g. accept a JSON string and parse it at runtime).

## Coding style and guidelines

- The container is intended to provide a collection of blessed, approved, audited modules that we've built and curated together.  It is intended to be the primary API and interface through the system  
- The container should provide you with everything you need, and you should not need to be importing dependencies or other modules.  If you find yourself stuck by this constraint, raise this concern, and we can work on finding a way to bring in a feature or client
- When trying to find paths in the project, use `container.paths.resolve()` or `container.paths.join()` instead of `import { resolve } from 'path'`
- **`paths.join()` vs `paths.resolve()` gotcha:** `paths.join()` always prepends `container.cwd` — even if you pass an absolute path as the first arg. Use `paths.resolve(absolutePath, 'sub')` when the base is already absolute (e.g. `os.tmpdir`). `resolve` respects absolute first args just like Node's `path.resolve`.
- **NEVER import from `fs`, `path`, or other Node builtins when the container provides equivalents.** Use `container.feature('fs')` for file operations, `container.paths` for path operations. This applies everywhere — command handlers, scripts, and feature implementations alike. If a container feature wraps the functionality, use it.

## Container Utilities

The container provides `container.utils` with common utilities. **Use these instead of importing packages directly** — they work in both node and web environments.

- `container.utils.uuid()` — generates a v4 UUID (use instead of importing `node-uuid` or `crypto`)
- `container.utils.hashObject(obj)` — deterministic hash of any object
- `container.utils.stringUtils` — `{ kebabCase, camelCase, upperFirst, lowerFirst, pluralize, singularize }`
- `container.utils.lodash` — `{ uniq, keyBy, uniqBy, groupBy, debounce, throttle, mapValues, mapKeys, pick, get, set, omit }`

Also available on every container:
- `container.uuid` — the container's own unique ID
- `container.paths.resolve()` / `container.paths.join()` — path operations

## Design Philosophy: New Things Are Helpers

Feature, Client and Server are generic names on purpose. They are the categories every application has. A Helper gives an object what it needs to be useful in a complex app: observable state, events, and introspection. Each category then adds the methods you expect from that kind of thing: a server starts and stops, a client connects, a feature is supported or not and can be enabled.

- **Default to a helper.** When you build something that has identity, state, events or tools, or that another part of the system will consume, build it as a Feature, Client or Server. Ask "why would this not be a helper". Do not ask "does this deserve to be a feature".
- **A helper is an interface. It is not a kind of work.** The work inside can be any shape: HTTP routes, sockets, caches, child processes. The helper is the thin, consistent face on that work, so a consumer never learns a new API style for each new thing.
- **Do not rebuild what a helper already has.** Each of these is a sign that you did:
  - a Map of instances keyed by id. Use the instance cache: `container.feature('x', { id })` gives one instance for each unique options object.
  - an array of listener callbacks. Use events.
  - private fields that other code needs to read. Use observable state.
  - a hand-made `{ schemas, handlers }` object. Use `toTools()`.
  - callbacks that a host sets to wire you into an assistant. Use `setupToolsConsumer`, which `assistant.use(helper)` calls.
- **The container is central.** Any helper reaches any other through `this.container`. Work that exists once per process goes in its own helper, or in `container.entity()` when state, events and cached identity are all it needs. Work that exists once per item goes in one instance per item. "It needs the host's server" is wiring. It is not a reason to leave the framework.
- **What a thing is and where it loads are separate questions.** A helper does not have to be core. Register it where it is needed: at a service's boot, in a plugin, in a project folder.
- **Judge a design by what others can compose from it.** A helper works with `assistant.use()`, `luca describe`, UI bindings, scripts and MCP with no extra code, and that includes uses nobody planned. A plain class works only where someone wired it by hand.
- **Code that deviates is not the local style.** Agents copy what they see. If a folder is full of plain classes, do not add one more. Build the new thing as a helper and tell me that its neighbors deviate.
- If a helper is the wrong fit, tell me why before you build another shape.

## Adding a New Feature — Checklist

When creating a new feature (e.g. `gws`), there are two steps:

1. **Feature file** — `src/node/features/gws.ts`
   - Export the class: `export class Gws extends Feature { ... }`
   - Declare stability: `static override stability = 'core' | 'stable' | 'experimental' as const` — REQUIRED, the introspection build fails without it
   - Register inside the class: `static { Feature.register(this, 'gws') }` — the registry id string literal is REQUIRED for the barrel generator to pick it up
   - Default export is just the class: `export default Gws`

2. **Regenerate the barrel** — `bun run build:feature-barrel`
   - Rewrites `src/node/features.generated.ts`: side-effect imports, type re-exports, and the `GeneratedNodeFeatures` interface (which `NodeFeatures` extends). Commit the regenerated file.
   - The pre-commit hook (`.githooks/pre-commit`) regenerates both barrels and blocks the commit if they changed, so they can't silently drift.
   - Files in `src/node/features/` with no `Feature.register` call are skipped (support modules).
   - Every exported type name across feature modules must be unique — the generator fails loudly on collisions. Rename with a feature-specific prefix (e.g. `DriveSearchOptions`, not `SearchOptions`).

The same applies to AGI features: drop the file in `src/agi/features/` and regenerate. The AGI barrel (`src/agi/features.generated.ts`) value-exports the classes, feeds the `use()` loop and VM module seeding in `src/agi/container.server.ts`, and provides `GeneratedAGIFeatures` (which `AGIFeatures` extends). Top-level `features.register('id', Class)` calls are detected too, not just static blocks.

If the feature has a test, it goes in `test/gws.test.ts`.

## Type Safety and Introspection

- Zod does a lot of the heavy lifting for us with its type inference
- For more descriptive things like class descriptions, method descriptions, we rely on jsdoc blocks.  These are parsed into generated modules that are git-ignored and rebuilt on every `bun install`, in CI, and before packing, so they can't drift in git.
- We rely on module augmentation a lot to make sure `container.feature()` can provide type signatures for everything that gets added to it by extension modules down the road.  ( kind of like we did with AGIContainer extending NodeContainer )

## Generated Files — Build Artifacts

**Files matching `generated.ts` or `.generated*.ts` are BUILD ARTIFACTS, not source of truth.** They are produced by the introspection system (which parses JSDoc blocks, Zod schemas, etc.) and bundled into the binary at compile time. **Never edit these files directly** — your changes will be overwritten on the next build.

They are git-ignored, except the two feature barrels (`src/node/features.generated.ts`, `src/agi/features.generated.ts`), which stay tracked because the barrel generator boots `NodeContainer` and needs them. `bun run build:generated` (~20s) rebuilds the rest; the `prepare` script runs it on every `bun install`, and it writes stubs first so a fresh clone can bootstrap. If `luca describe` output looks stale after editing JSDoc, run it.

**Commit gate:** `bun install` sets `core.hooksPath=.githooks`. The pre-commit hook checks the barrels and runs `typecheck` (~15s). The full test suite runs in CI (`.github/workflows/ci.yaml`) on every push to main.

The source of truth for scaffolds and templates is the markdown files and the actual source code with their JSDoc annotations. If scaffold output is wrong, fix the markdown source or the JSDoc blocks on the real classes, then rebuild.

This means **JSDoc blocks on helpers (features, clients, servers) must be valid and complete** — they are picked up by the introspection system, used to generate API docs, scaffold tutorials, and the `luca describe` output. Treat JSDoc as documentation infrastructure, not comments.

## Testing

- Test runner is **bun** (not vitest). Do not import from or add vitest.
- `bun test` or `bun run test` — runs unit tests only (`test/*.test.ts`)
- `bun run test:integration` — runs integration tests in `test-integration/` that hit real APIs/CLIs (gated by env vars)
- Import `mock`, `spyOn` from `bun:test` when needed. If you import anything from `bun:test`, you must also import `describe`, `it`, `expect`, etc. from there (importing disables auto-globals).
- **ALL tests must pass. Zero tolerance for test failures.** The ESBuild feature's "service is no longer running" error is a known critical bug — if you encounter it, fix it. Do not ignore it, do not skip it, do not leave it broken. This applies to every test: if a test fails, that is a blocker. Fix the root cause.

## API Docs

- See [docs/apis](./docs/apis/) for detailed API descriptions of the public methods and options for creating various helpers
- See [docs/examples](./docs/examples/) for **composition patterns** — runnable docs that combine multiple helpers (custom feature authoring, full-stack slices, daemons, pipelines). Run one with `luca run docs/examples/full-stack-slice.md`, or all of them with `luca test-examples`. For single-feature usage, use `luca describe <name>` — every helper carries per-method @example blocks (doctest them with `luca doctest-jsdoc`).
- See [docs/tutorials](./docs/tutorials/) for longer form tutorials on various subjects and best practices
- Working notes (ideas, plans, reports, audit prompts) live in [notes/](./notes/), not `docs/`. Nothing in `notes/` ships.

## Git Strategy

- We generally roll all on main.  Commit your changes after you're done, only your changes.  Leave a good message, tell me why don't just tell me what.  Don't gimme that coauthored by whoever bullshit.  The streets know we're one.

- Always commit your work
- After you commit, re-compile the luca binary so that it is never out of sync with the git tree
- I often have multiple sessions going on at the same time and don't use worktrees too much.  Don't overly stress out if sometimes your work or another agents work gets swept up in a git commit.  Humans aren't reviewing commits line by line so that kind of hygiene discipline can be counter productive.  Obviously its good to be clean but I don't want you wasting a ton of turns when mistakes are made.  The tests passing, typechecks, rules being followed, I care about more.
