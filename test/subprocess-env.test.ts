import { afterAll, describe, expect, it } from 'bun:test'
import { readFileSync } from 'fs'
import { NodeContainer } from '../src/node/container'
import { subprocessEnv } from '../src/node/subprocess-env'

const pid = String(process.pid)
const show = 'echo "[$LUCA_SUBPROCESS]"'

describe('LUCA_SUBPROCESS', () => {
	const container = new NodeContainer()
	const proc = container.feature('proc')

	it('is set by every way proc starts a process', async () => {
		expect(proc.execSync(show)).toBe(`[${pid}]`)
		expect((await proc.tryExec(show)).stdout.trim()).toBe(`[${pid}]`)
		expect((await proc.spawnAndCapture('/bin/sh', ['-c', show])).stdout.trim()).toBe(`[${pid}]`)
		const child = proc.spawn('/bin/sh', ['-c', show])
		expect((await new Response(child.stdout as any).text()).trim()).toBe(`[${pid}]`)
	})

	it('survives a caller that passes its own env', async () => {
		expect(proc.execSync(show, { env: { PATH: process.env.PATH } })).toBe(`[${pid}]`)
		const stale = { LUCA_SUBPROCESS: '1' }
		expect((await proc.tryExec(show, { environment: stale })).stdout.trim()).toBe(`[${pid}]`)
	})

	it('keeps execSync env as a replacement, not a merge', () => {
		expect(proc.execSync('echo "[$HOME]"', { env: { PATH: process.env.PATH } })).toBe('[]')
	})

	it('is set by processManager', async () => {
		const handle = container.feature('processManager').spawn('/bin/sh', ['-c', show])
		let out = ''
		handle.events.on('stdout', (text: string) => { out += text })
		await new Promise<void>((resolve) => handle.events.on('exit', () => resolve()))
		expect(out.trim()).toBe(`[${pid}]`)
	})

	it('names the nearest luca, and is not written to this process', () => {
		const before = process.env.LUCA_SUBPROCESS
		expect(subprocessEnv({}, { LUCA_SUBPROCESS: '1' }).LUCA_SUBPROCESS).toBe(pid)
		expect(process.env.LUCA_SUBPROCESS).toBe(before as any)
	})

	it('can be used with a raw spawn', () => {
		expect(proc.subprocessEnv({ A: 'b' })).toMatchObject({ A: 'b', LUCA_SUBPROCESS: pid })
	})
})

const tmux = new NodeContainer().feature('tmux', { enable: true })
describe.skipIf(!tmux.available)('LUCA_SUBPROCESS in tmux', () => {
	const name = `luca-env-${process.pid}`
	afterAll(async () => { await tmux.run(['kill-session', '-t', name]) })

	it('reaches panes, but not the tmux server', async () => {
		await tmux.run(['new-session', '-d', '-s', name, 'sleep 30'])
		expect((await tmux.run(['show-environment', '-t', name, 'LUCA_SUBPROCESS'])).stdout.trim()).toBe(`LUCA_SUBPROCESS=${pid}`)
		expect((await tmux.run(['show-environment', '-g'])).stdout).not.toContain(`LUCA_SUBPROCESS=${pid}`)
	})
})

describe('spawn call sites', () => {
	// Skip comments and method declarations; every other call must set the marker.
	const starts = /(?<![.\w])(?:Bun\.(?:spawn|spawnSync)|asyncProc\.spawn|nodeSpawn|(?:spawn|spawnSync|execFile|execFileSync|execFileAsync|execSync)|new StdioClientTransport)\(|Bun\.\$`/
	const method = /^\s*(?:async |private |override |public )*(?:spawn|spawnSync|execSync)\([^)]*(?:[:=?].*\{|\{)\s*$/

	it('all set the marker', async () => {
		const bare: string[] = []
		for (const dir of ['src', 'commands']) {
			for await (const file of new Bun.Glob('**/*.ts').scan({ cwd: `${import.meta.dir}/../${dir}` })) {
				if (file.includes('generated')) continue
				const lines = readFileSync(`${import.meta.dir}/../${dir}/${file}`, 'utf8').split('\n')
				lines.forEach((line, i) => {
					if (/^\s*(\*|\/\/|\/\*)/.test(line) || method.test(line) || !starts.test(line)) return
					const call = lines.slice(i, i + 14).join('\n')
					if (!/subprocessEnv\(|tmuxClientEnv\(|LUCA_SUBPROCESS/.test(call)) bare.push(`${dir}/${file}:${i + 1} ${line.trim()}`)
				})
			}
		}
		expect(bare).toEqual([])
	})
})
