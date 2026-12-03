import { z } from 'zod'
import { FeatureStateSchema, FeatureEventsSchema } from '../../schemas/base.js'
import { Feature } from "../feature.js";
import { NodeContainer } from "../container.js";
import { Server, Socket } from "net";

/**
 * Zod schema for the IpcSocket feature state.
 * Tracks the operational mode of the IPC socket (server or client).
 */
export const IpcStateSchema = FeatureStateSchema.extend({
  /** The current mode of the IPC socket - either 'server' or 'client' */
  mode: z.enum(['server', 'client']).optional().describe('The current mode of the IPC socket - either server or client'),
  /** The socket path this instance is listening on or connected to */
  socketPath: z.string().optional().describe('The socket path this instance is bound to'),
})
export type IpcState = z.infer<typeof IpcStateSchema>

export const IpcEventsSchema = FeatureEventsSchema.extend({
  connection: z.tuple([
    z.string().describe('The client ID assigned to the connection'),
    z.any().describe('The connected net.Socket instance'),
  ]).describe('Emitted on the server when a new client connects (clientId, socket)'),
  disconnection: z.tuple([
    z.string().describe('The client ID that disconnected'),
  ]).describe('Emitted on the server when a client disconnects'),
  message: z.tuple([
    z.any().describe('The parsed JSON message object received over the socket'),
    z.string().optional().describe('The client ID of the sender (server mode only)'),
  ]).describe('Emitted when a complete JSON message is received (data, clientId?)'),
})

/** Tracks a pending request awaiting a reply */
type PendingRequest = {
  resolve: (value: any) => void
  reject: (reason: any) => void
  timer: ReturnType<typeof setTimeout>
}

/** Metadata for a connected client */
type ClientInfo = {
  socket: Socket
  id: string
  name?: string
  connectedAt: number
}

/**
 * IpcSocket Feature - Inter-Process Communication via Unix Domain Sockets
 * 
 * This feature provides robust IPC (Inter-Process Communication) capabilities using Unix domain sockets.
 * It supports both server and client modes, allowing processes to communicate efficiently through
 * file system-based socket connections.
 * 
 * **Key Features:**
 * - Hub-and-spoke: one server, many named clients with identity tracking
 * - Targeted messaging: sendTo(clientId), broadcast(msg, excludeId)
 * - Request/reply: ask() + reply() with timeout-based correlation
 * - Auto-reconnect: clients reconnect with exponential backoff
 * - Stale socket detection: probeSocket() before listen()
 * - Clean shutdown: stopServer() removes socket file
 *
 * **CLI commands: an open socket keeps the process alive.** A `luca` command that
 * connects as a client will hang after its work is done — the live socket (and
 * reconnect timers, when `reconnect: true`) keep the event loop running. Call
 * `ipc.disconnect()` (client) or `await ipc.stopServer()` (server) when finished,
 * and if the process still lingers, end with `process.exit(0)`.
 *
 * **Mode locking:** a single IpcSocket instance is locked to one role — the first
 * `listen()` locks it into server mode and the first `connect()` locks it into client
 * mode (attempting the other call afterwards throws). To act as both server and client
 * within one process, create two distinct instances by giving each a different `name`
 * option (instances are memoized per schema-validated options, so the differentiating
 * key must be a real option): `container.feature('ipcSocket', { name: 'hub' })` and
 * `container.feature('ipcSocket', { name: 'spoke' })`.
 *
 * **Server (Hub):**
 * ```typescript
 * const ipc = container.feature('ipcSocket');
 * await ipc.listen('/tmp/hub.sock', true);
 *
 * ipc.on('connection', (clientId, socket) => {
 *   console.log('Client joined:', clientId);
 * });
 *
 * ipc.on('message', (data, clientId) => {
 *   console.log(`From ${clientId}:`, data);
 *   // Incoming ask() requests carry a requestId — reply to complete them
 *   if (data.requestId) ipc.reply(data.requestId, { result: 42 }, clientId);
 *   // Or fire-and-forget back to the sender
 *   else ipc.sendTo(clientId, { ack: true });
 * });
 * ```
 *
 * **Client (Spoke):**
 * ```typescript
 * const ipc = container.feature('ipcSocket');
 * await ipc.connect('/tmp/hub.sock', { reconnect: true, name: 'worker-1' });
 *
 * // Fire and forget
 * await ipc.send({ type: 'status', ready: true });
 *
 * // Request/reply: ask the server and await its reply
 * const answer = await ipc.ask({ type: 'question' });
 *
 * // Answer asks initiated by the server
 * ipc.on('message', (data) => {
 *   if (data.requestId) ipc.reply(data.requestId, { result: 42 });
 * });
 * ```
 *
 * @example
 * ```typescript
 * // Complete request/reply roundtrip in a single process.
 * // Distinct `name` options yield two independent instances,
 * // one locked into server mode and one into client mode.
 * const hub = container.feature('ipcSocket', { name: 'hub' })
 * const spoke = container.feature('ipcSocket', { name: 'spoke' })
 *
 * const sock = `/tmp/ipc-example-${process.pid}.sock`
 * await hub.listen(sock, true) // `true` removes a stale socket file before binding
 *
 * // Server side: ask() requests arrive on the 'message' event with a requestId —
 * // reply with it (plus the sender's clientId when replying from the server).
 * hub.on('message', (data, clientId) => {
 *   if (data.requestId && data.type === 'sum') {
 *     hub.reply(data.requestId, { sum: data.numbers.reduce((a, b) => a + b, 0) }, clientId)
 *   }
 * })
 *
 * await spoke.connect(sock, { name: 'worker-1' })
 * const answer = await spoke.ask({ type: 'sum', numbers: [1, 2, 3] })
 * console.log(answer) // { sum: 6 }
 *
 * // Fire-and-forget alternatives: send() (client→server), sendTo()/broadcast() (server→clients)
 *
 * spoke.disconnect()
 * await hub.stopServer()
 * // In real projects the hub and spoke live in different processes —
 * // the API is identical; only the socket path is shared.
 * ```
 *
 * @template T - The state type, defaults to IpcState
 * @extends {Feature<T>}
 */
export class IpcSocket<T extends IpcState = IpcState> extends Feature<T> {
  static { Feature.register(this, 'ipcSocket') }
  /** The shortcut path for accessing this feature */
  static override shortcut = "features.ipcSocket" as const
  static override stability = 'stable' as const
  static override category = 'networking' as const
  static override stateSchema = IpcStateSchema
  static override eventsSchema = IpcEventsSchema

  /** The Node.js net Server instance (when in server mode) */
  server?: Server;

  /** Connected clients keyed by client ID (server mode only) */
  protected clients = new Map<string, ClientInfo>();

  /** Reverse lookup: socket → clientId */
  private _socketToClient = new WeakMap<Socket, string>();

  /** Per-socket NDJSON read buffers for accumulating partial lines */
  private _buffers = new WeakMap<Socket, string>();

  /** Pending request/reply correlation map */
  private _pending = new Map<string, PendingRequest>();

  /** Default timeout for ask() calls in ms */
  requestTimeoutMs = 10000;

  /** Reconnection config (client mode) */
  private _reconnect = { enabled: false, attempts: 0, maxAttempts: 10, delayMs: 1000, maxDelayMs: 30000, timer: null as ReturnType<typeof setTimeout> | null }
  private _socketPath?: string;

  /**
   * Attaches the IpcSocket feature to a NodeContainer instance.
   * Registers the feature and creates an auto-enabled instance.
   *
   * @param container - The NodeContainer to attach to
   * @returns The container for method chaining
   */
  static attach(container: NodeContainer & { ipcSocket?: IpcSocket }) {
    container.ipcSocket = container.feature("ipcSocket", { enable: true });
  }

  /**
   * Checks if the IPC socket is operating in client mode.
   *
   * @returns True if the socket is configured as a client
   */
  get isClient(): boolean {
    return this.state.get('mode') === 'client'
  }

  /**
   * Checks if the IPC socket is operating in server mode.
   *
   * @returns True if the socket is configured as a server
   */
  get isServer(): boolean {
    return this.state.get('mode') === 'server'
  }

  /**
   * Returns the number of currently connected clients (server mode).
   */
  get clientCount(): number {
    return this.clients.size
  }

  /**
   * Returns info about all connected clients (server mode).
   */
  get connectedClients(): Array<{ id: string; name?: string; connectedAt: number }> {
    return Array.from(this.clients.values()).map(({ id, name, connectedAt }) => ({ id, name, connectedAt }))
  }

  /**
   * Starts the IPC server listening on the specified socket path.
   * 
   * This method sets up a Unix domain socket server that can accept multiple client connections.
   * Each connected client is tracked, and the server automatically handles connection lifecycle
   * events. Messages received from clients are JSON-parsed and emitted as 'message' events.
   * 
   * **Server Behavior:**
   * - Tracks all connected clients in the sockets Set
   * - Automatically removes clients when they disconnect
   * - JSON-parses incoming messages and emits 'message' events
   * - Emits 'connection' events when clients connect
   * - Prevents starting multiple servers on the same instance
   * 
   * **Socket File Management:**
   * - Resolves the socket path relative to the container's working directory
   * - Optionally removes existing socket files to prevent "address in use" errors
   * - Throws error if socket file exists and removeLock is false
   * 
   * @param socketPath - The file system path for the Unix domain socket
   * @param removeLock - Whether to remove existing socket file (default: false)
   * @returns Promise resolving to the created Node.js Server instance
   * 
   * @throws {Error} When already in client mode, server already running, or socket file exists
   * 
   * @example
   * ```typescript
   * const sock = `/tmp/myapp-${process.pid}.sock`
   *
   * // `true` removes a stale socket file first (probes it; throws if a live
   * // process is already listening on the path)
   * const server = await ipc.listen(sock, true);
   *
   * // Handle connections and messages — both events include the client ID
   * ipc.on('connection', (clientId, socket) => {
   *   console.log('New client connected:', clientId);
   * });
   *
   * ipc.on('message', (data, clientId) => {
   *   console.log(`Received from ${clientId}:`, data);
   *   // Echo back to all clients
   *   ipc.broadcast({ echo: data });
   * });
   *
   * // An open server holds the event loop — stop it when your command is done
   * await ipc.stopServer();
   * ```
   */
  async listen(socketPath: string, removeLock = false): Promise<Server> {
    socketPath = this.container.paths.resolve(socketPath)

    if (this.container.fs.exists(socketPath)) {
      if (removeLock) {
        const alive = await this.probeSocket(socketPath)
        if (alive) {
          throw new Error(`Socket ${socketPath} is already in use by a live process`)
        }
        await this.container.fs.rm(socketPath)
      } else {
        throw new Error('Lock already exists')
      }
    }

    if(this.isClient) {
      throw new Error("Cannot listen on a client socket.");
    }

    this.state.set('mode', 'server')
    this.state.set('socketPath', socketPath)
    this._socketPath = socketPath

    if (this.server) {
      throw new Error("An IPC server is already running.");
    }

    this.server = new Server((socket) => {
      const clientId = this.container.utils.uuid()
      const clientInfo: ClientInfo = { socket, id: clientId, connectedAt: Date.now() }
      this.clients.set(clientId, clientInfo)
      this._socketToClient.set(socket, clientId)
      this._buffers.set(socket, '');

      // Send the client its assigned ID
      socket.write(JSON.stringify({ type: '__ipc:welcome', clientId }) + '\n')

      socket.on("close", () => {
        this.clients.delete(clientId);
        this.emit('disconnection', clientId)
      });

      socket.on('data', (chunk) => {
        this._handleChunk(socket, chunk)
      })

      this.emit('connection', clientId, socket)
    });

    this.server.listen(socketPath);

    return this.server;
  }

  /**
   * Stops the IPC server and cleans up all connections.
   * 
   * This method gracefully shuts down the server by:
   * 1. Closing the server listener
   * 2. Destroying all active client connections
   * 3. Clearing the sockets tracking set
   * 4. Resetting the server instance
   * 
   * @returns Promise that resolves when the server is fully stopped
   * 
   * @throws {Error} When no server is currently running
   * 
   * @example
   * ```typescript
   * // Graceful shutdown
   * try {
   *   await ipc.stopServer();
   *   console.log('IPC server stopped successfully');
   * } catch (error) {
   *   console.error('Failed to stop server:', error.message);
   * }
   * ```
   */
  stopServer(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.server) {
        reject(new Error("No IPC server is running."));
        return;
      }

      this.server.close((err) => {
        // Clean up socket file
        if (this._socketPath && this.container.fs.exists(this._socketPath)) {
          try { this.container.fs.rm(this._socketPath) } catch {}
        }
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });

      for (const { socket } of this.clients.values()) {
        socket.destroy()
      }
      this.clients.clear();
      this._pending.forEach(({ timer }) => clearTimeout(timer))
      this._pending.clear()
      this.server = undefined;
    });
  }

  /** The client connection socket (client mode only) */
  _connection?: Socket

  /**
   * Gets the current client connection socket.
   * 
   * @returns The active Socket connection, or undefined if not connected
   */
  get connection(): Socket | undefined {
    return this._connection
  }

  /**
   * Broadcasts a message to all connected clients (server mode only).
   *
   * Each connected client receives the broadcast as a `message` event.
   * Messages are JSON-encoded in an envelope carrying a UUID for correlation.
   * Clients whose sockets are no longer writable are silently skipped.
   *
   * @param message - The message object to broadcast
   * @param exclude - Optional client ID to exclude from broadcast
   * @returns This instance for method chaining
   *
   * @example
   * ```typescript
   * ipc.broadcast({
   *   type: 'notification',
   *   message: 'Deployment starting',
   *   timestamp: Date.now()
   * })
   * ```
   */
  broadcast(message: any, exclude?: string): this {
    const envelope = JSON.stringify({
      data: message,
      id: this.container.utils.uuid()
    }) + '\n'

    for (const [clientId, { socket }] of this.clients) {
      if (clientId === exclude) continue
      if (!socket.writable) continue
      socket.write(envelope)
    }

    return this
  }

  /**
   * Sends a message to a specific client by ID (server mode only).
   *
   * @param clientId - The target client ID
   * @param message - The message to send
   * @returns True if the message was sent, false if client not found or not writable
   *
   * @example
   * ```typescript
   * // Reply directly to the sender of an incoming message
   * ipc.on('message', (data, clientId) => {
   *   if (clientId) ipc.sendTo(clientId, { ack: true })
   * })
   * ```
   */
  sendTo(clientId: string, message: any): boolean {
    const client = this.clients.get(clientId)
    if (!client || !client.socket.writable) return false

    client.socket.write(JSON.stringify({
      data: message,
      id: this.container.utils.uuid()
    }) + '\n')

    return true
  }

  /**
   * Fire-and-forget: sends a message to the server (client mode only).
   * For server→client, use sendTo() or broadcast(). When you need a
   * correlated response, use ask() instead.
   *
   * @param message - The message to send
   *
   * @throws {Error} When there is no active connection
   *
   * @example
   * ```typescript
   * // A live hub to talk to (in real projects it runs in another process)
   * const hub = container.feature('ipcSocket', { name: 'hub' })
   * const sock = `/tmp/send-demo-${process.pid}.sock`
   * await hub.listen(sock, true)
   * hub.on('message', (data, clientId) => console.log('hub received:', data))
   *
   * const ipc = container.feature('ipcSocket', { name: 'spoke' })
   * await ipc.connect(sock)
   * await ipc.send({ type: 'status', ready: true })
   *
   * await container.utils.sleep(100)  // let the message arrive
   * ipc.disconnect(); await hub.stopServer()
   * ```
   */
  async send(message: any): Promise<void> {
    if(!this._connection) {
      throw new Error("No connection.")
    }

    const id = this.container.utils.uuid()
    this._connection.write(JSON.stringify({ id, data: message }) + '\n')
  }

  /**
   * Sends a message and waits for a correlated reply.
   * Works in both client and server mode.
   *
   * On the receiving side the message is delivered via the 'message' event with
   * a `requestId` property merged onto the payload; the recipient should call
   * `reply(requestId, response)` (plus the sender's clientId when replying from
   * a server) to resolve this promise.
   *
   * @param message - The message to send
   * @param options - Optional: clientId (server mode target), timeoutMs
   * @returns The reply data
   *
   * @throws {Error} On timeout (default 10s), or in server mode when clientId is omitted
   *
   * @example
   * ```typescript
   * // Full roundtrip: hub answers a spoke's ask (distinct `name` options
   * // yield two independent instances — see the class example)
   * const hub = container.feature('ipcSocket', { name: 'hub' })
   * const sock = `/tmp/ask-demo-${process.pid}.sock`
   * await hub.listen(sock, true)
   * hub.on('message', (data, clientId) => {
   *   if (data.requestId) hub.reply(data.requestId, { sum: data.numbers.reduce((a, b) => a + b, 0) }, clientId)
   * })
   *
   * const ipc = container.feature('ipcSocket', { name: 'spoke' })
   * await ipc.connect(sock)
   * const answer = await ipc.ask({ type: 'sum', numbers: [1, 2, 3] })
   * console.log(answer) // { sum: 6 }
   *
   * // Server → client works too: ipc.ask(msg, { clientId, timeoutMs: 2000 })
   * ipc.disconnect(); await hub.stopServer()
   * ```
   */
  async ask(message: any, options?: { clientId?: string; timeoutMs?: number }): Promise<any> {
    const requestId = this.container.utils.uuid()
    const timeoutMs = options?.timeoutMs ?? this.requestTimeoutMs

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(requestId)
        reject(new Error(`IPC ask timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      this._pending.set(requestId, { resolve, reject, timer })

      const envelope = JSON.stringify({
        id: requestId,
        data: message,
        requestId,
      }) + '\n'

      if (this.isServer) {
        const clientId = options?.clientId
        if (!clientId) {
          clearTimeout(timer)
          this._pending.delete(requestId)
          reject(new Error('ask() in server mode requires options.clientId'))
          return
        }
        const client = this.clients.get(clientId)
        if (!client || !client.socket.writable) {
          clearTimeout(timer)
          this._pending.delete(requestId)
          reject(new Error(`Client ${clientId} not found or not writable`))
          return
        }
        client.socket.write(envelope)
      } else {
        if (!this._connection) {
          clearTimeout(timer)
          this._pending.delete(requestId)
          reject(new Error('No connection'))
          return
        }
        this._connection.write(envelope)
      }
    })
  }

  /**
   * Sends a reply to a previous ask() call, correlated by requestId.
   *
   * Incoming ask() requests surface their `requestId` on the payload delivered
   * to the 'message' event, so a handler can correlate the reply:
   *
   * ```typescript
   * // Server side — the 'message' handler receives (data, clientId)
   * ipc.on('message', (data, clientId) => {
   *   if (data.requestId) ipc.reply(data.requestId, { result: 42 }, clientId)
   * })
   * ```
   *
   * @param requestId - The requestId from the incoming message
   * @param data - The reply payload
   * @param clientId - Target client (required in server mode; omit in client mode)
   *
   * @throws {Error} In server mode when clientId is omitted
   *
   * @example
   * ```typescript
   * // Two instances in one process: different `name` options give different instances
   * const hub = container.feature('ipcSocket', { name: 'hub' })
   * const sock = `/tmp/reply-demo-${process.pid}.sock`
   * await hub.listen(sock, true)
   * hub.on('message', (data, clientId) => {
   *   // data => { a: 2, b: 3, requestId: '356d5c17-...' }. requestId is only there for an ask().
   *   if (data.requestId) hub.reply(data.requestId, { total: data.a + data.b }, clientId)
   * })
   *
   * const spoke = container.feature('ipcSocket', { name: 'spoke' })
   * await spoke.connect(sock)
   * const answer = await spoke.ask({ a: 2, b: 3 }) // => { total: 5 } (the reply payload itself)
   * spoke.disconnect(); await hub.stopServer()
   * ```
   */
  reply(requestId: string, data: any, clientId?: string): void {
    const envelope = JSON.stringify({
      id: this.container.utils.uuid(),
      data,
      replyTo: requestId,
    }) + '\n'

    if (this.isServer) {
      if (!clientId) {
        throw new Error('reply() in server mode requires a clientId (the second argument of the "message" event)')
      }
      const client = this.clients.get(clientId)
      if (client?.socket.writable) {
        client.socket.write(envelope)
      }
    } else if (this._connection) {
      this._connection.write(envelope)
    }
  }

  /** The server-assigned client ID (client mode only) */
  clientId?: string;

  /**
   * Connects to an IPC server at the specified socket path (client mode).
   *
   * @param socketPath - Path to the server's Unix domain socket
   * @param options - Optional: reconnect (enable auto-reconnect with exponential backoff), name (identify this client to the server)
   * @returns The established Socket connection
   *
   * @throws {Error} When this instance is already locked into server mode
   *
   * @example
   * ```typescript
   * // A live hub to connect to (in real projects it runs in another process)
   * const hub = container.feature('ipcSocket', { name: 'hub' })
   * const sock = `/tmp/connect-demo-${process.pid}.sock`
   * await hub.listen(sock, true)
   *
   * const ipc = container.feature('ipcSocket', { name: 'spoke' })
   * await ipc.connect(sock, { reconnect: false, name: 'worker-1' })
   *
   * ipc.on('message', (data) => {
   *   console.log('From server:', data)
   * })
   *
   * // The server assigns this client an ID on connect
   * console.log('My client id:', ipc.clientId)
   *
   * ipc.disconnect(); await hub.stopServer()
   * ```
   */
  async connect(socketPath: string, options?: { reconnect?: boolean; name?: string }): Promise<Socket> {
    if(this.isServer) {
      throw new Error("Cannot connect on a server socket.")
    }

    if(this._connection) {
      return this._connection
    }

    this._socketPath = socketPath
    this.state.set('socketPath', socketPath)

    if (options?.reconnect !== undefined) {
      this._reconnect.enabled = options.reconnect
    }

    const connection: Socket = await this._doConnect(socketPath)

    connection.on("close", () => {
      this._connection = undefined
      this.clientId = undefined
      if (this._reconnect.enabled) {
        this._scheduleReconnect()
      }
    })

    this._buffers.set(connection, '');
    connection.on("data", (chunk) => {
      this._handleChunk(connection, chunk)
    })

    this._connection = connection
    this._reconnect.attempts = 0

    // Send identity if a name was provided
    if (options?.name) {
      connection.write(JSON.stringify({
        id: this.container.utils.uuid(),
        data: { type: '__ipc:identify', name: options.name }
      }) + '\n')
    }

    return connection
  }

  private _doConnect(socketPath: string): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = new Socket();
      socket.connect(socketPath, () => resolve(socket));
      socket.on("error", (err) => reject(err));
    })
  }

  private _scheduleReconnect() {
    if (this._reconnect.timer) return
    if (this._reconnect.attempts >= this._reconnect.maxAttempts) {
      this.emit('message', { type: '__ipc:reconnect_failed', attempts: this._reconnect.attempts })
      return
    }

    const delay = Math.min(
      this._reconnect.delayMs * Math.pow(2, this._reconnect.attempts),
      this._reconnect.maxDelayMs
    )
    this._reconnect.attempts++

    this._reconnect.timer = setTimeout(async () => {
      this._reconnect.timer = null
      if (!this._socketPath) return

      try {
        await this.connect(this._socketPath)
      } catch {
        this._scheduleReconnect()
      }
    }, delay)
  }

  /**
   * Disconnects the client and stops any reconnection attempts.
   *
   * Call this when a CLI command finishes its work — an open socket (and any
   * reconnect timers) keeps the event loop alive, so a command that skips
   * disconnect() will hang instead of exiting.
   *
   * @example
   * ```typescript
   * const hub = container.feature('ipcSocket', { name: 'hub' })
   * const sock = `/tmp/disconnect-demo-${process.pid}.sock`
   * await hub.listen(sock, true)
   *
   * const ipc = container.feature('ipcSocket', { name: 'spoke' })
   * await ipc.connect(sock)
   *
   * // ...do your work, then:
   * ipc.disconnect() // let the process exit cleanly
   * await hub.stopServer()
   * ```
   */
  disconnect(): void {
    this._reconnect.enabled = false
    if (this._reconnect.timer) {
      clearTimeout(this._reconnect.timer)
      this._reconnect.timer = null
    }
    if (this._connection) {
      this._connection.destroy()
      this._connection = undefined
    }
    this._pending.forEach(({ timer }) => clearTimeout(timer))
    this._pending.clear()
  }

  /**
   * Probe an existing socket to see if a live listener is behind it.
   * Attempts a quick connect (500ms timeout) — if it succeeds, someone is
   * listening. Used internally by listen(socketPath, true) to distinguish a
   * stale socket file (safe to remove) from one owned by a live process.
   *
   * @param socketPath - Path to the socket file to probe
   * @returns True if a live process is listening on the socket
   *
   * @example
   * ```typescript
   * const sock = `/tmp/probe-demo-${process.pid}.sock`
   *
   * console.log(await ipc.probeSocket(sock)) // false — nothing listening
   *
   * await ipc.listen(sock, true)
   * // Probing from any process now reports a live listener
   * const other = container.feature('ipcSocket', { name: 'prober' })
   * console.log(await other.probeSocket(sock)) // true
   *
   * await ipc.stopServer()
   * ```
   */
  probeSocket(socketPath: string): Promise<boolean> {
    if (!this.container.fs.exists(socketPath)) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      const probe = new Socket()
      const timer = setTimeout(() => {
        probe.destroy()
        resolve(false)
      }, 500)

      probe.once('connect', () => {
        clearTimeout(timer)
        probe.destroy()
        resolve(true)
      })

      probe.once('error', () => {
        clearTimeout(timer)
        probe.destroy()
        resolve(false)
      })

      probe.connect(socketPath)
    })
  }

  private _handleChunk(socket: Socket, chunk: Buffer): void {
    let buffer = (this._buffers.get(socket) || '') + chunk.toString()
    const lines = buffer.split(/\r?\n/)
    this._buffers.set(socket, lines.pop() || '')

    for (const line of lines) {
      if (!line.trim()) continue
      try {
        const parsed = JSON.parse(line)

        // Handle protocol messages
        if (parsed.type === '__ipc:welcome' && parsed.clientId) {
          this.clientId = parsed.clientId
          this.state.set('mode', 'client')
          continue
        }

        if (parsed.data?.type === '__ipc:identify' && this.isServer) {
          const clientId = this._socketToClient.get(socket)
          if (clientId) {
            const client = this.clients.get(clientId)
            if (client) client.name = parsed.data.name
          }
          continue
        }

        // Handle reply correlation
        const replyTo = parsed.replyTo
        if (replyTo && this._pending.has(replyTo)) {
          const pending = this._pending.get(replyTo)!
          this._pending.delete(replyTo)
          clearTimeout(pending.timer)
          pending.resolve(parsed.data)
          continue
        }

        // Regular message — include sender clientId in server mode.
        // If the envelope carries a requestId (an ask() in flight), preserve it
        // on the emitted payload so handlers can wire up reply(requestId, ...).
        const clientId = this._socketToClient.get(socket)
        let payload = parsed.data ?? parsed
        if (parsed.requestId != null) {
          payload = (payload !== null && typeof payload === 'object' && !Array.isArray(payload))
            ? { ...payload, requestId: parsed.requestId }
            : { data: payload, requestId: parsed.requestId }
        }
        this.emit('message', payload, clientId)
      } catch {
        // Malformed JSON line — skip
      }
    }
  }
}

export default IpcSocket