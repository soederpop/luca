import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { NodeContainer } from '../src/node/container'

/**
 * vm.loadModule bundles a file with a `bun build` spawn whenever virtual
 * modules are defined. The output is cached under LUCA_HOME/cache/vm-bundles
 * and reused only while every file the bundler inlined is unchanged.
 */
describe('vm bundle cache', () => {
	const c = new NodeContainer()
	const fs = c.feature('fs')
	let root: string
	let savedHome: string | undefined
	let savedFlag: string | undefined

	beforeEach(() => {
		root = c.paths.resolve(c.feature('os').tmpdir, `vm-bundle-cache-${c.utils.uuid()}`)
		fs.mkdirp(c.paths.resolve(root, 'src'))
		savedHome = process.env.LUCA_HOME
		savedFlag = process.env.LUCA_VM_BUNDLE_CACHE
		process.env.LUCA_HOME = c.paths.resolve(root, 'home')
		delete process.env.LUCA_VM_BUNDLE_CACHE
		fs.writeFileSync(c.paths.resolve(root, 'src', 'dep.ts'), `export const value = 'one'`)
		fs.writeFileSync(
			c.paths.resolve(root, 'src', 'entry.ts'),
			`import { value } from './dep'\nimport { tag } from 'virt'\nexport const result = value + ':' + tag`,
		)
	})

	afterEach(() => {
		if (savedHome === undefined) delete process.env.LUCA_HOME
		else process.env.LUCA_HOME = savedHome
		if (savedFlag === undefined) delete process.env.LUCA_VM_BUNDLE_CACHE
		else process.env.LUCA_VM_BUNDLE_CACHE = savedFlag
		fs.rmSync(root, { recursive: true, force: true })
	})

	const load = () => {
		const vm = new NodeContainer().feature('vm')
		vm.defineModule('virt', { tag: 'v' })
		return vm.loadModule(c.paths.resolve(root, 'src', 'entry.ts'))
	}
	const cacheDir = () => c.paths.resolve(root, 'home', 'cache', 'vm-bundles')
	const cachedJs = () => fs.readdirSync(cacheDir()).filter((f: string) => f.endsWith('.js') && !f.includes('.tmp'))

	it('writes an entry on first load and leaves no temp files', () => {
		expect(load().result).toBe('one:v')
		expect(cachedJs().length).toBe(1)
		expect(fs.readdirSync(cacheDir()).some((f: string) => f.includes('.tmp') || f.includes('.meta.'))).toBe(false)
	})

	it('serves the second load from the cache', () => {
		load()
		// Tamper with the cached output: if the next load returns it, no bundle ran.
		const js = c.paths.resolve(cacheDir(), cachedJs()[0])
		fs.writeFileSync(js, String(fs.readFileSync(js)).replace(`'one'`, `'cached'`).replace(`"one"`, `"cached"`))
		expect(load().result).toBe('cached:v')
	})

	it('rebundles when an inlined import changes', () => {
		load()
		fs.writeFileSync(c.paths.resolve(root, 'src', 'dep.ts'), `export const value = 'two, longer'`)
		expect(load().result).toBe('two, longer:v')
	})

	it('writes nothing when LUCA_VM_BUNDLE_CACHE=0', () => {
		process.env.LUCA_VM_BUNDLE_CACHE = '0'
		expect(load().result).toBe('one:v')
		expect(fs.existsSync(cacheDir())).toBe(false)
	})
})
