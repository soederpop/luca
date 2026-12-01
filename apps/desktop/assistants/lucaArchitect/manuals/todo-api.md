---
title: Build a to-do API
description: Two endpoints on a server, a limit on one of them, and a command that calls them. Every piece is one Luca already has. You only put them together.
recipe: docs/examples/full-stack-slice.md
---

# Build a to-do API

This manual builds a small API for a to-do list, and a command that uses it. It has six pieces and five steps. Each step puts one or two pieces in place and checks that they hold.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| express server | server | 0,0 | 4 | Listens for HTTP requests. `luca serve` starts it and mounts every file in `endpoints/`. |
| todos endpoint | endpoint | 0,1 | 2 | `GET /todos` lists the to-dos. `POST /todos` adds one. |
| status endpoint | endpoint | 2,1 | 2 | `GET /status` says the server is up. |
| rate limit | feature | 2,2 | 2 | Stops one caller from asking too often. It is one exported line on an endpoint. |
| rest client | client | 5,0 | 2 | Calls an HTTP API and gives back the parsed JSON. |
| todos command | command | 5,1 | 2 | `luca todos` in a terminal: list the to-dos, or add one. |

## Step 1: Put the server down and add the first endpoint

The server is the base. An endpoint is a file: the server finds it in the `endpoints` folder and serves it at the path the file names.

- Adds: express server, todos endpoint

### Prompt

Make the file `endpoints/todos.ts` in the current project.

- It exports `path = '/todos'`.
- It keeps the to-dos in an array in the module, with two to-dos to start: "write the docs" and "ship the docs". Each to-do is `{ id, title, done }`.
- `get` returns `{ todos }`.
- `post` takes `params.title`, adds a to-do with the next id, and returns it.

Do not write a server. `luca serve` is the server: it mounts every file in `endpoints/`. Start it as a run on a free port (find one from 4310), so it stays up for the next steps. If a run from an earlier try still serves this project, stop it first.

Check `GET /todos` and one `POST /todos` against the running server.

### Done when

`GET /todos` on the running server answers with the two to-dos, and a `POST` adds a third.

## Step 2: Add the status endpoint

A second endpoint sits beside the first. The server needs no change: it picks the new file up.

- Adds: status endpoint

### Prompt

Make the file `endpoints/status.ts` in the current project. It exports `path = '/status'`, and `get` returns `{ ok: true, at: <the time now as an ISO string> }`.

The server from step 1 loads endpoint files when it starts. Stop that run and start `luca serve` again on the same port, then check `GET /status`.

### Done when

`GET /status` answers `{ ok: true, at: ... }`, and `GET /todos` still works.

## Step 3: Cap it with a rate limit

A rate limit is not middleware you wire in. It is one exported line on the endpoint, and the server reads it.

- Adds: rate limit

### Prompt

Add a rate limit to `endpoints/status.ts`: `export const rateLimit = { maxRequests: 3, windowSeconds: 60 }`. Change nothing else in the file.

Start the server again so it reads the change. Then call `GET /status` four times in a row and read the status code of each answer.

### Done when

The first three calls to `GET /status` answer 200 and the fourth answers 429.

## Step 4: Reach it with the rest client

The rest client is the other side of the wire. It gives back the parsed JSON. It also gives back errors as values: a 404 or a dead server does not throw.

- Adds: rest client
- Connects: rest client -> express server (HTTP)

### Prompt

Do not write a file in this step. Prove that the built-in rest client reaches the API, with `luca eval` in a new process.

Make the client with `container.client('rest', { baseURL: 'http://localhost:<port>', json: true })`, where `<port>` is the port the server runs on. Then:

1. `get('/todos')` and count the to-dos.
2. `post('/todos', { title: 'celebrate' })` and read the id it gives back.
3. `get('/nope')`. The 404 comes back as a value, a serialized error with `name: 'AxiosError'`. It is not thrown. Show its `name` and `status`.

Put the three results in your report, in plain words.

### Done when

The client lists the to-dos, adds one, and shows the 404 as a returned value with no try/catch.

## Step 5: Wrap it in a command

The command is what a person types. It is thin: it reads the words after `luca todos`, calls the API through the rest client, and prints the answer.

- Adds: todos command

### Prompt

Scaffold a command named `todos` in the current project with `luca scaffold command todos`, then edit the file it makes.

- `luca todos` lists the to-dos, one per line, with the id and the title.
- `luca todos add "buy milk"` adds one and prints it.
- A `--port` option says where the server is. Its default is the port the server runs on now.
- It uses `container.client('rest', ...)`. It imports no HTTP package.
- When the server is down, the client returns an error value. Check for that shape (`name === 'AxiosError'` or a `code`) and print one clear line that says the server is not running. Do not use try/catch for this.

Run `luca todos`, then `luca todos add "buy milk"`, then `luca todos` again, against the running server.

### Done when

`luca todos` prints the list, `luca todos add "buy milk"` adds to it, and with the server stopped the command says so in one line.
