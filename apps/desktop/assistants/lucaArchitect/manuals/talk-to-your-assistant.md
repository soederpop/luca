---
title: Talk to your assistant
description: Ask a question out loud and hear the answer. You build it in parts that are checked with sound files, so each part is proved before a microphone is used. The last check is yours, by ear.
recipe: docs/examples/custom-feature-authoring.md
---

# Talk to your assistant

This manual builds a voice for an assistant. Speech goes in, the assistant answers, and the answer comes back as speech.

It has seven pieces and five steps. Two steps start with a question for you.

A builder cannot speak and cannot hear. So each step is checked with files: text in and a sound file out, or a sound file in and text out. That proves the parts work. It does not prove that the voice sounds good. You find that out when you play the last file, and that part is yours.

The sample path uses the voice that is built into macOS and a speech-to-text program that runs on this computer. It needs no account and no key. The speech-to-text program needs one download, and step 4 asks you before it starts.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| helper | assistant | 0,0 | 4 | Yours. Answers in one or two short sentences that sound right when spoken. |
| voiceProviders | feature | 5,0 | 4 | Built in. Knows every speech engine on this computer and which ones are ready. |
| voice out | feature | 5,1 | 2 | Yours. Turns a text into a sound file, with the voice you chose. |
| whisperCli | feature | 7,1 | 2 | Built in. Turns a sound file into text on this computer. Nothing leaves it. |
| speak command | command | 0,1 | 2 | `luca speak`: a typed question in, a spoken answer out. |
| hear command | command | 2,1 | 2 | `luca hear`: a sound file in, the words it holds out. |
| talk command | command | 0,2 | 4 | `luca talk`: a spoken question in, a spoken answer out. |

## Step 1: Make an assistant that answers for the ear

A written answer and a spoken answer are not the same. A list, a heading or a long sentence is hard to follow when you only hear it. This assistant writes for the ear.

- Adds: helper

### Prompt

Make an assistant named `helper`. Read `luca scaffold assistant --tutorial` first, then run `luca scaffold assistant helper` and edit what it makes.

- The system prompt in `assistants/helper/CORE.md` holds these rules, in plain words:
  1. Your answers are read out loud. Answer in one or two short sentences.
  2. Use plain text only. No lists, no headings, no asterisks, no code, no links, no emoji.
  3. Write numbers and times the way a person says them.
  4. When you do not know, say so in one sentence.
- Give it no tools. Remove the example tool from `assistants/helper/tools.ts`, and keep the file valid with an empty `schemas` object.
- Do not set a provider or a model in the assistant's files. It uses the default the person has.
- Leave `voice.yml` as the scaffold made it. This manual does not use it.

Check it in a new process:

```
luca eval "await container.feature('assistantsManager').testAssistant({ name: 'helper', message: 'Why is the sky blue?' })"
```

Put the reply in your report.

If no model answers on this computer, the step is blocked: say which provider Luca tried.

### Done when

In a new process, the helper answers a question in at most two sentences, with no markdown characters in the reply.

## Step 2: Choose a voice

Text-to-speech is the part that speaks. Luca knows several engines. Some need an account, some need a program that runs on this computer. macOS has a voice of its own that needs nothing.

- Adds: voiceProviders, voice out

### You decide

Which voice speaks the answers? If you are not sure, say "the Mac voice": it is built into macOS, it is free, and it needs no account and no download. It sounds a little flat. If you have a speech engine set up in Luca (ElevenLabs, Kokoro, VoiceBox, OpenAI), you can name it. An engine with an account can cost money for each answer.

### Prompt

Make a feature that turns text into a sound file with the voice the person chose. Read `luca describe voiceProviders`, `luca describe voiceProviders.setupView` and `luca describe voiceProviders.sample` first.

1. Find out what is ready. In `luca eval`, call `await container.feature('voiceProviders').setupView()` and read its `engines`. An engine can be used when its `kind` is `tts` and its `status` is `ready`. Do not use `list()` for this: it does not ask a local server if it runs.
2. Scaffold the feature with `luca scaffold feature voiceOut`, then edit the file it makes.
   - Option `engine`, a string. Its default is the person's choice: `mac` for the Mac voice, or the id of the engine they named. Later steps read this default from the file, so write it there.
   - Option `outputDir`, default `out`.
   - `speak(text, name)` writes `<outputDir>/<name>.wav` and returns `{ file, engine, ms }`. Make the folder first with `container.feature('fs')`.
   - With `engine: 'mac'`, run the macOS program `say` through `container.feature('proc').spawnAndCapture`: `say -o <file> --data-format=LEI16@16000 <text>`. That writes a WAV file, 16 kHz, mono. Pass the text as one argument in the array. Do not build a shell string.
   - With any other engine, call `container.feature('voiceProviders').sample(engine, { text })` and write the `wav` bytes it returns with `container.feature('fs').writeFileAsync(file, Buffer.from(wav))`.
   - `ready()` returns `{ ok, why }`: for `mac`, whether `say` is on this computer (`container.feature('os').platform` is `darwin`); for an engine, whether `setupView()` says `ready`.
   - Give the options and each method a zod description or a JSDoc block, so `luca describe voiceOut` reads well.
3. Import nothing from `fs`, `path` or `child_process`. Use `container.feature('fs')`, `container.paths` and `container.feature('proc')`.
4. Save no key and change no speech setting of the person. Do not call `choose()`, `saveKey()`, `addServer()` or `removeProvider()`.

If the person named an engine that is not `ready`, the step is blocked: say its status, and say that the Mac voice works with no setup. If the person chose the Mac voice and this computer is not a Mac, the step is blocked.

Check it in a new process: `luca describe voiceOut`, then

```
luca eval "await container.feature('voiceOut').speak('The shop opens at nine in the morning.', 'check')"
```

Then prove the file is sound: on a Mac run `afinfo out/check.wav` and put its data format and its duration in your report.

### Done when

`out/check.wav` is a WAV file with a duration of more than one second, made in a new process by `voiceOut`.

## Step 3: Hear an answer

Now the two parts join. You type a question, the helper answers, and the answer becomes a sound file you can play.

- Adds: speak command
- Connects: speak command -> helper (question); speak command -> voice out (answer)

### Prompt

Scaffold a command with `luca scaffold command speak`, then edit the file it makes. It is thin: it uses the `helper` assistant from step 1 and the `voiceOut` feature from step 2.

- `luca speak "<question>"` asks the helper and turns the reply into `out/answer.wav`. Get the assistant with `container.feature('assistantsManager')`: `await manager.discover()`, then `await manager.create('helper')`, then `await assistant.ask(question)`.
- Before the text goes to `voiceOut`, take out what must not be read aloud: asterisks, backticks, `#` marks at the start of a line, and links in brackets. Keep the words.
- It prints two lines: `Answer: <the text>` and `File: out/answer.wav`.
- `--play` plays the file after it is written, with the macOS program `afplay` through `container.feature('proc').spawnAndCapture`. Without the flag, the command makes no sound.
- With no question it prints one line of usage and exits with code 1.
- When `voiceOut.ready()` says no, it prints the reason in one line and exits with code 1.

Run `luca speak "What is the capital of France?"` without `--play`. Then check the file with `afinfo out/answer.wav`. Do not use `--play` in your check: you cannot hear it, and the person may be in a quiet room.

### Done when

`luca speak "What is the capital of France?"` prints an answer that names Paris, and `out/answer.wav` is a WAV file of more than one second.

## Step 4: Turn speech into text

The other direction is speech-to-text. The program for it here is whisper.cpp. It runs on this computer, so your voice goes nowhere.

- Adds: whisperCli, hear command

### You decide

Speech-to-text needs the program whisper.cpp and one model file. Both are free and need no account. The model is a download of about 150 MB. May the builder install them now? Say "install it" to go on. If whisper.cpp is on this computer already, say so and nothing is installed.

### Prompt

Add a command that turns a sound file into text with the built-in `whisperCli` feature. Read `luca describe whisperCli` first.

1. Read `container.feature('whisperCli').problem` in `luca eval`. `null` means it is ready. If not, it says what is missing.
2. Install only what the person agreed to.
   - The program: `brew install whisper-cpp`. Run it as a run and wait for it. If Homebrew is not on this computer, the step is blocked: say so, and name https://github.com/ggml-org/whisper.cpp as the place to get the program.
   - The model: `luca eval "await container.feature('whisperCli').downloadModel('base.en')"`. Run it as a run and wait for it.
   - If the person did not agree and `problem` is not `null`, the step is blocked: put the text of `problem` in your report.
3. Scaffold the command with `luca scaffold command hear`, then edit the file it makes. It is thin and imports nothing from `fs` or `path`.
   - `luca hear <file>` reads the file as bytes with `container.feature('fs').readFile(path, null)` (the `null` gives raw bytes), passes them to `container.feature('whisperCli').transcribe(bytes)` and prints the text and nothing else.
   - It takes WAV, mp3, flac and ogg files. For any other file type it prints one line that names those four and exits with code 1.
   - When `problem` is not `null`, it prints that text and exits with code 1.
   - A file that does not exist gives one clear line and exit code 1.
4. Make the sample: `luca eval "await container.feature('voiceOut', { outputDir: 'samples' }).speak('What time does the shop open on Monday?', 'question')"`. That writes `samples/question.wav`.

Check it in a new process: `luca hear samples/question.wav`. If whisper refuses a file that an engine other than the Mac voice made, convert it to 16 kHz mono with `afconvert -f WAVE -d LEI16@16000 -c 1 <in> <out>`, and say in your report that you did.

The first run on a Mac can take ten seconds or more. That is normal.

### Done when

`luca hear samples/question.wav` prints the sample question. Small differences in spelling are fine: the words `shop`, `open` and `Monday` are in the text.

## Step 5: Ask out loud, hear the answer

The last piece joins all of it: a sound file with your question goes in, and a sound file with the answer comes out. This is the part you test by ear.

- Adds: talk command
- Connects: talk command -> whisperCli (hears); talk command -> helper (asks); talk command -> voice out (speaks)

### Prompt

Scaffold a command with `luca scaffold command talk`, then edit the file it makes. It is thin: it uses `whisperCli`, the `helper` assistant and the `voiceOut` feature. Do not call the `hear` and `speak` commands as child processes. Use the same features they use.

- `luca talk <file>` turns the sound file into text, asks the helper that text, and turns the reply into `out/reply.wav`.
- It prints three lines: `You said: <text>`, `Answer: <text>`, `File: out/reply.wav`.
- `--play` plays `out/reply.wav` with `afplay` after it is written. Without the flag, the command makes no sound.
- When the file holds no speech (the text is empty), it prints `I heard nothing.` and exits with code 1. It does not ask the helper.
- It gives the same one-line errors as `hear` and `speak` for a missing file, a `whisperCli` problem, or a voice that is not ready.

Check the whole loop without ears, in new processes:

1. `luca talk samples/question.wav`. `You said:` holds the sample question.
2. `luca hear out/reply.wav`. The text it prints is close to the `Answer:` line of step 1. That proves the spoken answer holds the words of the written answer.

Put both outputs in your report. Then end the report with these lines for the person, word for word:

```
Your part, by ear:
1. Run: luca talk samples/question.wav --play
2. Listen. The voice must say the answer that is printed.
3. To ask with your own voice, record a short WAV or mp3 file and give it to luca talk.
For a live microphone, open a chat with helper in Luca Desktop and turn voice on. Luca Desktop uses the engines of its voice tile. The Mac voice of this manual works in these commands only.
```

### Done when

`luca talk samples/question.wav` prints the question it heard and an answer, and `luca hear out/reply.wav` gives back the words of that answer.
