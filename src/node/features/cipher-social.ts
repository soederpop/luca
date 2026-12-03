import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import { Feature } from '../feature.js'
import { x25519 } from '@noble/curves/ed25519.js'
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'
import { blake3 } from '@noble/hashes/blake3.js'
import { randomBytes } from '@noble/hashes/utils.js'
// `@number0/iroh` is an optional native addon (a platform-specific `.node`). It's loaded
// lazily at call time (see loadIroh) so (a) importing this feature at startup stays cheap —
// the heavy native init is deferred to the first connect() — and (b) luca-as-a-library /
// from-source consumers get a clear install hint when it isn't present. The compiled binary
// carries an embedded copy, so the bare-specifier import there resolves without any install.
// Only the TYPES are imported here — `import type` is erased at runtime.
import type { NodeAddr, BlobFormat } from '@number0/iroh'

export interface BlobMeta {
  hash: string
  format: string
  size: number
  filename: string
  nodeAddr: NodeAddr
}

// Default topic — matches Cipher's public topic_to_id() Rust implementation
const DEFAULT_TOPIC_BYTES = Array.from(blake3(new TextEncoder().encode('cipher/content/v1')))

// Pinned iroh version — surfaced in the install instructions when the addon is missing.
const PINNED_IROH_VERSION = '0.35.0'

export const CipherOptionsSchema = FeatureOptionsSchema.extend({
  /** Name for this agent — used as display name and to namespace stored identity */
  name: z.string().default('luca-agent').describe('Agent display name'),
  /** Override directory for Iroh node data and identity. Defaults to ~/.luca/cipher/<name> */
  dataDir: z.string().optional().describe('Data directory override'),
  /**
   * Full Iroh NodeAddr JSON objects for bootstrap peers.
   * Each entry: { nodeId: string, relayUrl?: string, addresses?: string[] }
   * Get this from another agent's `nodeAddr` state field.
   */
  bootstrapAddrs: z.array(z.string()).default([]).describe('JSON-encoded Iroh NodeAddr objects for bootstrap'),
  /**
   * Private mesh identifier. All agents sharing this value subscribe to the same
   * derived gossip topic and are invisible to agents on different meshes.
   * Defaults to the public Cipher topic — omit only if you want interop with
   * the Cipher desktop app.
   */
  meshId: z.string().optional().describe('Private mesh ID — derives a closed gossip topic'),
})
export type CipherOptions = z.infer<typeof CipherOptionsSchema>

export const CipherStateSchema = FeatureStateSchema.extend({
  connected: z.boolean().default(false).describe('Whether connected to the Cipher gossip mesh'),
  nodeId: z.string().optional().describe('Iroh transport node ID'),
  nodeAddr: z.string().optional().describe('Full Iroh NodeAddr as JSON — share with peers for bootstrapping'),
  publicKey: z.string().optional().describe('Agent X25519 public key (base64) — share this with peers'),
  peers: z.number().default(0).describe('Known peers seen via presence announcements'),
})
export type CipherState = z.infer<typeof CipherStateSchema>

export const CipherEventsSchema = FeatureEventsSchema.extend({
  connected: z.tuple([z.object({
    nodeId: z.string(),
    publicKey: z.string(),
  })]).describe('Connected to mesh'),
  message: z.tuple([z.object({
    from: z.string(),
    payload: z.any(),
    timestamp: z.number(),
  })]).describe('Decrypted message received'),
  presence: z.tuple([z.object({
    publicKey: z.string(),
    name: z.string(),
    nodeId: z.string().optional(),
  })]).describe('Peer announced presence'),
  error: z.tuple([z.string()]).describe('Error occurred'),
})

/**
 * Cipher P2P feature — connects a Luca agent to the Cipher encrypted social network.
 *
 * Each agent gets a persistent X25519 identity. Messages are encrypted using
 * Cipher's GossipEnvelope/SealedBox format (ephemeral X25519 ECDH + XChaCha20-Poly1305),
 * fully compatible with the Cipher desktop app.
 *
 * The feature id is `cipherSocial`. It needs the optional `@number0/iroh`
 * native addon: `connect()` throws with the install command when it is
 * missing. A peer is addressed by its base64 X25519 public key. Two agents
 * find each other faster when one passes the other's `nodeAddrJson` in
 * `bootstrapAddrs`.
 *
 * @example
 * ```typescript
 * // (no-run) needs the @number0/iroh addon and the network
 * const cipher = container.feature('cipherSocial', { name: 'planner-agent', meshId: 'bike-shop' })
 * await cipher.connect()
 * console.log('My public key:', cipher.publicKey)
 *
 * cipher.on('message', ({ from, payload, timestamp }) => {
 *   console.log('Message from', from.slice(0, 8), payload)
 * })
 *
 * await cipher.send(recipientPublicKey, { type: 'task', data: { order: 42 } })
 * await cipher.disconnect()
 * ```
 */
export class CipherSocialFeature extends Feature<CipherState, CipherOptions> {
  static override shortcut = 'features.cipherSocial' as const
  static override stability = 'experimental' as const
  static override category = 'media-browser' as const
  static override stateSchema = CipherStateSchema
  static override optionsSchema = CipherOptionsSchema
  static override eventsSchema = CipherEventsSchema
  static { Feature.register(this, 'cipherSocial') }

  // Typed `any` — the iroh node's runtime API is dynamic and its types are only
  // available when the optional `@number0/iroh` addon is installed.
  private _iroh: any = null
  private _irohModule: { Iroh: any; SetTagOption: any; BlobDownloadOptions: any } | null = null
  private _sender: any = null
  private _privateKey: Uint8Array | null = null
  private _publicKey: Uint8Array | null = null
  private _knownPeers: Map<string, { name: string; nodeId?: string }> = new Map()

  private get fs() { return this.container.feature('fs') }
  private get os() { return this.container.feature('os') as any }

  private get topicBytes(): number[] {
    if (this.options.meshId) {
      return Array.from(blake3(new TextEncoder().encode(`luca/mesh/v1/${this.options.meshId}`)))
    }
    return DEFAULT_TOPIC_BYTES
  }

  private get identityPath(): string {
    return this.container.paths.resolve(this.dataDir, 'identity.json')
  }

  private get irohDataDir(): string {
    return this.container.paths.resolve(this.dataDir, 'iroh')
  }

  /**
   * Instructive error thrown when `@number0/iroh` can't be loaded — tells the user
   * exactly how to make the cipherSocial feature work.
   */
  private irohMissingError(detail: string): Error {
    return new Error(
      `The cipherSocial feature needs the "@number0/iroh" native addon, which couldn't be loaded.\n` +
      `It's an optional native dependency. Install it in your project's node_modules, then\n` +
      `re-run from the project root:\n` +
      `  bun add @number0/iroh@${PINNED_IROH_VERSION}\n\n` +
      `(${detail})`,
    )
  }

  /**
   * Lazily load the `@number0/iroh` native addon at call time.
   *
   * Resolves it at runtime — trying the absolute `cwd/node_modules` path first (so a
   * project-local install resolves against the real filesystem) and falling back to a bare
   * import, which the compiled binary satisfies from its embedded copy. When it can't be
   * loaded at all (e.g. luca used as a library with iroh not installed) we throw an
   * instructive error. The result is cached so the heavy native init happens once.
   */
  private async loadIroh(): Promise<{ Iroh: any; SetTagOption: any; BlobDownloadOptions: any }> {
    if (this._irohModule) return this._irohModule

    let mod: any
    try {
      const cwdModulePath = this.container.paths.resolve(this.container.cwd, 'node_modules', '@number0', 'iroh')
      try {
        mod = await import(cwdModulePath)
      } catch {
        mod = await import('@number0/iroh')
      }
    } catch (err: any) {
      throw this.irohMissingError(`native loader error: ${err?.message ?? err}`)
    }

    // CJS interop: named exports may sit on the namespace or its default.
    const resolved = mod?.Iroh ? mod : (mod?.default ?? mod)
    const { Iroh, SetTagOption, BlobDownloadOptions } = resolved
    if (!Iroh || !SetTagOption || !BlobDownloadOptions) {
      throw this.irohMissingError('the package loaded but did not expose the expected Iroh API')
    }

    this._irohModule = { Iroh, SetTagOption, BlobDownloadOptions }
    return this._irohModule
  }

  /**
   * Connect to the Cipher gossip mesh. Generates identity on first run.
   * With `bootstrapAddrs` it waits up to 8 seconds to join those peers. It
   * resolves either way, so a resolved connect() does not prove a peer is
   * reachable. Listen for `presence` to know who is there.
   *
   * @example
   * ```typescript
   * // (no-run) needs the @number0/iroh addon and the network
   * const cipher = container.feature('cipherSocial', {
   *   name: 'shop-agent',
   *   bootstrapAddrs: [otherAgentNodeAddrJson], // the other agent's cipher.nodeAddrJson
   * })
   * cipher.on('presence', ({ publicKey, name, nodeId }) => console.log('saw', name, publicKey))
   * await cipher.connect()
   * console.log(cipher.publicKey)    // 'gMb7G/sgdK3Xm/tAkCC9N4BYeHRURSo4CQ5YYw1zMR0='
   * console.log(cipher.nodeAddrJson) // JSON string, give it to peers for bootstrapAddrs
   * ```
   */
  async connect(): Promise<void> {
    const { Iroh } = await this.loadIroh()
    await this.loadOrGenerateKeypair()

    this.fs.ensureFolder(this.irohDataDir)
    this._iroh = await Iroh.persistent(this.irohDataDir)
    const nodeId = await this._iroh.net.nodeId()
    const nodeAddr = await this._iroh.net.nodeAddr()

    // Add bootstrap peer addresses so Iroh knows how to reach them
    const bootstrapNodeIds: string[] = []
    for (const addrJson of this.options.bootstrapAddrs) {
      try {
        const addr = JSON.parse(addrJson)
        await this._iroh.net.addNodeAddr(addr)
        bootstrapNodeIds.push(addr.nodeId)
      } catch (e) {
        // ignore malformed bootstrap entries
      }
    }

    // When bootstrapping, wait for the joined event before considering the mesh ready.
    // Without this, broadcast() fires before the gossip connection is established.
    let meshReady: (() => void) | null = null
    const meshJoined = bootstrapNodeIds.length > 0
      ? new Promise<void>(resolve => { meshReady = resolve })
      : Promise.resolve()

    this._sender = await this._iroh.gossip.subscribe(
      this.topicBytes,
      bootstrapNodeIds,
      (error: Error | null, event: any) => {
        if (error) {
          this.emit('error', error.message)
          return
        }
        if (event.joined && meshReady) {
          meshReady()
          meshReady = null
        }
        if (event.received) {
          this.handleIncoming(event.received)
        }
      }
    )

    // Wait for mesh to be ready (or 8s timeout to avoid hanging forever)
    await Promise.race([
      meshJoined,
      new Promise<void>(resolve => setTimeout(resolve, 8000)),
    ])

    const publicKey = Buffer.from(this._publicKey!).toString('base64')
    this.setState({ connected: true, nodeId, nodeAddr: JSON.stringify(nodeAddr), publicKey })
    this.emit('connected', { nodeId, publicKey })

    await this.announcePresence()
  }

  /**
   * Send an encrypted message to a specific agent by their X25519 public key.
   * The payload can be any JSON-serializable value. Returns nothing: there
   * is no delivery receipt. Throws when connect() was not called first.
   *
   * @example
   * ```typescript
   * // (no-run) needs the @number0/iroh addon and the network
   * await cipher.send(recipientPublicKey, { type: 'text', text: 'The repair is ready' })
   *
   * // The recipient gets the same payload back in its 'message' event:
   * cipher.on('message', ({ from, payload, timestamp }) => {
   *   // from: the sender's base64 public key
   *   // payload: { type: 'text', text: 'The repair is ready' }
   *   // timestamp: 1796260136 (seconds, not milliseconds)
   * })
   * ```
   */
  async send(recipientPublicKey: string, payload: any): Promise<void> {
    if (!this._sender || !this._publicKey) throw new Error('Not connected — call connect() first')

    const contentPayload = {
      DirectMessage: {
        content: JSON.stringify({ 'luca:v1': payload }),
        thread_id: null,
      }
    }

    const envelope = this.buildEnvelope([recipientPublicKey], contentPayload)
    const p2pMessage = { SealedEnvelope: { envelope_json: JSON.stringify(envelope) } }
    await this._sender.broadcast(Array.from(Buffer.from(JSON.stringify(p2pMessage))))
  }

  /** Broadcast presence so other agents learn your public key and name. */
  async announcePresence(): Promise<void> {
    if (!this._sender || !this._publicKey) return
    const presence = {
      Presence: {
        public_key: Buffer.from(this._publicKey).toString('base64'),
        display_name: this.options.name,
        node_id: this.state.get('nodeId') ?? '',
        timestamp: Date.now(),
        // Required fields for Cipher protocol compat
        user_id: this.agentUserId,
        encryption_public_key: Buffer.from(this._publicKey).toString('base64'),
        device_id: this.agentUserId,
        bio: 'Luca agent',
        profile_picture: '',
        profile_signature: null,
        node_addr: { node_id: this.state.get('nodeId') ?? '', relay_url: null, direct_addresses: [] },
      }
    }
    await this._sender.broadcast(Array.from(Buffer.from(JSON.stringify(presence))))
  }

  async disconnect(): Promise<void> {
    await this._sender?.close()
    await this._iroh?.node.shutdown()
    this._iroh = null
    this._sender = null
    this.setState({ connected: false })
  }

  get publicKey(): string | undefined {
    return this.state.get('publicKey')
  }

  get nodeId(): string | undefined {
    return this.state.get('nodeId')
  }

  /** Full NodeAddr JSON — pass this to other agents via --bootstrap-addr for immediate connectivity */
  get nodeAddrJson(): string | undefined {
    return this.state.get('nodeAddr')
  }

  get knownPeers(): Map<string, { name: string; nodeId?: string }> {
    return this._knownPeers
  }

  /**
   * Store a file as an Iroh blob. Returns a BlobMeta object that you can
   * include in a message so the recipient can fetch the file.
   * @param filePath Path to the file (relative to container.cwd)
   */
  async storeFile(filePath: string): Promise<BlobMeta> {
    if (!this._iroh) throw new Error('Not connected — call connect() first')
    const { SetTagOption } = await this.loadIroh()
    const absolutePath = this.container.paths.resolve(filePath)
    const filename = absolutePath.split('/').pop() ?? filePath

    const hash = await new Promise<string>((resolve, reject) => {
      this._iroh!.blobs.addFromPath(
        absolutePath,
        true,
        SetTagOption.auto(),
        { wrap: false },
        (err: Error | null, progress: any) => {
          if (err) return reject(err)
          if (progress.allDone) resolve(progress.allDone.hash)
        }
      )
    })

    const size = Number(await this._iroh.blobs.size(hash))
    const nodeAddr = await this._iroh.net.nodeAddr()

    return { hash, format: 'Raw', size, filename, nodeAddr }
  }

  /**
   * Store raw bytes as an Iroh blob. Useful for in-memory data like
   * generated images, JSON exports, etc.
   * @param data Buffer or Uint8Array to store
   * @param filename Optional logical filename to include in the metadata
   */
  async storeBytes(data: Buffer | Uint8Array, filename = 'blob'): Promise<BlobMeta> {
    if (!this._iroh) throw new Error('Not connected — call connect() first')
    const outcome = await this._iroh.blobs.addBytes(Array.from(data))
    const size = Number(await this._iroh.blobs.size(outcome.hash))
    const nodeAddr = await this._iroh.net.nodeAddr()
    return { hash: outcome.hash, format: outcome.format, size, filename, nodeAddr }
  }

  /**
   * Fetch a blob from a peer and return its contents as a Buffer.
   * @param hash Blob hash from the message payload
   * @param senderNodeAddr NodeAddr of the sender (from the message payload)
   */
  async fetchBlob(hash: string, senderNodeAddr: NodeAddr): Promise<Buffer> {
    if (!this._iroh) throw new Error('Not connected — call connect() first')
    const { SetTagOption, BlobDownloadOptions } = await this.loadIroh()
    await this._iroh.net.addNodeAddr(senderNodeAddr)
    const opts = new BlobDownloadOptions('Raw' as BlobFormat, [senderNodeAddr], SetTagOption.auto())

    await new Promise<void>((resolve, reject) => {
      this._iroh!.blobs.download(hash, opts, (err: Error | null, progress: any) => {
        if (err) return reject(err)
        if (progress.allDone) resolve()
      })
    })

    return Buffer.from(await this._iroh.blobs.readToBytes(hash))
  }

  /**
   * Fetch a blob from a peer and save it to disk.
   * @param hash Blob hash from the message payload
   * @param senderNodeAddr NodeAddr of the sender
   * @param outputPath Where to save the file (relative to container.cwd)
   */
  async fetchBlobToFile(hash: string, senderNodeAddr: NodeAddr, outputPath: string): Promise<void> {
    if (!this._iroh) throw new Error('Not connected — call connect() first')
    const { SetTagOption, BlobDownloadOptions } = await this.loadIroh()
    const absolutePath = this.container.paths.resolve(outputPath)
    const dir = absolutePath.split('/').slice(0, -1).join('/')
    this.fs.ensureFolder(dir)

    await this._iroh.net.addNodeAddr(senderNodeAddr)
    const opts = new BlobDownloadOptions('Raw' as BlobFormat, [senderNodeAddr], SetTagOption.auto())

    await new Promise<void>((resolve, reject) => {
      this._iroh!.blobs.download(hash, opts, (err: Error | null, progress: any) => {
        if (err) return reject(err)
        if (progress.allDone) resolve()
      })
    })

    await this._iroh.blobs.writeToPath(hash, absolutePath)
  }

  /**
   * Send a file to a recipient. Stores the file as a blob then sends
   * the hash and node address so they can fetch it directly.
   * @param recipientPublicKey Recipient's X25519 public key (base64)
   * @param filePath Path to the file (relative to container.cwd)
   * @param caption Optional text caption
   *
   * @example
   * ```typescript
   * // (no-run) needs the @number0/iroh addon and the network
   * await cipher.sendFile(recipientPublicKey, 'reports/weekly.pdf', 'This week')
   *
   * // The recipient gets a payload of type 'file' and fetches the blob:
   * cipher.on('message', async ({ payload }) => {
   *   if (payload.type !== 'file') return
   *   // payload: { type, filename, blobHash, blobFormat, blobNodeAddr, size, caption }
   *   await cipher.fetchBlobToFile(payload.blobHash, payload.blobNodeAddr, `inbox/${payload.filename}`)
   * })
   * ```
   */
  async sendFile(recipientPublicKey: string, filePath: string, caption?: string): Promise<void> {
    const blob = await this.storeFile(filePath)
    await this.send(recipientPublicKey, {
      type: 'file',
      filename: blob.filename,
      blobHash: blob.hash,
      blobFormat: blob.format,
      blobNodeAddr: blob.nodeAddr,
      size: blob.size,
      caption: caption ?? null,
    })
  }

  /**
   * Load or generate the keypair without starting the Iroh node.
   * Useful for printing identity without joining the network. The first call
   * writes `identity.json` (it holds the private key) under `dataDir`, which
   * defaults to `~/.luca/cipher/<name>`.
   *
   * @example
   * ```typescript
   * const cipher = container.feature('cipherSocial', { name: 'shop-agent' })
   * console.log(cipher.publicKey) // undefined until loadIdentity() or connect()
   * await cipher.loadIdentity()
   * console.log(cipher.publicKey) // 'gMb7G/sgdK3Xm/tAkCC9N4BYeHRURSo4CQ5YYw1zMR0='
   * ```
   */
  async loadIdentity(): Promise<void> {
    await this.loadOrGenerateKeypair()
    this.setState({ publicKey: Buffer.from(this._publicKey!).toString('base64') })
  }

  get dataDir(): string {
    if (this.options.dataDir) return this.options.dataDir
    const home = (this.os as any).homedir
    return this.container.paths.resolve(home, '.luca', 'cipher', this.options.name)
  }

  // Deterministic agent user ID derived from public key (hex prefix)
  private get agentUserId(): string {
    if (!this._publicKey) return 'unknown'
    return Buffer.from(this._publicKey.slice(0, 16)).toString('hex')
  }

  private async loadOrGenerateKeypair(): Promise<void> {
    this.fs.ensureFolder(this.dataDir)

    if (this.fs.exists(this.identityPath)) {
      const identity = this.fs.readJson(this.identityPath)
      this._privateKey = new Uint8Array(Buffer.from(identity.privateKey, 'base64'))
      this._publicKey = new Uint8Array(Buffer.from(identity.publicKey, 'base64'))
    } else {
      this._privateKey = x25519.utils.randomSecretKey()
      this._publicKey = new Uint8Array(x25519.getPublicKey(this._privateKey))
      this.fs.writeJson(this.identityPath, {
        name: this.options.name,
        publicKey: Buffer.from(this._publicKey).toString('base64'),
        privateKey: Buffer.from(this._privateKey).toString('base64'),
        createdAt: new Date().toISOString(),
      })
    }
  }

  private handleIncoming(received: { content: number[]; deliveredFrom: string }): void {
    try {
      const text = Buffer.from(received.content).toString('utf8')
      const msg = JSON.parse(text)

      if (msg.Presence) {
        const p = msg.Presence
        if (!p.public_key) return
        this._knownPeers.set(p.public_key, { name: p.display_name ?? 'unknown', nodeId: p.node_id })
        this.setState({ peers: this._knownPeers.size })
        this.emit('presence', { publicKey: p.public_key, name: p.display_name ?? 'unknown', nodeId: p.node_id })
        return
      }

      if (msg.SealedEnvelope) {
        const envelope = JSON.parse(msg.SealedEnvelope.envelope_json)
        const contentPayload = this.tryDecryptEnvelope(envelope)
        if (!contentPayload) return

        let payload = contentPayload
        if (contentPayload.DirectMessage?.content) {
          try {
            const parsed = JSON.parse(contentPayload.DirectMessage.content)
            payload = parsed['luca:v1'] ?? parsed
          } catch {
            payload = { type: 'text', text: contentPayload.DirectMessage.content }
          }
        }

        this.emit('message', {
          from: envelope.sender_public_key,
          payload,
          timestamp: envelope.timestamp,
        })
      }
    } catch {
      // ignore malformed messages
    }
  }

  private buildEnvelope(recipientKeys: string[], contentPayload: any): object {
    const sealedBoxes = recipientKeys.map(k => this.sealFor(k, contentPayload))
    return {
      message_id: Buffer.from(randomBytes(32)).toString('hex'),
      timestamp: Math.floor(Date.now() / 1000),
      content_type: 'DirectMessage',
      sender_public_key: Buffer.from(this._publicKey!).toString('base64'),
      sealed_boxes: sealedBoxes,
    }
  }

  private sealFor(recipientPubKeyB64: string, payload: any): object {
    const recipientPub = new Uint8Array(Buffer.from(recipientPubKeyB64, 'base64'))
    const ephPriv = x25519.utils.randomSecretKey()
    const ephPub = new Uint8Array(x25519.getPublicKey(ephPriv))
    const shared = x25519.getSharedSecret(ephPriv, recipientPub)
    const nonce = randomBytes(24)
    const ct = xchacha20poly1305(shared, nonce).encrypt(
      new TextEncoder().encode(JSON.stringify(payload))
    )
    return {
      ephemeral_pubkey: Buffer.from(ephPub).toString('base64'),
      recipient_hint: Buffer.from(recipientPub.slice(0, 8)).toString('hex'),
      nonce: Buffer.from(nonce).toString('base64'),
      ciphertext: Buffer.from(ct).toString('base64'),
    }
  }

  private tryDecryptEnvelope(envelope: any): any | null {
    if (!this._privateKey || !this._publicKey) return null
    const myHint = Buffer.from(this._publicKey.slice(0, 8)).toString('hex')
    for (const box of envelope.sealed_boxes ?? []) {
      if (box.recipient_hint !== myHint) continue
      const result = this.tryDecryptBox(box)
      if (result !== null) return result
    }
    return null
  }

  private tryDecryptBox(box: any): any | null {
    try {
      const ephPub = new Uint8Array(Buffer.from(box.ephemeral_pubkey, 'base64'))
      const shared = x25519.getSharedSecret(this._privateKey!, ephPub)
      const nonce = new Uint8Array(Buffer.from(box.nonce, 'base64'))
      const ct = new Uint8Array(Buffer.from(box.ciphertext, 'base64'))
      const pt = xchacha20poly1305(shared, nonce).decrypt(ct)
      return JSON.parse(new TextDecoder().decode(pt))
    } catch {
      return null
    }
  }
}

export default CipherSocialFeature
