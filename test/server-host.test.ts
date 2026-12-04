import { describe, it, expect } from 'bun:test'
import { createConnection } from 'node:net'
import { networkInterfaces } from 'node:os'
import { NodeContainer } from '../src/node/container'
import '../src/servers/mcp'

const lan = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address
const connects = (host: string, port: number) => new Promise<boolean>((resolve) => {
	const socket = createConnection({ host, port, timeout: 2000 })
	const end = (ok: boolean) => { socket.destroy(); resolve(ok) }
	socket.once('connect', () => end(true)).once('error', () => end(false)).once('timeout', () => end(false))
})

describe('a server with no host asked for', () => {
	for (const id of ['websocket', 'mcp']) {
		it(`${id}: still answers on the network and on IPv6 localhost`, async () => {
			const container = new NodeContainer() as any
			const port = await container.feature('networking').findOpenPort(18400)
			const server = container.server(id, { cached: false })
			await server.start({ port, ...(id === 'mcp' ? { transport: 'http' } : {}) })
			try {
				if (lan) expect(await connects(lan, port)).toBe(true)
				if (Object.values(networkInterfaces()).flat().some((i) => i?.address === '::1')) expect(await connects('::1', port)).toBe(true)
			} finally {
				await server.stop()
			}
		})
	}
})

async function check(id: string, options: any, startOptions: any) {
	const container = new NodeContainer() as any
	const port = await container.feature('networking').findOpenPort(18400)
	const server = container.server(id, { ...options, cached: false })
	await server.start({ port, ...startOptions })
	try {
		expect(await connects('127.0.0.1', port)).toBe(true)
		if (lan) expect(await connects(lan, port)).toBe(false)
	} finally {
		await server.stop()
	}
}

describe('a server asked for 127.0.0.1 is not on the network', () => {
	for (const id of ['express', 'websocket', 'mcp']) {
		const extra = id === 'mcp' ? { transport: 'http' } : {}
		it(`${id}: from the options`, () => check(id, { host: '127.0.0.1' }, extra))
		it(`${id}: from start()`, () => check(id, {}, { host: '127.0.0.1', ...extra }))
	}
})
