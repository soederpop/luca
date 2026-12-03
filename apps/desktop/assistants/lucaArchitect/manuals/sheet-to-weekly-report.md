---
title: Turn this spreadsheet into a weekly report
description: One command reads a sheet and writes the week's report as a file you can read and share. Code does the sums and a language model writes two sentences on top. It works first on a sample sheet with no account. Google Sheets is the last step, and it only reads.
recipe: docs/examples/structured-output-with-assistants.md
---

# Turn this spreadsheet into a weekly report

This manual builds a weekly report. It reads the rows of a sheet, adds up one week, compares it with the week before, and writes a short report to a markdown file.

It has six pieces and four steps. Two steps start with a question for you.

The first three steps use a sample sheet, a `.csv` file with two weeks of sales. They need no Google account. The last step connects Google Sheets, and only if you say so.

Code does every sum, so the numbers are the same each time. A language model writes only the two-sentence summary, and it gets the finished numbers, not the rows. Luca's Google helpers read only, so the report is a file on this computer and not a Google Doc.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| sample sheet | file | 0,0 | 4 | Two weeks of sales in `sheet-sample/sales.csv`. |
| sheet source | feature | 0,1 | 4 | Yours. Gives back the rows of the sheet. It has a `sample` mode and a `google` mode. |
| googleSheets | feature | 0,2 | 4 | Built in. Reads a Google Sheet. Only the last step uses it. |
| weekly numbers | feature | 5,0 | 4 | Yours. Adds up one week and compares it with the week before. |
| report writer | assistant | 5,1 | 4 | Yours. Writes two sentences about the numbers and changes none of them. |
| report command | command | 5,2 | 4 | `luca weekly-report`: writes the report for one week. |

## Step 1: Make a sample sheet and a sheet source

Everything after this step asks one piece for rows: the sheet source. Today it reads a sample file. Later it reads a Google Sheet, and nothing else has to change.

- Adds: sample sheet, sheet source

### Prompt

Make a sample sheet and a feature that reads it, in the current project. Read `luca scaffold feature --tutorial` first.

First write `sheet-sample/sales.csv` with exactly this content, 12 lines:

```csv
date,rep,region,product,units,amount
2026-03-02,Ana,North,Bike lock,4,120.00
2026-03-03,Ben,South,Helmet,2,90.00
2026-03-04,Ana,North,Helmet,1,45.00
2026-03-05,Cho,West,"Pump, floor",3,105.00
2026-03-06,Ben,South,Bike lock,5,150.00
2026-03-09,Ana,North,Helmet,4,180.00
2026-03-10,Ben,South,Bike lock,2,60.00
2026-03-11,Cho,West,"Pump, floor",6,210.00
2026-03-12,Ana,North,Bike lock,3,90.00
2026-03-13,Cho,West,Helmet,2,90.00
2026-03-13,Ben,South,Helmet,1,45.00
```

Then run `luca scaffold feature sheetSource` and edit `features/sheet-source.ts`:

- Options: `mode`, `'sample'` or `'google'`, default `'sample'`. `sampleFile`, default `sheet-sample/sales.csv`.
- `rows()` returns a promise of a list of objects. The first line of the sheet gives the keys, and each later line is one object. Every value is a string, as the built-in `googleSheets` helper gives them.
- The CSV reader handles a field in double quotes that has a comma in it, and a doubled double quote inside such a field. It skips empty lines. Write it in the feature. Add no package for it.
- In `google` mode, `rows()` throws an error with the text `google mode is not connected yet`. The last step replaces this.
- Read the file with `container.feature('fs')` and build paths with `container.paths`. Import nothing from `fs` or `path`.
- Give the options and the method a zod description or a JSDoc block.

Check it with `luca eval` in a new process: make `container.feature('sheetSource')`, call `rows()`, and print the number of rows, the keys of the first row, and the `product` of the fourth row.

### Done when

A new process gets 11 rows from `sheetSource` with the keys `date`, `rep`, `region`, `product`, `units` and `amount`, and the product of the fourth row is `Pump, floor`.

## Step 2: Add up one week

A report is a few sums: the total, the total for each group, and the change from the week before. You say which columns they come from, so the same piece works on your own sheet later.

- Adds: weekly numbers
- Connects: sheet source -> weekly numbers (rows)

### You decide

Which column holds the date, which column holds the number to add up, and which column do you want the totals grouped by? For the sample sheet, take `date`, `amount` and `region`.

### Prompt

Add a feature that adds up one week of the sheet. The project has a `sheetSource` feature (`features/sheet-source.ts`). Read it first.

1. Write `report-settings.json` in the project folder with the three columns the person decided: `{ "dateColumn", "amountColumn", "groupColumn", "title" }`. `title` is `Weekly report`. The person edits this file when their sheet changes.
2. Run `luca scaffold feature weeklyNumbers`, then edit `features/weekly-numbers.ts`.
   - Option: `source`, `'sample'` or `'google'`, default `'sample'`. It gets its rows from `container.feature('sheetSource', { mode: source })`, and its columns from `report-settings.json`.
   - `forWeek(weekStart)` takes the Monday of a week as `YYYY-MM-DD`. The week is that Monday to the Sunday after it. It returns a promise of:
     `{ weekStart, weekEnd, rows, total, previousTotal, change, changePercent, groups: [{ name, total, previousTotal }] }`.
   - `rows` is the number of rows in the week. `total` is the sum of the amount column in the week. `previousTotal` is the same sum for the seven days before. `change` is `total` minus `previousTotal`. `changePercent` is the change as a percent of `previousTotal`, with one decimal place, and `null` when `previousTotal` is 0.
   - `groups` has one entry for each value of the group column that has a row in either week, with the highest `total` first.
   - Compare dates as `YYYY-MM-DD` text, so the time zone of the computer changes nothing. Round every sum to two decimal places.
   - A row whose date is not a date, or whose amount is not a number, is not added. Count these rows and return the count as `skippedRows`.
   - A column in `report-settings.json` that the sheet does not have is an error. The error names the column and lists the columns the sheet has.
   - Give the option and the method a zod description or a JSDoc block.

Check it with `luca eval` in a new process: call `container.feature('weeklyNumbers').forWeek('2026-03-09')` and print the result. With the sample sheet and the columns `date`, `amount` and `region`, the numbers are: 6 rows, total 675, previous total 510, change 165, change percent 32.4, and the groups West 300 (before: 105), North 270 (before: 165), South 105 (before: 240). When the person chose other columns, work out the right numbers by hand from the 11 rows and compare.

### Done when

In a new process, `forWeek('2026-03-09')` on the sample sheet gives a total of 675, a previous total of 510 and a change of 32.4 percent for the column `amount`, or the right sums for the columns the person chose.

## Step 3: Write the report

Now the numbers become a page. The tables come straight from the code. The model adds two sentences on top, and the command checks that it did not invent a number.

- Adds: report writer, report command
- Connects: weekly numbers -> report command (numbers); report command -> report writer (asks)

### Prompt

Add an assistant that writes the summary, and a command that writes the report. The project has a `weeklyNumbers` feature (`features/weekly-numbers.ts`) and a `report-settings.json`. Read both first. Read `luca scaffold assistant --tutorial`, and `luca describe assistantsManager` and `luca describe assistant.ask` to see how code gets an assistant and asks it a question.

1. Run `luca scaffold assistant reportWriter` and edit what it makes.
   - The assistant needs no tools. Remove the example tool from `tools.ts` and leave `use` empty.
   - The system prompt in `assistants/reportWriter/CORE.md` holds these rules, in plain words: You get the numbers of one week as JSON. Write exactly two sentences. The first says the total and how it changed from the week before. The second names the group that went up the most or down the most. Use only numbers that are in the JSON, written the same way. Give no advice and no reasons.
   - Do not set a model or a provider in the assistant's files. It uses the default the person has.
2. Run `luca scaffold command weekly-report`, then edit the file it makes. The command is thin: it calls `weeklyNumbers.forWeek()`, asks the assistant, and writes one file.
   - `luca weekly-report --week <YYYY-MM-DD>`. A date that is not a Monday is moved back to the Monday of its week. With no `--week` it uses the last full week before today.
   - It writes `reports/<weekStart>.md`: an H1 with the title from `report-settings.json` and the two dates of the week, then `## Summary` with the two sentences, then `## Totals` with a table (this week, the week before, change, change in percent), then a heading with the name of the group column and a table with one line for each group (name, this week, the week before). When `skippedRows` is not 0, a last line says how many rows were skipped.
   - It asks the `reportWriter` assistant one time, with the JSON from `forWeek()` and an empty conversation. Then it checks the answer: every number in the two sentences must be a number that is in the JSON. Compare them as numbers, so `675` and `675.00` are the same. When one is not, it asks one more time. When the second answer fails too, it writes the report with the line `Summary not available.` under `## Summary` and says so in its output.
   - `--no-summary` does not call the model and leaves the `## Summary` section out.
   - `--source sample|google`, default `sample`.
   - It prints `report written: <file>`. `--json` prints `{ "file", "numbers", "summary" }` as one JSON object and nothing else.
   - A week with no row writes no file. It prints `no rows in the week of <weekStart>` and exits with code 1.

Check it in a new process: `luca weekly-report --week 2026-03-09 --no-summary`, then `luca weekly-report --week 2026-03-11`, then read `reports/2026-03-09.md`. Then run `luca weekly-report --week 2026-01-05` and see the exit code 1.

If no model answers on this computer, the step is blocked: say which provider Luca tried, and that `--no-summary` works without a model.

### Done when

`luca weekly-report --week 2026-03-11` writes `reports/2026-03-09.md` with a two-sentence summary, a totals table that shows 675 and 510 for the sample sheet, and one table line for each group. `--no-summary` writes the same tables with no model call.

## Step 4: Connect Google Sheets

This is the only step that touches a real account. It swaps where the rows come from and nothing else. The sheets helper asks Google for read-only access.

- Adds: googleSheets
- Connects: googleSheets -> sheet source (rows)

### You decide

Do you want to connect a Google Sheet now? If yes, give the link to the sheet and the name of the tab, and say which columns hold the date, the number to add up and the group. The report then reads your real rows, and the week's totals go to the language model you use. The sheet is never changed. If you are not sure, say "stay on the sample": the builder then writes the Google code and does not read your sheet.

### Prompt

Make the `google` mode of the `sheetSource` feature (`features/sheet-source.ts`) real. Read `luca describe googleAuth` and `luca describe googleSheets` first. Change no other piece: `weeklyNumbers`, `reportWriter` and the `weekly-report` command stay as they are.

1. Add the keys `spreadsheetId` and `sheetName` to `report-settings.json`. The spreadsheet ID is the part of the sheet's link between `/d/` and the next `/`. When the person gave a link, write its ID and the tab name there. When the person gave new column names, write them there too, and keep a copy of the sample's settings as `report-settings.sample.json`. When the person said to stay on the sample, leave both new keys as empty strings.
2. In `google` mode, `rows()` calls `container.feature('googleSheets').getAsJson(sheetName, spreadsheetId)` with the two values from `report-settings.json`, and returns the list it gives. It calls no other method of `googleSheets`, and it never asks for a scope that can write. An empty `spreadsheetId` is an error that says to put the sheet's ID in `report-settings.json`.
3. Add `ready()` to `sheetSource`. In `sample` mode it returns `{ ok: true }`. In `google` mode it calls `container.feature('googleAuth').tryRestoreTokens()`. When that gives `false`, it returns `{ ok: false, reason }`, where `reason` is the sign-in text below. When it gives `true`, it returns `{ ok: true, email }` with the e-mail from the `googleAuth` state.
4. In `google` mode, `rows()` calls `ready()` first and throws an error with `reason` when it is not ok. Make sure `luca weekly-report --source google` prints that reason as plain text, with no stack trace, and exits with code 1.
5. The sign-in text says these three things, in this order:
   - Make a Google OAuth client and turn on the Google Sheets API for it. The steps are in `.claude/skills/luca-framework/references/tutorials/16-google-features.md`.
   - Put `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in the file `.env` of this project.
   - Run `luca eval "await container.feature('googleAuth').authorize()"` one time and approve the read-only access in the browser.
6. Do not call `authorize()` yourself. It opens a browser and waits for the person.
7. The sample must still work after a change of columns. When `report-settings.json` now names the person's columns, make `--source sample` read `report-settings.sample.json`.

Check it in a new process:

- `luca weekly-report --week 2026-03-09 --no-summary` still writes the sample report with the total 675.
- `luca eval` that calls `container.feature('sheetSource', { mode: 'google' }).ready()` and prints the result.
- When `ready()` is not ok, the step is blocked. Put the sign-in text in your report as the thing the person must do.
- When `ready()` is ok and the person gave a sheet, run `luca weekly-report --source google --no-summary` one time. Put the week, the number of rows and the file name in your report, and not the rows.
- When the person said to stay on the sample, do not run anything with `--source google` except `ready()`.

### Done when

The sample report for the week of 2026-03-09 still shows 675. `luca weekly-report --source google` writes a report from the person's sheet, or it prints the three sign-in steps and exits with code 1.
