# Luca

**One binary to build automations, servers, web apps and AI assistants. You can run a whole company on it.**

Luca is a complete application runtime in a single file. It gives you APIs, WebSocket services, scheduled jobs, CLIs, MCP servers, phone lines, Telegram bots, terminal UIs and browser apps, with AI assistants built into the same runtime as everything else. When you are done, it compiles your project into a binary of your own.

It is not a demo framework. Luca runs real businesses today, on real machines, for people who never open a terminal.

```ts
import container from 'luca'

const operator = container.feature('assistant', {
  folder: 'assistants/operator',          // CORE.md prompt, tools.ts, hooks.ts
})

operator.use(container.feature('secureShell', { host: 'staging-api' }))
operator.use(container.feature('docker'))
operator.use(container.feature('git'))

await operator.start()
await operator.ask('The API is returning 500s. Find out why and report.')
```

`use()` gives the assistant every tool that helper has: typed, documented, with operating notes in its prompt. You write no tool schemas, and none drift out of date, because they come from the code itself.

90 features · 10 clients · 5 servers · one file to install · MIT

## Three things to know first

**It runs with your powers.** Luca is not a sandbox. A Luca program or assistant can read your files, run processes, ssh into your servers and send your mail, the same as you can. Where you run it sets the limits: your laptop, a container, a VM, a box with one job. Choose that on purpose.

**Everything explains itself.** Every feature, client, server and command describes its options, methods, events and state at runtime. `luca describe` turns that into docs on demand, with a working example for each method an agent is likely to call. You, your coding agent and your embedded assistant all read the same map, and it cannot drift from the code because it is made from the code.

**One binary in, one binary out.** Luca ships as one file with its dependencies compiled in and audited as a unit. No `npm install`, no `node_modules`, no postinstall scripts. You build with it, then `luca bundle` compiles your project into its own binary for your users.

## Install

```sh
curl -fsSL https://luca-js.soederpop.com/install.sh | bash
```

It finds your platform, downloads the binary to `~/.luca/bin` and adds that folder to your PATH. Or download a binary from [GitHub Releases](https://github.com/soederpop/luca/releases/latest):

| Platform | Binary |
|----------|--------|
| macOS (Apple silicon) | `luca-darwin-arm64` |
| macOS (Intel) | `luca-darwin-x64` |
| Linux x64 / ARM64 | `luca-linux-x64` / `luca-linux-arm64` |
| Windows x64 | `luca-windows-x64.exe` |

```sh
luca --version
luca self-update        # later: get the newest release
```

## Your first ten minutes

```sh
luca bootstrap my-app
cd my-app
luca chat
```

`bootstrap` makes a project with `commands/`, `endpoints/`, `features/`, `assistants/` and `docs/`, and a default assistant that knows the framework. `luca chat` talks to it.

Then learn the loop that the whole framework is built on: **discover, try, build.**

```sh
luca                                      # every command
luca describe features                    # every feature
luca describe fs                          # one feature, in full
luca describe fs.readFile                 # one method, with an example
luca describe --query "send an email"     # search by what you want to do
luca eval "container.features.available"  # run code against the live container
luca console                              # a REPL with everything in scope
```

Read on: [Getting Started](docs/tutorials/01-getting-started.md), [Embedding Luca in an existing app](docs/tutorials/21-embedding-luca.md), [How eval, run and commands execute](docs/tutorials/26-the-vm.md).

## What people build with it

[Luca Desktop](#luca-desktop) ships **recipes**: step-by-step booklets that build one real thing in your project while you watch. Each recipe below is built end to end, unattended, by a mid-size coding model in our test harness:

| Recipe | What you get |
|--------|--------------|
| Ask your documents | Answers from a folder of documents, each naming the file it came from |
| Build a to-do API | Two endpoints, a rate limit, and a command that calls them |
| Watch a web page | An hourly check that tells you when a page changes |
| Run a job every night and keep a log | A nightly job with a record of every run |
| Download files and sort them | A downloader that files each download by its kind |
| Tidy a messy folder | Renames and sorts a copy, and moves nothing until you say so |
| An assistant that remembers | An assistant that knows your notes and keeps what you tell it |
| Talk to your assistant | Ask out loud, hear the answer |
| Share an assistant on a page | A chat page: local first, then behind an access code |
| Connect an API | A client for an API, a command to try it, and a tool for your assistant |
| Pull facts into a table | Names, dates and amounts from your documents, each row with its source |
| Make recordings searchable | Recordings transcribed on your computer, found by what was said |
| Keep a client list with a form | A local client database with a page to add, find, change and remove |
| Make a dashboard page | The latest values, the change and a chart for each number |
| Make a form that saves and e-mails you | A form that saves each answer and sends you a note |

More recipes (calendar, Gmail, Drive, Sheets, Telegram) are in the app and still being checked by hand.

## Luca Desktop

A keyboard-first workbench for any Luca project folder on a Mac: browse every helper and its docs, run commands and endpoints, edit documents, chat with your assistants, follow recipes, and let an assistant draw on a canvas beside the chat.

```sh
luca desktop install
```

Or download [Luca-Desktop.dmg](https://github.com/soederpop/luca/releases/download/desktop-latest/Luca-Desktop.dmg). On first launch it installs `luca` for you if it is missing.

## The container

One import, one object, everything on it.

```ts
import container from 'luca'

container.features.available   // ['fs', 'git', 'proc', 'vault', 'yaml', 'sqlite', ...]
container.clients.available    // ['rest', 'websocket', 'graph', ...]
container.servers.available    // ['express', 'websocket', 'mcp', ...]

const fs = container.feature('fs')
const rest = container.client('rest', { baseURL: 'https://api.example.com' })
const api = container.server('express')   // files in endpoints/ mount themselves
```

The container is a per-process singleton: dependency injector, event bus and state machine in one. Every helper has observable state, events and introspection, so the same object works in a script, a long-running service, a React app or an assistant's tool list.

What is in the box: files, ripgrep, child processes and process management, SSH, tmux, Docker, git, SQLite, Postgres, Redis, a cross-process store, a markdown content database with keyword and semantic search, browser automation, Google Workspace, e-mail, Telnyx phone and SMS, Telegram, speech in and out, a scheduler, a secrets vault, local models through llama.cpp, and more.

In the browser the same pattern works with browser features:

```js
import container from 'https://esm.sh/luca/web'
```

## Assistants

An assistant is a folder: `CORE.md` for the prompt, `tools.ts` for its tools, `hooks.ts` for its lifecycle. It is a feature like any other, so it shares the container's state and events, and it gets its abilities from the same helpers your code uses.

It works with OpenAI-compatible APIs, local models, and coding agents such as Claude Code and Codex as the model behind it. Serve one assistant everywhere at once: as an MCP server for your team's coding agents, a WebSocket chat service, an HTTP route, a Telegram bot or a phone number.

```sh
luca mcp --assistant operator
```

## Ship your own binary

```sh
luca bootstrap my-tool
cd my-tool
luca scaffold command analyze --description "Run analysis on input data"
luca scaffold feature myCache --description "A caching layer"
luca scaffold endpoint status --description "Health check"
luca bundle my-tool
```

The result is one executable with your commands, features, endpoints and assistants inside. The target machine needs no node, bun or npm. Guide: [Shipping a binary](docs/tutorials/30-shipping-a-binary.md).

## Run scripts and markdown

`luca run` runs TypeScript, JavaScript and markdown files with the container in scope. In a markdown file, each `ts` block runs in order and the blocks share their variables:

````md
```ts
const files = await container.feature('fs').readdir('.')
console.log(`Found ${files.length} files`)
```
````

```sh
luca run notes.md
```

`--safe` asks before each block. `--console` opens a REPL afterwards with everything the blocks made.

## Works with your coding agent

- `luca describe` gives the agent the full API of any helper: options, signatures, events, state and examples.
- `luca eval` lets it try an expression before it writes code.
- `luca sandbox-mcp` gives it a REPL and the docs as an MCP server.
- `luca bootstrap` writes an `AGENTS.md` and a skill into the project, so the agent starts with the rules.

## FAQ

**What if I need a library that is not a container feature?**
`bun add` it and import it. The runtime resolves your project's `node_modules`, and `luca bundle` compiles it into your binary. The convention is to wrap it in a feature (`luca scaffold feature`) so it gets the same docs and assistant tools as everything else.

**Is the "no supply chain" claim really true?**
The exact claim: the `luca` binary has no install step, so nothing gets typosquatted and no postinstall script runs on your machine. You still trust Luca's choice of compiled-in dependencies. That is a trade: one audited surface, one hash to check, one thing to patch.

**Why not Mastra, LangGraph or the Vercel AI SDK?**
Those are agent libraries you add to an app. Luca is the app runtime, with the agent inside it. Its tool schemas, docs and prompt notes come from the code that runs, so nothing is kept by hand and nothing drifts.

**Does `bun build --compile` not already give me a single binary?**
It compiles your code. It does not give you the self-describing runtime, the helpers, the assistant harness, or `describe`, `eval` and `scaffold`. Luca uses Bun's compiler for delivery. The binary is how it ships, not what it is.

## Development

You need [Bun](https://bun.sh). It is the runtime and the test runner.

```sh
git clone https://github.com/soederpop/luca.git
cd luca
bun install                               # also builds generated files and sets the git hooks

bun run src/cli/cli.ts describe features  # run the CLI from source
bun test                                  # unit tests
bun run test:integration                  # integration tests (some need API keys)
bun run compile                           # build dist/luca
```

### Checks

| Command | What it checks |
|---------|----------------|
| `bun test` | Unit tests in `test/` |
| `bun run typecheck` | TypeScript, with no emit |
| `bun run src/cli/cli.ts doctest-jsdoc` | Runs every `@example` in the helpers' JSDoc in an empty folder |
| `bun run src/cli/cli.ts test-examples` | Runs every runnable doc in `docs/examples/` |

The pre-commit hook regenerates the feature barrels and runs the typecheck. CI runs the full test suite on every push to `main`.

### Layout

```
src/
  cli/           CLI entry point and built-in commands
  node/          NodeContainer and server-side features
  web/           WebContainer and browser features
  agi/           AGIContainer: assistants, conversations, model providers
  clients/       Clients (rest, websocket, chatService, ...)
  servers/       Servers (express, websocket, mcp, chatService, ...)
  workbench/     The host that Luca Desktop talks to
apps/desktop/    Luca Desktop (Swift)
test/            Unit tests
docs/
  tutorials/     Longer guides
  examples/      Runnable examples that combine several helpers
  bootstrap/     What `luca bootstrap` writes into a new project
```

### Adding a feature

1. Make `src/node/features/<name>.ts`, export the class, set `static override stability`, and register it with `Feature.register(this, '<name>')`.
2. Write JSDoc for the class and every public method, with `@example` blocks. That text is the docs `luca describe` shows.
3. Run `bun run build:feature-barrel` and commit the regenerated barrel.

Files named `*.generated.ts` are build output. Do not edit them.

## License

MIT
