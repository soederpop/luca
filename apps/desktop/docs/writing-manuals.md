# Writing a manual

A manual is an instruction booklet for one thing a person can build with
Luca. It shows the pieces loose, then each step puts one or two of them on
the model. An assistant holds the booklet and has `lucaArchitect` build each
step.

A manual is one markdown file. It must read well by itself: a person can
open it in the docs tile or on GitHub and follow it by hand.

## Where the file goes

`manuals/<id>.md`, in any of these, first one with the id wins:

1. folders in `LUCA_WORKBENCH_MANUALS` (separated by `:`)
2. `<project>/manuals`
3. `~/.luca/manuals`
4. `~/.luca/assistants/<name>/manuals`
5. `<project>/assistants/<name>/manuals`

The id is the file name: lowercase letters, digits and dashes. The manuals
that ship with Luca are in `apps/desktop/assistants/lucaArchitect/manuals/`.

## The shape

```markdown
---
title: Build a to-do API
description: One or two sentences. Shown on the first page.
recipe: docs/examples/full-stack-slice.md
---

# Build a to-do API

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| express server | server | 0,0 | 4 | Listens for HTTP requests. |
| todos endpoint | endpoint | 0,1 | 2 | Lists and adds to-dos. |
| rest client | client | 6,0 | 2 | Calls the API. |

## Step 1: Put the server down

One or two sentences under the picture.

- Adds: express server, todos endpoint
- Connects: rest client -> express server (HTTP)

### You decide

Only for a step that needs a choice from the reader first. What to ask,
and a suggestion they can take.

### Prompt

What lucaArchitect is asked to build. Markdown, as long as it needs.

### Done when

One sentence: how to know the step worked.
```

- **Pieces.** `Kind` picks the brick color: feature, client, server,
  command, endpoint, assistant, selector, file, other. `Slot` is `col,row`
  in the finished model, in cells; row 0 sits on the baseplate and rows go
  up. `Width` is in cells (2 when left out). Bricks in cells that touch
  look stacked. Two pieces cannot share a cell.
- **Steps.** A heading `## Step N: title` starts a page. Paragraphs are the
  caption. `Adds:` names the pieces the step puts on the model, by their
  name in the table. `Connects:` draws an arrow between two pieces that are
  on the model by then: `a -> b (label)`, more than one with `;`.
- **You decide.** A step with a `### You decide` section does not build
  until the reader has answered. The assistant asks it in the chat and
  passes the answer on; the architect gets it with this step and with every
  later one. Use it for what only the reader knows: names, categories,
  examples. Always give a suggestion, so "you pick" is an answer. Keep it
  to the steps that need it: a manual that asks on every page is a form.
- **Every piece is added by exactly one step.** A manual that breaks a rule
  does not load; `GET /manuals` lists it under `errors` with every problem.
- `architect:` in the frontmatter names another assistant to build the
  steps. The default is `lucaArchitect`.

## Writing the prompt

The prompt goes to `lucaArchitect` with the step's pieces, the pieces of the
earlier steps and the "done when" line added. Write what a careful builder
needs and nothing else.

- Name files, paths and exports exactly. The reader sees the result, not
  the prompt.
- One step, one change. A step that adds no piece is a sign that it belongs
  in the step before it.
- Say how to check the step. The architect ends its report with
  `RESULT: built` or `RESULT: blocked: <why>`; a blocked step stays the
  current one.
- Steps build on each other: the architect keeps one conversation for the
  whole manual, so step 3 can say "the server from step 1".

## Trying it

`:chat manual:<id>` in Luca Desktop opens the chat with the booklet beside
it. `GET /manuals` on the workbench host lists what loaded and what did not.
An edit to the file shows the next time the list is read or a step builds.
