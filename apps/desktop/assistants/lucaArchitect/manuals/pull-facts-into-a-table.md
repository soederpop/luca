---
title: Pull facts into a table
description: Point Luca at a folder of letters or notes and get one table of the names, dates and amounts in them. Each row names the file and the line it came from. A few rows you mark by hand show how right the table is.
recipe: docs/examples/data-pipeline-fs-grep-sqlite.md
---

# Pull facts into a table

This manual builds a reader for one folder of text files. It finds the facts you ask for, such as names, dates and amounts, and puts them in one table. Each row says which file and which line the fact came from.

It has seven pieces and five steps. Two steps start with a question for you.

The first four steps need no model, no account and no network. They find dates and amounts with rules. Rules do not find names well, and the check in step 4 shows you that in numbers. Step 5 adds a language model that reads each file, and the same check shows the difference. Which model that is, is your choice: one on this computer, or one you have a key for.

The files stay on this computer. In step 5, the text of each file goes to the model you use.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| letters | file | 0,0 | 4 | The text files you want facts from, in the project's `letters` folder. |
| marked rows | file | 0,1 | 4 | `answers.json`: the facts in three files, marked by hand. They are the test. |
| fact finder | feature | 5,0 | 4 | Yours. Reads one file and gives back the facts in it, each with its line. |
| model reader | feature | 5,1 | 4 | Built in. Asks your default model and gets the answer back as data, not prose. |
| facts table | other | 5,2 | 4 | A sqlite table in `data/facts.sqlite`: one row for each fact. |
| pull command | command | 10,0 | 2 | `luca pull-facts`: reads every file and fills the table. |
| check command | command | 10,1 | 2 | `luca check-facts`: compares the table with the marked rows. |

## Step 1: Bring in the files and name the facts

The reader can only find what you ask for. This step puts the files in one folder and writes down the kinds of fact you want.

- Adds: letters

### You decide

Two things. Which folder holds the files, as a full path? And which kinds of fact do you want from them, with one line on what each kind means? If you only want to try this out, say "make a sample": you get six short letters from a made-up accounting office, and three kinds of fact: **person** (the full name of a human being), **date** (a calendar date), **amount** (a sum of money).

### Prompt

Put the person's files in the folder `letters/` of the current project and write down the kinds of fact they want. Use `container.feature('fs')` and `container.paths` for every file operation.

1. If the person gave a folder path, copy every `.txt` and `.md` file from it into `letters/`, keeping sub-folders. Copy only. Never move, change or delete a file in the person's folder. If the path does not exist or holds no `.txt` or `.md` file, the step is blocked: say so.
2. If the person said to make a sample, write six files `letters/letter-1.txt` to `letters/letter-6.txt`. Each is a letter of four to eight lines from or to a made-up accounting office. Each holds one or two full names of people, one or two dates and one amount of money. Write the dates in more than one form (`14 March 2025`, `March 20, 2025`, `2025-04-02`). Write the amounts with a currency sign. Make one letter hard: it names a company that sounds like a person, such as `Berg & Sons`.
3. Write `facts.config.json` in the project root: `{ "folder": "letters", "kinds": [{ "name": "...", "meaning": "..." }] }`. A kind's `name` is one lowercase word. Use only the kinds the person named. For the sample, the kinds are `person`, `date` and `amount` with the meanings above.

Check it with `luca eval` in a new process: read `facts.config.json`, print the kinds, and print how many files `letters/` holds and the name of each one.

### Done when

A new process prints the kinds of fact the person named and lists every file in `letters/`.

## Step 2: Find facts with rules

Some facts have a shape. A date looks like a date, and an amount has a currency sign. Luca has a helper that knows these shapes. It needs no model, so it is fast and gives the same answer each time.

- Adds: fact finder
- Connects: letters -> fact finder (text)

### Prompt

Scaffold a feature with `luca scaffold feature factFinder`, then edit the file it makes, `features/fact-finder.ts`. Read `luca describe nlp` and `luca describe grep` first.

- `kinds()` reads `facts.config.json` and returns the kinds.
- `find(file)` takes a path inside `letters/` and returns `{ facts, dropped }`. A fact is `{ file, line, kind, value, foundBy }`.
- In this step, facts come from `container.feature('nlp').analyze(text).entities`. Each entity has a `value` and a `type`. In a test on a short letter, `analyze()` gave `DATE` and `MONEY` entities and gave no entity for a person's name. Run it on one of the files and look at the types before you write the mapping.
- Map an entity type to a kind only when they mean the same thing: `DATE` to a kind for dates, `MONEY` to a kind for amounts of money. A kind with no matching entity type gets no facts in this step. That is correct. Do not write rules of your own for names.
- `value` is the text as the file has it. Do not reformat a date or an amount.
- Find the line of each fact with `container.feature('grep').search({ pattern: value, path: <the file>, fixedStrings: true })`. Each match has a `line`. When there is no match, put the fact in `dropped` and not in `facts`: a fact that is not in the text is not a fact.
- One fact for each kind, value and line. No duplicates.
- `foundBy` is `'rules'` for every fact in this step.
- Give the options, the state and each method a zod description or a JSDoc block, so `luca describe factFinder` reads well.

Check it in a new process: `luca describe factFinder`, then `luca eval` that runs `find` on one file and prints the facts.

### Done when

`luca describe factFinder` shows the feature, and `find` on one file gives back its dates and amounts, each with the right line number.

## Step 3: Put the facts in a table

Facts in a table can be sorted, counted and searched. The table is a file on this computer, and one command fills it.

- Adds: facts table, pull command
- Connects: fact finder -> facts table (rows)

### Prompt

Scaffold a command with `luca scaffold command pull-facts`, then edit the file it makes. It is thin: it uses the `factFinder` feature and `container.feature('sqlite')`, and imports nothing from `fs` or `path`. Read `luca describe sqlite` and `docs/examples/data-pipeline-fs-grep-sqlite.md` in the luca-framework skill's examples first.

- The database is `data/facts.sqlite`, opened with `container.feature('sqlite', { path: container.paths.resolve('data', 'facts.sqlite') })`. Make the `data` folder first if it is missing.
- The table is `facts`, with the columns `id`, `file`, `line`, `kind`, `value`, `found_by`. Create it when it does not exist.
- `luca pull-facts` runs `find` on every `.txt` and `.md` file in the folder that `facts.config.json` names. It then replaces all rows of the table with the new facts, so a second run gives the same table and not a double one.
- It prints one line for each file: the file name and the number of facts. It ends with one line for each kind and its count, and the number of dropped facts.
- `luca pull-facts --show` fills nothing. It prints the table as it is, ordered by file and line: file, line, kind, value.
- `--json` with `--show` prints the rows as one JSON array and nothing else.

Check it in a new process: run `luca pull-facts` two times, then `luca pull-facts --show`. Then count the rows with `luca eval` and the sqlite feature's `query`.

### Done when

`luca pull-facts --show` prints one row for each fact with its file and line, and the row count is the same after a second `luca pull-facts`.

## Step 4: Check the table against rows you mark

A table that looks right is not proof. Here you mark the facts in three files by hand, and a command compares them with the table. Expect a good score for dates and amounts and a bad one for names. The next step is for the names.

- Adds: marked rows, check command
- Connects: marked rows -> check command (the test)

### You decide

Open three of the files. For each one, say every fact in it that you want in the table: the kind and the exact words. If you used the sample, or you want a first version to correct, say "mark them for me": the builder reads three files itself and you look over what it marked.

### Prompt

Write the person's marked rows down, then add a command that compares them with the table.

1. Write `answers.json` in the project root: an array of `{ "file", "kind", "value" }`. `file` is the path as the `facts` table has it. `value` is the words as the file has them.
2. If the person said to mark them, pick three files, read each one with `container.feature('fs')`, and mark every fact of every kind in `facts.config.json` yourself. Do not look at the `facts` table or run the fact finder while you mark: the marks must come from reading. List every mark in your report so the person can correct them.
3. If a mark names a file that is not in `letters/`, or a kind that is not in `facts.config.json`, do not write it. Say so in the report.
4. Scaffold a command with `luca scaffold command check-facts`, then edit it. It is thin: it reads `answers.json` and the `facts` table.
5. `luca check-facts` looks only at the files that `answers.json` names. Two values are the same when they match after trimming spaces and ignoring upper and lower case. For each kind it prints one line: `date: 5 of 5 found, 0 extra`. "Found" counts marked facts that are in the table. "Extra" counts table rows for those files that are not marked.
6. Under the score lines it lists each missed fact and each extra row: file, kind, value.
7. It exits with code 0 when it could compare. It exits with code 1 when `answers.json` is missing or empty, or when the table has no row at all. A low score is not an error.

Run `luca check-facts` in a new process and put its output in your report. Do not change the fact finder or the marks to make the score better.

### Done when

`luca check-facts` prints one score line for each kind and lists every missed and every extra fact for the three marked files.

## Step 5: Add a model for what rules miss

A name has no fixed shape, so a rule cannot find it. A language model can, because it reads the sentence. Here the model must answer in a fixed shape, and each answer must be in the text, or it is dropped.

- Adds: model reader
- Connects: model reader -> fact finder (facts)

### Prompt

Add a second source of facts to `features/fact-finder.ts`: a language model. Read `docs/examples/structured-output-with-assistants.md` in the luca-framework skill's examples and `luca describe conversation` first.

- Make the conversation with `container.feature('conversation', { history: [{ role: 'system', content: <the rules> }] })`. Do not set a model or a provider. It uses the default the person has.
- The rules say: you pull facts out of one document; return only facts that the document states; copy each value exactly as the document writes it; return no fact when you are not sure. Then list each kind from `facts.config.json` with its meaning.
- Ask one time for each file, with the file's text, and pass a zod schema as the `schema` option of `ask()`: an object with `facts`, an array of `{ kind, value }`, where `kind` is an enum of the kind names. Give the schema a short name with `.describe()`.
- Some providers do not hold the model to the schema, and `ask()` then throws a JSON parse error. Catch that. Ask again with no `schema` option and with one more instruction: answer with one JSON object and nothing else. Take the first JSON object out of the reply and check it with the same zod schema. If that fails too, the file gets no facts from the model, and `find` says so in a `problems` list it returns.
- Every fact from the model goes through the same `grep` line check as in step 2. A value that is not in the file goes to `dropped`.
- Merge the two sources. `foundBy` is `'rules'`, `'model'` or `'both'`.
- An option `useModel`, default true, turns the model off. `luca pull-facts --no-model` passes it as false.

Run `luca pull-facts`, then `luca check-facts`, in a new process. Put the score lines from before and after this step in your report, side by side. Do not change `answers.json`.

If no model answers on this computer, the step is blocked: say which provider Luca tried (`luca describe modelProviders` says how it picks one), and say that `luca pull-facts --no-model` still fills the table from rules.

### Done when

`luca pull-facts --show` has rows with `found_by` of `model` or `both`, and `luca check-facts` finds more of the marked names than it did in step 4.
