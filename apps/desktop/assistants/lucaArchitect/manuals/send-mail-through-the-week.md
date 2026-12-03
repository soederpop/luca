---
title: Send your mail a little at a time
description: Write your e-mails when you have time. They go out one by one from your own account, at random times in the hours and on the days you choose. Each mail starts as a file in a folder, so you can try everything with no mail account. Real e-mail is the last step.
recipe: docs/examples/sqlite-job-queue.md
---

# Send your mail a little at a time

This manual builds a mail queue. You write each e-mail as a small file. The queue gives each one a time: a random minute, on the days and in the hours you choose, with a gap between two mails and a limit for one day. Then a sender puts them out one by one.

It has nine pieces and four steps. Three steps start with a question for you.

The sender has two modes. In `outbox` mode it writes each mail as a text file in a folder named `outbox`. That needs no account, so the first three steps work on any computer and send nothing. In `mail` mode it sends each mail through your own mail account, as plain text. You turn that on in the last step, or you leave it off.

The times are the times on this computer's clock. Mail goes out only while `luca mailer` runs and the computer is awake. If the computer was off or asleep at a mail's time, nothing is lost and nothing goes out in a rush: the mails that are left get new times.

About your mail password: it never goes in a file that git tracks, and you never type it in this chat. It goes in the project's `.env` file, which you edit yourself. `luca bootstrap` puts `.env` in `.gitignore`, so git does not see it. Use an app password from your mail provider, not the password you sign in with.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| drafts | file | 0,0 | 4 | `drafts/`: one markdown file for each e-mail you want to send. |
| send queue | feature | 0,1 | 4 | Yours. Keeps each mail, its time and its state in `data/mail.db`. |
| send plan | file | 5,0 | 4 | `mail-plan.json`: your days, your hours, the gap and the limit for one day. |
| mail command | command | 5,1 | 4 | `luca mail add`, `plan`, `list` and `retry`. |
| mail sender | feature | 10,0 | 4 | Yours. Puts one mail out, as a file or as real e-mail. |
| outbox | file | 10,1 | 2 | A folder. In `outbox` mode each mail is one text file in it. |
| scheduler | feature | 15,0 | 4 | Built in. Wakes the sender again and again, and stops it cleanly. |
| mailer command | command | 15,1 | 4 | `luca mailer`: sends each mail at its time, and goes on until you stop it. |
| internetMail | feature | 12,1 | 2 | Built in. Sends mail through your own mail account. |

## Step 1: Write the mails and put them in a queue

An e-mail starts as a file you write. This step makes the folder for those files and a queue that keeps each mail and what happened to it.

- Adds: drafts, send queue

### You decide

Do you have e-mails to send now? If you only want to try this out, say "make samples": you get six short sample mails to addresses that do not exist. If you have your own, say who they go to and what they say, or say that you will put the files in the `drafts` folder yourself later.

### Prompt

Build a queue for the person's e-mails in the current project. Read `luca describe sqlite`, `luca describe yaml` and `luca scaffold feature --tutorial` first.

1. A draft is one markdown file in `drafts/`. It starts with a frontmatter block between two `---` lines that holds `to` and `subject`. The text after the block is the mail. Example:

   ```markdown
   ---
   to: ana@example.com
   subject: Lunch next week
   ---

   Hi Ana,

   Are you free on Thursday?
   ```

2. Write `drafts/README.md`. It tells the person, in a few lines, how to write a draft, with the example above. The queue never reads `README.md` as a draft.
3. If the person said to make samples: write six drafts, `drafts/sample-1.md` to `drafts/sample-6.md`. Each goes to a different address at `example.com`, with a short subject and two lines of text. If the person gave mails of their own: write one draft file for each, with a short kebab-case name. If the person will add the files later: write only the README.
4. Scaffold a feature with `luca scaffold feature sendQueue`, then edit the file it makes, `features/send-queue.ts`. It uses `container.feature('fs')`, `container.feature('yaml')` and `container.feature('sqlite')`, and imports nothing from `fs` or `path`.
   - The database is `data/mail.db`. An option `dbPath` sets another file; the default is `container.paths.resolve('data', 'mail.db')`. Make the folder with `container.feature('fs')` if it is missing. Open the database with `container.feature('sqlite', { path })`.
   - Make one table if it is not there: `mails (id INTEGER PRIMARY KEY, file TEXT UNIQUE, to_addr TEXT, subject TEXT, body TEXT, send_at TEXT, state TEXT, sent_at TEXT, detail TEXT)`. `send_at` and `sent_at` are ISO times or null. `state` is one of `queued`, `sending`, `sent`, `failed`.
   - `readDraft(file)` reads one draft and returns `{ file, to, subject, body }`. Split the frontmatter from the text yourself and parse it with the `yaml` feature. `to` is one address: lowercase it and trim it. It throws an error that names the file when `to` is missing or has no `@`, when `subject` is empty, or when the text is empty.
   - `addDrafts()` reads every `.md` file in `drafts/` but `README.md`. A file that is not in the table becomes a new row with the state `queued` and no `send_at`. A file whose row is `queued` gets its `to_addr`, `subject` and `body` written again, so an edit to a draft counts until the mail goes out. A row in any other state is left as it is. A draft that `readDraft` rejects does not stop the others. It returns `{ added, updated, skipped, problems }`, where `problems` is a list of `{ file, reason }`.
   - `list(state?)` returns the rows, ordered by `send_at` with the rows that have none last, then by `id`. `get(id)` returns one row or null. `counts()` returns the number of rows in each of the four states.
   - `close()` closes the database. `container.feature('sqlite', { path })` gives the same instance for the same path, so after `close()` no other code in that process can use the database. Call it last.
   - Pass every value to sqlite as a parameter. Never build SQL text from a value.
   - Give the options and each method a zod description or a JSDoc block, so `luca describe sendQueue` reads well.

Check it with `luca eval`, each check in a new process:

1. Write a draft `drafts/check-good.md` to `check@example.com`, and a draft `drafts/check-bad.md` with no `to` line. Call `addDrafts()` and print the result. `check-good.md` is added, and `check-bad.md` is in `problems` with a reason.
2. Call `addDrafts()` again. It adds nothing: no row is there twice.
3. Change the subject in `drafts/check-good.md`, call `addDrafts()`, and confirm that the row holds the new subject.
4. Delete the two check drafts, and delete the row of `check-good.md` through `container.feature('sqlite')`. Print `counts()`.

Add `data/` to `.gitignore` if it is not there: the database holds people's addresses.

### Done when

`addDrafts()` puts each good draft in `data/mail.db` one time as `queued`, a draft with no `to` comes back as a problem that names the file, and a second `addDrafts()` adds no row.

## Step 2: Give each mail a time

Now the queue learns when you want mail to go out, and gives every waiting mail a random time that fits.

- Adds: send plan, mail command
- Connects: mail command -> send queue (adds and plans); send plan -> send queue (days, hours, gap, limit)

### You decide

When may mail go out? Say four things, or say "you pick" to take the usual ones: the days (usual: Monday to Friday), the hours (usual: 09:00 to 17:00), the shortest time between two mails (usual: 20 minutes), and the most mails in one day (usual: 12).

### Prompt

Add a plan to the `sendQueue` feature in `features/send-queue.ts`, and a command. Read `features/send-queue.ts` first, and the parts on positionals and subcommands in `luca scaffold command --tutorial`.

1. Write `mail-plan.json` in the project root: `{ "days", "from", "to", "minGapMinutes", "maxPerDay" }`.
   - `days` is a list of weekday numbers the way JavaScript's `getDay()` counts them: 0 is Sunday, 6 is Saturday. Monday to Friday is `[1, 2, 3, 4, 5]`.
   - `from` and `to` are times of day as `HH:MM` on a 24-hour clock. Together they are the sending window.
   - If the person said "you pick": `[1, 2, 3, 4, 5]`, `09:00`, `17:00`, 20 and 12. If not, use what the person said.
2. Add `planSettings()` to the feature. It reads `mail-plan.json` through `container.feature('fs')` and checks it: `days` has one to seven numbers from 0 to 6, `from` is before `to`, `minGapMinutes` is 1 or more, `maxPerDay` is 1 or more. A value that is wrong throws an error that names the field.
3. Add `planTimes(count, settings, options)` to the feature. It is a pure method: it reads no file, no table and no clock. `options` is `{ start, usedToday, random }`: `start` is a `Date`, `usedToday` is how many mails already went out on the day of `start` (default 0), and `random` is a function like `Math.random` (default `Math.random`). It returns `count` dates in rising order. All the rules are in local time: use `getDay()`, `getHours()`, `setHours()` and the like, never the UTC methods.
   - Every date is on a day in `days`, at a whole minute, inside the window: at or after `from`, and at or before `to`.
   - No date is before `start`. On the day of `start` the window opens at the later of `from` and the minute after `start`.
   - Two dates on one day are at least `minGapMinutes` apart.
   - One day holds no more than `maxPerDay` dates. The day of `start` holds no more than `maxPerDay` less `usedToday`.
   - The mails are spread over the sending days of the first seven days, the day of `start` included: each of those days gets about the same number. A day that cannot hold its share takes what it can, and what is left goes to the later days, also after the seventh day when the week is full.
   - A sure way to place `k` dates in a window of `W` minutes with the gap `g`: pick `k` random whole numbers from 0 to `W - (k - 1) * g`, sort them, and add `i * g` to the number at place `i`, counted from 0. A day can hold `floor(W / g) + 1` dates at most.
4. Add `plan(options?)` to the feature. It reads the settings, and gives every `queued` row a new `send_at` from `planTimes`, in one transaction. The rows keep their order by `id`. `start` is now, or the time of the newest `sent_at` plus the gap when that is later. `usedToday` is the number of rows with a `sent_at` on the local day of today. It returns `{ planned, first, last, days }`, where `days` has one entry for each day that has mail: the date and the number of mails. An option `withinMs` is for tests: when it is set, every `queued` row gets a random time between now and now plus `withinMs`, and the days, the window, the gap and the limit are not used.
5. Add `retry(id)` to the feature: a row in the state `sending` or `failed` goes back to `queued` with no `send_at` and no `detail`. It returns true when it changed a row.
6. Scaffold a command with `luca scaffold command mail`, then edit the file it makes, `commands/mail.ts`. It is thin: it uses the `sendQueue` feature.
   - `luca mail add` calls `addDrafts()` and then `plan()`. It prints how many mails it added, one line for each problem, and the plan: one line for each day with the date, the weekday and the number of mails.
   - `luca mail plan` calls `plan()` and prints the plan the same way. `luca mail plan --within <time>` passes `withinMs`, for example `--within 6s`. Read the time with `parseDuration` of `container.feature('scheduler')`.
   - `luca mail list` prints one line for each mail that is not `sent`: the id, the state, the local date and time of `send_at`, the address and the subject. Then one line with the counts of all four states. `luca mail list --all` prints the `sent` mails too. With no row at all it prints `no mail yet`.
   - `luca mail retry <id>` calls `retry`. An id that is not `sending` or `failed` prints one line and exits with code 1.
   - `--json` prints the result as JSON and nothing else.
   - `luca mail` with no subcommand prints the usage.

Check it:

1. One `luca eval` in a new process that tests `planTimes` hard. Run it 300 times with different counts from 1 to 60, with the person's settings and with these: days `[1, 3]`, window `10:00` to `11:00`, gap 15, limit 3. Use a `start` on a Wednesday at 10:30 for half of the runs and a `start` on a Saturday for the other half, and `usedToday` 0 and 2. For every run, confirm in code: the count is right, the dates rise, every date is on an allowed day and inside the window at a whole minute, none is before `start`, two dates on one day are at least the gap apart, no day is over the limit, and the day of `start` is not over the limit less `usedToday`. Print the number of runs that passed and the first failure, if there is one. Then confirm that two runs with the same input give different dates.
2. Write `drafts/check-plan.md` to `check@example.com`. Run `luca mail add`. It prints the plan, and `luca mail list` shows every `queued` mail with a time.
3. `luca mail plan --within 6s --json` gives valid JSON, and every `queued` row has a `send_at` in the next six seconds.
4. Run `luca mail plan` again, so the mails have real times. Delete `drafts/check-plan.md` and its row.

### Done when

`planTimes` passes 300 random runs with no broken rule, and after `luca mail add` every waiting mail in `luca mail list` has a time on a day and in the hours from `mail-plan.json`.

## Step 3: Send each mail at its time

The sender wakes up twice a minute and looks for a mail whose time has come. In this step a sent mail is a text file in the `outbox` folder. Nothing leaves your computer.

- Adds: mail sender, outbox, scheduler, mailer command
- Connects: scheduler -> mailer command (each tick); mailer command -> send queue (takes the mail that is due); mailer command -> mail sender (one mail); mail sender -> outbox (file)

### Prompt

Add the part that puts mail out: a feature, three methods on the queue, and a long-running command. Read `features/send-queue.ts`, `luca describe scheduler`, `luca describe internetMail`, `luca describe internetMail.sendMessage` first, and the part on long-running commands in `luca scaffold command --tutorial`.

1. Scaffold a feature with `luca scaffold feature mailSender`, then edit the file it makes, `features/mail-sender.ts`.
   - The mode comes from the option `mode`, else from the environment variable `MAIL_MODE`, else it is `outbox`. The two modes are `outbox` and `mail`. Any other value is an error that names the two.
   - `deliver({ to, subject, text })` returns `{ mode, ok, detail }`. It does not throw. A failure comes back as `{ ok: false, detail: <the message> }`.
   - In `outbox` mode it writes one file, `outbox/<time>-<short id>.txt`, with `container.feature('fs')`: a `To:` line, a `Subject:` line, an empty line, then the text. `<time>` is an ISO time with the colons taken out. Get the id from `container.utils.uuid()`. `detail` is the file's path.
   - In `mail` mode it makes `container.feature('internetMail', { provider, address, passwordEnv: 'MAIL_PASSWORD', outboundEnabled: true, approvedRecipients: ['*'] })` and calls `sendMessage({ to, subject, text })`. `provider` comes from `MAIL_PROVIDER` and `address` from `MAIL_ADDRESS`. The `'*'` lets it send to any address: the person chose each one when they wrote the draft. It passes `text` only and no `html`, so the mail is plain text. `detail` is the message id it returns. The feature never reads the password itself: `internetMail` reads it from the variable that `passwordEnv` names.
   - `settings()` returns the mode and, for `mail` mode, which of `MAIL_PROVIDER`, `MAIL_ADDRESS` and `MAIL_PASSWORD` are set, as true or false. It never returns the value of `MAIL_PASSWORD`, and nothing in the feature prints or logs one.
   - `test(to?)` delivers one mail with the subject `Test mail from your queue` through the mode in use, to `to`, else to `MAIL_ADDRESS`, else to `test@example.com`. It returns what `deliver` returns.
   - Give the options and each method a zod description or a JSDoc block.
2. Add three methods to the `sendQueue` feature.
   - `claimDue(now?)` takes the one `queued` row with the oldest `send_at` that is at or before `now`, sets its state to `sending` in the same statement (`UPDATE ... RETURNING`), and returns the row, or null when no mail is due. Because the state changes before the mail goes out, no mail is ever sent twice, not even when the process dies in the middle.
   - `finish(id, result)` takes what `deliver` returned. With `ok` true the row becomes `sent`, with `sent_at` now. With `ok` false it becomes `failed`. In both cases `detail` is saved.
   - `lateCount(now?, graceMs?)` returns how many `queued` rows have a `send_at` more than `graceMs` before `now`. The default grace is five minutes.
3. Scaffold a command with `luca scaffold command mailer`, then edit the file it makes, `commands/mailer.ts`. It is thin: it uses the two features and `container.feature('scheduler')`.
   - When it starts, it prints the mode, the number of `queued` mails and the time of the next one.
   - It makes one named task with `scheduler.every`. The interval comes from `--tick <time>`, default `30s`. Each tick does this: if `lateCount()` is more than 0, it calls `plan()` and prints `<n> mails were late: gave the waiting mails new times`, and sends nothing in this tick. If not, it calls `claimDue()`. With a row, it calls `deliver`, then `finish`, and prints one line: the id, `sent` or `FAILED`, the address and the subject. One tick sends one mail at most.
   - With `--within <time>` it does not call `plan()` for late mails. This is for tests, where every time is seconds away.
   - A failed mail is saved and printed, and the command goes on. One bad address does not stop the others.
   - `--until-empty` is for tests: the command stops the task and returns by itself when no `queued` mail is left. It does not wait for a signal.
   - Without `--until-empty`, the command holds the process open with `await scheduler.run()`. On Ctrl-C it stops the task, closes the database, prints `stopped` and exits with code 0. The scheduler does not start a new tick while one is in progress.
   - Only one copy runs at a time: use `container.feature('proc').establishLock('tmp/mailer.pid')`.
   - Rows in the state `sending` when the command starts are from a run that died. Do not send them. Print one line for each: `mail <id> stopped in the middle: check your outbox or your Sent folder, then run luca mail retry <id> if it did not go out`.

Add `outbox/` to `.gitignore` if it is not there.

Do not test `mail` mode in this step, and send no real mail. Make sure `MAIL_MODE` is not set, or is `outbox`, for every check. Check it, each command in a new process:

1. `luca eval`: `container.feature('mailSender').test()` returns `ok: true`. Print the file it wrote, then delete it.
2. If no mail is `queued`, write three drafts to addresses at `example.com` first, named `drafts/check-1.md` to `check-3.md`, and run `luca mail add`. Note the number of `queued` mails, `n`, and the number of files in `outbox/`.
3. `luca mail plan --within 4s`, then `luca mailer --tick 1s --within 4s --until-empty`. It prints `n` lines with `sent` and exits by itself with code 0. `outbox/` has `n` more files, one for each address, and `luca mail list --all` shows every mail as `sent`.
4. Run `luca mailer --tick 1s --until-empty` again. It sends nothing and exits: no mail goes out twice.
5. The restart check. Put the mails back: set every row to `queued` through `container.feature('sqlite')`, and empty `outbox/`. Run `luca mail plan --within 20s`. Start `luca mailer --tick 1s --within 20s` as a run, wait for the first `sent` line, then stop it with an interrupt signal. It prints `stopped`. Then run `luca mail plan --within 3s` and `luca mailer --tick 1s --within 3s --until-empty`. At the end `outbox/` has `n` files, and no address is there twice.
6. The late check. Set every row to `queued` with a `send_at` of one hour ago, through `container.feature('sqlite')`. Run `luca mailer --tick 1s` as a run, wait for the line that says the mails were late, then stop it. `luca mail list` shows every mail `queued` with a time that is not in the past, and `outbox/` has no new file.
7. Clean up. Delete the check drafts and their rows, if you made them. If the mails are the person's own or the samples, leave them `queued`: set the rows that the checks sent back to `queued`, run `luca mail plan`, and empty `outbox/`.

No `luca mailer` runs when you finish. In your report, give the person the one command that starts the sender, the time of the next mail, and the mode. Say that mail goes out only while that command runs and the computer is awake.

### Done when

`luca mailer --tick 1s --within 4s --until-empty` puts each waiting mail in `outbox/` one time and exits by itself, a second run sends nothing, and a run that was stopped in the middle sends no mail twice when it starts again.

## Step 4: Turn on real e-mail, or stay with the outbox

The queue is complete now. This step is a choice. With real e-mail, each mail goes out from your own account. Without it, the mails stay as files in `outbox`.

- Adds: internetMail
- Connects: mail sender -> internetMail (mail)

### You decide

Do you want the mails to go out as real e-mail? If you want to try the queue first, say "stay with the outbox": nothing is sent and no account is needed. For real e-mail, say two things: your mail provider (`icloud`, `gmail`, `fastmail`, `outlook` or `yahoo`) and your address. Do not give your password here. You put it in the `.env` file yourself, and the step tells you the exact line.

### Prompt

Set up how the mail sender from step 3 sends. Read `features/mail-sender.ts`, `luca describe internetMail` and `luca describe internetMail.verify` first. Read the secrets part of `luca describe vault` too, so you can tell the person the other safe place for a secret.

The rules for the password, in every case:

- Never ask for the password in the chat. Never write it in any file. Never print it.
- It lives in the project's `.env` file as `MAIL_PASSWORD`. The `luca` CLI loads `.env` before each command.
- Before anything else, confirm that `.env` is not tracked: `.gitignore` lists `.env`, and if the project is a git repository, `git check-ignore .env` names it. If `.env` is tracked, the step is blocked: say so and stop.

One more rule, in every case: this step sends no mail from the queue. Do not run `luca mailer` in `mail` mode. The only real mail this step may send is one test mail to the person's own address.

If the person said to stay with the outbox:

1. Make sure `.env` does not set `MAIL_MODE`, or sets it to `outbox`.
2. Add these lines to `.env` as comments with no values, if they are not there, so the person finds them later: `# MAIL_MODE=mail`, `# MAIL_PROVIDER=`, `# MAIL_ADDRESS=`, `# MAIL_PASSWORD=`.
3. Check with `luca eval` in a new process: `settings()` says `outbox`, and `test()` writes a file in `outbox/`. Delete that file.

If the person gave mail settings:

1. Write `MAIL_PROVIDER` and `MAIL_ADDRESS` in `.env`. These are not secret. Leave `MAIL_MODE` as it is for now.
2. In a new process, read `settings()`. If the password is not set, the step is blocked. Tell the person: open `.env`, add the line `MAIL_PASSWORD=<your app password>`, save, and build this step again. Say that it must be an app password made at their mail provider, not the one they sign in with.
3. When the password is set, make the same `internetMail` feature as the mail sender does and call `verify()`. It never throws. It returns a verdict for `config`, `secret`, `imap` and `smtp`, each with `ok` and `detail`. `secret.ok` and `smtp.ok` must be true. If one is not, the step is blocked: put that verdict's `detail` in your report. It holds no password.
4. Call `isApprovedRecipient('someone@example.com')` on that feature. It must be true. If it is false, this copy of Luca is too old to send to any address: the step is blocked, and the person must update Luca.
5. Only then set `MAIL_MODE=mail` in `.env`.
6. In a new process, call `container.feature('mailSender').test()` with no argument, so the test mail goes to the person's own address. It must return `ok: true`. Tell the person to look for the mail with the subject `Test mail from your queue`.
7. If the test fails, set `MAIL_MODE=outbox` again, so the queue keeps working, and the step is blocked with the reason.

In both cases, end your report with where things are: the drafts in `drafts/`, the queue in `data/mail.db`, the times in `mail-plan.json`, the mails in `outbox/` or in the Sent folder of the account, the settings in `.env`. Give the three commands for a normal week: `luca mail add` after writing drafts, `luca mail list` to see what waits, and `luca mailer` to send. In `mail` mode, say plainly that `luca mailer` now sends real mail to the people in the drafts. Say one more thing: a person who wants the secret in a tracked file can encrypt it with `container.feature('vault')`, whose key stays outside the project in `~/.luca/vaults`.

### Done when

`settings()` in a new process names the mode the person chose. In `outbox` mode a test mail is a file in `outbox/`. In `mail` mode `verify()` passes for the secret and for SMTP, one test mail reaches the person's own address, no mail from the queue was sent, and no file that git tracks holds the password.
