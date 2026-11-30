import { z } from 'zod'

// `container` (the luca container) and `assistant` (this assistant) are
// globals in tools.ts. Declared here so editors do not flag them.
declare const container: any
declare const assistant: any

const PREFIX = 'guestbook:'

// diskCache is a folder on your machine and a D1 database in a Worker.
// The calls are the same, so these tools run in both places.
const store = () => container.feature('diskCache')

export const schemas = {
	signGuestbook: z.object({
		name: z.string().min(1).max(40).describe('The visitor\'s name, as they gave it'),
		message: z.string().min(1).max(200).describe('What the visitor wants to write, one or two sentences'),
	}).describe('Add an entry to the shared guestbook. Call it only after the visitor gave both a name and a message.'),

	readGuestbook: z.object({
		limit: z.number().int().min(1).max(12).default(8).describe('How many of the newest entries to return'),
	}).describe('Read the newest guestbook entries. Call it when asked who visited or what people wrote.'),

	aboutThisWorker: z.object({}).describe('Report where this assistant runs and what it has. Call it when asked how or where you run.'),
}

export async function signGuestbook({ name, message }: z.infer<typeof schemas.signGuestbook>) {
	const at = new Date().toISOString()
	// One key per entry, so two visitors signing at once cannot overwrite each other.
	const key = `${PREFIX}${at}:${container.utils.uuid().slice(0, 8)}`
	await store().set(key, { name: name.trim(), message: message.trim(), at })
	return { saved: true, at }
}

export async function readGuestbook({ limit }: z.infer<typeof schemas.readGuestbook>) {
	const cache = store()
	const keys = ((await cache.keys()) as string[]).filter((key) => key.startsWith(PREFIX)).sort().reverse().slice(0, limit)
	const entries = []
	for (const key of keys) entries.push(await cache.get(key, true))
	return { count: entries.length, entries }
}

export function aboutThisWorker(_options: z.infer<typeof schemas.aboutThisWorker>) {
	return {
		assistant: assistant.assistantName,
		runsInWorker: container.isWorker === true,
		storage: container.isWorker ? 'Cloudflare D1' : 'local disk cache',
		tools: Object.keys(assistant.tools),
	}
}
