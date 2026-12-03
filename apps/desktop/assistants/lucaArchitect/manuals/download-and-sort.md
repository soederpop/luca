---
title: Download files and sort them
description: Give Luca a list of web addresses. It downloads each file and puts it in a folder by its kind. A set of sample files on this computer lets you try it with no network.
recipe: docs/examples/data-pipeline-fs-grep-sqlite.md
---

# Download files and sort them

This manual builds two tools that work as a pair. The first takes a list of web addresses and downloads each file. The second looks at the files and moves each one to the folder where it belongs.

It has seven pieces and four steps. Two steps start with a question for you.

All the work is done in two folders of the project: `downloads` and `sorted`. No file outside the project is changed. A file is never deleted and never written over.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| download list | file | 0,0 | 4 | `download-list.json`: the addresses of the files you want. |
| downloader | feature | 0,1 | 4 | Built in. Gets one file from an address and saves it. |
| file fetcher | feature | 0,2 | 4 | Yours. Goes through the list, and knows what it has got before. |
| fetch command | command | 0,3 | 4 | `luca fetch-files`: downloads what is new on the list. |
| sort rules | file | 5,0 | 4 | `sort-rules.json`: which kind of file goes in which folder. |
| file sorter | feature | 5,1 | 4 | Yours. Makes a plan first: this file goes there. Then it moves. |
| sort command | command | 5,2 | 4 | `luca sort-files`: shows the plan, and moves the files when you say so. |

## Step 1: Make the list

The list is a file you can read and edit. This step writes it and builds the piece that downloads each address on it.

- Adds: download list, downloader, file fetcher
- Connects: file fetcher -> downloader (one address at a time)

### You decide

Which files do you want to download? Paste their web addresses, one on each line. If you only want to try this out, say "make a sample": you get six small files of different kinds, served from a folder on this computer, so no network is needed.

### Prompt

Build a fetcher for a list of files in the current project. Read `luca describe downloader` and `luca scaffold feature --tutorial` first.

1. Always make the test files in `sample-files/`: `notes.txt`, `report.md`, `prices.csv`, `data.json`, `logo.svg`, `photo.png`. Each is small and valid for its kind. For the PNG, write the bytes of a 1 by 1 pixel image through `container.feature('fs')`.
2. Write `download-list.json` in the project root: `{ "sample", "port", "urls" }`.
   - If the person gave addresses: `sample` is false, `port` is null, and `urls` holds the addresses as given. Leave out lines that are not an `http` or `https` address, and name them in your report.
   - If the person said to make a sample: `sample` is true, `port` is a free port you find from 4420, and `urls` holds `http://localhost:<port>/<name>` for the six test files.
3. Scaffold a feature with `luca scaffold feature fileFetcher`, then edit the file it makes.
   - `list()` reads `download-list.json` through `container.feature('fs')`.
   - `fetchAll(urls?)` is async. It downloads each address to the folder `downloads/` and returns one result for each: `{ url, file, status, bytes, error }`. `status` is `saved`, `skipped` or `failed`.
   - Use `downloadFile` of `container.feature('downloader')`, not `download`. `downloadFile` throws for a 404 or an empty answer, so an error page is never saved as a file. Catch the error for each address: one bad address does not stop the others.
   - `downloadFile` does not make the target folder. Make `downloads/` first.
   - The file name is the last part of the address path, decoded, without the query. An address with no file name gets `download-<n>`. When a file of that name is in `downloads/`, add `-2`, `-3` before the extension. Never write over a file.
   - The fetcher keeps what it has downloaded in `data/fetched.json`: the address and the file name. An address in that file is `skipped`. An option `force` downloads it again, under a new name.
   - Import nothing from `fs` or `path`. Use `container.feature('fs')` and `container.paths`.
   - Give the options and each method a zod description or a JSDoc block, so `luca describe fileFetcher` reads well.

The test server is `luca serve --staticDir sample-files --port <port> --no-open`. Start it as a run for the check and stop it after the check. Leave no process running.

Check it in a new process, with the test server on a free port: `luca eval` that calls `fetchAll` with the addresses of two test files and one address that does not exist on the server, and prints the results. Then call it again and print the results. Then list `downloads/`.

### Done when

The first `fetchAll` gives two `saved` and one `failed`, the second gives two `skipped`, and `downloads/` holds exactly the two files.

## Step 2: Download from the terminal

One command reads the list and gets what is new. You can add an address to the list at any time and run it again.

- Adds: fetch command
- Connects: fetch command -> file fetcher (the list)

### Prompt

Scaffold a command with `luca scaffold command fetch-files`, then edit the file it makes. It is thin: it uses the `fileFetcher` feature from `features/`.

- `luca fetch-files` downloads every address in `download-list.json` and prints one line for each: the status, the file name, the size, or the reason it failed. It ends with a count: `4 saved, 2 skipped, 0 failed`.
- `--force` downloads the addresses it has got before, under new names.
- `--json` prints the results as one JSON array and nothing else.
- It exits with code 1 when an address failed, and code 0 in the other cases. An empty list prints `the list is empty` and exits with code 0.

Read `download-list.json` before the check. When `sample` is true, the files come from this computer: start `luca serve --staticDir sample-files --port <the port in the file> --no-open` as a run before the check, and stop it after. If that port is in use, find a free one and write it to the file, in `port` and in each address. Leave no process running.

Check it, each command in a new process: `luca fetch-files`, then `luca fetch-files` again, then `luca fetch-files --json`. If `sample` is false, the files come from the network: if the network is down, the step is blocked, say so.

### Done when

`luca fetch-files` saves every file on the list to `downloads/`, and a second run prints `skipped` for each one and downloads nothing.

## Step 3: Decide where things go

Sorting needs rules. This step writes yours to a file and builds the piece that makes a plan from them. A plan changes nothing.

- Adds: sort rules, file sorter
- Connects: sort rules -> file sorter (which folder)

### You decide

How do you want the files sorted? If you are not sure, take this: by kind, in four folders. **images** (png, jpg, gif, svg), **documents** (pdf, txt, md, doc), **data** (csv, json, xlsx), and **other** for the rest. You can also name your own folders and say which kinds of file go in each.

### Prompt

Build a sorter that plans before it moves. Read the parts on `walk`, `move` and `exists` in `luca describe fs` first.

1. Write `sort-rules.json` in the project root with the person's rules: `{ "folders": { "<folder>": ["<extension>", ...] }, "other": "<folder>" }`. Extensions are lower case with no dot. A file whose extension is in no list goes to the `other` folder. If the person's rules put one extension in two folders, the step is blocked: say which one.
2. Scaffold a feature with `luca scaffold feature fileSorter`, then edit the file it makes.
   - `rules()` reads `sort-rules.json` through `container.feature('fs')`.
   - `plan()` lists the files in `downloads/` and returns one move for each: `{ from, to }`, with paths from the project root. `to` is `sorted/<folder>/<file name>`. The extension is compared in lower case. Files whose name starts with a dot are left out.
   - Two files never get the same `to`, and a `to` never names a file that exists. In both cases, add `-2`, `-3` before the extension.
   - `plan()` changes nothing: it makes no folder and moves no file.
   - `apply(moves)` moves each file with `move` of `container.feature('fs')`, after it has checked that `from` exists and `to` does not. A move that fails that check is not done and is reported. It returns `{ moved, skipped }`. It never deletes and never writes over a file.
   - Import nothing from `fs` or `path`.
   - Give each method a JSDoc block, so `luca describe fileSorter` reads well.

Check it in a new process with `luca eval`: make sure `downloads/` holds files (if it is empty, copy the files of `sample-files/` into it), print `plan()`, and then list `downloads/` again to show that nothing moved. Do not call `apply` in this step.

### Done when

`plan()` gives one move for each file in `downloads/`, each to the folder the rules name, and the files are still in `downloads/` after it.

## Step 4: Sort from the terminal

The last piece shows you the plan and moves the files when you add one word. Download, look, sort: three commands.

- Adds: sort command
- Connects: sort command -> file sorter (plan, then move)

### Prompt

Scaffold a command with `luca scaffold command sort-files`, then edit the file it makes. It is thin: it uses the `fileSorter` feature from `features/`.

- `luca sort-files` prints the plan, one line for each file: `<from>  ->  <to>`, then a count for each folder. It moves nothing. Its last line says: `run luca sort-files --apply to move them`.
- `luca sort-files --apply` makes the plan, moves the files, and prints one line for each move and a count. A move that was skipped prints its reason.
- With nothing to sort it prints `nothing to sort` and exits with code 0.
- `--json` prints the plan or the result as JSON and nothing else.
- It exits with code 1 when a move was skipped.

The files in `downloads/` are copies that this project downloaded, so the check can move them. Make sure `downloads/` holds files first (if it is empty, copy the files of `sample-files/` into it).

Check it, each command in a new process:

1. `luca sort-files` prints the plan, and `downloads/` still holds every file.
2. `luca sort-files --apply` moves them. List `sorted/` with its folders.
3. `luca sort-files` prints `nothing to sort`.
4. Copy one file of `sample-files/` into `downloads/` under a name that is already in `sorted/`. `luca sort-files --apply` gives it a name with `-2`, and the first file is not changed.

Count the files before and after: the number in `downloads/` plus `sorted/` is the same after each command, except for the one file you added in check 4.

### Done when

`luca sort-files` prints a plan and moves nothing, `luca sort-files --apply` puts each file in the folder its rule names, and a second file of the same name gets `-2` and writes over nothing.
