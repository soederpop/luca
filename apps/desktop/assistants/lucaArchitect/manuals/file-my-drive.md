---
title: File these Drive documents into the right folders
description: Luca reads a pile of documents and proposes a folder for each one, as a list. You say which moves you approve. Only those happen. It works first on a sample folder on this computer, with no account.
recipe: docs/examples/zero-shot-classifier.md
---

# File these Drive documents into the right folders

This manual builds a filing clerk. It looks at each document in a pile, picks the folder that fits, and says how sure it is. The result is a plan: a list of proposed moves. Nothing moves until you approve it.

It has seven pieces and five steps. Two steps start with a question for you.

The first four steps use a sample folder on this computer that stands in for Drive. They need no Google account. The last step connects Google Drive, and only if you say so.

Luca's Drive helper reads only. With real Drive the clerk gives you the plan with a link to each file, and you do the moves in Drive yourself. On the sample folder the clerk does the moves, and it can undo them.

The clerk runs a small model on this computer. The first time, Luca downloads it (about 2.5 GB). After that it needs no network.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| drive source | feature | 0,0 | 4 | Yours. Lists the files to sort. It has a `sample` mode and a `google` mode. |
| googleDrive | feature | 0,1 | 4 | Built in. Reads Google Drive. Only the last step uses it. |
| folder docs | file | 5,0 | 4 | One markdown file for each folder: its name and what belongs in it. |
| zeroshotClassifier | feature | 5,1 | 4 | Built in. Picks one of a list of options and gives a probability for each. |
| filing clerk | feature | 5,2 | 4 | Yours. Makes the plan, and carries out the moves you approve. |
| plan command | command | 5,3 | 2 | `luca file-plan`: proposes a folder for each file. It moves nothing. |
| apply command | command | 7,3 | 2 | `luca file-apply`: does the moves you name, and can undo them. |

## Step 1: Make a sample drive and a drive source

Everything after this step asks one piece for files: the drive source. Today it reads a folder on this computer. Later it reads Google Drive, and the clerk does not have to change.

- Adds: drive source

### Prompt

Make a sample folder that stands in for Drive, and a feature that reads it, in the current project. Read `luca scaffold feature --tutorial` first.

1. Make the folder `drive-sample/inbox/` with eight `.txt` files. Write three to six lines of realistic text in each one, so the content shows what kind of document it is:
   - `invoice-acme-march.txt`: an invoice with a number, an amount and a due date.
   - `receipt-hosting-2026-02.txt`: a payment receipt for web hosting.
   - `lease-agreement-signed.txt`: the first lines of a signed lease between two parties.
   - `nda-brightline.txt`: the first lines of a non-disclosure agreement.
   - `notes-kickoff-2026-03-02.txt`: notes of a project kickoff meeting, with attendees and action items.
   - `weekly-sync-notes.txt`: notes of a weekly team meeting.
   - `passport-renewal-checklist.txt`: a private checklist to renew a passport.
   - `misc-scan-0042.txt`: only the two lines `Scanned page.` and `Text not clear.` This one fits no folder on purpose.
2. Run `luca scaffold feature driveSource`, then edit `features/drive-source.ts`.
   - Options: `mode`, `'sample'` or `'google'`, default `'sample'`. `sampleRoot`, default `drive-sample`. `inbox`, default `inbox`.
   - `files()` returns a promise of a list of `{ id, name, text, link }`, in order of name. In `sample` mode it lists the files in `<sampleRoot>/<inbox>/`. `id` and `name` are the file name, `text` is the first 1000 characters of the file, and `link` is the path from the project folder.
   - `move(id, folder)` moves `<sampleRoot>/<inbox>/<id>` to `<sampleRoot>/<folder>/<id>` and makes the folder when it is missing. It refuses when the target file exists. It returns `{ from, to }` as paths from the project folder. `moveBack({ from, to })` does the opposite.
   - In `google` mode, `files()` and `move()` throw an error with the text `google mode is not connected yet`. The last step replaces this.
   - Do all file work with `container.feature('fs')` (read `luca describe fs` for the methods that list, read and move) and build paths with `container.paths`. Import nothing from `fs` or `path`.
   - Give the options and each method a zod description or a JSDoc block.

Check it with `luca eval` in a new process: make `container.feature('driveSource')`, call `files()`, and print the name of each file and the first 40 characters of its text. Do not call `move()` in this step.

### Done when

A new process gets eight files from `driveSource`, from `invoice-acme-march.txt` to `weekly-sync-notes.txt`, each with its text, and all eight are still in `drive-sample/inbox/`.

## Step 2: Describe the folders

A folder is a name and one line that says what belongs in it. The clerk reads these lines, so a clear line does more than a clever program. You can edit them at any time.

- Adds: folder docs

### Prompt

Write one markdown document for each target folder, in the `docs` folder of the current project, so a person can read and edit them and code can read them through `container.feature('contentDb')`. Read `luca describe contentDb` first.

1. Write these four files. Each one has an H1 with the folder's name and one paragraph with its meaning:
   - `docs/folders/invoices.md`: `# invoices`. Bills, invoices and payment receipts: a document that says an amount is owed or was paid.
   - `docs/folders/contracts.md`: `# contracts`. Agreements between two or more parties that someone signs: leases, non-disclosure agreements, terms of work.
   - `docs/folders/meeting-notes.md`: `# meeting-notes`. Notes written in or after a meeting: attendees, decisions, action items.
   - `docs/folders/personal.md`: `# personal`. Private papers that are not about work: identity documents, health, family, travel.
2. Do not write a `docs/models.ts` for these documents. A collection with no model for them works. If `docs/` already holds files from `luca bootstrap`, leave them where they are.

Check it with `luca eval` in a new process: load the collection through `container.feature('contentDb')` and print, for each document whose id starts with `folders/`, its title and its first paragraph.

### Done when

A new process reads four folder documents through `contentDb`: invoices, contracts, meeting-notes and personal, each with its meaning.

## Step 3: Propose a folder for each file

Now the clerk joins the three pieces: the files, the folder meanings and the classifier. Its only output is a plan. A file it is not sure about gets "needs a look" and not a guess.

- Adds: zeroshotClassifier, filing clerk, plan command
- Connects: drive source -> filing clerk (files); folder docs -> filing clerk (folders); filing clerk -> zeroshotClassifier (asks)

### Prompt

Add a feature that makes the filing plan, and a command that shows it. The project has a `driveSource` feature (`features/drive-source.ts`) and four folder documents in `docs/folders/`. Read them first. Read `luca describe zeroshotClassifier` and `luca describe contentDb`.

1. Run `luca scaffold feature filingClerk`, then edit `features/filing-clerk.ts`.
   - Options: `source`, `'sample'` or `'google'`, default `'sample'`. `floor`, default 0.7.
   - `folders()` reads the documents whose id starts with `folders/` through `container.feature('contentDb')` and returns `{ label, description }` for each: the title and the first paragraph.
   - It makes one `container.feature('zeroshotClassifier', { systemPrompt, availableOptions })`. `availableOptions` is the list from `folders()` plus one last option: `{ label: 'none', description: 'Fits no folder above: too short, unreadable, or about something else.' }`. The model must pick an option, and it is close to 100% sure even when no folder fits, so `floor` alone does not catch `misc-scan-0042.txt`. The `none` option does. The system prompt says: you file one person's documents; you get a file name and the start of its text; pick the folder whose meaning fits the content, and use the file name only as a hint. Do not list the folders in the system prompt. The classifier does that. Do not set a model.
   - `ready()` calls the classifier's `ensureReady()`.
   - `plan()` gets the files from `container.feature('driveSource', { mode: source })` and classifies each one with the classifier's `classify()`. The input is the file name, a new line, and the text. It writes `filing-plan.json` in the project folder: `{ source, madeAt, moves: [{ id, name, link, to, probability, sure }] }`. `sure` is true when `to` is not `none` and `probability` is at least `floor`. It returns the same object.
   - `plan()` moves nothing. It never calls `driveSource.move()`.
2. Run `luca scaffold command file-plan`, then edit the file it makes. The command is thin: it calls `filingClerk.ready()` and `filingClerk.plan()`.
   - It prints one line for each file: the name, an arrow, the folder, and the probability as a percent. A file that is not sure prints `needs a look` in place of the folder, with the two most likely folders and their percents.
   - It ends with a count, `7 of 8 files have a folder`, and the line `nothing moved. plan saved to filing-plan.json`.
   - `--source sample|google`, default `sample`.
   - `--json` prints the plan as one JSON object and nothing else.

`ensureReady()` downloads a model of about 2.5 GB the first time. Run it as a run and wait for it. Say in your report that the download happened if it did.

Run `luca file-plan` in a new process. The two invoice files belong in invoices, the lease and the NDA in contracts, the two notes files in meeting-notes, and the passport checklist in personal. If one of these seven gets another folder, make the meaning in the two folder documents sharper: say what tells the two apart. Change only the paragraph of a folder document. Do not change the sample files. Run the command again. Stop after three rounds. Put the final list in your report.

### Done when

`luca file-plan` lists all eight files, the seven clear files get the folder named above, `misc-scan-0042.txt` shows `needs a look`, `filing-plan.json` exists, and all eight files are still in `drive-sample/inbox/`. If a clear file still lands wrong after three rounds, the step is blocked: name the file and the two folders.

## Step 4: Approve the moves

This is your part. The plan is a proposal. A file moves only when you approve its line, and a file marked "needs a look" never moves by itself.

- Adds: apply command
- Connects: plan command -> apply command (your approval)

### You decide

Run `luca file-plan`, or open `filing-plan.json`, and read the list. Which moves do you approve? Say "all", or name the files (for example "the two invoices"), or "none". If you only want to see how it works, say "all": these are sample files, and the next command can undo the moves.

### Prompt

Add the moves to the `filingClerk` feature (`features/filing-clerk.ts`) and a command for them. Read the feature and `features/drive-source.ts` first.

1. Add `apply(ids)` to `filingClerk`. It reads `filing-plan.json` and does not classify again. For each id it gets, it calls `driveSource.move(id, to)`.
   - It moves only the ids it gets. An id that is not in the plan, a move that is not `sure`, and a file that is no longer in the inbox are not moved. Each one is returned with its reason.
   - A plan whose `source` is `google` is never applied. `apply()` then returns an error that says the Drive helper reads only and that the person does these moves in Drive.
   - It adds every move it did to `filing-log.json` as `{ at, id, from, to }`, with one shared `batch` id for the call.
   - It returns `{ moved: [{ id, from, to }], notMoved: [{ id, reason }] }`.
2. Add `undo()`. It reads the last batch in `filing-log.json`, moves each file back with `driveSource.moveBack()`, and takes that batch out of the log. It returns the files it moved back.
3. Run `luca scaffold command file-apply`, then edit the file it makes. The command is thin: it calls `filingClerk.apply()` or `filingClerk.undo()`.
   - `luca file-apply <name> [<name> ...]` applies the moves for those files.
   - `luca file-apply --all` applies every move in the plan that is `sure`.
   - `luca file-apply --undo` takes back the last apply.
   - With no name, no `--all` and no `--undo`, it prints the plan and the line `nothing moved`, and exits with code 1.
   - It prints one line for each move, `moved: <from> -> <to>`, and one line for each file it did not move, with the reason.
4. Now use the command with the person's answer to this step, and only that answer. "all" is `--all`. Named files are those names. "none" means: do not run an apply, and say so in your report. Do not move a file the person did not approve.

Check it in a new process: run `luca file-apply` with no arguments and see the exit code 1. After the person's apply, list `drive-sample/` and its folders. Then prove the undo on one file: run `luca file-apply --undo`, see that the files are back in `drive-sample/inbox/`, and run the person's apply again, so the folder ends in the state the person approved.

### Done when

Each file the person approved is in `drive-sample/<its folder>/`, every other file is still in `drive-sample/inbox/`, `misc-scan-0042.txt` did not move, and `filing-log.json` lists the moves.

## Step 5: Connect Google Drive

This is the only step that touches a real account. It swaps where the files come from. The Drive helper asks Google for read-only access, so the clerk cannot move, rename or delete anything in your Drive.

- Adds: googleDrive
- Connects: googleDrive -> drive source (files)

### You decide

Do you want to connect your Google Drive now? If yes, give the link to the Drive folder that holds the files to sort. The clerk then reads the names of those files, and the start of the text of Google Docs, on this computer. It moves nothing: you get a plan with a link to each file. If you are not sure, say "stay on the sample": the builder then writes the Drive code and does not read your Drive.

### Prompt

Make the `google` mode of the `driveSource` feature (`features/drive-source.ts`) real. Read `luca describe googleAuth` and `luca describe googleDrive` first. Change no other piece: `filingClerk` and the two commands stay as they are.

1. Add the option `driveFolderId` to `driveSource`. Its default comes from the file `drive-settings.json` in the project folder, `{ "driveFolderId": "" }`. The folder ID is the last part of a Drive folder link, after `/folders/`. When the person gave a link, write its ID there. When the person said to stay on the sample, write the file with an empty string.
2. In `google` mode, `files()` calls `container.feature('googleDrive').browse(driveFolderId)` and maps each entry of the result's `files` to `{ id, name, text, link }`. `link` is the file's `webViewLink`. Sub-folders are not in the list. For a Google Doc (`mimeType` is `application/vnd.google-apps.document`), `text` is the first 1000 characters that `exportFile(id, 'text/plain')` gives. For every other file, `text` is an empty string, so the clerk goes by the name. An empty `driveFolderId` is an error that says to put the folder's ID in `drive-settings.json`.
3. In `google` mode, `move()` throws an error with the text `The Drive helper reads only. Move this file in Drive yourself.` The built-in helper has no method that moves a file. Do not write one, and never ask for a scope that can write.
4. Add `ready()` to `driveSource`. In `sample` mode it returns `{ ok: true }`. In `google` mode it calls `container.feature('googleAuth').tryRestoreTokens()`. When that gives `false`, it returns `{ ok: false, reason }`, where `reason` is the sign-in text below. When it gives `true`, it returns `{ ok: true, email }` with the e-mail from the `googleAuth` state.
5. In `google` mode, `files()` calls `ready()` first and throws an error with `reason` when it is not ok. Make sure `luca file-plan --source google` prints that reason as plain text, with no stack trace, and exits with code 1.
6. The sign-in text says these three things, in this order:
   - Make a Google OAuth client and turn on the Google Drive API for it. The steps are in `.claude/skills/luca-framework/references/tutorials/16-google-features.md`.
   - Put `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in the file `.env` of this project.
   - Run `luca eval "await container.feature('googleAuth').authorize()"` one time and approve the read-only access in the browser.
7. Do not call `authorize()` yourself. It opens a browser and waits for the person.
8. The folder documents in `docs/folders/` are for the sample. Tell the person in your report to edit them, or add one, so they match the folders in their Drive.

Check it in a new process:

- `luca eval` that calls `container.feature('driveSource').files()` still lists the sample files that are in `drive-sample/inbox/`.
- `luca eval` that calls `container.feature('driveSource', { mode: 'google' }).ready()` and prints the result.
- When `ready()` is not ok, the step is blocked. Put the sign-in text in your report as the thing the person must do.
- When `ready()` is ok and the person gave a folder, run `luca file-plan --source google` one time. Put the number of files and the number that have a folder in your report, and not their names. Then run `luca file-apply --all` and see that it moves nothing and says why.
- When the person said to stay on the sample, do not run anything with `--source google` except `ready()`.

### Done when

The sample still works. `luca file-plan --source google` prints a plan for the person's Drive folder with a link for each file and moves nothing, or it prints the three sign-in steps and exits with code 1.
