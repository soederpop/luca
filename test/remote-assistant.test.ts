import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { z } from 'zod'
import { realpathSync, symlinkSync, unlinkSync } from 'fs'
import { AGIContainer } from '../src/agi/container.server'
import { RemoteAssistant, AssistantProcessHangError, AssistantProcessExitError, assistantHostLauncher } from '../src/agi/lib/remote-assistant'
import { findUnserializable, encodeWire, LineDecoder } from '../src/agi/lib/assistant-wire'

/**
 * Each isolated assistant is a real child process: `bun src/cli/cli.ts
 * assistant-host` with cwd set to a temp project. That project's luca.cli.ts
 * registers a fake model transport, so the child answers without a network.
 *
 * The fake model: "use <tool> [json args]" calls that tool, then answers
 * "tool said <result>". "slow" streams one chunk and then waits. "show system"
 * answers with the system prompt. Anything else is echoed with the number of
 * user messages in history.
 */
const CLI_TS = `
export async function main(container) {
	const providers = container.feature('modelProviders')
	let calls = 0
	providers.registerTransport('openai-chat-completions', {
		apiMode: 'openai-chat-completions',
		async *stream(request) {
			calls++
			const messages = request.messages
			const last = messages[messages.length - 1]
			const users = messages.filter((m) => m.role === 'user')
			const userText = String(users[users.length - 1]?.content ?? '')
			const wanted = userText.match(/use (\\w+)(?: (\\{.*\\}))?/)
			if (last.role === 'user' && wanted) {
				yield { type: 'response', response: { content: '', toolCalls: [{ id: 'call_' + calls, name: wanted[1], rawArguments: wanted[2] || '{"q":"hi"}' }] } }
				return
			}
			if (last.role === 'tool') {
				yield { type: 'chunk', text: 'tool said ' + last.content }
				yield { type: 'response', response: { content: '', toolCalls: [] } }
				return
			}
			if (userText.includes('show system')) {
				yield { type: 'chunk', text: String(messages[0]?.content ?? '') }
				yield { type: 'response', response: { content: '', toolCalls: [] } }
				return
			}
			if (userText.includes('slow')) {
				yield { type: 'chunk', text: 'starting ' }
				await new Promise((r) => setTimeout(r, 8000))
			}
			yield { type: 'chunk', text: 'echo: ' }
			yield { type: 'chunk', text: userText }
			yield { type: 'chunk', text: ' [users=' + users.length + ']' }
			yield { type: 'response', response: { content: '', toolCalls: [] } }
		},
	})
}
`

const TOOLS_TS = `
import { z } from 'zod'

export const schemas = {
	childEcho: z.object({ q: z.string() }).describe('Echo from inside the child process'),
	blockFor: z.object({ ms: z.number() }).describe('Block the event loop with a busy loop'),
}

export function childEcho({ q }) {
	console.log('childEcho printing to stdout, which must not break the protocol')
	return 'child:' + q + ':' + process.pid
}

export function blockFor({ ms }) {
	const end = Date.now() + ms
	while (Date.now() < end) {}
	return 'unblocked'
}
`

const MODULE_TOOL_TS = `
import { z } from 'zod'
export const schemas = { moduleTool: z.object({ q: z.string() }).describe('Loaded by module path in the child') }
export function moduleTool({ q }) { return 'module:' + q + ':' + process.pid }
`

const CHILD_ENV = {
	LUCA_DEFAULT_PROVIDER: 'openai',
	OPENAI_API_KEY: 'test-key',
	LUCA_COMMAND_DISCOVERY: 'no-home',
	LUCA_PLUGINS: '',
}

let container: any
let manager: any
let projectDir: string
let moduleToolPath: string
let shared: RemoteAssistant
const created: RemoteAssistant[] = []

function alive(pid: number | undefined): boolean {
	if (!pid) return false
	try { process.kill(pid, 0); return true } catch { return false }
}

async function until(check: () => boolean, ms = 5000) {
	const deadline = Date.now() + ms
	while (!check()) {
		if (Date.now() > deadline) throw new Error('condition was not met in time')
		await new Promise((r) => setTimeout(r, 20))
	}
}

function create(options: Record<string, any> = {}, from = manager): RemoteAssistant {
	const assistant = from.create('tester', { isolation: 'process', model: 'gpt-5', env: CHILD_ENV, forwardOutput: false, ...options }) as RemoteAssistant
	created.push(assistant)
	return assistant
}

beforeAll(async () => {
	const boot = new AGIContainer()
	const fs = boot.feature('fs')
	projectDir = boot.paths.resolve(boot.feature('os').tmpdir, `luca-remote-assistant-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
	fs.ensureFolder(boot.paths.resolve(projectDir, 'assistants', 'tester'))
	fs.writeFile(boot.paths.resolve(projectDir, 'luca.cli.ts'), CLI_TS)
	fs.writeFile(boot.paths.resolve(projectDir, 'assistants', 'tester', 'CORE.md'), 'You are a test assistant.\n')
	fs.writeFile(boot.paths.resolve(projectDir, 'assistants', 'tester', 'tools.ts'), TOOLS_TS)
	moduleToolPath = boot.paths.resolve(projectDir, 'module-tool.ts')
	fs.writeFile(moduleToolPath, MODULE_TOOL_TS)

	container = new AGIContainer({ cwd: projectDir })
	manager = container.feature('assistantsManager')
	await manager.discover()
	shared = create()
})

afterAll(async () => {
	const pids = created.map((assistant) => assistant.pid)
	await Promise.all(created.map((assistant) => assistant.stop().catch(() => {})))
	for (const pid of pids) if (pid && alive(pid)) process.kill(pid, 'SIGKILL')
	try { container.feature('fs').rmdirSync?.(projectDir) } catch {}
})

describe('wire helpers', () => {
	it('names the option that cannot cross the process boundary', () => {
		expect(findUnserializable({ a: 1, b: { c: [1, () => {}] } })).toEqual({ path: 'b.c[1]', kind: 'a function' })
		expect(findUnserializable({ when: new Date() })?.kind).toContain('Date')
		expect(findUnserializable({ a: 'x', b: [1, { c: null }] })).toBeNull()
	})

	it('frames messages as lines across chunk boundaries and survives cycles and errors', () => {
		const cyclic: any = { name: 'loop' }
		cyclic.self = cyclic
		const line = encodeWire({ event: 'toolError', args: ['t', new Error('boom'), cyclic] })
		const decoder = new LineDecoder()
		const bytes = new TextEncoder().encode(line + line)
		const lines = [...decoder.push(bytes.slice(0, 7)), ...decoder.push(bytes.slice(7))]
		expect(lines).toHaveLength(2)
		const parsed = JSON.parse(lines[0]!)
		expect(parsed.args[1].$error.message).toBe('boom')
		expect(parsed.args[2].self).toBe('[Circular]')
	})

	it('starts the child with this repo cli.ts when the parent is not the luca CLI', () => {
		const launcher = assistantHostLauncher(container)
		expect(launcher[0]).toBe(process.execPath)
		expect(launcher[1]).toMatch(/src[\\/]cli[\\/]cli\.ts$/)
	})
})

describe('RemoteAssistant', () => {
	it('throws a clear error when a create() option is a function', () => {
		expect(() => manager.create('tester', { isolation: 'process', config: { onDone() {} } }))
			.toThrow(/option "config\.onDone" is a function/)
		expect(() => manager.create('nobody', { isolation: 'process' })).toThrow(/not found/)
	})

	it('ask() streams chunk events and returns the answer', async () => {
		const chunks: string[] = []
		const events: string[] = []
		const onChunk = (text: string) => chunks.push(text)
		const onAny = (event: string) => events.push(event)
		shared.on('chunk', onChunk)
		shared.on('*', onAny)

		const answer = await shared.ask('hello')

		shared.off('chunk', onChunk)
		shared.off('*', onAny)
		expect(answer).toBe('echo: hello [users=1]')
		expect(chunks.join('')).toBe(answer)
		expect(events).toContain('turnStart')
		expect(events).toContain('turnEnd')
		expect(events).toContain('started')
		expect(shared.isRemote).toBe(true)
		expect(shared.processState).toBe('ready')
		expect(shared.pid).toBeGreaterThan(0)
		expect(shared.pid).not.toBe(process.pid)
		expect(shared.isStarted).toBe(true)
		// Snapshot is current by the time ask() resolves
		expect(shared.messages.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant'])
		expect(shared.messages[2]!.content).toBe(answer)
		expect(shared.routing.model).toBe('gpt-5')
		expect(shared.conversation.state.get('tokenUsage')).toBeDefined()
		expect(shared.conversation.state.get('id')).toBeTruthy()
		expect(shared.failedTurn).toBeNull()
		expect(shared.steer('nothing is running')).toBe(false)
	}, 30_000)

	it('runs a parent-side tool in the parent and feeds the result to the model', async () => {
		const seen: any[] = []
		shared.addTool('parentTool', async (args: { q: string }) => {
			seen.push(args)
			return `parent:${args.q}:${process.pid}`
		}, z.object({ q: z.string() }).describe('Runs in the parent process'))

		const toolEvents: any[] = []
		const onCall = (name: string, args: any) => toolEvents.push(['call', name, args])
		const onResult = (name: string, result: any) => toolEvents.push(['result', name, result])
		shared.on('toolCall', onCall)
		shared.on('toolResult', onResult)

		const answer = await shared.ask('use parentTool')

		shared.off('toolCall', onCall)
		shared.off('toolResult', onResult)
		expect(seen).toEqual([{ q: 'hi' }])
		expect(answer).toBe(`tool said parent:hi:${process.pid}`)
		expect(toolEvents[0]).toEqual(['call', 'parentTool', { q: 'hi' }])
		expect(toolEvents[1]![0]).toBe('result')
		expect(shared.tools.parentTool!.description).toBe('Runs in the parent process')
		expect(shared.tools.parentTool!.parameters.required).toEqual(['q'])
		expect(shared.toolSources.parentTool).toBe('runtime')
	}, 30_000)

	it('runs a tools.ts tool in the child with no parent handler', async () => {
		const stdout: string[] = []
		const onStdout = (line: string) => stdout.push(line)
		shared.on('stdout', onStdout)
		const answer = await shared.ask('use childEcho')

		expect(answer).toBe(`tool said child:hi:${shared.pid}`)
		expect(Object.keys(shared.tools)).toEqual(expect.arrayContaining(['childEcho', 'blockFor', 'parentTool']))
		expect(shared.toolSources.childEcho).toBe('tools.ts')
		// The tool printed to stdout; the protocol did not notice. The answer
		// and the stdout pipe are separate channels, so the line can land after
		// the answer (it did on a loaded CI runner): wait for it, with a limit.
		const deadline = Date.now() + 3000
		while (!stdout.join('\n').includes('childEcho printing to stdout') && Date.now() < deadline) await Bun.sleep(20)
		shared.off('stdout', onStdout)
		expect(stdout.join('\n')).toContain('childEcho printing to stdout')
		// A child tool can also be called directly through the snapshot
		expect(await shared.tools.childEcho!.handler({ q: 'direct' })).toBe(`child:direct:${shared.pid}`)
	}, 30_000)

	it('loads a tool by module path in the child', async () => {
		shared.addTool('moduleTool', { module: moduleToolPath, export: 'moduleTool' })
		const answer = await shared.ask('use moduleTool')
		expect(answer).toBe(`tool said module:hi:${shared.pid}`)
		expect(shared.tools.moduleTool!.description).toBe('Loaded by module path in the child')
		shared.removeTool('moduleTool')
		await shared.sync()
		expect(shared.tools.moduleTool).toBeUndefined()
	}, 30_000)

	it('lets a parent beforeToolCall interceptor skip a tool call', async () => {
		const intercepted: string[] = []
		const guard = async (ctx: any, next: () => Promise<void>) => {
			intercepted.push(ctx.name)
			if (ctx.name === 'childEcho') {
				ctx.skip = true
				ctx.result = 'denied by the parent'
				return
			}
			await next()
		}
		shared.intercept('beforeToolCall', guard)
		expect(await shared.ask('use childEcho')).toBe('tool said denied by the parent')
		expect(await shared.ask('use parentTool')).toBe(`tool said parent:hi:${process.pid}`)
		expect(intercepted).toEqual(['childEcho', 'parentTool'])

		shared.interceptors.beforeToolCall.remove(guard)
		expect(await shared.ask('use childEcho')).toBe(`tool said child:hi:${shared.pid}`)
		expect(intercepted).toHaveLength(2)
	}, 30_000)

	it('refuses the tool call when the interceptor bridge fails', async () => {
		const broken = async () => { throw new Error('policy service is down') }
		shared.intercept('beforeToolCall', broken)
		const answer = await shared.ask('use childEcho')
		shared.interceptors.beforeToolCall.remove(broken)

		expect(answer).toContain('Tool call refused')
		expect(answer).toContain('policy service is down')
		expect(answer).not.toContain('child:hi')
	}, 30_000)

	it('refuses the tool call when the interceptor bridge times out', async () => {
		const assistant = create({ bridgeTimeoutMs: 300 })
		const never = () => new Promise<void>(() => {})
		assistant.intercept('beforeToolCall', never)
		const answer = await assistant.ask('use childEcho')
		expect(answer).toContain('Tool call refused')
		expect(answer).toContain('300ms')
		expect(answer).not.toContain('child:hi')
		await assistant.stop()
	}, 30_000)

	it('exposes prompt extensions, model settings and the conversation facade', async () => {
		shared.addSystemPromptExtension('house-rule', 'ALWAYS MENTION THE HOUSE RULE')
		expect(shared.systemPromptExtensions['house-rule']).toBe('ALWAYS MENTION THE HOUSE RULE')
		expect(await shared.ask('show system')).toContain('ALWAYS MENTION THE HOUSE RULE')
		expect(shared.effectiveSystemPrompt).toContain('ALWAYS MENTION THE HOUSE RULE')

		shared.removeSystemPromptExtension('house-rule')
		expect(await shared.ask('show system')).not.toContain('HOUSE RULE')

		shared.conversation.setReasoningEffort('high')
		shared.setModel('gpt-5-mini')
		await shared.sync()
		expect(shared.routing.reasoningEffort).toBe('high')
		expect(shared.routing.model).toBe('gpt-5-mini')
		expect(shared.conversation.state.get('reasoningEffort')).toBe('high')
		expect(() => shared.conversation.setReasoningEffort('extreme')).toThrow(/expects one of/)
		expect(() => shared.setProvider('no-such-provider')).toThrow(/Unknown model provider/)

		const before = shared.messages.length
		const edit = shared.replaceMessage(-1, (message: any) => ({ ...message, content: '[redacted]' }))
		expect(edit.changed).toBe(1)
		await shared.sync()
		expect(shared.messages).toHaveLength(before)
		expect(shared.messages[before - 1]!.content).toBe('[redacted]')

		const cleared = shared.clearMessages()
		expect(cleared.messageCount).toBe(1)
		await shared.sync()
		expect(shared.messages.map((m: any) => m.role)).toEqual(['system'])
		expect(await shared.ask('fresh')).toBe('echo: fresh [users=1]')
	}, 30_000)

	it('abort() rejects the running ask and the assistant stays usable', async () => {
		const assistant = create()
		const firstChunk = new Promise<void>((resolve) => assistant.once('chunk', () => resolve()))
		const pending = assistant.ask('slow please')
		pending.catch(() => {})
		await firstChunk
		expect(assistant.isTurnActive).toBe(true)
		const started = Date.now()
		assistant.abort()

		let error: any
		try { await pending } catch (err) { error = err }
		expect(error?.name).toBe('ConversationAbortError')
		expect(error.partial).toContain('starting')
		expect(Date.now() - started).toBeLessThan(4000)
		expect(assistant.isTurnActive).toBe(false)
		expect(alive(assistant.pid)).toBe(true)
		expect(await assistant.ask('after abort')).toContain('echo: after abort')
		await assistant.stop()
	}, 30_000)

	it('kills a child whose tool blocks its event loop, keeps the parent responsive, then respawns with history', async () => {
		const assistant = create({ hangTimeoutMs: 1500 })
		assistant.addTool('parentTool', async () => 'still here', z.object({ q: z.string() }).describe('Parent tool'))
		assistant.addSystemPromptExtension('house-rule', 'SURVIVES A RESPAWN')
		expect(await assistant.ask('remember me')).toBe('echo: remember me [users=1]')
		const firstPid = assistant.pid!

		const seen: any[] = []
		assistant.on('unresponsive', (info: any) => seen.push(['unresponsive', info]))
		assistant.on('processExit', (info: any) => seen.push(['processExit', info]))

		let ticks = 0
		let worstGap = 0
		let lastTick = Date.now()
		const timer = setInterval(() => {
			const now = Date.now()
			worstGap = Math.max(worstGap, now - lastTick)
			lastTick = now
			ticks++
		}, 25)

		const started = Date.now()
		let error: any
		try { await assistant.ask('use blockFor {"ms":20000}') } catch (err) { error = err }
		const elapsed = Date.now() - started
		clearInterval(timer)

		expect(error).toBeInstanceOf(AssistantProcessHangError)
		expect(error.message).toContain('did not respond')
		expect(elapsed).toBeGreaterThanOrEqual(1400)
		expect(elapsed).toBeLessThan(8000)
		// The parent's own timer kept firing the whole time the child was stuck
		expect(ticks).toBeGreaterThan(30)
		expect(worstGap).toBeLessThan(500)

		await until(() => seen.some(([name]) => name === 'processExit'))
		expect(seen[0]![0]).toBe('unresponsive')
		expect(seen[0]![1].pid).toBe(firstPid)
		expect(seen.find(([name]) => name === 'processExit')![1].reason).toBe('hang')
		expect(assistant.processState).toBe('exited')
		expect(assistant.pid).toBeUndefined()
		await until(() => !alive(firstPid))

		// Next call starts a new child that still knows the earlier exchange,
		// without the half-finished turn that was killed.
		expect(await assistant.ask('are you back')).toBe('echo: are you back [users=2]')
		expect(assistant.pid).not.toBe(firstPid)
		expect(assistant.messages.filter((m: any) => m.role === 'user').map((m: any) => m.content)).toEqual(['remember me', 'are you back'])
		// Parent tools and prompt extensions were replayed into the new child
		expect(await assistant.ask('use parentTool')).toBe('tool said still here')
		expect(await assistant.ask('show system')).toContain('SURVIVES A RESPAWN')
		await assistant.stop()
	}, 60_000)

	it('resumes its persisted thread after the child crashes', async () => {
		const assistant = create({ historyMode: 'session' })
		const guard = async (ctx: any, next: () => Promise<void>) => {
			if (ctx.name === 'blockFor') { ctx.skip = true; ctx.result = 'blocked by policy'; return }
			await next()
		}
		assistant.intercept('beforeToolCall', guard)
		expect(await assistant.ask('first')).toBe('echo: first [users=1]')
		const threadId = assistant.currentThreadId
		expect(threadId).toBeTruthy()
		const firstPid = assistant.pid!

		const exited = new Promise<any>((resolve) => assistant.once('processExit', resolve))
		const pending = assistant.ask('slow one')
		pending.catch(() => {})
		await new Promise<void>((resolve) => assistant.once('chunk', () => resolve()))
		process.kill(firstPid, 'SIGKILL')

		let error: any
		try { await pending } catch (err) { error = err }
		expect(error).toBeInstanceOf(AssistantProcessExitError)
		expect((await exited).reason).toBe('crash')

		expect(await assistant.ask('second')).toBe('echo: second [users=2]')
		expect(assistant.currentThreadId).toBe(threadId)
		expect(assistant.pid).not.toBe(firstPid)
		// The access-control interceptor is back in force in the new child
		expect(await assistant.ask('use blockFor {"ms":5}')).toBe('tool said blocked by policy')

		const saved = await assistant.save({ metadata: { note: 'from the parent' } })
		expect(saved?.id).toBeTruthy()
		await assistant.stop()
	}, 60_000)

	it('starts one child when a second caller arrives while the first is inside spawn()', async () => {
		// bun can run queued microtasks inside child_process.spawn(). A caller
		// that waited in one (an ask() made right after create()) then asks for
		// the child while the first call has not returned from spawn() yet.
		// The launcher is read inside that window, so reading it stands in for it.
		const real = assistantHostLauncher(container)
		const launcher = [...real]
		let assistant!: RemoteAssistant
		let second: Promise<void> | undefined
		Object.defineProperty(launcher, 0, {
			enumerable: true,
			get() {
				if (!second) second = (assistant as any)._ensureChild()
				return real[0]
			},
		})
		assistant = new RemoteAssistant(container, { name: 'tester', options: { model: 'gpt-5', historyMode: 'session' }, env: CHILD_ENV, forwardOutput: false, launcher, spawnTimeoutMs: 20_000 })
		created.push(assistant)
		const spawned: number[] = []
		assistant.on('processSpawn', ({ pid }: { pid: number }) => spawned.push(pid))

		expect(await assistant.ask('first')).toBe('echo: first [users=1]')
		expect(second).toBeDefined()
		await second
		expect(spawned).toEqual([assistant.pid!])
		await assistant.stop()
	}, 60_000)

	it('shares its thread store with a parent whose cwd goes through a symlink', async () => {
		// The child process sees the real path of its working folder. It must
		// still hash the parent's cwd string, or the two read different stores.
		const linkDir = `${projectDir}-link`
		symlinkSync(realpathSync(projectDir), linkDir)
		try {
			const linked = new AGIContainer({ cwd: linkDir })
			const linkedManager = linked.feature('assistantsManager') as any
			await linkedManager.discover()
			expect(linked.cwd).not.toBe(realpathSync(linkDir))

			const assistant = create({ historyMode: 'session' }, linkedManager)
			expect(await assistant.ask('through the link')).toBe('echo: through the link [users=1]')
			const threadId = assistant.currentThreadId!
			expect(assistant.threadPrefix).toBe(linkedManager.threadPrefixFor('tester'))
			expect(threadId.startsWith(linkedManager.threadPrefixFor('tester'))).toBe(true)
			await assistant.save()
			await assistant.stop()

			const record = await linked.feature('conversationHistory').findByThread(threadId)
			expect(record).toBeTruthy()
			expect(record.messages.some((m: any) => m.role === 'user' && String(m.content).includes('through the link'))).toBe(true)
		} finally {
			try { unlinkSync(linkDir) } catch {}
		}
	}, 60_000)

	it('stop() leaves no child process, and a later ask starts a new one', async () => {
		const assistant = create()
		await assistant.start()
		const pid = assistant.pid!
		expect(alive(pid)).toBe(true)
		expect(assistant.isStarted).toBe(true)

		await assistant.stop()
		expect(assistant.processState).toBe('exited')
		expect(assistant.isStarted).toBe(false)
		await until(() => !alive(pid))

		expect(await assistant.ask('again')).toBe('echo: again [users=1]')
		const second = assistant.pid!
		expect(second).not.toBe(pid)
		await assistant.stop()
		await until(() => !alive(second))
	}, 30_000)

	it('works with manager.intercept(), the assistantEvent bridge and defaultIsolation', async () => {
		const other = new AGIContainer({ cwd: projectDir })
		const otherManager = other.feature('assistantsManager', { defaultIsolation: 'process' }) as any
		await otherManager.discover()

		otherManager.intercept('beforeAsk', async (ctx: any, next: () => Promise<void>) => {
			ctx.question = `${ctx.question} (via manager)`
			await next()
		})
		const bridged: any[] = []
		let createdEvent: any
		otherManager.on('assistantEvent:chunk', (assistant: any, text: string) => bridged.push([assistant, text]))
		otherManager.on('assistantCreated', (name: string, assistant: any) => { createdEvent = [name, assistant] })

		// No isolation given: the manager default applies
		const assistant = otherManager.create('tester', { model: 'gpt-5', env: CHILD_ENV, forwardOutput: false }) as RemoteAssistant
		created.push(assistant)
		expect(assistant).toBeInstanceOf(RemoteAssistant)
		expect(createdEvent).toEqual(['tester', assistant])
		expect(otherManager.getInstance('tester')).toBe(assistant)

		expect(await assistant.ask('hi')).toBe('echo: hi (via manager) [users=1]')
		expect(bridged.length).toBeGreaterThan(0)
		expect(bridged.every(([from]) => from === assistant)).toBe(true)
		expect(bridged.map(([, text]) => text).join('')).toBe('echo: hi (via manager) [users=1]')

		// A per-create isolation wins over the manager default
		const inline = otherManager.create('tester', { isolation: 'inline', model: 'gpt-5' })
		expect(inline).not.toBeInstanceOf(RemoteAssistant)
		expect((inline as any).isRemote).toBeUndefined()
		await assistant.stop()
	}, 30_000)

	it('leaves no child processes behind', async () => {
		const pids = created.map((assistant) => assistant.pid).filter(Boolean) as number[]
		await Promise.all(created.map((assistant) => assistant.stop()))
		await until(() => pids.every((pid) => !alive(pid)))
		expect(created.every((assistant) => assistant.processState === 'exited')).toBe(true)
	}, 30_000)
})
