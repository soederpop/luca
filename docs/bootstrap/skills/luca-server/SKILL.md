---
name: luca-server
description: Build HTTP APIs and long-running services with Luca's server container. Covers endpoint files with Zod validation, what a handler returns and how it fails, luca.serve.ts for auth and wiring, WebSocket pushes on the same port, the `luca serve` flags, and how to check a server before you say it works. Use when a project that has Luca needs an API route, a backend for a page, a webhook receiver, a WebSocket or a service that stays up, or when code lives in endpoints/, servers/ or luca.serve.ts. For the page that calls the API, use luca-browser.
---
# Build a server with Luca

`luca serve` turns a project folder into one HTTP server: the files in `endpoints/` are the API, `public/` is the static site, and `luca.serve.ts` wires in everything else. Put the data and the rules in a feature. Keep each endpoint to one call.

## Start from a working app

[The live todo board](../luca-browser/references/live-todo-board/README.md) is a small backend with two pages on top. The backend is three parts, and each one is the pattern to copy:

| You want | Copy |
|---|---|
| The data and its rules, with no HTTP in it | [features/todoBoard.ts](../luca-browser/references/live-todo-board/features/todoBoard.ts) |
| REST routes that validate and call the feature | [endpoints/todos.ts](../luca-browser/references/live-todo-board/endpoints/todos.ts), [endpoints/todo.ts](../luca-browser/references/live-todo-board/endpoints/todo.ts) |
| A WebSocket on the same port that pushes changes | [luca.serve.ts](../luca-browser/references/live-todo-board/luca.serve.ts) |

The feature emits `changed`. The endpoints do not know a socket exists, and the socket does not know the routes exist. A command, a script or an assistant can use the same feature with no change.

## How the container lives on a server

- **One container for the whole process.** Every request gets the same one in `ctx.container`, so `container.feature('todoBoard')` is the same instance in every handler. State you set in one request is there in the next.
- **A restart empties it.** Memory state is gone when the process stops. What must survive goes in `sqlite`, in `container.store(name)` or in a file.
- **Another `luca` command is another process.** `luca eval` or a command run beside the server has its own container and sees none of the server's memory. They share only what is on disk.
- **Open things once, at startup.** Open the database and start timers in `luca.serve.ts`, not in a handler.
- **`sqlite` does not make the folder for its file.** Make it first with `fs.ensureFolder`, as the board's `open()` does, and add the data folder to `.gitignore`. `luca describe sqlite` has the query methods and what each returns.

## Write an endpoint

```ts
// endpoints/notes.ts
import { z } from 'zod'
import { HttpError, type EndpointContext } from 'luca'

export const path = '/api/notes/:id'
export const description = 'Read or change one note'

export const getSchema = z.object({
  id: z.coerce.number().int().describe('The note id'),
  full: z.stringbool().optional().describe('Include the body'),
})

export async function get({ id, full }: z.infer<typeof getSchema>, { container }: EndpointContext) {
  const note = await container.feature('notes').find(id)
  if (!note) throw new HttpError(404, `No note ${id}`)
  return full ? note : { id: note.id, title: note.title }
}
```

`luca scaffold endpoint notes --description "..."` writes a starting file for the collection path, with a list and a create handler. One item by id goes in a second file with `:id` in its path. These rules decide whether a file works:

- **`export const path` is the route.** The file name and folder do not matter. A file with handlers and no `path` is not mounted, and the server prints a warning that names it.
- **Handlers are the exports `get`, `post`, `put`, `patch` and `delete`.** `delete` is a reserved word, so write `async function del(...)` and `export { del as delete }`.
- **The first argument is everything merged:** query string, then body, then route params. A route param wins over a body or query value of the same name.
- **A `<method>Schema` validates that merged object.** When it fails the client gets 400 with `{ error, details }` and the handler never runs. With no schema you get the raw values.
- **Query values and route params are strings.** `z.number()` answers 400 for `?limit=10`. Use `z.coerce.number()`.
- **`z.coerce.boolean()` turns `"false"` into `true`.** Use `z.stringbool()`.
- **One `?tag=a` is a string, and two are an array.** For a list, use `z.union([z.string(), z.array(z.string())])` and make it an array in the handler.
- **`.describe()` every field.** The text goes into `/openapi.json`, which `luca serve` generates from the schemas.

## What a handler returns

| The handler | The client gets |
|---|---|
| returns an object, array, string, number or `null` | 200 and that value as JSON |
| returns nothing | 200 and an empty body, which `response.json()` cannot parse. Always return a value |
| calls `ctx.response.status(201)` and returns a value | 201 and the value |
| throws `new HttpError(404, 'No note 7')` | 404 and `{ "error": "No note 7" }` |
| throws any other error | 500 and `{ "error": "<the message>" }`. Do not put secrets in error messages |
| writes to `ctx.response` itself and ends it | what it wrote. Use this for a stream or a file |

Two answers are not JSON, and a client that expects JSON will fail on them:

- **A `GET` to a path nothing handles answers `index.html` with status 200,** when the project has a `public/` folder. A typo in a route looks like a success that returns HTML.
- **Any other method to a path nothing handles answers an HTML 404.**

`ctx` also has `request`, `response`, `query`, `body` and `params`. Headers are in `ctx.request.headers`.

## Wire the server in luca.serve.ts

`luca serve` loads `luca.serve.ts` from the project folder on its own. Each export runs at a fixed point:

| Export | Runs | Use it for |
|---|---|---|
| `before(app, server)` | first, ahead of CORS, body parsing and static files | a guard that must cover everything, pages included |
| `middleware = [fn]`, `create(app, server)` | after static files, before the endpoints mount | a guard or a parser that static files do not need |
| `default(server)` | after the endpoints mount, before the server listens | opening the database, a WebSocket, extra routes |
| `beforeStart(options, server)` | last, just before it listens | a change to the port or host |
| `options = {...}` | when the server is made | server options a flag cannot carry |

`app` is the Express app. `server.container` is the container.

```ts
// luca.serve.ts
import type { ExpressServer } from 'luca'

// Every /api route needs the token. The pages in public/ stay open.
export function before(app: any) {
  app.use('/api', (req: any, res: any, next: any) => {
    const token = process.env.API_TOKEN
    // Check that the token is set. With no token, "Bearer undefined" would pass.
    if (token && req.headers.authorization === `Bearer ${token}`) return next()
    res.status(401).json({ error: 'Send Authorization: Bearer <token>' })
  })
}

export default async function setup(server: ExpressServer) {
  const container = server.container as any
  const notes = container.feature('notes')
  await notes.open()
  void container.runUntilShutdown(async () => { await notes.close() })
}
```

- **Middleware you add in `default` does not guard the endpoints.** Express runs handlers in the order they were added, and the endpoints are already mounted. Put guards in `before` or `middleware`.
- **Values from `.env` are in `process.env`.** Keep tokens there, and keep `.env` out of git.
- **`void container.runUntilShutdown(cleanup)`** runs your cleanup on Ctrl-C or SIGTERM. Do not `await` it here: it does not finish until the process stops.
- **`luca.serve.ts` also loads for `luca serve <name>`.** There the default export gets that server, which may have no `app`.

## Push to pages over a WebSocket

```ts
const live = container.server('websocket', { server, path: '/live' })   // same port as the API

live.on('connection', (socket: any) => live.send(socket, { type: 'notes', notes: notes.all }))
live.on('message', (data: any, socket: any) => {
  if (data?.type === 'ping') live.send(socket, { type: 'pong' })
})
notes.on('changed', (all: any) => live.broadcast({ type: 'notes', notes: all }))

await live.start()
```

- **Pass `server` and a `path`.** The socket then shares the port, so the page needs no second port and no CORS. A connection to any other path is refused.
- **`send` and `broadcast` take an object** and send it as JSON.
- **An incoming message that is JSON arrives parsed.** One that is not arrives as a `Buffer`, so check `data?.type` before you use it.
- **Save over REST and push over the socket.** A save needs a status code and an error to show. See the board's README for why.
- **To ask one page a question and wait,** use `await live.ask(socket, 'type', data)`. See [ask and reply](../luca-framework/references/examples/websocket-ask-and-reply-example.md).

## Run it

```sh
luca serve --no-open --port 4000        # never open a browser; use this from an agent or a test
luca serve --watch                      # reload an endpoint file when it changes
luca serve --any-port                   # take the next free port above 3000
luca serve --host 127.0.0.1             # this machine only
luca serve --help                       # every flag, tunnels and Tailscale included
```

- **`--watch` reloads changed endpoint files only.** A new endpoint file, a change to a feature and a change to `luca.serve.ts` all need a restart.
- **The default port is 3000, and a busy port stops the command.** It does not move to another port unless you pass `--any-port`. `--force` kills what holds the port.
- **By default it listens on every network interface with no login.** Anyone who can reach the port can call the API. Pass `--host 127.0.0.1`, add a guard, or use `--tailscaleAuth`.
- **Pass `--cors` when a page on another origin calls the API,** and `--no-open` when no person is watching. Say both on the command line. Do not depend on the default.
- **`--public` and `--tailnet` put the server on a public or tailnet URL.** Add the guard first.

## A server of your own

Write a server class only for something that is not HTTP routes: another protocol, or a port with its own start and stop. HTTP routes are endpoint files.

```sh
luca scaffold server ticker --description "Sends a tick to every client"
luca serve ticker --port 4100
```

The file goes in `servers/`. `luca serve ticker` passes each option the class declares as a flag. Give it real `start()` and `stop()` methods: the scaffold only sets state.

## Check it before you say it works

1. Start it: `luca serve --no-open --port 4000`, in the background. Read what it prints. It lists every mounted route, so a missing route shows here first.
2. Call each route with `curl -i`. Read the status and the body.
3. Send a wrong type, a missing field and a body that is not JSON. Each one should answer 400 with a message a person can act on.
4. Call a route with no token, when there is a guard. It should answer 401.
5. Connect to the WebSocket, when there is one, and change something over REST. The push should arrive.
6. Stop the server and start it again. What should survive must still be there.
7. Stop the server when you finish. Do not leave it holding the port.

A WebSocket check, run with `bun`:

```ts
const seen: any[] = []
const socket = new WebSocket('ws://localhost:4000/live')
socket.onmessage = (event) => seen.push(JSON.parse(String(event.data)))
await new Promise((resolve) => { socket.onopen = resolve })

await fetch('http://localhost:4000/api/notes', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer ' + process.env.API_TOKEN },
  body: JSON.stringify({ title: 'Pushed' }),
})
await Bun.sleep(300)
console.log(seen.length, seen.at(-1))   // the message on connect, then the push
socket.close()
```

Collect the messages and read them after. Do not act on a message from inside `onmessage`: a handler that awaits can run again before it finishes.

For a test that stays in the project, start the same command from the test and wait until it answers:

```ts
const server = Bun.spawn(['luca', 'serve', '--no-open', '--port', '4000'], { stdout: 'ignore' })
try {
  let up = false
  for (let i = 0; i < 100 && !up; i++) {
    up = await fetch('http://localhost:4000/api/notes/1').then(() => true, () => false)
    if (!up) await Bun.sleep(100)
  }
  const response = await fetch('http://localhost:4000/api/notes/1')
  console.log(response.status, await response.json())
} finally {
  server.kill()
  await server.exited      // the port is free only after this
}
```

Run it with `bun`, not `luca run`.

## Go further

- [Endpoints](../luca-framework/references/tutorials/07-endpoints.md): file uploads, rate limits, response schemas for the OpenAPI spec.
- [Servers](../luca-framework/references/tutorials/06-servers.md): the express and websocket servers from a script.
- [Process lifecycle](../luca-framework/references/tutorials/28-process-lifecycle.md): shutdown, and records of work that must outlive a request.
- [SQLite job queue](../luca-framework/references/examples/sqlite-job-queue.md): work that takes longer than a request should wait.
- `luca describe express`, `luca describe servers.websocket`, `luca describe sqlite`.
