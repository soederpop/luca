# Luca Project

This project uses Luca: a container for business logic, named helpers, observable state, and events. Keep UI and command handlers as thin adapters over that container.

## Runtime and project rules

Use Bun: `bun run` for scripts and `bun test` for tests. The compiled `luca` CLI loads project TypeScript through its VM and supplies the container and bundled modules. Running the same file directly with Bun can have different module resolution and globals.

Use container capabilities rather than importing Node builtins or utility packages: `container.feature('fs')`, `container.feature('proc')`, `container.paths`, and `container.utils`. If a needed capability is missing, raise it before adding a dependency. Use `paths.resolve()` for absolute bases; `paths.join()` prepends the project cwd.

## Learn only what the task needs

Read [.claude/skills/luca-framework/SKILL.md](.claude/skills/luca-framework/SKILL.md) for the execution contract, task-to-example routes, and development workflow. Detailed framework guidance lives there so it can be refreshed without replacing this project's instructions.

- Find a capability: `luca describe --query "what I need to do" --limit 4`.
- Inspect a helper member: `luca describe fs.readFile`.
- Learn command invocation: `luca <command> --help`; list commands with `luca`.
- Try a small composition: `luca eval "expression"` or `luca run script.ts`.
- Before creating a helper, look for an existing composition; then use `luca scaffold <type> --tutorial`.

## Project layout

`commands/` contains CLI actions; `features/`, `clients/`, and `servers/` contain helpers; `selectors/` contains cached queries; `endpoints/` contains HTTP routes mounted by `luca serve`. The CLI discovers these folders before dispatch. Embedded package applications must discover their helpers explicitly.

`assistants/<name>/CORE.md` defines an assistant, with optional tools and hooks. `luca chat <name>` runs it. `docs/` holds content models and documents. `public/` supplies static web assets. `luca.cli.ts` customizes project startup before commands run.

## Completion and maintenance

Verify the requested behavior and relevant error cases with Bun tests or focused runtime checks. Close resources when finite work ends; use the framework shutdown lifecycle for services. Inspect new helper metadata with `luca describe <name>` and command arguments with `--help`.

Each command is a separate process. Persistent state belongs in `container.store(name)`, with locked `update()` for concurrent writes; recomputable caches belong in `diskCache`.

After upgrading Luca, run `luca bootstrap --update-skill` to replace the generated skill and references, and `luca setup --types` to refresh bundled declarations. The skill refresh does not overwrite this file. Keep project-specific conventions here and notes outside the generated skill directory.

## Git strategy

Roll on main. Commit only your changes, with messages explaining why.

## The archivist plugin

This folder is a luca plugin (`luca.plugin.ts`; `~/.luca/plugins/archivist` links here). It gives a project the `internetArchiveSearcher` assistant and its tools: `internetArchive` (the Wayback Machine and archive.org), `webSearch` (search through SearXNG), `webPages` (reading and saving live pages), `webArchives` (Arquivo.pt, the UK Web Archive, Archive-It, Common Crawl), `mediaDownloads` (yt-dlp and gallery-dl) and `reverseImage` (Google Cloud Vision and TinEye). Loaded as a plugin, the features are registered before `attach()`, and the assistant's `tools.ts` uses them. Run from this folder, `assistants/hooks.ts` attaches them instead; a project's own `assistants/hooks.ts` replaces this one, so the plugin must not depend on it.

Data lands in the project that loads the plugin, never here: `media/internet-archive/`, `logs/internet-archive/`, `logs/media-downloads/`.

### Research sessions

`researchSessions` (`features/researchSessions.ts`) keeps the searcher's work on disk so a new thread can check on it or resume it, and a compacted conversation does not start over. `use()` gives the assistant `startResearch`, `listResearch`, `researchStatus`, `resumeResearch`, `noteResearch`, `searchHistory` and `searchResult`, and an `afterToolCall` interceptor saves every other tool call with its full result in `media/internet-archive/sessions/<id>/`. A result over `inlineChars` (12000) reaches the model cut, with a pointer to `searchResult`.

Under the claude-code provider the tools run in a child process with a fresh assistant per ask, no conversation and no thread. So the active session is also kept on disk (`sessions/active.json`, the last one started or resumed), and only one session per project is active at a time: two chats researching at once record into whichever started last. The system prompt refresh after a compaction only works with in-process providers.

### SearXNG

`webSearch` needs a SearXNG with its JSON format on. `SEARXNG_URL` names one, and then nothing is started or stopped. Without it, the `searxng` feature (`features/searxng.ts`) manages a Docker container `archivist-searxng` on 127.0.0.1:8888 (`SEARXNG_PORT`): the first search that finds nothing answering starts it (Docker too, when its daemon is down), and its settings and secret live in `~/.config/archivist-searxng`. Whatever already answers on that port is used as it is. `luca searxng status|start|stop` is the same from the shell; `stop` removes the container and keeps the settings.

### Firecrawl

`webPages` (`features/webPages.ts`) needs no search engine; it is usable alone. Only `readWebPage` with `render: true` uses Firecrawl, and only a render starts it. `FIRECRAWL_URL` names one, and then nothing is started or stopped. Without it, the `firecrawl` feature (`features/firecrawl.ts`) manages the docker compose stack `archivist-firecrawl` (five containers, `firecrawl/docker-compose.yml`) with its API on 127.0.0.1:8420 (`FIRECRAWL_PORT`): the first render that finds nothing rendering starts it, which can take minutes the first time (image pull, cold start). Whatever already renders on that port is used as it is, so a Firecrawl you already run there keeps being used. Compose runs through `proc`; the `docker` feature has no compose support. `luca firecrawl status|start|stop` is the same from the shell; `stop` takes the stack down and keeps the Postgres volume `archivist-firecrawl_firecrawl-postgres`.

### Media downloads

`mediaDownloads` (`features/mediaDownloads.ts`) wraps two binaries the machine must have: yt-dlp (video and audio) and gallery-dl (pictures and posts). Nothing installs them; `luca media-downloads tools` says which are there, and `YT_DLP_BIN` / `GALLERY_DL_BIN` name other paths. yt-dlp also needs ffmpeg to merge video with audio, and a JavaScript runtime (deno) for YouTube. `tool: auto` tries yt-dlp, then gallery-dl.

A download is the tool itself, detached, under a shell that writes its exit code to `<run>/exit`: no luca worker process. One folder per run in `media/internet-archive/downloads/<run>/`: `files/`, the tool's download archive (what makes a second start a resume), and what was saved (`manifest.jsonl` for yt-dlp, `files.txt` for gallery-dl). Stopping a run signals its process group and leaves a `STOP` file. Neither tool is given cookies, so login-only pages fail. `luca media-downloads probe|download|runs|stop|tools` is the same from the shell.

### Reverse image search

`reverseImage` (`features/reverseImage.ts`) asks two paid services where a picture is on the web: Google Cloud Vision's Web Detection (`GOOGLE_VISION_API_KEY`, a Cloud API key on a project with the Vision API and billing on) and TinEye (`TINEYE_API_KEY`, prepaid bundles). The keys go in the `.env` of the project that loads the plugin. Each engine answers on its own; one without a key answers `{ error }` and the other still runs.

The picture is always sent as bytes (a URL is fetched here first), so the engine never has to reach the picture's host, and a file path must be inside the project. The most is 7 MB: Vision takes 10 MB of JSON and base64 adds a third. TinEye has no docs a plain fetch can read; the request and answer shapes come from its Python client (github.com/TinEye/pytineye) and a live answer. `luca reverse-image status` shows the keys and TinEye's remaining searches; Vision has no usage call.

Tests: `bun test test/`.
