---
name: luca-assistants
description: Build a Luca assistant - the assistants/<name>/ folder with its CORE.md system prompt, tools.ts tools, hooks.ts hooks and options. Covers writing a tool with a zod schema, giving an assistant the tools of a container feature (fileTools, processManager, skillsLibrary, memory and the rest of container.features.availableToolsProviders), preloading skills, lifecycle hooks, per-project options, and how to prove the assistant calls its tools. Use when someone asks to create, change or debug an assistant, add a tool or a capability to one, or asks why a tool is missing or never called. For which model the assistant runs on, use luca-models.
---
# Build an assistant

An assistant is a folder. Luca reads it, and `luca chat <name>` talks to it.

```
assistants/<name>/
  CORE.md     the system prompt, with optional YAML frontmatter      required
  tools.ts    the assistant's own tools, and the features it uses
  hooks.ts    functions that run at points in its life
  ABOUT.md    a note for people. The model never sees it
  skills/     skill folders this assistant brings with it
```

Start one with `luca scaffold assistant <name>`. It writes a working CORE.md, tools.ts and hooks.ts with one sample tool and one sample hook to replace, and a `voice.yml` you can delete. `~/.luca/assistants/<name>/` holds an assistant that every project on the machine sees.

An assistant needs a model before it can answer. If `luca eval "container.feature('modelProviders').resolveDefaultId()"` prints `undefined`, read the [luca-models skill](../luca-models/SKILL.md) first.

## CORE.md

The text is the system prompt. Say what the assistant is for, which tool to call first, and what it must not do. The frontmatter sets options:

```markdown
---
description: Counts lines in project files      # one line, shown in lists
skills:                                         # preloaded into every request. See "Skills"
  - house-rules
forbidTools:                                    # tool names to take away. * is a wildcard
  - deleteFile
config:                                         # your own settings. Read with assistant.setting('greeting')
  greeting: hi
---
# Line counter

You count lines in text files. Call `countLines` for each file the person names.
```

- **Your own settings go under `config:`.** Any other key that is not an assistant option is dropped with a warning.
- **Other options:** `provider`, `model`, `contextWindow`, `temperature`, `maxToolTurns`, `allowTools`, `historyMode`. `luca describe features.assistant --options` lists them all.
- **Leave `provider` and `model` out** unless the person asked for a specific one. The assistant then uses the project's default, and the definition works on any machine.

## tools.ts: the assistant's own tools

```ts
import { z } from 'zod'
import type { Assistant, AGIContainer } from 'luca/agi'
declare global { var assistant: Assistant; var container: AGIContainer }

export const schemas = {
  countLines: z.object({
    path: z.string().describe('File path, relative to the project folder'),
  }).describe('Count the lines of one text file. Not for folders.'),
}

export async function countLines({ path }: z.infer<typeof schemas.countLines>) {
  const text = await container.feature('fs').readFileAsync(container.paths.resolve(path))
  return { path, lines: String(text).split('\n').length }
}
```

- **A tool is a key in `schemas` plus an exported function of the same name.** The function gets one argument, the parsed options.
- **`container` and `assistant` are globals** in tools.ts and hooks.ts. Use container features for files, processes and HTTP. Do not import Node builtins.
- **The descriptions are all the model sees.** Describe every schema and every field. Say when not to use the tool.
- **Return a string or a plain object.** An object reaches the model as JSON. A thrown error reaches it as `{"error": "<message>"}`, and the chat goes on.
- **Every exported function becomes a tool**, also one with no schema. Do not export helper functions.
- **A `schemas` key with no function is dropped.** Nothing warns you.
- **No `z.any()` and no `z.record(z.any())`.** They cannot become a tool schema. Take a `z.string()` of JSON and parse it.
- **A tools.ts that does not parse gives an assistant with no tools.** The error goes to stderr and the assistant still answers. Always run the check in the last section.

## Tools from container features

Many features come with tools. The `use` export of tools.ts gives them to the assistant:

```ts
export const use = [
  container.feature('fileTools').toTools({ only: ['readFile', 'searchFiles'] }),
  container.feature('processManager'),
]
```

**See which features have tools:**

```sh
luca eval "container.features.availableToolsProviders"
```

The list includes `fileTools` (read, search and edit files), `codingTools` (read-only shell tools: rg, ls, cat, sed, awk), `processManager` (run any command), `skillsLibrary`, `memory`, `docsReader` and `contentDb` (the project's docs), `browserUse`, `sqlite`, `postgres`, `mcpBridge` (the tools of any MCP server) and `assistantDelegator` (hand work to another assistant). Plugins and the project's own features add more.

**Read a feature's tools before you add it:**

```sh
luca eval "const bundle = container.feature('fileTools').toTools(); const tools = Object.fromEntries(Object.entries(bundle.schemas).map(([name, schema]) => [name, { args: Object.keys(schema.shape), does: schema.description }])); tools"
```

- **Give the fewest tools that do the job.** `toTools({ only: [...] })` picks them. A whole feature can add ten tools, and each one costs prompt space in every request. `fileTools` includes `writeFile` and `deleteFile`; `processManager` runs any shell command.
- **A feature can add its own guidance to the system prompt.** `fileTools` does. That text does not shrink with `only`: it can name tools the assistant does not have. Read the prompt in the check below, and say in CORE.md which tools are not there.
- **There is one `use` array.** Put every entry from the examples below in it.
- **`use` takes anything that has `toTools()`:** a feature, the result of `toTools()`, or an entity (below).
- **For one chat only:** `luca chat <name> --use processManager`.
- **A feature of your own can have tools too.** Scaffold it with `luca scaffold feature <name>` and read [feature as tool provider](../luca-framework/references/examples/feature-as-tool-provider.md).

**A tool that keeps state between calls**, without a feature file, is an entity:

```ts
const counter = container.entity('askCounter', {}).extend({
  bump({ by }: { by: number }) {
    this.setState((s: any) => ({ n: (s.n || 0) + by }))
    return this.state.get('n')
  },
}).expose('bump', z.object({ by: z.number().describe('How much to add') }).describe('Add to the running counter and return it'))

export const use = [counter]
```

**An entity is one object for each id in the process.** Every chat with this assistant shares the counter. On a server that is every user. Put the chat or the user in the id when each needs its own.

## Skills

A skill is a folder with a `SKILL.md`: frontmatter with `name` (the folder name) and `description` (what it is for and when to use it), then the instructions. An assistant reads skills through the `skillsLibrary` feature:

```ts
export const use = [
  container.feature('skillsLibrary', {
    locations: [container.paths.resolve(assistant.resolvedFolder, 'skills')],
    only: ['house-rules'],
  }),
]
```

- **Always set `only`.** Without it the library also offers every skill it finds on the machine.
- **`skills:` in the frontmatter preloads a skill**: its whole SKILL.md goes into every request. Use it for rules the assistant always needs.
- **A skill that is not preloaded stays available.** The model gets `searchAvailableSkills`, `loadSkill` and `askSkillBasedQuestion`, and loads one when it needs it. When every skill is preloaded, take those three away with `forbidTools`.
- **A preloaded name the library cannot find is only a warning.** Check the prompt.
- **`useAgentsFolders: true`** in place of `locations` reads the project's `.claude/skills`, so an assistant can use the same skills as a coding agent.

## hooks.ts

Each exported function is named after a point in the assistant's life. The first argument is always the assistant.

```ts
import type { Assistant, AGIContainer } from 'luca/agi'
declare global { var assistant: Assistant; var container: AGIContainer }

// The chat is ready. The place for work that needs the live assistant.
export function started(assistant: Assistant) {
  assistant.use(container.feature('memory'))
}

// Before every tool call. ctx has name and args. Change args, or answer the call yourself.
export function beforeToolCall(assistant: Assistant, ctx: any) {
  if (ctx.name === 'runCommand' && String(ctx.args.command).includes('rm -rf')) {
    ctx.skip = true
    ctx.result = 'Refused: this command deletes files.'
  }
}

// After every tool call. ctx.result is the text the model will read. ctx.error is set when the tool threw.
export function afterToolCall(assistant: Assistant, ctx: any) {
  if (typeof ctx.result === 'string' && ctx.result.length > 10000) ctx.result = ctx.result.slice(0, 10000) + '\n(cut)'
}
```

| Hook | When | What a return value does |
|---|---|---|
| `started` | once, when the chat is ready | nothing |
| `formatSystemPrompt(assistant, prompt)` | once, at start | the returned text is the new prompt |
| `beforeAsk(assistant, question)` | before each message | a returned string replaces the message |
| `beforeToolCall(assistant, ctx)` | before each tool call | set `ctx.skip` and `ctx.result` |
| `afterToolCall(assistant, ctx)` | after each tool call | change `ctx.result` |
| `answered(assistant, reply)` | after each reply | nothing |

- **`assistant.use(x)` works from any code**, not only from hooks: `assistant.use(container.feature('processManager'))` in a script, before `assistant.start()` or after.
- **Hooks are awaited.** A slow hook makes every message slow.
- **On `claude-code` and `codex` the tool hooks do not run.** Those providers run their own tool loop and reach the tools through a server of their own. Do not use `beforeToolCall` as the only guard on such an assistant: put the check inside the tool.
- **More hooks:** `beforeStart`, `afterStart`, `beforeInitialAsk`, `turnStart`, `turnEnd`, `chunk`, `response`, `toolCall`, `toolResult`, `toolError`, `stopped`. Each has the name of an event, and `luca describe features.assistant --events` lists the events with their arguments.

## Options for one project

`assistants/options.yml` changes an assistant without a change to its folder. Use it for an assistant the project does not own (from a plugin or from `~/.luca/assistants`), and for a model choice that belongs to this project:

```yaml
defaults:               # every assistant
  maxToolTurns: 20
helper:                 # one assistant, by folder name
  config:
    greeting: hello
disabled:               # assistants to hide
  - someAssistant
```

It wins over the CORE.md frontmatter, key by key. `assistants/hooks.ts`, beside the assistant folders and not inside one, is a different file: its `beforeAssistantCreated` and `onAssistantCreated` functions run for every assistant of the project. The same file names providers and models: see the [luca-models skill](../luca-models/SKILL.md).

## Use the assistant from code

```ts
const manager = container.feature('assistantsManager')
await manager.discover()
const helper = manager.create('helper')
const reply = await helper.ask('How many lines are in README.md?')
```

**Create it through the manager.** `container.feature('assistant', { folder })` also works, but it skips `assistants/options.yml` and the project's provider settings. `helper.on('chunk', text => ...)` gives the reply as it streams. In an endpoint the code is the same, with `ctx.container`.

## Check it before you say it works

**1. It loads, and it has the tools you expect.** This calls no model:

```sh
luca eval "const manager = container.feature('assistantsManager'); await manager.discover(); const helper = manager.create('helper', { cached: false }); await helper.start(); const facts = { tools: Object.keys(helper.tools), provider: helper.effectiveOptions.provider, model: helper.effectiveOptions.model, promptParts: Object.keys(helper.systemPromptExtensions), prompt: helper.effectiveSystemPrompt }; facts"
```

- **Call `start()` first.** Before it, `tools` holds only the functions of tools.ts. The `use` tools and the `started` hook come with `start()`.
- **An empty `tools` list, or "Failed to load tools" above the result,** means tools.ts did not parse. Fix that first.
- **`provider: undefined` and `model: undefined` are correct** for an assistant that names none. It uses the project default.
- Read `prompt`. It is what the model is told: your CORE.md, then what each feature and preloaded skill added.

**2. Each tool does its job.** Call the function yourself. This calls no model either:

```sh
luca eval "const manager = container.feature('assistantsManager'); await manager.discover(); const helper = manager.create('helper', { cached: false }); await helper.start(); const result = await helper.tools.countLines.handler({ path: 'package.json' }); result"
```

A tool is `{ handler, parameters, description }`, so the call is `tools.<name>.handler(args)`.

**3. The model calls the tool.** One real turn. It uses the model, so it uses a little of a paid or metered allowance:

```sh
luca eval "const manager = container.feature('assistantsManager'); await manager.discover(); const turn = await manager.testAssistant({ name: 'helper', message: 'How many lines are in package.json?' }); turn"
```

It answers `reply`, `toolCalls` (the name and arguments of each call) and `availableTools`. **An empty `toolCalls` with a confident reply means the model guessed.** Make the tool's description or CORE.md say more plainly when to call it. One exception: a call that a `beforeToolCall` hook answered with `ctx.skip` is not in `toolCalls`. Its result is in the reply. A small local model misses tool calls far more often than a hosted one.

`luca prompt helper question.md` does the same from a file and prints each tool call as it happens. `luca chat helper` is the full chat, for a person in a terminal: tell them to try it.

**If the assistant is not in `manager.available`,** the folder has no `CORE.md`, it is listed under `disabled:`, or the command ran in another folder.

**A running process keeps the assistant it loaded.** After an edit, a new `luca` command reads the new files. A server or a chat that stays up needs a restart, or `await assistant.reload()`.
