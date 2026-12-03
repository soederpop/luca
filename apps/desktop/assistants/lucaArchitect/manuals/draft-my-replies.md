---
title: Draft replies for me to approve
description: Luca reads the mail that waits for an answer and proposes a reply to each. You read the proposals and say which ones you approve. Only those become drafts. Nothing is ever sent.
recipe: docs/tutorials/12-assistants.md
---

# Draft replies for me to approve

This manual builds a reply desk. It reads your unread mail, decides which e-mails need an answer, and proposes a reply to each one. You read the proposals. The ones you approve become draft files that you open in your mail program and send yourself.

It has seven pieces and five steps. Two steps start with a question for you.

Nothing in this manual sends mail. No piece has the ability to send. Luca's Gmail helper reads only, so a draft is a file on this computer and not a draft in Gmail.

The first four steps use five sample e-mails in a folder. They need no Google account. The last step connects Gmail, and only if you say so.

The replies come from a language model. Which model that is, is your choice: one on this computer, or one you have a key for. In the last step your real mail goes to that model.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| sample inbox | file | 0,0 | 4 | Five `.eml` files in `mail-sample/`. Three need an answer. |
| mail source | feature | 0,1 | 4 | Yours. Gives back the unread mail. It has a `sample` mode and a `google` mode. |
| googleMail | feature | 0,2 | 4 | Built in. Reads Gmail. Only the last step uses it. |
| reply writer | assistant | 5,0 | 4 | Yours. Writes one reply to one e-mail, or says that none is needed. |
| reply desk | feature | 5,1 | 4 | Yours. Keeps the proposals and the drafts apart. |
| propose command | command | 5,2 | 2 | `luca propose-replies`: writes a proposal for each e-mail that needs an answer. |
| approve command | command | 7,2 | 2 | `luca approve-replies`: turns the proposals you name into drafts. |

## Step 1: Make a sample inbox and a mail source

Everything after this step asks one piece for mail: the mail source. Today it reads a folder of sample files. Later it reads Gmail, and nothing else has to change.

- Adds: sample inbox, mail source

### Prompt

Make a sample inbox and a feature that reads it, in the current project. Read `luca scaffold feature --tutorial` first.

1. Make the folder `mail-sample/` with five files. Each file is a plain `.eml` text file: the header lines `From:`, `To:`, `Subject:`, `Date:` and `X-Unread: yes`, then an empty line, then a body of two to four sentences. The `To:` address is `sam@example.com` in each one. Use these senders and subjects, and write the bodies yourself:
   - `01-plumber.eml`: from `Joe Brandt <joe@brandt-plumbing.example>`, subject `Quote for the kitchen tap`. He quotes 180.00 and asks whether Tuesday at 9:00 is good.
   - `02-colleague.eml`: from `Lena Okafor <lena@okafor.example>`, subject `Slides for Thursday`. She asks for the slides before Wednesday evening.
   - `03-friend.eml`: from `Tom Reyes <tom@reyes.example>`, subject `Dinner on Saturday?`. He asks whether Saturday at 19:00 works.
   - `04-newsletter.eml`: from `The Weekly Spoke <news@weeklyspoke.example>`, subject `Five rides for spring`. It asks for nothing.
   - `05-receipt.eml`: from `Corner Books <no-reply@cornerbooks.example>`, subject `Your receipt`. It asks for nothing.
2. Run `luca scaffold feature mailSource`, then edit `features/mail-source.ts`.
   - Options: `mode`, `'sample'` or `'google'`, default `'sample'`. `sampleFolder`, default `mail-sample`. `limit`, default 25.
   - `unread()` returns a promise of a list of `{ id, from, subject, date, body }`, oldest first. In `sample` mode, `id` is the file name without `.eml`, and only files with `X-Unread: yes` come back.
   - In `google` mode, `unread()` throws an error with the text `google mode is not connected yet`. The last step replaces this.
   - Read files with `container.feature('fs')` and build paths with `container.paths`. Import nothing from `fs` or `path`.
   - Give the options and the method a zod description or a JSDoc block.

Check it with `luca eval` in a new process: make `container.feature('mailSource')`, call `unread()`, and print the id, sender and subject of each e-mail.

### Done when

A new process gets five e-mails from `mailSource`, with the ids `01-plumber`, `02-colleague`, `03-friend`, `04-newsletter` and `05-receipt`.

## Step 2: Add the reply writer

The writer gets one e-mail and gives back one reply. Its rules are strict on purpose: it does not promise things for you, and it knows when no answer is needed.

- Adds: reply writer

### Prompt

Make an assistant named `replyWriter`. Read `luca scaffold assistant --tutorial` first, then run `luca scaffold assistant replyWriter` and edit what it makes.

- The assistant needs no tools. Remove the example tool from `tools.ts` and leave `use` empty.
- The system prompt in `assistants/replyWriter/CORE.md` holds these rules, in plain words:
  1. You get one e-mail. Write the reply that its receiver sends back, and nothing else: no subject line, no notes about the reply.
  2. When the e-mail needs no answer (a newsletter, a receipt, an automatic notice, a `no-reply` sender), answer with the two words `NO REPLY` and nothing else.
  3. Keep the reply to at most five sentences. Start with a greeting that uses the sender's first name. End with the line `Best,` and then the line `Sam`.
  4. Answer every question the e-mail asks. When the answer depends on something only the receiver knows (whether a time is free, whether a price is accepted), do not decide. Write the choice in square brackets, like `[yes, Tuesday at 9:00 works / no, please offer another time]`.
  5. Do not promise money, dates or work that the e-mail does not already state.
- Under the rules, add a short section `## Style` with two lines: `Tone: friendly and short.` and `Sign as: Sam`. The person edits this section later to make the replies sound like them.
- Do not set a model or a provider in the assistant's files. It uses the default the person has.

Check it in a new process. Write two prompt files, `mail-sample/check-plumber.md` with the text of `01-plumber.eml` and `mail-sample/check-receipt.md` with the text of `05-receipt.eml`. Send each one with `luca prompt replyWriter <file>`. Put both answers in your report.

If no model answers on this computer, the step is blocked: say which provider Luca tried.

### Done when

The answer to the plumber starts with a greeting to Joe, has a choice in square brackets about Tuesday or the price, and ends with `Sam`. The answer to the receipt is `NO REPLY`.

## Step 3: Propose a reply to each e-mail

A proposal is a file that you can read. It is not a draft yet. The reply desk keeps the two in different folders, so nothing becomes a draft by accident.

- Adds: reply desk, propose command
- Connects: mail source -> reply desk (unread mail); reply desk -> reply writer (asks)

### Prompt

Add a feature that keeps the proposals, and a command that makes them. The project has a `mailSource` feature (`features/mail-source.ts`) and a `replyWriter` assistant (`assistants/replyWriter/`). Read both first. Read `luca describe assistantsManager` and `luca describe assistant.ask` to see how code gets an assistant and asks it a question.

1. Run `luca scaffold feature replyDesk`, then edit `features/reply-desk.ts`.
   - `propose({ source })` gets the unread mail from `container.feature('mailSource', { mode: source })`. `source` is `'sample'` or `'google'`, default `'sample'`. It asks the `replyWriter` assistant one time for each e-mail, each time with an empty conversation, so one e-mail does not leak into the reply to another.
   - An answer of `NO REPLY` makes no file. Every other answer is written to `replies/proposed/<id>.md`. The file has a frontmatter with `id`, `to` (the sender of the e-mail), `subject` (`Re: ` and the subject, with no second `Re:`) and `status: proposed`. The body is the reply, then a line `---`, then the e-mail it answers as a quote, each line with `> ` in front.
   - A second run replaces the proposals that are still `proposed`. It does not touch `replies/drafts/`.
   - `propose()` returns `{ proposed: [{ id, to, subject, file }], skipped: [{ id, from, subject }] }`.
   - `proposals()` reads `replies/proposed/` and returns the same list of proposals, with no model call.
   - The feature has no method that sends mail, and it imports no mail or network package.
2. Run `luca scaffold command propose-replies`, then edit the file it makes. The command is thin: it calls `replyDesk.propose()`.
   - It prints one numbered line for each proposal: the id, who it goes to, and the subject. Then one line for each skipped e-mail: `no reply needed: <from> | <subject>`. Then `read them in replies/proposed/`.
   - `--source sample|google`, default `sample`.
   - `--json` prints the return value as one JSON object and nothing else.

Check it in a new process: run `luca propose-replies`, list `replies/proposed/`, and read one of the files.

If no model answers on this computer, the step is blocked: say which provider Luca tried.

### Done when

`replies/proposed/` holds exactly `01-plumber.md`, `02-colleague.md` and `03-friend.md`. The command names the newsletter and the receipt as `no reply needed`. The folder `replies/drafts/` does not exist or is empty.

## Step 4: Approve, and get drafts

This is your part. A proposal becomes a draft only when you name it. A draft is an `.eml` file, which most mail programs open. You read it once more there and send it yourself.

- Adds: approve command
- Connects: propose command -> approve command (your approval)

### You decide

Open the folder `replies/proposed/` and read the three proposals. You can edit them: fill in the choices in square brackets and change any words. Then say which ones you approve: "all", or their names (for example "01-plumber and 03-friend"), or "none". If you only want to see how it works, say "all".

### Prompt

Add the approval to the `replyDesk` feature (`features/reply-desk.ts`) and a command for it. Read the feature first.

1. Add `approve(ids)` to `replyDesk`. For each id it reads `replies/proposed/<id>.md` as it is on disk now, with the person's edits. It writes `replies/drafts/<id>.eml`: the header lines `To:`, `Subject:` and `X-Unsent: 1`, an empty line, then the reply text only, without the quoted e-mail. It then sets `status: approved` in the proposal's frontmatter. It returns `{ drafted: [{ id, file }], unknown: [ids with no proposal] }`.
   - `approve()` writes only for the ids it gets. It never approves by itself, and `propose()` never calls it.
   - A draft is a file. `approve()` sends nothing and opens no network connection.
2. Run `luca scaffold command approve-replies`, then edit the file it makes. The command is thin: it calls `replyDesk.approve()`.
   - `luca approve-replies <id> [<id> ...]` approves the ids it gets.
   - `luca approve-replies --all` approves every proposal with `status: proposed`.
   - With no id and no `--all`, it prints the proposals that wait and the line `nothing approved`, and exits with code 1.
   - It prints one line for each draft: `draft written: replies/drafts/<id>.eml`. An id with no proposal prints `no such proposal: <id>`.
3. Now use the command with the person's answer to this step, and only that answer. "all" is `--all`. Names are those ids. "none" means: do not run the command, and say so in your report. Do not approve a proposal the person did not name.
4. A draft that still has a choice in square brackets is not ready to send. List those drafts in your report, so the person fills them in.

Check it in a new process: run `luca approve-replies` with no arguments and see the exit code 1, then list `replies/drafts/` and read one draft. Search the project's `features/` and `commands/` folders with `container.feature('grep')` or your search tool for code that sends mail: there must be none.

### Done when

`replies/drafts/` holds one `.eml` file for each proposal the person approved and no other file. `luca approve-replies` with no arguments approves nothing and exits with code 1.

## Step 5: Connect Gmail

This is the only step that touches a real account. It swaps where the mail comes from and nothing else. Drafts stay files on this computer, because the Gmail helper asks Google for read-only access.

- Adds: googleMail
- Connects: googleMail -> mail source (unread mail)

### You decide

Do you want to connect your Gmail now? The desk then reads your real unread mail, and the text of that mail goes to the language model you use. Nothing is sent, deleted or marked as read. If you are not sure, say "stay on the samples": the builder then writes the Gmail code and does not read your mailbox.

### Prompt

Make the `google` mode of the `mailSource` feature (`features/mail-source.ts`) real. Read `luca describe googleAuth` and `luca describe googleMail` first. Change no other piece: `replyDesk` and the two commands stay as they are.

1. In `google` mode, `unread()` calls `container.feature('googleMail').search({ isUnread: true, maxResults: <limit> })` and maps each entry of the result's `messages` to `{ id, from, subject, date, body }`, oldest first. It calls no other method of `googleMail`. It never asks for a scope that can write or send.
2. Add `ready()` to `mailSource`. In `sample` mode it returns `{ ok: true }`. In `google` mode it calls `container.feature('googleAuth').tryRestoreTokens()`. When that gives `false`, it returns `{ ok: false, reason }`, where `reason` is the sign-in text below. When it gives `true`, it returns `{ ok: true, email }` with the e-mail from the `googleAuth` state.
3. In `google` mode, `unread()` calls `ready()` first and throws an error with `reason` when it is not ok. Make sure `luca propose-replies --source google` prints that reason as plain text, with no stack trace, and exits with code 1.
4. The sign-in text says these three things, in this order:
   - Make a Google OAuth client and turn on the Gmail API for it. The steps are in `.claude/skills/luca-framework/references/tutorials/16-google-features.md`.
   - Put `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in the file `.env` of this project.
   - Run `luca eval "await container.feature('googleAuth').authorize()"` one time and approve the read-only access in the browser.
5. Do not call `authorize()` yourself. It opens a browser and waits for the person.
6. Never run `luca approve-replies` in this step. Approval of real replies is the person's own act.

Check it in a new process:

- `luca propose-replies --json` on the samples still gives three proposals and two skipped e-mails.
- `luca eval` that calls `container.feature('mailSource', { mode: 'google' }).ready()` and prints the result.
- When `ready()` is not ok, the step is blocked. Put the sign-in text in your report as the thing the person must do.
- When `ready()` is ok and the person said to connect, run `luca propose-replies --source google` one time. Put the number of proposals and of skipped e-mails in your report, and not their text. Tell the person to read `replies/proposed/` and to run `luca approve-replies` with the ids they approve.
- When the person said to stay on the samples, do not run anything with `--source google` except `ready()`.

### Done when

`luca propose-replies` still works on the samples. `luca propose-replies --source google` writes proposals for real unread mail and no draft, or it prints the three sign-in steps and exits with code 1.
