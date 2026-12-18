import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import { AGIContainer } from '../src/agi/container.server'
import { expandEnv } from '../src/node/env-vars'

/**
 * Assistant options can live in `luca.yml` under `assistants:` as well as in
 * `assistants/options.yml`, and both files read the environment with `${VAR}`.
 */
describe('expandEnv', () => {
	const env = { MODEL: 'qwen', TEMP: '0.3', ON: 'true', HOST: 'box' }

	it('fills in a variable, a fallback and a part of a string', () => {
		const { value, missing } = expandEnv({ a: '${MODEL}', b: '${NOPE:-fallback}', c: 'http://${HOST}:8000/v1' }, { env })
		expect(value).toEqual({ a: 'qwen', b: 'fallback', c: 'http://box:8000/v1' })
		expect(missing).toEqual([])
	})

	it('makes a whole-value number or boolean a real one, and leaves a part of a string as text', () => {
		const { value } = expandEnv({ t: '${TEMP}', on: '${ON}', n: '${NOPE:-4096}', text: 'v${TEMP}' }, { env })
		expect(value).toEqual({ t: 0.3, on: true, n: 4096, text: 'v0.3' })
	})

	it('leaves out a key or list item that names an unset variable, and reports the name', () => {
		const { value, missing } = expandEnv({ keep: 'x', drop: '${NOPE}', list: ['a', '${NOPE}', '${MODEL}'], deep: { drop: 'k-${ALSO_NOPE}' } }, { env })
		expect(value).toEqual({ keep: 'x', list: ['a', 'qwen'], deep: {} })
		expect(missing).toEqual(['NOPE', 'ALSO_NOPE'])
	})

	it('keeps $${VAR} as the literal text, and never touches keys', () => {
		const { value } = expandEnv({ '${MODEL}': '$${MODEL}' }, { env })
		expect(value).toEqual({ '${MODEL}': '${MODEL}' })
	})
})

describe('assistant options from luca.yml and the environment', () => {
	let container: AGIContainer
	let tmpDir: string
	let originalCwd: string
	const names = ['LUCA_TEST_PROVIDER', 'LUCA_TEST_MODEL', 'LUCA_TEST_TEMP', 'LUCA_TEST_KEY']

	function write(file: string, lines: string[]) {
		container.fs.writeFileSync(`${tmpDir}/${file}`, lines.join('\n'))
	}

	async function manager() {
		const m: any = container.feature('assistantsManager')
		await m.discover()
		return m
	}

	beforeEach(() => {
		container = new AGIContainer()
		tmpDir = container.paths.resolve(container.os.tmpdir, `luca-options-env-${container.utils.uuid().slice(0, 8)}`)
		container.fs.mkdirSync(`${tmpDir}/assistants/helper`, { recursive: true })
		container.fs.writeFileSync(`${tmpDir}/assistants/helper/CORE.md`, 'You are helper.')
		originalCwd = process.cwd()
		process.chdir(tmpDir)
		container = new AGIContainer()
		// Keep a developer's own ~/.luca assistants and providers out of the test.
		Object.defineProperty(container.os, 'homedir', { value: tmpDir, configurable: true })
	})

	afterEach(() => {
		process.chdir(originalCwd)
		for (const name of names) delete process.env[name]
		try { container.fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
	})

	it('reads the assistants block of luca.yml when there is no options.yml', async () => {
		write('luca.yml', ['name: demo', 'assistants:', '  defaults:', '    maxTokens: 800', '  helper:', '    temperature: 0.2'])
		const m = await manager()
		expect(m.overridesFor('helper')).toEqual({ maxTokens: 800, temperature: 0.2 })
	})

	it('lets assistants/options.yml go over luca.yml, key by key', async () => {
		write('luca.yml', ['assistants:', '  defaults:', '    maxTokens: 800', '    model: from-luca', '  helper:', '    config:', '      a: 1', '      b: 2'])
		write('assistants/options.yml', ['defaults:', '  model: from-options', 'helper:', '  config:', '    b: 3'])
		const m = await manager()
		expect(m.overridesFor('helper')).toEqual({ maxTokens: 800, model: 'from-options', config: { a: 1, b: 3 } })
	})

	it('a disabled list in luca.yml hides an assistant', async () => {
		write('luca.yml', ['assistants:', '  disabled:', '    - helper'])
		const m = await manager()
		expect(m.isDisabled('helper')).toBe(true)
	})

	it('fills in environment variables in both files', async () => {
		process.env.LUCA_TEST_PROVIDER = 'anthropic'
		process.env.LUCA_TEST_TEMP = '0.4'
		write('luca.yml', ['assistants:', '  defaults:', "    provider: '${LUCA_TEST_PROVIDER}'", '    model: ${LUCA_TEST_MODEL:-fallback-model}'])
		write('assistants/options.yml', ['helper:', '  temperature: ${LUCA_TEST_TEMP}'])
		const m = await manager()
		expect(m.overridesFor('helper')).toEqual({ provider: 'anthropic', model: 'fallback-model', temperature: 0.4 })
	})

	it('an unset variable leaves the key out, so the layer below applies, and warns', async () => {
		const warn = spyOn(console, 'warn').mockImplementation(() => {})
		try {
			write('luca.yml', ['assistants:', '  defaults:', '    provider: openai'])
			write('assistants/options.yml', ['defaults:', '  provider: ${LUCA_TEST_PROVIDER}', '  maxTokens: 500'])
			const m = await manager()
			expect(m.overridesFor('helper')).toEqual({ provider: 'openai', maxTokens: 500 })
			expect(warn.mock.calls.flat().join('\n')).toContain('LUCA_TEST_PROVIDER')
		} finally {
			warn.mockRestore()
		}
	})

	it('modelProviders reads assistants.providers from luca.yml, with options.yml over it', () => {
		process.env.LUCA_TEST_KEY = 'sk-from-env'
		write('luca.yml', ['assistants:', '  providers:', '    box:', '      baseURL: http://${LUCA_TEST_HOST:-localhost}:8000/v1', '      apiKey: ${LUCA_TEST_KEY}', '    other: http://other:9000/v1'])
		write('assistants/options.yml', ['providers:', '  other: http://override:9000/v1'])
		const mp: any = container.feature('modelProviders')
		expect(mp.get('box').baseURL).toBe('http://localhost:8000/v1')
		expect(mp.get('box').apiKey).toBe('sk-from-env')
		expect(mp.get('other').baseURL).toBe('http://override:9000/v1')
	})

	it('a luca.yml whose assistants is not a map is refused', () => {
		write('luca.yml', ['name: demo', 'assistants: nope'])
		const error = spyOn(console, 'error').mockImplementation(() => {})
		try {
			expect(container.readManifest('.')?._loadingError).toContain('assistants must be a map')
		} finally {
			error.mockRestore()
		}
	})
})
