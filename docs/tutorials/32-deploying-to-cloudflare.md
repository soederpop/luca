# Put a project on Cloudflare

Luca has three ways to reach the internet through Cloudflare. All three fit in a free Cloudflare account, and the first needs no account at all.

| You want | Run | Needs |
|---|---|---|
| A public URL for a server on this machine | `luca serve --public` | `cloudflared` |
| A static site, or endpoints, on Cloudflare | `luca deploy` | An API token |
| An assistant on Cloudflare | `luca deploy` | An API token and a model endpoint |

## A public URL for a local server

```sh
luca serve --public
```

This opens a Cloudflare quick tunnel to the local port and prints an `https://<words>.trycloudflare.com` URL. Install `cloudflared` first (`brew install cloudflared` on macOS). You do not need a Cloudflare account.

Use a quick tunnel for demos and webhooks during development. Know its limits:

- The URL changes on every run.
- Cloudflare allows 200 requests in flight and makes no uptime promise.
- Server-Sent Events do not pass. Plain HTTP and WebSockets do.

The same thing from code:

```ts skip
const tunnel = container.feature('tunnel')
const url = await tunnel.open(3000)
await tunnel.waitUntilReachable({ path: '/health' })
// ...
await tunnel.close()
```

## Deploy a project

`luca deploy` reads a project folder the way `luca serve` does:

- `public/` becomes static files. Cloudflare serves them without running any code, and those requests are free and unlimited.
- `endpoints/` files become routes. The same files run under `luca serve`.
- `assistants/<name>/CORE.md` folders become assistants.

One difference from `luca serve`: the project root is never used as the static folder, even when it holds an `index.html`. That would publish source files and `.env`. Put the site in `public/`, or name a folder with `--static-dir`. Dotfiles and `node_modules` are never uploaded.

### Get a token

1. Open https://dash.cloudflare.com/profile/api-tokens and create a token from the "Edit Cloudflare Workers" template.
2. Add the permission **D1: Edit** when the project has assistants. The template does not include it.
3. `export CLOUDFLARE_API_TOKEN=<the token>`

With more than one Cloudflare account, also set `CLOUDFLARE_ACCOUNT_ID`.

### Check, then deploy

```sh
luca deploy --dry-run    # build and print what would go up. Sends nothing
luca deploy              # prints https://<name>.<you>.workers.dev
```

A project with only `public/` uploads one tiny module and needs nothing else on this machine. A project with endpoints or assistants needs `bun` on PATH to compile them.

### Configure with luca.deploy.yml

Every key is optional.

```yaml
name: my-project          # default: the luca.yml or package.json name, then the folder name
staticDir: public
spa: true                 # serve index.html for unknown paths
database: true            # D1 database. Default: true when there are assistants
vars:
  MODE: production
secrets:                  # values are read from your shell when you deploy
  - STRIPE_KEY
  - SENTRY_DSN?           # a trailing "?" makes one optional
```

## What runs in a Worker

A Worker has no disk, no child processes and no Node. `luca deploy` uploads luca's Worker runtime (`luca/worker`) next to your code. Its container keeps the same API and swaps what is underneath:

| In your code | On your machine | In a Worker |
|---|---|---|
| `container.feature('diskCache')` | A folder | A D1 database |
| `container.feature('fs')` | The disk | The text files bundled at deploy time. Writes stay in memory |
| `tools.ts`, `hooks.ts`, endpoint files | Loaded when first used | Compiled at deploy time |
| `assistant`, `conversation`, `conversationHistory`, `modelProviders`, `yaml` | Same classes | Same classes |

Features that need a machine are not there: `proc`, `git`, `docker`, `sqlite`, `contentDb`, the coding-agent providers, and anything else that spawns a process or reads the disk. Code that asks for one of them throws at run time, because the feature is not registered there. `container.isWorker` tells the two places apart.

`ctx.request` and `ctx.response` in an endpoint have the express shape luca endpoints use (`req.query`, `req.headers`, `res.status().json()`, `res.write()`). An endpoint can also return a web `Response`. File uploads (`<method>Upload`) and per-endpoint rate limits are not supported in a Worker yet: an isolate's memory is not shared, so an in-memory limit does not hold.

## An assistant at the edge

Each assistant folder gets three routes:

```
GET  /api/assistants                               list assistants
POST /api/assistants/:name/ask                     { message, threadId? }
GET  /api/assistants/:name/threads/:threadId       read a conversation back
```

`ask` returns JSON, or a stream of Server-Sent Events (`start`, `chunk`, `toolCall`, `toolResult`, `toolError`, `response`, `error`, `done`) when the request has `Accept: text/event-stream`. The client picks the `threadId` (8 to 64 letters, digits, `-` or `_`) and sends it again to continue the conversation. History is saved to D1 after every turn.

### Give it a model

The Worker cannot use the providers that need this machine (Claude Code, Codex, a local llama-server). It needs an HTTP endpoint it can reach from Cloudflare. Pick one:

**Any OpenAI-compatible endpoint.** Set these as secrets:

```sh
export LUCA_MODEL_BASE_URL=https://api.example.com/v1
export LUCA_MODEL=some-model
export LUCA_MODEL_API_KEY=...        # leave unset when the endpoint needs none
```

**OpenAI.** Set `OPENAI_API_KEY`.

**Workers AI.** Cloudflare gives 10,000 Neurons a day free. Create a second API token with only Workers AI: Read, then:

```sh
export WORKERS_AI_MODEL=@cf/...      # a model from the Workers AI catalog that supports function calling
export CLOUDFLARE_ACCOUNT_ID=...
export WORKERS_AI_API_TOKEN=...
```

List the names you use under `secrets:` in `luca.deploy.yml`. A `providers:` block in `assistants/options.yml` is bundled too and works as it does locally, as long as the hosts in it are reachable from Cloudflare.

### Protect it

The assistant routes are open by default. Anyone with the URL can spend your model budget. Set the secret `LUCA_API_TOKEN` and the routes require `Authorization: Bearer <token>`.

### Try it before it goes live

```sh
luca deploy --preview
```

This builds the Worker into `.luca/worker-preview/` and runs it with `wrangler dev` (Cloudflare's local runtime, with a local D1). It needs `wrangler` (`bun add -g wrangler`). The folder holds a `.dev.vars` file with your secret values, and a `.gitignore` that keeps the whole folder out of git.

## Free plan limits that matter

- **100,000 Worker requests a day.** Static file requests do not count.
- **10 ms of CPU time per request.** Time spent waiting on the model or on D1 does not count. A long streamed reply does use CPU for each chunk. If Cloudflare stops a request for CPU time, that is the limit to look at.
- **50 D1 queries per request.** One assistant turn uses about 12.
- **100,000 D1 rows written a day**, 5 GB in total.
- **20,000 static files per Worker, 25 MiB each.**

A working project to copy is in [docs/examples/edge-assistant](../examples/edge-assistant/README.md).
