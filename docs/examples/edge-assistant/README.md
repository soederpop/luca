# Edge assistant

A Luca assistant that runs in a Cloudflare Worker, on a free Cloudflare account.

- `public/index.html` is the chat page. Cloudflare serves it as a static file.
- `endpoints/guestbook.ts` is a Luca endpoint. It lists the guestbook.
- `assistants/concierge/` is the assistant. Its tools write the guestbook.
- Conversation history and the guestbook live in a D1 database.

The tools use `container.feature('diskCache')`. On your machine that is a folder. In a Worker it is D1. The code is the same.

## Run it on this machine

You need `bun`, `wrangler` (`bun add -g wrangler`) and a model endpoint the machine can reach.

```sh
cd docs/examples/edge-assistant
export LUCA_MODEL_BASE_URL=http://localhost:1234/v1   # any OpenAI-compatible server
export LUCA_MODEL=your-model-name
luca deploy --preview
```

Open http://localhost:8787. The model must support tool calls.

## Put it on Cloudflare

1. Create an API token at https://dash.cloudflare.com/profile/api-tokens from the "Edit Cloudflare Workers" template, and add **D1: Edit**.
2. Point the assistant at a model endpoint that Cloudflare can reach. A server on your own network will not work.

```sh
export CLOUDFLARE_API_TOKEN=...
export LUCA_MODEL_BASE_URL=https://api.example.com/v1
export LUCA_MODEL=some-model
export LUCA_MODEL_API_KEY=...
luca deploy
```

The command prints the URL.

The chat is open to anyone who has the URL, and each message spends your model budget. To require a token, set `LUCA_API_TOKEN` before you deploy and send it from the page as `Authorization: Bearer <token>`.

See [Put a project on Cloudflare](../../tutorials/32-deploying-to-cloudflare.md) for every option.
