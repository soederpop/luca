---
title: Run a job every night and keep a log
description: Run one command at a time you choose, every night, and keep a record of each run that you can list. A sample job lets you try it before you give it a real one.
recipe: docs/examples/sqlite-job-queue.md
---

# Run a job every night and keep a log

This manual builds a night shift for one command. It runs the command at the time you choose and writes down each run: when it started, how long it took, if it worked, and what it printed.

It has seven pieces and three steps. One step starts with a question for you.

The job runs only while `luca nightly` runs and the computer is awake. A computer that sleeps at 02:00 runs nothing at 02:00. Every part also has a "run now" path, so you never wait for the night to see it work.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| the job | file | 0,0 | 4 | `job.json`: the command to run and the time to run it. |
| processManager | feature | 0,1 | 4 | Built in. Starts a command and gives back what it printed and how it ended. |
| job runner | feature | 0,2 | 4 | Yours. Runs the job one time and reports the result. |
| run log | other | 5,0 | 4 | A table in `data/jobs.db`: one row for each run. |
| job command | command | 5,1 | 4 | `luca job run` runs it now. `luca job log` lists the runs. |
| scheduler | feature | 10,0 | 4 | Built in. Runs a task at a set time, and stops it cleanly. |
| nightly command | command | 10,1 | 4 | `luca nightly`: waits for the time, runs the job, and goes on until you stop it. |

## Step 1: Say what to run, and run it one time

A job is one command and one time of day. This step saves both and shows that Luca can run the command and see how it ends.

- Adds: the job, processManager, job runner
- Connects: job runner -> processManager (starts the command)

### You decide

Which command do you want to run every night, and at what time? Write the command as you type it in a terminal. If you only want to try this out, say "make a sample": you get a small job that writes one line to a file, at 02:00.

One more thing: the checks run the job right away, one or two times. If that is not OK for your command, for example because it sends or deletes something, say "do not run it in checks". Then the checks use only the sample job.

### Prompt

Build a runner for one job in the current project. Read `luca describe processManager`, `luca describe proc` and `luca scaffold feature --tutorial` first.

1. Always write the sample job `jobs/sample-job.ts`. It runs with `luca run jobs/sample-job.ts`. It appends one line with the time to `out/nightly.txt` and prints `wrote 1 line`. When the environment variable `SAMPLE_JOB_FAIL` is set, it prints `sample job failed` to stderr and exits with code 3. It uses `container.feature('fs')` and imports nothing from `fs` or `path`.
2. Write `job.json` in the project root: `{ "name", "command", "args", "at", "runInChecks" }`.
   - `command` is the program and `args` is a list, one item for each argument. Do not keep the command as one string: a path with a space in it breaks when a string is split.
   - `at` is a cron expression with five fields. Read the `cron` part of `luca describe scheduler` for the syntax. 02:00 every night is `0 2 * * *`.
   - If the person said to make a sample: name `sample`, command `luca`, args `["run", "jobs/sample-job.ts"]`, at `0 2 * * *`, runInChecks `true`.
   - If the person gave a command: use it, with the name `nightly`. `runInChecks` is `false` when the person said not to run it in checks, and `true` in the other case.
3. Scaffold a feature with `luca scaffold feature jobRunner`, then edit the file it makes.
   - `job()` reads `job.json` through `container.feature('fs')`. `sampleJob()` returns the sample job in the same shape.
   - `runNow(job?)` is async. It runs the command to its end in the project folder and returns `{ job, ok, exitCode, startedAt, finishedAt, ms, output }`. `ok` is true when the exit code is 0. `output` is stdout and stderr together, the last 4000 characters.
   - Use the built-in helpers to run the command: `spawn` of `processManager` with the handle's `await()`, or `spawnAndCapture` of `proc`. Pass the arguments as a list. A failed command is a result, not an error: `runNow` does not throw.
   - A command that cannot start, for example a program that does not exist, gives `ok: false`, `exitCode: -1` and the reason in `output`.
   - An option `timeoutMs`, default 30 minutes. A run that takes longer is stopped and gives `ok: false` with `timed out` in `output`.
   - Give the options and each method a zod description or a JSDoc block, so `luca describe jobRunner` reads well.

Check it in a new process with `luca eval`: `runNow(sampleJob())` and print the result, then the same with `SAMPLE_JOB_FAIL=1` in the environment, then `runNow` with a program name that does not exist. If `runInChecks` is true and the job is not the sample, also run `runNow()` one time and print `ok` and `exitCode`.

### Done when

`runNow(sampleJob())` returns `ok: true` and adds a line to `out/nightly.txt`, the same run with `SAMPLE_JOB_FAIL=1` returns `ok: false` with exit code 3, and `job.json` holds the command and the time the person chose.

## Step 2: Keep a log you can list

A job that runs while you sleep needs a record. This step writes each run to a table and gives you a command to run the job now and to read the record.

- Adds: run log, job command
- Connects: job runner -> run log (one row for each run)

### Prompt

Add a log to the `jobRunner` feature in `features/`, and a command. Read `luca describe sqlite` and `docs/examples/sqlite-job-queue.md` first.

1. The feature opens `container.feature('sqlite', { path })` on `data/jobs.db`. Make the `data` folder first with `container.feature('fs')`. Make one table if it is not there: `runs (id INTEGER PRIMARY KEY, job TEXT, started_at TEXT, finished_at TEXT, ms INTEGER, exit_code INTEGER, ok INTEGER, output TEXT)`.
2. Add `runAndRecord(job?)`: it calls `runNow`, writes one row, and returns the result with the row's `id`. Add `runs(limit)`: the newest rows first, 20 when `limit` is left out, without `output`. Add `run(id)`: one row with its `output`, or null. Add `close()`, which closes the database.
3. Scaffold a command with `luca scaffold command job`, then edit the file it makes. It is thin: it uses the `jobRunner` feature. Read the parts on positionals and subcommands in `luca scaffold command --tutorial`.
   - `luca job run` runs the job in `job.json` now, records it, and prints one line: the id, `ok` or `FAILED`, the exit code, the time it took. It exits with code 1 when the run failed.
   - `luca job run --sample` does the same with the sample job.
   - `luca job log` prints the last 20 runs, newest first, one line each: the id, the job name, the start time, the time it took, `ok` or `FAILED`. With no run it prints `no runs yet`.
   - `luca job log <id>` prints that run's line and then its output. An id that is not in the table prints one line and exits with code 1.
   - `luca job log --failed` lists only the runs that failed.
   - `--json` prints the result as JSON and nothing else.
   - `luca job` with no subcommand prints the usage.

Check it, each command in a new process:

1. `luca job run --sample` prints `ok` and exits with code 0.
2. `SAMPLE_JOB_FAIL=1 luca job run --sample` prints `FAILED` and exits with code 1.
3. `luca job log` shows both runs, the failed one first.
4. `luca job log <id of the failed run>` shows `sample job failed` in its output.
5. `luca job log --failed --json` gives valid JSON with one run.

If `runInChecks` in `job.json` is true and the job is not the sample, also run `luca job run` one time and put its line in your report.

### Done when

After one good run and one failed run of the sample job, `luca job log` lists both with the right `ok` and `FAILED` marks, and `luca job log <id>` shows what the failed run printed.

## Step 3: Run it every night

The last piece waits for the time and starts the job. It has a fast mode for tests, and it stops cleanly when you tell it to.

- Adds: scheduler, nightly command
- Connects: scheduler -> job runner (at the set time)

### Prompt

Add a long-running command that runs the job on its schedule. Read `luca describe scheduler` and `docs/examples/daemon-command.md` first, and the part on long-running commands in `luca scaffold command --tutorial`.

Scaffold a command with `luca scaffold command nightly`, then edit the file it makes. It is thin: it uses the `jobRunner` feature from `features/` and `container.feature('scheduler')`.

- `luca nightly` reads `at` from `job.json` and makes one named task with `scheduler.cron`. Each time the task runs, it calls `runAndRecord` and prints the same line as `luca job run`.
- When it starts, it prints the job's command and the time of the next run, from `scheduler.nextCronDate`. After each run it prints the next time again.
- A cron expression that is not valid makes `scheduler.cron` throw. Print the reason in one line and exit with code 1.
- `luca nightly --next` prints the time of the next run and exits. It starts nothing.
- A failed run is recorded and printed, and the schedule goes on. One bad night does not stop the command.
- For tests: `--every <time>` runs the job on an interval with `scheduler.every` in place of the cron time, for example `--every 2s`. `--max-runs <n>` stops the task after `n` runs and lets the command return. It does not wait for a signal. `--sample` uses the sample job.
- Without `--max-runs`, the command holds the process open with `await scheduler.run()`. On Ctrl-C it stops the task, closes the database, prints `stopped` and exits with code 0. The scheduler does not start a new run while one is in progress.
- Only one copy runs at a time: use `container.feature('proc').establishLock('tmp/nightly.pid')`.

Check it, each command in a new process:

1. `luca nightly --next` prints a time that agrees with `at` in `job.json`, and exits.
2. `luca nightly --sample --every 2s --max-runs 2` prints two run lines and exits by itself with code 0.
3. `luca job log` shows two more runs of the sample job than before.
4. Start `luca nightly --sample --every 2s` as a run, wait for one run line, then stop it with an interrupt signal. It prints `stopped`.

No `luca nightly` runs when you finish. In your report, give the person the one command to start the night shift and the time of the next run, and say that it works only while that command runs and the computer is awake.

### Done when

`luca nightly --next` prints the next run time for the schedule in `job.json`, and `luca nightly --sample --every 2s --max-runs 2` adds two rows to `luca job log` and exits by itself.
