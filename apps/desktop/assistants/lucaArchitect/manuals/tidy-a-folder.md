---
title: Tidy a messy folder
description: Rename and organize a folder of files, safely. Luca works on a copy, shows you each change before it makes one, moves nothing until you say so, and can put everything back.
recipe: docs/examples/data-pipeline-fs-grep-sqlite.md
---

# Tidy a messy folder

This manual builds a tool that cleans up file names and puts files in folders by kind. It is built to be safe before it is built to be fast.

It has seven pieces and three steps. Two steps start with a question for you.

These are the safety rules. Every step keeps them.

- It works on a copy. Your own folder is only read.
- It shows a plan first: the old path and the new path of each file.
- It moves files only after you say "apply".
- It writes down each move, and one command puts every file back.
- It never deletes a file and never writes over one.

The manual stops at the copy. When the copy looks right, you can use it as your tidy folder. You can also run the same commands on your own folder with `--dir`. That is your decision, and you type that command yourself.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| working copy | file | 0,0 | 4 | `tidy-work/`: a copy of your folder. All changes happen here. |
| fs | feature | 0,1 | 4 | Built in. Lists, copies and moves files. |
| tidy rules | file | 5,0 | 4 | `tidy-rules.json`: how names are cleaned and which kind goes in which folder. |
| tidy planner | feature | 5,1 | 4 | Yours. Makes the plan, applies a plan, and undoes one. |
| plan command | command | 5,2 | 4 | `luca tidy-plan`: shows the old and the new path of each file. Changes nothing. |
| apply command | command | 10,0 | 4 | `luca tidy-apply`: moves the files of the plan and writes the undo file. |
| undo command | command | 10,1 | 4 | `luca tidy-undo`: reads the undo file and puts each file back. |

## Step 1: Make a safe copy

No tool touches your folder in this manual. This step makes a copy inside the project and shows that every file is in it.

- Adds: working copy, fs
- Connects: fs -> working copy (copies)

### You decide

Which folder do you want to tidy? Give its full path. If you only want to try this out, say "make a sample": you get twelve files with messy names, such as `Scan 0012 (FINAL).PDF` and `IMG_4471 copy.JPG`.

### Prompt

Make the working copy `tidy-work/` in the current project. Read the parts on `copy`, `walk` and `stat` in `luca describe fs` first. Use `container.feature('fs')` through `luca eval` or `luca run`. `luca describe fileManager` shows another way to list the files of the project with their size and extension; use it only if it helps.

1. If `tidy-work/` exists, do not change it and do not copy over it. The step is blocked: say that the folder is there, so the person can rename it or say what to do.
2. If the person gave a path: count its files and add up their size first. With more than 2000 files or more than 1 GB, the step is blocked: say the numbers and ask for a smaller folder. If the path does not exist or is not a folder, the step is blocked.
3. Copy the folder to `tidy-work/`, with its sub-folders. Copy only. Never move, rename, change or delete a thing in the person's folder.
4. If the person said to make a sample: write twelve small files to `tidy-work/`. Use messy names: capital letters, spaces, brackets, two dots, the word `copy`, extensions in capitals. Use these kinds: pdf, jpg, png, txt, csv, mp3, zip, and one file with no extension. Put two of them in a sub-folder `tidy-work/Old Stuff/`. Make two names that are the same after cleaning, for example `Report.PDF` and `report.pdf` in different folders.
5. Write `tidy-source.json` in the project root: `{ "source": "<the person's path, or sample>", "files": <count>, "copiedAt": "<ISO time>" }`.

Check it with `luca eval` in a new process: count the files in `tidy-work/` and print the first ten paths. If the person gave a path, count the files in that folder again and print both numbers.

### Done when

`tidy-work/` holds as many files as the folder the person named (or the twelve sample files), and the person's folder has the same number of files as before.

## Step 2: Make a plan

A plan is a list: this file, with this name, goes there. You can read all of it before a thing moves. If you do not like it, change the rules and plan again.

- Adds: tidy rules, tidy planner, plan command
- Connects: tidy rules -> tidy planner (how to name and where to put); tidy planner -> working copy (reads)

### Prompt

Build a planner for the folder `tidy-work/` in the current project, and a command that shows its plan. Nothing in this step moves a file. Read the parts on `walk` and `exists` in `luca describe fs` and `luca scaffold feature --tutorial` first.

1. Write `tidy-rules.json` in the project root, if it is not there:

   ```json
   {
     "folders": {
       "images": ["jpg", "jpeg", "png", "gif", "svg", "heic", "webp"],
       "documents": ["pdf", "doc", "docx", "txt", "md", "rtf", "pages"],
       "spreadsheets": ["csv", "xls", "xlsx", "numbers"],
       "audio-video": ["mp3", "wav", "m4a", "mp4", "mov"],
       "archives": ["zip", "tar", "gz", "dmg"]
     },
     "other": "other",
     "cleanNames": true
   }
   ```

2. Scaffold a feature with `luca scaffold feature tidyPlanner`, then edit the file it makes. Every method takes a folder `dir`, with the default `tidy-work`. Resolve it with `container.paths.resolve`, so a full path also works.
   - `rules()` reads `tidy-rules.json` through `container.feature('fs')`.
   - `plan(dir)` lists every file under the folder and returns the moves: `{ from, to }`, with paths from inside the folder. It changes nothing: no folder made, no file moved.
   - The new folder is the one whose list holds the file's extension, compared in lower case. A file with another extension, or with none, goes to the `other` folder.
   - With `cleanNames`, the new name is the old name in lower case; each run of spaces, underscores, brackets and other characters that are not a letter, a digit or a dash becomes one dash; dashes at the start and the end go away; the extension is in lower case. Letters with accents stay. A name that is empty after cleaning becomes `file`.
   - A file whose name starts with a dot is left out of the plan.
   - A file that is in the right place with the right name is left out of the plan.
   - Each `to` is used one time. When two files get the same `to`, or a `to` names a file that exists and does not move away, add `-2`, `-3` before the extension. Sort the files by path first, so the plan is the same each time.
   - `savePlan(dir)` makes the plan and writes it to `<dir>.plan.json` beside the folder: `{ "dir", "madeAt", "moves" }`. For the default folder that is `tidy-work.plan.json` in the project root.
   - Import nothing from `fs` or `path`.
   - Give each method a JSDoc block, so `luca describe tidyPlanner` reads well.
3. Scaffold a command with `luca scaffold command tidy-plan`, then edit it. It is thin: it uses the `tidyPlanner` feature.
   - `luca tidy-plan` saves the plan and prints it, one line for each file: `<old path>  ->  <new path>`. Then a count for each folder, the number of files that stay where they are, and the path of the plan file.
   - `--dir <folder>` plans another folder.
   - `--json` prints the plan as one JSON object and nothing else.
   - With nothing to do it prints `already tidy` and exits with code 0.

Check it in a new process: list the files of `tidy-work/` and keep the list. Run `luca tidy-plan`. List the files again: the two lists are the same. Then read `tidy-work.plan.json` with `luca eval` and print three numbers: the moves, the different `to` paths (the same number), and the `to` paths that name a file that exists and is not a `from` of the plan (zero).

Put the whole plan in your report, so the person can read it.

### Done when

`luca tidy-plan` prints an old path and a new path for each file that needs a change, no two files get the same new path, and no file in `tidy-work/` has moved.

## Step 3: Apply the plan, with a way back

Read the plan before you answer. After "apply", the files in the copy move, and each move is written down, so one command puts them all back.

- Adds: apply command, undo command
- Connects: plan command -> apply command (the plan file); apply command -> undo command (the undo file)

### You decide

Run `luca tidy-plan` and read the plan, or read it in the report of the last step. If it looks right, say "apply". If a thing is wrong, say what to change, for example "put pdf files in a folder named papers" or "do not change the names". Then you get a new plan to read, and nothing moves yet.

### Prompt

Add apply and undo to the `tidyPlanner` feature in `features/`, add two commands, and test them on a test folder. Move the files in `tidy-work/` only if the person's answer is a clear "apply". Read the part on `move` in `luca describe fs` first.

Add to the feature:

- `apply(dir)` reads `<dir>.plan.json`. Before it moves a thing, it checks every move: `from` exists, and `to` does not exist or is the `from` of another move. If one check fails, the plan is stale: it moves nothing and returns `{ ok: false, problems }`.
- It moves in two passes, so a file never lands on a file that waits to move: first each `from` to a name with `.tidy-moving` at its end in the same folder, then each of those to its `to`. Use `move` of `container.feature('fs')`. It makes folders as it needs them.
- After each file reaches its `to`, it adds the move to `<dir>.undo.json`: `{ "dir", "appliedAt", "moves": [{ "from", "to" }] }`. It writes the file after each move, so a stop in the middle leaves a correct undo file.
- If `<dir>.undo.json` exists when `apply` starts, it moves nothing and returns `{ ok: false, problems: ['undo file exists: run luca tidy-undo first, or rename the file'] }`.
- When it is done, it renames the plan file to `<dir>.plan.done.json` and returns `{ ok: true, moved }`.
- `undo(dir)` reads `<dir>.undo.json` and goes through the moves from the last to the first. For each, it moves `to` back to `from`, after it has checked that `to` exists and `from` does not. A move that fails the check is skipped and reported. When all are back, it renames the undo file to `<dir>.undo.done.json`. It returns `{ ok, restored, skipped }`.
- Apply and undo never delete a file or a folder, and never write over a file. An empty folder that is left behind stays.

Scaffold two commands with `luca scaffold command tidy-apply` and `luca scaffold command tidy-undo`, then edit them. They are thin: they use the `tidyPlanner` feature.

- `luca tidy-apply` without `--yes` prints the plan and the line `nothing moved: add --yes to apply`, and exits with code 0.
- `luca tidy-apply --yes` applies the plan and prints the number of files moved and the path of the undo file. A stale plan prints the problems and exits with code 1.
- `luca tidy-undo` puts the files back and prints the number restored. With no undo file it prints `nothing to undo` and exits with code 0. A skipped move makes it exit with code 1.
- Both take `--dir <folder>` and `--json`.

Test on a test folder first, each command in a new process. Make `tidy-test/` with six messy files, two of them with names that are the same after cleaning, and one in a sub-folder. Keep a sorted list of its file paths with the size of each. Then:

1. `luca tidy-plan --dir tidy-test`, then `luca tidy-apply --dir tidy-test`. Nothing moved.
2. `luca tidy-apply --dir tidy-test --yes`. Every file is at the `to` of the plan, the number of files is six, and `tidy-test.undo.json` lists each move.
3. `luca tidy-undo --dir tidy-test`. The sorted list of paths and sizes is the same as before step 1.
4. `luca tidy-undo --dir tidy-test` again prints `nothing to undo`.
5. Plan again, add a file at one of the `to` paths, and run `luca tidy-apply --dir tidy-test --yes`. It prints the problem, exits with code 1 and moves nothing.

Then act on the person's answer:

- If the answer is a clear "apply": run `luca tidy-plan`, then `luca tidy-apply --yes`, on the default folder `tidy-work`. Count the files in `tidy-work/` before and after: the numbers are the same. Put the count and the path of the undo file in your report, and say that `luca tidy-undo` puts everything back.
- If the answer asks for a change: change `tidy-rules.json` to do what the person said, run `luca tidy-plan`, and put the new plan in your report. Do not run `luca tidy-apply --yes` on `tidy-work`. The step is blocked: the reason is that the person must read the new plan and say "apply".
- If the answer is not clear: move nothing in `tidy-work`. The step is blocked: ask the person to say "apply" or to say what to change.

In no case run a command with `--dir` on a folder outside the project.

### Done when

On the test folder, apply then undo gives back the same file paths and sizes as before. After the person said "apply", `tidy-work/` holds the same number of files as before, each at the new path of the plan, and `tidy-work.undo.json` lists each move.
