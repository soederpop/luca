import { describe, expect, it } from 'bun:test'
import net from 'net'
import { NodeContainer } from '../src/node/container'

/** Listen on one address; resolves null when this machine does not have it. */
function hold(host: string): Promise<net.Server | null> {
	return new Promise((resolve) => {
		const server = net.createServer()
		server.once('error', () => resolve(null))
		server.listen(0, host, () => resolve(server))
	})
}

describe('networking port checks', () => {
	const networking = new NodeContainer().feature('networking')

	// A listener on loopback only used to be invisible: a bind to all
	// interfaces on the same port still succeeds.
	for (const host of ['127.0.0.1', '::1', '0.0.0.0', '::']) {
		it(`sees a listener that holds a port on ${host}`, async () => {
			const server = await hold(host)
			if (!server) return // no such address here (e.g. IPv6 off)
			const port = (server.address() as net.AddressInfo).port
			try {
				expect(await networking.isPortOpen(port)).toBe(false)
				const next = await networking.findOpenPort(port)
				expect(next).toBeGreaterThan(port)
			} finally {
				await new Promise((resolve) => server.close(resolve))
			}
			expect(await networking.isPortOpen(port)).toBe(true)
			expect(await networking.findOpenPort(port)).toBe(port)
		})
	}

	it('skips every held port in a row', async () => {
		const first = await hold('127.0.0.1')
		const port = (first!.address() as net.AddressInfo).port
		const second = net.createServer()
		const gotNext = await new Promise<boolean>((resolve) => {
			second.once('error', () => resolve(false))
			second.listen(port + 1, '127.0.0.1', () => resolve(true))
		})
		try {
			const found = await networking.findOpenPort(port)
			expect(found).toBeGreaterThan(gotNext ? port + 1 : port)
		} finally {
			await new Promise((resolve) => first!.close(resolve))
			if (gotNext) await new Promise((resolve) => second.close(resolve))
		}
	})

	it('hands out a usable port when no start is given, and says port 0 is not open', async () => {
		const port = await networking.findOpenPort()
		expect(port).toBeGreaterThan(0)
		const server = net.createServer()
		await new Promise<void>((resolve, reject) => {
			server.once('error', reject)
			server.listen(port, '127.0.0.1', () => resolve())
		})
		await new Promise((resolve) => server.close(resolve))
		expect(await networking.isPortOpen(0)).toBe(false)
	})
})

describe('networking.expandCidr', () => {
	const networking = new NodeContainer().feature('networking')

	// `ip & mask` is a signed 32-bit number, so every address from 128.0.0.0 up
	// went negative and threw "too large to expand safely". That is most home networks.
	it('expands a network in the upper half of the address space', () => {
		const hosts = networking.expandCidr('192.168.1.0/24')
		expect(hosts.length).toBe(254)
		expect(hosts[0]).toBe('192.168.1.1')
		expect(hosts[253]).toBe('192.168.1.254')
		expect(networking.expandCidr('172.16.5.9/30')).toEqual(['172.16.5.9', '172.16.5.10'])
		expect(networking.expandCidr('255.255.255.255/32')).toEqual(['255.255.255.255'])
	})

	it('still expands a network in the lower half', () => {
		expect(networking.expandCidr('10.0.0.0/30')).toEqual(['10.0.0.1', '10.0.0.2'])
	})
})
