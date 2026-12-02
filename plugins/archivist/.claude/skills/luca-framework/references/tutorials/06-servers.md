---
title: Servers
tags: [servers, express, websocket, start, stop, middleware, static]
---

# Servers

Servers are helpers that listen for connections. Luca provides Express and WebSocket servers out of the box.

## Express Server

### Basic Setup

```typescript
const server = container.server('express', {
  port: 3000,
  cors: true,
})

await server.start()
console.log('Listening on http://localhost:3000')
```

### With Endpoints

The most common pattern is file-based endpoints:

```typescript
const server = container.server('express', { port: 3000, cors: true })

// Auto-discover and mount endpoint files
await server.useEndpoints('./endpoints')

// Generate OpenAPI spec
server.serveOpenAPISpec({
  title: 'My API',
  version: '1.0.0',
  description: 'An awesome API built with Luca',
})

await server.start()
```

### Static Files

```typescript
const server = container.server('express', {
  port: 3000,
  static: './public',  // Serve files from public/ directory
})
```

### Port Auto-Discovery

If the requested port is taken, `configure()` can find an open one:

```typescript
const server = container.server('express', { port: 3000 })
await server.configure()  // Finds port 3000 or next available
await server.start()
console.log(`Listening on port ${server.state.get('port')}`)
```

### Server State

```typescript
// After starting, check server state
await server.start()
server.state.get('listening')  // true
server.state.get('port')       // 3000

// Watch for state changes
server.state.observe((type, key, value) => {
  if (key === 'listening' && value) {
    console.log('Server is now listening')
  }
})
```

### Accessing the Express App

For custom middleware or routes beyond file-based endpoints:

```typescript
const server = container.server('express', { port: 3000 })

// Access the underlying express app
const app = server.app

app.use((req, res, next) => {
  console.log(`${req.method} ${req.url}`)
  next()
})

app.get('/custom', (req, res) => {
  res.json({ message: 'Custom route' })
})

await server.start()
```

## WebSocket Server

```typescript
const ws = container.server('websocket', { port: 8080 })

ws.on('connection', (socket) => {
  console.log('Client connected')

  socket.on('message', (data) => {
    console.log('Received:', data)
    socket.send(JSON.stringify({ echo: data }))
  })
})

await ws.start()
```

## Combining Servers

Run HTTP and WebSocket together:

```typescript
const http = container.server('express', { port: 3000 })
const ws = container.server('websocket', { port: 8080 })

await http.useEndpoints('./endpoints')

await Promise.all([
  http.start(),
  ws.start(),
])

console.log('HTTP on :3000, WebSocket on :8080')
```

## Chat Service

`chatService` is a chat server for assistants. It runs an `express` server for REST routes and a `websocket` server on the same port. Each session is one assistant with its own saved thread. The protocol is published as JSON Schema at `GET /api/chat/protocol`, and `container.client('chatServiceClient')` speaks it from node or the browser.

```typescript
const chat = container.server('chatService', {
  port: 4410,
  defaultAssistant: 'default',
  assistants: ['default', 'researcher'], // optional allow-list
})
await chat.start()

const client = container.client('chatServiceClient', { baseURL: 'http://localhost:4410' })
await client.connect()
client.on('chunk', (e) => process.stdout.write(e.text))
await client.ask('What can you do?')
```

`client.state` mirrors the session: `messages` (each with an id and a timestamp), `queue`, `failedTurn`, `usage`, `status`. A client that connects while a turn runs gets the turn so far in the `live` frames of the snapshot, tool calls included, and the client replays them for you.

The client can also send attachments (`client.send(text, { attachments })`), remove or promote a queued message (`unqueue`, `sendNow`), retry a failed turn (`retry`), page history (`historyPage`), and rename or delete threads.

`GET /api/chat/info` reports the protocol version, the `isolation` mode, and the assistants the server offers.

### A chat page with no frontend work

`ui: true` makes the chat service serve its own chat page at `/`: conversations, streaming replies, tool calls, and a canvas the assistant draws on.

```typescript
const chat = container.server('chatService', {
  port: 4410,
  defaultAssistant: 'default',
  token: process.env.CHAT_TOKEN, // the page asks the visitor for it
  ui: true,                      // or a path: ui: '/chat'
})
await chat.start()
// open http://localhost:4410/
```

The page is one HTML file with no build step. It imports the Luca web runtime from the same server (`/_luca/web.mjs`) and talks to the service with `container.client('chatServiceClient')`. The canvas works through tools the page registers with `client.registerTool()`: the model calls them on the server and they run in the browser.

The page and the web runtime are public, so set a `token` before you put the port on a network. To change the page, copy `src/servers/chat-service/ui.html` from the luca repo into your project's `public/` folder and serve that instead.

## Extending the Chat Service

A host application adds its own chat features without touching the assistant. Work through the session handle and the server hooks.

**Turn hooks.** `beforeTurn` is awaited before the assistant is asked. `afterTurn` runs when the turn ends, also when it failed or was aborted.

```typescript
chat.beforeTurn(({ session, source }) => {
  // Removed again when this turn ends.
  session.useTools({
    schemas: { clock: z.object({}).describe('Read the time') },
    handlers: { clock: () => new Date().toISOString() },
  }, { scope: 'turn' })
  session.addPromptExtension('today', `Today is ${new Date().toDateString()}.`, { scope: 'turn' })
  if (source === 'voice') return { askOptions: { maxTokens: 64 } }
})

chat.afterTurn(async ({ session, status }) => {
  if (status === 'complete') await session.setMetadata({ lastAnsweredAt: Date.now() })
})
```

`beforeTurn` may also return `{ assistant }` to run that one turn on another assistant, or `{ text }` to change what the model gets.

**The session handle.** Use these instead of `session.assistant`:

- `session.useTools(bundle, { scope })`, `session.addPromptExtension(key, text, { scope })`, `session.intercept(point, fn, { scope })`. Scope is `'turn'` or `'session'`. Each returns a function that undoes it.
- `session.setMetadata(patch)` and `session.getMetadata(key)`. Metadata is saved with the thread. Keys that start with `_` stay on the server. The rest go to clients in snapshots and thread lists, and `listThreads(name, { metadata })` filters on them.
- `session.capabilityOf(ws, name)`, `session.socketsWith(name)`, `session.everySocketHas(name)`. A client declares its capabilities in `init` (the client option `capabilities`).

**Talking to clients.**

```typescript
// Ask one client that can answer, and wait for the reply.
const { approved } = await chat.askClient(session, 'approval.request', { action: 'deploy' }, { capability: 'approvals' })
// client side: client.onAsk('approval.request', async ({ action }) => ({ approved: await confirm(action) }))

// Push your own events. A host event type needs a namespace: it contains a dot.
chat.publish(session, { type: 'canvas.updated', sessionId: session.id, docId })
chat.publish(session, { type: 'voice.level', sessionId: session.id, level }, { to: (ws) => !!session.capabilityOf(ws, 'voice') })
chat.broadcast({ type: 'build.finished', ok: true }) // every connection

// Your own frames.
chat.handle('ping', () => ({ pong: true }))                   // request with a reply
chat.handleEvent('typing', (input, { session }) => { /* one-way frame */ })
chat.onBinary((ws, data, { sessions }) => { /* audio */ })
chat.sendBinary(ws, bytes)
```

**Settings.** `set_settings` takes model, provider, reasoning effort, the sampling keys (`maxTokens`, `temperature`, `topP`, `topK`, `frequencyPenalty`, `presencePenalty`, `stop`) and `extra`, a bag of host settings merged key by key. `chat.onSettings((session, settings, changedKeys) => ...)` tells the host. Settings are saved with the thread and restored when the session reopens.

**Options for a host that owns the HTTP server.**

| Option | What it does |
|---|---|
| `authorize(req)` | Checked at the WebSocket upgrade and on REST routes. An accepted socket needs no `auth` request. |
| `noServer` | The host routes upgrades itself and calls `chat.handleUpgrade(req, socket, head)`. |
| `threadId(assistant, sessionId)` and `sessionIdFromThread(threadId)` | Use your own thread ids. Both are needed to list threads. |
| `createAssistant(name, sessionId, manager, isolation)` | Build the assistant for a session yourself. `isolation` is the server's `isolation` and `isolationOptions` in one object, to spread into `manager.create()`. |
| `resolveAttachment(attachment)` | Turn an attachment into model input. The server never reads files. Large inline data is removed from history after the turn. |
| `isolation` | `'inline'` or `'process'`: where session assistants run. With `'process'` each session's assistant runs in a child process: a tool that blocks cannot freeze the server or other sessions. |
| `isolationOptions` | Process settings for `'process'`: `hangTimeoutMs` (default 30000), `idleStopMs` (stop the child of a quiet chat, also while a client has it open; the next message starts it again), `spawnTimeoutMs`, `stopTimeoutMs`, `forwardOutput`, `env`, and the rest of what `assistantsManager.create()` takes. Ignored for `'inline'`. |
| `idleTimeoutMs` | Drop a session nobody is using. It reopens from its thread. |
| `gateReasoning` | Send `reasoning` events only to sockets that set `capabilities.reasoning`. |

**When an isolated assistant hangs or dies.** A child that is silent for `hangTimeoutMs` while a turn runs is killed. The turn ends with `turn_failed`, `errorClass` `AssistantProcessHangError` (or `AssistantProcessExitError` for a crash) and `retryable: true`. The session keeps its history from before that message. The next message, or `retry_turn`, starts a new child that resumes the thread. `chat.stop()` and an idle drop end the child process.

Run `luca describe chatService` for every option, method and event of the server, and `luca describe chatServiceClient` for the client.

## Discovering Servers

```typescript
container.servers.available    // ['express', 'websocket']
container.servers.describe('express')
```

## The `luca serve` Command

For most projects, you don't need to set up the server manually. The built-in `luca serve` command does it for you:

```bash
luca serve --port 3000
```

It automatically:
- Finds your `endpoints/` directory
- Mounts all endpoint files
- Serves `public/` as static files
- Generates the OpenAPI spec
- Prints all routes
