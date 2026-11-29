import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { spawn } from 'child_process'
import { realpathSync } from 'fs'
import { AGIContainer } from '../src/agi/container.server'

/**
 * The first isolated assistant of a process. Each case runs in a process of
 * its own (`bun <script>`), so no earlier spawn can hide a fault that only
 * the first child shows.
 *
 * The fault this guards: bun runs queued microtasks inside the first
 * child_process.spawn() that opens extra pipes. An ask() made right after
 * create() waited in such a microtask, got into _ensureChild() while the
 * first call was still inside spawn(), and started a second child. The proxy
 * then listened to one child and waited for the other until the spawn timeout.
 */
const CLI_TS = `
export async function main(container) {
	container.feature('modelProviders').registerTransport('openai-chat-completions', {
		apiMode: 'openai-chat-completions',
		async *stream(request) {
			const users = request.messages.filter((m) => m.role === 'user')
			yield { type: 'chunk', text: 'echo: ' + String(users[users.length - 1]?.content ?? '') + ' [users=' + users.length + ']' }
			yield { type: 'response', response: { content: '', toolCalls: [] } }
		},
	})
}
`

const CHILD_ENV = {
	LUCA_DEFAULT_PROVIDER: 'openai',
	OPENAI_API_KEY: 'test-key',
	LUCA_COMMAND_DISCOVERY: 'no-home',
	LUCA_PLUGINS: '',
}

const repo = new AGIContainer().paths.resolve(import.meta.dir, '..')

/** create(), then ask() in the same tick: the session-mode assistant is the first and only child. */
const DIRECT_TS = `
import { AGIContainer } from ${JSON.stringify(`${repo}/src/agi/container.server`)}
const container = new AGIContainer({ cwd: process.argv[2] })
const manager = container.feature('assistantsManager')
await manager.discover()
const assistant = manager.create('tester', { isolation: 'process', model: 'gpt-5', historyMode: 'session', env: ${JSON.stringify(CHILD_ENV)}, forwardOutput: false, spawnTimeoutMs: 20000 })
const spawns = []
assistant.on('processSpawn', ({ pid }) => spawns.push(pid))
assistant.intercept('beforeToolCall', async (_ctx, next) => { await next() })
let out
try {
	const answer = await assistant.ask('first')
	const threadId = assistant.currentThreadId
	out = { answer, spawns: spawns.length, thread: !!threadId }
	if (threadId) await container.feature('conversationHistory').deleteThread(threadId).catch(() => 0)
} catch (err) {
	out = { error: err.message, spawns: spawns.length }
}
await assistant.stop().catch(() => {})
for (const pid of spawns) { try { process.kill(pid, 'SIGKILL') } catch {} }
console.log('RESULT ' + JSON.stringify(out))
process.exit(0)
`

/** A chat server's first session: init, then the first turn. */
const CHAT_TS = `
import { AGIContainer } from ${JSON.stringify(`${repo}/src/agi/container.server`)}
const container = new AGIContainer({ cwd: process.argv[2] })
await container.feature('assistantsManager').discover()
const port = await container.feature('networking').findOpenPort(5170)
const chat = container.server('chatService', {
	port,
	defaultAssistant: 'tester',
	isolation: 'process',
	assistantOptions: { model: 'gpt-5' },
	isolationOptions: { env: ${JSON.stringify(CHILD_ENV)}, forwardOutput: false, spawnTimeoutMs: 20000 },
})
const spawns = []
chat.on('sessionCreated', (session) => {
	session.assistant.on('processSpawn', ({ pid }) => spawns.push(pid))
	if (session.assistant.pid) spawns.push(session.assistant.pid)
})
await chat.start()
const client = container.client('chatServiceClient', { baseURL: 'http://localhost:' + chat.port, assistant: 'tester', reconnect: false })
let out
try {
	await client.connect()
	const answer = await client.ask('hello')
	out = { answer, spawns: new Set(spawns).size, remote: chat.sessions.get(client.sessionId).assistant.isRemote === true }
} catch (err) {
	out = { error: err.message, spawns: new Set(spawns).size }
}
for (const session of [...chat.sessions.values()]) await chat.deleteThread(session.id, session.assistantName).catch(() => {})
await client.disconnect().catch(() => {})
await chat.stop().catch(() => {})
for (const pid of spawns) { try { process.kill(pid, 'SIGKILL') } catch {} }
console.log('RESULT ' + JSON.stringify(out))
process.exit(0)
`

let projectDir: string
let fs: any
const started: Array<ReturnType<typeof spawn>> = []

/** Run one script in a new process and return what it printed as its result. */
function runFresh(file: string): Promise<any> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [file, projectDir], { cwd: repo, env: { ...process.env, ...CHILD_ENV }, stdio: ['ignore', 'pipe', 'pipe'] })
		started.push(child)
		let output = ''
		child.stdout!.on('data', (chunk) => { output += chunk })
		child.stderr!.on('data', (chunk) => { output += chunk })
		child.once('error', reject)
		child.once('exit', () => {
			const line = output.split('\n').find((text) => text.startsWith('RESULT '))
			if (!line) reject(new Error(`The script printed no result:\n${output}`))
			else resolve(JSON.parse(line.slice('RESULT '.length)))
		})
	})
}

beforeAll(() => {
	const boot = new AGIContainer()
	fs = boot.feature('fs')
	projectDir = boot.paths.resolve(boot.feature('os').tmpdir, `luca-first-child-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
	fs.ensureFolder(boot.paths.resolve(projectDir, 'assistants', 'tester'))
	projectDir = realpathSync(projectDir)
	fs.writeFile(boot.paths.resolve(projectDir, 'luca.cli.ts'), CLI_TS)
	fs.writeFile(boot.paths.resolve(projectDir, 'assistants', 'tester', 'CORE.md'), 'You are a test assistant.\n')
	fs.writeFile(boot.paths.resolve(projectDir, 'direct.ts'), DIRECT_TS)
	fs.writeFile(boot.paths.resolve(projectDir, 'chat.ts'), CHAT_TS)
})

afterAll(() => {
	for (const child of started) { try { child.kill('SIGKILL') } catch {} }
	try { fs.rmdirSync?.(projectDir) } catch {}
})

describe('the first isolated assistant of a process', () => {
	it('answers an ask() made right after create(), from one child', async () => {
		expect(await runFresh(`${projectDir}/direct.ts`)).toEqual({ answer: 'echo: first [users=1]', spawns: 1, thread: true })
	}, 60_000)

	it('passes under the test runner, where the fault was seen', async () => {
		// Under `bun test` the first spawn of a process ran the waiting ask()
		// inside spawn(). A plain script does not do that, so this case runs
		// the one test of the other file that makes its assistant the first child.
		const child = spawn(process.execPath, ['test', 'test/remote-assistant.test.ts', '-t', 'resumes its persisted thread'], { cwd: repo, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })
		started.push(child)
		let output = ''
		child.stdout!.on('data', (chunk) => { output += chunk })
		child.stderr!.on('data', (chunk) => { output += chunk })
		const code = await new Promise((resolve) => child.once('exit', resolve))
		expect(output).toContain(' 1 pass')
		expect(output).toContain(' 0 fail')
		expect(code).toBe(0)
	}, 90_000)

	it('serves the first session and the first turn of a chat server', async () => {
		expect(await runFresh(`${projectDir}/chat.ts`)).toEqual({ answer: 'echo: hello [users=1]', spawns: 1, remote: true })
	}, 60_000)
})
