---
title: Watch a web page
description: Check one web page every hour and get told when its text changes. You choose the page. A sample page on this computer lets you try it with no network.
recipe: docs/examples/daemon-command.md
---

# Watch a web page

This manual builds a watcher for one web page. It reads the page, keeps the last version, and tells you when the text is different. It also shows you the lines that are new.

It has seven pieces and three steps. One step starts with a question for you.

The watcher works only while its command runs and the computer is awake. It reads the page and sends nothing. Some pages change on every visit, for example a page with a clock or with ads. Step 2 shows you if your page is one of them.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| watch settings | file | 0,0 | 4 | `page-watch.json`: the address of the page you watch. |
| rest client | client | 0,1 | 4 | Built in. Gets the page from the web. |
| page watcher | feature | 0,2 | 4 | Yours. Gets the page, takes the text out, and compares it with the last version. |
| snapshots | other | 5,0 | 4 | A table in `data/page-watch.db`: each version of the text, with the time. |
| check command | command | 5,1 | 4 | `luca check-page`: checks one time, now, and says `same` or `changed`. |
| scheduler | feature | 10,0 | 4 | Built in. Runs a task again and again, and stops it cleanly. |
| watch command | command | 10,1 | 4 | `luca watch-page`: checks every hour until you stop it. |

## Step 1: Choose the page and read it

The watcher needs one address. This step saves it and shows that Luca can read the page as plain text.

- Adds: watch settings, rest client, page watcher
- Connects: page watcher -> rest client (gets the page)

### You decide

Which page do you want to watch? Give its full address, with `https://` at the start. If you only want to try this out, say "make a sample" and the watcher uses a small page on this computer.

### Prompt

Build the first part of a page watcher in the current project. Read `luca describe rest` and `luca scaffold feature --tutorial` first.

1. Always make the test page `sample-site/page.html`: a small HTML page with a title, a price line (`Price: 12 EUR`) and a `<script>` block. Tests use this page in every step.
2. Write `page-watch.json` in the project root: `{ "url": "<address>" }`. If the person gave an address, use it. If the person said to make a sample, find a free port from 4410 and use `http://localhost:<port>/page.html`.
3. Scaffold a feature with `luca scaffold feature pageWatcher`, then edit the file it makes.
   - `settings()` reads `page-watch.json` through `container.feature('fs')`.
   - `fetchText(url?)` gets the page with `container.client('rest', { baseURL })`. Split the address into its origin (the `baseURL`) and its path. The default address is the one in the settings.
   - The rest client returns errors as values. It does not throw for a 404 or for a server that is down. Read the part of `luca describe rest` that says so, and check the shape of the result. Do not use try/catch for this.
   - From the HTML, remove `<script>` and `<style>` blocks with their content, then every tag. Put a line break where a block element ends. Trim each line and drop empty lines.
   - It returns `{ ok: true, url, text, hash }` or `{ ok: false, url, error }`. `hash` comes from `container.utils.hashObject` on the text.
   - Give the options and each method a zod description or a JSDoc block, so `luca describe pageWatcher` reads well.
4. Import nothing from `fs` or `path`. Use `container.feature('fs')` and `container.paths`.

The test server is `luca serve --staticDir sample-site --port <port> --no-open`. Start it as a run for the check and stop it after the check. Leave no process running.

Check it in a new process: `luca describe pageWatcher`, then `luca eval` that calls `fetchText` on the test page and prints the text and the hash. The text must hold `Price: 12 EUR` and nothing from the script block. Then call `fetchText` on a path that does not exist and print the result. If the person gave an address, call `fetchText` on it one time and print `ok` and the first 200 characters.

If the person's page gives an error or no text, the step is blocked: say what came back.

### Done when

`fetchText` gives the text of the test page with `Price: 12 EUR` in it, gives `ok: false` for a page that is missing, and `page-watch.json` holds the address the person chose.

## Step 2: Remember the last version

A change is a difference between now and the last time. This step keeps each version in a small database and gives you a command that checks one time, now.

- Adds: snapshots, check command
- Connects: page watcher -> snapshots (saves the text)

### Prompt

Add memory to the `pageWatcher` feature in `features/` and add a command that checks one time. Read `luca describe sqlite` first.

1. The feature opens `container.feature('sqlite', { path })` on `data/page-watch.db`. Make the `data` folder first with `container.feature('fs')`. Make one table if it is not there: `snapshots (id INTEGER PRIMARY KEY, url TEXT, hash TEXT, text TEXT, seen_at TEXT)`.
2. Add `checkOnce(url?)`. It calls `fetchText`, then reads the newest row for that address.
   - No row: save the version. Return `{ status: 'first' }`.
   - Same hash: save nothing. Return `{ status: 'same', since }`, where `since` is the time of the newest row.
   - Other hash: save the version. Return `{ status: 'changed', added }`, where `added` is at most five lines that are in the new text and were not in the old text.
   - `fetchText` not ok: save nothing. Return `{ status: 'error', error }`.
   - Every result also has `url` and `at`.
3. Add `history(url?)`: the last ten rows for that address, newest first, with `id`, `hash` and `seen_at`. Add `close()`, which closes the database.
4. Scaffold a command with `luca scaffold command check-page`, then edit the file it makes. It is thin: it uses the `pageWatcher` feature.
   - `luca check-page` checks the address in `page-watch.json` and prints one line: the time, the status, the address. For `changed` it also prints the added lines, each with `+ ` in front.
   - `--url <address>` checks another address. Each address has its own history.
   - `--history` prints the history and checks nothing.
   - `--json` prints the result as one JSON object and nothing else.
   - It exits with code 1 for `error` and code 0 for the other three.

The test server is `luca serve --staticDir sample-site --port <port> --no-open`. Start it as a run on a free port for the check and stop it after. Leave no process running.

Check it against the test page, each command in a new process, with `--url http://localhost:<port>/page.html`:

1. `luca check-page --url ...` prints `first`.
2. The same command again prints `same`.
3. Change the price line in `sample-site/page.html` to `Price: 15 EUR`. The command prints `changed` and `+ Price: 15 EUR`.
4. Stop the server. The command prints `error` and exits with code 1.

Put the price back to `12 EUR` at the end. If `page-watch.json` holds an address that is not the test page, run `luca check-page` two times on it. If the second run says `changed`, say in your report that this page changes on every visit and which lines differ.

### Done when

On the test page, `luca check-page` prints `first`, then `same`, then `changed` with the new price line after the file is edited, and `error` with exit code 1 when the server is down.

## Step 3: Check every hour

The last piece keeps the check going. It also has a fast mode, so you can see it work in seconds and not wait an hour.

- Adds: scheduler, watch command
- Connects: scheduler -> page watcher (every hour)

### Prompt

Add a long-running command that checks the page on a schedule. Read `luca describe scheduler` and `docs/examples/daemon-command.md` first, and the part on long-running commands in `luca scaffold command --tutorial`.

Scaffold a command with `luca scaffold command watch-page`, then edit the file it makes. It is thin: it uses the `pageWatcher` feature from `features/` and `container.feature('scheduler')`.

- `luca watch-page` runs `checkOnce` now and then every hour, as one named task with `scheduler.every`. `--every <time>` sets another interval, for example `30m` or `2s`.
- `--url <address>` watches another address than the one in `page-watch.json`.
- Each check prints one line: the time, the status, the address. A `changed` result also prints the added lines, and appends the same lines to the file `page-changes.log` in the project root.
- An `error` result prints its line and the watch goes on. One bad check does not stop the command.
- `--once` checks one time and exits. It does not start the scheduler.
- `--max-runs <n>` stops the task after `n` checks and lets the command return. It does not wait for a signal.
- Without `--once` and `--max-runs`, the command holds the process open with `await scheduler.run()`. On Ctrl-C it stops the task, closes the database, prints `stopped` and exits with code 0.
- Only one copy runs at a time: use `container.feature('proc').establishLock('tmp/watch-page.pid')`.

The test server is `luca serve --staticDir sample-site --port <port> --no-open`. Start it as a run on a free port for the check and stop it after.

Check it in a new process, with `--url http://localhost:<port>/page.html`:

1. Start `luca watch-page --url ... --every 2s --max-runs 4` as a run. While it runs, change the price line in `sample-site/page.html`. The output has four lines, one of them `changed`, and the command exits by itself with code 0.
2. `page-changes.log` holds the new price line.
3. `luca watch-page --once` exits after one line.

Put the price back at the end. No watcher and no server runs when you finish. In your report, give the person the one command to start the watch, and say that it works only while that command runs.

### Done when

`luca watch-page --every 2s --max-runs 4` prints four checks, shows `changed` after the test page is edited, writes the change to `page-changes.log`, and exits by itself.
