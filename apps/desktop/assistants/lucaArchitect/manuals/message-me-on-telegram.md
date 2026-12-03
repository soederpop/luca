---
title: Message me on Telegram
description: Get a message on your phone when something happens on this computer. It works with a log file first, so you can build and test all of it with no account. The Telegram bot comes last.
recipe: docs/examples/custom-feature-authoring.md
---

# Message me on Telegram

This manual builds a notifier: one small piece that sends you a short message. First it writes each message to a file. At the end you give it a Telegram bot, and the same messages arrive on your phone.

It has six pieces and four steps. Two steps start with a question for you.

A Telegram bot has a token. The token is a password: a person who has it can send messages as your bot. In this manual the token goes in one place only, the file `.env`, and that file never goes into git. You type it there yourself. You do not paste it in the chat.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| message log | file | 0,0 | 2 | `notifications.log`: one line for each message, with the time. |
| telegram | feature | 2,0 | 2 | Built in. Talks to your Telegram bot. |
| notifier | feature | 0,1 | 4 | Yours. One method, `send(text)`. It writes the log and, when you turn it on, sends to Telegram. |
| notify command | command | 0,2 | 4 | `luca notify "text"`: sends one message from the terminal. |
| trigger | feature | 5,0 | 4 | Yours. Looks for the thing you want to hear about. |
| notify-watch command | command | 5,1 | 4 | `luca notify-watch`: looks again and again, and sends a message for each new thing. |

## Step 1: Build the notifier with a log

The notifier starts in log mode. Each message goes to a file and to the terminal. This is enough to build and test everything else.

- Adds: message log, notifier
- Connects: notifier -> message log (writes)

### Prompt

Scaffold a feature with `luca scaffold feature notifier` in the current project, then edit the file it makes. Read `luca scaffold feature --tutorial` first.

- It has an option `mode`: `'log'` or `'telegram'`. The default is the environment variable `NOTIFY_MODE`, and `'log'` when that is not set.
- `send(text)` is async. In log mode it appends one line to `notifications.log` in the project root, `<ISO time> <text>`, and prints the same line to the terminal. Line breaks in the text become spaces in the log.
- `send` never throws. It returns `{ ok, mode, at, error }`. `error` is a short text when `ok` is false.
- An empty text is not sent: `{ ok: false, error: 'empty message' }`.
- In this step, telegram mode is not built. `send` in telegram mode returns `{ ok: false, mode: 'telegram', error: 'telegram mode is not set up' }` and still writes the line to the log.
- `recent(n)` returns the last `n` lines of the log, 10 when `n` is left out. With no log file it returns an empty list.
- Use `container.feature('fs')` for the file. Import nothing from `fs` or `path`.
- Give the options and each method a zod description or a JSDoc block, so `luca describe notifier` reads well.

Check it in a new process: `luca describe notifier`, then `luca eval` that sends `first test`, sends an empty text, and prints both results and `recent(3)`.

### Done when

`luca describe notifier` shows the feature, `send('first test')` returns `ok: true`, and `notifications.log` holds one line with that text.

## Step 2: Send from the terminal

A command makes the notifier useful to other tools. A script, a job or another command can now tell you something with one line.

- Adds: notify command
- Connects: notify command -> notifier (text)

### Prompt

Scaffold a command with `luca scaffold command notify`, then edit the file it makes. Read `luca scaffold command --tutorial` first. The command is thin: it uses the `notifier` feature from `features/`.

- `luca notify "the backup is done"` sends the text. All the words after `notify` are the message, so quotes are not needed.
- It prints one line: `sent by log` or `sent by telegram`, or `not sent: <error>`.
- `--mode log` or `--mode telegram` sets the mode for this one message.
- `--recent` prints the last ten lines of the log and sends nothing.
- `--json` prints the result as one JSON object and nothing else.
- It exits with code 0 when the message is sent and code 1 when it is not, also when there is no text.

Check it, each command in a new process: `luca notify the backup is done`, then `luca notify --recent`, then `luca notify` with no text and read its exit code, then `luca notify hello --mode telegram` and read its exit code.

### Done when

`luca notify the backup is done` prints `sent by log` and the line is in `notifications.log`, and `luca notify` with no text exits with code 1.

## Step 3: Choose what to hear about

A message needs a reason. This step builds the piece that looks for that reason and sends one message for each new one.

- Adds: trigger, notify-watch command
- Connects: trigger -> notifier (new thing)

### You decide

What do you want a message about? If you are not sure, take this one: **a new file arrives in a folder**. It needs no account, and you can test it by hand. Two others that work well: a web address stops answering, or a command fails. Say which one, and name the folder, the address or the command.

### Prompt

Build the trigger for the thing the person chose, and a command that runs it. Read `luca describe scheduler` and `docs/examples/daemon-command.md` first.

Scaffold a feature with `luca scaffold feature trigger`, then edit the file it makes.

- `check()` is async. It looks one time and returns a list of events, each `{ key, text }`. `key` names the event so it is sent only one time. `text` is the message for the person, short and in plain words.
- The trigger keeps the keys it has seen in `data/trigger-seen.json`, through `container.feature('fs')`. An event with a key in that file is not returned again.
- The first `check()` ever only records what is there now and returns an empty list. Old things do not send messages.
- `settings()` reads `trigger.json` in the project root. Write that file with what the person chose.
- For a new file in a folder: `trigger.json` is `{ "kind": "folder", "folder": "inbox" }`. Make the folder if it is not there. The key is the file's path in the folder. The text is `New file: <name>`. Use `walk` from `luca describe fs` for the list. Read only names. Do not open, move or delete a file.
- For a web address that stops answering: use the `rest` client. It returns errors as values and does not throw; read `luca describe rest`. One event when the address goes from up to down, one when it comes back.
- For a command that fails: run it with `spawnAndCapture` from `luca describe proc`. One event for each run that ends with an exit code that is not 0. Ask nothing more of the command: it must be safe to run again and again. If the person's command sends, deletes or moves something, the step is blocked: say so.
- If the person chose another thing, keep the same shape. If you cannot build its check without an account or a key, the step is blocked: say what is missing.

Scaffold a command with `luca scaffold command notify-watch`, then edit it. It is thin: it uses the `trigger` and `notifier` features.

- `luca notify-watch --once` runs `check()` one time, sends each event with the notifier, prints one line for each, or `nothing new`, and exits.
- Without `--once` it does the same every minute, as one named task with `scheduler.every`. `--every <time>` sets another interval.
- `--max-runs <n>` stops the task after `n` checks and lets the command return. It does not wait for a signal.
- Without `--once` and `--max-runs`, the command holds the process open with `await scheduler.run()`. On Ctrl-C it stops the task, prints `stopped` and exits with code 0.
- Only one copy runs at a time: use `container.feature('proc').establishLock('tmp/notify-watch.pid')`.

Check it with the notifier in log mode, each command in a new process:

1. `luca notify-watch --once` prints `nothing new`.
2. Make the event happen. For the folder: write a file `inbox/test-1.txt`.
3. `luca notify-watch --once` prints one line, and `notifications.log` has one new line.
4. `luca notify-watch --once` again prints `nothing new`.
5. `luca notify-watch --every 2s --max-runs 2` exits by itself with code 0.

Leave no process running. Say in your report how the person makes the event happen by hand.

### Done when

After the event happens one time, `luca notify-watch --once` sends exactly one message to `notifications.log`, and the next run prints `nothing new`.

## Step 4: Connect your Telegram bot

Everything works with the log. Now the same messages go to your phone. This is the only step that needs an account.

- Adds: telegram
- Connects: notifier -> telegram (sends)

### You decide

Do these three things, then answer "ready". Do not paste the token in this chat.

1. In Telegram, open a chat with **@BotFather** and send `/newbot`. Answer its two questions. It gives you a token.
2. Open the file `.env` in the project folder. Find the line `# TELEGRAM_BOT_TOKEN=...`. Remove the `# ` and put your token after the `=`. Save the file.
3. In Telegram, open a chat with your new bot and send it `hello`.

If you do not want a bot now, answer "stay in log mode". Everything you built keeps working with the log file.

### Prompt

Add telegram mode to the `notifier` feature in `features/`. Read `luca describe telegram` first.

Rules for the token, in every case:

- The token lives only in `.env`, as `TELEGRAM_BOT_TOKEN`. The Luca CLI loads `.env` into the environment when it starts, and the `telegram` feature reads that variable by itself.
- Never print the token. Never write it to another file, a log, a command line or your report. To check that it is set, print only yes or no.
- Check that `.gitignore` has a line `.env`. Add the line if it is missing. If the project is a git repository, `git check-ignore .env` must print `.env`, and `git ls-files .env` must print nothing. If `.env` is tracked by git, the step is blocked: say so and change nothing.
- Do not use the `vault` feature here. `luca describe vault` is for a secret that must be in a file git tracks. This token does not need to be in such a file.

Build telegram mode:

- `container.feature('telegram')` throws when there is no token. Make it only inside telegram mode, and turn that error into `{ ok: false, error: 'no bot token in .env' }`.
- Do not call `start()`. To send a message, the bot does not need to listen. Use the grammY Bot that the feature gives at `.bot`: `bot.api.sendMessage(chatId, text)`.
- The chat id comes from the environment variable `TELEGRAM_CHAT_ID`. When it is not set, `send` returns `{ ok: false, error: 'no chat id: run luca notify --find-chat' }`.
- In telegram mode, `send` still writes the line to `notifications.log` first. When Telegram fails, the result is `ok: false` with the reason, and the message is still in the log.
- Add `findChats()`: it calls `bot.api.getUpdates()` one time and returns the chats that wrote to the bot, each `{ id, name }`, with no doubles.
- Add `--find-chat` to the `notify` command in `commands/`: it prints each chat that `findChats()` gives, and sends nothing.

If the person answered "stay in log mode": build the code above and do not call Telegram. Check in a new process, with `TELEGRAM_BOT_TOKEN` not set, that `luca notify hello --mode telegram` prints `not sent: no bot token in .env`, exits with code 1, and that `luca notify hello` still prints `sent by log`.

If the person answered "ready":

1. If `TELEGRAM_BOT_TOKEN` is not set in a new process, the step is blocked: say that the line in `.env` is missing or still starts with `#`.
2. Run `luca notify --find-chat`. With no chat, the step is blocked: ask the person to send `hello` to the bot. With more than one chat, the step is blocked: list the names and ask which one.
3. With exactly one chat, add `TELEGRAM_CHAT_ID=<id>` and `NOTIFY_MODE=telegram` to `.env`. Change no other line of that file.
4. In a new process, run `luca notify Luca can reach you now`. It must print `sent by telegram`.
5. Run `luca notify still in the log --mode log`. It must print `sent by log`.

### Done when

`luca notify Luca can reach you now` prints `sent by telegram` and the message is in the person's chat with the bot. If the person stays in log mode: telegram mode fails with `no bot token in .env` and log mode still sends. In both cases `git status` shows no file that holds the token.
