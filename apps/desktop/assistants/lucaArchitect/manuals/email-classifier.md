---
title: Build an e-mail classifier
description: Sort e-mail into buckets you name, on this computer, with no account and no key. You decide the buckets and give a few examples. The examples become the test that proves it works.
recipe: docs/examples/zero-shot-classifier.md
---

# Build an e-mail classifier

This manual builds a sorter for e-mail. You name the buckets, you give a few example e-mails for each, and the sorter puts new mail in the right one. It also says how sure it is, so mail it is not sure about goes to you.

It has seven pieces and five steps. Two steps start with a question for you.

The sorter runs a small model on this computer. The first time, Luca downloads it (about 2.5 GB). After that it needs no network.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| bucket model | file | 0,0 | 4 | Tells Luca what a bucket document holds: a name, a meaning, examples. |
| bucket docs | file | 0,1 | 4 | One markdown file for each bucket. You can read and edit them. |
| examples | file | 0,2 | 4 | A few real e-mails under each bucket. They are the test. |
| zeroshotClassifier | feature | 5,0 | 4 | Built in. Picks one of a list of options and gives a probability for each. |
| mail sorter | feature | 5,1 | 4 | Yours. Reads the buckets, asks the classifier, and says where an e-mail goes. |
| check command | command | 5,2 | 2 | `luca check-buckets`: runs every example and shows the ones that land wrong. |
| sort command | command | 7,2 | 2 | `luca sort-mail`: sorts an e-mail file, or a folder of them. |

## Step 1: Name your buckets

A bucket is a place mail can go. Each one gets a short name and one line that says what belongs in it. Three to six buckets work best.

- Adds: bucket model, bucket docs

### You decide

Which buckets do you want, and what does each one mean in one line? If you are not sure, start with these four: **act today** (someone waits on me, or there is a deadline), **bills** (invoices, receipts, payment problems), **people** (a person wrote to me and wants a reply), **noise** (newsletters, ads, automatic notices).

### Prompt

Set up the buckets as contentbase documents in the current project, so a person can read and edit them and code can query them. Load the `contentbase-models` skill first.

1. In `docs/models.ts`, define a model named `Bucket` with the prefix `buckets`. If the file exists, add to it and keep what is there. The document title (the H1) is the bucket's label. The first paragraph under the title is its meaning. Give the model a section named `examples` for a heading `Examples`, which extracts each list item as a string. The section may be empty for now.
2. Make one file per bucket the person decided, `docs/buckets/<kebab-name>.md`: the H1 is the label as the person wrote it, in lower case, then one paragraph with the meaning in their words. Add an empty `## Examples` heading.
3. Use only the buckets the person named. Do not add one of your own.

Check it with `luca eval` in a new process: load the collection through `container.feature('contentDb')` and print each bucket's label and meaning.

### Done when

A query of the `Bucket` model in a new process gives back every bucket the person named, with its meaning.

## Step 2: Give each bucket a few examples

Examples do two jobs. They show what you mean better than a definition does, and later they are the test: every example must land in its own bucket.

- Adds: examples

### You decide

For each bucket, two or three example e-mails: a subject line and a sentence or two of the body is enough. Paste real ones if you can, and say which bucket each belongs to. If you have none at hand, say "make some up" and you get realistic ones to look over.

### Prompt

Put the person's examples in the bucket documents from step 1.

1. Under the `## Examples` heading of each `docs/buckets/<name>.md`, add one list item per example for that bucket. One example is one list item on one line: `Subject: ... | <the body text>`. Keep the person's words. Remove nothing but line breaks.
2. If the person said to make some up, write three realistic examples per bucket. Make at least one of them hard: an e-mail that could seem to belong in another bucket. List in your report every example you wrote, so the person can correct them.
3. If an example names a bucket that does not exist, do not make that bucket. Say so in the report.

Check it with `luca eval` in a new process: print, for each bucket, how many examples the model's `examples` section gives back.

### Done when

Every bucket has at least two examples, and the `Bucket` model gives them back as a list.

## Step 3: Wire the classifier to your buckets

The classifier is built in. It needs only the list of buckets and what each means, and your documents already hold that. The mail sorter is the small piece that joins the two.

- Adds: zeroshotClassifier, mail sorter
- Connects: bucket docs -> mail sorter (buckets)

### Prompt

Scaffold a feature named `mailSorter` in the current project with `luca scaffold feature mailSorter`, then edit the file it makes. Read `luca describe zeroshotClassifier` first.

- `buckets()` reads the `Bucket` documents through `container.feature('contentDb')` and returns `{ label, description, examples }` for each.
- It makes one `container.feature('zeroshotClassifier', { systemPrompt, availableOptions })`. `availableOptions` is each bucket as `{ label, description }`. The system prompt says: you sort one person's incoming e-mail; judge what the sender needs from them, not the tone; when an e-mail fits two buckets, pick the one that needs action first. Do not list the buckets in the system prompt. The classifier does that.
- `sort(text)` returns `{ bucket, probability, sure, probabilities }`. `sure` is true when `probability` is at least `this.options.floor`, an option with the default 0.8.
- `ready()` calls the classifier's `ensureReady()`.
- Give the options, the state and each method a zod description or a JSDoc block, so `luca describe mailSorter` reads well.
- Do not put the examples in the prompt. They are the test in the next step.

`ensureReady()` downloads a model of about 2.5 GB the first time. Run it as a run and wait for it; say in your report that the download happened if it did.

Check it in a new process: `luca describe mailSorter`, then `luca eval` that sorts one short made-up e-mail and prints the result.

### Done when

`luca describe mailSorter` shows the feature, and one e-mail comes back with a bucket and a probability.

## Step 4: Prove it on your examples

Now the examples earn their place. Each one goes through the sorter. One that lands in the wrong bucket shows that two meanings overlap, and the fix is a clearer meaning, not more code.

- Adds: check command
- Connects: examples -> check command (the test)

### Prompt

Scaffold a command named `check-buckets` with `luca scaffold command check-buckets`, then edit it. It is thin: it uses the `mailSorter` feature and imports nothing else.

- It sorts every example of every bucket and prints one line each: a mark for right or wrong, the bucket it belongs to, the bucket it got, the probability as a percent, and the first 60 characters of the example.
- It ends with a count, `11 of 12 right`, and lists the examples that were right but not sure (under the floor).
- It exits with code 1 when an example lands in the wrong bucket.

Run `luca check-buckets`. If examples land wrong, read which two buckets they fall between and make the meaning in those bucket documents sharper: say what tells the two apart. Change at most the first paragraph of a bucket document. Never change, move or delete an example to make the count look better. Run the command again. Stop after three rounds.

Put the final table in your report, and every meaning you changed, old and new.

### Done when

`luca check-buckets` exits with code 0. If it cannot after three rounds, the step is blocked: name the examples that still land wrong, so the person can decide whether a bucket is missing.

## Step 5: Sort real mail

The last piece is the one you use. It takes an e-mail as a file, sorts it, and is honest when it is not sure.

- Adds: sort command

### Prompt

Scaffold a command named `sort-mail` with `luca scaffold command sort-mail`, then edit it. It is thin: it uses the `mailSorter` feature.

- `luca sort-mail <path>` takes a file or a folder. A folder means every `.eml` and `.txt` file in it.
- For an `.eml` file, sort the `Subject:` line and the plain text body. Leave the other headers out. For a `.txt` file, sort the whole text.
- It prints one line per file: the file name, the bucket, the probability as a percent. A result under the floor prints `needs a look` in place of the bucket, with the two most likely buckets and their percents.
- `--json` prints the results as one JSON array and nothing else.
- It moves, deletes and sends nothing. It only reads.

Make a folder `inbox-sample/` with four `.txt` e-mails you write for this test: one clear case for each of three buckets, and one that sits between two buckets on purpose. Run `luca sort-mail inbox-sample` and `luca sort-mail inbox-sample --json`.

### Done when

`luca sort-mail inbox-sample` prints a bucket for the clear e-mails and `needs a look` or a lower percent for the one in between, and `--json` gives valid JSON.
