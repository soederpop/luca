---
title: Ask your documents
description: Point Luca at a folder of documents and ask it questions in plain words. Every answer names the file it came from. When the documents do not say, it tells you so.
recipe: docs/examples/semantic-search-content-db.md
---

# Ask your documents

This manual builds a librarian for one folder of documents. You ask a question, it reads the documents, and it answers with the name of the file each fact came from.

It has six pieces and four steps. One step starts with a question for you.

The documents stay in the folder you choose. Nothing in this manual sends them anywhere. The librarian's answers come from a language model, and which model that is, is your choice: one on this computer, or one you have a key for.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| documents | file | 0,0 | 4 | The markdown files you want to ask about, in the project's `docs` folder. |
| contentDb | feature | 0,1 | 4 | Built in. Reads the folder as a collection: titles, sections, text. |
| search index | other | 0,2 | 4 | Built from the documents. Finds the passages that match a question. |
| find command | command | 5,2 | 2 | `luca find-docs`: shows which documents match some words. No model needed. |
| librarian | assistant | 5,0 | 4 | Yours. Answers from the documents only and names its sources. |
| ask command | command | 5,1 | 4 | `luca ask`: one question in, one answer with sources out. |

## Step 1: Bring in your documents

The librarian can only know what is in the folder. This step puts your documents where Luca reads them and shows that it can see every one.

- Adds: documents, contentDb

### You decide

Which folder holds the documents you want to ask about? Give its full path. If you only want to try this out, say "make a sample" and you get five short documents for a made-up bicycle repair shop: opening hours, price list, returns policy, staff contacts, supplier notes.

### Prompt

Put the person's documents in the `docs` folder of the current project, so `container.feature('contentDb')` reads them. Read `luca describe contentDb` first.

1. If the person gave a folder path, copy every `.md` file from it into `docs/`, keeping sub-folders. Copy only. Never move, change or delete a file in the person's folder. If the path does not exist or holds no `.md` file, the step is blocked: say so.
2. If the person said to make a sample, write five documents in `docs/shop/`: `opening-hours.md`, `price-list.md`, `returns-policy.md`, `staff-contacts.md`, `supplier-notes.md`. Each starts with an H1 title and has two or three `##` sections with concrete facts: real-looking times, prices, names, a number of days. Put each fact in exactly one document, so a later answer has one right source.
3. If `docs/` already holds files from `luca bootstrap`, leave them where they are.
4. Do not write a `docs/models.ts` for these documents. A collection with no model for them works.

Check it with `luca eval` in a new process: load the collection through `container.feature('contentDb')` and print how many documents it holds, and the id and title of each one.

### Done when

A new process lists every document the person brought in, by title.

## Step 2: Make the documents searchable

Before anything answers a question, something has to find the right passage. This step builds the index and gives you a command that shows what it finds.

- Adds: search index, find command
- Connects: contentDb -> search index (text)

### Prompt

Build the search index for the collection and add a command that searches it. Read the search methods in `luca describe contentDb` first, and `luca describe semanticSearch` if you need more.

1. Build the index with the method contentDb gives for it. Do not write an index of your own.
2. Find out which kind of search works on this computer. Keyword search needs nothing. Search by meaning needs an embedding provider. Do not install or download one. Say in your report which kind works.
3. Scaffold a command with `luca scaffold command find-docs`, then edit the file it makes. `luca find-docs <words>` prints the five best matches, one per line: the document id, the title, and a snippet of at most 100 characters. `--json` prints the matches as one JSON array and nothing else. With no match it prints `no match` and exits with code 0.
4. The command is thin. It uses `container.feature('contentDb')` and imports nothing from `fs` or `path`.

Check it in a new process: pick a phrase that is in exactly one document and run `luca find-docs` with it, then run it with words that are in no document.

### Done when

`luca find-docs` with a phrase from one document shows that document first, and words that are in no document give `no match`.

## Step 3: Add the librarian

Now a model reads what the search finds and answers in sentences. The rules you give it matter more than the model: answer from the documents, name the file, and say so when the documents do not say.

- Adds: librarian
- Connects: contentDb -> librarian (reads)

### Prompt

Make an assistant named `librarian` that answers questions from the collection. Read `luca scaffold assistant --tutorial` first, then run `luca scaffold assistant librarian` and edit what it makes.

- Give the assistant the tools of `container.feature('contentDb')` through the assistant's `use` export. Do not write search or read tools of your own.
- The system prompt in `CORE.md` holds these rules, in plain words:
  1. Answer only from the documents. Search first, then read the document before you answer from it.
  2. After each fact, name the file it came from in brackets, like `[shop/price-list.md]`.
  3. When the documents do not hold the answer, say `The documents do not say.` Do not guess and do not use what you know from elsewhere.
  4. Keep answers short: one to three sentences, then stop.
- Do not set a model in the assistant's files. It uses the default the person has.

Check it in a new process with two questions, each sent with `luca prompt librarian <file>` or the way the tutorial shows: one whose answer is in exactly one document, and one whose answer is in no document. Put both questions and both answers in your report.

If no model answers on this computer, the step is blocked: say which provider Luca tried.

### Done when

The librarian answers the first question with the right fact and the name of the right file, and answers the second with "The documents do not say."

## Step 4: Ask from the command line

The last piece is the one you use every day: one question in, one answer out.

- Adds: ask command
- Connects: ask command -> librarian (question)

### Prompt

Scaffold a command with `luca scaffold command ask`, then edit the file it makes. It is thin: it starts the `librarian` assistant and asks it one question.

- `luca ask "<question>"` prints the answer, then an empty line, then `Sources:` and one line for each file the answer names. When the answer names no file, it prints `Sources: none`.
- `--json` prints `{ "question", "answer", "sources" }` as one JSON object and nothing else.
- With no question it prints one line of usage and exits with code 1.
- It changes no file. It only reads.

Read the documents and pick two questions: one whose answer is in exactly one document, and one whose answer is in no document. Run `luca ask` with each, plain and with `--json`.

### Done when

`luca ask` gives the right answer with its source for the first question, `Sources: none` for the second, and `--json` gives valid JSON.
