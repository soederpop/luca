---
name: luca-models
description: Connect Luca to an AI model and point each assistant at the right one. Covers running assistants on a Claude Code or ChatGPT subscription, free hosted models such as Cloudflare Workers AI and OpenRouter, an OpenAI API key, LM Studio or Ollama on a Mac, a model server on another machine, and the files that decide which provider and model an assistant uses. Use when an assistant has no model, answers "No model provider is available", fails with an auth or connection error, or when someone asks which model to use, how to use a free or local one, or how to give one assistant a different model from the others.
---
# Connect Luca to a model

An assistant needs two things: a **provider**, which is where the model runs, and a **model**, which is the name the provider knows it by. An assistant that names neither uses the default provider and that provider's default model.

## See what this machine has

```sh
luca eval "const mp = container.feature('modelProviders'); const found = { default: mp.resolveDefaultId(), files: mp.loadedConfigSources, providers: mp.summary().filter(p => p.transportAvailable).map(p => p.id) }; found"
```

- **`default` is what an assistant gets when it names no provider.** `undefined` means no assistant can answer yet.
- **A provider in the list is one Luca can speak to. It is not proof that it answers.** `lmstudio` and `ollama` are always listed, even when nothing runs on their ports. Ask the model one word before you trust it. See the last section.

## Choose a provider

| The person has | Use | What it costs |
|---|---|---|
| A Claude Code or ChatGPT subscription | `claude-code` or `codex` | Nothing more. It uses the subscription |
| No subscription and no key | Cloudflare Workers AI | Free, with a daily allowance and no payment card |
| An OpenAI API key | `openai` | Paid for each use |
| A Mac with Apple silicon and 16 GB of memory or more | LM Studio, Ollama, or Luca's own local model | Free, private and offline, and weaker than a hosted model |
| A model server on another machine | a provider entry with its URL | Yours to run |

Prefer the first row that fits. A small local model is well behind a hosted one on tool use and long tasks, so say that before someone chooses it for real work.

## A Claude Code or ChatGPT subscription

```sh
luca setup --default-provider claude-code      # or: codex
```

It writes `default: claude-code` in `~/.luca/model-providers.yml`, so every project on this machine uses it.

- **The CLI must be installed and signed in.** `claude-code` runs the `claude` command and `codex` runs the `codex` command. Luca does not install either. Check with `which claude` or `which codex`.
- **These two run their own tool loop.** The assistant's tools still work: the agent reaches them through a `luca mcp` server that it starts. But the assistant's `toolCall` events do not fire, so check what a tool did, not whether the event came.

## A free hosted model

`luca setup --endpoint` adds Cloudflare Workers AI, OpenRouter or any OpenAI-compatible service. **It asks for a key, so a person must run it in a terminal.** An agent cannot. Tell the person these steps:

1. Make an account at <https://dash.cloudflare.com/sign-up>.
2. In the dashboard, open **Workers AI**, then **Use REST API**.
3. Copy the **Account ID**. Press **Create a Workers AI API Token** and copy the token.
4. Run `luca setup --endpoint`, choose Cloudflare, and paste both.

The wizard asks the model for one word, saves the provider in `~/.luca/model-providers.yml`, puts the key in this project's `.env`, and offers to make it the default.

- **The free allowance is 10,000 Neurons a day. It resets at 00:00 UTC.** When it is used up, requests fail until the reset. They do not slow down.
- **The key is saved in one project's `.env`.** Another project needs the same variable in its own `.env`, or in the shell's environment.
- **OpenRouter's default model in the wizard, `openrouter/auto`, is paid.** To stay free, type the id of a free model.
- **Free offers change.** [Cloudflare's pricing page](https://developers.cloudflare.com/workers-ai/platform/pricing/) is the authority, not this skill.

## An API key

Put `OPENAI_API_KEY=...` in the project's `.env`. With no other default set, Luca then uses the `openai` provider. Never put a key in a `.yml` file, and never commit `.env`.

## A model on a Mac

**LM Studio or Ollama.** Luca finds a server that is running. It does not start one.

1. In LM Studio, load a model and start the local server. It listens on port 1234. Ollama listens on port 11434 when it runs.
2. Run `luca setup --providers`. It scans this machine and the tailnet for model servers, reads the model names each one reports, and offers to save them as providers.

The built-in ids `lmstudio` and `ollama` point at those ports, but their default model names are placeholders. Name the model, or use the entries that `luca setup --providers` writes.

**Luca's own local model** needs no other app:

```sh
luca setup --chat-model                                   # a small model, about 3 GB
luca setup --chat-model-name gemma-4-E4B-it-Q4_K_M        # a better one, for 16 GB or more
```

It becomes the `local` provider.

**For any local model, set `contextWindow` to the size the server really gives it.** Luca infers the size from the model name, and the guess can be wrong for a local server. A wrong value makes a long chat fail, or get shortened too early.

## A server on another machine, or anything else

Write the entry yourself. The files are YAML maps of provider id to entry:

```yaml
# ~/.luca/model-providers.yml: every project on this machine
default: studio                         # what assistants use when they name none
hosts:
  studio-mac: http://studio.local:1234/v1
studio: studio-mac/qwen3-coder          # host/model
box:
  baseURL: https://models.example.com/v1
  defaultModel: big-model
  apiKeyEnv: BOX_API_KEY                # the NAME of the variable. The key itself goes in .env
```

In a project the same map goes under `providers:` in `assistants/options.yml`, or under `assistants.providers` in `luca.yml`:

```yaml
# assistants/options.yml: this project only
providers:
  default: box                          # the default for this project, not for the machine
  box:
    baseURL: https://models.example.com/v1
    defaultModel: big-model
    apiKeyEnv: BOX_API_KEY
```

A project file wins over the machine file, on the same id and on `default:`. A value can read the environment: `${VAR}` or `${VAR:-fallback}`.

## Point an assistant at a provider

An assistant takes the first of these that names a provider:

| Where | Who it changes |
|---|---|
| `luca chat helper --provider box --model big-model` | that one chat |
| `helper:` in `assistants/options.yml`, or under `assistants:` in `luca.yml` | one assistant, in this project |
| `defaults:` in the same two places | every assistant in this project |
| `provider:` and `model:` in the frontmatter of `assistants/helper/CORE.md` | one assistant, wherever it goes |
| `LUCA_DEFAULT_PROVIDER` in `.env` | every assistant that names none, in this project |
| `default:` under `providers:` in the project | every assistant that names none, in this project |
| `default:` in `~/.luca/model-providers.yml` | every assistant that names none, on this machine |

```yaml
# assistants/options.yml
defaults:
  provider: cloudflare            # everyone uses the free model
writer:
  provider: claude-code           # except the one that needs the strong model
summarizer:
  provider: studio
  model: qwen3-coder
  contextWindow: 32768
```

- **`assistants/options.yml` goes over `luca.yml`, key by key, and both go over `CORE.md`.** Use them to move an assistant that a plugin or `~/.luca/assistants` gave you, without changing its files.
- **A model name belongs to one provider.** When you change the provider, change or remove the model too.
- **With no default set anywhere,** Luca takes the first that is ready: an `OPENAI_API_KEY`, then the downloaded local model, then an `ANTHROPIC_API_KEY` where `anthropic` is in the provider list, then the first provider a config file declares.
- **`${LUCA_PROVIDER:-cloudflare}` in a value** lets one machine differ from the committed file.

## Check it before you say it works

Read what each assistant will use. This calls no model:

```sh
luca eval "const manager = container.feature('assistantsManager'); await manager.discover(); const uses = manager.available.map(name => { const o = manager.create(name).effectiveOptions; return { name, provider: o.provider, model: o.model, contextWindow: o.contextWindow } }); uses"
```

`provider: undefined` means the assistant names none and uses the default.

Then ask the provider one word:

```sh
luca eval "const chat = container.feature('conversation', { provider: 'box' }); const reply = await chat.ask('Say ok.').catch(e => 'FAILED: ' + e.message); reply"
```

Then ask the assistant:

```sh
luca eval "const manager = container.feature('assistantsManager'); await manager.discover(); const helper = manager.create('helper'); const reply = await helper.ask('Say ok.').catch(e => 'FAILED: ' + e.message); const result = { provider: helper.effectiveOptions.provider, model: helper.effectiveOptions.model, reply }; result"
```

| It says | The cause |
|---|---|
| `Connection error` | The server is not running, or the URL or port is wrong |
| 401 or 403 | The key variable is not set in this project's `.env`, or the token is wrong |
| 404, or "model not found" | The model name is not one this provider serves |
| 429, or it worked earlier today | The free allowance for the day may be used up |
| `No model provider is available` | Nothing is set up. Start at "Choose a provider" |

Both commands call the model, so each one uses a little of a paid or metered allowance.

To build the assistant itself, its prompt and its tools, read [assistant authoring](../luca-framework/references/tutorials/12-assistants.md).
