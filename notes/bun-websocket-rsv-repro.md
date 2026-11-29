# Bun WebSocket client: "RSV2 and RSV3 must be clear" when bun:test spins the event loop

Found 2026-11-29 while chasing a socket that a host application's chat tests lost.

## Versions

- Bun 1.4.4 (38afee6c8), macOS 15 (Darwin 24.6.0), arm64
- The client is Bun's global `WebSocket`. The server does not matter: the repro uses a raw `node:net` server.

## Root cause: Bun's client, not the Luca server

Bun's WebSocket client parses each TCP read in `handle_data_loop` (`src/http_jsc/websocket_client.rs`).
It copies the parse state into a local cursor, dispatches each complete frame to JS, and writes the
state back only at the end. The socket path has no re-entrancy guard (the stream path, `feed`, has one).

`expect(promise).rejects` / `.resolves` in `bun:test` runs the event loop until the promise settles.
When test code resumes in a microtask straight after a `message` event, it is still inside
`handle_data_loop` for that read. If it then calls `expect(request()).rejects...`, the nested loop
reads the socket again and runs a second `handle_data_loop`. The new read overwrites the buffer the
outer loop is parsing. When the outer loop continues, it reads the middle of a payload as a frame
header and fails with "Protocol error - RSV2 and RSV3 must be clear" (close 1002 / 1006). The frame
that was after the first one in the original read is lost. The frame from the nested read is delivered.

Evidence from the host test:

- A TCP proxy with its own frame parser sat between server and client. It parsed every server frame
  without error, also on the connection the Bun client dropped.
- The same captured bytes replayed to a fresh Bun client and to the npm `ws` client (node 26) parse
  without error.
- The JS stack of the last message the client delivered before the error ran through `toThrow` at
  `await expect(chat.request(...)).rejects.toThrow(...)`.

Not affected: browsers, Swift `URLSessionWebSocketTask`, the npm `ws` client, and Bun clients that never
run the event loop from inside a callback (production code has no API that does this). The server's
byte stream is valid. Luca's `send` is synchronous per frame and `perMessageDeflate` is off (Bun's
built-in `ws` defaults it to false), so neither is involved.

## Standalone repro (fails 5 of 5 runs)

Save as `rsv-repro.test.ts` and run `bun test rsv-repro.test.ts`.

```ts
// Standalone: Bun's WebSocket client loses frame sync when bun:test's
// expect(promise).rejects runs the event loop from inside the client's own
// data callback. No ws package, no Bun.serve: the server is raw node:net.
import { expect, test } from 'bun:test'
import net from 'node:net'
import { createHash } from 'node:crypto'

function frame(text: string) {
  const p = Buffer.from(text)
  const h = p.length < 126 ? Buffer.from([0x81, p.length]) : Buffer.from([0x81, 126, p.length >> 8, p.length & 255])
  return Buffer.concat([h, p])
}

// Each client message gets a reply, then an event, written in ONE TCP write.
// The reply to the 2nd message is a longer error, so frame offsets differ.
const server = net.createServer((sock) => {
  let buf = Buffer.alloc(0), open = false, n = 0
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d])
    if (!open) {
      const i = buf.indexOf('\r\n\r\n'); if (i < 0) return
      const key = /Sec-WebSocket-Key: (.*)\r\n/i.exec(buf.toString())![1].trim()
      sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')}\r\n\r\n`)
      buf = buf.subarray(i + 4); open = true
    }
    while (buf.length >= 6) {
      const len = buf[1] & 0x7f // client frames here are < 126 bytes
      if (buf.length < 6 + len) return
      buf = buf.subarray(6 + len); n++
      const reply = n === 1 ? { reply: n, ok: true } : { reply: n, error: 'No such thing: ' + '-'.repeat(120) }
      sock.write(Buffer.concat([frame(JSON.stringify(reply)), frame(JSON.stringify({ event: n, pad: 'x'.repeat(400) }))]))
    }
  })
  sock.on('error', () => {})
})

test('a nested event loop inside the message callback keeps frame sync', async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}`)
  await new Promise((r) => (ws.onopen = r))
  const seen: string[] = []
  let error = ''
  ws.onerror = (e: any) => { error = e.message }
  const waiters = new Map<number, (m: any) => void>()
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data as string)
    seen.push(m.event ? `event ${m.event}` : `reply ${m.reply}`)
    waiters.get(m.reply)?.(m)
  }
  const request = (n: number) => new Promise<any>((resolve, reject) => {
    waiters.set(n, (m) => (m.error ? reject(new Error(m.error)) : resolve(m)))
    ws.send('req')
  })

  await request(1)
  // We resume in a microtask while the client is still parsing the TCP read
  // that held reply 1 and event 1. rejects.toThrow() spins the event loop.
  await expect(request(2)).rejects.toThrow('No such thing')
  await new Promise((r) => setTimeout(r, 200))
  ws.close(); server.close()
  expect({ seen, error }).toEqual({ seen: ['reply 1', 'event 1', 'reply 2', 'event 2'], error: '' })
})
```

Result on Bun 1.4.4:

```
-   "error": "",
+   "error": "WebSocket connection to 'ws://127.0.0.1:60813/' failed: Protocol error - RSV2 and RSV3 must be clear",
    "seen": [
      "reply 1",
-     "event 1",
      "reply 2",
```

Control: replace the `rejects.toThrow` line with `try { await request(2) } catch {}` and the test passes.

## Workaround in tests

Do not hand `expect(...).rejects` / `.resolves` a promise that a WebSocket message settles. Await the
promise first (`const err = await p.catch((e) => e)`), then assert. Waiting for any pending pushed
frame before the next request (what the host test does now) also avoids it, because the next read
then starts fresh. No change in Luca's server or client is needed.
