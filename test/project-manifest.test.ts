import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeContainer } from '../src/node/container'
import { loadProjectPlugins } from '../src/cli/runner'
import { projectPlugins, setProjectPlugins } from '../src/node/project-manifest'
import { ensureProjectFile, projectFileTemplate } from '../src/commands/bootstrap'

const dirs: string[] = []
function project(files: Record<string, string> = {}): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'luca-manifest-')))
	dirs.push(dir)
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(join(dir, name, '..'), { recursive: true })
		writeFileSync(join(dir, name), text)
	}
	return dir
}
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }) })

const at = (cwd: string) => new NodeContainer({ cwd }) as any
const PKG = JSON.stringify({ name: 'from-package', version: '2.0.0', dependencies: { zod: '1' }, luca: { codingAssistant: 'codex', bundle: { builtins: ['serve'] } } })

async function withEnv<T>(value: string, fn: () => T | Promise<T>): Promise<T> {
	const before = process.env.LUCA_PLUGINS
	process.env.LUCA_PLUGINS = value
	try { return await fn() } finally {
		if (before === undefined) delete process.env.LUCA_PLUGINS
		else process.env.LUCA_PLUGINS = before
	}
}

describe('container.manifest', () => {
	it('reads luca.yml with no package.json', () => {
		const m = at(project({ 'luca.yml': 'name: bike-shop\nversion: 0.1.0\ncodingAssistant: claude\n' })).manifest
		expect(m).toMatchObject({ name: 'bike-shop', version: '0.1.0', luca: { codingAssistant: 'claude' } })
		expect(m._loadingError).toBeUndefined()
	})

	it('puts luca.yml over package.json and keeps what it leaves out', () => {
		const m = at(project({ 'package.json': PKG, 'luca.yml': 'name: from-yml\ncodingAssistant: claude\n' })).manifest
		expect(m).toMatchObject({ name: 'from-yml', version: '2.0.0', dependencies: { zod: '1' } })
		expect(m.luca).toEqual({ codingAssistant: 'claude', bundle: { builtins: ['serve'] } })
	})

	it('leaves a package.json-only project as it was', () => {
		expect(at(project({ 'package.json': PKG })).manifest).toEqual(JSON.parse(PKG))
	})

	it('takes the nearest folder with either file, and does not mix folders', () => {
		const dir = project({ 'package.json': PKG, 'app/luca.yml': 'name: child\n', 'app/src/x.ts': '', 'lib/package.json': '{"name":"lib"}' })
		expect(at(join(dir, 'app/src')).manifest).toMatchObject({ name: 'child', version: '0.0.0' })
		expect(at(join(dir, 'app')).manifest.dependencies).toBeUndefined()
		expect(at(join(dir, 'lib')).manifest).toEqual({ name: 'lib' })
	})

	it('accepts a file of comments only, named after its folder', () => {
		const dir = project({ 'shop/luca.yml': '# nothing yet\n' })
		expect(at(join(dir, 'shop')).manifest).toEqual({ name: 'shop', version: '0.0.0', type: 'module' })
	})

	it.each(['name: [oops\n', '- a\n- b\n', 'plugins: { a: 1 }\n'])('says so on stderr when luca.yml is bad: %j', (text) => {
		const errors = spyOn(console, 'error').mockImplementation(() => {})
		try {
			const container = at(project({ 'package.json': PKG, 'luca.yml': text }))
			expect(container.manifest).toMatchObject({ name: 'from-package', _loadingError: expect.any(String) })
			container.manifest
			expect(errors).toHaveBeenCalledTimes(1)
			expect(String(errors.mock.calls[0]![0])).toContain(join(container.cwd, 'luca.yml'))
		} finally { errors.mockRestore() }
	})

	it('readManifest looks in one folder only', () => {
		const dir = project({ 'luca.yml': 'name: top\n', 'sub/x.ts': '' })
		expect(at(dir).readManifest().name).toBe('top')
		expect(at(dir).readManifest('sub')).toBeNull()
	})
})

describe('plugins from both places', () => {
	const plugin = (name: string) => ({ [`${name}/commands/${name}-hello.ts`]: `export const description = 'hi'\nexport default async function hello() {}\n` })

	it('loads luca.yml first, then LUCA_PLUGINS, and a name in both once', async () => {
		const container = at(project({ 'luca.yml': 'plugins:\n  - one\n  - two\n' }))
		await withEnv('two, three', () => expect(projectPlugins(container)).toEqual([
			{ entry: 'one', source: 'luca.yml' }, { entry: 'two', source: 'luca.yml' }, { entry: 'three', source: '.env' },
		]))
	})

	it('registers commands from both', async () => {
		const container = at(project({ 'luca.yml': 'plugins:\n  - ./pub\n', ...plugin('pub'), ...plugin('priv') }))
		await withEnv('./priv', () => loadProjectPlugins(container))
		expect(container.commands.available).toContain('pub-hello')
		expect(container.commands.available).toContain('priv-hello')
	})

	it('does not load a parent folder\'s plugins', async () => {
		const dir = project({ 'luca.yml': 'plugins: [one]\n', 'sub/x.ts': '' })
		await withEnv('', () => expect(projectPlugins(at(join(dir, 'sub')))).toEqual([]))
	})
})

describe('setProjectPlugins', () => {
	const c = at(project())
	const set = (text: string | null, entries: string[]) => setProjectPlugins(c, text, entries)

	it('keeps comments and every other line', () => {
		const text = '# top\nname: x # the name\nplugins: # ours\n  # modelling\n  - one # keep\n  - two\n\nbundle:\n  assets: [a]\n'
		expect(set(text, ['one', 'three'])).toBe('# top\nname: x # the name\nplugins: # ours\n  # modelling\n  - one # keep\n  - three\n\nbundle:\n  assets: [a]\n')
	})

	it('adds a list where there is none, and empties one', () => {
		expect(set(null, ['a'])).toBe('plugins:\n  - a\n')
		expect(set('name: x', ['a'])).toBe('name: x\nplugins:\n  - a\n')
		expect(set('name: x\nplugins:\n  - a\n', [])).toBe('name: x\nplugins: []\n')
		expect(set('name: x\nplugins: []\n', ['a'])).toBe('name: x\nplugins:\n  - a\n')
	})

	it('turns a one-line list into a block, keeps a list with no indent, and quotes what YAML would misread', () => {
		expect(set('plugins: [a, b]\nname: x\n', ['b'])).toBe('plugins:\n  - b\nname: x\n')
		expect(set('plugins:\n- a\nname: x\n', ['a', 'b'])).toBe('plugins:\n- a\n- b\nname: x\n')
		expect(set(null, ['@me/p', '~/x/p', 'true', './rel'])).toBe('plugins:\n  - "@me/p"\n  - ~/x/p\n  - "true"\n  - ./rel\n')
	})

	it('refuses a layout it cannot edit, or a file that does not parse', () => {
		expect(() => set('plugins: [a,\n  b]\nname: x\n', ['a'])).toThrow(/cannot edit/)
		expect(() => set('{ name: x, plugins: [a] }\n', ['b'])).toThrow(/cannot edit/)
		expect(() => set('name: [x\n', ['b'])).toThrow()
	})
})

describe('bootstrap luca.yml', () => {
	it('writes one a project can read, with the plugins asked for', async () => {
		const dir = project({ 'shop/x.ts': '' })
		const shop = join(dir, 'shop')
		await ensureProjectFile(at(dir), shop, ['my-plugin'])
		expect(at(shop).manifest).toMatchObject({ name: 'shop', version: '0.1.0', luca: { plugins: ['my-plugin'] } })
	})

	it('keeps a file that is there, and only adds plugins to it', async () => {
		const dir = project({ 'luca.yml': '# mine\nname: kept\nplugins:\n  - a\n' })
		await ensureProjectFile(at(dir), dir)
		expect(readFileSync(join(dir, 'luca.yml'), 'utf8')).toBe('# mine\nname: kept\nplugins:\n  - a\n')
		await ensureProjectFile(at(dir), dir, ['a', 'b'])
		expect(readFileSync(join(dir, 'luca.yml'), 'utf8')).toBe('# mine\nname: kept\nplugins:\n  - a\n  - b\n')
	})

	it('leaves the name and version to a package.json', () => {
		expect(projectFileTemplate('x', true)).not.toContain('name: "x"')
	})
})
