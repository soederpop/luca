import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import { Feature } from '../feature.js'
import type { ContainerContext } from '../container.js'
import type { ChatServiceClient } from '../../clients/chat-service.js'
import type { ChatSettings, ChatThreadSummary, ChatTranscriptEntry } from '../../schemas/chat-service.js'

export const BrowserAssistantOptionsSchema = FeatureOptionsSchema.extend({
	baseURL: z.string().optional().describe('The chatService server origin. Default: the page origin.'),
	basePath: z.string().optional().describe('REST prefix of the chatService server. Default "/api/chat".'),
	token: z.string().optional().describe('chatService server token, when it has one.'),
	assistant: z.string().optional().describe('Server-side assistant to talk to. Default: the server default.'),
	sessionId: z.string().optional().describe('Resume this session. Omit to start a new one; read sessionId after start() to resume it later.'),
})
export type BrowserAssistantOptions = z.infer<typeof BrowserAssistantOptionsSchema>

export const BrowserAssistantStateSchema = FeatureStateSchema.extend({
	started: z.boolean().default(false).describe('start() finished: connected, session open, tools registered.'),
	streaming: z.boolean().default(false).describe('A turn is running on the server.'),
	sessionId: z.string().nullable().default(null),
	lastResponse: z.string().default('').describe('Text of the running turn so far, or the last full answer.'),
})
export type BrowserAssistantState = z.infer<typeof BrowserAssistantStateSchema>

export const BrowserAssistantEventsSchema = FeatureEventsSchema.extend({
	started: z.tuple([]).describe('Connected and the session is open.'),
	turnStart: z.tuple([z.object({ turnId: z.string(), text: z.string() })]).describe('A turn began on the server.'),
	chunk: z.tuple([z.string().describe('A chunk of streamed text')]).describe('Emitted as tokens stream in.'),
	reasoning: z.tuple([z.string().describe('Reasoning text delta')]).describe('Emitted as a thinking model streams its reasoning.'),
	preview: z.tuple([z.string().describe('The accumulated response so far')]).describe('Emitted with the full text so far after every chunk.'),
	toolCall: z.tuple([z.string().describe('Tool name'), z.any().describe('Arguments')]).describe('A tool was called. Fires for server tools and browser tools.'),
	toolResult: z.tuple([z.string().describe('Tool name'), z.any().describe('Result text, capped')]).describe('A tool returned.'),
	toolError: z.tuple([z.string().describe('Tool name'), z.any().describe('Error or result text')]).describe('A tool failed.'),
	response: z.tuple([z.string().describe('The final response text')]).describe('A turn finished with this answer.'),
	turnFailed: z.tuple([z.string().describe('Error message'), z.boolean().describe('True when aborted')]).describe('A turn failed or was aborted.'),
	toolsChanged: z.tuple([]).describe('A browser tool was added or removed.'),
}).describe('BrowserAssistant events')

type ToolHandler = (args: any) => any | Promise<any>
type ToolEntry = { handler: ToolHandler; schema?: z.ZodType; description?: string }
/** The shape agi assistants accept in use(): zod schemas plus a handler per key. */
export type BrowserToolsBundle = { schemas: Record<string, z.ZodType>; handlers: Record<string, ToolHandler> }

/**
 * An assistant for the browser whose tools run in the page.
 *
 * The model and the turn loop run on a luca `chatService` server. This
 * feature opens a session there through `container.client('chatService')`,
 * and every tool you add with `addTool()` or `use()` is registered on that
 * session as a browser tool: when the model calls it, the call comes back
 * over the socket and runs here, with the DOM, `speech`, `vision`,
 * `localLlm`, or anything else the page can reach.
 *
 * The surface follows the agi Assistant: `ask()`, `addTool()`, `use()`,
 * `abort()`, `steer()`, and the chunk / toolCall / toolResult / response
 * events, so code written against one reads the same against the other.
 *
 * @extends Feature
 *
 * @example
 * ```typescript
 * const assistant = container.feature('browserAssistant', { assistant: 'default' })
 *
 * assistant.addTool('readSelection', () => ({ text: String(window.getSelection()) }),
 *   z.object({}).describe('Read the text the user has selected on the page'))
 *
 * assistant.on('chunk', (text) => output.append(text))
 * await assistant.start()
 * const answer = await assistant.ask('Summarize what I selected')
 * ```
 */
export class BrowserAssistant<
	T extends BrowserAssistantState = BrowserAssistantState,
	K extends BrowserAssistantOptions = BrowserAssistantOptions,
> extends Feature<T, K> {
	static override stateSchema = BrowserAssistantStateSchema
	static override optionsSchema = BrowserAssistantOptionsSchema
	static override eventsSchema = BrowserAssistantEventsSchema
	static override shortcut = 'features.browserAssistant' as const
	static override stability = 'experimental' as const
	static override category = 'ai-assistants' as const

	static { Feature.register(this as any, 'browserAssistant') }

	private _tools = new Map<string, ToolEntry>()
	private _client?: ChatServiceClient
	private _starting: Promise<this> | null = null

	constructor(options: K, context: ContainerContext) {
		super(options, context)
	}

	override get initialState(): T {
		return { ...super.initialState, started: false, streaming: false, sessionId: null, lastResponse: '' } as T
	}

	/** The chatService client this assistant talks through. Its state mirrors the session. */
	get client(): ChatServiceClient {
		if (this._client) return this._client
		const { baseURL, basePath, token, assistant, sessionId } = this.options
		const client = (this.container as any).client('chatService', {
			baseURL, basePath, token, assistant, sessionId, cached: false,
		}) as ChatServiceClient
		this._bindClient(client)
		this._client = client
		return client
	}

	get isStarted(): boolean {
		return !!this.state.get('started')
	}

	get isStreaming(): boolean {
		return !!this.state.get('streaming')
	}

	/** Session id on the server. Pass it as the sessionId option to resume later. */
	get sessionId(): string | null {
		return this.client.sessionId
	}

	/** The conversation as user entries and assistant replies. */
	get messages(): ChatTranscriptEntry[] {
		return this.client.transcript
	}

	/** Names of the tools this page provides. */
	get toolNames(): string[] {
		return [...this._tools.keys()]
	}

	/** Every tool the assistant can call: the server's and this page's. */
	get availableTools(): string[] {
		return (this.client.state.get('tools') as string[]) || []
	}

	/** Connect, open the session, and register this page's tools on it. Safe to call twice. */
	async start(): Promise<this> {
		if (this.isStarted) return this
		if (this._starting) return this._starting
		this._starting = (async () => {
			for (const [name, entry] of this._tools) await this.client.registerTool(name, this._clientTool(name, entry))
			await this.client.connect()
			this.state.setState({ started: true, sessionId: this.client.sessionId } as any)
			this.emit('started')
			return this
		})().finally(() => {
			this._starting = null
		})
		return this._starting
	}

	/** Disconnect from the server. The session and its history stay on the server. */
	async stop(): Promise<this> {
		await this._client?.disconnect()
		this.state.set('started', false)
		return this
	}

	/** Ask the assistant something and wait for the full answer. Starts the assistant if needed. */
	async ask(question: string): Promise<string> {
		if (!this.isStarted) await this.start()
		return this.client.ask(question)
	}

	/** Stop the running turn. */
	async abort(): Promise<this> {
		await this.client.abort()
		return this
	}

	/** Add a message to the running turn. Returns false when no turn is running. */
	async steer(text: string): Promise<boolean> {
		return this.client.steer(text)
	}

	/** Erase the conversation on the server. */
	async clear(): Promise<this> {
		await this.client.clear()
		return this
	}

	/** Use another model for later turns. Pass null to go back to the assistant's own. */
	async setModel(model: string | null): Promise<this> {
		await this.client.setSettings({ model })
		return this
	}

	/** Change model, provider or reasoning effort for this session. */
	async setSettings(settings: ChatSettings): Promise<ChatSettings> {
		return this.client.setSettings(settings)
	}

	/** Persisted conversations for this assistant on the server, newest first. */
	async threads(): Promise<ChatThreadSummary[]> {
		return this.client.threads(this.options.assistant || (this.client.state.get('assistant') as string) || undefined)
	}

	/**
	 * Add a tool that runs in the page. Same call shapes as the agi
	 * Assistant: addTool(name, handler, schema?) or addTool(namedFunction, schema?).
	 * The zod schema's describe() text is what the model reads.
	 *
	 * @example
	 * ```typescript
	 * assistant.addTool('scrollTo', ({ selector }) => {
	 *   document.querySelector(selector)?.scrollIntoView()
	 *   return { ok: true }
	 * }, z.object({ selector: z.string().describe('CSS selector') }).describe('Scroll an element into view'))
	 * ```
	 */
	addTool(name: string, handler: ToolHandler, schema?: z.ZodType): this
	addTool(handler: ToolHandler, schema?: z.ZodType): this
	addTool(nameOrHandler: string | ToolHandler, handlerOrSchema?: ToolHandler | z.ZodType, maybeSchema?: z.ZodType): this {
		const named = typeof nameOrHandler === 'function'
		const handler = (named ? nameOrHandler : handlerOrSchema) as ToolHandler
		const schema = (named ? handlerOrSchema : maybeSchema) as z.ZodType | undefined
		const name = named ? (nameOrHandler as ToolHandler).name : (nameOrHandler as string)
		if (!name) throw new Error('addTool handler must be a named function')
		if (typeof handler !== 'function') throw new Error(`addTool("${name}") needs a handler function`)

		const entry: ToolEntry = { handler, schema }
		this._tools.set(name, entry)
		if (this._client) void this.client.registerTool(name, this._clientTool(name, entry))
		this.emit('toolsChanged')
		return this
	}

	/** Stop providing a tool. */
	removeTool(name: string): this {
		this._tools.delete(name)
		if (this._client) void this.client.unregisterTool(name)
		this.emit('toolsChanged')
		return this
	}

	/**
	 * Add a bundle of tools: `{ schemas, handlers }`, anything with
	 * `toTools()`, or a setup function that receives this assistant.
	 */
	use(source: BrowserToolsBundle | { toTools: () => BrowserToolsBundle } | ((assistant: this) => void)): this {
		if (typeof source === 'function') {
			source(this)
			return this
		}
		const bundle = 'toTools' in source && typeof source.toTools === 'function' ? source.toTools() : (source as BrowserToolsBundle)
		for (const [name, schema] of Object.entries(bundle.schemas || {})) {
			const handler = bundle.handlers?.[name]
			if (handler) this.addTool(name, handler, schema)
		}
		return this
	}

	private _clientTool(name: string, entry: ToolEntry) {
		const json = entry.schema ? (z.toJSONSchema(entry.schema) as Record<string, any>) : { type: 'object', properties: {} }
		const { description, $schema, ...parameters } = json
		return {
			description: entry.description || description || name,
			parameters: { type: 'object', properties: {}, ...parameters },
			handler: (args: any) => entry.handler(args),
		}
	}

	private _bindClient(client: ChatServiceClient) {
		client.on('turn_start', (e: any) => {
			this.state.setState({ streaming: true, lastResponse: '' } as any)
			this.emit('turnStart', { turnId: e.turnId, text: e.text })
		})
		client.on('chunk', (e: any) => {
			const text = (this.state.get('lastResponse') as string) + e.text
			this.state.set('lastResponse', text)
			this.emit('chunk', e.text)
			this.emit('preview', text)
		})
		client.on('reasoning', (e: any) => this.emit('reasoning', e.text))
		client.on('tool_start', (e: any) => this.emit('toolCall', e.name, e.args))
		client.on('tool_end', (e: any) => (e.ok ? this.emit('toolResult', e.name, e.result) : this.emit('toolError', e.name, e.result)))
		client.on('turn_complete', (e: any) => {
			this.state.setState({ streaming: false, lastResponse: e.text } as any)
			this.emit('response', e.text)
		})
		client.on('turn_failed', (e: any) => {
			this.state.set('streaming', false)
			this.emit('turnFailed', e.error, e.aborted)
		})
		client.on('session', (s: any) => this.state.set('sessionId', s.sessionId))
	}
}

export default BrowserAssistant
