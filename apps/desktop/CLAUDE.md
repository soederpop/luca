# Luca Desktop

The keyboard-first workbench for any Luca project folder. It lives in
`apps/desktop` of the luca repo.

- Product `LucaDesktop`, app `Luca Desktop.app`, id `com.soederpop.luca.desktop`.
  Env vars are `LUCA_DESKTOP_*`.
- App files are in `~/.luca/desktop/` (`keymap.yml`, `state.json`,
  `projects.json`, `settings.yml`, `layouts/`, `console/`, `logs/`).
- **It talks only to the workbench host** (`luca workbench`, one per open
  project). The host's code is `src/workbench/` in this repo.
- Two pieces are kept prebuilt in this folder: the Markdown engine in
  `Vendor/swift-markdown-engine` (read its `VENDORED.md`) and
  `Resources/source-editor.html`, a single-file CodeMirror page.
- Internal type names stay (`TilesPaths`, `TilesMain`, `tilesMarkdown()`):
  renaming them is churn.
- **Releases.** `.github/workflows/desktop.yaml` builds, signs and
  notarizes the app on each push to `main` that changes `apps/desktop/`,
  and publishes it as a `desktop-v<version>-<build>` GitHub release (never
  marked latest, so `luca self-update` is not affected). `luca desktop
  install` downloads the newest one into `/Applications`. Each build also
  ships a signed, notarized `Luca-Desktop.dmg`, and CI copies the zip and
  dmg onto the `desktop-latest` release, the website's fixed download link
  (`releases/download/desktop-latest/Luca-Desktop.dmg`).
- **First launch installs luca** (`LucaInstaller`). When the host command
  is `luca` and none is on the login PATH or in the usual folders, it
  downloads `luca-darwin-arm64` from the latest release to `~/.luca/bin`
  (as `install.sh` does; `LUCA_INSTALL_DIR` moves it) and adds that folder
  to `.zshenv` / `.bash_profile` / fish config (`ShellPathLine`, the same
  line as `install.sh`). A host start waits for it. A failed download asks
  "Try again" in the palette. `~/.luca/bin` is in `HostCommand.searchPath`.

## Bundled assistants

`build-app.sh` copies `assistants/lucaArchitect` (with its `skills/`) into
`Contents/Resources/assistants/lucaArchitect`, adds the `luca-framework` skill
that this checkout's `luca bootstrap --update-skill` writes, and stamps it
with `.luca-desktop-build` (a hash of the files). On launch
`BundledAssistants` installs it to `~/.luca/assistants/`, where every Luca
project discovers it. An installed copy is replaced only when it has a stamp
and the stamp differs; a folder with no stamp is the user's and is left
alone. `LUCA_DESKTOP_ASSISTANTS_HOME` moves the target for check runs. A new
skill goes in `assistants/lucaArchitect/skills/` and in its `only:` list.

The `luca` binary ships the same folder (`build-bootstrap` embeds it) and
installs it from `luca bootstrap` and `luca setup`
(`src/bootstrap/install-assistants.ts`). It writes both this stamp and its
own `.luca-cli-build`, and replaces only a copy with its own marker. So the
app replaces a binary-installed copy on its next launch, and the binary
never replaces the app's copy.

## The portfolio project

`portfolio/` here is a small Luca project: `lucaPortfolio` (the projects
tile's assistant), the `portfolio` feature it uses (scan and search every Luca project on the Mac, and copy helpers
between them), and `portfolio.yml` (which folders
are scanned). `build-app.sh` copies it to `Contents/Resources/portfolio`;
on launch `BundledPortfolio` installs it **file by file** at
`~/.luca/portfolio`. Its manifest (`.luca-desktop-build.json`) holds each
file's hash as the app wrote it: a file is replaced only while it still has
that hash, so the user's edits (their `portfolio.yml` above all) stay.
`LUCA_DESKTOP_PORTFOLIO_HOME` moves it for check runs (a debug build has no
bundle: copy `portfolio/` there by hand).

- It is the project `luca-portfolio` (`PortfolioProject`): `ProjectHub.project`
  answers it without `projects.json`, so it never shows in the list, and no
  folder is given that id. Its tiles are ordinary `luca://luca-portfolio/…`
  tiles on their own host.
- `c` in the projects tile (`appProjects.ask`), the card's Chat button, or
  `:portfolio` opens `luca://luca-portfolio/chat/new?assistant=lucaPortfolio`
  beside the tile in focus.
- **Copies need one yes in the chat.** The `copyHelpers` tool works out the
  copy (`portfolio.planCopy`, writes nothing), then asks in a `chatCards`
  card on its own tool call that names every file and the ones it replaces.
  Only a yes calls `portfolio.copy`, which emits `copy` (`{ target, changes:
  [{registry, id, file, root}], replaces: [paths] }`). The host forwards it
  as an `event` frame; `ProjectHub` reads it only from the portfolio host
  (`PortfolioCopy`), and `Shell.makePortfolioCopy` remembers the receiving
  project (matched by real path, else added to `projects.json`) and has its
  host make the copies. `replaces` goes along as `overwrite`, so the yes
  covers those files only: the app asks about any other. The tool waits up
  to a minute for the files, then says which are there. With no card feature
  (a plain CLI chat) it refuses. Test: `test/workbench-portfolio-copy.test.ts`.
- A tool of any assistant can ask in its own chat the same way:
  `container.feature('chatCards', { chat: assistant.state.get('chatId') })`,
  then `ask(spec, { inline: true })`.
- Test the feature with `luca eval` in `portfolio/`; pass
  `{configFile}` to scan scratch roots. Swift: `BundledPortfolioTests`.

## Learn the keys

`app://desktop/keys` (`Sources/Tiles/App/KeysTutorialContent.swift`,
kind `app-keys`): six short lessons a person does by pressing the keys.
The first-time-user guide's last card opens it ("Learn the keys"), and so
do `:learn-keys` and `:tutorial`. Any page may open it
(`WebTileHost.address`), like the projects tile.

- **Steps count actions, never keys.** The lessons are data in
  `Sources/Input/KeysLessons.swift` (pure, `KeysLessonsTests`). Each step
  names action ids; the tile shows the live keymap's key for them, so a
  rebinding changes the lesson. `Shell.perform` reports every action
  (`KeysTutorialContent.saw`) with whether the tutorial had focus before
  and after, for the focus rules (`endsHere`, `leavesHere`,
  `fromElsewhere`). A test checks that every lesson action has a default key.
- **Organized first.** In a free workspace a new tile can cover the lesson,
  so lesson 2 starts with `Mod-Space`; the step is skipped when the
  workspace is already organized (`untilOrganized`, `settle`).
- **Case slips**: keys are case-sensitive. When a press fires another
  action whose keys differ from the step's only by a letter's case
  (`Space p` for `Space P`), the step says so (`KeysCaseSlip`) instead of
  waiting. A wrong-case press that fires nothing cannot be seen.
- **Mouse users**: every step has a Skip button (`Enter`), and the last
  card offers simple mode.
- The place lives for the life of the app (closing the tile and opening it
  again goes on where it was), not across launches.
- `⌥` is named in words in the tile and at the top of the keys panel
  (`ModKey.name`, `Keymap.modName`): most people do not know the symbol.

## Simple mode

One chat and its canvas, for a person who should not have to learn the
keys (`Shell+Simple.swift`). `:simple [on|off]`, View > Simple Mode, or
action `app.simple`.

- **It belongs to one workspace**: the one that holds `Shell.simpleChat`
  (a chat tile's id, kept in `state.json` as `simple`). `Shell.simple` is
  true only while that workspace is in view; every other workspace is the
  full workbench. Closing the chat ends it.
- **Entering**: a chat in focus becomes the simple chat and moves, with
  its group, to the first empty workspace (unless it is already alone).
  Else a new chat opens there with `SimpleMode.assistant` (lucaArchitect,
  else the project's only assistant, else the palette asks). The
  workspace is organized, so the chat fills the screen and its canvas
  takes the right half.
- **What goes away**: the keys panel and key strip (`Shell.showsKeys`,
  which every view reads, never `keysView`), the chat's settings strip
  and conversation id, tool output (one line per call). The status line
  is `StatusLineView.simpleBar`: the project, the last note, "New chat"
  and "Full workbench".
- **Keys** (`SimpleKeys.route`, pure, `SimpleModeTests`): in Normal mode
  on the chat a letter never runs a tile key or the leader; the message
  box takes the keyboard and the same key lands in it
  (`giveKeyboardToMessageBox`, checked by hand only: a quiet run has no
  text field). `Enter` focuses the box, `Esc` stops a reply and never
  leaves the box, `Mod`, `Cmd` and `Ctrl` keys stay with the router, and
  on a canvas the page gets the key. So `:` is not there: leave with the
  bar's button or the menu.
- **One canvas**: a second `canvas-open` for the simple chat takes the
  first canvas tile's place (`replaceSimpleCanvas`); the old canvas stays
  on the host.
- Not built: simple mode on first launch, a project made for a user who
  has none, past conversations.

## Canvases

An assistant's canvas opens **grouped with the chat that asked**, on that
chat's workspace, whatever workspace is in view (`Shell.showCanvas`). The
host tags each `canvas-open` frame with the chat's `conversationId`: native
assistants get `canvasHost.toTools({ chat })`, coding agents get
`/mcp/canvas?chat=<id>`. The chat's space is split in two: canvas right of
a wide chat, above a tall one. A chat whose tile
closed may still be replying: its canvas opens on the workspace the tile
was on (`Shell.chatHomes`), else the project's workspace, never just the
one in view. A frame with no chat groups with the project's chat in focus,
else one on this workspace, else one anywhere (`ChatPlace.pick`, pure).
`Mod-x` (`layout.flip`) swaps the sides of a tile's pair after it opens:
organized mode flips the split that holds it (sizes kept), free mode
mirrors the group inside its box (`Workspace.flip`, pure, `GroupTests`).

## Rules

- **A change to this app ends with** `swift test`, then
  `bash scripts/build-app.sh` and `bash scripts/install-app.sh` from
  `apps/desktop`, each exit 0. Do not pipe build output through `tail`.
- **The Swift side stays dumb.** No derived state, no file or YAML work the
  host can do. Need a fact? Add it to the host (`src/workbench/`).
- **Keys view is a hard requirement.** Every key goes in
  `Sources/Input/DefaultKeymap.swift` with a label and scope. Never type a
  key into a view by hand: use `.keyBadge(action)` and the keymap.
- **Look**: follow the Look section below. Reuse `WorkbenchStyle.swift`.
- **Commit with pathspecs** (`git commit -- <paths>`): other agents share
  the repo.

## Look

All of it lives in `Sources/Tiles/Workbench/WorkbenchStyle.swift` (roles,
components) and `Sources/Theme/Theme.swift` (`kindColor`, `statusColor`,
owner colors). Colors are kit tokens only, so every theme (`Space T`) and
`:set dark|light` keep working; never raw hex in a view.

- **Kind colors** (`WorkbenchStyle.thingColor`): features `syntax.function`,
  clients `syntax.property`, servers `syntax.type`, commands
  `syntax.string`, endpoints `syntax.keyword`, assistants `hues[3]`,
  selectors `syntax.number`, docs `hues[7]`. A theme where two of those
  share a hue gives the later kind the next free one. Used for the glyph
  (`ThingGlyph`, `thingGlyph`), the stack header and card bar (stack tone
  `kind:<registry>`), the registry stat cards and the helper title.
  `Theme.kindColor` maps tile kinds onto the same hues.
- **Other roles**: types `typeNameColor` (signatures, schemas) and
  `valueColor` (values); status `statusColor` (live/running/accepted good,
  starting/exploring info, idle/stopped faint, failed bad); origin
  `originColor`; chat `roleColor`; HTTP `HTTPTone`; doc models
  `slotColor`; key caps tinted by scope in the keys view.
- **Space** (`WorkbenchStyle.Gap`): page 32, section 32, card 16, row 12,
  inline 8, tight 4. Content stops at `Size.readable` (980); one card
  stack alone at `Size.stackMax` (520). Cards: `WorkbenchCard` (radius lg,
  soft raised fill, hairline, optional tint bar). Sections:
  `WorkbenchSection` (colored bar, title, `CountPill`).
- **Type**: `title` (xxl semibold), `heading` (md semibold), `body` (sm),
  `meta` (xs), `caption()` (15, pills and labels). Prose is always the UI
  font; the code font (`WorkbenchStyle.code`) only for code, identifiers,
  paths and values. An index card's subtitle is prose unless the card sets
  `subtitleIsCode`.
- **Data**: a flat JSON value is key/value rows, nested is indented
  (`ValueRows`), never a raw dump. Keys shown always use `BoundKey`
  (reads the keymap); `.keyBadge` stays for keys-view-only badges.

## Layout

- `Sources/App/` launch, menu, paths (`TilesPaths`), state and keymap files,
  `DebugKeys`.
- `Sources/Support/` `AppLogger` (to `logs/luca-desktop.log`) and
  `JSONValue`.
- `Sources/Layout/` tree, workspace, focus by direction, layout files. Pure, tested.
- `Sources/Input/` keys, keymap file parser, router, page keys. Pure, tested.
- `Sources/Shell/` windows, status line, keys panel, which-key, palette,
  `Shell+Projects` (project workspaces, file and page pickers),
  `Shell+Borrow`, `Shell+Layouts`.
- `Sources/Projects/` project folders and their hosts (`ProjectHub`), the
  host client and its shapes.
- `Sources/Tiles/` `TileURI`, the kind registry (`TileKind.swift`), and:
  `Workbench/` the project tools, `File/` the file tile, `App/` the projects
  tile, `Terminal/`, `Web/` the page tile and its web bridge, `Index/` the
  card-stack base, `Doc/` source editor, rich editor theme, markdown theme,
  `DocText`, `Shared/` `CodeHighlighter`.

## Addresses, owners and saved state

- `luca://<project>/<tool>/<id>?<options>`: a workbench tool. `<project>` is
  the id in `projects.json` (the folder name, slugged: `~/code/luca` is `luca`).
  The registry knows it as `luca-<tool>` (`TileURI.kindKey`).
- `app://desktop/<kind>/<id>`: the app's own tiles, kind `app-<kind>`:
  `app://desktop/projects` and `app://desktop/file/<path under the app folder>`
  (`:keymap edit`, `:layout edit <name>`).
- No other scheme parses. A tile's owner (`TileContent.owner`) is
  `luca:<project>` (`ProjectHub.ownerId`) or `app` (`Shell.appOwner`): solo,
  colors (`Theme.ownerColor`, slots from `OwnerColors`) and workspace names
  (`Shell.workspaceLabel`, `mainOwner`) go by it. App tiles never count for
  a workspace's name.
- **A workspace's name is the user's or its main project's, never a
  layout's** (`Workspace.label`). `Space W`, `:ws name [text]` or a right
  click on its number names it; `:ws unname` clears it. The name
  (`Workspace.name`, in `state.json`) stays when tiles change or close;
  blank slate clears it. New work takes an unnamed empty workspace first
  (`Workspace.firstFree`).
- **Old state never crashes.** `SavedState` decodes tiles one by one: an
  address that does not parse (another scheme) lands in `skipped` and is
  logged (`state.json: skipped …`); a parsed address with no kind is logged
  and dropped in `Shell.restore`. A workspace left empty starts fresh. With
  nothing restored, the projects tile opens.
- First launch (no `state.json`): one tile, the welcome canvas
  (`PortfolioProject.firstTimeUser`, `luca://luca-portfolio/canvas/guide-first-time-user`),
  in the middle of the screen at 80% of its width and height
  (`PortfolioProject.welcomeFrame`, pure). No projects tile, and the keys
  view is off (`?` shows it). `LUCA_DESKTOP_NO_WELCOME=1` opens the projects
  tile with the keys view instead (check runs start with an empty app
  folder, so they look like a first launch).
- **Seeing the first launch again**: `touch ~/.luca/desktop/first-time-user`
  (`TilesPaths.firstTimeUser`). While the file exists every launch starts
  at the welcome, `state.json` is neither read nor written
  (`Shell.replayingFirstLaunch`), and the host gets `LUCA_GUIDE_FRESH=1`,
  so the guide starts from the top. Delete the file to get the saved
  layout back.

## Projects and the workbench host

`ProjectHub` keeps the known folders in `projects.json` under the app folder
(so `LUCA_DESKTOP_HOME` moves it) and runs one host per open project.

- `:open-project <path>` (or `:project`) remembers a folder and goes to its
  workspace, or a free one with its `project` tile. `:chat [assistant]`
  starts a chat (`Tab` completes the assistant's name from the project's
  list, cycling through matches; no name opens the picker). `Space p`
  (`palette.projects`), the projects tile (`Space P`) and the palette list
  known projects.
- The host lives while a tile holds its project; the last tile's close
  stops it 5 s later. Quit stops every host (`stopAll`). The app keeps the
  host's stdin open, so a crash ends the host too. Its stderr is in
  `logs/hosts/<project>.log`.
- **Host command.** Default `luca workbench`. `hostCommand: [bun, /x/cli.ts, workbench]`
  in `settings.yml` sets it; `LUCA_DESKTOP_HOST_COMMAND` (space separated)
  wins. The first word is found through the login shell's PATH (read once
  with `$SHELL -ilc`), then `~/.bun/bin`, Homebrew and `/usr/local/bin`.
  The installed `luca` has no `workbench` yet; check runs use
  `LUCA_DESKTOP_HOST_COMMAND='bun <luca checkout>/src/cli/cli.ts workbench'`.
- `WorkbenchClient` is the HTTP and socket client: bearer token,
  `get` / `post` / `request`, `events` (socket frames on main),
  `subscribe(registry:id:)`. It decodes the host's shapes as they are.
- `WorkbenchHostWatch.watch(project)` gives a tile the host's status and
  client. `WorkbenchContent` uses it; so do the card-stack tools
  (`RegistryContent`, `LucaDocsContent`, `AssistantsContent`, which subclass
  `IndexContent`) and `FileContent`.

### Host routes

All in `src/workbench/` (`host.ts` routes and socket, `views.ts`
shapes, `console.ts` console sessions and result trees, `runs.ts` command
children, `run-tools.ts` the chat's run tools, `origins.ts`, `borrow.ts`, `plugins.ts`, `cli-file.ts`,
`changes.ts`, `endpoints.ts`, `servers.ts`, `clients.ts`, `chat-services.ts`, `docs.ts` and `chat.ts`, `models.ts` for the contentbase tile, `files.ts`, `tools.ts`), tests in `test/workbench*.test.ts`. Every shape is drawn as
sent: the host does the display work (signatures, pretty JSON, notes).

| Route | Answer |
|---|---|
| `GET /project` | name, cwd, Luca version, registries with counts |
| `GET /registries` | `stacks`: one per registry, project helpers first (`badge: project`). A card's `address` (`helper/features/fs`, `command/<id>` for commands) is its tile after `luca://<project>/`. Each card has an `origin` (below) |
| `GET /registry/<name>` | one registry as Project / Built in stacks |
| `GET /helper/<registry>/<id>` | `title`, `summary`, `markdown` (describe docs), `live`, `stateText`, `liveNote`, `callable`, `optionFields`, `stateFields`, `getters`, `methods` (`signature`, `argsHint`, `askArgs`), `events`, `examples` (the `@example` blocks of the class, then each method's and getter's by name: `id` `class`/`method:<name>`/`getter:<name>`, `title` `fs.readFile()`, `code`, `language`, `from`, `member`; `examplesOf`, pure); `options` (JSON schema) and `state` stay for other readers |
| `GET /helper/<registry>/<id>/source` | the helper's file (from its origin) in `GET /file`'s shape, `pathDisplay` with `~`, plus `editable`, `readOnly` (why not) and `origin` (`src/workbench/helper-source.ts`). Own, borrowed and `~/.luca` files are editable; a plugin's reads but is read only; a built-in helper is 404 with its `origin` |
| `POST /helper/<registry>/<id>/source/save` | `{text, digest}` as `/file/save` on that file; 403 (`readOnly: true`) for a plugin's or built-in helper |
| `POST /helper/<registry>/<id>/call` | `{method, args}`; `args` is the text the user typed. The host reads it: empty is none, plain text is one string, JSON is one value, a JSON array spreads unless the method takes one argument. Answers `{ok, call, text, type, ms, created}` or `{ok: false, error}`. A feature with no instance is created (`container.feature(id)`); other registries answer 409 without one. 30 s timeout |
| `POST /eval` | `{code}`, as `luca eval` |
| `POST /console` | `{code, session?}` (session `default`). One vm context per session, so names stay between entries: top-level `const/let/var x =` becomes an assignment to the scope (`persistDeclarations`), also under top-level await. Entries of a session run in order; 60 s timeout. Answers `{ok, entry, input, type, text, tree, logs, ms}` or `{ok: false, error, name, stack, hint?, logs, ms}`. `tree` is `{key?, type, text, children?, more?, open?}`; `text` is a leaf's value or a container's preview. The stack drops the console's own frames. `?name` or `name?` is a question, not code (`docQuery`): the answer has `type: "docs"` and `doc`. A helper or the container as the result also carries its `doc`. `_` is the last result. Session `chat-<conversationId>` also has `assistant`, that chat's live instance. `feature`, `client`, `server` are in scope as `container.feature` etc.; a call puts the helper under its id when that name is free. A name the entry uses that the scope lacks but a features/clients/servers registry has (`modelProviders`) is made with default options before the entry runs (`helperNamesIn`: not after `.`, not an object key, not a name the entry declares or assigns), with an `info` log `x = feature('x')` |
| `POST /console/complete` | `{code, cursor, session?}` (`cursor` is a UTF-16 offset). Answers `{from, to, items, signature?, hover?}` from the session's live scope and Luca's introspection (`src/workbench/complete.ts`). `items` are `{label, kind, detail, insert, doc}`; `signature` is `{doc, active}` for the call the caret is in; `hover` is the doc of the name the caret is on. A `doc` is a `DocCard`: `{title, kind, signature?, summary, params?, returns?, examples?, owner?, members?, value?, type?, documented}`. It never runs code: a chain is walked by reading properties, a call stops it, except `container.feature('x')`, `.client('x')`, `.server('x')`, which resolve to that helper's class, and the bare `feature('x')` shortcuts. Inside those strings the items are the registry's ids. A helper id not in scope resolves to its class (the console would make it), and after one typed letter the items include those ids |
| `POST /console/describe` | `{target, session?}`: `{doc}` for a name in scope or a helper by id (`fs.readFile`, `features.fs`, `rest`); 404 when there are none |
| `POST /console/reset` | `{session?}`: forget that session's names |
| `GET /ai` | The project's AI environment (`src/workbench/ai.ts`): `{defaultProvider, defaultText, providers, keys, local, agents, servers, scannedAt, configFiles, envWarning, computerUse}`. Read from `modelProviders` (`summary`, `resolveDefaultId`, `discoveredServers`), the `luca setup` checks, and each coding agent feature's `checkAvailability` (cached; `POST /ai/agents` asks again). A key's value is never in an answer |
| `POST /ai/discover` | `modelProviders.discover({refresh: true})`: this Mac and the tailnet. Answers the new view. Takes a few seconds |
| `POST /ai/providers/add` | `{baseURL, target, model?}`: add a server of the last scan to `~/.luca/model-providers.yml` (`machine`) or `assistants/options.yml` under `providers:` (`project`), with `suggestConfig` and `mergeProviderConfig`, then `loadConfigFiles()`. Answers `{added, file, view}` |
| `POST /ai/key` | `{env, value}`: write the key to the project's `.env` (mode 600) and to the host's own environment, so it works at once. Only a name a provider reads is taken. Answers `{env, file, view}` |
| `POST /ai/computer-use` | `{enabled}`: the machine switch for computer use (see Computer use). Answers `{ok, computerUse, view}`. Off ends every chat's cua-driver at once |
| `POST /prompt/targets` | `{doc}` or `{file}`: `{file, defaultTarget, targets}`. `file` is the path to give `luca prompt`, from the project folder; `targets` are the project's assistants, then claude, codex and hermes with `available` |
| `GET /servers` | `{kinds, instances, text}` (`src/workbench/servers.ts`). `kinds` are the `servers` registry: `{id, title, summary, options, optionsHint, address, running, origin?}`. `instances` are the ones the workbench started plus any the project's own code has listening: `{key, id, title, status, port, host, url, by, runId, optionsText, state, error}`; `status` is `starting`, `listening`, `stopped` or `failed`; `by` is `workbench` or `project`; `runId` is the child's run (null for a project's own server), and `state` holds its command line |
| `POST /servers/start` | `{id, options}`. `options` is what was typed: empty, a port, `name=value` pairs or a JSON object (`parseServerOptions`). Starts a child `luca serve <id> --port N --host H --no-open <flags>` as a host run, the way the CLI starts it, so the project's `luca.serve.ts`, `endpoints/` and `public/` apply. The options become flags (`serverOptionFlags`: `x=false` is `--no-x`, an array is a comma list; an object is a 400, it belongs in `luca.serve.ts` `export const options`). `mcp` runs `luca mcp --transport http` instead, since serve refuses it; stdio is the host's line to the app. Answers at once with `{instance}` and a `servers` frame follows each change. Host defaults to `127.0.0.1`; with no port it takes the first free one from 3000 (3001 for mcp); a port that is taken fails before a child starts. Listening = the port is taken while the child runs |
| `POST /servers/<key>/stop` | Stop that instance and wait for its child to exit (a failed one is only cleared). Every instance the workbench started stops when the host closes |
| `GET /clients` | `{kinds, instances, text}` (`src/workbench/clients.ts`, the `clientWorkbench` feature). `kinds` are the `clients` registry: `{id, title, summary, options, optionsHint, rest, address, instances, origin?}`; `rest` marks a rest client class. `instances` are the ones made here plus every client the project's own code made in the host's container: `{key, id, title, baseURL, rest, by workbench/project, optionsText, calls, failures, lastStatus, lastAt, address}` |
| `POST /clients/create` | `{id, options}`. `options` is what was typed (`parseClientOptions`): a URL alone is `baseURL`, a URL then `name=value` pairs, a bare number is `http://localhost:<n>`, else pairs or JSON as for servers. Makes a new instance each time (`cached: false`) and lists it. Answers `{instance}` |
| `GET /clients/<key>` | `{instance, summary, methods, log, consoleSession}`. `log` is newest first, 200 at most. A rest client's entry comes from its `request`/`response` events (already redacted by the client): `{id, kind: http, at, ok, pending, method, url, fullUrl, line, status, statusText, statusClass 2xx…5xx/cache/error/pending, ms, cached, error, requestHeaders, params, body, responseHeaders, response}`; a payload is `{kind json/text/empty, text, tree}`. `line` is the request as the send prompt reads it. Any other client logs each event it emits: `{kind: event, name, text}`. `consoleSession` is `client-<key>`, where the console binds `api` to the instance |
| `POST /clients/<key>/send` | `{line, confirmed?}` (`POST /bikes {"color":"red"}`, `/bikes` is a GET; `parseRequestLine`: the JSON is the query for GET/HEAD/DELETE/OPTIONS, else the body) or `{method, url, params?, body?, headers?, confirmed?}`. Goes through `instance.request()`, so `beforeRequest()` and the cache apply. A method other than GET/HEAD/OPTIONS to a host off this Mac answers 409 `{needsConfirm}` until `confirmed: true` (`needsConfirm`). Answers `{ok, line, entry}`; the entry also comes as a frame |
| `POST /clients/<key>/call` | `{method, args}` with the inspector's argument rules; `{ok, call, result (a payload), ms}` or `{ok: false, error}`. 30 s timeout |
| `POST /clients/openapi/inspect` | `{url, again?}`: what an OpenAPI 3 or Swagger 2 spec offers (`src/workbench/openapi-clients.ts`). `url` is a URL, a host with no scheme, or a file of the project (`specAddress`). `{url, title, version, description, baseURL, suggestedName, count, calls, text}`; a call is `{id: "GET /pets/{petId}", method, path, name, summary, group, deprecated}`, in group order, `name` the method it becomes. The spec stays in its `openapi` feature instance; `again` fetches it anew. 400 with one line |
| `POST /clients/openapi/preview`, `/apply` | `{url, name, baseURL?, calls, names?, overwrite?}` (`names` = method names by call id). Preview is only for the code view and writes nothing: `{file, blocked, notes, id, code, methods, env}`, `code` cut at 800 lines. Apply writes `clients/<kebab name>.ts`, loads it with `helpers.loadFile` and lists an instance: `{ok, id, key, written, restart, text}`. When the file exists and differs it writes nothing and answers `{ok: false, question}`; send it again with `overwrite: true` after a yes. 409 when blocked. A new file that does not load is removed (422). `restart: true` with no `key` when the client was loaded before: a registered class stays until the host restarts |
| `POST /clients/<key>/clear`, `/remove` | Empty the log; take the instance off the list (one made here is also disconnected; a removed project instance stays off) |
| `GET /chat-services` | `{instances, isolations, defaultIsolation, notice, text}` (`src/workbench/chat-services.ts`): the chat servers (`container.server('chatService')`) the workbench started. An instance: `{key, title, status, port, host, url, wsUrl, healthUrl, assistants, defaultAssistant, isolation, hasToken, sessions, connections, runningTurns, error, startedAt}`; `url` is `http://127.0.0.1:<port>` (a chatServiceClient's `baseURL`), `wsUrl` `ws://127.0.0.1:<port>/api/chat/ws`, `exampleUrl` `http://127.0.0.1:<port>/` (the example chat page, see The chat example page); `status` as for servers. A token's value is never in an answer. `notice` is one line when this luca's chat server lacks the `assistants` or `isolation` option |
| `POST /chat-services/start` | `{assistants, defaultAssistant?, port?, token?, isolation?}` (`readChatServiceStart`). `assistants` are names the project has (an array, or text split by commas or spaces), at least one; the default is one of them (the first); `isolation` is `process` (default) or `inline`. Makes a fresh instance on `127.0.0.1` with an express server of its own (the chat server's own one is cached by port, so a second instance on a port would get the first one's routes and token check) and passes `assistants` and `isolation` to it. Answers `{instance}` while it starts; a `chat-services` frame follows each change. With no port it takes the first free one from 4410 (`networking.findOpenPort`, which sees a listener on any address, 127.0.0.1 only included); starts run one after another. 400 for a bad body, 409 for a port another instance has; a port something else holds is a `failed` row |
| `POST /chat-services/<key>/stop` | Stop that instance (`<key>` is its key or its port; a failed one is only cleared). Every instance stops when the host closes |
| `GET /chat-services/<key>/sessions` | `{key, title, sessions, text}`: the sessions the instance holds now, `{sessionId, assistant, status idle/running, subscribers}` |
| `GET /command/<id>` | `title`, `summary`, `badge`, `usage`, `examples`, `subcommands` (`name`, `args`, `description`, from `export const subcommands`; empty for most), `fields` (`name`, `flag`, `type` string/number/boolean/enum/array/unknown, `options`, `default` as text, `description`, `required`, `positional`, `position`); the last field `__extra__` (`extra: true`) is free text of more arguments |
| `POST /command/<id>/run` | `{values: {name: text or bool}}`. The host builds the argv (`buildArgs`: positionals in order up to the first empty one, later ones as flags; booleans only when they differ from the default) and starts a child `luca <id> …` in the project folder, the way the host started (`childPrefix`: `bun /x/cli.ts`, or the compiled binary). 400 lists missing required fields. Answers the run (below) |
| `GET /runs` | `{runs}`: every run kept, newest first, without `chunks` |
| `GET /runs/<runId>` | `{runId, command, display, status, code, signal, stopped, statusText, ms, chunks [{seq, stream, text}], dropped, meta?}`. 1 MB of text per run, oldest chunks dropped; the last 20 finished runs are kept. A shell run a chat started has `meta` `{conversationId, show, longRunning}` and `display` = its command line |
| `POST /runs/<runId>/stop` | SIGTERM to the child's process group, SIGKILL 3 s later |
| `GET /plugins` | `listed` (`entry`, `source` `luca.yml` or `.env`, in load order), `problem` (`luca.yml` does not parse), `pluginsDir`, `loaded` (what this host loaded), `plugins` (`name`, `link`, `target`, `entry`, `on`, `source`, `loaded`, `adds`, `addsText`), `missing` (entries that resolve to no installed plugin), `borrowed` (the app's block in `luca.cli.ts`: `id`, `type`, `directory`, `helpers`) |
| `POST /borrow` | Makes the edit at once. `{op: copy, registry, id, file, root, overwrite?}`, `{op: borrow, registry, dir, overwrite?}`, `{op: unborrow, id}`, `{op: remove, registry, id}` (the helper's file goes to the Trash; the host finds it from its origin index, never from the request). Answers `{ok: true, op, written, restart, text}`, `text` one line that says what was done and what still needs a person. When it would lose something it writes nothing and answers `{ok: false, op, question}`: ask, then send it again with `overwrite: true`, or a list of the paths agreed to. 409 with `error` when it cannot be made |
| `POST /plugins` | Same answers. `{op: on\|off\|private\|shared, name, entry?}`: `on` lists it in `luca.yml` (made when missing), `off` takes it out of every file that lists it, `private` moves it to the `LUCA_PLUGINS` line of `.env`, `shared` back to `luca.yml`. `{op: link, folder, name?}` makes one link in the plugins folder (the folder needs `luca.plugin.ts`) |
| `GET /endpoints` | `dir`, `dirDisplay`, `notice` (one line when there is no `endpoints/` or no route), `count`, `groups` (`tag`, `routes`), `errors` (`file`, `error`: files that did not load), `server` (below). A route: `id` (`GET /users/:id`), `method`, `path`, `openapiPath`, `summary`, `tags`, `file`, `address` (`request/GET/users/:id`), `fields` (`name`, `in` path/query/body, `type` string/number/integer/boolean/enum/array/object, `required`, `description`, `default` as text, `options`), `body`, `upload`, `rateLimit`. Read in-process, no server needed |
| `GET /endpoints/route?method=&path=` | `{route, server}` for one route; 404 if none |
| `POST /endpoints/request` | `{method, path, values: {name: text}, body?}`. The host builds the URL and JSON body from the route's fields (`buildRequest`, text coerced by type; a non-empty `body` is sent as is) and sends it to its serve child. Answers `{ok, method, url, status, statusText, statusClass, ms, headers [{name, value}], contentType, bodyKind json/text/empty, text, tree, size, sizeText, sent}`, or `{ok: false, error, notRunning?, missing?}` (200, so the app can offer to start) |
| `GET /serve`, `POST /serve/start`, `POST /serve/stop` | the serve child: `{status stopped/starting/running/failed, port, url, runId, text, error}` |
| `GET /docs` | `rootDisplay`, `notice` (no docs folder, or empty), `error` (models file did not load), `count`, `stacks` (one per model in the models file's order, `Base` last as `Other`: `id`, `title`, `slot`, `count`, `cards` with `id`, `title`, `subtitle`, `preview`, `badge` = status, `address` `doc/<id>`). Reloads the collection from disk each time |
| `GET /docs/models` | `models`: `name`, `prefix`, `description`, `count`, `slot`, `fields` (`name`, `kind` string/number/boolean/enum/array/date/object/value, `typeText`, `required`, `default` as text, `description`, `options`), `sections`, `relationships` |
| `GET /docs/item?id=` | `id`, `model`, `slot`, `title`, `path`, `pathDisplay`, `file` (exact bytes as text), `digest` (sha1 of the file), `size`, `sizeText`, `fields` (the model's fields in order with `value` text or null, `items` for lists, then `extra: true` keys the model does not name). 404 for an id outside the collection |
| `POST /docs/save` | `{id, text, digest}`: writes `text` as the whole file, byte for byte, only when the disk file still has `digest`; else 409 with `view` (the file now). Answers `{ok, unchanged, view, text}` |
| `POST /docs/create` | `{model?, title}`: a new document, `<prefix>/<slug>.md` under the model's folder (`-2` when the name is taken; no model or `Base` puts it at the root; a title ending in `.md`/`.mdx` keeps that file name, case and all, so `SOUL.md` is `SOUL.md`), from the model's template when it has one (`{{title}}`, `{{slug}}`, `{{date}}` filled; a `title:` added to the frontmatter when it names none), else a frontmatter with the title and a heading. Answers `{ok, id, model, path, pathDisplay, view, text}`; 400 with no title, 404 for a model it does not know |
| `GET /contentbase` | `rootDisplay`, `modelsDirDisplay`, `notice`, `error`, `fieldTypes`, `extractKinds`, `loadErrors` (workspace model files that did not load: `file`, `fileDisplay`, `model`, `message`), `models`: `name`, `prefix`, `description`, `slot`, `count`, `source` (`models-file`, `tile`, `workspace`, `builtin`), `sourceText`, `file`, `fileDisplay`, `digest`, `editable`, `readOnlyNote`, `spec` (below), `fields` (as `/docs/models`), `sections` (`key`, `heading`, `alternatives`, `extract` text/list/code/custom), `relationships`, `template` (`file`, `fileDisplay`, `exists`) |
| `GET /contentbase/model?name=` | one model in that shape; 404 for none |
| `POST /contentbase/preview` | `{spec, original?}`: `{spec, problems, file, fileDisplay, text, suggestedPrefix}`. Writes nothing. A spec is `{name, prefix, description, fields [{name, type string/number/boolean/date/enum/list, required, default text, description, options}], sections [{key, heading, alternatives, extract text/list/code}]}` |
| `POST /contentbase/save` | `{spec, original?, digest?}`: writes `docs/models/<kebab name>.md`. 400 with `problems`; 409 when the file changed since `digest`, the target exists, or `original` is not a tile model. A rename moves the file and the template. Answers `{ok, view, loadError, text}` |
| `POST /contentbase/delete` | `{name}`: deletes a tile model's file (409 for any other); its documents and template stay |
| `POST /contentbase/query` | `{model, filters [{path, op, value text}], sort [{path, direction}], columns, limit, offset}` or `{model, where: <DSL JSON text>}`. Values are typed by the field's kind on the host. Answers `{ok, total, count, columns [{key, title, kind}], rows [{id, title, address, cells [{text, kind, items}]}], paths [{key, kind, options}], ops, whereText, sortText, code, ms}`, or `{ok: false, error}` (a 200) |
| `GET /files` | `{files, quiet, quietWhen, truncated}`: the project's files, relative and sorted, skipping `.git`, `node_modules`, `.build`, `dist`, `.luca` and other build folders; at most 5000. Files under `.claude/skills/` are in `quiet`: the picker lists them only when the query has one of `quietWhen` (`.claude`, `skills`) |
| `GET /file?path=` | the file in a doc's shape (`id` = `pathDisplay` = the relative path, `model` empty, `fields` empty) plus `missing` (no file yet: empty text, the digest of no bytes). 400 for a path outside the folder (`..`, absolute, or a link that leads out) or a folder, 413 over 2 MB, 415 for a binary file |
| `POST /file/save` | `{path, text, digest}`: as `/docs/save`, for any file in the folder; a missing file is made (with its folders) when `digest` is the sha1 of no bytes |
| `GET /assistants` | `notice`, `historyDir`, `assistants` (`name`, `description`, `model`, `provider`, `modelText`, `toolCount`, `tools`, `folderDisplay`, `conversationCount`, `lastText`, `slot`, `error`), `recent` (newest 30 conversations of any assistant) |
| `GET /assistants/<name>/conversations` | `{assistant, conversations}`: `conversationId`, `thread`, `title`, `messageCount`, `updatedAt`, `updatedText` |
| `GET /assistant/<name>` | the assistant editor's view (`src/workbench/assistant-editor.ts`): `folder`, `folderDisplay`, `source` (`project`, `home`, `extra` = a plugin, `registered`), `editable`, `readOnly` (why not), `modelText`, `tools`, `ownTools` (the `schemas` keys of tools.ts), `use` (the `use` array's entries: `feature`, `only`, `text`, `line`), `files` (the five definition files first, present or not, then the rest; `kind`, `language`, `present`, `sizeText`), `hooks` (every hook `assistant.ts` fires: `name`, `kind`, `params`, `description`, `returns`, `present`, `line`), `providers` (container features with tools, `used`, `only`), `history` (`.history/` backups), `shadows`, `error` |
| `GET /assistant/<name>/file?path=` | one file of the folder as `GET /file` draws it (`pathDisplay` is `<name>/<path>`); a plugin's file reads fine |
| `POST /assistant/<name>/file/save` | `{path, text, digest}` as `/file/save`. 403 for a plugin or registered assistant (`readOnly: true`); a `.ts`/`.js` file is loaded in the vm from a `.staged-` copy first and answers 422 (`parse: true`) when it does not load, the file on disk untouched; the old file goes to `.history/<stamp>-<path>` (`backedUp`); then `manager.discover()`, every live instance reloads and an `assistant-changed` frame (`name`) follows |
| `POST /assistant/<name>/edit` | a pure edit of the text sent: `{op: "hook", hook, text}` appends a hook stub (and the `Assistant` type import) to a hooks.ts text; `{op: "use", feature, only?, options?, remove?, text}` adds, replaces or removes a `container.feature('x').toTools(...)` entry of the `use` array in a tools.ts text (a text with no `use` gets one). Answers `{ok, text, line}`; the tile puts it in the buffer and the human saves |
| `POST /assistant/<name>/copy` | copy a plugin's or the home folder's assistant into `<project>/assistants/<name>` (without `.history`, `node_modules`, the desktop's stamp), where it wins the name. 400 for the project's own, 409 when the folder exists |
| `POST /assistant/<name>/rollback` | `{path}`: the newest `.history/` backup of the file back in place |
| `POST /chat/open` | `{assistant, conversationId?, target?, about?}` (empty or `new` makes `desk-<date>-<6>`). `about: {assistant}` opens the chat about an assistant (below); `about: {helper: {registry, id}}` about a helper (the inspector's brief, `src/workbench/helper-brief.ts`: origin, docs, source up to 24 000 characters, how to work; 404 for a helper the registry lacks). Either is kept with the conversation. Answers `{ok, assistant, conversationId, thread, title, modelText, tools, messages, busy, live}`; `messages` are `{id, role user/assistant, text, tools}` (one assistant message per turn, tool results matched by call id); `live` is the reply in flight |
| `POST /chat/send` | `{assistant, conversationId, text, attachments?}` starts a reply and answers `{ok, turnId}` at once; 409 while a reply runs. `attachments` are `{name, mime?, data}` (base64, 20 at most, 700 MB body); text may be empty with files. See Attachments |
| `GET /chat/extensions?assistant=&conversationId=` | `{features, extensions}`: container features that have tools (`name`, `description`, `builtIn` all/some, `tools` with `builtIn`, `options` that are one plain value), and the conversation's list (`src/workbench/extensions.ts`) |
| `POST /chat/extensions` | `{assistant, conversationId, extensions}`: replace the list. Each entry (`feature`, `only?`, `options?`, `folder?`, `source?`) must build. Answers `{ok, extensions}` or `{ok: false, error}`; a `chat-extensions` frame follows. Kept per thread in the history diskCache |
| `POST /chat/stop` | `{assistant, conversationId}`: aborts the reply (`chat-done` with `aborted: true`). `{ok, stopped}`. A question that waits is skipped first |
| `POST /chat/card` | `{assistant, conversationId, cardId?, action?, values?, text?, cancel?}`: the answer to a card (see Chat cards). `values` is `{<block id>: [text…]}`; `text` is one typed line the host reads against the card (an option's number, label or value, a button's label, else free text); `cancel: true` skips a waiting card; no `cardId` means the card that waits. Answers `{ok, answer}` or `{ok, cancelled}`; 400 with one line when the answer does not fit, 409 when no card waits, 404 for a chat that is not open |
| `POST /chat/settings` | `{assistant, conversationId, provider?, model?, reasoningEffort?}`: this conversation's own routing, saved with it. A missing field stays, an empty one goes back to the assistant's own; a new provider with no model drops the old model. A provider or model change builds the assistant again on the same history. Answers the open view (now with `settings` and `routing` `{provider, model, reasoningEffort}`); 400 for an unknown provider or effort, 409 while a reply runs. A `chat-settings` frame follows |
| `GET /chat/models?assistant=&conversationId=` | `{settings, routing, own {provider, model, text}, efforts, choices [{provider, model, title, detail, ready}]}`, from the AI view (`modelChoices`): providers that can answer, the default first, each with its default model, then models a found server or `KNOWN_MODELS` names |
| `POST /chat/computer-use` | `{assistant, conversationId, enabled}`: computer use for this conversation, saved with it. On starts the chat's own `cua-driver mcp` and mounts its tools. Answers the open view (`computerUse`: `{enabled, status off/connecting/connected/failed, toolCount, error, label, tone, text}`); 409 while the machine switch is off, cua-driver is missing, or a reply runs. A `chat-computer-use` frame follows |
| `POST /chat/retry` | The last turn again: a failed turn reruns its input; a good one is taken out and its message sent again. `chat-history` (`messages`) comes first, then the turn's frames. Answers `{ok, turnId}` |
| `POST /chat/clear`, `/chat/rename` `{title}`, `/chat/delete` | Clear the transcript (keeps tools and settings; `chat-history` with no messages), name it (history title and `metadata.workbenchTitle`; a chat with nothing saved says so), delete its history and stored settings (`chat-deleted`) |
| `GET /chat/export?assistant=&conversationId=` | `{title, filename, markdown}` (`transcriptMarkdown`) |
| `GET /tools` | the project's own tools: `notice`, `count`, `tools` (`id`, `title`, `hint`, `glyph`, `kind` page/view, `renderer`, `page`, `address` `tool/<id>` or `page/<path>`, `origin` own/plugin, `fileDisplay`, `keys` `{action, key, label}`), `errors` (`file`, `fileDisplay`, `id`, `origin`, `error`: a file that did not load or a bad shape, one line) |
| `GET /tools/<id>?<params>` | `{ok, id, title, hint, origin, fileDisplay, keys, kind, renderer, ms}` plus `stacks` (`id`, `title`, `tone`, `count`, `cards` `{id, title, subtitle, preview, badge, tone, address}`), `tree` (the console's tree) or `markdown` (`table` comes as markdown). `ok: false` with `error` when `data()` throws or returns the wrong shape; a file that did not load answers by its file name with `declarationError: true`. 404 for no such tool |
| `POST /tools/<id>/actions/<action>` | `{params, target: {stack, card}}`. Answers `{ok, done: false, token, step}` (step `{kind: choose, title, items [{title, detail}]}`, `{kind: ask, title, initial}`, `{kind: confirm, question, yes}`) or `{ok, done: true, result: {flash, reload, open}}` or `{ok: false, error}` |
| `POST /tools/actions/<token>/answer`, `…/cancel` | `{value}`: a row index, text or a boolean; a null value cancels. Same answers; a cancel is `{done: true, cancelled: true}`. Unanswered actions end after 10 min |
| `GET /voice/engines` | `{engines, defaults}`: every speech engine (`voiceProviders.list()`: `id`, `kind` stt/tts, `label`, `engine`, `where`, `problem`) and the default spec of each kind |
| `GET /voice/voices?tts=` | `{voices [{id, label}], error?}` of one text-to-speech engine |
| `GET /voice/setup` | The voice setup tile's view (`voiceProviders.setupView()`): `{preferences, active {stt, tts, voice}, engines, guides, configFile, preferencesFile}`. An engine adds `status` (ready, needs key, not running, not installed), `statusText`, `configured`, `keyEnv`, `guide` to `/voice/engines`' row; local servers are asked (1.5 s). A guide is `{id, kinds, label, summary, needs key/server/app/install, keyEnv?, link {title, url}, command?, terminal?, ready}` |
| `POST /voice/choose`, `/key`, `/add`, `/remove`, `/sample` | `{stt?, tts?, voice?, language?}` (empty = default) saved in `~/.luca/store/voice.json`; `{engine, value}` a key for elevenlabs, telnyx or a speech server of the machine file; `{id, kind, baseURL, model?, voice?, apiKey?}` an OpenAI-compatible server; `{id}`; `{tts?, voice?}` answers `{engine, voice, ms, wav}` (base64). The others answer `{ok, …, view}`; a refusal is 400 with one line. Servers go in `~/.luca/model-providers.yml` as text edits of one entry (comments stay). A key's value goes in the project's `.env` (mode 600) and the host's environment; the entry gets only `apiKeyEnv`, the variable's name (the engine's own, else `<ID>_API_KEY`) |
| `/voice` | `?assistant=&conversationId=` plus optional `stt`, `tts`, `voice`, `language`. The luca voice protocol (`src/voice/protocol.ts`): JSON control messages and binary PCM16 frames. Turns run through `ChatSessions.voiceTurn`, so `/ws` gets the same `chat-*` frames as a typed turn. Closes 1008 without a chat. See Voice |
| `/ws` | `hello`, `subscribed`, and for attached helpers `state` (`text` = pretty state) and `event` (`name`, `text`, `at` ms) frames. For runs: `run-start` (`runId`, `display`), `run-output` (`runId`, `seq`, `stream` stdout/stderr/note, `text`, ANSI stripped), `run-exit` (`runId`, `code`, `signal`, `stopped`, `ms`, `text` = `exit 0 · 1.2 s`). `run-open` (`runId`, `display`, `conversationId?`): a chat's `startRun` asks the app to show that run (see Runs). `serve` (`serve` = the serve view) on every serve state change. `servers`, `clients` and `chat-services` (no body: read the view again) when an instance of the servers, clients or chat services tile changes. `clientLog` (`key`, `entry`) for each new or finished call of a listed client. Chat: `chat-start` (`text` = the user's message), `chat-delta` (`text` = the next piece), `chat-tool` (`tool` = `{id, name, argsText, status running/done/failed, resultText, ms}`, sent at start and at end with the same id), `chat-done` (`text`, `aborted`, `ms`), `chat-error` (`error`), `chat-reasoning` (`text` = the next piece of thinking, never saved), `chat-settings` (`settings`, `routing`, `modelText`, `title`), `chat-history` (`messages`), `chat-computer-use` (`computerUse`), `chat-deleted`, `chat-card` (`card`: a pinned card, new or changed), `chat-card-removed` (`cardId`); each has `assistant`, `conversationId`, `turnId`. An `askUser` question is `tool.card` of its `chat-tool` frame |

A project helper's JSDoc is read from its source file when it is first
looked at, and again after an edit (`src/workbench/helper-docs.ts`), so its
methods have docs without `luca introspect`.

Every helper view (registry cards, `GET /helper`, `GET /command`) carries
`origin`: `{kind, tag, label, file?, dir?, root?, plugin?}`, kind `own`,
`borrowed`, `plugin`, `home` (`~/.luca/<type>`) or `builtin`
(`src/workbench/origins.ts`). The host scans the folders the CLI loads, in
its order (plugins from `LUCA_PLUGINS`, literal `discover`/`usePlugin` calls
in `luca.cli.ts`, own folders, `~/.luca`), and names files as the helpers
feature does; the first folder with a name wins, as in a registry. A name
the helpers feature did not register is built in. Read once per host.

Command children run in their own process group with stdin closed,
`FORCE_COLOR=0` and `LUCA_WORKBENCH_RUN=<runId>`. They die with the host: on
close, and in a process `exit` handler. A `kill -9` of the host leaves them
running (nothing can catch that).

### Borrowing helpers

Seeing a helper in one project and getting it into another. The host of
the **receiving** project does all file work (`src/workbench/borrow.ts`,
`plugins.ts`, `cli-file.ts`, `changes.ts`). The source project is only read.

**There is no diff to review.** A click or key makes the edit, and the
status line says what was done; git is where a person looks at a diff. The
host still works the whole edit out before the first write (`Plan`), and
`applyPlan` refuses any path outside the receiving project (or the plugins
folder, for a link). It asks one plain question only when the edit would
lose something: a different file of the same name, or a name that already
loads from elsewhere. `Shell.makeChanges` sends the requests, asks in the
palette (Esc is a no), and restarts the host once at the end.

- **take into…**: `t` on a registry card (`lucaRegistry.take`) or in the
  helper tile (`lucaHelper.take`), or `:take <project> [copy|borrow]`. The
  palette asks for the project (known ones, or `another folder…`), then the
  way. A built-in helper cannot be taken.
- **remove**: `x` on a registry card (`lucaRegistry.remove`, `:remove`).
  Only a helper whose origin is `own` with a file can go
  (`TakeSource.removeRefusal`, pure; the host's `planRemove` checks again
  and says where a borrowed, plugin, `~/.luca` or built-in one is changed).
  The file goes to the Trash (`moveToTrash`: `/usr/bin/trash` on macOS, the
  freedesktop Trash on Linux), since git cannot bring back one that was
  never committed. When that fails the file stays. The line after it names
  each project file that still imports it. `LUCA_WORKBENCH_TRASH_DIR` moves
  the Trash for tests and check runs.
- **Hard copy**: the file goes to the same place under the receiving
  project's `<registry>/` (an assistant folder is copied whole). A file
  that exists and differs, or a name another origin already loads, is a
  clash; a built-in name is blocked (a project helper of that name never
  loads). Relative imports come along, since it would not load without them.
  Packages the target lacks are named in the line after it.
- **Borrow**: `luca.cli.ts` gets one marked block
  (`// luca-desktop:borrowed:begin` … `:end`) with
  `async function lucaDesktopBorrowed(container)` holding one
  `await container.helpers.discover("<type>", { directory: "<abs>" })` per
  folder. The CLI calls the file's exported `main(container)` before it
  discovers the project's own folders (`loadCliModule` in `runner.ts`). A
  file with no `main` (or no file) gets `export async function main` inside
  the block; a file with its own `main` gets one marked line,
  `await lucaDesktopBorrowed(container) // luca-desktop:borrowed`, as the
  first statement of it. Removing the last borrow takes out the block and
  that line and gives back the user's file byte for byte (a file only the
  app made is deleted). discover takes a folder, so a borrow brings every
  helper of that type in it; the line after it names them. Luca cannot discover
  one file. Endpoints and assistants cannot be borrowed (discover does not
  register them): hard copy them.
- **Plugins tile** `luca://<project>/plugins` (`Space b`, `b` in the
  registry, the palette's `<project> plugins`): the plugins listed in
  `luca.yml` (committed) and in `.env` (private), installed plugins with on/off and what they add, entries that resolve to
  nothing, and the borrowed folders. `j`/`k` move, `t` turns on/off (or stops
  a borrow), `p` or the pill on a row keeps a plugin private or shares it
  (`PluginsContent.privacy`), `l` links a known project folder (`:link-plugin <path> [name]`),
  `:plugin on|off <name>`. The result shows at the top.
  What a plugin adds is one count pill per helper type (in the type's
  color); `o` (or a pill) opens the names, one block per type, 40 at a time
  with "more", each a link to its tile when the plugin is loaded
  (`PluginsContent.address`: features, clients, servers and selectors to the
  inspector, commands to the command tile; endpoints and assistants have
  none). `/` asks for a filter (`:filter <text>`): only names with that
  text show, in every plugin (`PluginsContent.adds(_:matching:)`).
- **Plugins folder**: `~/.luca/plugins`. `LUCA_WORKBENCH_PLUGINS_DIR` moves
  it (tests, check runs); then a project names a plugin by its full path,
  which the CLI also reads. Bun reads `.env` only for variables not already
  set, so a host started with `LUCA_PLUGINS` in its environment ignores the
  project's line: check runs must `unset LUCA_PLUGINS`.
- Origin colors (`WorkbenchStyle.originColor`): own accent, borrowed
  `syntax.function`, plugin `syntax.type`, `~/.luca` `syntax.property`,
  built in faint. Registry cards draw `origin.tag` in that color
  (`IndexCard.badgeTone`). Diffs: added `good`, removed `bad`; clashes `warn`.
- Tests: `test/workbench-borrow.test.ts` (pure parts and a real host
  on scratch projects; `WORKBENCH_TEST_TMP` picks the folder),
  `Tests/LucaDesktopTests/BorrowHelpersTests.swift`.

### Endpoints and requests

- The host reads `endpoints/` (else `src/endpoints/`, as `serve` does)
  itself: each file through `helpers.loadModuleExports`, then the same
  `Endpoint` class `serve` mounts, `toOpenAPIPathItem()` per method. So the
  list needs no server, and matches what the server answers. Modules load
  again only when a file's mtime changes (`EndpointIndex`). A file that
  throws is listed under `errors`; a load runs the file's top-level code in
  the host.
- Groups: the route's first tag, else its first path segment (`/health`).
  Tags first, then path groups. zod marks a field with a default required;
  the host does not (`fieldOf`).
- **One serve child per host** (`ServeControl`). Start picks a free port
  from 3100 (`networking.findOpenPort`) and runs
  `luca serve --port N --host 127.0.0.1 --no-open` through `CommandRuns`, so it is a run:
  its log is `GET /runs/<runId>` and the run frames, it dies on stop, on
  host close and in the host's exit handler, and the app's quit ends the
  host. `starting` until `GET /openapi.json` answers (30 s, then `failed`
  and stopped); an exit that was not a stop is `failed`, `error` = the
  child's last lines. `CommandRuns.start` takes an `onExit`. Closing the
  endpoints tile does not stop the server; the host's end does. The child
  listens on `127.0.0.1` only, since opening a tile is enough to start it.
- **Endpoints tile** `luca://<project>/endpoints` (`Space h`, the palette's
  `<project> endpoints`): routes with a method pill and the path (`:params`
  in the key color), the server card (`ServeBadge`, start/stop) and its log
  (`RunTranscriptCard`, last 60 lines). `j`/`k`, `Enter` opens the request
  tile, `s` start/stop, `l` the log, `:request <METHOD> <path>`,
  `:serve start|stop`.
- **Request tile** `luca://<project>/request/<METHOD>/<path>` (id
  `GET/users/:id`, `RequestAddress`). Fields grouped Path / Query / Body,
  a raw JSON body, then the response: status, time, size, the URL sent,
  headers (`h`), body as the console's value tree (two levels open) or text
  (`v`). `r` or `Enter` in a field sends; `:arg <name> <value>`,
  `:body <json>`, `:send`. Address options prefill fields (`?id=4`,
  `?body=`). A send with the server stopped asks in the palette to start
  it, then sends when it is up. `u` the endpoints tile.
- `ServeMonitor` (`ServeAndHTTP.swift`) is the shared, dumb view of the
  serve child: the host's state from `serve` frames and its log from the run
  frames. `@Published` sinks fire before the value is stored: act on the
  value passed, or on the next turn (as `RequestContent.serveChanged` does).
- **Opening a tile that needs the server starts it** (`ServeMonitor.ensure`):
  page (a serve path), request, and endpoints when there are routes. Only a
  `stopped` server, once per host: one the user stops stays stopped while the
  tile is open, and a `failed` one keeps its error on screen. Tiles that open
  together share one start (`ServeControl.start`).
- Colors (`HTTPTone`, pure and tested): GET info, POST good, PUT warn,
  PATCH `syntax.type`, DELETE bad; 2xx good, 3xx info, 4xx warn, 5xx bad;
  running good, starting info, failed bad, stopped faint.
- Tests: `test/workbench-endpoints.test.ts`,
  `Tests/LucaDesktopTests/EndpointsTests.swift`. The borrow tests resolve
  their temp folder with realpath (`/var` vs `/private/var`).

### Docs, assistants and chat

- Client shapes: `Sources/Projects/WorkbenchDocsChat.swift`.
- **Docs** `Space d` (palette `<project> docs`): card stacks by model, each
  model in its color (`WorkbenchStyle.slotColor(slot)`, the host's slot;
  `IndexStack.tone` / `IndexCard.tone` = `slot:<n>` draw the dot and card
  bar). `m` the models view, `?model=` focuses a stack. A project with no
  `docs/` gets the host's one-line notice. `n` makes a document: the
  palette asks the model (not with one), then the title; `:new [Model]
  [title]` in the tile and `:new-doc [Model] [title]` anywhere take them
  typed (a first word that names a model, `Other` for none). The host
  writes the file (`POST /docs/create`, `LucaDocsContent.newDocument`),
  the doc opens in source view beside the tile, and the project's docs
  tiles reload.
- **Models** `Space D`: a card per model, fields with kind-colored types
  (`WorkbenchStyle.fieldColor`), enum values as chips, the default marked.
- **Doc**: `WorkbenchDocBuffer` holds the file as `DocText` (byte for byte)
  plus the digest it came from. Preview and rich show the frontmatter as
  fields (`DocFieldsCard`, read only; edit it in source). Rich is
  `WorkbenchRichEditor` (swift-markdown-engine, `RichEditorTheme`); source
  is the shared `SourceEditorController`, which takes any
  `SourceEditorText`. `Cmd-s` / `:w` sends the
  whole text with the digest; a 409 becomes a conflict bar (`d p` keep
  mine, `d o` take the file). `:replace <old> => <new>` edits from the
  command line (quiet check runs).
- **Assistants** `Space c`: an Assistants stack (model, tools, conversation
  count; `Enter` or `n` new chat, `c` past conversations in the palette) and
  Recent conversations (`Enter` reopens). It reloads on `chat-done`.
  Manuals and guides are not here: `GET /assistants` leaves out
  `manual:<id>` and `guide:<id>` and their conversations
  (`withoutRecipes` in `src/workbench/recipes.ts`).
- **Recipes** `Space k` (`:recipes`): the person's word for a manual is a
  recipe, and a guide is a walkthrough. Three stacks from `GET /recipes`:
  Recipes (title, steps and pieces; `Enter` goes on with the newest build or
  starts the first, `n` starts a new one), Builds you started, and
  Walkthroughs. A recipe still runs on its assistant, but no card or chat
  title shows that name (`WorkbenchChat.shownName`). A file that does not
  parse is named in the notice line. Code and folders keep `manual` and
  `guide`; only what a person reads says recipe.
- **Enter on any card-stack index** (`index.open`): in an organized
  workspace the card opens in the index's own tile (`Shell.replace`: same
  slot, group and focus; the index closes); in a free one it opens a new
  tile. `Shift-Enter` (`index.openOther`) does the other one.
- **Doc → chat**: the doc tile's fourth tab, `chat` (`?view=chat`). The
  first `c` picks an assistant (the last one picked first, kept in the
  app's defaults, so `Enter` takes it again) and starts a chat inside the
  tile with the document as its first message (`chatOpener`, whole up to
  24 000 characters, through the chat address's `?say=<text>`). The tile
  holds the `WorkbenchChatContent` as a child and keeps its id in its own
  address (`?chat=<id>&chatAssistant=<name>`), so a restart reopens it.
  `c` again toggles between the chat and the doc view; `n` on the chat tab
  starts a new one in place; `, D` drops back to the doc. On the chat tab
  the tile's `keyKind` is `luca-chat+luca-doc`: chat keys win a clash
  (`i`, `r`, `u`), the doc's tab keys still work.
- **Companion tiles.** `Shell.open(uri, near:, group: true)` is how a tile
  opens something that belongs to it (lucaExpert about an assistant or a
  helper, a chat's tech support, a helper's console). In a free workspace
  the companion takes half of that tile's own space (`Shell.splitFrames`,
  pure: right of a wide tile, below a tall one; the tile keeps the other
  half) and the two are grouped; an organized slot splits the same way
  (`Workspace.add`). `share:` and `sideBySide:` change the split (a
  helper's chat: 80% on the right). Never place a companion by hand; a
  plain `near:` without `group` still opens beside the tile at full size.
- **Close takes one tile of a group at a time** (`Mod-q`, `:q`): the one
  that joined last (`Workspace.closesFirst`), so a chat's canvas goes
  before the chat and a helper's chat before the helper. The rest of the
  group takes the space back (`Workspace.remove(_, reclaim:)` in free mode,
  the tree in organized mode) and keeps focus.
- **A hidden tile stays open but is not drawn** (`Mod-m`, `:hide`;
  `Workspace.hidden`, saved in `state.json`). It keeps its slot in the tree
  and its free frame. `Workspace.visibleTiles` and `applyTree` leave it
  out, so every caller does. `Mod-Shift-m` (`:unhide`, `:show`) shows all
  hidden tiles of the current workspace. `focusTile` on a hidden tile
  shows it. Focus never rests on a hidden tile (`hide`, `remove`). The
  status line says `2 HIDDEN` while a workspace has some
  (`Workspace.hiddenNote`); a click on it shows them.
- **A tile too small for its body shows a label** (`TileCollapse`, pure):
  under `TileContent.minimumSize` in width, the glyph and the title down
  its side; under it in height, the header alone. The body stays in the
  view, hidden, so its state is kept. The floor is 220 x 120; card-stack
  indexes ask for 320 wide, the helper tile for 300. A new kind with wide
  content overrides `minimumSize`.
- **Chat** `Space n` (one assistant opens straight away, else the palette
  asks): `luca://p/chat/new?assistant=x` asks the host for an id and the tile
  takes it (`uri.with(id:)`), so a restart reopens the same conversation.
  `WorkbenchChatTranscript` (pure) applies the frames: one reply at a time
  per conversation, so every frame of it belongs to the live turn.
  `i` writes, `Enter` sends, `Ctrl-c` stops, `h` history, `n` new,
  `:say <text>` sends from the command line. `/console` as a message is
  never sent: it opens (or focuses) a console beside the chat, grouped, at
  session `chat-<conversationId>`, where the host binds `assistant` to that
  chat's live instance on every entry (`ChatSessions.liveInstance`, the
  `ConsoleSessions` bindings callback; a name the user reassigns stays
  theirs). `t` adds a feature's tools to
  this chat only (tools, folder, options in the palette; a header chip
  opens its settings). `s` opens lucaArchitect as its tech support
  (`?extends=<id>&extendsAssistant=<name>`, `POST /chat/open` `target`): the
  host gives it `extendChat`, `inventChatTools` and friends for that chat. An
  assistant on a coding agent gets its added tools over `/mcp/chat/<token>`.
  Colors: user accent, assistant
  `syntax.function`, tool `syntax.type`; tool state running info, done good,
  failed bad (`roleColor`, `toolStateColor`).
- **Chat settings** (`WorkbenchChatSettings.swift`, the strip under the
  header, `LucaChatSettingsStrip`): a full chat. `, m` model, provider and reasoning effort for this
  conversation (`:model [provider] <name>`, `:effort <level|default>`),
  `, c` computer use for this chat (`:computer-use [on|off]`; a chip, first
  in the strip, says so while it is on), `, T` show thinking, `, o` show tool output (both app-wide, in the app's
  defaults; with tool output hidden each call is one line), `o` opens one
  message's calls and thinking, `] ]` / `[ [` move between messages,
  `y m` copies one, `, i` the tool call history (`ChatToolHistory`, pure;
  a panel at the chat's right, per tile: one collapsed row per call, a click
  opens its args and the first 2 000 characters of the result; a result of
  20 000 characters or more is red), `, r` retry, `, n` rename, `, e` export (copy, or a
  file in Downloads), `, X` clear, `, D` delete. A chip in a strong tint is
  this chat's own choice. Thinking is streamed only: the host never saves
  it, so a reopened chat has none for old turns.
- **The message box** grows with the text up to 10 lines. A drag of the
  rule over it sets a height it keeps (never more than 60% of the tile); a
  double click on the rule, or a drag down to under two lines, makes it
  automatic again. `:box <lines | auto>` does the same from the command
  line. One height for every chat, in the app's defaults (`ChatMessageBox`,
  pure, `WorkbenchChatMessageBox.swift`). `Shift-Return` adds a line (the
  shell inserts it: SwiftUI's field would send).
- **Chat cards** (`src/workbench/cards.ts`, `WorkbenchChatCards.swift`;
  tests `test/workbench-cards.test.ts`, `ChatCardsTests.swift`): a small
  native view in a chat that the host owns. A card is a list of blocks
  (`text` markdown, `fields` rows, `status` with tone and progress,
  `choice`, `input`, `buttons`), a `status` (`open`, `waiting`,
  `answered`, `cancelled`) and `answerText`. The tile draws each block as
  sent (`ChatCardView`) and posts what was picked (`POST /chat/card`); it
  knows no card by name. The host adds the Send button a card needs
  (`normalizeBlocks`), checks the answer (`checkAnswer`), and rewrites a
  settled card to its text plus one status line (`settledBlocks`).
  - The host side is the feature `chatCards`, one instance per
    conversation (`container.feature('chatCards', { chat })`, exactly
    those options: instances are cached by them). `show` / `update` /
    `remove` pin a card over the message box (`chat-card` frames,
    `cards` of `POST /chat/open`); a press of its buttons emits
    `answered` and the card stays. `ask` shows a card and waits; one
    card waits at a time.
  - Every chat gets `askUser` (`chatCards.toTools()`; a coding agent over
    `/mcp/chat/<token>`): one question, kinds select, multiselect,
    confirm and text, a recommended option, a free "other" answer. Its
    card rides on the tool call (`tool.card`) and is drawn in place of
    the call, also with tool output hidden. A reopened chat gets the
    settled card from the saved call (`askUserCardFromHistory`). A
    stopped or ended turn skips a question that still waits.
  - Keys: `a` (`lucaChat.answer`) answers the card that waits from the
    palette, one field per step, with "Skip the question" as a row;
    `:answer [number | option | text]`, `:skip`. The card's own fields
    and buttons are the mouse's way.
  - Checked on screen in a quiet run for `a`, `:answer` and `:skip`. A
    click in the card and a pinned card were not: nothing pins one yet.
- **Attachments** (`src/workbench/chat-attachments.ts`,
  `WorkbenchChatAttachments.swift`; tests in `workbench-docs-chat.test.ts`,
  `ChatAttachmentsTests.swift`): `Cmd-V` with pictures or copied files on
  the pasteboard (several at once), a drop on the chat, `A` or the
  paperclip (the file picker), `:attach [path | clear]`. Text with a
  picture (a spreadsheet's cells) pastes as text. Files wait in a tray
  over the box and go with the next message (`:say` too); a failed send
  puts them back. The host saves each in
  `<project>/.luca/attachments/<conversationId>/` (a `.gitignore` of `*`
  there) and adds an `<attachments>` note with the paths after the
  person's words, so the assistant reads any file with its own tools. PNG,
  JPEG, GIF and WebP up to 8 MB also go to the model as image parts; the
  app makes HEIC and TIFF PNG first. Movies, PDFs and the rest are path
  only. `messagesView` turns the note back into `attachments`; a sent
  picture shows as a thumbnail (read from disk, local projects only), a
  click opens the file in its app. One file is 300 MB at most. While a
  reply runs, files wait (they are not queued).
- Not there yet (the host has no such thing): access mode, project mode,
  presets, skills, handoff, save to docs.
- The host keeps one assistant instance per open conversation
  (`manager.create(name, {cached: false, historyMode: 'session'})` +
  `resumeThread(<prefix><conversationId>)`), saves after each reply as
  `luca chat` does. Thread = `<assistant>:<cwdHash>:<conversationId>`, so
  `luca chat`'s daily threads open here too.
- **History location**: `conversationHistory` uses `diskCache` at
  `$XDG_CACHE_HOME/luca/disk-cache-<cwd hash>` (default `~/.cache/luca`),
  one folder per project folder. Tests and check runs set `XDG_CACHE_HOME`
  to a scratch folder; `GET /assistants` reports `historyDir`.
- **No-LLM chat**: the host tests put a stand-in model in the scratch
  project's `luca.cli.ts` (`modelProviders.registerLocal('stub', …)` and
  `registerTransport('openai-chat-completions', …)` yielding `chunk` events
  and a tool call). Use the same trick for a check run.
- Tests: `test/workbench-docs-chat.test.ts`,
  `Tests/LucaDesktopTests/DocsAndChatTests.swift`.

### A project's own tools

Guide for project authors: `docs/declaring-tools.md`.

- **Declaration**: one file per tool in `workbench/` (the project's, then
  each loaded plugin's, from `origins.ts` `sources()`), default export a
  tool or an array. Page tool `{id, title, hint?, glyph?, page}`; view tool
  `{id, title, hint?, glyph?, renderer?, data(ctx), actions?}`, `ctx` =
  `{container, params, project}`. Files load through
  `helpers.loadModuleExports` and again when their mtime changes, so an edit
  shows on the next reload, no restart. The project's own id wins a clash.
- **Host** (`src/workbench/tools.ts`, `ToolIndex`, `ActionRuns`): shapes
  are pure and tested (`shapeTool`, `shapeData`, `shapeStep`,
  `shapeResult`, `loadErrorText`). The last stacks' raw cards are kept per
  tool and params, so an action's `target` is the author's own card object.
  An action whose `run` returns an iterator is a dialogue: one token per
  running action, `gen.return()` on cancel.
- **App**: page tools open the existing page tile (`page/<path>`); view
  tools are `luca-tool` (`ToolContent`, an `IndexContent` in
  `Keymap.indexKinds`): `stacks` draws `IndexView`, `tree`
  `ConsoleTreeRow`, `markdown` `tilesMarkdown()`, an error a bad-tinted card.
  Card ids are `<stack>/<card>`; a card with no address opens nothing.
- **Declared keys** (`Sources/Input/ToolKeys.swift`, pure): one stroke
  each; never a shell chord, `Mod` or `Esc`; a clash with the kind's or
  every tile's keys is a warning in the tile and the built-in wins.
  `TileContent.declaredKeys` / `pressDeclared` carry them; `Shell.handle`
  routes them before the router; the keys view lists them as "This tool's
  actions". Actions run through the palette (`choose`, `ask`, `confirm`);
  `Esc` cancels on the host (`palette.onEnd`, one turn later, as the web
  bridge does). `.` lists every action (clashing ones too), `:action <id>`
  runs one from the command line.
- **Lists**: `ProjectToolsStore` caches `GET /tools` per project on each
  new host (and `r` in the overview). The overview's Tools grid shows
  declared tools after the built-in ones with `DeclaredMark` (a small
  diamond) and a `project` / `plugin` tag, plus a warn card listing failed
  declarations. Palette group `own tool`. `Space w` (`luca.tools`) asks the
  host afresh and lists them. Colors: own `syntax.keyword`, plugin
  `syntax.type` (`WorkbenchStyle.declaredColor`); kind `luca-tool` is
  `syntax.keyword`. Named tones (`good`, `warn`, `bad`, `info`, `accent`,
  `muted`) and `slot:<n>` go through `WorkbenchStyle.toneColor`; a card's
  tone also colors its badge.
- Tests: `test/workbench-tools.test.ts`,
  `Tests/LucaDesktopTests/ProjectToolsTests.swift`.

## Fonts

`fonts.mono` in `settings.yml` sets the code font (`FontSettings`, tests
`FontSettingsTests`): a family name as Font Book shows it, or a
PostScript name. It is read once at launch. A name that is not installed
falls back to the system monospace font. It reaches `Theme.chrome` (so
`WorkbenchStyle.code`), the terminal, nvim, `CodeHighlighter`, the console
input, markdown code, the CodeMirror page (an injected style rule: the
prebuilt page names its own font) and web tiles (`--al-font-mono` in
`hostTheme()`). The UI (prose) font is not configurable yet.

      fonts:
        mono: Operator Mono

## Tile capture

Pictures and movies of tiles (`Shell+Capture.swift`, `TileCapture.swift`,
tests `TileCaptureTests`). `Space i` (`capture.image`) is a PNG of the tile
in focus and its group, `Space I` (`capture.tile`) the tile alone, `Space V`
(`capture.video`) starts a movie of the group and stops any movie.
`:capture image|tile|video|stop`; `:capture screen` and `:capture
screen-video` take the whole display the tile in focus is on, other apps
included (`Space V` stops that movie too). The status line shows `● REC m:ss` while one
records; a click stops it. Beside it, a speaker and a mic icon turn the
Mac's sound and the mic on or off (`:capture audio|mic [on|off]`).

- **Sound.** Movies record the Mac's sound (this app's own left out; on by
  default) and the mic (off by default). Both choices are kept in the
  app's defaults (`capture.systemAudio`, `capture.microphone`). The movie
  is written by `MovieWriter` (AVAssetWriter: H.264, AAC stereo for the
  Mac's sound, AAC mono for the mic), not `SCRecordingOutput`: changing a
  live stream's audio settings ends an `SCRecordingOutput` movie, so the
  Mac's sound always streams and "off" zeroes its samples, which keeps the
  track in time and lets it come back on mid-movie. The mic is opened only
  when it is on as a movie starts (no prompt or orange dot otherwise);
  turned on later, it joins the next movie. AVAssetWriter refuses the
  stream's PCM as it comes (-12780), hence AAC.
- **Audio follows the filter's apps.** A filter that lets in only the
  tile windows takes audio only from this app, so the tile filter
  excludes every other window instead. A window that opens during a movie
  is in it.

- **Native, not the luca `screenCapture` feature.** ScreenCaptureKit
  captures only the tile windows asked for (`SCContentFilter(display:including:)`
  over the box around them), so no other app, panel or the status line is
  in the shot, and a group's gaps are clear in the PNG. Movies use
  their own writer (H.264 `.mov`, see Sound), which stops cleanly: the feature's
  ⌃⌘Esc stop needs Accessibility and cannot run for an ssh project. The
  box is fixed when a movie starts. It needs the Screen Recording
  permission; macOS asks the first time.
- **Where** (`CapturePlan`, pure): the project's own `screen-captures/`
  when it has one, else `screenCaptures.dir`, else `~/Desktop/screen-captures`.
  Files are `<project>-<kind or group>-<yyyy-MM-dd-HHmmss>.png|mov`.
  Read on each capture:

      screenCaptures:
        dir: ~/Desktop/screen-captures
        projectFolder: true    # false: always use dir

## Voice

Talk to a chat and hear the reply. `, v` in a chat tile (`lucaChat.voice`,
`:voice [on|off]`, `:talk`) turns it on; `, s` stops a reply that is being
spoken. One chat has the mic at a time.

- **The host does the speech work** (`src/workbench/voice.ts`, the
  `voiceChat` and `voiceProviders` features in `src/agi/features/`). The app
  only records and plays: `Tiles/Workbench/Voice/` (`VoiceCoordinator` the
  audio engine and voice-activity detection, `VoiceSocket` the `/voice`
  socket, `VoiceProtocol` the frame format, `VoiceBar` the strip under the
  header). Ported from the agentic-loop presenter app.
- **Turn taking is hands-free**: the app hears speech start (an onset
  threshold over a learned noise floor, 0.28 s), streams 16 kHz PCM16, and
  ends the utterance after 0.9 s of quiet. The host transcribes, runs the
  chat turn, speaks the reply clause by clause as it streams
  (`SpeechTurn`), and sends PCM back. The app says when playback ends.
- **Barge-in** (talking over a reply stops it) is on only with headphones,
  judged by the output device's name, since speakers would hear
  themselves. `bargeIn: on|off|auto` in settings changes that.
- **The first word** is kept by `VoiceOnsetDetector`: it judges loudness
  over 0.1 s and keeps the last 0.8 s, by time. A mic sends pieces of any
  length (20 ms or 100 ms), so never count pieces.
- **Spoken commands** skip the model: "scroll down", "a little more",
  "next tab", "open Slack" (`voiceCommands`, one per chat,
  `src/workbench/voice-commands.ts`). They work only in a chat with computer
  use on (`, c`) and add no permission of their own. After 0.1 s of quiet
  the app sends `voice.input.paused` (`VoicePauseDetector`) and the host
  transcribes at once. If the whole sentence is a command and the user stays
  quiet for 0.18 s more, the host runs it through its own cua-driver and
  answers `voice.command`; the app ends the recording there. Other words take
  the normal turn, which transcribes the whole recording again: quiet speech
  counts as a pause, so the early words can miss its end. A command is not in the chat
  history. Only actions that change nothing belong in `matchVoiceCommand`:
  nothing asks first, and speech-to-text mishears. A paid engine is never
  asked early (`voiceProviders.isCloud`).
  Last sound to driver call, measured with generated speech and a stand-in
  driver: about 0.3 s with a `whisper-server` that stays loaded, 0.7 s with
  `whisper-cli`, which loads its model on each call.
- **Engines** come from `voice:` in `settings.yml` (`VoiceSettings`, sent
  as the socket's query), else the voice tile's choice
  (`~/.luca/store/voice.json`, one for every project), else the host's
  defaults: the first `kind: stt` and `kind: tts` entries of
  `~/.luca/model-providers.yml`, else `whisper-cli` for speech-to-text.
- **The voice tile** (`Space v`, `luca-voice`) shows every engine with
  its status and the one in use, and the engines to get
  (`VOICE_ENGINE_GUIDES` in `voice-providers.ts`: ElevenLabs, Telnyx,
  VoiceBox, Kokoro and Whisper servers, whisper.cpp, OpenAI). `t` / `s`
  choose (a new text-to-speech engine goes on to its voices), `v` the
  voice from the engine's own list (`GET /voices`: Kokoro and other
  OpenAI-compatible servers, ElevenLabs, OpenAI, Telnyx, VoiceBox
  profiles; a typed id is the last row). The tile also shows that list
  under the header (60 at a time, `/` filters, each with a play button
  that speaks a line in it), `p` plays a sample
  (`AVAudioPlayer`), `k` a key (hidden field), `a` a server (kind, URL,
  name, model), `x` removes one, `g` opens a key or download page, or the
  `whisper-cpp` terminal installer. It warns when `settings.yml` `voice:`
  overrides the choice. A saved voice applies only to the engine it was
  picked for. OpenAI's key stays the AI tile's.
- **Telnyx** is an engine both ways: speech-to-text streams the utterance
  (`transcribeWithTelnyx`, Deepgram nova-3, linear16), text-to-speech
  decodes its mp3 with `afconvert` (else `ffmpeg`). `telnyxConnector`
  takes `apiKey`, so a key from model-providers.yml works.

      voice:
        stt: whisper            # a provider id, openai, or whisper-cli[:base.en]
        tts: kokoro             # a provider id, openai, elevenlabs, voicebox
        voice: af_heart
        bargeIn: auto

- A provider's key is the environment variable its `apiKeyEnv` names. The
  voice tile writes the value to the project's `.env`, never to
  model-providers.yml. An `apiKey` typed in that file by hand still works.
- The mic needs `NSMicrophoneUsageDescription` (Info.plist) and, under the
  hardened runtime, `com.apple.security.device.audio-input`. An ad-hoc
  build asks for the mic again after each rebuild.
- Tests: `test/voice-*.test.ts` (`voice-setup.test.ts`: the choice, keys,
  servers and Telnyx with a stand-in connector), `test/workbench-voice.test.ts`
  (a real host with fake speech servers), `Tests/LucaDesktopTests/VoiceTests.swift`
  (holds a frame encoded by the TypeScript side, so the two cannot drift),
  `VoiceSetupTests.swift`.

## Computer use

An assistant reads windows, clicks, types and presses keys in real apps on
this Mac. cua-driver (https://cua.ai) does the work; the host reaches it
with the `mcpBridge` feature (`src/workbench/computer-use.ts`, tests
`test/workbench-computer-use.test.ts` with a stand-in driver,
`Tests/LucaDesktopTests/ComputerUseTests.swift`).

- **Two switches.** The machine switch is `C` in the AI tile
  (`POST /ai/computer-use`), kept in `~/.luca/store/computer-use.json`, so
  every project's host reads the same answer. Then each chat turns it on
  for itself with `, c` (`POST /chat/computer-use`), kept with the
  conversation. A chat that never asked gets no tools: what an assistant
  reads on screen is untrusted text.
- **The AI tile** draws `computerUse` of `GET /ai` as sent: `status`
  (`off`, `not installed`, `needs permission`, `ready`), `statusText`,
  `tone`, the driver's version, whether it runs, and its two macOS
  permissions (`cua-driver permissions status --json`, null while it does
  not run). `fix` names a `TerminalContent.startCommands` entry: turning
  the switch on with no driver opens `…/terminal/cua-driver?run=cua-driver`
  (the driver's own installer, then `cua-driver permissions grant`);
  `cua-permissions` is the grant alone. `P` runs the fix again; `r` reads
  the result.
- **One `cua-driver mcp` per chat.** `ComputerUse.connect()` makes an
  uncached `mcpBridge` with one stdio server named `computer`, so tools are
  `computer__click`, `computer__get_window_state`… The chat gets them as a
  `{schemas, handlers}` bundle (`bridge.materializedTools()`), so the
  handlers run in the host whether the assistant runs in the host or in a
  forked process. The driver's own instructions and a short rule list go in
  the prompt (`workbenchComputerUse`).
- **24 of the driver's 56 tools** by default (`CORE_EXCLUDE`: no typed
  browser tools, recording, session or cursor management). All 56 are about
  135 000 characters of schema. `"tools": "all"` in the store file gives a
  chat every tool.
- **Screenshots reach the model.** `mcpBridge` returns an MCP image part as
  a data URL in `images`, which `Conversation.serializeToolResult` sends as
  image input. A window snapshot keeps `tree_markdown` and drops the JSON
  copy of the same tree (`shapeComputerResult`).
- **Optional arguments are nullable.** An assistant sends every tool
  property as required, so a model had to invent values for the driver's
  optional ones: an empty `screenshot_out_file` (a path that does not
  exist), `pid: 0` (a filter that matches nothing), `target` next to the
  `pid` and `scope` it replaces (rejected). `mcpBridge` now offers each
  optional property as `anyOf: [its schema, null]` and leaves null ones out
  of the call (`withNullableOptionals`, `pruneOptionalNulls`);
  `shapeComputerArgs` also leaves out an optional empty string.
- **Off means off.** Turning the machine switch off removes the tools and
  ends the driver of every open chat, also in the middle of a reply
  (`ChatSessions.computerSwitched`). A chat that asked keeps its choice and
  shows `not connected`; it connects again when the switch is back on, and
  a driver that stopped is started again before the next turn.
- **A coding agent** (Claude Code, Codex) runs its own MCP client: it gets
  cua-driver as a stdio server in `providerOptions.mcpServers`, fixed when
  the session starts, so a change builds the session again.
- `LUCA_CUA_DRIVER` names the binary (tests, check runs); else the PATH,
  `~/.local/bin` and `/Applications/CuaDriver.app`.

## The command line (`:`)

`Shell.runCommand` dispatches: the tile in focus first (its
`runCommand`), then the global verbs, then any keymap action id. The
typeahead is `CommandCatalog` (pure, `CommandCatalogTests`): every global
verb and each tile kind's own, with usage and a summary, kept by hand. **A
verb added to a `runCommand` switch goes in `CommandCatalog` too.** The
palette lists the matches as you type; `Tab` puts the row in focus in the
line (again cycles); `Enter` runs the line as typed, except a bare word
that is no verb, which takes the row in focus. Live arguments: assistant
names for `:chat`, the project's commands for `:luca`, theme ids.

## Tile kinds

Registered in `TileKinds.registerBuiltIns()`. `*` marks a card-stack index
(in `Keymap.indexKinds`).

| Kind | Address | Source |
|---|---|---|
| `luca-project` | `luca://<project>/project` (`Space o`) | `Tiles/Workbench/ProjectOverviewContent.swift` |
| `luca-registry`* | `luca://<project>/registry?stack=<registry>` (`Space r`) | `Tiles/Workbench/RegistryContent.swift` |
| `luca-helper` | `luca://<project>/helper/<registry>/<id>?view=docs\|source` | `Tiles/Workbench/HelperContent.swift` |
| `luca-ai` | `luca://<project>/ai` (`Space a`) | `Tiles/Workbench/AiContent.swift`: coding agents, API keys, model providers, found servers, local models. `s` scans, `a` adds a found server as a provider (model, then which file), `k` sets a key (a hidden field; `PaletteController.ask(secret:)`), `c` checks the agents again, `x` opens `luca setup` for a missing local model (not run until `r`), `C` turns computer use on or off for this Mac, `P` installs cua-driver or grants its permissions in a terminal |
| `luca-voice` | `luca://<project>/voice` (`Space v`) | `Tiles/Workbench/Voice/VoiceSetupContent.swift`, shapes in `Projects/WorkbenchVoiceSetup.swift`: see Voice |
| `luca-servers` | `luca://<project>/servers` (`Space s`, `s` in the registry) | `Tiles/Workbench/ServersContent.swift`: running instances, then the registry's servers. `s` starts with defaults or stops, `S` asks for options, `Enter` opens an HTTP server as a page tile, `l` opens the child's output as a run tile. `:start <id> [options]`, `:stop`, `:stop all` |
| `luca-clients` | `luca://<project>/clients` (`Space u`) | `Tiles/Workbench/ClientsContent.swift`, shapes in `Projects/WorkbenchClients.swift`: clients in use, then the registry's. `n` uses one (makes an instance: the palette asks the options; a URL is enough for a rest client) and opens it, `N` creates a new class (from an OpenAPI spec, or blank through scaffold), `Enter` opens an instance (or makes one of a registry row), `o` the inspector, `x` takes one off the list. `:new <client> [options]`, `:remove`. Tests: `test/workbench-clients.test.ts`, `ClientsTests.swift` |
| `luca-new-client` | `luca://<project>/new-client?url=<spec>` (`N` in the clients tile, `:new-client [url]`) | `Tiles/Workbench/NewClientContent.swift`: a new client class from an OpenAPI spec. `Enter` picks a call, `a` all that show, `A` the group, `/` filters, `f` only the picked, `e` renames a method, `n` the client's name, `b` its base URL, `l` another spec, `v` the code, `w` writes (asks only when a different file exists asks to write over it). Then the new client's `luca-client` tile takes its place. `:spec`, `:pick <text>`, `:filter`, `:name`, `:base`, `:write`. The picks live in the tile, not in its address. The code comes from `openapi.toClient()` (`src/agi/features/openapi-client.ts`): the spec is untrusted text that becomes code, so every string from it goes through that file's `comment` / `JSON.stringify` / `templateText` / `identifier`. Tests: `test/openapi-client.test.ts`, `test/workbench-clients.test.ts`, `NewClientTests.swift` |
| `luca-client` | `luca://<project>/client/<key>` | `Tiles/Workbench/ClientContent.swift`: one instance's workbench. The call log live from `clientLog` frames (`ClientContent.merge`), the last method call, the methods with their docs. `s` sends a typed request (rest clients), `a` puts the call in focus in that prompt to send again (redacted values stay redacted: retype them), `m` calls a method, `e` a console beside it where `api` is the client (`?run=api`), `o` the inspector, `Enter` opens a call (query, body, response as trees; `h` headers, `v` text), `x` clears, `u` the clients tile. A 409 asks in the palette first. `:send <line>`, `:call <method> [args]` |
| `luca-chat-services` | `luca://<project>/chat-services` (`Space C`) | `Tiles/Workbench/ChatServicesContent.swift`, shapes in `Projects/WorkbenchChatServices.swift`: the chat servers the host runs for the project, each with its URL, WebSocket URL, assistants, isolation, token mark and live counts. `s` starts one (the palette asks the assistants as a pick list that stays up, the default, then a review list where a row changes the port, token or isolation), `x` stops, `c` copies the URL, `w` the WebSocket URL, `e` opens its example chat page as a page tile beside the tile (`:example [port \| key]`), `Enter` shows its sessions (read again on each `chat-services` frame and every 3 s). `:start [assistants…] [default=] [port=] [token=] [isolation=]`, `:stop [port \| key \| all]`, `:copy [ws]`, `:sessions [port \| key]`. Tests: `test/workbench-chat-services.test.ts`, `ChatServicesTests.swift` |
| `luca-console` | `luca://<project>/console[/<session>]?run=<code>` (`Space e`) | `Tiles/Workbench/ConsoleContent.swift` (model, transcript, docs pane), `ConsoleAssist.swift` (what the list shows, when `Enter` runs; pure), `ConsoleInput.swift` (the `NSTextView` input), `ConsoleDocViews.swift` (`DocCardView`, the list, the signature strip) |
| `luca-command` | `luca://<project>/command/<id>?<field>=<value>` (`Space x`) | `Tiles/Workbench/CommandContent.swift` |
| `luca-run` | `luca://<project>/run/<runId>` (a chat's `startRun` with `show` or `longRunning`) | `Tiles/Workbench/RunContent.swift` |
| `luca-plugins` | `luca://<project>/plugins` (`Space b`) | `Tiles/Workbench/PluginsContent.swift` |
| `luca-endpoints` | `luca://<project>/endpoints` (`Space h`) | `Tiles/Workbench/EndpointsContent.swift` |
| `luca-request` | `luca://<project>/request/<METHOD>/<path>?<field>=<value>` | `Tiles/Workbench/RequestContent.swift`, `ServeAndHTTP.swift` |
| `luca-docs`* | `luca://<project>/docs?model=<name>` (`Space d`) | `Tiles/Workbench/DocsContent.swift` |
| `luca-models` | `luca://<project>/models` (`Space D`) | `Tiles/Workbench/DocsContent.swift` |
| `luca-contentbase` | `luca://<project>/contentbase?model=<name>&pane=model\|query` (`Space m`, `e` in the models tile) | `Tiles/Workbench/ContentbaseContent.swift`, `ContentbaseViews.swift`, shapes in `Projects/WorkbenchContentbase.swift` |
| `luca-doc` | `luca://<project>/doc/<id>?view=preview\|rich\|source\|chat` | `Tiles/Workbench/WorkbenchDocContent.swift` |
| `luca-assistants`* | `luca://<project>/assistants` (`Space c`) | `Tiles/Workbench/AssistantsContent.swift` |
| `luca-recipes`* | `luca://<project>/recipes` (`Space k`) | `Tiles/Workbench/RecipesContent.swift` |
| `luca-chat` | `luca://<project>/chat/<conversationId>?assistant=<name>` (`Space n`) | `Tiles/Workbench/WorkbenchChatContent.swift` |
| `luca-assistant` | `luca://<project>/assistant/<name>?file=<path>&view=preview\|rich\|source` (`e` in the assistants tile, `:edit-assistant [name]`) | `Tiles/Workbench/AssistantEditorContent.swift` |
| `luca-terminal` | `luca://<project>/terminal` (`Space t`, `:terminal`) | `Tiles/Terminal/TerminalContent.swift` |
| `luca-file` | `luca://<project>/file/<path>` (`Space f`, `:file [path]`, `:edit [path]`) | `Tiles/File/FileContent.swift` |
| `luca-page` | `luca://<project>/page/<path>?<query>` or `…/page/https://…` (`Space g`, `:page`) | `Tiles/Web/PageContent.swift` |
| `luca-tool`* | `luca://<project>/tool/<id>?<params>` (`Space w`) | `Tiles/Workbench/ToolContent.swift` |
| `luca-canvas` | `luca://<project>/canvas/<id>` (`:canvas <name>`, or an assistant's `createCanvas`) | `Tiles/Web/CanvasContent.swift`, `CanvasLockdown.swift` |
| (guide) | `luca://<project>/chat/new?assistant=guide:<id>` (`:guide [id]`): a scripted chat, see Guides | a `luca-chat` tile |
| `app-projects` | `app://desktop/projects` (`Space P`, `:projects`) | `Tiles/App/ProjectsContent.swift` |
| `app-file` | `app://desktop/file/<path>` (`:keymap edit`, `:layout edit`, `:edit keymap|settings|layouts/<name>.yml`) | `Tiles/File/FileContent.swift` |

Notes on the kinds:

- Registry: `Space r` opens the focused tile's project, else the one
  project the workspace shows, else the palette asks (`ProjectPick`). `o`
  or a row in the project tile opens it; `?stack=` focuses that registry's
  stack once, at load. Every project key (`Space o/r/e/x/b/h/s/C/d/D/c/n/t/f/g`)
  picks the project the same way (`Shell.withProject`), and `Space w` and `Space u`.
- Project: name, folder, Luca version, a Tools grid (each tool with its
  leader key) and the registries as stat cards in their kind colors.
- Helper (the inspector): two views, `docs` and `source`, a toggle in the
  header (`P` / `E`, `?view=`). Docs: last call, live state, events (newest
  first, at most 40, `HelperEventLog`), methods, getters, options, state
  schema, then the docs with `tilesMarkdown()`. `m` picks a method in the
  palette and asks for arguments with the host's `argsHint` (no prompt when
  the host says `askArgs: false`). `x` clears events, `u` the registry.
  Source: the helper's file (`GET …/source`, read on the first switch) in
  the shared `SourceEditorController` on a `WorkbenchDocBuffer`, the doc
  tile's save and conflict flow (`Cmd-s`, `:w`, `:wq`, `:e!`, `:replace`,
  `d p` / `d o`); `i` edits. A plugin's or built-in file shows a lock bar
  and refuses saves; a saved change loads on the next host restart (`R`).
  `e` lists the helper's `@example` blocks in the palette (one runs at
  once; with none it runs `const <id> = feature('<id>')`, `instanceCode`) and runs the pick in a console beside the tile, grouped with it:
  the console address is `console/<registry>-<id>?run=<code>`, one host
  scope per helper, so the next example sees the names the last one set;
  an open console for that helper takes the code instead
  (`ConsoleContent.run`). `:example <id>`, `:eval <code>` do the same. `c`
  opens lucaArchitect in the tile's own space (`?aboutHelper=<registry>/<id>`,
  grouped, side by side: the chat takes the right 80%,
  `HelperContent.chatShare`, and the docs keep 20%, a label when that is
  under 300 wide). A second `c` closes the chat. Without lucaArchitect the
  palette asks who. The host briefs it on the helper (`POST /chat/open`
  `about.helper`) and gives a new chat about a helper that helper's one id
  (`helperChatId`, `helper-<registry>-<id>`), so it is the same thread
  until the user deletes it (`, D`; `, X` empties it). The chat header
  shows `about features.fs`, a click back to the inspector.
- Console: `luca://<project>/console/<session>` is another host scope
  (`ConsoleContent.session`, `default` with no id; the inspector opens one
  per helper); `?run=<code>` runs once the host is there and the option is
  dropped. Each entry is a card: input, logs, then the host's tree or the
  error with its stack. `Enter` runs, `Shift-Return` adds a line (the shell
  inserts it, as for chat), up and down recall `ConsoleHistory`; `h` picks
  from it. History is `console/<project>.json` under the app folder. `x`
  clears, `X` resets the host scope. `:eval <code>` runs code from the
  command line (quiet check runs: posted keys never reach a text field).
- Command: `Space x` lists the project's commands in the palette (with no
  host yet it opens the registry on the commands stack). `r` (or `Enter` in
  a field) runs, `Ctrl-c` stops, `:arg <name> <value>`. `RunTranscript`
  applies `run-output` frames by `seq`. Closing the tile stops its run.
  `?then=` names what a run that exits 0 leads to, once (`afterSuccess`;
  the option and `run` go, so a restored tile only shows the form):
  `open-project` opens the folder the `output` field names as a project
  (bootstrap), `scaffold` opens the file the output says it wrote
  (`scaffoldedPath`, pure) and restarts the host.
- **New project** (`Space N`, `:bootstrap [path]`, `n` or "New project…"
  in the projects tile; `Shell+New.swift`): the palette asks the folder,
  then which of the machine's plugins the project loads (a pick list that
  stays up: each row ticks one, the first row creates), then
  `luca bootstrap --output <folder> [--use-plugins a,b] --no-setup` runs
  in a command tile on the project in focus's host (else the portfolio's;
  `impliedProject`), with `then=open-project`. The plugin list comes from
  `GET /plugins` of any running host (`ProjectHub.anyClient`), or the
  runner's host is started for it (`ProjectHub.withClient`).
- **Scaffold** (`Space S`, `:scaffold [type] [name]`): the host's form for
  `luca scaffold` gives the types (`type` is a declared positional enum;
  `subcommands` the descriptions); the palette asks the type and the name,
  and the command tile opens with both filled and `then=scaffold`, so a
  description can go in before `r` runs it.
- **Terminal**: a login shell (SwiftTerm) in the project's folder, from
  `projects.json`; it needs no host. `i` gives it the keyboard; then every
  key goes to the shell, `Esc` too, except `Mod` keys and the few `global`
  keys. `Mod-Esc` (`terminal.leave`) goes back to Normal. `R` a new shell
  after an exit. `?run=<name>` types one of `TerminalContent.startCommands`
  into the new shell and takes the keyboard; only those names run (a page
  can open tiles), and the option is dropped once typed so a restore is a
  plain shell. `:luca <args>` and `:!<shell command>` open a terminal
  beside the tile in focus and type the command into its shell
  (`TerminalContent.runAddress`): the command is handed over in memory by
  terminal id, never in the address, so a page cannot do the same. A local
  shell's exit (`exit`, `Ctrl-d`) closes its tile; a remote one stays with
  its code (a dropped link ends it too). The exit is caught by our own
  `DispatchSourceProcess` on the shell's pid: SwiftTerm's own watcher is
  cancelled by the pty's end of file before it fires. **Running `luca setup`**: `:setup`, or `S` / the "Run luca
  setup" button in the AI tile, opens `luca://<p>/terminal/setup?run=setup`,
  so its questions get a real terminal (command tiles have stdin closed).
- **File**: the source editor (CodeMirror with vim keys) on one file,
  language by extension. A project file reads and saves through the host
  (`GET /file`, `POST /file/save`); an app file reads and writes the app
  folder here (`FileContent.readLocal` / `saveLocal`, same sha1 digest rule).
  Both reuse `WorkbenchDocBuffer`: `Cmd-s` or `:w` sends the whole text with
  the digest it loaded; a changed file on disk is a conflict bar (`d p` keep
  mine, `d o` take the file). `:replace <old> => <new>`, `:e!`, `:wq`. Keys
  `lucaFile.*` and `appFile.*`. Saving `keymap.yml` reloads the keymap;
  saving a layout re-applies it where it is loaded (`Shell.layoutFileSaved`).
  `Space f` lists `GET /files` in the palette; with no host yet it asks for
  a path.
- **Page**: a serve path loads on the project's `luca serve` child (the
  same `ServeMonitor` as the endpoints tile); opening the tile starts a stopped server
  (see `ServeMonitor`); until it runs the tile shows its state, and `s` starts it. An `https://` id is any page. The page
  stays on its first origin; frames may load others (`TileWebView.allows`).
  Zoom (`+ - 0`, see Zoom) is kept per address. A page field takes
  Insert mode; `i` gives the page every key until `Mod-Esc`.
- **Web bridge** (`Tiles/Web/WebTileHost.swift`): seeds
  `window.__AL_HOST__` (`kind, width, height, focused, scheme, accent,
  textSize, project: {id, color}, vars, shell`), fires `al:host` on change,
  and takes `alHost` messages: `open` (only the page's own project:
  `WebTileHost.address`), `keys`, `editing`, and the `ShellRequest` ones
  (`choose`, `ask`, `confirm`, `flash`, answered with `al:reply`). Page keys
  win over tile keys in that tile, never over `Space`, `:`, `?` or `Esc`.
- **Projects**: the known projects with their color, path, host state and
  when last opened; `j`/`k`, `Enter` goes to one, `a` asks for a folder,
  `n` bootstraps a new project. `x`, a row's cross, or `:remove [project]`
  takes one out of the list (`Shell.removeProject`): the palette asks
  whether its folder goes too, and the first row keeps it. The second row
  asks once more, then moves the folder to the Trash (never a hard
  delete). That row is not offered when `ProjectList.trashRefusal` (pure)
  says no: a project on another machine, a folder that holds home, the
  app's folder or another known project. Either way the project's tiles
  close and its host stops (`ProjectHub.forget`).
- Colors: each project has its color (header band, name tag, border, body
  wash, status line). Kinds have hues by family (`Theme.kindColor`).

## Contentbase tile

Define models and query documents. The host does all of it
(`src/workbench/models.ts`, tests `workbench-models.test.ts`).

- **Workspace models** load in every project: luca's `markdownModels`
  feature (`src/node/features/markdown-models.ts`, installed by
  `contentDb.load()`) reads `docs/models.md`, `docs/models/*.md` and
  `docs/models/*.ts` next to `docs/models.ts`, which wins a name clash.
  `extract.text|list|code` are ready-made section extractors in scope.
- **A tile model** is `docs/models/<kebab name>.md`: frontmatter
  `luca-model:` holds the spec, the `## Name` block under it is written
  from the spec. It is editable only while the body is still the one the
  spec gives; a hand edit makes it read only. Every other model shows the
  same form read only, with its file (`e`).
- **Templates** are `docs/models/<name>.template.md`, the first place
  contentbase looks (`collection.readTemplate`, `cnotes create`). They are
  never documents and never model files. `t` opens one in a file tile (a
  missing one is made on its first save).
- Removing or renaming a model leaves an empty stub registered until the
  host restarts (contentbase has no unregister); lists skip it.
- Keys: `j`/`k` models, `m`/`q` panes, `n` new, `a` field, `s` section,
  `w` where row, `o` sort, `r` run, `c` copy as code, `x` delete,
  `Cmd-s`/`:w` save. `:new <Name>`, `:model <Name>`, `:where <path> <op>
  <value>`, `:query <json>` (the DSL as is).
- Tests: `Tests/LucaDesktopTests/ContentbaseTests.swift`.

## The assistant editor

One assistant's folder in a tile (`AssistantEditorContent`, kind
`luca-assistant`), the host doing the reading (`src/workbench/assistant-editor.ts`,
tests `test/workbench-assistant-editor.test.ts`; Swift
`Tests/LucaDesktopTests/AssistantEditorTests.swift`).

- **What it edits**: any file in the folder. The sidebar lists the five
  definition files first (CORE.md, ABOUT.md, tools.ts, hooks.ts, voice.yml;
  a missing one is faint and `+` makes it on the first save), then the rest
  (`skills/`, `guides/`, anything), then the hooks and the tool providers.
  A markdown file has preview, rich and source views (the frontmatter shows
  as a card; edit it in source); any other file is source. The buffer, save
  and conflict flow is the doc tile's (`WorkbenchDocBuffer`, digest, `d p`
  / `d o`).
- **Hooks**: the host lists every hook `assistant.ts` fires
  (`HOOKS` in `assistant-editor.ts`, checked against the source by a test),
  ticked when hooks.ts exports it. `h` (or a row) picks one; the host
  appends the stub (`POST /assistant/<name>/edit`) to the text in the
  buffer and the human saves. A hook that is there opens hooks.ts.
- **Tool providers**: the container features that have tools (the chat
  extensions catalog), ticked when the `use` array names them. `t` adds one
  (`container.feature('x').toTools()`) or takes a used one out; the same
  pure edit of the buffer's text. `:use <feature> [tool,tool]`, `:unuse
  <feature>`. Tools of its own (`schemas`) show as `own:`.
- **Saves are checked**: a `.ts` save is refused (422) when the file does not
  load; the message shows in a bar and the text stays. The old file goes
  to `.history/`, and every live instance of the assistant reloads
  (`chats.reloadAssistant`), so a chat with that assistant has the change
  from its next message. `assistant-changed` frames reload the tile.
- **A plugin's assistant is read only** (`source: extra`): the files read,
  saves answer 403, the tile says why, and `C` copies the folder into the
  project's `assistants/` (`POST /assistant/<name>/copy`), where the copy
  wins the name and is editable. A `home` assistant (`~/.luca/assistants`,
  where the app installs lucaArchitect) is editable in place: it is the
  user's.
- **Build it with lucaArchitect**: `c` opens a chat beside the tile at
  `luca://<project>/chat/new?assistant=lucaArchitect&about=<name>` (one per
  assistant; a second `c` focuses it; without lucaArchitect the palette asks
  who). `POST /chat/open` with `about` keeps the link with the conversation
  (like `target`) and, on each session start, adds the system prompt
  extension `workbenchAssistantEditor` (`AssistantEditor.brief`): the
  folder, every definition file in full (24 000 characters each at most)
  and the small other files, the hooks list, the tool providers, and how
  to work. It also gives the chat the editor's tools
  (`listAssistantFiles`, `readAssistantFile`, `writeAssistantFile`,
  `rollbackAssistantFile`, `testAssistant`, `reloadAssistant`), which go
  through the same save path (parse check, backup, reload; refused for a
  plugin's assistant), so lucaArchitect's own write guard (project roots
  only) never gets in the way for a home assistant. When the chat's
  assistant is the one being edited, the brief says so: a save reloads it.
  If the `luca-framework` skill is not in the prompt already and the
  assistant has a skills library (`loadSkill`), the host loads it on start
  (`ensureSkill`). A coding-agent assistant gets the tools over its MCP
  route like the support tools. The chat header shows `building <name>`;
  clicking it opens the editor.
- `e` in the assistants tile opens the editor for the focused assistant,
  `a` scaffolds a new one (`Shell.scaffold`, type `assistant`, which opens
  the command tile), `:edit-assistant [name]` and the palette's "edit an
  assistant…" too (Tab completes the name).

## Guides

A scripted chat with no model (`src/workbench/guide.ts`, tests in
`workbench-guide.test.ts`). Authoring: `docs/writing-guides.md`.

- A guide is a YAML graph of nodes (`say`, `card`, `ask` with choices,
  `next`, `end`, `actions`, `canvas`). The host reads
  `<project>/guides`, `~/.luca/guides`, `~/.luca/assistants/*/guides` and
  `<project>/assistants/*/guides` (plus `LUCA_WORKBENCH_GUIDES`) on every
  open and send, so an edit shows on the next message.
- To the app it is the assistant `guide:<id>`: `GET /recipes` lists it
  under `walkthroughs` (not `GET /assistants`), `POST /chat/open|send|stop|retry|clear|rename|delete`
  and `GET /chat/export` work, the reply streams as the usual `chat-*`
  frames. Settings, models and extensions answer `ok: false`. The chat tile
  needs nothing new.
- Each turn draws a card on the canvas `guide-<id>` (the renderer is
  `guideCanvasSetup`, drawn with `keep: false`; the host redraws on the
  page's hello). Buttons `emit('guide', {choice})` and the host turns that
  into a turn with the label as the user text; action buttons post `open`
  to the web bridge. The card never blocks the chat: a page that is not open
  is skipped.
- Nodes can run host code (`task`), branch on variables (`when`) and hide
  choices or actions (`if`). Tasks are registered in `host.ts`; the
  first-time-user ones are `src/workbench/first-run.ts`.
- `:guide [id]` (`onboarding` by default) opens one beside the tile in
  focus.
- **A standalone guide runs on its canvas with no chat.** `standalone: true`
  in the file: when the canvas `guide-<id>` links and no conversation draws
  on it, the host starts the guide in its one canvas conversation
  (`canvas-<id>`, saved like any other, so a restart goes on where it was).
  The card's buttons are the only input. The last conversation that drew on
  a canvas owns its buttons (`Guides.owners`), so a chat of the same guide
  still works. Nothing may be said only in `say` there: a node that tells
  the user something stops with an `ask`.
- **A scene draws a node its own way.** `scene: <name>` on a node names page
  code the host registers (`Guides.scenes`, like tasks); it gets the card
  as `card` and draws in place of `guide.show`. The one scene is
  `luca-welcome` (`src/workbench/welcome-scene.ts`): the website's hero
  stack of bricks snaps together once, and beside it the brick logo, the
  card's body typed out, then the choices as buttons. Keep it light:
  one CSS transition and one timer, nothing that runs each frame (an
  earlier scene redrew a filtered SVG each frame and made the canvas
  slow). The brick drawing is a port of the website's `assets/bricks.js`,
  which lives in another repo. "Skip",
  Enter, Space or Escape go to the end. To see it alone in a browser:
  make a page with `#stage`, `#guide`,
  `emit` and `card`, then the scene's code.
- **`:first-time-user`** (or `:welcome`) opens the guide's canvas on
  the portfolio host (`PortfolioProject.firstTimeUser`), so it needs no
  project; `:guide first-time-user` is the same guide as a chat. It starts
  with the welcome: set up AI, the docs (the registry tile, the tour), or
  recipes. The AI part checks for Claude Code and Codex (installed, signed in with
  `claude auth status` / `codex login status`), API keys, a hosted endpoint
  from a config file, running model
  servers (LM Studio, Ollama) and the local model, then writes the best as
  `default:` in `~/.luca/model-providers.yml`. With none, it offers to
  install and sign in to Claude Code or Codex in a terminal tile
  (`?run=claude`, `?run=codex`), add Cloudflare Workers AI (the free path),
  OpenRouter or any OpenAI-compatible endpoint (`?run=endpoint`, which is
  `luca setup --endpoint`: the key is typed in the terminal, never in the
  page), start LM Studio's server, run a local model, or skip. The local
  model is sized to the Mac (`localModelAdvice`, pure: Apple silicon with
  16 GB gets `gemma-4-E4B` through `?run=chat-model-e4b`, 8 GB gets the
  small default with a warning, less gets none). `docs/free-inference.md`
  in the luca repo is the page the guide links for free options: keep its
  dates and numbers current. Then it offers Tailscale
  (`network` node, task `tailscale-check`): connected says so and goes on;
  missing gets the pitch and, on a yes, numbered install steps with a
  terminal tile (`?run=tailscale`: the app, else Homebrew's cask, else the
  download page); installed but off gets the steps to connect. It ends with
  the website and repo. The guide file is `assistants/lucaArchitect/guides/first-time-user.yml`. lucaArchitect ships `assistants/lucaArchitect/guides/onboarding.yml`, the
  welcome tour (a developer track and a new-to-code track, ending in a
  handoff to lucaArchitect).
- `LUCA_GUIDE_DELAY_MS` is the pause per streamed word (14; tests use 0).

## Manuals

An instruction booklet for something a person builds with Luca
(`src/workbench/manual.ts`, the page in `manual-page.ts`, tests in
`workbench-manual.test.ts`). Authoring: `docs/writing-manuals.md`. The
first one is `assistants/lucaArchitect/manuals/todo-api.md`.

- **A manual is one markdown file**, read with contentbase's `parse`:
  frontmatter, a `## Pieces` table (name, kind, `col,row` slot, width), then
  one `## Step N: title` section per page with its caption, `Adds:`,
  `Connects:`, `### Prompt` and `### Done when`. Folders are searched as
  for guides, with `manuals` for `guides` (`LUCA_WORKBENCH_MANUALS` adds
  some). A file that breaks a rule is listed under `errors`, never half
  loaded.
- **Two features**, registered when the workbench loads: `manuals` (one per
  host: the files, the assistants, the canvas events) and `manualSession`
  (one per conversation, `manuals.session(manualId, conversationId)`: the
  place, the tools, the booklet's canvas).
- **To the app it is the assistant `manual:<id>`**, a factory registered on
  `assistantsManager`. So `:chat manual:<id>`, the picker, and
  `luca://<project>/chat/new?assistant=manual:<id>` open it, and the chat
  tile needs nothing new. `GET /recipes` lists it (title, steps, pieces,
  the builds started); `GET /assistants` does not. The recipes tile is the
  one place Swift knows about manuals.
- **The follower does not build.** Its only tools are `manualStatus`,
  `buildStep`, `goToStep` and `turnToPage` (`ChatSessions.sessionTools`; a
  coding agent gets them over `/mcp/chat/<token>`). The booklet with the
  place marked is the system prompt extension `manual`, rewritten on every
  change. `buildStep` sends the step's prompt (`stepPrompt`) to one
  `lucaArchitect` instance per conversation, whose own saved conversation
  is `manual-<id>-<conversationId>`: the raw build is readable there. The
  architect ends with `RESULT: built` or `RESULT: blocked: <why>`
  (`readReport`); blocked or a thrown error leaves the step current and
  `failed`, a stop leaves it `pending`. `POST /chat/stop` aborts the
  architect too.
- **A step can ask the reader first** (`### You decide`, the step's
  `ask`). `buildStep` answers `needsAnswer` and builds nothing until it
  gets `answer`; the answer is kept in `answers`, saved with the place,
  shown on the page, and added to that step's prompt and every later one.
  `email-classifier.md` uses it for the buckets and the examples.
- **Two kinds of state.** The place (current step, each step's status, the
  reports) is the session's observable state, saved in the history
  diskCache as `workbench-manual:<manual>:<conversation>`. The page the
  reader looks at lives in the page; the page reports it
  (`emit('manual', {viewing})`) and the host only moves it for `turnToPage`
  and `goToStep` (the `turn` counter). A reader who paged ahead stays there
  while a step builds; "Go to current step" brings them back.
- **The picture** is one Excalidraw scene (view mode, its UI hidden) on the
  canvas `m-<id>-<hash of the conversation>`, made once with every piece at
  its slot. A page is a set of offsets: a piece not placed yet sits in the
  tray, and a page turn moves bricks between tray and slot with
  `updateScene` per frame, then fades the arrows in. Excalidraw gives
  skeletons new ids, so each one carries its name in `customData.m`. The
  zoom is set once for tray and model together, so no page jumps. On a
  board narrower than 3:2 the tray lies over the model.
- **The build button** is `emit('manual', {build: true})`; `manuals` emits
  `buildRequested` and the host sends its `text` to the chat as the
  person's message. Drawn with `keep: false`, redrawn on `pageReady`.
- Routes: `GET /recipes` (`recipes`, `walkthroughs`, `errors`: what the
  recipes tile reads), `GET /manuals` (`manuals`, `errors`, `folders`),
  `GET /manuals/<id>?conversationId=` (the manual, and `place`).
- Not built: a theme switch on an open
  booklet (reload it with `r`), and undo of a built step's files.

## Zoom

`Cmd-=`, `Cmd--` and `Cmd-0` (`tile.zoom.in|out|reset`, scope `global`, so
they work while typing), `:zoom [in|out|reset|<percent>]`, and View > Zoom
In / Zoom Out / Actual Size change the text size of what the tile in focus
shows. `Shell.zoomFocused` does it; all of it is
`Sources/Tiles/Shared/TileZoom.swift`, tests `TileZoomTests`.

- **A level belongs to a scope, not a tile** (`ZoomScope`, from
  `TileContent.zoomScope`): `canvases`, `documents` (a doc's preview and
  rich views), `editors` (every source editor: file tiles, a doc's,
  helper's or assistant file's source view, nvim too), `chats` (message
  text and the message box) and `page(<project>/<path>)`. One change
  reaches every open tile of the scope. Only a page keeps a level of its
  own. A tile with a nil scope says it has nothing to zoom.
- **Levels** are 50% to 300% in steps of 10% (`TileZoom`, pure).
  `ZoomSettings` keeps them in the app's defaults (`tiles.zoom`); 100% is
  not kept. The old `page.zoom` table moves over on the first launch.
- **How each one grows**: a web view by `pageZoom` (`WebTileHost.follow`,
  and the CodeMirror page in `SourceEditorController`); nvim by its
  terminal font; markdown by `tilesMarkdown(zoom:)`, which scales the body
  size and the fixed margins (every other size in the theme is relative);
  the rich editor by its `fontSize`. The reading column stays 820 points,
  so bigger text means shorter lines.
- A canvas and a page also take `+`, `-` and `0` in Normal mode
  (`lucaCanvas.zoom.*`, `lucaPage.zoom.*`): the same actions.
- **To make another tile zoom**: return a scope from `zoomScope`, then
  read `ZoomSettings.shared.level(scope)` in the view (observe the object)
  or follow `changes(scope)`. The workbench's own layout (cards, headers,
  the keys view) does not zoom.

## Canvases

A page an assistant draws on. The host owns all of it
(`src/workbench/canvas.ts`, tests in `workbench-canvas.test.ts`);
the tile only shows the page and takes screenshots. lucaArchitect's guide is
`skills/drawing-on-canvas`. The host side is two features, registered when
the workbench loads: `canvasHost` (one per host: routes, links, MCP, saved
code, the tools) and `desktopCanvas` (one per tile,
`container.feature('desktopCanvas', { id })`, with observable state and
`pageEvent`/`ready`/`closed` events).

- **Host**: `GET /canvases`, `POST /canvases` `{id?, title?, open?}`,
  `GET /canvases/<id>` (`{id, title, open, width, height, evals, createdAt, url}`;
  `url` holds the page key), `GET /canvases/<id>/events?since=`,
  `POST /canvases/<id>/eval` `{code, timeoutMs?, keep?}`, `…/shot` (a PNG
  as `dataUrl`), `…/snapshot` (the app's answer), `…/reset`,
  `…/replace` `{from, title?}`, `…/remove`.
  Frames: `canvas-open` (`id`, `text` = title), `canvas-snapshot` (`id`,
  `requestId`), `canvas-state`, `canvas-event`, `canvas-closed`.
- **The page** is `/canvas/<id>/?key=<key>`, the runtime
  `/canvas/runtime/luca.mjs` (`dist/browser.mjs` beside the binary or in the
  repo, else the same version from unpkg), the link socket
  `/canvas/<id>/link`. Each canvas has its own key: it opens the page, the
  link and a short list of read-only GET routes (`CANVAS_READ_ROUTES`), never
  the host token's routes. The page never evals in the host.
- **Lockdown**, twice: the host's CSP header (scripts from the host and
  unpkg; connect to loopback, `*.ts.net`, unpkg) and `CanvasLockdown`, a
  `WKContentRuleList` that blocks every load but loopback, `*.ts.net`,
  `100.64.0.0/10`, unpkg and `data:`/`blob:`/`about:`. WebKit's url-filter
  has no `|`: one rule per host. Frames go through `CanvasLockdown.allows`.
- **Allowed domains.** A canvas can reach more HTTPS hosts when the
  assistant whose chat opened it has `config.canvas.allowDomains` (CORE.md
  frontmatter, `assistants/options.yml`, or `config` passed to `create()`).
  A person sets it; the model cannot. The host checks the names
  (`canvasAllowDomains`: host names or `*.x.com` for subdomains; no scheme,
  port, path, IP, localhost or bare `*`), keeps them on the canvas (saved),
  adds them to the page's CSP, and sends them in `GET /canvases/<id>` as
  `allowDomains` and as ready-made url-filter `allowPatterns`
  (`canvasDomainPatterns`). The tile adds those patterns as sent
  (`CanvasLockdown.ruleList(extra:)`, one compiled list per set, only
  `^https://` patterns taken) and shows the hosts in its header. A config
  change reaches a canvas on `r` (the tile reads the canvas again and swaps
  its rules). `CanvasTests.hostPatterns` holds the strings the host makes;
  `workbench-canvas.test.ts` checks the same ones.
- **React** (`src/workbench/canvas-react.ts`, tests in
  `workbench-canvas-react.test.ts`): one React for the page, built by
  `scripts/build-canvas-vendor.ts` into `dist/canvas-vendor` (part of
  `build:web`) with React, `luca/react` and Excalidraw split over shared
  chunks. Served keyless at `/canvas/_vendor/` (public library code; chunks
  import each other by relative path, which would drop a `?key=`), else from
  unpkg at the same luca version. The page's inline import map maps the bare
  names; the CSP lets it in by its sha256. `/canvas/_components/<key>/<Name>`
  bundles `<project>/components/<Name>.tsx` per request with React external.
  Canvas code is compiled as TSX inside a wrapper function, static imports
  become `await import()`, and JSX calls `__lucaJsx` (React loaded on first
  use). Excalidraw always adds an esm.sh font fallback; the build rewrites it
  to `./excalidraw/` beside the chunk, or every font range logs a CSP error.
  Checked in WebKit (debug app check run, compiled host): component, mount,
  Excalidraw with CJK, zero CSP errors.
- **Snapshots and CSS filter**: `WKWebView.takeSnapshot` leaves CSS `filter`
  out. Before it asks the app, the host has the page bake each 2D canvas's
  color filters into its pixels (`src/workbench/canvas-bake.ts`, page code as
  a string so `workbench-canvas-bake.test.ts` runs the same text) and puts
  pixels and filter back after. Blur, drop-shadow and filters on HTML stay
  out of the PNG. A check run's window is on a hidden layer;
  `screencapture -l <window id>` still captures the real thing.
- **Map tiles**: a page cannot reach a public tile server, so the host
  passes tiles on at `/canvas/tiles/<source>/<z>/<x>/<y>.png` (any canvas
  key; `src/workbench/map-tiles.ts`). The one source is `openstreetmap`.
  Tiles are kept 30 days in a diskCache at `<cacheDir>/map-tiles/<source>`
  (`~/.cache/luca/map-tiles/openstreetmap`), shared by every project.
  Fetches go two at a time, at most 600 new tiles in 5 minutes (then 429).
  The page global `mapTiles()` gives a Leaflet tile template with the key
  in it. `LUCA_WORKBENCH_TILE_URL` points the host at a stand-in tile
  server (tests, check runs). No Swift change: the route is on loopback.
- **Chat assistants** get `createCanvas`, `canvasEval`, `canvasSnapshot`,
  `canvasEvents`, `listCanvases`, `resetCanvas`, `replaceCanvas` from the host
  (`ChatSessions.extraTools`), next to the run tools (see Runs). A snapshot is a tool result `images` entry,
  so the model sees it. An assistant on Claude Code or Codex (named, or the
  machine's `default:` that `luca setup` asks about) never sees in-process
  tools: it gets the host's `/mcp/canvas` MCP server instead (its own bearer
  token, `ChatSessions.agentMcpServers`), next to `luca mcp --assistant`.
- **Replace**: `canvasHost.replace(id, from)` copies another canvas's saved
  code and title into a canvas and reloads its page: same tile, id and key.
  Allowed domains are not copied. `stale` marks a page whose saved code
  changed under it; a page that only reconnects is told to reload.
- **Opening**: `ProjectHub` turns a `canvas-open` frame into
  `Shell.showCanvas`: beside the tile in focus, keyboard stays there. An
  address with no canvas on the host makes one, so a saved layout reopens.
- **A canvas runs while hidden.** WebKit suspends a web view's JavaScript
  about 8 s after its window goes out of view (another workspace, or
  another app in front): `WKPreferences.inactiveSchedulingPolicy`, default
  `.suspend`. A suspended canvas keeps its link but never answers, so
  `canvasEval` says `no answer after Ns` and the model makes one canvas
  after another. The canvas tile sets `.none` (`TileWebView.runsWhileHidden`).
  Page tiles keep the default. A check for it must leave the app alone
  while it waits: opening a tile, a focus change or a snapshot wakes the
  page for a moment.
- **Snapshot**: the tile answers `canvas-snapshot` with
  `WKWebView.takeSnapshot` (at most 1200 pt wide). Off screen it answers an
  error and the host asks the page, which can copy only its `<canvas>`
  elements (`partial: true`).
- Saved code (what ran without an error) is in
  `<cacheDir>/luca-canvases/<cwd hash>/<id>.json` and replays when a page
  loads fresh; a page that only reconnects keeps its drawing.
- Keys: `i` every key to the page, `r` reload (replays), `R` restart host,
  `+` `-` `0` zoom (every canvas has the same level, see Zoom).

## Runs

A chat assistant starts, reads and stops shell commands as runs of the
host (`src/workbench/run-tools.ts`, tests `test/workbench-run-tools.test.ts`;
Swift `RunContent`, `RunTileTests`). The terminal tile is not part of it:
it stays walled off from the host.

- **Tools**: `startRun({command, cwd?, show?, longRunning?})` runs `bash -c
  <command>` in the project folder (a relative `cwd` resolves against it)
  through `CommandRuns.startShell` and answers `{runId}` at once.
  `readRun({runId, since?, waitMs?})` answers the status, exit code and
  the output after `since` (`next` is the seq for the next read; at most
  20 000 characters, `more: true` when there is more; `waitMs` up to 60 s
  waits for the exit). `stopRun({runId})` is `POST /runs/<id>/stop`.
  `listRuns()` lists them. These are the same runs as `GET /runs/<id>`.
- **Where**: native assistants get them with the canvas tools
  (`ChatSessions.extraTools`, `mergeTools`); coding agents get them on the
  same `/mcp/canvas` server (`canvasHost.moreTools`).
- **Tile rule**: a run opens as a tile only when the human asked to see it
  (`show: true`) or it does not exit by itself, a foreground server or a
  watcher (`longRunning: true`). Then the host sends `run-open` tagged with
  the chat's `conversationId`, and `ProjectHub` opens
  `luca://<project>/run/<runId>` grouped with that chat
  (`Shell.showBesideChat`, the canvas placement; simple mode does not swap
  it for the canvas). Every other run is headless: the model reads it.
- **The tile starts nothing.** `RunContent` reads `GET /runs/<id>`, follows
  that run's `run-output` / `run-exit` frames (`RunTranscript`, a missed
  seq reads the run again) and `Ctrl-c` (`lucaRun.stop`, `:stop`) stops it.
  `r` reads it again, `R` restarts the host. Closing the tile leaves the
  run going: the assistant owns it. A run the host no longer keeps (a
  restart, or past the last 20 finished) says so.

## The chat example page

A whole chat frontend in one HTML file, `src/servers/chat-service/ui.html`.
It belongs to the `chatService` server, not to the workbench: the server's
`ui` option serves it (`src/servers/chat-service/ui.ts`), so any project
gets it with `container.server('chatService', { ui: true })`. The workbench
starts every instance with `ui: true`. It is the example of a Luca
frontend: copy it, change it.

- **Routes, on the chat service's origin, all public**: the page at `/`
  (`ui: true`) or at the path `ui` names; `GET /_luca/web.mjs` the Luca web
  runtime (`src/web/runtime-bundle.ts`: `dist/browser.mjs` beside the binary
  or in the repo, else a 302 to the same version on unpkg). The server writes
  its `basePath` into the page's `luca-chat-base-path` meta tag. The kit is there already
  (`/_luca/desktop/`). The page asks for the token itself when the
  instance has one, and keeps it in `sessionStorage`.
- **It uses only the client**: `container.client('chatServiceClient')` with the
  page's origin, and draws everything from `chat.state.observe()`:
  conversations (list, resume, rename, delete), streaming replies, thinking,
  tool calls, the queue, steer, stop, retry, model and reasoning effort.
  `?server=http://host:port` points it at another chat service.
- **The canvas** is a sandboxed frame (no `allow-same-origin`) the
  assistant draws in through four tools the page registers with
  `chat.registerTool`: `canvas_render`, `canvas_run`, `canvas_read`,
  `canvas_clear`. They run in the page; `luca.say(text)` in the frame sends
  a message to the chat. This is not the workbench's canvas tile: no host
  route is used. The drawing is kept per conversation in `localStorage`.
- The HTML is imported as text (`with { type: 'text' }`), so the compiled
  binary carries it. A host reads it once: restart the host after an edit.
  After a change to the chatServiceClient, `bun run build:web` so the page
  gets the new runtime.
- Tests: `test/chat-service-ui.test.ts` (the option, the routes, the
  basePath, and that the page's script parses) and
  `test/workbench-chat-services.test.ts` (an instance serves it). Checked by
  hand in a browser against a stand-in model: there is no browser test.

## The page kit (what a web page loads to be a tile)

The page side of the web bridge lives in the luca package, not here:
`src/web/desktop/` (`tokens.ts`, `css.ts`, `sdk.ts`, `index.ts`; tests in
`test/desktop-kit.test.ts`; guide `docs/tutorials/31-luca-desktop-pages.md`).
Every Luca express server, `luca serve` and the workbench host serve it at
`/_luca/desktop/kit.css`, `kit.js`, `kit.mjs` and `tokens.json`; `luca
desktop sdk` writes the files; `luca/web/desktop` exports them.

- `kit.css` holds the `--al-*` tokens (default dark and light only) and the
  `al-*` classes. `kit.js` defines `window.lucaDesktop`: it reads
  `__AL_HOST__` and `al:host`, posts `open`, `keys` and the `ShellRequest`
  kinds to `alHost`, wires `data-key`, and names the project color
  `--al-project` (the hues are `--al-hue-N`, as `hostTheme()` sends them).
- **The Swift side is the contract.** `WebTileHost` (values and messages),
  `ShellRequest.names`, `PageKey` (key specs) and `ThemeSettings.hostTheme()`
  (variable names) are what `kit.js` speaks. A change to any of them is a
  change to `sdk.ts` too, and to the tests that read these files.
- **Tokens are kept twice**, in `Tokens.swift` (`dark`, `light`, `TypeScale`,
  `Space`, `Radius`, `Layout`, `Motion`) and `tokens.ts`. `bun test
  test/desktop-kit.test.ts` fails when they differ. Named themes stay in
  Swift only: the app pushes the live palette into the page.

## Adding a workbench tool

1. Subclass `WorkbenchContent` (`Tiles/Workbench/WorkbenchContent.swift`).
   Override `hostChanged(_:)`: a client means load, nil means the host is
   gone. `host`, `hostStatus`, `projectId` and `restartHost()` are there.
   Put `WorkbenchHostLine(status:)` at the top of the view for the
   starting and failed states. A card-stack index subclasses `IndexContent`
   instead: watch the host with `WorkbenchHostWatch` in `start()`, call
   `reload()` when a client comes, fill `loadStacks()`, and add the kind to
   `Keymap.indexKinds`.
2. Give it `static let kind = TileKind(id: "luca-<tool>", ...)` and register
   it in `TileKinds.registerBuiltIns()`. Add it to the project tile's Tools
   grid and `PaletteModel.projectTools` when it stands alone.
3. Keys go in `DefaultKeymap.swift` with scope `kind.luca-<tool>`; a leader
   key with scope `leader` and a `luca.<tool>` action in `Shell.perform`.
4. Ask the user through the palette (`PaletteController.choose / ask /
   confirm`), never a modal alert.

## Documents and editors

- Markdown anywhere is `Markdown(text).tilesMarkdown()`
  (`Tiles/Doc/MarkdownTheme.swift`): the kit theme plus code colors from
  `CodeHighlighter` (highlight.js in JavaScriptCore, `Resources/highlight.min.js`,
  pinned). Roles and colors match the source editor's; change them together.
  A fence with no language stays plain: it is most often a tree or a
  diagram. A `markdown` fence gets more than highlight.js gives: its
  frontmatter is colored as YAML and a fenced block inside it in its own
  language (the tokenizer script in `CodeHighlighter`). `mdx`, `dotenv`,
  `env`, `vue`, `svelte`, `astro` and `curl` use the nearest grammar.
- The source editor page is `Resources/source-editor.html`, a prebuilt
  single file kept here. `build-app.sh` copies it and highlight.js into `Contents/Resources`.
  `:set vim` / `:set novim` is kept in the app's defaults.
- **`:set nvim`** (`:set nonvim` back; kept in the app's defaults) puts the
  user's own Neovim in every source view's place (`Tiles/Doc/Nvim/`):
  `NvimEditor` runs `nvim -n --listen <sock>` in a SwiftTerm view and
  talks msgpack-RPC to the same process (`NvimRPC`, `MsgPack`). The app's
  buffer stays the truth: `setupLua` makes an `acwrite` scratch buffer
  (`luca://<project>/<path>`), fills it, and sends every change
  (`luca_text`), `:w` (`luca_save`, the app's save and conflict flow) and
  Normal-mode `Esc` (`luca_escape`, back to the app) on the channel. `:q`
  closes the tile like CodeMirror's; any other exit falls back to
  CodeMirror. `LUCA_DESKTOP_NVIM` names the binary, else the PATH.
  `NvimTests` drives a real headless nvim (skipped without one).
- `DocText` cuts a file into frontmatter and body byte for byte;
  `WorkbenchDocBuffer` holds it with the digest it came from.
- The rich editor's engine is vendored in `Vendor/swift-markdown-engine`.
  Read its `VENDORED.md` before you change it.
- A tile with a non-`NSTextView` editor overrides `editorHasKeyboard` and
  `passesEscape()`; the shell then treats it as Insert mode and keeps `Mod`
  keys away from it.

## Layouts

- **A layout is a shape for N tiles, not a list of tiles.** Loading one
  rearranges the tiles already on the workspace, in reading order (the
  tree, then floating tiles; free: tile order), and only when the counts
  match: no tile opens or closes. Hidden tiles are not counted and stay
  hidden. Groups and focus stay with their tiles.
- Files are `layouts/<name>.yml` in the app folder. `LayoutFile` (pure,
  `LayoutFileTests`) parses with Yams, captures a workspace's shape and
  arranges ids into it (`arrange`, nil when the count differs).
  Organized: `root`, a tree of `slot`, `split` and `stack: <n>`, plus
  `floating` frames; free: `tiles`, each a `frame: [x, y, w, h]`, fractions
  of the screen from the top left.
- Old files named tiles (`tile: luca://…`), `params` and `group`s. They
  still load: addresses, params and groups are ignored, the shape is kept.
- `:layout save|load|edit <name>`, `Space l` picks (layouts that fit the
  workspace's count first; the others say how many they need). A
  workspace remembers the layout it loaded; saving the file in an app
  file tile re-applies it there. `:layout edit` on an empty workspace
  starts from a 3-slot example.

## Projects on other machines (ssh)

`:open-project gpubox:~/@lab`, or `Space R` (pick a host of `~/.ssh/config`,
then the folder). A `KnownProject` with a `host` is remote; its id is
`<folder>-<host>` (`lab-gpubox`). `ProjectHub` starts its host as
`ssh <host> exec "$SHELL" -ilc 'cd <path> && exec <host command>'`
(`RemoteProject.hostArguments`) and keeps ssh's stdin open, so the host
there stops when the project closes or the link drops. It reads the same
handshake, then a second `ssh -N -L` (`SSHTunnel`) brings the host's port
to a free port here, and the client uses that. Nothing else in the app
knows the project is remote.

- ssh gets the host as typed, in batch mode: the alias's user, key and
  ProxyJump apply, and a host that wants a password fails with one line.
- The host command there is `luca workbench`, or
  `hosts.<host>.hostCommand` in `settings.yml`. The local `hostCommand`
  and `LUCA_DESKTOP_HOST_COMMAND` do not go to another machine.
- The terminal tile runs `ssh -t <host>` into the folder.
- A page tile's `localhost` URL is that machine's: `ProjectHub.reachable`
  opens one more tunnel for its port and rewrites the URL. The tunnels
  close with the host.
- Not built: taking or borrowing a helper between machines, and linking a
  local folder as a plugin of a remote project. Both say so.
- A check run against a real machine needs one you can ssh into with a
  luca that has `workbench`.

## Running a doc with luca prompt

`p` in a doc tile or a markdown file tile (`PromptRunner`) saves unsaved
edits, asks the host what can run the file, shows a picker (what works
first, the project's default marked), and opens a command tile beside it
at `luca://<p>/command/prompt?target=<who>&files=<path>&run=1`. `run=1`
runs at once and starts the tile with its form hidden (`f` shows it), so
the output is what you see. `D` in a doc tile does the same with
`--dry-run`: the prompt the file becomes, no model called.

## The registry's group bar

A card-stack index can offer groups (`IndexContent.groupOrder`,
`IndexCard.group`, `CardStackState.group`). The registry groups by origin:
All, This project, Borrowed, Plugins, ~/.luca, Built in, each with its
count, as chips over the stacks. `o` shows this project's helpers alone or
all, `O` goes to the next origin, `:only own|borrowed|plugin|home|builtin|all`,
and `?origin=own` in the address opens it that way. A group leaves out the
stacks it empties; the typed filter (`/`) works inside the group.

## The console is a REPL with docs

The input is an `NSTextView` (`ConsoleInputView`), colored as TypeScript.
The model (`ConsoleContent`) holds the text and the caret and asks the host
`/console/complete` on every change. `ConsoleAssist` decides what shows:
the list opens only after part of a name, a dot, or the quote of a helper
factory; `Tab` or `Ctrl-Space` opens it anywhere. The docs pane (`d`, wide
tiles only) follows the caret: the picked item, then the call being typed,
then the name under the caret, then the docs last asked for; at rest it
lists what is in scope. In a narrow tile the list carries the docs beside
it. `Enter` runs only a whole expression (`ConsoleSyntax.isComplete`).
`Esc` closes the list first (`passesEscape`). In a quiet check run no text
view has the keyboard: `type:` goes to `typeForCheck` and
`do:lucaConsole.key.tab|down|enter|complete` stand in for the keys, so the
real key path through `ConsoleTextView.keyDown` is only checked by hand.

## Checking it on screen

`LUCA_DESKTOP_HOME=<scratch> LUCA_DESKTOP_DEBUG_KEYS='Space|Space|wait:1|type:registry|Enter' .build/debug/LucaDesktop`
posts those keys through the real router after launch
(`Sources/App/DebugKeys.swift`). Tokens: a key (`Space`, `:`, `Mod-h`),
`type:<text>`, `do:<action id>`, `wait:<s>`, `shot:<name>` (the app's windows as one picture
in `<LUCA_DESKTOP_HOME>/shots/`; a web view comes out blank),
`drag:<x>,<y>,<dx>,<dy>` (a mouse drag in the focused tile's window, in
points from its top left; a quiet run's window is never key, so the
gesture's view needs `allowsWindowActivationEvents(true)`) and `quit`
(the normal way: state saves, hosts stop). `LUCA_DESKTOP_HOME` keeps the
run out of `~/.luca/desktop/`, which the installed app uses. Add
`LUCA_DESKTOP_NO_ACTIVATE=1` when someone is at the Mac (the app never
takes the keyboard) and `LUCA_DESKTOP_NO_KEYCHAIN=1`. In a quiet run,
`type:` after `:` fills the palette's line, so `:|type:open-project <path>|Enter`
opens a project and `:|type:open luca://<p>/helper/features/fs|Enter` any tile.
Check runs `unset LUCA_PLUGINS`, set `XDG_CACHE_HOME` to a scratch folder,
and set `LUCA_DESKTOP_NO_WELCOME=1` unless they check the first-launch guide.
`perl -e 'alarm 120; exec @ARGV' .build/debug/LucaDesktop` bounds a run
(there is no `timeout` on macOS). The icon is drawn by
`swift scripts/make-icon.swift`; commit `packaging/AppIcon.*`.
