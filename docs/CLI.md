# Luca CLI

The `luca` command-line interface provides commands for running scripts, starting servers, inspecting the container, and interacting with AI assistants.

## Usage

```
luca <command|file> [options]
```

When given a file path instead of a command name, luca delegates to `run` automatically.

---

## Commands

### help

Show help for luca commands.

```
luca help [command]
```

With no arguments, displays the full command list. Pass a command name to see its detailed usage.

---

### run

Run a script or markdown file (.ts, .js, .md).

```
luca run <file> [options]
```

Resolves the file by trying the path as-is, then appending `.ts`, `.js`, `.md` in order. Markdown files are executed block-by-block with the container in scope. TypeScript and JavaScript files are run as standalone scripts via `proc.execAndCapture`.

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--safe` | boolean | `false` | Require approval before each code block (markdown mode) |
| `--console` | boolean | `false` | Start an interactive REPL after executing a markdown file, with all accumulated context |
| `--eval-mode` | `all` \| `optIn` \| `none` | `all` | Which fenced code blocks execute (markdown mode); a document can also declare `evalMode:` in frontmatter |

---

### serve

Start the API server with file-based endpoints, or any registered server by name.

```
luca serve [server] [options]
```

Discovers endpoints from `endpoints/` or `src/endpoints/`, serves static files from `public/` or the current directory (if `index.html` exists), and starts an Express server.

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--port` | number | `3000` | Port to listen on |
| `--endpoints-dir` | string | auto | Directory to load endpoints from |
| `--static-dir` | string | auto | Directory to serve static files from |
| `--setup` | string | `luca.serve.ts` | Path to a TS module that customizes the server. `luca.serve.ts` loads on its own when it exists |
| `--cors` | boolean | `true` | Enable CORS |
| `--force` | boolean | `false` | Kill any process currently using the target port |
| `--host` | string | `0.0.0.0` | Address to listen on. `127.0.0.1` is this machine only |
| `--any-port` | boolean | `false` | Find an available port starting above 3000 |
| `--open` | boolean | `true` | Open the server URL in Google Chrome |

#### Named servers

Pass a server name to start any registered server instead of the express app. Every flag the server declares in its options goes to it. `--port`, `--host`, `--force`, `--any-port`, `--public`, `--tailnet` and `--funnel` work for any server that listens on a port.

```
luca serve websocket --port 9000
luca serve chatService --ui --token secret --public
```

The endpoint, static, watch and Tailscale auth flags only work with express. `mcp` is excluded, start it with `luca mcp`.

#### Setup scripts

When `luca.serve.ts` exists in the project folder, `luca serve` loads it, and says so at startup. `--setup <path>` loads another file instead. Any server can use these exports:

- `export const options = {...}`: constructor options, for things a flag cannot carry, like functions. Flags win over them.
- `export default function (server)`: receives the server before it starts.

The express server also gets `before(app, server)`, `middleware`, `create(app, server)` and `beforeStart(options, server)`.

The setup module lets you customize the Express server before it starts. The module is loaded through the VM, so `container` and all features are in the global scope. The default export receives the server helper instance.

```ts
// setup.ts
export default function (server) {
  const app = server.app

  app.use('/webhook', (req, res) => {
    res.json({ ok: true })
  })

  app.get('/health', (req, res) => {
    res.json({ status: 'healthy' })
  })
}
```

```
luca serve --setup setup.ts
```

---

### eval

Evaluate a JavaScript/TypeScript expression with the container in scope.

```
luca eval "<code>" [options]
```

All enabled features are available as top-level variables in the evaluation context.

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--json` | boolean | `false` | Serialize output as JSON |

**Examples:**

```
luca eval "container.features.available"
luca eval "fs.readdir('src')" --json
luca eval "networking.isPortOpen(3000)"
```

---

### console

Start an interactive REPL with all container features in scope.

```
luca console
```

All registered features are instantiated and available as top-level variables. If a `luca.console.ts` file exists in the project root, its exports are merged into the REPL scope.

---

### describe

Describe the container, registries, or individual helpers.

```
luca describe [target...] [options]
```

Targets can be:
- Nothing — shows command usage
- `container` — full container introspection
- A registry name: `features`, `clients`, `servers`, `commands`, `endpoints`
- A helper name: `fs`, `express`, `rest`, etc. (fuzzy-matched across registries)
- A qualified name: `features.fs`, `servers.express`

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--json` | boolean | `false` | Output introspection data as JSON instead of markdown |
| `--pretty` | boolean | `false` | Render markdown with terminal styling |
| `--no-title` | boolean | `false` | Omit the title header from output |
| `--description` | boolean | `false` | Show the description section |
| `--usage` | boolean | `false` | Show the usage section |
| `--methods` | boolean | `false` | Show the methods section |
| `--getters` | boolean | `false` | Show the getters section |
| `--events` | boolean | `false` | Show the events section |
| `--state` | boolean | `false` | Show the state section |
| `--options` | boolean | `false` | Show the options section |
| `--env-vars` | boolean | `false` | Show the envVars section |
| `--examples` | boolean | `false` | Show the examples section |

Section flags can be combined. When none are specified, all sections are shown.

**Examples:**

```
luca describe fs
luca describe servers
luca describe features.vm --methods --pretty
luca describe rest websocket --json
```

---

### chat

Start an interactive chat session with a local assistant.

```
luca chat [name] [options]
```

Discovers assistants from the configured folder (default `assistants/`). If multiple assistants are found and no name is given, prompts for selection.

Conversations are persisted by default using `daily` mode — the same conversation is automatically resumed throughout the day. On exit, a resume instruction is printed so you can return to any session later.

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--model` | string | | Override the LLM model for the assistant |
| `--folder` | string | `assistants` | Directory containing assistant definitions |
| `--history-mode` | `lifecycle` \| `daily` \| `persistent` \| `session` | `daily` | Conversation persistence mode |
| `--resume` | string | | Thread ID to resume a specific conversation |
| `--list` | boolean | `false` | List recent conversations and exit |
| `--off-record` | boolean | `false` | Alias for `--history-mode lifecycle` (ephemeral, no persistence) |

#### History modes

- **lifecycle** — Ephemeral. No persistence, fresh conversation every time (the pre-existing behavior).
- **daily** — Auto-resumes today's conversation. New conversation each day. Auto-compacts when nearing context limits. This is the default for `luca chat`.
- **persistent** — Single long-running thread per assistant+project. Auto-compacts.
- **session** — Unique thread per invocation, but resumable via `--resume`.

#### Resuming conversations

On exit, non-ephemeral sessions print a resume command:

```
Session saved. To resume this conversation:
  luca chat my-assistant --resume my-assistant:a1b2c3d4:2026-03-02
```

Use `--list` to browse recent conversations:

```
luca chat my-assistant --list
```

Use `--export` to combine this project's saved conversations, with full messages, into one JSON document. Pass a file path, or omit it to print to stdout. Name the assistant first to export only its history:

```
luca chat --export history.json
luca chat my-assistant --export > my-assistant.json
```

---

### prompt

Send a prompt file to an assistant, Claude Code, or OpenAI Codex and stream the response.

```
luca prompt <target> <path/to/prompt.md> [options]
```

The target can be:
- `claude` — runs the prompt through the Claude Code CLI
- `codex` — runs the prompt through the OpenAI Codex CLI
- Any other name — looks up a local assistant via `assistantsManager`

The prompt file is read, resolved (see eval modes below), and sent in full. Output streams to stdout as it arrives.

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--model` | string | | Override the LLM model (assistant mode only) |
| `--folder` | string | `assistants` | Directory containing assistant definitions |
| `--eval-mode` | `all` \| `optIn` \| `none` | `none` | Which fenced code blocks execute before dispatch |
| `--skip-eval` | boolean | `false` | Deprecated alias for `--eval-mode none` |

**Eval modes — code blocks are safe by default**

A prompt file's fenced `ts`/`js`/`tsx`/`jsx` blocks *can* execute against the
container, with their captured `console.log` output replacing the block in the
dispatched prompt — that's how plays and runbooks inject live context. But by
default (`none`) nothing runs: blocks ship to the agent as literal source.

Opt in per document with frontmatter, or per run with the flag (the flag wins):

```markdown
---
evalMode: all   # or optIn: only ```ts eval fences run
---

## Current failing tests

```ts
const results = await container.feature('proc').exec('bun test --reporter json')
console.log(results.stdout)
```
```

Per-fence markers (exact words in the fence meta): ` ```ts eval ` opts a block
in under `optIn`; ` ```ts skip ` opts it out in any mode — a skipped block is
dropped from the dispatched prompt entirely.

**Giving a prompt its own skills**

A prompt file can name the skills it needs in frontmatter. With the `claude` target
they are composed into a generated Claude Code plugin under `~/.luca/skills-plugins/`
and registered for that run only — the project's own `.claude/skills` folder is never
read from or written to, and the skills disappear again when the run ends.

```markdown
---
skills:
  - luca-framework
  - contentbase
---

Audit the container features in this repo and list the ones missing JSDoc.
```

Names are resolved through the `skillsLibrary`, so they can live anywhere the library
tracks. Use `skillsFolders:` instead to pull in every skill under a folder. Both also
work nested under `agentOptions:`, which wins if you set both. Assistant targets turn
`skills:` into a preload list instead, since assistants reach skills through
`assistant.use(skillsLibrary)` rather than a plugin; `codex` and `hermes` have no skill
mechanism and warn that they are ignoring it.

**Examples:**

```
luca prompt claude prompts/refactor.md
luca prompt codex prompts/add-tests.md
luca prompt my-assistant prompts/summarize.md --model gpt-4o
```

---

### mcp

Start an MCP (Model Context Protocol) server.

```
luca mcp [options]
```

Starts an MCP server that exposes the project's endpoints and tools to MCP-compatible clients.

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--transport` | `stdio` \| `http` | `stdio` | Transport type |
| `--port` | number | `3001` | Port for HTTP transport |
| `--name` | string | auto | Server name reported to MCP clients |
| `--version` | string | auto | Server version reported to MCP clients |

---

### sandbox-mcp

Start an MCP server with a Luca container sandbox for AI agents to explore and test code.

```
luca sandbox-mcp [options]
```

Provides tools (`eval`, `inspect_container`, `list_registry`, `describe_helper`, `inspect_helper_instance`), prompts (`discover`, `introspect`), and resources (`luca://container/info`, `luca://features`) for AI agents to interact with the container.

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--transport` | `stdio` \| `http` | `stdio` | Transport type |
| `--port` | number | `3002` | Port for HTTP transport |

#### Codex CLI stdio timeout workaround

If OpenAI Codex CLI reports `MCP client ... timed out after 10 seconds` for `luca_sandbox` or `contentbase`, and the same command starts fine manually, use a Node stdio bridge to launch Bun.

Create a small bridge script:

```sh
mkdir -p ~/.codex/bin
cat > ~/.codex/bin/mcp-stdio-bridge.js <<'EOF'
#!/usr/bin/env node
const { spawn } = require('node:child_process')

const [cmd, ...args] = process.argv.slice(2)
if (!cmd) process.exit(2)

const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] })
process.stdin.on('data', (chunk) => child.stdin.write(chunk))
process.stdin.on('end', () => child.stdin.end())
process.stdin.on('error', () => child.stdin.end())
child.stdout.on('data', (chunk) => process.stdout.write(chunk))
child.stderr.on('data', (chunk) => process.stderr.write(chunk))
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  process.exit(code ?? 0)
})
EOF
chmod +x ~/.codex/bin/mcp-stdio-bridge.js
```

Then wire Codex MCP servers through the bridge:

```toml
[mcp_servers.luca_sandbox]
command = "node"
args = ["/Users/<you>/.codex/bin/mcp-stdio-bridge.js", "/Users/<you>/.bun/bin/bun", "/absolute/path/to/luca/src/cli/cli.ts", "sandbox-mcp", "--transport", "stdio"]
cwd = "/absolute/path/to/project"
enabled = true
startup_timeout_sec = 30

[mcp_servers.contentbase]
command = "node"
args = ["/Users/<you>/.codex/bin/mcp-stdio-bridge.js", "/Users/<you>/.bun/bin/bun", "/absolute/path/to/contentbase/src/cli/index.ts", "mcp", "--transport", "stdio"]
cwd = "/absolute/path/to/project"
enabled = true
startup_timeout_sec = 30
```

Notes:
- Prefer absolute paths in `args`.
- Avoid `bun run ...` here; pass the script path directly to Bun.

---

## Project Commands

Any `commands/` folder in a project (or `~/.luca/commands/` globally) extends the CLI. For example, a file `commands/deploy.ts` becomes `luca deploy`. These modules are loaded through the VM and have full container access.

---

## Detecting Luca From a Subprocess

Luca sets `LUCA_SUBPROCESS` on the processes it starts. The value is the pid of the luca process that started it. A shell script can check it with `[ -n "$LUCA_SUBPROCESS" ]`.

- The processes your process starts inherit it. If one of them is luca, its own children get its pid instead.
- A luca you start yourself does not have it.
- tmux panes get it. A tmux server does not, so sessions you open by hand stay unmarked. Panes need tmux 3.2 or newer.
- Docker containers, commands over SSH, launchd and systemd services, and apps opened through the system (`open -a`) do not get it, because luca is not their parent process.

Use `container.feature('proc').subprocessEnv()` if you start a process without `proc`.
