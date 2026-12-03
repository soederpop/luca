---
title: Keep a client list with a form
description: A small database of your clients on this computer, with a page to add, find, change and remove them. You decide what to keep about each client. No account and no network.
recipe: docs/examples/full-stack-slice.md
---

# Keep a client list with a form

This manual builds a client list you own. The clients are in one database file on this computer. A page in your browser, or in Luca Desktop, has a form to add a client and a list to find, change and remove one. A command does the same from a terminal and writes a backup.

It has six pieces and four steps. One step starts with a question for you.

Nothing in this manual sends your clients anywhere. The page works only while the server runs on this computer.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| clients table | other | 0,0 | 4 | A sqlite table in `data/clients.sqlite`: one row for each client. |
| client book | feature | 0,1 | 4 | Yours. The one place that adds, finds, changes and removes clients. |
| clients command | command | 0,2 | 2 | `luca clients`: list, find and back up the clients from a terminal. |
| express server | server | 5,0 | 4 | Listens for HTTP requests. `luca serve` starts it and mounts every file in `endpoints/`. |
| clients endpoint | endpoint | 5,1 | 4 | The routes under `/api/clients` that the page calls. |
| form page | file | 5,2 | 4 | `public/clients.html`: the form and the list. |

## Step 1: Decide what to keep, and make the table

A client is one row. The columns are the things you want to know about each client. This step makes the table and the one piece of code that is allowed to touch it.

- Adds: clients table, client book
- Connects: client book -> clients table (rows)

### You decide

What do you want to keep about each client? Give a list of fields, and say which ones a client must have. If you are not sure, start with these: **name** (required), **company**, **e-mail**, **phone**, **notes**.

### Prompt

Make a feature that keeps the person's clients in a sqlite table. Run `luca scaffold feature clientBook`, then edit the file it makes, `features/client-book.ts`. Read `luca describe sqlite` first.

- The database is `data/clients.sqlite` in the project. An option `dbPath` sets another file; the default is `container.paths.resolve('data', 'clients.sqlite')`. Make the folder with `container.feature('fs')` if it is missing. Open the database with `container.feature('sqlite', { path })`.
- The table is `clients`. Its columns are `id` (integer primary key), one text column for each field the person named, `created_at` and `updated_at` (ISO times). Create it when it does not exist. Use only the fields the person named. Column names are lowercase with underscores.
- A getter `fields` returns the fields in order: `{ name, label, required, long }`. `name` is the column. `label` is the person's own word for it. `long` is true for a field that holds more than one line, such as notes.
- `add(data)` checks the required fields, trims the values, inserts a row and returns the client. A missing required field throws an error that names the field.
- `list({ search })` returns the clients ordered by the first field. With `search`, it returns the clients that have that text in any field, ignoring case.
- `get(id)` returns one client, or null.
- `update(id, data)` changes the fields that `data` names and returns the client, or null when the id does not exist.
- `remove(id)` deletes the row and returns true, or false when the id does not exist.
- Pass every value to sqlite as a parameter (`?` placeholders, or the `sql` tagged template). Never build SQL text from a value.
- Give the options, the state and each method a zod description or a JSDoc block, so `luca describe clientBook` reads well.
- Add `data/` to `.gitignore` if it is not there: the client list is private.

Check it with `luca eval` in a new process. Make the feature with a `dbPath` in the system's temp folder (`container.paths.resolve(container.feature('os').tmpdir, ...)`), so the check does not touch the person's list. Add two made-up clients, list them, search for one, change one, remove one, and try to add one with a required field missing. Then delete the temp file. Run `luca describe clientBook` too.

### Done when

In a new process, a client can be added, found by a search, changed and removed, and a client with a required field missing is refused with a message that names the field.

## Step 2: Put the list on a server

A page cannot open a database file. It asks a server, and the server asks the client book. This step adds the routes the page needs.

- Adds: express server, clients endpoint
- Connects: clients endpoint -> client book (calls)

### Prompt

Add the HTTP routes for the client list. Read `luca scaffold endpoint --tutorial` first, then `luca describe clientBook` for the fields and methods of the feature from step 1.

1. Run `luca scaffold endpoint clients`, then edit `endpoints/clients.ts`. It exports `path = '/api/clients'`.
   - `get` takes an optional `search` and returns `{ fields, clients, total }`. `fields` is the feature's `fields`.
   - `post` adds a client and returns it. Export a zod `postSchema` with one entry for each field of the feature, so a request with a required field missing answers 400.
2. Make `endpoints/clients/[id].ts`. It exports `path = '/api/clients/:id'`. The id is in `ctx.params`.
   - `get` returns the client. `put` changes it and returns it. The delete handler removes it and returns `{ removed: true }`. `delete` is a reserved word: export it the way the tutorial shows.
   - When the id does not exist, set `ctx.response.status(404)` and return `{ error: 'no such client' }`.
3. The endpoints are thin. They use `ctx.container.feature('clientBook')` and hold no SQL. They import nothing but `zod`.
4. Do not write a server. `luca serve` is the server: it mounts every file in `endpoints/`.

Check it in one new process that leaves nothing running:

- Find a free port with `container.networking.findOpenPort(4310)`.
- Start `luca serve --port <port> --no-open` as a child process with `container.feature('proc').spawn`. Without `--no-open` it opens a browser window.
- Wait until `GET /api/health` answers (the project has `endpoints/health.ts`; if it does not, wait on `GET /api/clients`).
- Make the requests with `container.client('rest', { baseURL: 'http://localhost:<port>', json: true })`. This client returns an HTTP error as a value with a `status`. It does not throw.
- Add a client named `Check Person`, list with `search=Check`, change it, read it, delete it, read it again (404), and post one with a required field missing (400).
- Kill the child. Confirm with `container.networking.isPortOpen(<port>)` that the port is free again.

The check adds only `Check Person` and removes it. Confirm at the end that no client with that name is left.

### Done when

On a server started for the check, a client can be added, found, changed and removed over HTTP, a missing id answers 404, a missing required field answers 400, and the port is free when the check ends.

## Step 3: Add the page with the form

This is the piece you look at. The form adds a client. The list under it shows every client, and a search box narrows it.

- Adds: form page
- Connects: form page -> clients endpoint (HTTP)

### Prompt

Make the page `public/clients.html` for the routes from step 2. Read `endpoints/clients.ts`, `endpoints/clients/[id].ts` and `luca describe clientBook` first, and `docs/tutorials/31-luca-desktop-pages.md` in the luca-framework skill's tutorials for the look.

- One HTML file. No build step, no package, nothing loaded from another site. Do not change `public/index.html`.
- Load `/_luca/desktop/kit.css` and `/_luca/desktop/kit.js`, which every Luca server serves, and put `class="al-page"` on the body. Use the kit's `al-` classes for the inputs, buttons and table, and its `--al-*` variables for every color. Use no fixed color.
- The page gets the fields from `GET /api/clients` and builds the form from them: one labelled input for each field, a textarea for a `long` field, a mark on the required ones. So a later change to the fields needs no change to the page.
- "Add client" posts the form. On success the form empties and the new client shows in the list. On a 400 the page shows which field is wrong, next to that field.
- The list is a table with one column for each field. A search box above it calls `GET /api/clients?search=` as the person types, with a short delay.
- Each row has "Edit" and "Remove". Edit puts the client in the form and the button becomes "Save changes", which sends `PUT`. Remove asks "Remove <name>?" first, then sends `DELETE`.
- Set every value in the page with `textContent` or an input's `value`. Never put a client's text into `innerHTML`.
- All requests go to relative URLs, so the page works on any port.
- With no client yet, the list says "No clients yet. Add the first one above."

Check it in one new process that leaves nothing running, the same way as step 2: free port, `luca serve --port <port> --no-open` as a child, wait, request, kill, confirm the port is free.

- `GET /clients.html` answers 200, and its text names `/_luca/desktop/kit.css` and `/api/clients`.
- `GET /_luca/desktop/kit.css` answers 200.
- The text of the page holds no `http://` or `https://` address of another site.

Say in your report how the person opens the page: run `luca serve` in the project and open `/clients.html`, or in Luca Desktop press `Space g` and type `/clients.html`.

### Done when

A server started for the check serves `/clients.html`, the page loads the kit and calls only `/api/clients` routes, and the port is free when the check ends.

## Step 4: Add a command for the terminal and for backups

The page is for daily work. The command is for a quick look, and for a backup you can open in a spreadsheet. It needs no server: it uses the client book directly.

- Adds: clients command
- Connects: clients command -> client book (calls)

### Prompt

Scaffold a command with `luca scaffold command clients`, then edit the file it makes. Read `luca scaffold command --tutorial` for how a command reads the words after its name, and `luca describe clientBook`. The command is thin: it uses the `clientBook` feature, and imports nothing from `fs` or `path`.

- `luca clients` prints every client, one per line: the id, then the first two fields.
- `luca clients find <words>` prints the clients that match, the same way. With no match it prints `no match` and exits with code 0.
- `luca clients show <id>` prints every field of one client, one per line as `label: value`. An id that does not exist prints one line and exits with code 1.
- `luca clients export <file>` writes every client to a CSV file with a header row of the field names. Put a value in double quotes when it holds a comma, a quote or a line break, and double any quote inside it. It prints the number of clients written. Write the file with `container.feature('fs')`.
- `--json` on `luca clients` and `luca clients find` prints the clients as one JSON array and nothing else.
- A `--db <path>` option passes `dbPath` to the feature, so a check can use a temp file.
- The command adds, changes and removes nothing.

Check it in a new process with a temp database: add two made-up clients through the feature with `luca eval`, one with a comma in a field. Then run `luca clients --db <temp>`, `luca clients find` with a word from one of them, `luca clients show 1 --db <temp>`, and `luca clients export <temp>.csv --db <temp>`. Read the CSV back and confirm it has a header and two rows. Delete both temp files.

### Done when

`luca clients` lists the clients, `find` shows only the ones that match, and `export` writes a CSV file with a header row and one row for each client.
