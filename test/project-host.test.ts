import { describe, it, expect } from 'bun:test'
import { NodeContainer } from '../src/node/container'
import '../src/node/features/project-host'

const fresh = (options = {}) => new NodeContainer().feature('projectHost', options) as any

/** A naming that puts the assistant last: `team:<id>:<assistant>`. */
const threads = {
	threadId: ({ assistant, conversationId }: any) => `team:${conversationId}:${assistant}`,
	parse: (id: string) => {
		const m = /^team:(.+):([^:]+)$/.exec(id)
		return m ? { conversationId: m[1]!, assistant: m[2]! } : null
	},
}

describe('projectHost', () => {
	it('answers null with no provider', async () => {
		const host = fresh()
		expect(await host.server()).toBeNull()
		expect(host.threadIdFor({ assistant: 'a', conversationId: 'c' })).toBeNull()
		expect(host.parseThread('team:c:a')).toBeNull()
		expect(await host.readOnly({ assistant: 'a', conversationId: 'c', startedHere: false })).toBeNull()
	})

	it('uses the first server found and skips a provider that fails, is slow, or has no http URL', async () => {
		const host = fresh({ timeoutMs: 50 })
		host.provide({ name: 'broken', server: () => { throw new Error('no') } })
		host.provide({ name: 'stuck', server: () => new Promise(() => {}) })
		host.provide({ name: 'odd', server: () => ({ url: 'file:///etc' }) })
		host.provide({ name: 'down', server: () => null })
		host.provide({ name: 'up', server: async () => ({ url: 'http://localhost:4000/' }) })
		expect(await host.server()).toEqual({ url: 'http://localhost:4000' })
	})

	it('replaces a provider by name, and removes it', async () => {
		const host = fresh()
		const changes: string[][] = []
		host.on('changed', (names: string[]) => changes.push(names))
		const first = host.provide({ name: 'p', server: () => ({ url: 'http://localhost:1' }) })
		const second = host.provide({ name: 'p', server: () => ({ url: 'http://localhost:2' }) })
		expect(await host.server()).toEqual({ url: 'http://localhost:2' })
		first()
		expect(await host.server()).toEqual({ url: 'http://localhost:2' })
		second()
		expect(await host.server()).toBeNull()
		expect(changes).toEqual([['p'], ['p'], []])
	})

	it('names threads both ways, and refuses a name that does not come back the same', () => {
		const host = fresh()
		host.provide({ name: 'p', threads })
		expect(host.threadIdFor({ assistant: 'a', conversationId: 'c~1' })).toBe('team:c~1:a')
		expect(host.parseThread('team:c~1:a')).toEqual({ assistant: 'a', conversationId: 'c~1' })
		expect(host.threadIdFor({ assistant: 'manual:x', conversationId: 'c' })).toBeNull()
	})

	it('is read-only when the provider says so or cannot answer', async () => {
		const host = fresh()
		const ask = { assistant: 'a', conversationId: 'c', startedHere: false }
		host.provide({ name: 'p', threads: { ...threads, readOnly: (t: any) => (t.startedHere ? null : 'In use') } })
		expect(await host.readOnly(ask)).toBe('In use')
		expect(await host.readOnly({ ...ask, startedHere: true })).toBeNull()
		host.provide({ name: 'p', threads: { ...threads, readOnly: () => { throw new Error('offline') } } })
		expect(await host.readOnly(ask)).toContain('offline')
	})
})
