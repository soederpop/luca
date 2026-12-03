---
title: Summarize my unread e-mail each morning
description: A short digest of your unread mail, written to a file at the time you choose. It works first on six sample e-mails with no account. Gmail is the last step, and it only reads.
recipe: docs/examples/daemon-command.md
---

# Summarize my unread e-mail each morning

This manual builds a morning digest. It reads your unread mail, asks a language model for a short summary, and writes the summary to a file. A schedule runs it at the time you choose.

It has seven pieces and five steps. Two steps start with a question for you.

The first four steps use six sample e-mails in a folder. They need no Google account. The last step connects Gmail, and only if you say so. The Gmail helper reads mail. It cannot send, delete or change anything.

The summary comes from a language model. Which model that is, is your choice: one on this computer, or one you have a key for. In the last step your real mail goes to that model.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| sample inbox | file | 0,0 | 4 | Six `.eml` files in `mail-sample/`. Four are unread. |
| mail source | feature | 0,1 | 4 | Yours. Gives back the unread mail. It has a `sample` mode and a `google` mode. |
| googleMail | feature | 0,2 | 4 | Built in. Reads Gmail. Only the last step uses it. |
| digest writer | assistant | 5,0 | 4 | Yours. Turns a list of e-mails into a short digest. |
| mail digest | feature | 5,1 | 4 | Yours. Gets the unread mail, asks the writer, saves the digest. |
| digest command | command | 5,2 | 2 | `luca mail-digest`: makes the digest now. |
| scheduler | feature | 7,2 | 2 | Built in. Runs the digest at a set time each day. |

## Step 1: Make a sample inbox and a mail source

Everything after this step asks one piece for mail: the mail source. Today it reads a folder of sample files. Later it reads Gmail, and nothing else has to change.

- Adds: sample inbox, mail source

### Prompt

Make a sample inbox and a feature that reads it, in the current project. Read `luca scaffold feature --tutorial` first.

1. Make the folder `mail-sample/` with six files. Each file is a plain `.eml` text file: the header lines `From:`, `To:`, `Subject:`, `Date:` and `X-Unread:`, then an empty line, then a body of two to four sentences. `X-Unread:` is `yes` or `no`. Use these senders and subjects, and write the bodies yourself:
   - `01-landlord.eml`: from `Marta Ruiz <marta@ruiz-property.example>`, subject `Boiler inspection on Thursday`, unread. She asks for a confirmation of 10:00 on Thursday.
   - `02-school.eml`: from `Elm Street School <office@elmstreet.example>`, subject `Permission slip due Friday`, unread.
   - `03-newsletter.eml`: from `The Weekly Spoke <news@weeklyspoke.example>`, subject `Five rides for spring`, unread. It asks for nothing.
   - `04-dentist.eml`: from `Northside Dental <billing@northsidedental.example>`, subject `Invoice 2210`, unread. The amount is 84.00 and it is due on 20 March.
   - `05-old-thread.eml`: from `Dev Patel <dev@patel.example>`, subject `Re: Saturday`, read.
   - `06-receipt.eml`: from `Corner Books <orders@cornerbooks.example>`, subject `Your receipt`, read.
2. Run `luca scaffold feature mailSource`, then edit `features/mail-source.ts`.
   - Options: `mode`, `'sample'` or `'google'`, default `'sample'`. `sampleFolder`, default `mail-sample`. `limit`, default 25.
   - `unread()` returns a promise of a list of `{ id, from, subject, date, body }`, oldest first. In `sample` mode, `id` is the file name, and only files with `X-Unread: yes` come back.
   - In `google` mode, `unread()` throws an error with the text `google mode is not connected yet`. The last step replaces this.
   - Read files with `container.feature('fs')` and build paths with `container.paths`. Import nothing from `fs` or `path`.
   - Give the options and the method a zod description or a JSDoc block.

Check it with `luca eval` in a new process: make `container.feature('mailSource')`, call `unread()`, and print the sender and subject of each e-mail.

### Done when

A new process gets four e-mails from `mailSource`: Marta Ruiz, Elm Street School, The Weekly Spoke and Northside Dental. Dev Patel and Corner Books are not in the list.

## Step 2: Add the digest writer

The writer is a language model with a few firm rules. The rules keep the digest short and stop it from making things up.

- Adds: digest writer

### Prompt

Make an assistant named `digestWriter`. Read `luca scaffold assistant --tutorial` first, then run `luca scaffold assistant digestWriter` and edit what it makes.

- The assistant needs no tools. Remove the example tool from `tools.ts` and leave `use` empty.
- The system prompt in `assistants/digestWriter/CORE.md` holds these rules, in plain words:
  1. You get a list of e-mails. Write a digest of them and nothing else.
  2. The digest has two headings: `## Needs you` and `## For information`. An e-mail that asks the person to do, confirm, pay or answer something goes under the first. All others go under the second.
  3. Each e-mail is one line: the sender's name, then what the e-mail says or asks, in at most 20 words. Keep dates, times and amounts exactly as the e-mail gives them.
  4. Use only what the e-mails say. Do not guess, and do not add advice.
  5. Leave a heading out when no e-mail belongs under it.
- Do not set a model or a provider in the assistant's files. It uses the default the person has.

Check it in a new process. Write a prompt file `mail-sample/check-prompt.md` that holds the text of `01-landlord.eml` and `03-newsletter.eml`, and send it with `luca prompt digestWriter mail-sample/check-prompt.md`. Put the answer in your report.

If no model answers on this computer, the step is blocked: say which provider Luca tried.

### Done when

The answer puts Marta Ruiz under `Needs you` with `10:00` and `Thursday` in the line, and The Weekly Spoke under `For information`.

## Step 3: Make the digest from the command line

Now the pieces join. One feature gets the mail, asks the writer and saves the result. The command is the thin part that you type.

- Adds: mail digest, digest command
- Connects: mail source -> mail digest (unread mail); mail digest -> digest writer (asks)

### Prompt

Add a feature that makes the digest, and a command that calls it. The project has a `mailSource` feature (`features/mail-source.ts`) and a `digestWriter` assistant (`assistants/digestWriter/`). Read both first. Read `luca describe assistantsManager` and `luca describe assistant.ask` to see how code gets an assistant and asks it a question.

1. Run `luca scaffold feature mailDigest`, then edit `features/mail-digest.ts`.
   - `run({ source })` gets the unread mail from `container.feature('mailSource', { mode: source })`. `source` is `'sample'` or `'google'`, default `'sample'`.
   - With no unread mail, it does not call the model. The digest is the one line `No unread mail.`
   - With unread mail, it builds one message that holds every e-mail (sender, subject, date, body) and asks the `digestWriter` assistant once. Each run starts with an empty conversation: leave the assistant's history mode at its default.
   - It writes the digest to `digests/<YYYY-MM-DD>.md`, with today's date in local time. The file starts with `# Mail digest, <date>` and a line `<n> unread e-mails`. A second run on the same day replaces the file.
   - It returns `{ file, count, digest }`.
   - It sends, deletes and marks nothing. It only reads mail and writes the digest file.
2. Run `luca scaffold command mail-digest`, then edit the file it makes. The command is thin: it calls `mailDigest.run()` and prints the digest, then one line `digest written: <file>`.
   - `--source sample|google`, default `sample`.
   - `--json` prints `{ "file", "count", "digest" }` as one JSON object and nothing else.

Check it in a new process: run `luca mail-digest`, then `luca mail-digest --json`, then read the file in `digests/`.

If no model answers on this computer, the step is blocked: say which provider Luca tried.

### Done when

`luca mail-digest` writes `digests/<today>.md`. The file says `4 unread e-mails` and names Marta Ruiz, Elm Street School, The Weekly Spoke and Northside Dental. It does not name Dev Patel or Corner Books. `--json` gives valid JSON.

## Step 4: Run it each morning

A schedule is a time and a job. The built-in scheduler holds both. The schedule runs only while the command runs, so you leave it open in a terminal or start it when you log in.

- Adds: scheduler
- Connects: scheduler -> mail digest (each morning)

### You decide

At what time do you want the digest, and on which days? If you are not sure, take 07:30 on Monday to Friday.

### Prompt

Add a schedule to the `mail-digest` command (`commands/mail-digest.ts`). Read `luca describe scheduler` first, and the scheduler section of `.claude/skills/luca-framework/references/examples/daemon-command.md` if you need more.

1. Turn the person's time and days into a cron expression with five fields. 07:30 on Monday to Friday is `30 7 * * mon-fri`. Cron times are local time.
2. Add the option `--schedule <cron>`. With it, the command does not make a digest at once. It registers one task named `mail-digest` with `container.feature('scheduler').cron(...)` that calls `mailDigest.run()` with the same `--source`, prints `next run: <local date and time>`, and then waits on the scheduler's `run()` until a stop signal comes. Each run prints `digest written: <file> at <time>`. A run that fails prints one line with the reason, and the schedule goes on.
3. Add the flag `--next`. With `--schedule` and `--next`, the command prints `next run: <local date and time>` from the scheduler's `nextCronDate()` and exits. It registers no task.
4. A cron expression that is not valid prints the scheduler's reason in one line and exits with code 1.
5. Write the person's expression in the command's description, so `luca mail-digest --help` shows the line to type, for example `luca mail-digest --schedule "30 7 * * mon-fri"`.

Check it in a new process:

- `luca mail-digest --schedule "<the person's expression>" --next` prints a next run at the person's time.
- Start `luca mail-digest --schedule "* * * * *"` as a background run. Wait until it prints `digest written` (at most 90 seconds). Send it a stop signal and see that it exits.
- `luca mail-digest --schedule "not a cron"` exits with code 1.

### Done when

`--next` shows the person's time as the next run, the every-minute test run writes a digest and stops cleanly on a signal, and `luca mail-digest --help` shows the line with the person's schedule.

## Step 5: Connect Gmail

This is the only step that touches a real account. It swaps the source and nothing else. The Gmail helper asks Google for read-only access.

- Adds: googleMail
- Connects: googleMail -> mail source (unread mail)

### You decide

Do you want to connect your Gmail now? The digest then reads your real unread mail, and the text of that mail goes to the language model you use. Nothing is sent, deleted or marked as read. If you are not sure, say "stay on the samples": the builder then writes the Gmail code and does not read your mailbox.

### Prompt

Make the `google` mode of the `mailSource` feature (`features/mail-source.ts`) real. Read `luca describe googleAuth` and `luca describe googleMail` first. Change no other piece: `mailDigest` and the `mail-digest` command stay as they are.

1. In `google` mode, `unread()` calls `container.feature('googleMail').search({ isUnread: true, maxResults: <limit> })` and maps each entry of the result's `messages` to `{ id, from, subject, date, body }`, oldest first. It calls no other method of `googleMail`. It never asks for a scope that can write.
2. Add `ready()` to `mailSource`. In `sample` mode it returns `{ ok: true }`. In `google` mode it calls `container.feature('googleAuth').tryRestoreTokens()`. When that gives `false`, it returns `{ ok: false, reason }`, where `reason` is the sign-in text below. When it gives `true`, it returns `{ ok: true, email }` with the e-mail from the `googleAuth` state.
3. In `google` mode, `unread()` calls `ready()` first and throws an error with `reason` when it is not ok. Make sure `luca mail-digest --source google` prints that reason as plain text, with no stack trace, and exits with code 1.
4. The sign-in text says these three things, in this order:
   - Make a Google OAuth client and turn on the Gmail API for it. The steps are in `.claude/skills/luca-framework/references/tutorials/16-google-features.md`.
   - Put `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in the file `.env` of this project.
   - Run `luca eval "await container.feature('googleAuth').authorize()"` one time and approve the read-only access in the browser.
5. Do not call `authorize()` yourself. It opens a browser and waits for the person.

Check it in a new process:

- `luca mail-digest` still gives the sample digest with four e-mails.
- `luca eval` that calls `container.feature('mailSource', { mode: 'google' }).ready()` and prints the result.
- When `ready()` is not ok, the step is blocked. Put the sign-in text in your report as the thing the person must do.
- When `ready()` is ok and the person said to connect, run `luca mail-digest --source google` one time. Put the count of unread e-mails in your report, and not their text.
- When the person said to stay on the samples, do not run anything with `--source google` except `ready()`.

### Done when

`luca mail-digest` still works on the samples. `luca mail-digest --source google` writes a digest of real unread mail, or it prints the three sign-in steps and exits with code 1.
