---
title: Make a form that saves and e-mails you
description: A form on a page. Each answer is saved on this computer, and you get a note about it. The note starts as a file in a folder, so you can try everything with no mail account. Real e-mail is the last step.
recipe: docs/tutorials/07-endpoints.md
---

# Make a form that saves and e-mails you

This manual builds a form that people fill in. Each answer goes into a database on this computer. Then a notifier tells you about it.

It has seven pieces and five steps. Two steps start with a question for you.

The notifier has two modes. In `outbox` mode it writes each note as a text file in a folder named `outbox`. That needs no account, so the first four steps work on any computer. In `mail` mode it sends the note through your own mail account. You turn that on in the last step, or you leave it off.

About your mail password: it never goes in a file that git tracks, and you never type it in this chat. It goes in the project's `.env` file, which you edit yourself. `luca bootstrap` puts `.env` in `.gitignore`, so git does not see it. Use an app password from your mail provider, not the password you sign in with.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| answer store | feature | 5,0 | 4 | Yours. Checks an answer and saves it in a sqlite table in `data/answers.sqlite`. |
| express server | server | 0,0 | 4 | Listens for HTTP requests. `luca serve` starts it and mounts every file in `endpoints/`. |
| answers endpoint | endpoint | 0,1 | 4 | `POST /api/answers`: takes one filled-in form. |
| form page | file | 0,2 | 4 | `public/form.html`: the form people fill in. |
| notifier | feature | 5,1 | 4 | Yours. Tells you about each new answer, by file or by mail. |
| outbox | file | 5,2 | 2 | A folder. In `outbox` mode each note is one text file in it. |
| internetMail | feature | 7,2 | 2 | Built in. Sends mail through your own mail account. |

## Step 1: Decide what the form asks, and where answers go

A form is a list of questions. Each answer is one row in a table. This step writes down the questions and makes the piece that saves an answer.

- Adds: answer store

### You decide

What does the form ask? Give the questions in order, and say which ones a person must answer. Give the form a title too. If you are not sure, start with a contact form titled "Get in touch": **name** (required), **e-mail** (required), **message** (required, several lines).

### Prompt

Make a feature that checks and saves the answers to the person's form. Run `luca scaffold feature answers`, then edit the file it makes, `features/answers.ts`. Read `luca describe sqlite` first.

- Write `form.config.json` in the project root: `{ "title": "...", "fields": [{ "name", "label", "required", "kind" }] }`. `name` is lowercase with underscores. `label` is the question in the person's words. `kind` is `text`, `email` or `long` (several lines). Use only the questions the person gave.
- The database is `data/answers.sqlite`. An option `dbPath` sets another file; the default is `container.paths.resolve('data', 'answers.sqlite')`. Make the folder with `container.feature('fs')` if it is missing. Open the database with `container.feature('sqlite', { path })`.
- The table is `answers`: `id` (integer primary key), `received_at` (ISO time), `data` (the answer as JSON text), `notified` (0 or 1, default 0), `notify_error` (text, may be empty). Create it when it does not exist. The answer is one JSON column, so a later change to the questions needs no change to the table.
- A getter `form` returns the title and the fields from `form.config.json`.
- `check(data)` returns `{ ok, errors, clean }`. `errors` maps a field name to one short sentence. A required field must not be empty. An `email` field must look like an address. No value is longer than 5000 characters. `clean` holds only the fields of the form, trimmed.
- `save(data)` runs `check`, throws when it is not ok, inserts the row and returns `{ id, receivedAt, data }`.
- `markNotified(id, error)` sets `notified` to 1, or keeps it 0 and stores the error text.
- `list({ limit })` returns the newest answers first.
- Pass every value to sqlite as a parameter. Never build SQL text from a value.
- Give the options, the state and each method a zod description or a JSDoc block, so `luca describe answers` reads well.
- Add `data/` to `.gitignore` if it is not there: the answers are private.

Check it with `luca eval` in a new process. Make the feature with a `dbPath` in the system's temp folder (`container.paths.resolve(container.feature('os').tmpdir, ...)`). Save one good answer, list it, and run `check` on one with a required field missing and one with a bad e-mail address. Delete the temp file. Run `luca describe answers` too.

### Done when

In a new process, a good answer is saved and listed, and an answer with a required field missing is refused with a sentence for that field.

## Step 2: Take answers over HTTP

A page cannot write to a database file. It sends the answer to a server. This step adds the one route that takes it.

- Adds: express server, answers endpoint
- Connects: answers endpoint -> answer store (saves)

### Prompt

Add the HTTP routes for the form. Read `luca scaffold endpoint --tutorial` first, then `luca describe answers` for the feature from step 1.

1. Run `luca scaffold endpoint answers`, then edit `endpoints/answers.ts`. It exports `path = '/api/answers'`.
   - `post` runs the feature's `check`. When it is not ok, set `ctx.response.status(400)` and return `{ ok: false, errors }`. When it is ok, save the answer and return `{ ok: true, id }`.
   - Export `postRateLimit = { maxRequests: 10, windowSeconds: 60 }`, so one caller cannot fill the table.
   - There is no `get`, `put` or delete handler. Remove the ones the scaffold wrote. The answers are private, and a route that lists them would show them to anyone who can reach the server.
2. Make `endpoints/form.ts` with `path = '/api/form'`. `get` returns the feature's `form`: the title and the fields. The page builds itself from this.
3. The endpoints are thin. They use `ctx.container.feature('answers')` and import nothing.
4. Do not write a server. `luca serve` is the server: it mounts every file in `endpoints/`.

Check it in one new process that leaves nothing running:

- Find a free port with `container.networking.findOpenPort(4310)`.
- Start `luca serve --port <port> --no-open` as a child process with `container.feature('proc').spawn`. Without `--no-open` it opens a browser window.
- Wait until `GET /api/health` answers (the project has `endpoints/health.ts`; if it does not, wait on `GET /api/form`).
- Make the requests with `container.client('rest', { baseURL: 'http://localhost:<port>', json: true })`. This client returns an HTTP error as a value with a `status`. It does not throw.
- `GET /api/form` gives the fields. A `POST /api/answers` with a good answer gives `{ ok: true, id }`. One with a required field missing gives status 400. `GET /api/answers` does not give the answers.
- Kill the child. Confirm with `container.networking.isPortOpen(<port>)` that the port is free again.

The check saves one answer in the person's table. Mark it: put `check` in a text field. Then delete that row through `container.feature('sqlite')` and confirm it is gone.

### Done when

On a server started for the check, a good answer posted to `/api/answers` is saved, a bad one answers 400 with the field named, no route lists the answers, and the port is free when the check ends.

## Step 3: Add the page with the form

This is the piece other people see. It asks your questions, sends the answer, and says thank you.

- Adds: form page
- Connects: form page -> answers endpoint (HTTP)

### Prompt

Make the page `public/form.html` for the routes from step 2. Read `endpoints/answers.ts` and `endpoints/form.ts` first, and `docs/tutorials/31-luca-desktop-pages.md` in the luca-framework skill's tutorials for the look.

- One HTML file. No build step, no package, nothing loaded from another site. Do not change `public/index.html`.
- Load `/_luca/desktop/kit.css`, which every Luca server serves, and put `class="al-page"` on the body. Use the kit's `al-` classes for the inputs and the button, and its `--al-*` variables for every color.
- The page gets the title and the fields from `GET /api/form` and builds the form from them: a label and an input for each field, `type="email"` for an `email` field, a textarea for a `long` field, a mark on the required ones. Each input has a `<label>` that names it.
- "Send" posts the answer to `/api/answers` as JSON and is disabled while the request runs, so a double click sends one answer.
- On `{ ok: true }` the form goes away and the page says "Thank you. Your answer is saved."
- On a 400 the page shows each error sentence next to its field and keeps what the person typed.
- On a 429 it says "Too many answers from here. Try again in a minute." On any other failure it says "The answer was not saved. Try again." and keeps what the person typed.
- Set every text with `textContent`. Never use `innerHTML` for text that came from the server or from the person.
- All requests go to relative URLs, so the page works on any port.

Check it in one new process that leaves nothing running, the same way as step 2: free port, `luca serve --port <port> --no-open` as a child, wait, request, kill, confirm the port is free.

- `GET /form.html` answers 200, and its text names `/api/form` and `/api/answers`.
- The text of the page holds no `http://` or `https://` address of another site.

Say in your report how the person opens the page: run `luca serve` in the project and open `/form.html`, or in Luca Desktop press `Space g` and type `/form.html`.

### Done when

A server started for the check serves `/form.html`, the page builds its form from `/api/form` and posts to `/api/answers`, and the port is free when the check ends.

## Step 4: Get a note for each answer

Now each saved answer makes a note for you. In this step the note is a text file in the `outbox` folder. The answer is saved first, so a note that fails never loses an answer.

- Adds: notifier, outbox
- Connects: answers endpoint -> notifier (new answer); notifier -> outbox (file)

### Prompt

Make a feature that tells the person about a new answer, and call it from the endpoint. Run `luca scaffold feature notifier`, then edit the file it makes, `features/notifier.ts`. Read `luca describe internetMail` first, and `luca describe internetMail.sendMessage`.

- The mode comes from the option `mode`, else from the environment variable `NOTIFY_MODE`, else it is `outbox`. The two modes are `outbox` and `mail`. Any other value is an error that names the two.
- `notify({ subject, text })` returns `{ mode, ok, detail }`.
- In `outbox` mode it writes one file, `outbox/<time>-<short id>.txt`, with `container.feature('fs')`: a `To:` line, a `Subject:` line, an empty line, then the text. `<time>` is an ISO time with the colons taken out. Get the id from `container.utils.uuid()`. `detail` is the file's path.
- In `mail` mode it makes `container.feature('internetMail', { provider, address, passwordEnv: 'NOTIFY_MAIL_PASSWORD', outboundEnabled: true, approvedRecipients: [to] })` and calls `sendMessage({ to, subject, text })`. `provider` comes from `NOTIFY_MAIL_PROVIDER`, `address` from `NOTIFY_MAIL_ADDRESS`, and `to` from `NOTIFY_TO`, else the address. `detail` is the message id it returns. The feature never reads the password itself: `internetMail` reads it from the variable that `passwordEnv` names.
- `settings()` returns the mode and, for `mail` mode, which of the four variables are set, as true or false. It never returns a value of `NOTIFY_MAIL_PASSWORD`, and nothing in the feature prints or logs one.
- `test()` sends one note with the subject `Test note from your form` through the mode in use, and returns what `notify` returns.
- `notify` does not throw. A failure comes back as `{ ok: false, detail: <the message> }`.
- Give the options, the state and each method a zod description or a JSDoc block.

Then change `endpoints/answers.ts`: after a successful save, call `notify`. The subject is `New answer: <form title>`. The text is one `label: value` line for each field, then the time and the answer's id. Then call the answer store's `markNotified` with the result. The route still answers `{ ok: true, id }` when the note fails: the answer is saved.

Add `outbox/` to `.gitignore` if it is not there: the notes hold people's answers.

Do not test `mail` mode in this step. Check `outbox` mode in two ways:

1. `luca eval` in a new process: `container.feature('notifier').test()`, then print the file it wrote.
2. One new process that leaves nothing running, the same way as step 2: free port, `luca serve --port <port> --no-open` as a child, wait, post one answer marked `check`, kill, confirm the port is free. Then confirm that `outbox/` has one more file, that the file holds the answer, and that the row has `notified` 1. Delete the check's row and the two check files.

### Done when

A posted answer is saved with `notified` 1 and makes one text file in `outbox/` that holds every field of the answer, and the port is free when the check ends.

## Step 5: Turn on real e-mail, or stay with the outbox

The form is complete now. This step is a choice. With real e-mail, each note comes to your inbox. Without it, the notes stay as files in `outbox`.

- Adds: internetMail
- Connects: notifier -> internetMail (mail)

### You decide

Do you want the notes as real e-mail? If you want to try the form first, say "stay with the outbox": nothing is sent and no account is needed. For real e-mail, say three things: your mail provider (`icloud`, `gmail`, `fastmail`, `outlook` or `yahoo`), the address the notes come from, and the address they go to if it is a different one. Do not give your password here. You put it in the `.env` file yourself, and the step tells you the exact line.

### Prompt

Set up how the notifier from step 4 sends. Read `features/notifier.ts`, `luca describe internetMail` and `luca describe internetMail.verify` first. Read the secrets part of `luca describe vault` too, so you can tell the person the other safe place for a secret.

The rules for the password, in every case:

- Never ask for the password in the chat. Never write it in any file. Never print it.
- It lives in the project's `.env` file as `NOTIFY_MAIL_PASSWORD`. The `luca` CLI loads `.env` before each command.
- Before anything else, confirm that `.env` is not tracked: `.gitignore` lists `.env`, and if the project is a git repository, `git check-ignore .env` names it. If `.env` is tracked, the step is blocked: say so and stop.

If the person said to stay with the outbox:

1. Make sure `.env` does not set `NOTIFY_MODE`, or sets it to `outbox`.
2. Add these lines to `.env` as comments with no values, if they are not there, so the person finds them later: `# NOTIFY_MODE=mail`, `# NOTIFY_MAIL_PROVIDER=`, `# NOTIFY_MAIL_ADDRESS=`, `# NOTIFY_TO=`, `# NOTIFY_MAIL_PASSWORD=`.
3. Check with `luca eval` in a new process: `settings()` says `outbox`, and `test()` writes a file in `outbox/`. Delete that file.

If the person gave mail settings:

1. Write `NOTIFY_MAIL_PROVIDER`, `NOTIFY_MAIL_ADDRESS` and `NOTIFY_TO` in `.env`. These are not secret. Leave `NOTIFY_MODE` as it is for now.
2. In a new process, read `settings()`. If the password is not set, the step is blocked. Tell the person: open `.env`, add the line `NOTIFY_MAIL_PASSWORD=<your app password>`, save, and build this step again. Say that it must be an app password made at their mail provider, not the one they sign in with.
3. When the password is set, make the same `internetMail` feature as the notifier does and call `verify()`. It never throws. It returns a verdict for `config`, `secret`, `imap` and `smtp`, each with `ok` and `detail`. `secret.ok` and `smtp.ok` must be true. If one is not, the step is blocked: put that verdict's `detail` in your report. It holds no password.
4. Only then set `NOTIFY_MODE=mail` in `.env`.
5. In a new process, call `container.feature('notifier').test()`. It must return `ok: true`. Tell the person to look for the mail with the subject `Test note from your form`.
6. If the test fails, set `NOTIFY_MODE=outbox` again, so the form keeps working, and the step is blocked with the reason.

In both cases, end your report with where things are: the answers in `data/answers.sqlite`, the notes in `outbox/` or in the inbox, the settings in `.env`. Say one more thing: a person who wants the secret in a tracked file can encrypt it with `container.feature('vault')`, whose key stays outside the project in `~/.luca/vaults`.

### Done when

`settings()` in a new process names the mode the person chose. In `outbox` mode a test note is a file in `outbox/`. In `mail` mode `verify()` passes for the secret and for SMTP, a test note is sent, and no file that git tracks holds the password.
