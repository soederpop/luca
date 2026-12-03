---
title: An assistant that remembers
description: Build an assistant that knows your notes and keeps what you tell it from one chat to the next. You can list everything it remembers and take a memory out.
recipe: docs/tutorials/12-assistants.md
---

# An assistant that remembers

This manual builds an assistant with two kinds of knowledge. The first is your notes: files you wrote, which it reads. The second is its memory: facts you tell it in a chat, which it keeps for the next chat.

It has five pieces and four steps. One step starts with a question for you.

Your notes stay in the project folder. The memory is a database file on this computer. To search the memory, Luca needs an embedding model. If this computer has none, step 3 downloads one, once. The assistant's answers come from a language model, and which model that is, is your choice.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| notes | file | 0,0 | 4 | Your markdown notes, in the project's `docs/notes` folder. |
| contentDb | feature | 0,1 | 4 | Built in. Reads the notes as a collection: titles, sections, text. |
| aide | assistant | 0,2 | 4 | Yours. Answers from your notes and from what you told it, and says which one. |
| memory | feature | 5,0 | 4 | Built in. Keeps facts between chats in a database on this computer. |
| memories command | command | 5,1 | 4 | `luca memories`: lists what the aide remembers and takes a memory out. No model needed. |

## Step 1: Bring in your notes

The aide can only know the notes that are in the folder. This step puts your notes where Luca reads them and shows that it can see every one.

- Adds: notes, contentDb

### You decide

Which folder holds the notes you want the aide to know? Give its full path. If you only want to try this out, say "make a sample" and you get five short notes for a made-up person: projects, people, house, reading list, trip plan.

### Prompt

Put the person's notes in `docs/notes/` in the current project, so `container.feature('contentDb')` reads them. Read `luca describe contentDb` first.

1. If the person gave a folder path, copy every `.md` file from it into `docs/notes/`, keeping sub-folders. Copy only. Never move, change or delete a file in the person's folder. If the path does not exist or holds no `.md` file, the step is blocked: say so.
2. If the person said to make a sample, write five notes in `docs/notes/`: `projects.md`, `people.md`, `house.md`, `reading-list.md`, `trip-plan.md`. Each starts with an H1 title and has two or three `##` sections with concrete facts: names, dates, a street, a price, a book title. Put each fact in exactly one note, so a later answer has one right source. Do not put a birthday in any note. Step 3 needs a fact that the notes do not hold.
3. If `docs/` already holds files from `luca bootstrap`, leave them where they are.
4. Do not write a `docs/models.ts` for these notes. A collection with no model for them works.
5. Use `container.feature('fs')` and `container.paths` for the file work. Import nothing from `fs` or `path`.

Check it with `luca eval` in a new process: load the collection through `container.feature('contentDb')` and print how many documents are under `notes/`, and the id and title of each one.

### Done when

A new process lists every note the person brought in, by title.

## Step 2: Add the aide

Now a model reads your notes and answers in sentences. It has no memory yet: each chat starts from the notes and nothing else.

- Adds: aide
- Connects: contentDb -> aide (reads)

### Prompt

Make an assistant named `aide` that answers from the notes in `docs/notes/`. Read `luca scaffold assistant --tutorial` first, then run `luca scaffold assistant aide` and edit what it makes.

- In `assistants/aide/tools.ts`, give the assistant the tools of `container.feature('contentDb')` through the `use` export. Do not write search or read tools of your own.
- The system prompt in `assistants/aide/CORE.md` holds these rules, in plain words:
  1. You help one person. Their notes are in the collection. Search the notes, then read the note, before you answer from it.
  2. After each fact from a note, name the file in brackets, like `[notes/people.md]`.
  3. When you do not know, say `I do not know that yet.` Do not guess.
  4. Keep answers short: one to three sentences, then stop.
- Do not set a provider or a model in the assistant's files. It uses the default the person has.
- Leave `hooks.ts` and `voice.yml` as the scaffold made them.

Check it in a new process with one question whose answer is in exactly one note:

```
luca eval "await container.feature('assistantsManager').testAssistant({ name: 'aide', message: '<the question>' })"
```

Put the question, the reply and the list of tool calls in your report.

If no model answers on this computer, the step is blocked: say which provider Luca tried.

### Done when

In a new process, the aide answers a question from the notes with the right fact and the name of the right file.

## Step 3: Give it a memory

This is the step that changes what the aide is. With the memory feature, a fact you tell it today is there tomorrow, in a new chat.

- Adds: memory
- Connects: aide -> memory (remembers)

### Prompt

Give the `aide` assistant from step 2 the built-in memory feature. Read `luca describe memory` first.

1. In `assistants/aide/tools.ts`, add `container.feature('memory')` to the `use` export, beside `contentDb`. Pass no `namespace`: the feature gives an assistant its own, named after the assistant, so this one is `aide`. Do not write remember or recall tools of your own. The feature brings them, with its own guidance for the model.
2. Add these rules to `assistants/aide/CORE.md`, and keep the rules from step 2:
   - When the person tells you a fact about themselves, a preference or a decision, store it at once.
   - Look in your memory and in the notes before you say `I do not know that yet.`
   - After a fact from memory, write `[you told me]`. After a fact from a note, name the file as before.
   - Never store a password, a key or a card number. Say that you did not store it.
3. The memory needs embeddings. Do not set `embeddingProvider`: the feature picks one. If a call fails because no embedding model is ready, run `luca setup --local-embeddings` once. It downloads a model. Run it as a run and wait for it, then say in your report that the download happened.

Check it with two commands, each in its own new process. The second process has no chat history from the first. Only the memory joins them.

```
luca eval "await container.feature('assistantsManager').testAssistant({ name: 'aide', message: 'Remember this: my sister Imani has her birthday on 9 March.' })"
luca eval "await container.feature('assistantsManager').testAssistant({ name: 'aide', message: 'When is the birthday of my sister?' })"
```

The first reply must show a tool call to `remember`. The second reply must hold `9 March`. Put both replies and their tool calls in your report. Leave the birthday in the memory: step 4 uses it.

If the memory still cannot store or search after the setup, the step is blocked: put the exact error in your report.

### Done when

The aide is told a fact in one process, and a second, new process gets that fact back when it asks.

## Step 4: See and correct what it remembers

A memory you cannot read is a memory you cannot trust. The last piece lists every fact the aide keeps, and takes one out when it is wrong.

- Adds: memories command
- Connects: memories command -> memory (lists)

### Prompt

Scaffold a command with `luca scaffold command memories`, then edit the file it makes. It is thin: it uses `container.feature('memory', { namespace: 'aide' })` and imports nothing else. The namespace must be `aide`, or the command reads an empty set.

- `luca memories` prints every active memory, grouped by category: the id, the date it was made, and the text. Get the categories with `categories()` and the rows with `getAll(category, { limit: 200 })`. `getAll` gives back rows of every status. Print only rows whose `status` is `active`. The text of a row is its `document` field.
- With no active memory it prints `no memories` and exits with code 0.
- `--json` prints the active rows as one JSON array of `{ id, category, text, createdAt }` and nothing else.
- `luca memories forget <category> <id>` takes one memory out with `retract(category, id)`, then prints one line that names the id. A retracted memory is kept in the database for the record, and search does not return it. Do not use `delete`, `wipeCategory` or `wipeAll` anywhere in this command.
- `forget` with an id that does not exist prints one clear line and exits with code 1.

Check it in new processes:

1. `luca memories` shows the birthday from step 3.
2. `luca memories forget <its category> <its id>`, then `luca memories` again. The birthday is not in the list.
3. `luca memories --json` gives valid JSON.

Forget only the birthday that step 3 made. Take out no other memory.

### Done when

`luca memories` lists the fact from step 3 with an id, and after `luca memories forget` with that id the list no longer shows it.
