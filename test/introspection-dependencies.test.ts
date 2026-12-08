import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { NodeContainer } from '../src/node/container'
import '../src/introspection/scan'
import { findDependencyCycles } from '../src/introspection/dependencies'
import { __INTROSPECTION__, dependentsOf, introspect, setBuildTimeData, interceptRegistration } from '../src/introspection/index'

/**
 * The container lets any helper reach any other, which hides what a helper
 * depends on. The scanner recovers those edges statically so describe can
 * show them. These fixtures cover each way a lookup can be written.
 */
describe('introspection dependency graph', () => {
	let container: NodeContainer
	let tmpDir: string
	let results: any[]

	const write = (rel: string, body: string) => {
		const file = container.paths.resolve(tmpDir, rel)
		container.fs.mkdirSync(container.paths.dirname(file), { recursive: true })
		container.fs.writeFileSync(file, body)
	}

	beforeAll(async () => {
		container = new NodeContainer()
		tmpDir = container.paths.resolve(container.os.tmpdir, `luca-deps-${container.utils.uuid().slice(0, 8)}`)

		write('features/alpha.ts', `
import { Feature } from 'luca'
import type { NodeContainer } from './container'
import { helperFn } from '../lib/util'
import * as ns from '../lib/ns'

export class Alpha extends Feature {
	static override shortcut = 'features.alpha' as const
	run(spec: { feature: string }, c: NodeContainer) {
		this.container.feature('beta')
		this.container.client('openai' as any)
		this.container.server('express')
		this.container.feature(spec.feature)
		const { proc } = this.container
		this.container.paths.resolve('x')
		this.container.git.branch
		helperFn()
		ns.nsFn()
		localFn()
		this.container.feature('alpha')
	}
}

function localFn(container: any = null) {
	container.feature('gamma')
}
`)

		write('features/beta.ts', `
import { Feature } from 'luca'
export class Beta extends Feature {
	static override shortcut = 'features.beta' as const
	go() { this.container.feature('alpha') }
}
`)

		write('lib/util.ts', `
export function helperFn() { return container.feature('delta') }
export function unused() { return container.feature('epsilon') }
`)
		write('lib/ns.ts', `
export function nsFn() { return container.feature('zeta') }
`)

		const scanner = container.feature('introspectionScanner', { src: [container.paths.resolve(tmpDir, 'features')] })
		results = await scanner.scan()
	})

	afterAll(() => {
		container.fs.rmSync(tmpDir, { recursive: true, force: true })
	})

	const usesOf = (id: string) => results.find((r) => r.id === id)?.uses || []
	const ids = (id: string) => usesOf(id).filter((d: any) => !d.dynamic).map((d: any) => d.id)

	it('records factory calls with literal ids, including `as any` casts', () => {
		expect(ids('features.alpha')).toEqual(expect.arrayContaining(['features.beta', 'clients.openai', 'servers.express']))
	})

	it('records attached shortcuts and destructuring, but not container members', () => {
		const alpha = ids('features.alpha')
		expect(alpha).toContain('features.proc')
		expect(alpha).toContain('features.git')
		expect(alpha).not.toContain('features.paths')
	})

	it('follows local functions and relative imports, and marks where the lookup was found', () => {
		const alpha = usesOf('features.alpha')
		expect(alpha.find((d: any) => d.id === 'features.gamma')?.from).toBeUndefined()
		expect(alpha.find((d: any) => d.id === 'features.delta')?.from).toMatch(/lib\/util\.ts$/)
		expect(alpha.find((d: any) => d.id === 'features.zeta')?.from).toMatch(/lib\/ns\.ts$/)
		expect(ids('features.alpha')).not.toContain('features.epsilon')
	})

	it('marks computed ids as dynamic and drops self references', () => {
		const dynamic = usesOf('features.alpha').filter((d: any) => d.dynamic)
		expect(dynamic).toEqual([{ id: 'features.*', kind: 'feature', dynamic: true, expression: 'spec.feature' }])
		expect(ids('features.alpha')).not.toContain('features.alpha')
	})

	it('finds cycles', () => {
		expect(findDependencyCycles(results)).toEqual([['features.alpha', 'features.beta', 'features.alpha']])
	})

	it('computes usedBy at runtime across every loaded entry, and keeps uses through registration', () => {
		const base = { description: '', methods: {}, getters: {}, events: {}, state: {}, options: {} }
		setBuildTimeData('features.depsTestTarget', { ...base, id: 'features.depsTestTarget', shortcut: 'features.depsTestTarget' })
		setBuildTimeData('features.depsTestUser', {
			...base, id: 'features.depsTestUser', shortcut: 'features.depsTestUser',
			uses: [{ id: 'features.depsTestTarget', kind: 'feature' }, { id: 'features.*', kind: 'feature', dynamic: true, expression: 'x' }],
		})

		expect(dependentsOf('features.depsTestTarget')).toEqual(['features.depsTestUser'])
		expect(introspect('features.depsTestTarget')?.usedBy).toEqual(['features.depsTestUser'])

		// runtime registration rebuilds the entry; build-time uses must survive it
		class DepsTestUser { static shortcut = 'features.depsTestUser'; static description = 'x' }
		interceptRegistration(null, DepsTestUser)
		expect(introspect('features.depsTestUser')?.uses?.[0]?.id).toBe('features.depsTestTarget')

		__INTROSPECTION__.delete('features.depsTestTarget')
		__INTROSPECTION__.delete('features.depsTestUser')
	})
})
