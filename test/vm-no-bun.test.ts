import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import { NodeContainer } from '../src/node/container'

/**
 * The compiled binary can run where bun is not installed (a container, a fresh
 * machine). There, `bun build` throws ENOENT. A project file that imports only
 * 'luca' (or other virtual modules) and relative files must still load, through
 * the unbundled path, so an assistant's tools.ts works without bun.
 */
describe('vm.loadModule without bun on PATH', () => {
	const c = new NodeContainer()
	const fs = c.feature('fs')
	let root: string
	let savedFlag: string | undefined
	let spawn: ReturnType<typeof spyOn>

	beforeEach(() => {
		root = c.paths.resolve(c.feature('os').tmpdir, `vm-no-bun-${c.utils.uuid()}`)
		fs.mkdirp(root)
		savedFlag = process.env.LUCA_VM_BUNDLE_CACHE
		process.env.LUCA_VM_BUNDLE_CACHE = '0'
		spawn = spyOn(Bun, 'spawnSync').mockImplementation((() => {
			throw Object.assign(new Error('Executable not found in $PATH: "bun"'), { code: 'ENOENT' })
		}) as any)
	})

	afterEach(() => {
		spawn.mockRestore()
		if (savedFlag === undefined) delete process.env.LUCA_VM_BUNDLE_CACHE
		else process.env.LUCA_VM_BUNDLE_CACHE = savedFlag
		fs.rmSync(root, { recursive: true, force: true })
	})

	it('loads a file with virtual and relative imports unbundled', () => {
		fs.writeFileSync(c.paths.resolve(root, 'dep.ts'), `export const value = 'one'`)
		fs.writeFileSync(
			c.paths.resolve(root, 'entry.ts'),
			`import { value } from './dep'\nimport { tag } from 'virt'\nexport const result = value + ':' + tag`,
		)
		const vm = new NodeContainer().feature('vm')
		vm.defineModule('virt', { tag: 'v' })
		expect(vm.loadModule(c.paths.resolve(root, 'entry.ts')).result).toBe('one:v')
		expect(spawn).toHaveBeenCalled()
	})

	it('names bun in the error when the unbundled load fails too', () => {
		fs.writeFileSync(
			c.paths.resolve(root, 'entry.ts'),
			`import { nope } from 'a-package-that-does-not-exist-anywhere'\nexport const result = nope`,
		)
		const vm = new NodeContainer().feature('vm')
		vm.defineModule('virt', { tag: 'v' })
		expect(() => vm.loadModule(c.paths.resolve(root, 'entry.ts'))).toThrow(/`bun` is not on PATH/)
	})
})
