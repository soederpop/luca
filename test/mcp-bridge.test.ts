import { describe, it, expect, afterEach, spyOn } from 'bun:test'
import { McpBridge, withNullableOptionals, pruneOptionalNulls } from '../src/agi/features/mcp-bridge'
import { AGIContainer } from '../src/agi/container.server'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { createTestMcpServer } from './fixtures/mcp-test-server-core'

// Path to a tiny MCP server used for testing (ships with the SDK examples)
const TEST_SERVER_SCRIPT = new URL('./fixtures/mcp-test-server.ts', import.meta.url).pathname

describe('McpBridge', () => {
	let bridge: InstanceType<typeof McpBridge> | undefined

	afterEach(async () => {
		if (bridge) {
			await bridge.disconnectAll()
			bridge = undefined
		}
	})

	describe('registration', () => {
		it('is registered in the AGI container', () => {
			const c = new AGIContainer()
			expect(c.features.has('mcpBridge')).toBe(true)
		})

		it('can be instantiated with default options', () => {
			const c = new AGIContainer()
			bridge = c.feature('mcpBridge')
			expect(bridge).toBeInstanceOf(McpBridge)
		})
	})

	describe('connectAll', () => {
		it('loads mcpServers from a file relative to the container cwd and discovers tools', async () => {
			const c = new AGIContainer({ cwd: '/tmp' })
			const configFile = `luca-mcp-${c.utils.uuid()}.json`
			const fs = c.feature('fs')
			fs.writeJson(configFile, {
				mcpServers: { test: { command: 'bun', args: ['run', TEST_SERVER_SCRIPT] } },
			})
			try {
				bridge = c.feature('mcpBridge', { configFile })
				await bridge.connectAll()
				expect(bridge.connectedServers).toEqual(['test'])
				expect(bridge.getServer('test')!.tools.length).toBeGreaterThan(0)
			} finally {
				await fs.remove(configFile)
			}
		}, 15_000)

		it('merges file servers with explicit entries replacing matching names', async () => {
			const c = new AGIContainer()
			const configFile = `/tmp/luca-mcp-${c.utils.uuid()}.json`
			const fs = c.feature('fs')
			fs.writeJson(configFile, { mcpServers: {
				remote: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer test' } },
				replaced: { command: 'old', env: { OLD: 'value' } },
			} })
			bridge = c.feature('mcpBridge', { configFile, servers: {
				replaced: { command: 'new', args: [] },
				added: { command: 'extra', args: [] },
			} })
			const connect = spyOn(bridge, 'connectServer').mockResolvedValue({} as any)
			try {
				await bridge.connectAll()
				expect(connect).toHaveBeenCalledTimes(3)
				expect(connect).toHaveBeenCalledWith('remote', {
					url: 'https://example.com/mcp', headers: { Authorization: 'Bearer test' }, args: [],
				})
				expect(connect).toHaveBeenCalledWith('replaced', { command: 'new', args: [] })
				expect(connect).toHaveBeenCalledWith('added', { command: 'extra', args: [] })
				await bridge.connectAll()
				expect(connect).toHaveBeenCalledTimes(3)
			} finally {
				connect.mockRestore()
				await fs.remove(configFile)
			}
		})

		it('expands ${VAR} and ${VAR:-default} in config file strings', async () => {
			const c = new AGIContainer()
			const configFile = `/tmp/luca-mcp-${c.utils.uuid()}.json`
			const fs = c.feature('fs')
			fs.writeJson(configFile, { mcpServers: {
				remote: { url: '${MCP_TEST_HOST:-https://fallback.example}/mcp', headers: { Authorization: 'Bearer ${MCP_TEST_TOKEN}' } },
				local: { command: 'bun', args: ['--token=${MCP_TEST_TOKEN}'], env: { KEY: '${MCP_TEST_TOKEN}' } },
			} })
			process.env.MCP_TEST_TOKEN = 'secret'
			bridge = c.feature('mcpBridge', { configFile })
			const connect = spyOn(bridge, 'connectServer').mockResolvedValue({} as any)
			try {
				await bridge.connectAll()
				expect(connect).toHaveBeenCalledWith('remote', {
					url: 'https://fallback.example/mcp', headers: { Authorization: 'Bearer secret' }, args: [],
				})
				expect(connect).toHaveBeenCalledWith('local', {
					command: 'bun', args: ['--token=secret'], env: { KEY: 'secret' },
				})
			} finally {
				delete process.env.MCP_TEST_TOKEN
				connect.mockRestore()
				await fs.remove(configFile)
			}
		})

		it('rejects config files that reference unset variables without a default', async () => {
			const c = new AGIContainer()
			const configFile = `/tmp/luca-mcp-${c.utils.uuid()}.json`
			const fs = c.feature('fs')
			fs.writeJson(configFile, { mcpServers: {
				remote: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${MCP_TEST_UNSET_A}' } },
				local: { command: '${MCP_TEST_UNSET_B}' },
			} })
			bridge = c.feature('mcpBridge', { configFile })
			const connect = spyOn(bridge, 'connectServer').mockResolvedValue({} as any)
			try {
				await expect(bridge.connectAll()).rejects.toThrow('unset environment variables: MCP_TEST_UNSET_A, MCP_TEST_UNSET_B')
				expect(connect).not.toHaveBeenCalled()
			} finally {
				connect.mockRestore()
				await fs.remove(configFile)
			}
		})

		it('treats a missing config file as empty and warns instead of throwing', async () => {
			const c = new AGIContainer()
			const configFile = `/tmp/luca-mcp-${c.utils.uuid()}.json`
			bridge = c.feature('mcpBridge', { configFile, servers: { inline: { command: 'bun', args: [] } } })
			const connect = spyOn(bridge, 'connectServer').mockResolvedValue({} as any)
			const warn = spyOn(console, 'warn').mockImplementation(() => {})
			try {
				await bridge.connectAll()
				expect(warn).toHaveBeenCalledWith(expect.stringContaining(`"${configFile}" not found`))
				expect(connect).toHaveBeenCalledTimes(1)
				expect(connect).toHaveBeenCalledWith('inline', { command: 'bun', args: [] })
			} finally {
				warn.mockRestore()
				connect.mockRestore()
			}
		})

		it.each(['{', '{}', '{"mcpServers":{"bad":{"args":42}}}'])(
			'rejects invalid config files before connecting and allows retry (%s)', async (content) => {
				const c = new AGIContainer()
				const configFile = `/tmp/luca-mcp-${c.utils.uuid()}.json`
				const fs = c.feature('fs')
				fs.writeFile(configFile, content)
				bridge = c.feature('mcpBridge', { configFile })
				const connect = spyOn(bridge, 'connectServer').mockResolvedValue({} as any)
				try {
					await expect(bridge.connectAll()).rejects.toThrow(`Failed to load MCP config file "${configFile}"`)
					expect(connect).not.toHaveBeenCalled()
					fs.writeJson(configFile, { mcpServers: { fixed: { command: 'bun' } } })
					await bridge.connectAll()
					expect(connect).toHaveBeenCalledWith('fixed', { command: 'bun', args: [] })
				} finally {
					connect.mockRestore()
					await fs.remove(configFile)
				}
			},
		)

		it('connects to a stdio MCP server and discovers tools', async () => {
			const c = new AGIContainer()
			bridge = c.feature('mcpBridge', {
				servers: {
					test: {
						command: 'bun',
						args: ['run', TEST_SERVER_SCRIPT],
					},
				},
			})

			await bridge.connectAll()

			expect(bridge.connectedServers).toContain('test')
			const server = bridge.getServer('test')
			expect(server).toBeDefined()
			expect(server!.tools.length).toBeGreaterThan(0)
		}, 15_000)

		it('discovers tools with correct schemas', async () => {
			const c = new AGIContainer()
			bridge = c.feature('mcpBridge', {
				servers: {
					test: {
						command: 'bun',
						args: ['run', TEST_SERVER_SCRIPT],
					},
				},
			})

			await bridge.connectAll()

			const server = bridge.getServer('test')!
			const echoTool = server.tools.find(t => t.name === 'echo')
			expect(echoTool).toBeDefined()
			expect(echoTool!.inputSchema).toBeDefined()
			expect(echoTool!.inputSchema.type).toBe('object')
		}, 15_000)

		it('updates state with connection status', async () => {
			const c = new AGIContainer()
			bridge = c.feature('mcpBridge', {
				servers: {
					test: {
						command: 'bun',
						args: ['run', TEST_SERVER_SCRIPT],
					},
				},
			})

			await bridge.connectAll()

			const servers = bridge.state.get('servers') as Record<string, any>
			expect(servers.test).toBeDefined()
			expect(servers.test.status).toBe('connected')
			expect(servers.test.toolCount).toBeGreaterThan(0)
		}, 15_000)

		it('handles connection failures gracefully', async () => {
			const c = new AGIContainer()
			bridge = c.feature('mcpBridge', {
				servers: {
					broken: {
						command: 'nonexistent-binary-that-does-not-exist',
						args: [],
					},
				},
			})

			// Should not throw — partial connectivity is allowed
			await bridge.connectAll()

			const servers = bridge.state.get('servers') as Record<string, any>
			expect(servers.broken.status).toBe('error')
			expect(servers.broken.error).toBeDefined()
		}, 15_000)
	})

	describe('include/exclude filters', () => {
		it('filters tools by include pattern', async () => {
			const c = new AGIContainer()
			bridge = c.feature('mcpBridge', {
				servers: {
					test: {
						command: 'bun',
						args: ['run', TEST_SERVER_SCRIPT],
						include: ['echo'],
					},
				},
			})

			await bridge.connectAll()

			const server = bridge.getServer('test')!
			expect(server.tools.length).toBe(1)
			expect(server.tools[0]!.name).toBe('echo')
		}, 15_000)

		it('filters tools by exclude pattern', async () => {
			const c = new AGIContainer()
			bridge = c.feature('mcpBridge', {
				servers: {
					test: {
						command: 'bun',
						args: ['run', TEST_SERVER_SCRIPT],
						exclude: ['echo'],
					},
				},
			})

			await bridge.connectAll()

			const server = bridge.getServer('test')!
			expect(server.tools.every(t => t.name !== 'echo')).toBe(true)
		}, 15_000)
	})

	describe('generic tool handlers', () => {
		it('listMcpCapabilities returns connected server info', async () => {
			const c = new AGIContainer()
			bridge = c.feature('mcpBridge', {
				servers: {
					test: {
						command: 'bun',
						args: ['run', TEST_SERVER_SCRIPT],
					},
				},
			})

			await bridge.connectAll()

			const result = await bridge.listMcpCapabilities({})
			expect(result.test).toBeDefined()
			expect(result.test.status).toBe('connected')
			expect(result.test.tools.length).toBeGreaterThan(0)
		}, 15_000)

		it('listMcpCapabilities filters by server name', async () => {
			const c = new AGIContainer()
			bridge = c.feature('mcpBridge', {
				servers: {
					test: {
						command: 'bun',
						args: ['run', TEST_SERVER_SCRIPT],
					},
				},
			})

			await bridge.connectAll()

			const result = await bridge.listMcpCapabilities({ server: 'nonexistent' })
			expect(result.error).toBeDefined()
		}, 15_000)

		it('useMcpTool calls a tool and returns the result', async () => {
			const c = new AGIContainer()
			bridge = c.feature('mcpBridge', {
				servers: {
					test: {
						command: 'bun',
						args: ['run', TEST_SERVER_SCRIPT],
					},
				},
			})

			await bridge.connectAll()

			const result = await bridge.useMcpTool({
				server: 'test',
				tool: 'echo',
				arguments: JSON.stringify({ message: 'hello from bridge' }),
			})

			expect(result).toContain('hello from bridge')
		}, 15_000)

		it('useMcpTool returns error for unknown server', async () => {
			const c = new AGIContainer()
			bridge = c.feature('mcpBridge', { servers: {} })
			await bridge.connectAll()

			const result = await bridge.useMcpTool({ server: 'nope', tool: 'echo' })
			expect(result.error).toBeDefined()
		}, 15_000)
	})

	describe('materialized tools', () => {
		it('allTools returns prefixed tool entries', async () => {
			const c = new AGIContainer()
			bridge = c.feature('mcpBridge', {
				servers: {
					test: {
						command: 'bun',
						args: ['run', TEST_SERVER_SCRIPT],
					},
				},
			})

			await bridge.connectAll()

			const all = bridge.allTools
			expect(all.length).toBeGreaterThan(0)
			expect(all[0]!.materializedName).toMatch(/^test__/)
			expect(all[0]!.server).toBe('test')
		}, 15_000)

		it('toTools includes generic bridge tools', () => {
			const c = new AGIContainer()
			bridge = c.feature('mcpBridge', { servers: {} })

			const { schemas, handlers } = bridge.toTools()
			expect(schemas.listMcpCapabilities).toBeDefined()
			expect(schemas.useMcpTool).toBeDefined()
			expect(schemas.readMcpResource).toBeDefined()
			expect(schemas.getMcpPrompt).toBeDefined()
			expect(handlers.listMcpCapabilities).toBeDefined()
			expect(handlers.useMcpTool).toBeDefined()
		})

		it('materializedTools is a bundle a host can mount itself', async () => {
			const c = new AGIContainer()
			bridge = c.feature('mcpBridge', {
				servers: { test: { command: 'bun', args: ['run', TEST_SERVER_SCRIPT] } },
			})
			expect(Object.keys(bridge.materializedTools().schemas)).toEqual([])

			await bridge.connectAll()

			const { schemas, handlers } = bridge.materializedTools()
			expect(Object.keys(schemas).sort()).toEqual(bridge.allTools.map((t) => t.materializedName).sort())
			expect(schemas.test__echo.toJSONSchema().properties).toHaveProperty('message')
			expect(JSON.stringify(await handlers.test__echo!({ message: 'hi' }))).toContain('hi')
		}, 15_000)
	})

	describe('optional arguments', () => {
		// An assistant sends every property as required, so the model must be
		// able to say "not given" for the ones the server treats as optional.
		const schema = {
			type: 'object',
			properties: {
				pid: { type: 'integer', description: 'Target process ID.' },
				path: { type: 'string' },
				mode: { type: 'string', enum: ['a', 'b'], description: 'How.' },
				target: { anyOf: [{ type: 'object' }, { type: 'null' }], description: 'Already nullable.' },
				flag: { type: ['boolean', 'null'] },
			},
			required: ['pid'],
		}

		it('lets each optional property be null and says so', () => {
			const out = withNullableOptionals(schema)
			expect(out.properties.pid).toEqual(schema.properties.pid)
			expect(out.properties.path).toEqual({ description: 'Optional: pass null to leave it out.', anyOf: [{ type: 'string' }, { type: 'null' }] })
			expect(out.properties.mode).toEqual({ description: 'How. Optional: pass null to leave it out.', anyOf: [{ type: 'string', enum: ['a', 'b'] }, { type: 'null' }] })
			// A property that takes null already is left as the server wrote it.
			expect(out.properties.target).toEqual(schema.properties.target)
			expect(out.properties.flag).toEqual(schema.properties.flag)
			expect(out.required).toEqual(['pid'])
			// The server's own schema is not changed.
			expect(schema.properties.path).toEqual({ type: 'string' })
			expect(withNullableOptionals({ type: 'object' })).toEqual({ type: 'object' })
		})

		it('leaves a null optional argument out of the call and keeps every real value', () => {
			expect(pruneOptionalNulls({ pid: 0, path: null, mode: undefined, target: null, flag: false }, schema)).toEqual({ pid: 0, flag: false })
			// A required argument goes as given: the server's own error is the right one.
			expect(pruneOptionalNulls({ pid: null, path: '' }, schema)).toEqual({ pid: null, path: '' })
			expect(pruneOptionalNulls(undefined, schema)).toEqual({})
		})

		it('a materialized tool offers the nullable schema and strips nulls on the way out', async () => {
			const c = new AGIContainer()
			bridge = c.feature('mcpBridge', {
				servers: { test: { command: 'bun', args: ['run', TEST_SERVER_SCRIPT] } },
			})
			await bridge.connectAll()
			const { schemas, handlers } = bridge.materializedTools()
			// greet's name is optional on the server.
			expect(schemas.test__greet.toJSONSchema().properties.name.anyOf).toEqual([{ type: 'string' }, { type: 'null' }])
			expect(schemas.test__echo.toJSONSchema().properties.message.anyOf).toBeUndefined()
			const withName = JSON.stringify(await handlers.test__greet!({ name: 'Ada' }))
			const withNull = JSON.stringify(await handlers.test__greet!({ name: null }))
			const without = JSON.stringify(await handlers.test__greet!({}))
			expect(withName).toContain('Ada')
			expect(withNull).toBe(without)
		}, 15_000)
	})

	describe('tool results', () => {
		const format = (result: any) => {
			const c = new AGIContainer()
			bridge = c.feature('mcpBridge', { servers: {} })
			return (bridge as any)._formatCallToolResult(result)
		}

		it('hands an image part to the model as a data URL in images', () => {
			// What a screenshot tool sends: without this the model gets a placeholder and sees nothing.
			expect(format({ content: [{ type: 'image', mimeType: 'image/png', data: 'AAAA' }, { type: 'text', text: 'a window' }] }))
				.toEqual({ text: 'a window', images: ['data:image/png;base64,AAAA'] })
			expect(format({ content: [{ type: 'image', mimeType: 'image/jpeg', data: 'BBBB' }] }))
				.toEqual({ images: ['data:image/jpeg;base64,BBBB'] })
		})

		it('keeps structured content and adds the images to it', () => {
			expect(format({ content: [{ type: 'image', mimeType: 'image/png', data: 'AAAA' }], structuredContent: { window_id: 2 } }))
				.toEqual({ window_id: 2, images: ['data:image/png;base64,AAAA'] })
			expect(format({ content: [{ type: 'text', text: 'x' }], structuredContent: { window_id: 2 } })).toEqual({ window_id: 2 })
		})

		it('leaves text results as they were', () => {
			expect(format({ content: [{ type: 'text', text: 'one' }] })).toBe('one')
			expect(format({ content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }] })).toEqual({ results: ['one', 'two'] })
			expect(format({ content: [] })).toEqual({ ok: true })
			expect(format({ isError: true, content: [{ type: 'text', text: 'bad' }] })).toEqual({ error: 'bad' })
			// An image part with no bytes is still named, never dropped without a word.
			expect(format({ content: [{ type: 'image', mimeType: 'image/png' }] })).toBe('[image: image/png]')
		})
	})

	describe('disconnection', () => {
		it('disconnectAll cleans up connections', async () => {
			const c = new AGIContainer()
			bridge = c.feature('mcpBridge', {
				servers: {
					test: {
						command: 'bun',
						args: ['run', TEST_SERVER_SCRIPT],
					},
				},
			})

			await bridge.connectAll()
			expect(bridge.connectedServers.length).toBe(1)

			await bridge.disconnectAll()
			expect(bridge.connectedServers.length).toBe(0)

			const servers = bridge.state.get('servers') as Record<string, any>
			expect(servers.test.status).toBe('disconnected')
		}, 15_000)

		it('disconnectServer removes a single server', async () => {
			const c = new AGIContainer()
			bridge = c.feature('mcpBridge', {
				servers: {
					test: {
						command: 'bun',
						args: ['run', TEST_SERVER_SCRIPT],
					},
				},
			})

			await bridge.connectAll()
			await bridge.disconnectServer('test')
			expect(bridge.connectedServers.length).toBe(0)
		}, 15_000)
	})

	describe('http transport', () => {
		let httpServer: ReturnType<typeof createServer> | undefined
		let seenAuthHeaders: Array<string | undefined> = []

		afterEach(async () => {
			// The bridge client is still connected here (its afterEach runs later),
			// so force keep-alive sockets closed or close() never resolves
			httpServer?.closeAllConnections()
			await new Promise<void>(resolve => httpServer ? httpServer.close(() => resolve()) : resolve())
			httpServer = undefined
			seenAuthHeaders = []
		})

		/** Stateless Streamable HTTP host: fresh server + transport per request. */
		async function startHttpMcpServer(): Promise<string> {
			httpServer = createServer(async (req, res) => {
				seenAuthHeaders.push(req.headers.authorization)
				const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
				const server = createTestMcpServer()
				await server.connect(transport)
				res.on('close', () => { transport.close(); server.close() })
				await transport.handleRequest(req, res)
			})
			await new Promise<void>(resolve => httpServer!.listen(0, resolve))
			const port = (httpServer!.address() as AddressInfo).port
			return `http://localhost:${port}/mcp`
		}

		it('connects to a url server over Streamable HTTP and calls tools', async () => {
			const url = await startHttpMcpServer()
			const c = new AGIContainer()
			bridge = c.feature('mcpBridge', {
				servers: {
					remote: { url, headers: { Authorization: 'Bearer sekrit' } },
				},
			})

			await bridge.connectAll()

			expect(bridge.connectedServers).toContain('remote')
			expect(bridge.getServer('remote')!.tools.map(t => t.name)).toContain('echo')

			const result = await bridge.useMcpTool({ server: 'remote', tool: 'add', arguments: '{"a":2,"b":3}' })
			expect(result).toBe('5')

			// Config headers ride on every request
			expect(seenAuthHeaders.length).toBeGreaterThan(0)
			expect(seenAuthHeaders.every(h => h === 'Bearer sekrit')).toBe(true)
		}, 15_000)

		it('rejects a server config with neither command nor url', async () => {
			const c = new AGIContainer()
			bridge = c.feature('mcpBridge', { servers: { broken: {} as any } })

			await bridge.connectAll() // swallows per-server failures

			expect(bridge.connectedServers).not.toContain('broken')
			const servers = bridge.state.get('servers') as Record<string, any>
			expect(servers.broken.status).toBe('error')
			expect(servers.broken.error).toContain('command')
		})
	})
})
