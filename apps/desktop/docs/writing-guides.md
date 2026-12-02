# Writing a guide

A guide is a chat with no model behind it. You write the whole conversation
as a graph in one YAML file. The workbench host plays it: each reply streams
into the chat word by word, a card with the same content and the choices as
buttons appears on a canvas beside the chat, and the person answers by
typing or by pressing a button. Nothing is ever sent to a model.

Use one for a tour, a setup wizard, a decision tree, or any conversation
where you already know every branch.

## Where the file goes

The host looks in these folders, first one with the id wins, and reads them
again on every message, so an edit shows on the next answer:

1. folders in `LUCA_WORKBENCH_GUIDES` (colon separated)
2. `<project>/guides/`
3. `~/.luca/guides/`
4. `~/.luca/assistants/<name>/guides/` (Luca Desktop installs lucaArchitect's
   `onboarding.yml` here)
5. `<project>/assistants/<name>/guides/`

Any `*.yml` or `*.yaml`. A file that does not parse is left out; the error
is in the "no guide" message when you try to open it.

## Opening one

The guide is the assistant `guide:<id>`. In Luca Desktop:

- `:guide` opens `onboarding`; `:guide <id>` opens another.
- `Space n` lists every guide next to the project's assistants, as
  `guide:<id>` with "scripted · no model".
- Any address works too: `luca://<project>/chat/new?assistant=guide:<id>`.

## The file

```yaml
id: onboarding              # lowercase letters, digits, dashes
title: Welcome to Luca      # the chat's title and the card's kicker
description: One line for the assistants list.
start: welcome              # the first node
canvas: true                # draw cards beside the chat (default true)
standalone: false           # true: also runs on its canvas alone, with no chat

nodes:
  welcome:
    say: |                  # markdown, streamed into the chat
      Hi. Which one are you?
    card:                   # optional: what the canvas shows
      kicker: Welcome       #   defaults to the title
      title: Pick a tour    #   no title: the card shows `say`
      body: |               #   markdown-ish: paragraphs, "- " bullets,
        "1. " numbered steps, **bold**, `code`, fenced code blocks
    ask:
      prompt: Which one are you?
      choices:
        - label: I'm a developer
          match: [dev, code, engineer]   # words, or /regexes/
          next: dev-intro
          set: { track: dev }            # variables for {{track}}
        - label: I'm new to this
          next: new-intro
      free: { set: name, next: thanks }  # take any text that matches nothing
      otherwise: Sorry, I only know those two.
  dev-intro:
    say: Welcome, {{track}}. This is {{project}}.
    actions:                             # buttons that open tiles
      - label: Open the console
        open: console                    # a bare tool path, or luca://{{project}}/…
    canvas: |                            # your own JS in the canvas page
      stage.style.background = '#123'
    next: dev-more                       # go on in the same turn
  dev-more:
    say: That's the tour.
    end: true
```

Rules the host checks when it loads the file:

- `start` and every `next` must name a node.
- A node asks (`ask`), goes on (`next`), or ends (`end: true`). Exactly one.
- An `ask` has choices, free input, or both.

## Checks and branches

A guide can look at the machine and go different ways:

```yaml
  check:
    task: ai-check            # host code; sets variables
    say: "{{found}}"
    when:                     # first that holds wins, in the same turn
      - if: defaultProvider
        next: ready
      - if: "!aiReady"
        next: choose
    next: pick                # none held
  choose:
    ask:
      choices:
        - label: Install Claude Code
          if: "!claudeInstalled"   # hidden when it fails; the rest are renumbered
          next: claude
```

- `task` names code the host registers (`Guides.tasks`). A file cannot name
  a shell command. It runs before `say`, and what it returns becomes
  variables. A task that is missing or throws sets `taskError` and says so
  in the chat, so the guide can branch on it.
- `when` is checked after `say`. A node that branches shows no ask and no
  card; the next node draws. With no match the node asks, goes on or ends.
- `if` on a choice or an action shows it only when it holds.
- A condition is `name` (truthy), `!name`, `name=value` or `name!=value`.
  `false`, `0`, `''`, `"false"` and a missing name are falsy.

The tasks the workbench host has (`src/workbench/first-run.ts`):

- `ai-check`: `claudeInstalled`, `claudeLoggedIn`, `codexInstalled`,
  `codexLoggedIn`, `openaiKey`, `anthropicKey`, `endpointReady` and
  `endpointProvider` (a hosted endpoint from a config file, with a key),
  `serverRunning`,
  `serverTitle`, `lmstudioRunning`, `lmstudioApp`, `localReady`,
  `localTier` (`good`, `bare` or `none`: what local model this machine can
  run), `localModel`, `localSize`, `localText` (one paragraph, with the
  warning for `bare`), `memoryGB`,
  `defaultProvider` (what works today, or empty), `aiReady`, and `found`
  (a markdown list of all of it). Scans this Mac and the tailnet for model
  servers.
- `ai-use-best`: `ai-check`, then writes the best way in as `default:` in
  `~/.luca/model-providers.yml` (Claude Code, Codex, an OpenAI key, an
  Anthropic key, a running server, the local model). A server is added as
  a provider with a model it has. Sets `chosen` (empty when nothing works)
  and `chosenText`.
- `tailscale-check`: `tailscaleInstalled`, `tailscaleRunning`,
  `tailscaleState` (`missing`, `signed-out`, `stopped`, `running`),
  `tailscaleName` (this Mac's tailnet name while it is connected) and
  `tailscaleText` (one phrase, like `connected as mac.tail1.ts.net`). It
  never fails: a CLI that does not answer reads as not connected.

To run a command for the person, open a terminal tile with
`open: terminal/<id>?run=<name>`. Only names in
`TerminalContent.startCommands` run (`setup`, `claude`, `codex`,
`chat-model`, `chat-model-e4b`, `endpoint`, `tailscale`); add one there for a new command.

## A guide with no chat

`standalone: true` lets the guide run on its canvas alone. Open the canvas
`guide-<id>` (in Luca Desktop, `:canvas guide-<id>`): when the page links
and no chat draws on it, the host starts the guide there. The card's
buttons are the only input, so:

- every node the person must read stops with an `ask` (a "Continue" choice
  is enough). A node that only has `say` and `next` flashes by.
- give such nodes a `card`, since nobody sees the chat text.
- free text (`ask.free`) has no field on the card. Use choices.

The same guide still opens as a chat with `:guide <id>`.

## Scenes

`scene: <name>` on a node draws it with page code the host registers, in
place of the plain card. A file cannot carry a scene, only name one. The
host has one, `luca-welcome`: the website's bricks snap together once, then the
card's `body` is typed out (a blank line starts a paragraph), then the
`prompt` and the choices show as buttons. With a host that has no such
scene, the plain card is drawn.

## How answers match

A typed answer picks a choice by, in this order: its number (`1`, `2.`),
its exact label, a word in `match` (whole word, any case) or a `/regex/`,
else the choice whose label shares the most meaningful words with the text.
A tie or no match falls through to `free` if the node has it, else the
guide says `otherwise` (or that it is a script, not a model) and lists the
choices again.

Three words work anywhere: **back** (the last question), **start over**,
and **help** or **?** (the choices again). A button on the card sends its
label as if it had been typed, so the transcript reads the same either way.

## Variables

`{{name}}` in `say`, `card`, `prompt`, labels, `actions` and `canvas` code.
Set them with a choice's `set`, or with `free.set`. Always present:
`{{project}}` (the package name, else the folder name), `{{cwd}}`,
`{{guide}}` (the title). Unknown names stay as typed.

## The canvas

One canvas per guide, `guide-<id>`, opened beside the chat on the first
turn. The card is drawn with `keep: false`, so nothing piles up in the
canvas's saved code; when the page reloads, the host draws the current card
again. A node's own `canvas` code runs after its card, each time the card is
drawn. The card follows the app's theme through `__AL_HOST__.vars`.

Action buttons open tiles through the app's web bridge, which only opens
the page's own project's tiles. In a plain browser
the buttons do nothing.

## Trying it

`luca workbench` in the project, then with its port and token:

```sh
curl -s -X POST localhost:$PORT/chat/open -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"assistant":"guide:onboarding","conversationId":"new"}'
```

Set `LUCA_GUIDE_DELAY_MS=0` to stream without the typing pause (tests do).
