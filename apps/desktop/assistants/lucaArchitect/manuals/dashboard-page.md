---
title: Make a dashboard page
description: Turn a file of numbers into one page with the latest values, the change since last time, and a chart for each number. Edit the file and the page follows. It opens as a tile in Luca Desktop.
recipe: docs/tutorials/31-luca-desktop-pages.md
---

# Make a dashboard page

This manual builds one page that shows your numbers. The numbers come from a file you name: a `.csv` file or a JSON file. The page shows the latest value of each number, how it changed, and a small chart. When you change the file, the page shows the new numbers.

It has six pieces and four steps. One step starts with a question for you.

Everything runs on this computer. The page loads nothing from the internet, so it works with no network.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| numbers file | file | 0,0 | 4 | Your `.csv` or JSON file, in the project's `data` folder. One row for each period. |
| numbers reader | feature | 0,1 | 4 | Yours. Reads the file and works out totals, averages and changes. |
| express server | server | 5,0 | 4 | Listens for HTTP requests. `luca serve` starts it and serves the `public` folder. |
| numbers endpoint | endpoint | 5,1 | 4 | `GET /api/numbers`: the rows and the summary, as JSON. |
| dashboard page | file | 5,2 | 4 | `public/dashboard.html`: the cards, the charts and the table. |
| page kit | other | 10,2 | 2 | Built in. The colors, type and keys of Luca Desktop, for any web page. |

## Step 1: Bring in the numbers

A dashboard needs rows: one row for each day, week or month, with a label and one or more numbers. This step puts your file in the project and writes down which column is which.

- Adds: numbers file

### You decide

Which file holds the numbers, as a full path? It can be a `.csv` file with a header row, or a JSON file with a list of records. Say also which column names the row (a date or a month) if it is not the first one. If you only want to try this out, say "make a sample" and you get twelve months of numbers for a made-up shop: revenue, orders and new customers.

### Prompt

Put the person's numbers in the folder `data/` of the current project and write down what the columns are. Use `container.feature('fs')` and `container.paths` for every file operation.

1. If the person gave a path, copy the file into `data/` under its own name. Copy only. Never move or change the person's file. If the path does not exist, or the file is not a `.csv` file or a JSON file, the step is blocked: say so.
2. If the person said to make a sample, write `data/numbers.csv` with the header `month,revenue,orders,new_customers` and twelve rows, `2025-01` to `2025-12`. Make the numbers realistic for a small shop: a slow start, a summer dip, a strong December.
3. Read the file and find the columns. The label column is the one the person named, else the first column. A number column is one in which every row holds a number. Ignore currency signs, thousands separators and a trailing `%` when you test for a number. Every other column is left out.
4. Write `dashboard.config.json` in the project root: `{ "file": "data/<name>", "title": "...", "label": "<column>", "numbers": [{ "column": "...", "title": "..." }] }`. A `title` is the column name in plain words, such as `New customers`.
5. If the file has no number column, or fewer than two rows, the step is blocked: say what you found.

Check it with `luca eval` in a new process: read `dashboard.config.json`, print the label column and the number columns, and print how many rows the file has.

### Done when

A new process prints the label column, at least one number column, and the number of rows in the file.

## Step 2: Read the file and work out the summary

The page must not do arithmetic that you cannot check. One feature reads the file and works out every figure the page shows, so you can ask it for the same figures in a terminal.

- Adds: numbers reader
- Connects: numbers file -> numbers reader (rows)

### Prompt

Scaffold a feature with `luca scaffold feature numbers`, then edit the file it makes, `features/numbers.ts`. It reads the file that `dashboard.config.json` names.

- Luca has no built-in CSV reader. Write a small one in this feature: it handles a header row, quoted values, a comma inside quotes, a doubled quote inside quotes, and both kinds of line ending. A JSON file is an array of objects, or an object with one array in it.
- `rows()` returns the rows in file order: `{ label, values }`, where `values` has one number for each number column. A cell that is empty or not a number is `null`. It is not zero.
- `summary()` returns one entry for each number column: `{ column, title, latest, previous, change, changePercent, total, average, min, max }`. `latest` is the last row that has a value and `previous` the one before it. `changePercent` is null when `previous` is zero or missing. Leave null cells out of `total`, `average`, `min` and `max`.
- `read()` returns `{ title, label, columns, rows, summary, file, updatedAt }`. `updatedAt` is the file's modified time as an ISO string, from the fs feature's `stat`.
- Each call reads the file again. Do not cache it: an edit to the file must show on the next call.
- When the file is missing or cannot be read, the methods throw an error that names the file.
- Give the options, the state and each method a zod description or a JSDoc block, so `luca describe numbers` reads well.

Check it in a new process: `luca describe numbers`, then a `luca eval` that prints `summary()`. Work out the total and the latest change of one column by hand from the file and compare. Then test the CSV reader on a text with a quoted comma and a doubled quote: write it to a file in the system's temp folder, point the feature at it through an option, and delete it after.

### Done when

`luca describe numbers` shows the feature, and the total and the change it gives for one column are the same as the ones worked out by hand from the file.

## Step 3: Serve the numbers

A page gets its data from a server. This step adds one route that gives the page everything it shows.

- Adds: express server, numbers endpoint
- Connects: numbers endpoint -> numbers reader (calls)

### Prompt

Add one HTTP route for the dashboard. Read `luca scaffold endpoint --tutorial` first, then run `luca scaffold endpoint numbers` and edit `endpoints/numbers.ts`.

- It exports `path = '/api/numbers'`.
- `get` returns what `ctx.container.feature('numbers').read()` returns.
- When `read()` throws, set `ctx.response.status(500)` and return `{ error: <the message> }`, so the page can show it.
- It has no `post`, `put` or delete handler. Remove the ones the scaffold wrote. The dashboard only reads.
- The endpoint is thin. It imports nothing.
- Do not write a server. `luca serve` is the server: it mounts every file in `endpoints/` and serves `public/`.

Check it in one new process that leaves nothing running:

- Find a free port with `container.networking.findOpenPort(4310)`.
- Start `luca serve --port <port> --no-open` as a child process with `container.feature('proc').spawn`. Without `--no-open` it opens a browser window.
- Wait until `GET /api/health` answers (the project has `endpoints/health.ts`; if it does not, wait on `GET /api/numbers`).
- Make the request with `container.client('rest', { baseURL: 'http://localhost:<port>', json: true })`. This client returns an HTTP error as a value with a `status`. It does not throw.
- `GET /api/numbers` gives the rows and a summary entry for each number column.
- Kill the child. Confirm with `container.networking.isPortOpen(<port>)` that the port is free again.

### Done when

On a server started for the check, `GET /api/numbers` answers with every row of the file and a summary for each number column, and the port is free when the check ends.

## Step 4: Draw the dashboard

This is the piece you look at. Each number gets a card with its latest value and its change, and a chart of all its rows. The page uses the look of Luca Desktop, so it fits beside your other tiles and follows the theme you picked.

- Adds: dashboard page, page kit
- Connects: dashboard page -> numbers endpoint (HTTP); page kit -> dashboard page (look and keys)

### Prompt

Make the page `public/dashboard.html`. Read `docs/tutorials/31-luca-desktop-pages.md` in the luca-framework skill's tutorials first: it lists the kit's classes, variables and keys. Read `endpoints/numbers.ts` and `luca describe numbers` for the data.

- One HTML file. No build step, no package, no chart library, nothing loaded from another site. Do not change `public/index.html`.
- Load `/_luca/desktop/kit.css` and `/_luca/desktop/kit.js`, which every Luca server serves, and put `class="al-page"` on the body. Use the kit's `al-` classes and its `--al-*` variables. Use no fixed color: the theme the person picked must reach the page.
- The page gets everything from `GET /api/numbers`, with a relative URL. It does no arithmetic of its own on the rows.
- At the top: the title from the data, and one line that says when the file last changed.
- Then one card for each number column (`al-card`): the column's title, the latest value in large type, the label of that row, and the change from the row before as a badge. Use `al-badge-good` for a rise and `al-badge-bad` for a fall. Show the total and the average in small type.
- In each card, a chart of every row of that column, drawn as inline SVG by the page's own script: a line for more than twenty rows, bars for fewer. Take the colors from the `--al-*` variables in CSS, not in the script, so a theme change needs no redraw. A row with a null value leaves a gap. Give each bar or point a `<title>` with the label and the value.
- Under the cards, every row in a table (`al-table`), newest first.
- Format numbers with `Intl.NumberFormat` and no fixed locale.
- A "Reload" button with `data-key="R"` and `data-key-label="reload numbers"` fetches the data again. The page also fetches again every 30 seconds.
- Set every value with `textContent` or SVG attributes. Never put text from the file into `innerHTML`.
- When the request fails, or the answer has an `error`, the page shows that message in one line and keeps the last good numbers on screen.
- A tile is often 600 to 900 points wide. The cards wrap to fit.

Check it in one new process that leaves nothing running, the same way as step 3: free port, `luca serve --port <port> --no-open` as a child, wait, request, kill, confirm the port is free.

- `GET /dashboard.html` answers 200, and its text names `/_luca/desktop/kit.css`, `/_luca/desktop/kit.js` and `/api/numbers`.
- `GET /_luca/desktop/kit.css` and `GET /_luca/desktop/kit.js` answer 200.
- The text of the page holds no `http://` or `https://` address of another site, and no color written as a hex value.

Say in your report how the person opens the page: run `luca serve` in the project and open `/dashboard.html`, or in Luca Desktop press `Space g` and type `/dashboard.html`. Say also that the numbers file is `data/<name>` and that an edit to it shows on the next reload.

### Done when

A server started for the check serves `/dashboard.html`, the page loads the kit and reads `/api/numbers`, it names no other site and no fixed color, and the port is free when the check ends.
