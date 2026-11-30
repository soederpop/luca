import { z } from 'zod'

// A luca endpoint: the same file runs under `luca serve` and in a Worker.
export const path = '/api/guestbook'
export const description = 'The newest guestbook entries'
export const tags = ['guestbook']

export const getSchema = z.object({
	limit: z.coerce.number().int().min(1).max(12).default(8).describe('How many entries to return'),
})

export async function get({ limit }: z.infer<typeof getSchema>, ctx: any) {
	const cache = ctx.container.feature('diskCache')
	const keys = ((await cache.keys()) as string[]).filter((key) => key.startsWith('guestbook:')).sort().reverse().slice(0, limit)
	const entries = []
	for (const key of keys) entries.push(await cache.get(key, true))
	return { entries }
}
