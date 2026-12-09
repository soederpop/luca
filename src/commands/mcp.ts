import { z } from 'zod'
import { commands } from '../command.js'
import { CommandOptionsSchema } from '../schemas/base.js'
import type { ContainerContext } from '../container.js'
import type { MCPServer } from '../servers/mcp.js'

declare module '../command.js' {
	interface AvailableCommands {
		mcp: ReturnType<typeof commands.registerHandler>
	}
}

/** Wraps a raw JSON Schema object so it satisfies MCPServer.tool()'s schema interface. */
function bridgeSchema(params: Record<string, any>) {
	return { toJSONSchema: () => params, parse: (a: any) => a } as any
}

export const argsSchema = CommandOptionsSchema.extend({
	transport: z.enum(['stdio', 'http']).default('stdio').describe('Transport type (stdio or http)'),
	port: z.number().default(3001).describe('Port for HTTP transport'),
	host: z.string().optional().describe('Address the HTTP transport binds, e.g. 127.0.0.1 for this machine only (default: every interface)'),
	name: z.string().optional().describe('Server name reported to MCP clients'),
	version: z.string().optional().describe('Server version reported to MCP clients'),
	mcpCompat: z.enum(['standard', 'codex']).optional()
		.describe('HTTP compatibility profile. Defaults to standard. Can also be set via MCP_HTTP_COMPAT.'),
	stdioCompat: z.enum(['standard', 'codex', 'auto']).optional()
		.describe('Stdio framing compatibility profile. Defaults to standard. Can also be set via MCP_STDIO_COMPAT.'),
	assistant: z.string().optional().describe('Name of a local assistant whose tools to expose as MCP tools'),
	askOnly: z.boolean().default(false).describe('Expose only a README and Ask_<name> tool for stateless one-shot queries (requires --assistant)'),
	allowTool: z.union([z.string(), z.array(z.string())]).optional().describe('Assistant tool allowlist pattern; repeat the flag for multiple patterns'),
	forbidTool: z.union([z.string(), z.array(z.string())]).optional().describe('Assistant tool denylist pattern; repeat the flag for multiple patterns'),
	toolName: z.union([z.string(), z.array(z.string())]).optional().describe('Exact assistant tool name to expose; repeat the flag for multiple names'),
})

/** One content part of a tool's images, as MCP content. */
async function toMcpPart(part: any): Promise<any> {
	if (part.type === 'text') return { type: 'text', text: part.text }
	const url = String(part.image_url?.url ?? '')
	const inline = /^data:([^;,]+);base64,(.*)$/s.exec(url)
	if (inline) return { type: 'image', mimeType: inline[1], data: inline[2] }
	// MCP images are bytes, so a web URL is downloaded. An image that cannot be
	// delivered says so: the tool result already told the model it is attached.
	const shown = url.length > 200 ? `${url.slice(0, 200)}...` : url
	try {
		const response = await fetch(url, { signal: AbortSignal.timeout(15_000) })
		const mimeType = (response.headers.get('content-type') || '').split(';')[0]!.trim()
		if (!response.ok) throw new Error(`HTTP ${response.status}`)
		if (!mimeType.startsWith('image/')) throw new Error(`not an image: ${mimeType || 'no content type'}`)
		return { type: 'image', mimeType, data: Buffer.from(await response.arrayBuffer()).toString('base64') }
	} catch (err: any) {
		return { type: 'text', text: `[Image not delivered: ${shown} (${err?.message || err})]` }
	}
}

/**
 * Run an assistant's tool for an MCP client. The client's model never sees this
 * assistant's conversation, so images the tool returned go back as MCP image
 * content in the result. Left on the conversation's queue they would be lost.
 */
export async function executeAssistantTool(container: any, asst: any, toolName: string, tool: any, args: any): Promise<any> {
	const conversation = asst.conversation
	if (!conversation?.toolExecutor) {
		const result = await tool.handler(args)
		return typeof result === 'string' ? result : JSON.stringify(result, null, 2)
	}
	// A client can run calls in parallel. The id keeps each call's images its own.
	const callId = container.utils.uuid()
	const text: string = await conversation.toolExecutor(toolName, args, tool.handler, callId)
	const parts = await conversation.takeToolImages(callId)
	if (!parts) return text
	return { content: [{ type: 'text', text }, ...await Promise.all(parts.map(toMcpPart))] }
}

export default async function mcp(options: z.infer<typeof argsSchema>, context: ContainerContext) {
	const container = context.container as any
	// In stdio mode stdout IS the protocol. Helpers log with console.log
	// (e.g. skills-library's preload notices), and one stray line breaks the
	// client's JSON-RPC parse ("Connection closed" in Claude Code). The SDK
	// writes frames with process.stdout.write, so moving console to stderr is safe.
	if (options.transport === 'stdio') {
		console.log = console.info = console.debug = (...args: any[]) => console.error(...args)
	}
	const envCompat = process.env.MCP_HTTP_COMPAT?.toLowerCase()
	const resolvedCompat = options.mcpCompat || (envCompat === 'codex' ? 'codex' : 'standard')
	const envStdioCompat = process.env.MCP_STDIO_COMPAT?.toLowerCase()
	const resolvedStdioCompat = options.stdioCompat
		|| (envStdioCompat === 'codex' || envStdioCompat === 'auto' ? envStdioCompat : 'standard')

	const mcpServer = container.server('mcp', {
		transport: options.transport,
		port: options.port,
		serverName: options.name || options.assistant || container.manifest?.name || 'luca-mcp',
		serverVersion: options.version || container.manifest?.version || '1.0.0',
		mcpCompat: options.mcpCompat,
		stdioCompat: options.stdioCompat,
	}) as MCPServer

	if (options.askOnly && !options.assistant) {
		console.error('--ask-only requires --assistant')
		process.exit(1)
	}

	if (options.assistant) {
		const manager = container.feature('assistantsManager')
		await manager.discover()

		const allEntries = manager.list()
		if (!allEntries.some((e: any) => e.name === options.assistant)) {
			const available = allEntries.map((e: any) => e.name).join(', ')
			console.error(`Assistant "${options.assistant}" not found. Available: ${available || '(none)'}`)
			process.exit(1)
		}

		const asList = (value?: string | string[]) => value
			? (Array.isArray(value) ? value : [value])
			: undefined
		const allowTools = asList(options.allowTool)
		const forbidTools = asList(options.forbidTool)
		const toolNames = asList(options.toolName)
		const assistantOptions = {
			historyMode: 'lifecycle' as const,
			...(allowTools?.length ? { allowTools } : {}),
			...(forbidTools?.length ? { forbidTools } : {}),
			...(toolNames?.length ? { toolNames } : {}),
		}

		// Shared helper: build the README content from an assistant instance
		async function buildReadme(asst: any): Promise<string> {
			const tools: Record<string, any> = asst.tools
			const existingReadme = tools['README']
			let content: string = asst.effectiveSystemPrompt
			if (existingReadme) {
				const raw = await existingReadme.handler({})
				if (raw != null) {
					const extra = (raw && typeof raw === 'object' && Array.isArray(raw.content))
						? raw.content.map((c: any) => c.text || '').join('\n')
						: typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2)
					content += '\n\n---\n\n' + extra
				}
			}
			return content
		}

		if (options.askOnly) {
			// Spin up one instance just to resolve the README (system prompt + any README tool output)
			const probe = manager.create(options.assistant, assistantOptions)
			await probe.start()
			const readmeContent = await buildReadme(probe)

			mcpServer.tool('README', {
				schema: z.object({}),
				description: `System prompt and capabilities of the ${options.assistant} assistant`,
				handler: async () => readmeContent,
			})

			const askToolName = `Ask_${options.assistant}`
			mcpServer.tool(askToolName, {
				schema: z.object({
					question: z.string().describe('The question or task to send to the assistant'),
				}),
				description: `Ask the ${options.assistant} assistant a question. Each call is stateless — no history is shared between requests.`,
				handler: async ({ question }: { question: string }) => {
					const asst = manager.create(options.assistant!, assistantOptions)
					await asst.start()
					return await asst.ask(question)
				},
			})
		} else {
			const asst = manager.create(options.assistant, assistantOptions)
			await asst.start()

			mcpServer.tool('README', {
				schema: z.object({}),
				description: `System prompt and capabilities of the ${options.assistant} assistant`,
				handler: async () => buildReadme(asst),
			})

			// Mirror the assistant's tools, and keep mirroring them: code run through
			// evalCode can call assistant.use() or addTool(), and the client should
			// see those tools without a restart. The server tells the client.
			const mirrored = new Map<string, any>()
			const syncTools = () => {
				const tools: Record<string, any> = asst.tools
				for (const toolName of [...mirrored.keys()]) {
					if (!(toolName in tools)) {
						mirrored.delete(toolName)
						mcpServer.removeTool(toolName)
					}
				}
				for (const [toolName, tool] of Object.entries(tools)) {
					if (toolName === 'README' || mirrored.get(toolName) === tool) continue
					mirrored.set(toolName, tool)
					mcpServer.tool(toolName, {
						schema: bridgeSchema((tool as any).parameters),
						description: (tool as any).description,
						handler: async (args: any) => {
							return executeAssistantTool(container, asst, toolName, tool, args)
						},
					})
				}
			}
			syncTools()
			asst.on('toolsChanged', syncTools)
		}
	}

	await mcpServer.start({
		transport: options.transport,
		port: options.port,
		...(options.host ? { host: options.host } : {}),
		mcpCompat: options.mcpCompat,
		stdioCompat: options.stdioCompat,
	})

	if (options.transport === 'http') {
		const displayName = options.name || options.assistant || container.manifest?.name || 'MCP Server'
		console.log(`\n${displayName} listening on http://localhost:${options.port}/mcp`)
		console.log(`Transport: HTTP (Streamable)`)
		console.log(`Compatibility: ${resolvedCompat}`)
	} else {
		// stdio mode — don't print to stdout as it's used for the protocol
		console.error(`MCP server started (stdio transport)`)
		if (options.assistant) console.error(`Assistant: ${options.assistant}${options.askOnly ? ' (ask-only)' : ''}`)
		console.error(`Stdio Compatibility: ${resolvedStdioCompat}`)
	}
}

commands.registerHandler('mcp', {
	description: 'Start an MCP (Model Context Protocol) server',
	argsSchema,
	handler: mcp,
})
