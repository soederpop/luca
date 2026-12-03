---
title: Make recordings searchable
description: Turn a folder of voice recordings into text on this computer, then find any recording by what was said in it. The audio never leaves this computer.
recipe: docs/examples/semantic-search-content-db.md
---

# Make recordings searchable

This manual builds a transcriber for one folder of recordings. Each recording becomes a text document you can read and edit. One command then finds the recordings in which some words were said.

It has seven pieces and four steps. Two steps start with a question for you.

The speech engine is whisper.cpp. It runs on this computer and sends nothing out. It has two parts: a program, which you install one time, and a speech model, which is a file that Luca downloads when you say so. Step 2 tells you how large that file is before anything is downloaded.

The transcripts hold the words only. They do not hold the time at which each word was said.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| recordings | file | 0,0 | 4 | The audio files, in the project's `recordings` folder. |
| whisperCli | feature | 0,1 | 4 | Built in. Turns speech into text on this computer. |
| transcriber | feature | 0,2 | 4 | Yours. Takes one recording and writes one transcript. |
| transcripts | file | 5,0 | 4 | One markdown file for each recording, in `docs/transcripts`. |
| contentDb | feature | 5,1 | 4 | Built in. Reads the transcripts as a collection and searches them. |
| transcribe command | command | 10,0 | 2 | `luca transcribe-recordings`: transcribes every new recording. |
| search command | command | 10,1 | 2 | `luca find-said`: shows the recordings in which some words were said. |

## Step 1: Bring in the recordings

The transcriber works on one folder. This step puts your recordings there and shows that Luca sees each one.

- Adds: recordings

### You decide

Which folder holds the recordings, as a full path? If you only want to try this out, say "make a sample" and you get three short voice memos that the computer speaks itself: one about a dentist appointment, one about a shopping list, one about an idea for a garden.

### Prompt

Put the person's recordings in the folder `recordings/` of the current project. Use `container.feature('fs')` and `container.paths` for every file operation.

1. If the person gave a folder path, copy every `.wav`, `.mp3`, `.flac`, `.ogg` and `.m4a` file from it into `recordings/`. Copy only. Never move, change or delete a file in the person's folder. If the path does not exist or holds no such file, the step is blocked: say so.
2. If the person said to make a sample, write three scripts of two or three sentences each: a dentist appointment with a day and a time, a shopping list with five items, an idea for a garden with two plant names. Use plain words that a speech engine hears well. Save them in `recordings/sample-scripts.json` as `[{ "file", "text" }]`.
3. Make one audio file for each script: `recordings/dentist.wav`, `recordings/shopping.wav`, `recordings/garden.wav`.
   - On macOS, the system voice makes them with no account: run `say -o <file> --data-format=LEI16@16000 "<text>"` through `container.feature('proc')`. `container.feature('os').platform` says which system this is.
   - On another system, read `luca describe tts`. That helper needs a `RUNPOD_API_KEY`. Use it only when the key is set. Do not ask for a key and do not make an account.
   - When neither works, the step is blocked: say that the sample needs macOS or a text-to-speech key, and ask the person for a folder with one real recording.
4. Add `recordings/` to `.gitignore` if it is not there. Recordings are large and can be private.

Check it with `luca eval` in a new process: print the name and the size in bytes of each file in `recordings/`.

### Done when

A new process lists every recording in `recordings/`, and no file has a size of zero.

## Step 2: Get the speech engine ready

The engine needs its program and one speech model. This step looks at what is on this computer, gets the model if you agreed to it, and proves the engine works on one recording.

- Adds: whisperCli

### You decide

Two things. Which language are the recordings in? And if this computer has no speech model yet, which one may Luca download? The choices for English are `tiny.en` (about 75 MB, fast, makes more mistakes), `base.en` (about 142 MB, a good start) and `small.en` (about 466 MB, slower, better with names and accents). For another language, take `base` (about 142 MB) or `small` (about 466 MB). If you are not sure, say "English, base.en". Say "no download" if you want none: the step then stops and tells you what is missing.

### Prompt

Make the built-in `whisperCli` feature ready and prove it on one recording. Read `luca describe whisperCli` first.

1. In a `luca eval`, read these getters of `container.feature('whisperCli')`: `binaryPath`, `installedModels`, `modelPath`, `problem`.
2. If `binaryPath` is null, the step is blocked. Do not install the program yourself. Tell the person what `problem` says: on macOS it is `brew install whisper-cpp`. Then stop.
3. If the model the person chose is in `installedModels`, use it and download nothing.
4. If it is not there and the person agreed to a download, call `downloadModel('<name>')` with the name they chose. Run it as a run and wait for it. Say in your report that the download happened, and the size of the file.
5. If the person said "no download" and no model is installed, the step is blocked: say which model is missing and how large it is.
6. Write `recordings.config.json` in the project root: `{ "model": "<name>", "language": "<code>" }`. The language is a short code such as `en` or `de`, or `auto`.

Check it with `luca eval` in a new process: make `container.feature('whisperCli', { model, language })` from `recordings.config.json`, print `problem`, then read the smallest `.wav` file in `recordings/` with `container.feature('fs').readFile(path, null)` and print what `transcribe()` returns for it. Pass `null` as the encoding: without it the audio bytes are damaged. If `recordings/` has no `.wav` file, make a short one for this test in the system's temp folder, the way step 1 does, and remove it after.

### Done when

In a new process, `problem` is null and one recording comes back as readable text.

## Step 3: Turn each recording into a document

Each recording becomes one markdown file. A person can read and correct it, and code can query it. A recording that has a transcript is not done again, so the command is safe to run each time you add files.

- Adds: transcriber, transcripts, transcribe command
- Connects: recordings -> transcriber (audio); whisperCli -> transcriber (text)

### Prompt

Build the feature that writes transcripts and a command that runs it on the folder. Load the `contentbase-models` skill first, and read `luca describe whisperCli` again.

1. In `docs/models.ts`, add a model named `Transcript` with the prefix `transcripts`. Keep what the file already has. Its frontmatter holds `source` (the recording's path in the project), `words` (a number) and `transcribedAt` (an ISO time).
2. Scaffold a feature with `luca scaffold feature transcriber`, then edit `features/transcriber.ts`.
   - It makes `container.feature('whisperCli', { model, language, timeoutMs })` from `recordings.config.json`. The default `timeoutMs` is 120000, which stops a long recording. Set it to 30 minutes.
   - `transcribe(file)` reads the recording as bytes, gets the text, and writes `docs/transcripts/<name>.md`, where `<name>` is the file name without its ending, in lowercase with dashes. The H1 is the file name. The body is the text, in paragraphs of about five sentences.
   - whisper-cli reads WAV, FLAC and OGG files. The feature sends an MP3 through only when the file starts with an ID3 tag. For an `.m4a` file, and for an `.mp3` file that fails, convert the file to a 16 kHz mono WAV in the system's temp folder first, and remove that WAV after. On macOS, `afconvert -f WAVE -d LEI16@16000 -c 1 <in> <out>` does it. On another system use `ffmpeg` when `container.feature('os').whichCommand('ffmpeg')` finds it. Run them through `container.feature('proc')`. Install nothing.
   - A file that cannot be read or converted is not an error for the whole run. `transcribe` returns `{ file, ok: false, why }` for it.
   - `pending()` returns the recordings that have no transcript yet.
   - Give the options, the state and each method a zod description or a JSDoc block.
3. Scaffold a command with `luca scaffold command transcribe-recordings`, then edit it. It is thin: it uses the `transcriber` feature and imports nothing from `fs` or `path`.
   - It transcribes each pending recording, one at a time, and prints one line each: the file name, the number of words, the seconds it took. A skipped file prints `skipped` and why.
   - `--force` does every recording again.
   - With nothing to do it prints `nothing new` and exits with code 0.

Run `luca transcribe-recordings`, then run it a second time. Then check with `luca eval` in a new process: query the `Transcript` model through `container.feature('contentDb')` and print the title and the word count of each document. If `recordings/sample-scripts.json` exists, print for each sample how many words of its script are in its transcript.

### Done when

Every readable recording has a file in `docs/transcripts/`, a second run prints `nothing new`, and a new process lists the transcripts by title.

## Step 4: Search what was said

The last piece is the one you use. You type some words, and you get the recordings in which they were said, with the sentence around them.

- Adds: contentDb, search command
- Connects: transcripts -> contentDb (text); search command -> contentDb (words)

### Prompt

Add a command that searches the transcripts. Read the search methods in `luca describe contentDb` first, and `luca describe semanticSearch` and `luca describe grep`.

1. Scaffold a command with `luca scaffold command find-said`, then edit the file it makes. It is thin: it uses `container.feature('contentDb')` and `container.feature('grep')`, and imports nothing from `fs` or `path`.
2. `luca find-said <words>` first tries the search that contentDb gives, limited to the `Transcript` model. That search builds its index when needed, and the index needs an embedding provider. Do not install or download one. When the search throws because no provider is there, fall back to `container.feature('grep').search({ pattern, path: 'docs/transcripts', ignoreCase: true, fixedStrings: true })`.
3. The first line of output says which kind of search ran: `search: by meaning` or `search: exact words`.
4. Then it prints the five best matches, one per line: the recording's file name (the `source` of the transcript) and a snippet of at most 120 characters around the match.
5. `--json` prints `{ "kind", "matches" }` as one JSON object and nothing else.
6. With no match it prints `no match` and exits with code 0. With no words it prints one line of usage and exits with code 1.
7. It changes no file in `docs/transcripts` or `recordings`.

Check it in a new process: pick a word or phrase that is in exactly one transcript and run `luca find-said` with it, then run it with words that are in no transcript. Say in your report which kind of search works on this computer.

### Done when

`luca find-said` with a phrase from one recording shows that recording first, and words that no recording holds give `no match`.
