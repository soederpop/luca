import { describe, it, expect } from 'bun:test'
import { Selector, selectors, graftModule } from '../src/selector'
import { NodeContainer } from '../src/node/container'

describe('selector cacheKey', () => {
	it('namespaces a custom cacheKey by selector, so equal keys do not collide', async () => {
		const container = new NodeContainer() as any
		const key = `same-key-${Date.now()}`

		for (const [name, value] of [['sel-collide-a', 'from-a'], ['sel-collide-b', 'from-b']] as const) {
			const Grafted = graftModule(Selector as any, {
				cacheKey: () => key,
				run: async () => value,
			}, name, 'selectors')
			selectors.register(name, Grafted as any)
		}

		const a = await container.select('sel-collide-a').select({})
		const b = await container.select('sel-collide-b').select({})

		expect(a.data).toBe('from-a')
		expect(b.data).toBe('from-b')
		expect(a.cacheKey).not.toBe(b.cacheKey)

		// The custom key still drives cache hits for the same selector.
		const again = await container.select('sel-collide-a').select({})
		expect(again.cached).toBe(true)
		expect(again.data).toBe('from-a')
	})
})
