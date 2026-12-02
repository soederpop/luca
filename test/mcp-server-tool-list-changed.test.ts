import { describe, it, expect, afterEach } from 'bun:test'
import { z } from 'zod'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import { AGIContainer } from '../src/agi/container.server'

describe('MCPServer tool list changes', () => {
	let httpServer: ReturnType<typeof createServer> | undefined
	let client: Client | undefined
	let mcp: any

	afterEach(async () => {
		if (client) { await client.close(); client = undefined }
		if (mcp) { await mcp.stop(); mcp = undefined }
		httpServer?.closeAllConnections()
		await new Promise<void>(resolve => httpServer ? httpServer.close(() => resolve()) : resolve())
		httpServer = undefined
	})

	async function connect() {
		const c = new AGIContainer()
		mcp = c.server('mcp', { serverName: 'live' })
		mcp.tool('first', { schema: z.object({}), description: 'First tool', handler: async () => 'one' })
		const handle = await mcp.requestHandler()
		httpServer = createServer((req, res) => { void handle(req, res) })
		await new Promise<void>(resolve => httpServer!.listen(0, resolve))
		const port = (httpServer!.address() as AddressInfo).port

		client = new Client({ name: 'test', version: '1.0.0' })
		let notices = 0
		let resolveNext: (() => void) | undefined
		client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
			notices++
			resolveNext?.()
		})
		await client.connect(new StreamableHTTPClientTransport(new URL(`http://localhost:${port}/mcp`)))
		const nextNotice = () => new Promise<void>(resolve => { resolveNext = resolve })
		return { getNotices: () => notices, nextNotice }
	}

	it('declares listChanged and notifies clients when tools are added and removed', async () => {
		const { getNotices, nextNotice } = await connect()
		expect(client!.getServerCapabilities()?.tools?.listChanged).toBe(true)

		// The client opens its SSE stream after initialize; give it a moment.
		await new Promise(resolve => setTimeout(resolve, 200))

		let notice = nextNotice()
		mcp.tool('second', { schema: z.object({}), description: 'Second tool', handler: async () => 'two' })
		mcp.tool('third', { schema: z.object({}), description: 'Third tool', handler: async () => 'three' })
		await notice
		let names = (await client!.listTools()).tools.map(t => t.name)
		expect(names).toEqual(['first', 'second', 'third'])
		// Two registrations in one tick send one notice.
		expect(getNotices()).toBe(1)

		notice = nextNotice()
		expect(mcp.removeTool('second')).toBe(true)
		await notice
		names = (await client!.listTools()).tools.map(t => t.name)
		expect(names).toEqual(['first', 'third'])
		expect(mcp.removeTool('missing')).toBe(false)
	}, 15_000)
})
