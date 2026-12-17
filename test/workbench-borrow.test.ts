import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { realpathSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, statSync, lstatSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createHash } from 'node:crypto'
import { addBorrow, removeBorrow, borrowEntries, findUserMain, parseCliFile, CALL_MARK } from '../src/workbench/cli-file'
import { envPlugins, setEnvPlugins } from '../src/workbench/changes'
import { importSpecifiers } from '../src/workbench/borrow'

const LUCA_ROOT = join(import.meta.dir, '..')
const CLI = join(LUCA_ROOT, 'src/cli/cli.ts')
const tempDirs: string[] = []

// --- pure parts ---

describe('luca.cli.ts block', () => {
	it('a new file gets a block that exports main', () => {
		const r = addBorrow(null, 'commands', '/x/a/commands')
		if ('error' in r) throw new Error(r.error)
		expect(r.mainMode).toBe('block')
		expect(r.text).toContain('export async function main(container: any)')
		expect(r.text).toContain('await container.helpers.discover("commands", { directory: "/x/a/commands" })')
		expect(borrowEntries(r.text)).toEqual([{ id: 'commands:/x/a/commands', type: 'commands', directory: '/x/a/commands', line: expect.any(String) }])
		const back = removeBorrow(r.text, 'commands:/x/a/commands')
		expect(back).toEqual({ text: null })
	})

	it('a file with its own main keeps every user line and gets one marked call', () => {
		const user = `import { z } from 'zod'\n\nexport async function main(container: any) {\n  container.feature('fs')\n  console.log('mine')\n}\n`
		const r = addBorrow(user, 'features', '/x/a/features')
		if ('error' in r) throw new Error(r.error)
		expect(r.mainMode).toBe('user')
		expect(r.text).not.toContain('export async function main(container: any) {\n\tawait')
		expect(r.text).toContain(`  await lucaDesktopBorrowed(container) ${CALL_MARK}\n  container.feature('fs')`)
		// Every user line is still there, in order.
		const kept = r.text.split('\n').filter((l) => user.split('\n').includes(l))
		expect(kept.join('\n')).toContain(user.trimEnd())
		const two = addBorrow(r.text, 'commands', '/x/a/commands')
		if ('error' in two) throw new Error(two.error)
		expect(two.text.split('\n').filter((l) => l.endsWith(CALL_MARK)).length).toBe(1)
		expect(borrowEntries(two.text).map((e) => e.type)).toEqual(['features', 'commands'])
		const one = removeBorrow(two.text, 'features:/x/a/features')
		if ('error' in one) throw new Error(one.error)
		expect(borrowEntries(one.text!).map((e) => e.id)).toEqual(['commands:/x/a/commands'])
		const none = removeBorrow(one.text!, 'commands:/x/a/commands')
		if ('error' in none) throw new Error(none.error)
		expect(none.text).toBe(user)
	})

	it('a file with no main gets the main in the block, and goes back byte for byte', () => {
		const user = `// my settings\nexport const onStart = () => {}\n`
		const r = addBorrow(user, 'commands', '/x/a/commands')
		if ('error' in r) throw new Error(r.error)
		expect(r.mainMode).toBe('block')
		expect(r.text.startsWith(user)).toBe(true)
		const back = removeBorrow(r.text, 'commands:/x/a/commands')
		if ('error' in back) throw new Error(back.error)
		expect(back.text).toBe(user)
	})

	it('refuses a folder borrowed twice and a main it cannot read', () => {
		const r = addBorrow(null, 'commands', '/x/a/commands')
		if ('error' in r) throw new Error(r.error)
		expect(addBorrow(r.text, 'commands', '/x/a/commands')).toEqual({ error: expect.stringContaining('borrowed already') })
		expect(addBorrow('export { main } from "./x"\n', 'commands', '/y')).toEqual({ error: expect.stringContaining('cannot edit') })
		expect(addBorrow('export async function main() {}\n', 'commands', '/y')).toEqual({ error: expect.stringContaining('no container parameter') })
	})

	it('reads arrow mains and return types', () => {
		const a = findUserMain('export const main = async (c: any) => {\n  x()\n}\n')
		expect(a && 'param' in a && a.param).toBe('c')
		const b = findUserMain('export async function main(container: { x: (a: number) => void }): Promise<void> {\n}\n')
		expect(b && 'param' in b && b.param).toBe('container')
	})

	it('parses the user\'s own discover and usePlugin calls too', () => {
		const text = `export async function main(container) {\n  await container.helpers.discover('features', { directory: '/z/features' })\n  await container.helpers.usePlugin('agentic-loop')\n}\n`
		expect(parseCliFile(text).calls).toEqual([
			{ kind: 'discover', type: 'features', directory: '/z/features', managed: false },
			{ kind: 'usePlugin', name: 'agentic-loop', managed: false },
		])
	})
})

describe('.env LUCA_PLUGINS line', () => {
	it('changes exactly one line', () => {
		const env = 'A=1\nLUCA_PLUGINS=one\nB=2\n'
		expect(envPlugins(env)).toEqual(['one'])
		expect(setEnvPlugins(env, ['one', 'two'])).toBe('A=1\nLUCA_PLUGINS=one,two\nB=2\n')
		expect(setEnvPlugins(env, [])).toBe('A=1\nB=2\n')
		expect(setEnvPlugins('A=1', ['x'])).toBe('A=1\nLUCA_PLUGINS=x\n')
		expect(setEnvPlugins(null, ['x'])).toBe('LUCA_PLUGINS=x\n')
		expect(envPlugins('A=1\n')).toBeNull()
		expect(envPlugins('LUCA_PLUGINS="a, b"\n')).toEqual(['a', 'b'])
	})
})

describe('imports', () => {
	it('finds import specifiers', () => {
		const text = `import { z } from 'zod'\nimport x from './x'\nimport './side.js'\nexport * from "../y"\nconst q = await import('./lazy')\nconst r = require('./req')\n`
		expect(importSpecifiers(text)).toEqual(['zod', './x', './side.js', '../y', './lazy', './req'])
	})
})

// --- through a real host on scratch projects ---

// realpath: macOS tmpdir is /var/…, a link to /private/var/…, and the host reports real paths.
const base = realpathSync(process.env.WORKBENCH_TEST_TMP || tmpdir())

function scratch(prefix: string): string {
	const dir = mkdtempSync(join(base, prefix))
	tempDirs.push(dir)
	return dir
}

const feature = (name: string, extra = '') => `import { z } from 'zod'
import { Feature } from 'luca'
${extra}
/** ${name} for the borrow tests. */
export class ${name[0]!.toUpperCase() + name.slice(1)} extends Feature<any, any> {
  static override shortcut = 'features.${name}' as const
  static { Feature.register(this, '${name}') }
  hello() { return '${name}' }
}
export default ${name[0]!.toUpperCase() + name.slice(1)}
`

function makeSource(): string {
	const dir = scratch('wb-borrow-a-')
	writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'borrow-a' }))
	mkdirSync(join(dir, 'features', 'lib'), { recursive: true })
	writeFileSync(join(dir, 'features', 'lib', 'shout.ts'), `export const shout = (s: string) => s.toUpperCase()\n`)
	writeFileSync(join(dir, 'features', 'greeter.ts'), feature('greeter', `import { shout } from './lib/shout'\nimport leftPad from 'left-pad-not-installed'`))
	mkdirSync(join(dir, 'commands'), { recursive: true })
	writeFileSync(join(dir, 'commands', 'wave.ts'), `import { z } from 'zod'\nexport const description = 'Wave from A'\nexport const argsSchema = z.object({})\nexport default async function wave() { console.log('wave from A') }\n`)
	writeFileSync(join(dir, 'luca.plugin.ts'), `export async function attach() {}\n`)
	return dir
}

function makeTarget(): string {
	const dir = scratch('wb-borrow-b-')
	writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'borrow-b' }))
	mkdirSync(join(dir, 'features'), { recursive: true })
	writeFileSync(join(dir, 'features', 'local.ts'), feature('local'))
	writeFileSync(join(dir, '.env'), 'FOO=1\n# a comment\nBAR=2\n')
	writeFileSync(join(dir, 'luca.cli.ts'), `export async function main(container: any) {\n  container.state.set('mine', true)\n}\n`)
	return dir
}

function treeHash(dir: string): string {
	const h = createHash('sha256')
	const walk = (d: string) => {
		for (const name of readdirSync(d).sort()) {
			const p = join(d, name)
			const st = lstatSync(p)
			h.update(p.slice(dir.length)).update('\0')
			if (st.isDirectory()) walk(p)
			else h.update(readFileSync(p))
		}
	}
	walk(dir)
	return h.digest('hex')
}

/** The test's env, without a LUCA_PLUGINS from the shell: Bun reads it from .env only when it is unset. */
function childEnv(extra: Record<string, string>): Record<string, string> {
	const e: Record<string, string> = { ...(process.env as any), ...extra }
	delete e.LUCA_PLUGINS
	return e
}

type Proc = ReturnType<typeof Bun.spawn>
type Host = { proc: Proc; base: string; token: string }

async function startHost(cwd: string, env: Record<string, string>): Promise<Host> {
	const proc = Bun.spawn(['bun', 'run', CLI, 'workbench'], { cwd, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: childEnv(env) })
	const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
	let buf = ''
	const deadline = Date.now() + 60000
	while (!buf.includes('\n') && Date.now() < deadline) {
		const r = await reader.read()
		if (r.done) break
		buf += new TextDecoder().decode(r.value)
	}
	reader.releaseLock()
	const info = JSON.parse(buf.split('\n')[0]!)
	return { proc, base: `http://127.0.0.1:${info.port}`, token: info.token }
}

async function stopHost(h?: Host) {
	if (!h) return
	try { h.proc.kill() } catch {}
	await h.proc.exited.catch(() => {})
}

let A: string, B: string, plugins: string, trash: string, aHash: string
let a: Host | undefined, b: Host | undefined
let env: Record<string, string>

const call = async (h: Host, method: string, path: string, body?: any) => {
	const r = await fetch(h.base + path, { method, headers: { Authorization: `Bearer ${h.token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
	return { status: r.status, json: (await r.json()) as any }
}

function runLuca(cwd: string, args: string[]) {
	const r = Bun.spawnSync(['bun', 'run', CLI, ...args], { cwd, env: childEnv(env), stdout: 'pipe', stderr: 'pipe' })
	return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
}

beforeAll(async () => {
	A = makeSource()
	B = makeTarget()
	plugins = scratch('wb-plugins-')
	// An installed plugin with one feature, the way ~/.luca/plugins holds them.
	const pluginSrc = scratch('wb-plugin-src-')
	mkdirSync(join(pluginSrc, 'features'), { recursive: true })
	writeFileSync(join(pluginSrc, 'features', 'plugged.ts'), feature('plugged'))
	writeFileSync(join(pluginSrc, 'luca.plugin.ts'), `export async function attach() {}\n`)
	symlinkSync(pluginSrc, join(plugins, 'plugged'))
	trash = scratch('wb-trash-')
	env = { LUCA_WORKBENCH_PLUGINS_DIR: plugins, LUCA_WORKBENCH_TRASH_DIR: trash }
	aHash = treeHash(A)
	;[a, b] = await Promise.all([startHost(A, env), startHost(B, env)])
}, 120000)

afterAll(async () => {
	await Promise.all([stopHost(a), stopHost(b)])
	for (const d of tempDirs) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
})

describe('origins', () => {
	it('registry cards and the helper view say where a helper comes from', async () => {
		const { json } = await call(a!, 'GET', '/registries')
		const features = json.stacks.find((s: any) => s.id === 'features')
		const greeter = features.cards.find((c: any) => c.title === 'greeter')
		expect(greeter.origin).toMatchObject({ kind: 'own', tag: 'own', file: join(A, 'features', 'greeter.ts'), dir: join(A, 'features'), root: A })
		expect(features.cards.find((c: any) => c.title === 'fs').origin.kind).toBe('builtin')
		const helper = await call(a!, 'GET', '/helper/features/greeter')
		expect(helper.json.origin.kind).toBe('own')
		const cmd = await call(a!, 'GET', '/command/wave')
		expect(cmd.json.origin.file).toBe(join(A, 'commands', 'wave.ts'))
	})
})

const borrow = (body: any) => call(b!, 'POST', '/borrow', body)
const plugin = (body: any) => call(b!, 'POST', '/plugins', body)
const restartB = async () => { await stopHost(b); b = await startHost(B, env) }

describe('hard copy', () => {
	it('copies the file and its relative imports at once, and says what is missing', async () => {
		const { status, json } = await borrow({ op: 'copy', registry: 'features', id: 'greeter', file: join(A, 'features', 'greeter.ts'), root: A })
		expect(status).toBe(200)
		expect(json).toMatchObject({ ok: true, op: 'copy', restart: true })
		expect(json.written.length).toBe(2)
		expect(json.text).toContain('Copied features.greeter')
		expect(json.text).toContain('left-pad-not-installed')
		expect(readFileSync(join(B, 'features', 'greeter.ts'), 'utf8')).toBe(readFileSync(join(A, 'features', 'greeter.ts'), 'utf8'))
		expect(existsSync(join(B, 'features', 'lib', 'shout.ts'))).toBe(true)
		expect(treeHash(A)).toBe(aHash)

		const described = runLuca(B, ['describe', 'greeter'])
		expect(described.code).toBe(0)
		expect(described.out).toContain('greeter')
	}, 60000)

	it('asks one question before it replaces a different file, and replaces it on a yes', async () => {
		writeFileSync(join(A, 'features', 'local.ts'), feature('local', '// A\'s version'))
		const req = { op: 'copy', registry: 'features', id: 'local', file: join(A, 'features', 'local.ts'), root: A }
		const before = readFileSync(join(B, 'features', 'local.ts'), 'utf8')
		const { status, json } = await borrow(req)
		expect(status).toBe(200)
		expect(json).toEqual({ ok: false, op: 'copy', question: `Replace features/local.ts in ${basename(B)}? The version there is different.` })
		// A yes to some other file is not a yes to this one.
		expect((await borrow({ ...req, overwrite: [join(B, 'features', 'other.ts')] })).json.ok).toBe(false)
		expect(readFileSync(join(B, 'features', 'local.ts'), 'utf8')).toBe(before)

		expect((await borrow({ ...req, overwrite: [join(B, 'features', 'local.ts')] })).json.ok).toBe(true)
		expect(readFileSync(join(B, 'features', 'local.ts'), 'utf8')).toContain('// A\'s version')
		writeFileSync(join(B, 'features', 'local.ts'), before)
		expect((await borrow({ ...req, overwrite: true })).json.ok).toBe(true)
		writeFileSync(join(B, 'features', 'local.ts'), before)
		rmSync(join(A, 'features', 'local.ts'))
		aHash = treeHash(A)
	})

	it('a built-in name is refused', async () => {
		const { status, json } = await borrow({ op: 'copy', registry: 'features', id: 'fs', file: join(A, 'features', 'greeter.ts'), root: A, overwrite: true })
		expect(status).toBe(409)
		expect(json.error).toContain('built into Luca')
	})
})

describe('borrow through luca.cli.ts', () => {
	it('adds a marked block; the command runs in B; removing takes only the block out', async () => {
		const userCli = readFileSync(join(B, 'luca.cli.ts'), 'utf8')
		const req = { op: 'borrow', registry: 'commands', dir: join(A, 'commands') }
		const { json } = await borrow(req)
		expect(json.ok).toBe(true)
		expect(json.text).toContain('Borrowed every command')
		expect(json.text).toContain('(wave)')

		const ran = runLuca(B, ['wave'])
		expect(ran.out).toContain('wave from A')
		expect(treeHash(A)).toBe(aHash)

		// A fresh host shows it as borrowed, and lists the block.
		await restartB()
		const { json: stacks } = await call(b!, 'GET', '/registries')
		const wave = stacks.stacks.find((s: any) => s.id === 'commands').cards.find((c: any) => c.title === 'wave')
		expect(wave.origin.kind).toBe('borrowed')
		expect(wave.origin.tag).toContain('borrowed · ')
		const { json: pv } = await call(b!, 'GET', '/plugins')
		expect(pv.borrowed).toEqual([expect.objectContaining({ type: 'commands', directory: join(A, 'commands'), helpers: ['wave'] })])

		expect((await borrow({ ...req, overwrite: true })).json.error).toContain('borrowed already')
		expect((await borrow({ op: 'unborrow', id: pv.borrowed[0].id })).json.ok).toBe(true)
		expect(readFileSync(join(B, 'luca.cli.ts'), 'utf8')).toBe(userCli)
	}, 90000)

	it('refuses endpoints and a folder inside the project', async () => {
		expect((await borrow({ op: 'borrow', registry: 'endpoints', dir: join(A, 'commands') })).json.error).toContain('Hard copy')
		expect((await borrow({ op: 'borrow', registry: 'features', dir: join(B, 'features') })).json.error).toContain('inside this project')
	})
})

describe('plugins', () => {
	const row = async () => (await call(b!, 'GET', '/plugins')).json.plugins.find((x: any) => x.name === 'plugged')
	const envText = () => readFileSync(join(B, '.env'), 'utf8')
	const ymlText = () => readFileSync(join(B, 'luca.yml'), 'utf8')

	it('lists installed plugins and what they add', async () => {
		const { json } = await call(b!, 'GET', '/plugins')
		expect(json.pluginsDirIsDefault).toBe(false)
		const p = json.plugins.find((x: any) => x.name === 'plugged')
		expect(p).toMatchObject({ link: true, on: false, source: null, entry: 'luca.plugin.ts', entryValue: join(plugins, 'plugged') })
		expect(p.adds).toEqual([{ type: 'features', names: ['plugged'] }])
	})

	it('on writes luca.yml and leaves .env alone; the project loads it', async () => {
		const envBefore = envText()
		writeFileSync(join(B, 'luca.yml'), '# ours\nname: borrow-b\n')
		const { json } = await plugin({ op: 'on', name: 'plugged' })
		expect(json).toMatchObject({ ok: true, text: 'plugged is on, saved to luca.yml' })
		expect(ymlText()).toBe(`# ours\nname: borrow-b\nplugins:\n  - ${join(plugins, 'plugged')}\n`)
		expect(envText()).toBe(envBefore)
		expect((await plugin({ op: 'on', name: 'plugged' })).json.error).toContain('on already')
		expect(runLuca(B, ['describe', 'plugged']).code).toBe(0)

		await restartB()
		const { json: stacks } = await call(b!, 'GET', '/registries')
		const plugged = stacks.stacks.find((s: any) => s.id === 'features').cards.find((c: any) => c.title === 'plugged')
		expect(plugged.origin).toMatchObject({ kind: 'plugin', plugin: 'plugged' })
		expect(await row()).toMatchObject({ on: true, loaded: true, source: 'luca.yml' })
	}, 90000)

	it('private moves it to .env and out of the committed file, shared moves it back', async () => {
		const envBefore = envText()
		expect((await plugin({ op: 'private', name: 'plugged' })).json.text).toBe('plugged is on, saved to .env, which is not committed')
		expect(ymlText()).toBe('# ours\nname: borrow-b\nplugins: []\n')
		expect(envText()).toBe(envBefore + `LUCA_PLUGINS=${join(plugins, 'plugged')}\n`)
		expect(await row()).toMatchObject({ on: true, source: '.env' })
		expect((await plugin({ op: 'private', name: 'plugged' })).json.error).toContain('in .env already')
		await plugin({ op: 'shared', name: 'plugged' })
		expect(envText()).toBe(envBefore)
		expect(await row()).toMatchObject({ on: true, source: 'luca.yml' })
	})

	it('off takes it out of every file that lists it', async () => {
		const envBefore = envText()
		writeFileSync(join(B, '.env'), envBefore + `LUCA_PLUGINS=${join(plugins, 'plugged')}\n`)
		expect((await plugin({ op: 'off', name: 'plugged' })).json.text).toBe('plugged is off, saved to luca.yml and .env')
		expect(envText()).toBe(envBefore)
		expect(ymlText()).toBe('# ours\nname: borrow-b\nplugins: []\n')
		expect((await plugin({ op: 'off', name: 'plugged' })).json.error).toContain('is not on')
	})

	it('does not touch a luca.yml that does not parse, and says so', async () => {
		writeFileSync(join(B, 'luca.yml'), 'name: [x\n')
		const { status, json } = await plugin({ op: 'on', name: 'plugged' })
		expect([status, ymlText()]).toEqual([409, 'name: [x\n'])
		expect(json.error).toContain('does not parse')
		expect((await call(b!, 'GET', '/plugins')).json.problem).toContain('does not parse')
		rmSync(join(B, 'luca.yml'))
	})

	it('links a folder with luca.plugin.ts, and refuses one without', async () => {
		expect((await plugin({ op: 'link', folder: B })).json.error).toContain('no luca.plugin.ts')
		expect((await plugin({ op: 'link', folder: A, name: 'borrow-a' })).json.ok).toBe(true)
		expect(lstatSync(join(plugins, 'borrow-a')).isSymbolicLink()).toBe(true)
		expect((await plugin({ op: 'link', folder: A, name: 'borrow-a' })).json.error).toContain('Linked already')
		expect(treeHash(A)).toBe(aHash)
	})
})

describe('removing one of the project\'s own helpers', () => {
	it('puts only that file in the Trash, and names what still imports it', async () => {
		const file = join(B, 'features', 'local.ts')
		const text = readFileSync(file, 'utf8')
		mkdirSync(join(B, 'commands'), { recursive: true })
		const user = join(B, 'commands', 'uses-local.ts')
		writeFileSync(user, `import '../features/local'\nexport default async function usesLocal() {}\n`)
		const others = treeHash(join(B, 'commands')) + readFileSync(join(B, 'features', 'greeter.ts'), 'utf8')

		const { json } = await borrow({ op: 'remove', registry: 'features', id: 'local' })
		expect(json).toMatchObject({ ok: true, op: 'remove', restart: true })
		expect(json.text).toContain('features/local.ts is in the Trash')
		expect(json.text).toContain('commands/uses-local.ts imports it')
		expect(existsSync(file)).toBe(false)
		const trashed = readdirSync(trash)
		expect(trashed.length).toBe(1)
		expect(readFileSync(join(trash, trashed[0]!), 'utf8')).toBe(text)
		expect(treeHash(join(B, 'commands')) + readFileSync(join(B, 'features', 'greeter.ts'), 'utf8')).toBe(others)
		expect(treeHash(A)).toBe(aHash)
		rmSync(user)

		expect((await borrow({ op: 'remove', registry: 'features', id: 'local' })).json.error).toContain('gone already')
	})

	it('refuses a helper that is not this project\'s own file', async () => {
		const refused = async (registry: string, id: string, more = {}) => (await borrow({ op: 'remove', registry, id, ...more })).json.error
		expect(await refused('features', 'fs')).toContain('built into Luca')
		expect(await refused('features', 'noSuchThing')).toContain('has no features.noSuchThing')
		// This host started while the plugin was on.
		expect(await refused('features', 'plugged')).toContain('Turn the plugin off')
		// A request cannot name a path: only the host's own index picks the file.
		expect(await refused('features', 'fs', { file: join(A, 'features', 'greeter.ts'), root: A })).toContain('built into Luca')
		expect(treeHash(A)).toBe(aHash)
	})
})
