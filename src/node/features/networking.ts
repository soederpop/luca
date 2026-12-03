import { z } from 'zod'
import net from 'net'
import { Feature } from '../feature.js'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'

const MAX_CIDR_HOSTS = 65536

const PORT_SERVICE_MAP: Record<number, string> = {
  20: 'ftp-data',
  21: 'ftp',
  22: 'ssh',
  23: 'telnet',
  25: 'smtp',
  53: 'dns',
  67: 'dhcp',
  68: 'dhcp',
  69: 'tftp',
  80: 'http',
  110: 'pop3',
  111: 'rpcbind',
  119: 'nntp',
  123: 'ntp',
  135: 'msrpc',
  137: 'netbios-ns',
  138: 'netbios-dgm',
  139: 'netbios-ssn',
  143: 'imap',
  161: 'snmp',
  389: 'ldap',
  443: 'https',
  445: 'microsoft-ds',
  465: 'smtps',
  514: 'syslog',
  515: 'printer',
  543: 'kerberos',
  587: 'submission',
  631: 'ipp',
  636: 'ldaps',
  873: 'rsync',
  993: 'imaps',
  995: 'pop3s',
  1080: 'socks',
  1194: 'openvpn',
  1433: 'ms-sql',
  1521: 'oracle',
  1723: 'pptp',
  1883: 'mqtt',
  2049: 'nfs',
  2375: 'docker',
  2376: 'docker-tls',
  3000: 'http-alt',
  3306: 'mysql',
  3389: 'rdp',
  4000: 'http-alt',
  5000: 'http-alt',
  5432: 'postgresql',
  5672: 'amqp',
  5900: 'vnc',
  5985: 'winrm',
  5986: 'winrm-https',
  6379: 'redis',
  7001: 'http-alt',
  8080: 'http-proxy',
  8081: 'http-alt',
  8443: 'https-alt',
  9000: 'http-alt',
  9092: 'kafka',
  9200: 'elasticsearch',
  11211: 'memcached',
  27017: 'mongodb',
}

const DEFAULT_PORTS = [22, 80, 443, 3000, 3306, 5432, 6379, 8080, 8443]

export const LocalNetworkSchema = z.object({
  interface: z.string().describe('Network interface name'),
  address: z.string().describe('IPv4 address for this interface'),
  netmask: z.string().describe('IPv4 netmask'),
  cidr: z.string().describe('Derived CIDR range for this interface'),
  mac: z.string().optional().describe('MAC address for this interface'),
})
export type LocalNetwork = z.infer<typeof LocalNetworkSchema>

export const ArpEntrySchema = z.object({
  ip: z.string().describe('IP address from ARP table'),
  mac: z.string().optional().describe('MAC address from ARP table'),
  interface: z.string().optional().describe('Interface name if available'),
})
export type ArpEntry = z.infer<typeof ArpEntrySchema>

export const DiscoverHostSchema = z.object({
  ip: z.string().describe('Host IP address'),
  mac: z.string().optional().describe('MAC address when available'),
  reachable: z.boolean().describe('Whether host appears reachable'),
  method: z.enum(['arp', 'tcp']).describe('Discovery method used for this host'),
})
export type DiscoverHost = z.infer<typeof DiscoverHostSchema>

export const PortScanResultSchema = z.object({
  port: z.number().int().min(1).max(65535).describe('Port number'),
  status: z.enum(['open', 'closed', 'filtered']).describe('TCP connect scan status'),
  service: z.string().optional().describe('Best-effort service guess by port'),
  banner: z.string().optional().describe('Banner text when captured'),
})
export type PortScanResult = z.infer<typeof PortScanResultSchema>

export const LocalNetworkScanHostSchema = z.object({
  ip: z.string().describe('Host IP address'),
  mac: z.string().optional().describe('MAC address when available'),
  hostname: z.string().optional().describe('Hostname when available'),
  openPorts: z.array(PortScanResultSchema).describe('Open ports discovered for this host'),
})
export type LocalNetworkScanHost = z.infer<typeof LocalNetworkScanHostSchema>

export const NetworkSnapshotSchema = z.object({
  cidr: z.string().describe('Scanned CIDR range'),
  hosts: z.array(LocalNetworkScanHostSchema).describe('Hosts discovered in this CIDR'),
})
export type NetworkSnapshot = z.infer<typeof NetworkSnapshotSchema>

export const NetworkingEventsSchema = FeatureEventsSchema.extend({
  'host:discovered': z.tuple([DiscoverHostSchema.describe('The discovered host')]).describe('When a host is found during network scanning'),
  'port:open': z.tuple([z.object({
    host: z.string().describe('Host IP address'),
    port: z.number().describe('Open port number'),
    service: z.string().optional().describe('Best-effort service name'),
    banner: z.string().optional().describe('Banner text when captured'),
  }).describe('Open port details')]).describe('When an open port is detected on a host'),
  'scan:start': z.tuple([z.object({
    target: z.string().describe('Scan target identifier'),
    type: z.string().describe('Scan type identifier'),
  }).describe('Scan start details')]).describe('When a network scan begins'),
  'scan:complete': z.tuple([z.object({
    target: z.string().describe('Scan target identifier'),
    type: z.string().describe('Scan type identifier'),
    duration: z.number().describe('Scan duration in milliseconds'),
    hostsFound: z.number().describe('Number of hosts discovered'),
    portsFound: z.number().describe('Number of open ports discovered'),
  }).describe('Scan completion details')]).describe('When a network scan finishes'),
}).describe('Networking events')

export const NetworkingStateSchema = FeatureStateSchema.extend({
  lastScan: z.object({
    timestamp: z.number().describe('Unix epoch timestamp in ms'),
    target: z.string().describe('Primary scan target identifier'),
    type: z.string().describe('Scan type identifier'),
    networks: z.array(NetworkSnapshotSchema).describe('Last known scan results'),
  }).optional().describe('The most recent network scan result'),
})
export type NetworkingState = z.infer<typeof NetworkingStateSchema>

export const NetworkingOptionsSchema = FeatureOptionsSchema.extend({
  timeout: z.number().optional().describe('Default timeout in milliseconds for probing'),
  concurrency: z.number().optional().describe('Default concurrency for scanning operations'),
})
export type NetworkingOptions = z.infer<typeof NetworkingOptionsSchema>

type ScanPortsOptions = {
  ports?: string | number[]
  timeout?: number
  concurrency?: number
  banner?: boolean
  includeClosed?: boolean
}

type DiscoverHostsOptions = {
  timeout?: number
  concurrency?: number
  ports?: number[]
}

type ReachableHostOptions = {
  timeout?: number
  ports?: number[]
}

type ScanLocalNetworksOptions = {
  ports?: string | number[]
  timeout?: number
  concurrency?: number
  hostConcurrency?: number
  banner?: boolean
}

type NmapPort = {
  port: number
  state: string
  protocol: string
  service?: string
}

type NmapHost = {
  ip: string
  hostname?: string
  status?: string
  mac?: string
  ports: NmapPort[]
}

/**
 * The Networking feature provides utilities for network-related operations.
 * 
 * This feature includes utilities for port detection and availability checking,
 * which are commonly needed when setting up servers or network services. Use
 * `findOpenPort` before starting a server to avoid port conflicts, and
 * `isPortOpen` to test a specific port without claiming it. Read the names with care:
 * `isPortOpen(port)` returns true when the port is FREE (nothing listens on it), and
 * `findOpenPort` returns a free port. To ask "is a server listening?" use `waitForPort`
 * or `isHostReachable`. In `scanPorts` results the word has the other meaning:
 * `status: 'open'` means something IS listening. It also offers
 * heavier LAN tooling — host discovery, TCP port scanning, and an optional
 * nmap wrapper — for inspecting the local network.
 *
 * @example
 * ```typescript
 * const networking = container.feature('networking')
 *
 * // Find the next available port starting at 3000. If 3000 is free you get
 * // 3000 back; otherwise you get the next open port above it.
 * const port = await networking.findOpenPort(3000)
 * console.log(`Available port: ${port}`)
 *
 * // Check whether a specific port is free without claiming it.
 * // true = FREE, nothing listens there. false = a server already uses it.
 * const isFree = await networking.isPortOpen(8080)
 * if (isFree) {
 *   console.log('Port 8080 is free: you can start a server on it')
 * }
 *
 * // Allocate several non-conflicting ports for a multi-service setup —
 * // each call independently finds the next open port from its start point.
 * const apiPort = await networking.findOpenPort(8080)
 * const wsPort = await networking.findOpenPort(8090)
 * const devPort = await networking.findOpenPort(5173)
 * ```
 *
 * @extends Feature
 */
export class Networking extends Feature<NetworkingState, NetworkingOptions> {
  static override shortcut = 'features.networking' as const
  static override stability = 'stable' as const
  static override category = 'networking' as const
  static override stateSchema = NetworkingStateSchema
  static override optionsSchema = NetworkingOptionsSchema
  static override eventsSchema = NetworkingEventsSchema
  static { Feature.register(this, 'networking') }

  override get initialState(): NetworkingState {
    return {
      ...super.initialState,
      enabled: false,
      lastScan: undefined,
    }
  }

  private _binCache: Record<string, string> = {}

  /** Resolve a binary path via `which`, caching the result. */
  private resolveBin(name: string): string {
    if (this._binCache[name]) return this._binCache[name]
    try {
      this._binCache[name] = this.proc.execSync(`which ${name}`).trim()
    } catch {
      this._binCache[name] = name
    }
    return this._binCache[name]
  }

  get proc(): ReturnType<typeof this.container.feature<'proc'>> {
    return this.container.feature('proc')
  }

  get os(): ReturnType<typeof this.container.feature<'os'>> {
    return this.container.feature('os')
  }
  
  /**
   * Finds the next FREE port (one nothing listens on) starting from the specified port number.
   * "Open" means open for you to take, the same as in `isPortOpen`.
   *
   * If the specified port is free, it returns that port. Otherwise it returns
   * the next free port after it. A port counts as taken when anything on this
   * machine listens on it, on any address: all interfaces, `127.0.0.1` only,
   * `::1` only, or one network address.
   *
   * @param {number} [startAt=0] - The port number to start searching from (0 means system will choose)
   * @returns {Promise<number>} Promise that resolves to an available port number
   *
   * @example
   * ```typescript
   * // Find any available port
   * const anyPort = await networking.findOpenPort()
   *
   * // Find a free port starting from 3000
   * const port = await networking.findOpenPort(3000)
   * // => 3000 when nothing listens there, else the next free one (3001, 3002, ...)
   * console.log(`Server can use port: ${port}`)
   * ```
   */
  async findOpenPort(startAt = 0) {
    const first = Math.floor(Number(startAt)) || 0
    if (first > 0) {
      for (let port = first; port <= 65535; port++) {
        if (await this.isPortFree(port)) return port
      }
    }
    // No start port, or nothing free from it up: let the system pick, and
    // check the pick on the addresses the system did not look at.
    for (let tries = 0; tries < 20; tries++) {
      const port = await this.systemPort()
      if (port > 0 && await this.isPortFree(port)) return port
    }
    throw new Error(`findOpenPort(${startAt}) found no free port`)
  }

  /**
   * Checks if a specific port is FREE, which means you can start a server on it.
   *
   * The name misleads: "open" here means "open for you to take". It does NOT mean
   * "a server is listening". Returns true if nothing listens on the port, false if it
   * is in use on any address of this machine (a listener bound to `127.0.0.1` only counts).
   * To test that a server IS up, use `waitForPort(port)` or `isHostReachable(host, { ports })`.
   * A port outside 1-65535 returns false.
   *
   * @param {number} [checkPort=0] - The port number to check for availability
   * @returns {Promise<boolean>} true when the port is free (nothing listens), false when something already uses it
   *
   * @example
   * ```typescript
   * const port = await networking.findOpenPort(4100)
   * await networking.isPortOpen(port) // => true: FREE, nothing listens on it
   *
   * const server = Bun.serve({ port, fetch: () => new Response('ok') })
   * await networking.isPortOpen(port) // => false: TAKEN, the server listens on it
   * server.stop(true)
   * ```
   */
  async isPortOpen(checkPort = 0) {
    const port = Math.floor(Number(checkPort)) || 0
    if (port <= 0 || port > 65535) return false
    return this.isPortFree(port)
  }

  /**
   * True when no address of this machine has a listener on the port.
   *
   * One bind test is not enough. A listener on `127.0.0.1` does not stop a
   * bind to all interfaces (and on macOS the reverse holds too), so each
   * address is tried by itself, and then the loopback addresses are asked
   * directly whether something answers.
   */
  private async isPortFree(port: number): Promise<boolean> {
    const hosts = ['0.0.0.0', '::', '127.0.0.1', '::1']
    try {
      for (const network of this.getLocalNetworks()) {
        if (network.address && !hosts.includes(network.address)) hosts.push(network.address)
      }
    } catch {
      // The loopback and wildcard checks still run.
    }
    for (const host of hosts) {
      if (await this.tryBind(port, host) === 'taken') return false
    }
    for (const host of ['127.0.0.1', '::1']) {
      const { status } = await this.probeTcpPort(host, port, 250, false)
      if (status === 'open') return false
    }
    return true
  }

  /** Bind a port on one address and release it. `skip` means this machine does not have the address. */
  private tryBind(port: number, host: string): Promise<'free' | 'taken' | 'skip'> {
    return new Promise((resolve) => {
      const server = net.createServer()
      server.once('error', (err: any) => {
        const missing = ['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EINVAL', 'ENOTFOUND'].includes(err?.code)
        resolve(missing ? 'skip' : 'taken')
      })
      server.listen({ port, host, exclusive: true }, () => {
        server.close(() => resolve('free'))
      })
    })
  }

  /** A port the system hands out, or 0 when it could not. */
  private systemPort(): Promise<number> {
    return new Promise((resolve) => {
      const server = net.createServer()
      server.once('error', () => resolve(0))
      server.listen({ port: 0, host: '127.0.0.1', exclusive: true }, () => {
        const address = server.address()
        const port = address && typeof address === 'object' ? address.port : 0
        server.close(() => resolve(port))
      })
    })
  }

  /**
   * Waits until something is LISTENING on a port, polling with TCP connection
   * probes. Resolves `true` as soon as a connection succeeds, or `false` when
   * the timeout elapses without one — it never throws.
   *
   * Note the difference from `isPortOpen`, which asks whether a port is FREE
   * for your own server to bind. `waitForPort` asks the opposite question:
   * has a server come up on this port yet? It is the blessed way to smoke-test
   * a server you just started, replacing hand-rolled poll loops.
   *
   * @param {number} port - The port to wait on
   * @param {object} [options] - Wait options
   * @param {string} [options.host='localhost'] - Host to probe
   * @param {number} [options.timeout=30000] - Total time to keep trying, in milliseconds
   * @param {number} [options.interval=250] - Delay between probes, in milliseconds
   * @returns {Promise<boolean>} true once the port accepts a connection, false on timeout
   *
   * @example
   * ```typescript
   * // Smoke-test a server you just started (the agent-harness pattern):
   * const port = await networking.findOpenPort(4000)
   * const server = container.server('express')
   * server.app.get('/health', (req, res) => res.json({ ok: true }))
   * await server.start({ port })
   *
   * const up = await networking.waitForPort(port, { timeout: 5000 })
   * console.log(up) // true — safe to hit it with a rest client now
   *
   * // Fail fast when a dependency never comes up:
   * const ready = await networking.waitForPort(9999, { timeout: 500 })
   * console.log(ready) // false — nothing is listening on 9999
   *
   * await server.stop()
   * ```
   */
  async waitForPort(port: number, options: { host?: string; timeout?: number; interval?: number } = {}): Promise<boolean> {
    const host = options.host ?? 'localhost'
    const timeout = options.timeout ?? 30_000
    const interval = options.interval ?? 250
    const started = Date.now()

    while (true) {
      const remaining = timeout - (Date.now() - started)
      if (remaining <= 0) return false

      const probeTimeout = Math.max(1, Math.min(interval * 4, remaining))
      const { status } = await this.probeTcpPort(host, Number(port), probeTimeout, false)
      if (status === 'open') return true

      if (timeout - (Date.now() - started) <= 0) return false
      await new Promise((resolve) => setTimeout(resolve, interval))
    }
  }

  /**
   * Returns local external IPv4 interfaces and their CIDR ranges.
   *
   * Synchronous. Loopback and IPv6 addresses are left out. Returns [] when the machine has no network.
   *
   * @example
   * ```typescript
   * const networks = networking.getLocalNetworks()
   * // => [{ interface: 'en0', address: '10.0.0.24', netmask: '255.255.255.0',
   * //       cidr: '10.0.0.0/24', mac: 'a4:83:e7:00:00:01' }]
   * ```
   */
  getLocalNetworks(): LocalNetwork[] {
    const interfaces = this.os.networkInterfaces as Record<string, Array<{
      address: string
      netmask: string
      family: string | number
      mac?: string
      internal: boolean
    }> | undefined>
    const networks: LocalNetwork[] = []

    for (const [interfaceName, details] of Object.entries(interfaces)) {
      if (!details || details.length === 0) {
        continue
      }

      for (const detail of details) {
        if (!detail) {
          continue
        }

        const family = typeof detail.family === 'string' ? detail.family : detail.family === 4 ? 'IPv4' : 'IPv6'
        if (detail.internal || family !== 'IPv4') {
          continue
        }

        const cidr = this.computeCidr(detail.address, detail.netmask)
        networks.push({
          interface: interfaceName,
          address: detail.address,
          netmask: detail.netmask,
          cidr,
          mac: detail.mac,
        })
      }
    }

    return networks
  }

  /**
   * Expands a CIDR block to host IP addresses.
   * For /31 and /32, all addresses are returned. For all others, network/broadcast are excluded.
   *
   * Synchronous. Throws on a bad CIDR string and on a range that is too large.
   *
   * @example
   * ```typescript
   * networking.expandCidr('10.0.0.0/30')        // => ['10.0.0.1', '10.0.0.2']
   * networking.expandCidr('10.0.0.5/32')        // => ['10.0.0.5']
   * networking.expandCidr('10.0.0.0/24').length // => 254
   * ```
   */
  expandCidr(cidr: string): string[] {
    const [ipPart, maskPart] = cidr.split('/')
    if (!ipPart || !maskPart) {
      throw new Error(`Invalid CIDR: ${cidr}`)
    }

    const maskBits = Number(maskPart)
    if (!Number.isInteger(maskBits) || maskBits < 0 || maskBits > 32) {
      throw new Error(`Invalid CIDR mask: ${cidr}`)
    }

    const baseIpInt = this.ipToInt(ipPart)
    const networkMask = maskBits === 0 ? 0 : (0xffffffff << (32 - maskBits)) >>> 0
    // `&` gives a signed 32-bit number: without `>>> 0` any address from 128.0.0.0 up goes negative.
    const network = (baseIpInt & networkMask) >>> 0
    const broadcast = (network | (~networkMask >>> 0)) >>> 0
    const totalAddresses = broadcast - network + 1

    if (totalAddresses > MAX_CIDR_HOSTS) {
      throw new Error(`CIDR ${cidr} is too large to expand safely (${totalAddresses} addresses)`)
    }

    const includeAll = maskBits >= 31
    const start = includeAll ? network : network + 1
    const end = includeAll ? broadcast : broadcast - 1
    const hosts: string[] = []

    if (end < start) {
      return []
    }

    for (let current = start; current <= end; current += 1) {
      hosts.push(this.intToIp(current >>> 0))
    }

    return hosts
  }

  /**
   * Reads and parses the system ARP cache.
   *
   * Runs the system `arp -a`. Returns [] when the command fails. It lists only hosts this machine talked to recently.
   *
   * @example
   * ```typescript
   * const entries = await networking.getArpTable()
   * // => [{ ip: '10.0.0.1', mac: 'a4:83:e7:00:00:02', interface: 'en0' }, ...]
   * ```
   */
  async getArpTable(): Promise<ArpEntry[]> {
    const output = await this.proc.execAndCapture(`${this.resolveBin('arp')} -a`)
    if (output.exitCode !== 0) {
      return []
    }

    return this.parseArpOutput(output.stdout)
  }

  /**
   * Performs a lightweight TCP reachability probe.
   *
   * It tries a TCP connection to each port (default 80 and 443) and returns true on the first that accepts.
   * This is not a ping: a live host with none of those ports listening returns false. Timeout is per port, default 1000 ms.
   *
   * @example
   * ```typescript
   * // (no-run) needs a host on the network
   * const up = await networking.isHostReachable('10.0.0.1')                                // tries 80, then 443
   * const ssh = await networking.isHostReachable('10.0.0.1', { ports: [22], timeout: 500 }) // => true or false
   * ```
   */
  async isHostReachable(host: string, options: ReachableHostOptions = {}): Promise<boolean> {
    const timeout = options.timeout ?? this.options.timeout ?? 1000
    const ports = options.ports?.length ? options.ports : [80, 443]

    for (const port of ports) {
      const probe = await this.probeTcpPort(host, port, timeout, false)
      if (probe.status === 'open') {
        return true
      }
    }

    return false
  }

  /**
   * Discovers hosts in a CIDR range by combining ARP cache and TCP probes.
   *
   * Only hosts that were found come back, so `reachable` is always true. Options: `timeout` (ms per probe,
   * default 1000), `concurrency` (default 200), `ports` (TCP ports to probe, default [80, 443]).
   *
   * @example
   * ```typescript
   * // (no-run) scans the local network
   * const [network] = networking.getLocalNetworks()
   * const hosts = await networking.discoverHosts(network.cidr, { timeout: 500 })
   * // => [{ ip: '10.0.0.1', mac: 'a4:83:e7:00:00:02', reachable: true, method: 'arp' },
   * //     { ip: '10.0.0.40', reachable: true, method: 'tcp' }]
   * ```
   */
  async discoverHosts(cidr: string, options: DiscoverHostsOptions = {}): Promise<DiscoverHost[]> {
    const timeout = options.timeout ?? this.options.timeout ?? 1000
    const concurrency = Math.max(1, options.concurrency ?? this.options.concurrency ?? 200)
    const probePorts = options.ports?.length ? options.ports : [80, 443]
    const allIps = this.expandCidr(cidr)
    const arp = await this.getArpTable()
    const arpByIp = new Map<string, ArpEntry>(arp.map(entry => [entry.ip, entry]))

    this.emit('scan:start', { target: cidr, type: 'discoverHosts' })
    const startTime = Date.now()

    const discovered = await this.mapWithConcurrency(allIps, concurrency, async (ip): Promise<DiscoverHost | null> => {
      const arpHit = arpByIp.get(ip)
      if (arpHit) {
        const host: DiscoverHost = {
          ip,
          mac: arpHit.mac,
          reachable: true,
          method: 'arp',
        }
        this.emit('host:discovered', host)
        return host
      }

      const reachable = await this.isHostReachable(ip, { timeout, ports: probePorts })
      if (!reachable) {
        return null
      }

      const host: DiscoverHost = {
        ip,
        reachable: true,
        method: 'tcp',
      }
      this.emit('host:discovered', host)
      return host
    })

    const hosts = discovered.filter((value): value is DiscoverHost => value !== null)

    this.setState({
      lastScan: {
        timestamp: Date.now(),
        target: cidr,
        type: 'discoverHosts',
        networks: [
          {
            cidr,
            hosts: hosts.map(host => ({
              ip: host.ip,
              mac: host.mac,
              openPorts: [],
            })),
          },
        ],
      },
    })

    this.emit('scan:complete', {
      target: cidr,
      type: 'discoverHosts',
      duration: Date.now() - startTime,
      hostsFound: hosts.length,
      portsFound: 0,
    })

    return hosts
  }

  /**
   * TCP connect scan for a host. By default only returns open ports.
   *
   * Here `status: 'open'` means a server IS listening on the port. That is the opposite sense of `isPortOpen`.
   * `ports` is an array of numbers or a string like `'22,80,8000-8100'`; without it a built-in list of common ports is scanned.
   * Other options: `timeout` (ms, default 2000), `concurrency` (default 200), `banner` (true adds the service's greeting text).
   *
   * @example
   * ```typescript
   * // (no-run) needs a host on the network
   * const open = await networking.scanPorts('10.0.0.1', { ports: [22, 80, 443] })
   * // => [{ port: 22, status: 'open', service: 'ssh' }, { port: 80, status: 'open', service: 'http' }]
   * const all = await networking.scanPorts('10.0.0.1', { ports: '20-25,8080', includeClosed: true })
   * // => [{ port: 20, status: 'closed' }, ..., { port: 22, status: 'open', service: 'ssh' }, ...]
   * ```
   */
  async scanPorts(host: string, options: ScanPortsOptions = {}): Promise<PortScanResult[]> {
    const timeout = options.timeout ?? this.options.timeout ?? 2000
    const concurrency = Math.max(1, options.concurrency ?? this.options.concurrency ?? 200)
    const includeBanner = !!options.banner
    const includeClosed = !!options.includeClosed
    const ports = this.parsePortsOption(options.ports)

    this.emit('scan:start', { target: host, type: 'scanPorts' })
    const startTime = Date.now()

    const scanned = await this.mapWithConcurrency(ports, concurrency, async (port): Promise<PortScanResult> => {
      const probe = await this.probeTcpPort(host, port, timeout, includeBanner)
      const result: PortScanResult = {
        port,
        status: probe.status,
      }

      if (probe.status === 'open') {
        result.service = PORT_SERVICE_MAP[port] || 'unknown'
        if (probe.banner) {
          result.banner = probe.banner
        }

        this.emit('port:open', {
          host,
          port,
          service: result.service,
          banner: result.banner,
        })
      }

      return result
    })

    const results = includeClosed ? scanned : scanned.filter(result => result.status === 'open')

    this.emit('scan:complete', {
      target: host,
      type: 'scanPorts',
      duration: Date.now() - startTime,
      hostsFound: 1,
      portsFound: results.filter(result => result.status === 'open').length,
    })

    return results
  }

  /**
   * Convenience method: discover and port-scan hosts across all local networks.
   *
   * Takes the same options as `scanPorts` (except `includeClosed`) plus `hostConcurrency` (default 20). Scan only networks you own.
   *
   * @example
   * ```typescript
   * // (no-run) scans every host on the local network, can take a minute
   * const hosts = await networking.scanLocalNetworks({ ports: [22, 80, 443], timeout: 500 })
   * // => [{ ip: '10.0.0.1', mac: 'a4:83:e7:00:00:02',
   * //       openPorts: [{ port: 80, status: 'open', service: 'http' }] }]
   * networking.state.get('lastScan') // { timestamp, target, type: 'scanLocalNetworks', networks: [{ cidr, hosts }] }
   * ```
   */
  async scanLocalNetworks(options: ScanLocalNetworksOptions = {}): Promise<LocalNetworkScanHost[]> {
    const networks = this.getLocalNetworks()
    const timeout = options.timeout ?? this.options.timeout ?? 1500
    const concurrency = Math.max(1, options.concurrency ?? this.options.concurrency ?? 200)
    const hostConcurrency = Math.max(1, options.hostConcurrency ?? 20)
    const targetLabel = networks.map(network => network.cidr).join(', ')
    const startTime = Date.now()

    this.emit('scan:start', { target: targetLabel, type: 'scanLocalNetworks' })

    const snapshots: NetworkSnapshot[] = []
    const mergedHosts = new Map<string, LocalNetworkScanHost>()

    for (const network of networks) {
      const discovered = await this.discoverHosts(network.cidr, { timeout, concurrency })
      const hosts = await this.mapWithConcurrency(discovered, hostConcurrency, async (host): Promise<LocalNetworkScanHost> => {
        const scan = await this.scanPorts(host.ip, {
          ports: options.ports,
          timeout,
          concurrency,
          banner: options.banner,
          includeClosed: false,
        })

        return {
          ip: host.ip,
          mac: host.mac,
          openPorts: scan.filter(port => port.status === 'open'),
        }
      })

      snapshots.push({
        cidr: network.cidr,
        hosts,
      })

      for (const host of hosts) {
        const existing = mergedHosts.get(host.ip)
        if (!existing) {
          mergedHosts.set(host.ip, host)
          continue
        }

        const portsByNumber = new Map<number, PortScanResult>()
        for (const port of existing.openPorts) {
          portsByNumber.set(port.port, port)
        }
        for (const port of host.openPorts) {
          portsByNumber.set(port.port, port)
        }

        mergedHosts.set(host.ip, {
          ip: host.ip,
          mac: host.mac || existing.mac,
          hostname: host.hostname || existing.hostname,
          openPorts: Array.from(portsByNumber.values()).sort((a, b) => a.port - b.port),
        })
      }
    }

    const results = Array.from(mergedHosts.values()).sort((a, b) => a.ip.localeCompare(b.ip))
    const portsFound = results.reduce((sum, host) => sum + host.openPorts.length, 0)

    this.setState({
      lastScan: {
        timestamp: Date.now(),
        target: targetLabel,
        type: 'scanLocalNetworks',
        networks: snapshots,
      },
    })

    this.emit('scan:complete', {
      target: targetLabel,
      type: 'scanLocalNetworks',
      duration: Date.now() - startTime,
      hostsFound: results.length,
      portsFound,
    })

    return results
  }

  /**
   * Optional nmap wrapper for users that already have nmap installed.
   */
  get nmap(): { isAvailable: () => Promise<boolean>; scan: (target: string, args?: string[]) => Promise<{ hosts: NmapHost[]; raw: string }>; quickScan: (cidr: string) => Promise<{ hosts: NmapHost[]; raw: string }>; fullScan: (target: string) => Promise<{ hosts: NmapHost[]; raw: string }> } {
    return {
      isAvailable: async () => this.isNmapAvailable(),
      scan: async (target: string, args: string[] = []) => this.runNmapScan(target, args),
      quickScan: async (cidr: string) => this.runNmapScan(cidr, ['-sn']),
      fullScan: async (target: string) => this.runNmapScan(target, ['-sV', '-O']),
    }
  }

  private async isNmapAvailable(): Promise<boolean> {
    const result = await this.proc.spawnAndCapture(this.resolveBin('nmap'), ['--version'])
    return result.exitCode === 0
  }

  private async runNmapScan(target: string, args: string[] = []) {
    const available = await this.isNmapAvailable()
    if (!available) {
      throw new Error('nmap binary not found in PATH')
    }

    this.emit('scan:start', { target, type: 'nmap' })
    const startTime = Date.now()

    const cmdArgs = [...args, '-oG', '-', target]
    const result = await this.proc.spawnAndCapture(this.resolveBin('nmap'), cmdArgs)

    if (result.exitCode !== 0) {
      throw new Error(result.stderr || 'nmap scan failed')
    }

    const hosts = this.parseNmapGrepable(result.stdout)
    const portsFound = hosts.reduce((sum, host) => sum + host.ports.filter(port => port.state === 'open').length, 0)

    this.emit('scan:complete', {
      target,
      type: 'nmap',
      duration: Date.now() - startTime,
      hostsFound: hosts.length,
      portsFound,
    })

    return {
      hosts,
      raw: result.stdout,
    }
  }

  private parseNmapGrepable(output: string): NmapHost[] {
    const hostMap = new Map<string, NmapHost>()
    const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean)

    for (const line of lines) {
      if (!line.startsWith('Host: ')) {
        continue
      }

      const hostMatch = line.match(/^Host:\s+([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)\s+\(([^)]*)\)/)
      if (!hostMatch) {
        continue
      }

      const ip = hostMatch[1]
      if (!ip) {
        continue
      }

      const hostname = hostMatch[2] || undefined
      const current: NmapHost = hostMap.get(ip) || { ip, hostname, ports: [] }

      const statusMatch = line.match(/Status:\s+([A-Za-z]+)/)
      if (statusMatch?.[1]) {
        current.status = statusMatch[1]
      }

      const macMatch = line.match(/MAC Address:\s+([0-9A-Fa-f:]+)/)
      if (macMatch?.[1]) {
        current.mac = macMatch[1].toLowerCase()
      }

      const portsMatch = line.match(/Ports:\s+(.+)$/)
      if (portsMatch?.[1]) {
        const parts = portsMatch[1].split(',').map(portSpec => portSpec.trim()).filter(Boolean)
        const ports: NmapPort[] = []

        for (const part of parts) {
          const portBits = part.split('/')
          const parsedPort = Number(portBits[0])
          if (!Number.isInteger(parsedPort) || parsedPort <= 0) {
            continue
          }

          ports.push({
            port: parsedPort,
            state: portBits[1] ?? 'unknown',
            protocol: portBits[2] ?? 'tcp',
            service: portBits[4] || undefined,
          })
        }

        current.ports = ports
      }

      hostMap.set(ip, current)
    }

    return Array.from(hostMap.values())
  }

  private parseArpOutput(output: string): ArpEntry[] {
    const entries = new Map<string, ArpEntry>()
    const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    let currentInterface: string | undefined

    for (const line of lines) {
      const ifaceMatch = line.match(/^Interface:\s+([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)/i)
      if (ifaceMatch?.[1]) {
        currentInterface = ifaceMatch[1]
        continue
      }

      const unixMatch = line.match(/^\?\s+\(([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)\)\s+at\s+([0-9a-fA-F:-]+|\(incomplete\))\s+on\s+([a-zA-Z0-9_.:-]+)/)
      if (unixMatch?.[1] && unixMatch?.[2] && unixMatch?.[3]) {
        const ip = unixMatch[1]
        const rawMac = unixMatch[2]
        const iface = unixMatch[3]
        const mac = rawMac === '(incomplete)' ? undefined : this.normalizeMac(rawMac)

        entries.set(ip, { ip, mac, interface: iface })
        continue
      }

      const winMatch = line.match(/^([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)\s+([0-9a-fA-F-]{17})\s+\w+/)
      if (winMatch?.[1] && winMatch?.[2]) {
        const ip = winMatch[1]
        entries.set(ip, {
          ip,
          mac: this.normalizeMac(winMatch[2]),
          interface: currentInterface,
        })
      }
    }

    return Array.from(entries.values())
  }

  private normalizeMac(mac: string): string {
    return mac.replaceAll('-', ':').toLowerCase()
  }

  private parsePortsOption(ports?: string | number[]): number[] {
    if (!ports) {
      return [...DEFAULT_PORTS]
    }

    if (Array.isArray(ports)) {
      const unique = Array.from(new Set(ports.map(port => Number(port)).filter(port => Number.isInteger(port) && port >= 1 && port <= 65535)))
      return unique.sort((a, b) => a - b)
    }

    const parsed = new Set<number>()
    for (const segment of ports.split(',').map(part => part.trim()).filter(Boolean)) {
      if (segment.includes('-')) {
        const [startRaw, endRaw] = segment.split('-')
        const start = Number(startRaw)
        const end = Number(endRaw)

        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > 65535 || start > end) {
          continue
        }

        for (let current = start; current <= end; current += 1) {
          parsed.add(current)
        }
      } else {
        const value = Number(segment)
        if (Number.isInteger(value) && value >= 1 && value <= 65535) {
          parsed.add(value)
        }
      }
    }

    const values = Array.from(parsed.values()).sort((a, b) => a - b)
    return values.length ? values : [...DEFAULT_PORTS]
  }

  private async probeTcpPort(host: string, port: number, timeout: number, captureBanner: boolean): Promise<{ status: 'open' | 'closed' | 'filtered'; banner?: string }> {
    return new Promise((resolve) => {
      const socket = new net.Socket()
      let settled = false
      let connected = false
      let banner = ''

      const done = (status: 'open' | 'closed' | 'filtered') => {
        if (settled) {
          return
        }
        settled = true

        try {
          socket.destroy()
        } catch {
          // no-op
        }

        resolve({
          status,
          banner: banner.length > 0 ? banner : undefined,
        })
      }

      socket.setTimeout(timeout)

      socket.on('connect', () => {
        connected = true

        if (!captureBanner) {
          done('open')
          return
        }

        if ([80, 3000, 4000, 5000, 8080, 8443, 9000].includes(port)) {
          socket.write('HEAD / HTTP/1.0\r\n\r\n')
        }

        setTimeout(() => done('open'), 300)
      })

      socket.on('data', (chunk: Buffer) => {
        if (!captureBanner) {
          return
        }

        banner = `${banner}${chunk.toString('utf8')}`.slice(0, 256).trim()
        done('open')
      })

      socket.on('timeout', () => {
        done(connected ? 'open' : 'filtered')
      })

      socket.on('error', (error: any) => {
        const code = String(error?.code || '')
        if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
          done('closed')
          return
        }

        done('filtered')
      })

      socket.on('close', () => {
        if (!settled) {
          done(connected ? 'open' : 'filtered')
        }
      })

      socket.connect(port, host)
    })
  }

  private computeCidr(address: string, netmask: string): string {
    const addressInt = this.ipToInt(address)
    const netmaskInt = this.ipToInt(netmask)
    const prefixLength = this.countMaskBits(netmaskInt)
    const network = addressInt & netmaskInt

    return `${this.intToIp(network >>> 0)}/${prefixLength}`
  }

  private ipToInt(ip: string): number {
    const parts = ip.split('.').map(part => Number(part))
    if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) {
      throw new Error(`Invalid IPv4 address: ${ip}`)
    }

    const a = parts[0]!
    const b = parts[1]!
    const c = parts[2]!
    const d = parts[3]!
    return (((a << 24) >>> 0) + (b << 16) + (c << 8) + d) >>> 0
  }

  private intToIp(value: number): string {
    const normalized = value >>> 0
    return [
      (normalized >>> 24) & 255,
      (normalized >>> 16) & 255,
      (normalized >>> 8) & 255,
      normalized & 255,
    ].join('.')
  }

  private countMaskBits(mask: number): number {
    let bits = 0
    let current = mask >>> 0
    while (current > 0) {
      bits += current & 1
      current >>>= 1
    }
    return bits
  }

  private async mapWithConcurrency<T, R>(items: T[], concurrency: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
    if (items.length === 0) {
      return []
    }

    const safeConcurrency = Math.min(Math.max(1, concurrency), items.length)
    const results = new Array<R>(items.length)
    let nextIndex = 0

    const runWorker = async () => {
      while (true) {
        const index = nextIndex
        nextIndex += 1
        if (index >= items.length) {
          return
        }
        const item = items[index] as T
        results[index] = await worker(item, index)
      }
    }

    await Promise.all(Array.from({ length: safeConcurrency }, () => runWorker()))
    return results
  }
}

export default Networking