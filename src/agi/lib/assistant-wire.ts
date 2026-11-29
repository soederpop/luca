/**
 * Wire format shared by the two halves of a process-isolated assistant:
 * `RemoteAssistant` (parent) and the `assistant-host` command (child).
 *
 * One JSON object per line, on a dedicated pair of pipes (child fd 3 = in,
 * fd 4 = out). stdout and stderr are never the protocol channel, because tool
 * code prints to them.
 *
 *   parent -> child   { id, method, params }            request
 *   child  -> parent  { id, result } | { id, error }    reply
 *   child  -> parent  { event, args }                   assistant event
 *   child  -> parent  { state }                         snapshot delta
 *   child  -> parent  { id, call, params }              reverse request (parent tool, interceptor)
 *   parent -> child   { id, result } | { id, error }    reverse reply
 *   parent -> child   { ping }      child -> parent  { pong }   heartbeat
 *   child  -> parent  { holds }                         reasons the child must stay up
 */

/** The file descriptor the child reads requests from. */
export const HOST_READ_FD = 3
/** The file descriptor the child writes replies and events to. */
export const HOST_WRITE_FD = 4
/** Set in the child's environment so the command can tell it was spawned by a RemoteAssistant. */
export const HOST_ENV_FLAG = 'LUCA_ASSISTANT_HOST'

/** An error flattened for the wire. */
export interface WireError {
	name: string
	message: string
	stack?: string
	/** Extra own properties that survive JSON (e.g. `partial` on ConversationAbortError, `status`). */
	props?: Record<string, any>
}

/** Snapshot delta pushed by the child. Only the sections that changed are present. */
export interface WireState {
	assistant?: Record<string, any>
	tools?: Record<string, { description: string; parameters: Record<string, any> }>
	allTools?: Record<string, { description: string; parameters: Record<string, any> }>
	routing?: Record<string, any> | null
	conversation?: Record<string, any> | null
	/** Messages from index `from` on; the list is then cut to `length`. */
	messages?: { from: number; items: any[]; length: number }
}

export type WireMessage =
	| { id: number; method: string; params?: any }
	| { id: number; result: any }
	| { id: number; error: WireError }
	| { id: number; call: string; params?: any }
	| { event: string; args: any[] }
	| { state: WireState }
	| { holds: string[] }
	| { ping: number }
	| { pong: number }

/** Interceptor points that can be bridged from the child to the parent. */
export const BRIDGED_POINTS = ['beforeAsk', 'beforeTurn', 'beforeToolCall', 'afterToolCall', 'beforeResponse'] as const
export type BridgedPoint = (typeof BRIDGED_POINTS)[number]

function replacer(_key: string, value: any) {
	if (value instanceof Error) return { $error: toWireError(value) }
	if (typeof value === 'bigint') return String(value)
	if (typeof value === 'function') return undefined
	return value
}

/** Deep copy that drops cycles; only used when the fast path throws. */
function decycle(value: any, ancestors: any[] = []): any {
	if (value === null || typeof value !== 'object') return typeof value === 'function' ? undefined : typeof value === 'bigint' ? String(value) : value
	if (value instanceof Error) return { $error: toWireError(value) }
	if (ancestors.includes(value)) return '[Circular]'
	if (typeof value.toJSON === 'function') return decycle(value.toJSON(), ancestors)
	const next = [...ancestors, value]
	if (Array.isArray(value)) return value.map((item) => decycle(item, next))
	const out: Record<string, any> = {}
	for (const [key, item] of Object.entries(value)) out[key] = decycle(item, next)
	return out
}

/** Encode one protocol message as a single line. Never throws on cycles, functions, or bigints. */
export function encodeWire(message: WireMessage): string {
	try {
		return JSON.stringify(message, replacer) + '\n'
	} catch {
		return JSON.stringify(decycle(message)) + '\n'
	}
}

/** A JSON-safe copy of any value, with the same substitutions `encodeWire` makes. */
export function wireSafe<T = any>(value: T): any {
	if (value === undefined) return undefined
	return JSON.parse(encodeWire({ event: '', args: [value] })).args[0]
}

/** Flatten an error (or any thrown value) for the wire. */
export function toWireError(err: any): WireError {
	if (!err || typeof err !== 'object') return { name: 'Error', message: String(err) }
	const props: Record<string, any> = {}
	for (const key of Object.keys(err)) {
		if (key === 'name' || key === 'message' || key === 'stack') continue
		const value = (err as any)[key]
		if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) props[key] = value
	}
	return {
		name: String(err.name || 'Error'),
		message: String(err.message ?? err),
		...(err.stack ? { stack: String(err.stack) } : {}),
		...(Object.keys(props).length ? { props } : {}),
	}
}

/** Rebuild an Error from its wire form. `factories` lets a caller restore real classes by name. */
export function fromWireError(wire: WireError, factories: Record<string, (wire: WireError) => Error> = {}): Error {
	const make = factories[wire.name]
	const err = make ? make(wire) : new Error(wire.message)
	if (!make) err.name = wire.name
	if (wire.props) {
		for (const [key, value] of Object.entries(wire.props)) {
			try { if (!(key in err)) (err as any)[key] = value } catch {}
		}
	}
	if (wire.stack) (err as any).remoteStack = wire.stack
	return err
}

/** Turn `{ $error }` placeholders at the top level of an event's args back into Errors. */
export function reviveEventArgs(args: any[]): any[] {
	return args.map((arg) => (arg && typeof arg === 'object' && arg.$error ? fromWireError(arg.$error) : arg))
}

/** Splits a byte stream into lines, safe across chunk and UTF-8 boundaries. */
export class LineDecoder {
	private decoder = new TextDecoder()
	private buffer = ''

	/** Feed a chunk; returns every complete line it finished. */
	push(chunk: Uint8Array | string): string[] {
		this.buffer += typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true })
		const lines: string[] = []
		let index: number
		while ((index = this.buffer.indexOf('\n')) >= 0) {
			const line = this.buffer.slice(0, index)
			this.buffer = this.buffer.slice(index + 1)
			if (line.length) lines.push(line)
		}
		return lines
	}
}

/**
 * Thrown by `manager.create(name, { isolation: 'process' })` when an option
 * cannot cross the process boundary.
 */
export class AssistantIsolationOptionError extends Error {
	constructor(assistant: string, path: string, kind: string) {
		super(
			`Cannot create assistant "${assistant}" with isolation: 'process': option "${path}" is ${kind}, which cannot be sent to the child process. ` +
			`Pass JSON values only. Register function tools on the returned assistant with addTool(name, handler, schema) — they run in the parent — ` +
			`or load them in the child with addTool(name, { module, export }).`,
		)
		this.name = 'AssistantIsolationOptionError'
	}
}

/** Find the first value under `options` that JSON cannot carry. Returns null when all of it can. */
export function findUnserializable(value: any, path = ''): { path: string; kind: string } | null {
	if (value === null || value === undefined) return null
	const type = typeof value
	if (type === 'function') return { path, kind: 'a function' }
	if (type === 'symbol') return { path, kind: 'a symbol' }
	if (type === 'bigint') return { path, kind: 'a bigint' }
	if (type !== 'object') return null
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			const found = findUnserializable(value[i], `${path}[${i}]`)
			if (found) return found
		}
		return null
	}
	const proto = Object.getPrototypeOf(value)
	if (proto !== Object.prototype && proto !== null) {
		return { path, kind: `a ${value.constructor?.name || 'class'} instance` }
	}
	for (const [key, item] of Object.entries(value)) {
		const found = findUnserializable(item, path ? `${path}.${key}` : key)
		if (found) return found
	}
	return null
}
