# Workbench canvases as features

Status: done 2026-11-30 (`12f6b3f`). Per-assistant `config.canvas.allowDomains` built on it the same day.

## Why

Canvases today are a plain class, `Canvases` in `src/workbench/canvas.ts`, wired into chats by hand in `src/workbench/host.ts` (`chats.extraTools`, `chats.turnNote`, `chats.agentMcpServers`). That was habit, not a design choice: every module in `src/workbench/` is a plain class.

The cost:

- `onPageEvent` / `onPageReady` are hand-made listener arrays, a second event bus.
- The open canvases are private state that nothing can observe.
- `luca describe` can't see any of it.
- Every consumer has to learn a one-off API instead of the feature interface.

`assistant.use(helper)` already does the wiring: it calls `toTools()`, registers the `ToolsBundle`, and runs `setupToolsConsumer(assistant)`. The canvas code should plug into that.

## Scope

Workbench-only. These features register when the workbench service starts. They are not core node features: a normal userland luca process never loads them.

- Files stay in `src/workbench/`, not `src/node/features/`. The barrel generator only scans `src/node/features` and `src/agi/features`, so they stay out of the barrels.
- Register them at workbench boot with `container.features.register(...)` in `host.ts`, before any chat starts.
- They still need `stability`, zod descriptions and JSDoc, so `luca describe` works inside the workbench.

## Shape

### `canvasHost`: one per workbench host

Owns everything that exists once per host:

- the routes `/canvas/<id>/`, `/canvas/<id>/link`, `/canvas/tiles/...`, the vendor files, and `/mcp/canvas`. It exposes `handle(req, res)` and `link(ws)`, and `host.ts` sends those paths to it.
- CSP, per-canvas keys and the MCP bearer token
- `MapTiles` (diskCache at `~/.cache/luca/map-tiles/<source>`)
- saved canvases at `os.cacheDir/luca-canvases/<hash of cwd>/`
- observable state: the list of open canvases. Events: `canvasOpened`, `canvasClosed`, `pageEvent`, `pageReady`. These replace `onPageEvent` / `onPageReady`.
- `toTools()` gives `createCanvas`, which returns a `desktopCanvas` instance.

### `desktopCanvas`: one per tile

`container.feature('desktopCanvas', { id })`. The options hash gives one instance per tile.

- state: title, chat id, stage size, theme, linked or not
- events from its page
- `toTools()` gives `canvasEval`, snapshot and the other drawing tools
- `setupToolsConsumer(assistant)` adds the per-turn canvas note to the assistant that uses it. This replaces `chats.turnNote`.
- reaches the host through `this.container.feature('canvasHost')`

The behavior moves across with no change: CSP, keys, replay on reload, React and Excalidraw (`canvas-react.ts`), filter baking (`canvas-bake.ts`), map tiles.

### Coding-agent assistants (Claude Code, Codex)

They can't `use()` a feature, so they get the same tools over MCP. `/mcp/canvas` builds its MCP server from the same `canvasHost.toTools()` and `desktopCanvas.toTools()` bundles. There is one source of tools.

## Open points

- **Tool name collisions.** An assistant that uses two tiles gets two `canvasEval` tools. Recommended: instance tools keep an `id` argument and route through `canvasHost`, which matches what the model already knows. Other option: give names a per-tile prefix.
- **Per-turn note: resolved (2026-11-30).** The hook exists: `assistant.intercept('beforeAsk', ...)` can rewrite `ctx.question` (`assistant.ts`, in `ask()`). `memory` already uses it the same way for auto-recall. Coding-agent assistants (Claude Code, Codex) are still `Assistant` instances, so their turns go through it too. `desktopCanvas.setupToolsConsumer` adds the note there, and `chats.turnNote` plus its two call sites in `chat.ts` (`send`, `voiceTurn`) go away. Handle a string question only, as memory does.
- **The order against memory does matter.** `messagesView` hides the note from the chat UI with `stripCanvasNote`, which only strips a note at the very start of the message. Interceptors run in the order they were registered, and each one prepends. Today `turnNote` prepends outside `ask()` and memory's recall block goes in front of it, so for an assistant with memory a canvas note already shows in the chat. As an interceptor registered after memory, the note lands first and strips. Do not rely on that order: make `stripCanvasNote` remove the `<canvas-update>` block wherever it is, and add a test with memory on.

## Impact on other apps (checked 2026-11-30)

- **Luca desktop app:** talks to the workbench over HTTP and websocket only. `turnNote` and `voiceTurn` are server-side (`src/workbench/chat.ts`, `voice.ts`) and nothing in Swift calls them. Frames stay the same.
- **Agentic loop server, desktop and mobile apps:** none of them import `src/workbench` or call `turnNote` / `ChatSessions`. `voiceTurn` in LoopKit (`LegacyChatCodec.swift`) and presenter-windows is their own voice-protocol helper with the same name, not this method. The loop's assistants don't use canvas features, so no interceptor is added to them.
- **Shared conversation history:** the note is saved in the user message today and still will be after the change. An app that reads the raw history sees the same text as now.
- **`voiceTurn`** keeps its shape: it drops its own `turnNote` call and the interceptor adds the note inside `ask()`.
- **Tool name collisions now warn** (`c035387`): a second provider that replaces a tool logs a warning. The `id` argument is still the plan.
- **`chats.extraTools` merges canvas tools with run tools.** After the change, the chat calls `assistant.use(canvasHost)` and `use(runTools)` on their own, and `mergeTools` goes away for canvases.

## Done when

- `src/workbench/canvas.ts` has no `Canvases` class. `host.ts` has no canvas-specific `chats.*` wiring.
- `test/workbench-canvas.test.ts` passes against the features. The Swift `CanvasTests` still pass.
- Inside the workbench, `luca describe canvasHost` and `luca describe desktopCanvas` show tools, state and events.
- A canvas made by a Claude Code-backed assistant still opens beside its chat.
