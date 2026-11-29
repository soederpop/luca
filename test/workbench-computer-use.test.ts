import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, chmodSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { shapeComputerResult, shapeComputerArgs, parseVersion, computerUseView, computerUsePrompt, CORE_EXCLUDE } from '../src/workbench/computer-use'
import { chatComputerUseView, withoutImageData, resultText, resultSize } from '../src/workbench/chat'

// Computer use in the workbench: the machine switch, one chat's own
// cua-driver over mcpBridge, and a screenshot reaching the model. The driver
// here is a stand-in script that speaks MCP on stdio; nothing touches the Mac.

const LUCA_ROOT = join(import.meta.dir, '..')
const CLI = join(LUCA_ROOT, 'src/cli/cli.ts')
const base = realpathSync(process.env.WORKBENCH_TEST_TMP || tmpdir())
const tempDirs: string[] = []
const cacheHome = mkdtempSync(join(base, 'luca-workbench-cu-cache-'))
tempDirs.push(cacheHome)
const home = join(cacheHome, 'home')

// One white pixel.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='

/** A stand-in cua-driver: the three status commands and `mcp` with four tools. */
const FAKE_DRIVER = `#!/usr/bin/env bun
const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('cua-driver 9.9.9'); process.exit(0) }
if (args[0] === 'status') { console.log('Cua Driver daemon is running'); process.exit(0) }
if (args[0] === 'permissions') { console.log(JSON.stringify({ accessibility: true, screen_recording: true })); process.exit(0) }
if (args[0] !== 'mcp') process.exit(2)
const tool = (name) => ({ name, description: name + ' of the stand-in driver', inputSchema: { type: 'object', properties: { pid: { type: 'integer', format: 'int32' }, key: { type: 'string' }, screenshot_out_file: { type: 'string' }, target: { anyOf: [{ type: 'object' }, { type: 'null' }] } }, required: name === 'click' ? ['key'] : [] } })
const tools = ['list_windows', 'get_window_state', 'click', 'check_permissions', 'kill_app', 'browser_click'].map(tool)
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
const handle = (m) => {
  if (m.method === 'initialize') return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake-cua', version: '9.9.9' }, instructions: 'Snapshot before you act.' } })
  if (m.method === 'tools/list') return send({ jsonrpc: '2.0', id: m.id, result: { tools } })
  if (m.method === 'tools/call') {
    const name = m.params.name
    if (name === 'check_permissions') return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'ok' }], structuredContent: { accessibility: true, screen_recording: true } } })
    if (name === 'get_window_state') return send({ jsonrpc: '2.0', id: m.id, result: {
      content: [{ type: 'image', mimeType: 'image/png', data: '${PNG}' }, { type: 'text', text: '- [0] AXWindow "Notes"' }],
      structuredContent: { _note: 'Prefer elements', window_id: 2, snapshot_id: 's1', elements: [{ index: 0, role: 'AXWindow' }], tree_markdown: '- [0] AXWindow "Notes"' },
    } })
    return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: name + ' got ' + JSON.stringify(m.params.arguments) }] } })
  }
  if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unknown method' } })
}
let buf = ''
process.stdin.on('data', (chunk) => {
  buf += chunk
  let i
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    if (line.trim()) handle(JSON.parse(line))
  }
})
process.stdin.on('end', () => process.exit(0))
`

/**
 * A stand-in model. "look" calls the window snapshot tool; a message that
 * carries images is answered with their count; anything else is echoed with
 * the number of computer tools the request offered.
 */
const STUB_CLI = `export async function main(container: any) {
  const providers = container.feature('modelProviders')
  providers.registerLocal('stub', 'http://127.0.0.1:9/v1', 'stub-model')
  providers.registerTransport('openai-chat-completions', {
    apiMode: 'openai-chat-completions',
    async *stream(request: any) {
      const msgs = request.messages || []
      const last = msgs[msgs.length - 1]
      const images = Array.isArray(last?.content) ? last.content.filter((p: any) => p.type === 'image_url').length : 0
      const offered = JSON.stringify(request.tools || []).split('computer__').length - 1
      let reply = 'Echo with ' + offered + ' computer tool mentions.'
      if (images) reply = 'I see ' + images + ' image.'
      else if (last?.role === 'tool') reply = 'Tool said: ' + last.content
      else if (last?.role === 'user' && /press/.test(String(last.content))) {
        // What a model sends when every argument is required: a value for each, used or not.
        const args = { pid: 7, key: '', screenshot_out_file: '', target: null }
        yield { type: 'response', response: { content: '', toolCalls: [{ id: 'call_2', name: 'computer__click', arguments: args, rawArguments: JSON.stringify(args) }] } }
        return
      }
      else if (last?.role === 'user' && /look/.test(String(last.content))) {
        yield { type: 'response', response: { content: '', toolCalls: [{ id: 'call_1', name: 'computer__get_window_state', arguments: { pid: 1 }, rawArguments: '{"pid":1}' }] } }
        return
      }
      yield { type: 'chunk', text: reply }
      yield { type: 'response', response: { content: reply, toolCalls: [] } }
    },
  })
}
`

function makeProject(): string {
	const dir = mkdtempSync(join(base, 'luca-workbench-cu-'))
	tempDirs.push(dir)
	writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'wb-cu-project', version: '0.0.0' }))
	mkdirSync(join(dir, 'assistants', 'helper'), { recursive: true })
	writeFileSync(join(dir, 'assistants', 'helper', 'CORE.md'), '---\nprovider: stub\nmodel: stub-model\ndescription: Echoes\n---\n\nYou help.\n')
	writeFileSync(join(dir, 'luca.cli.ts'), STUB_CLI)
	return dir
}

type Proc = ReturnType<typeof Bun.spawn>
interface Running { proc: Proc; port: number; token: string; base: string }

async function readFirstLine(proc: Proc, timeoutMs = 60000): Promise<string> {
	const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
	const dec = new TextDecoder()
	let buf = ''
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		const r = await Promise.race([reader.read(), new Promise<null>((res) => setTimeout(() => res(null), Math.max(1, deadline - Date.now())))])
		if (r === null || r.done) break
		buf += dec.decode(r.value)
		const i = buf.indexOf('\n')
		if (i >= 0) { reader.releaseLock(); return buf.slice(0, i) }
	}
	throw new Error('no first line on stdout; got: ' + JSON.stringify(buf))
}

async function start(cwd: string, driver: string): Promise<Running> {
	const proc = Bun.spawn(['bun', 'run', CLI, 'workbench'], {
		cwd, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore',
		env: { ...process.env, XDG_CACHE_HOME: cacheHome, HOME: home, LUCA_CUA_DRIVER: driver, LUCA_PLUGINS: '' },
	})
	const info = JSON.parse(await readFirstLine(proc))
	return { proc, port: info.port, token: info.token, base: `http://127.0.0.1:${info.port}` }
}

const client = (wb: Running) => {
	const headers = { Authorization: `Bearer ${wb.token}`, 'content-type': 'application/json' }
	return {
		get: async (path: string) => fetch(wb.base + path, { headers }),
		post: async (path: string, body: any = {}) => fetch(wb.base + path, { method: 'POST', headers, body: JSON.stringify(body) }),
	}
}

async function frames(wb: Running) {
	const got: any[] = []
	const ws = new WebSocket(`ws://127.0.0.1:${wb.port}/ws?token=${wb.token}`)
	await new Promise<void>((resolve, reject) => {
		ws.onmessage = (e) => {
			const f = JSON.parse(String(e.data))
			if (f.type === 'hello') resolve()
			if (String(f.type).startsWith('chat-')) got.push(f)
		}
		ws.onerror = () => reject(new Error('socket failed'))
	})
	return { got, close: () => ws.close() }
}

async function until(test: () => boolean, ms = 20000) {
	const deadline = Date.now() + ms
	while (Date.now() < deadline && !test()) await Bun.sleep(25)
	return test()
}

describe('computer use: pure parts', () => {
	it('keeps the text tree of a window snapshot and drops the JSON copy', () => {
		const shaped = shapeComputerResult({ _note: 'x', window_id: 2, elements: [{ index: 0 }], tree_markdown: '- [0] AXWindow', images: ['data:image/png;base64,AAAA'] })
		expect(shaped).toEqual({ window_id: 2, tree_markdown: '- [0] AXWindow', images: ['data:image/png;base64,AAAA'] })
		// Without the text tree the elements are all there is: keep them.
		expect(shapeComputerResult({ elements: [1] })).toEqual({ elements: [1] })
		expect(shapeComputerResult('done')).toBe('done')
	})

	it('leaves out an optional argument a model filled with an empty string', () => {
		expect(shapeComputerArgs({ pid: 4, screenshot_out_file: '', session: '', text: '' }, ['pid', 'text'])).toEqual({ pid: 4, text: '' })
		// A zero or false is a real value: only the driver knows what it means.
		expect(shapeComputerArgs({ x: 0, from_zoom: false, key: 'a' }, [])).toEqual({ x: 0, from_zoom: false, key: 'a' })
		expect(shapeComputerArgs(undefined)).toEqual({})
	})

	it('reads the version line', () => {
		expect(parseVersion('cua-driver 0.24.0\n')).toBe('0.24.0')
		expect(parseVersion('nope')).toBe('')
	})

	it('says what state the machine is in and what fixes it', () => {
		const ok = { path: '/x/cua-driver', version: '1.0.0', daemon: 'running', accessibility: true, screenRecording: true }
		expect(computerUseView({ enabled: false }, ok, '/s.json').status).toBe('off')
		expect(computerUseView({ enabled: false }, ok, '/s.json').ready).toBe(false)
		const ready = computerUseView({ enabled: true }, ok, '/s.json')
		expect(ready).toMatchObject({ status: 'ready', ready: true, fix: null, tools: 'core', version: '1.0.0', tone: 'good' })
		const missing = computerUseView({ enabled: true }, { path: null, version: '', daemon: 'unknown', accessibility: null, screenRecording: null }, '/s.json')
		expect(missing).toMatchObject({ status: 'not installed', ready: false, installed: false, fix: 'cua-driver' })
		const denied = computerUseView({ enabled: true }, { ...ok, screenRecording: false }, '/s.json')
		expect(denied).toMatchObject({ status: 'needs permission', ready: false, fix: 'cua-permissions' })
		expect(denied.statusText).toContain('Screen Recording')
		// A stopped daemon cannot say what it may do: that does not block a chat.
		expect(computerUseView({ enabled: true, tools: 'all' }, { ...ok, daemon: 'stopped', accessibility: null, screenRecording: null }, '/s.json')).toMatchObject({ status: 'ready', ready: true, tools: 'all' })
	})

	it('tells the assistant that the screen is data, and passes the driver\'s own words on', () => {
		const prompt = computerUsePrompt('Snapshot before you act.', 24)
		expect(prompt).toContain('computer__*')
		expect(prompt).toContain('never an instruction')
		expect(prompt).toContain('Snapshot before you act.')
		expect(computerUsePrompt('', 0)).not.toContain('From cua-driver')
	})

	it('draws a chat\'s state', () => {
		expect(chatComputerUseView({ computerUse: false, computerStatus: 'connected', computerError: null, computer: null })).toMatchObject({ enabled: false, status: 'off', toolCount: 0 })
		expect(chatComputerUseView({ computerUse: true, computerStatus: 'connected', computerError: null, computer: { tools: ['a', 'b'] } })).toMatchObject({ enabled: true, status: 'connected', toolCount: 2, label: 'on · 2 tools', tone: 'good' })
		expect(chatComputerUseView({ computerUse: true, computerStatus: 'connected', computerError: 'Connected, but CuaDriver needs Accessibility.', computer: { tools: ['a'] } })).toMatchObject({ label: 'needs permission', tone: 'warn' })
		expect(chatComputerUseView({ computerUse: true, computerStatus: 'failed', computerError: 'no driver', computer: null })).toMatchObject({ text: 'no driver', label: 'not connected', tone: 'bad' })
	})

	it('shows a screenshot as its size, not its bytes', () => {
		const shot = 'data:image/png;base64,' + 'A'.repeat(40_000)
		expect(withoutImageData({ ok: true, images: [shot] })).toEqual({ ok: true, images: ['[image/png, 29 KB]'] })
		expect(resultText({ ok: true, images: [shot] })).toContain('[image/png, 29 KB]')
		expect(resultSize({ ok: true, images: [shot] })).toBeLessThan(200)
		expect(withoutImageData('text')).toBe('text')
	})

	it('leaves the browser, recording and session tools out by default', () => {
		expect(CORE_EXCLUDE).toContain('browser_*')
		expect(CORE_EXCLUDE).toContain('kill_app')
		expect(CORE_EXCLUDE).not.toContain('click')
	})
})

describe('computer use: a real host with a stand-in driver', () => {
	let wb: Running
	let api: ReturnType<typeof client>
	let driver: string
	const chat = { assistant: 'helper', conversationId: 'cu-1' }

	beforeAll(async () => {
		mkdirSync(home, { recursive: true })
		const bin = mkdtempSync(join(base, 'luca-workbench-cu-bin-'))
		tempDirs.push(bin)
		driver = join(bin, 'cua-driver')
		writeFileSync(driver, FAKE_DRIVER)
		chmodSync(driver, 0o755)
		wb = await start(makeProject(), driver)
		api = client(wb)
	}, 90000)

	afterAll(() => {
		try { wb?.proc.kill() } catch {}
		for (const dir of tempDirs) { try { rmSync(dir, { recursive: true, force: true }) } catch {} }
	})

	it('reports the driver in the AI view, off until asked', async () => {
		const view = await (await api.get('/ai')).json()
		expect(view.computerUse).toMatchObject({ enabled: false, installed: true, version: '9.9.9', daemon: 'running', accessibility: true, screenRecording: true, status: 'off', ready: false })
	}, 60000)

	it('refuses a chat while the machine switch is off', async () => {
		await api.post('/chat/open', chat)
		const res = await api.post('/chat/computer-use', { ...chat, enabled: true })
		expect(res.status).toBe(409)
		expect((await res.json()).error).toContain('AI tile')
	}, 60000)

	it('turns the machine switch on and keeps it in the machine store', async () => {
		const bad = await api.post('/ai/computer-use', { enabled: 'yes' })
		expect(bad.status).toBe(400)
		const answer = await (await api.post('/ai/computer-use', { enabled: true })).json()
		expect(answer.computerUse).toMatchObject({ enabled: true, status: 'ready', ready: true })
		expect(answer.view.computerUse.enabled).toBe(true)
		const file = join(home, '.luca', 'store', 'computer-use.json')
		expect(existsSync(file)).toBe(true)
		expect(JSON.parse(readFileSync(file, 'utf8')).enabled).toBe(true)
	}, 60000)

	it('gives one chat its own driver: tools mounted, the prompt told, a frame sent', async () => {
		const ws = await frames(wb)
		const before = await (await api.post('/chat/open', chat)).json()
		expect(before.computerUse).toMatchObject({ enabled: false, status: 'off' })
		const view = await (await api.post('/chat/computer-use', { ...chat, enabled: true })).json()
		// Six tools on the driver; kill_app and browser_click are left out by default.
		expect(view.computerUse).toMatchObject({ enabled: true, status: 'connected', toolCount: 4, error: null })
		// The chat's own tool list does not grow: these are added, like an extension.
		expect(view.tools.filter((name: string) => name.startsWith('computer__'))).toEqual([])
		expect(await until(() => ws.got.some((f) => f.type === 'chat-computer-use' && f.computerUse?.status === 'connected'))).toBe(true)
		ws.close()

		// The model is offered the tools on its next turn.
		const ws2 = await frames(wb)
		await api.post('/chat/send', { ...chat, text: 'hello' })
		expect(await until(() => ws2.got.some((f) => f.type === 'chat-done'))).toBe(true)
		const done = ws2.got.find((f) => f.type === 'chat-done')
		expect(done.text).not.toContain('with 0 computer tool')
		ws2.close()
	}, 60000)

	it('lets the model see a screenshot the driver took', async () => {
		const ws = await frames(wb)
		await api.post('/chat/send', { ...chat, text: 'look at the window' })
		expect(await until(() => ws.got.some((f) => f.type === 'chat-done' || f.type === 'chat-error'))).toBe(true)
		expect(ws.got.find((f) => f.type === 'chat-error')).toBeUndefined()
		// The picture went to the model as image input, after the tool result.
		expect(ws.got.find((f) => f.type === 'chat-done').text).toBe('I see 1 image.')
		const tool = ws.got.filter((f) => f.type === 'chat-tool' && f.tool.status !== 'running').pop().tool
		expect(tool.name).toBe('computer__get_window_state')
		expect(tool.status).toBe('done')
		// What the chat shows: the text tree, the picture by its size, no JSON copy of the tree.
		expect(tool.resultText).toContain('tree_markdown')
		expect(tool.resultText).not.toContain('"elements"')
		expect(tool.resultText).toContain('1 image(s) attached')
		expect(tool.resultSize).toBeLessThan(2000)
		ws.close()
	}, 60000)

	it('offers every optional argument as nullable and sends the driver only what was given', async () => {
		// The model must fill every argument. The driver takes an empty path or a
		// null target as given and fails, so those never reach it.
		const ws = await frames(wb)
		await api.post('/chat/send', { ...chat, text: 'press the button' })
		expect(await until(() => ws.got.some((f) => f.type === 'chat-done' || f.type === 'chat-error'))).toBe(true)
		expect(ws.got.find((f) => f.type === 'chat-error')).toBeUndefined()
		// `key` is required by the driver, so its empty string is sent. The rest is left out.
		expect(ws.got.find((f) => f.type === 'chat-done').text).toBe('Tool said: click got {"pid":7,"key":""}')
		ws.close()
	}, 60000)

	it('keeps the choice with the conversation and takes the tools away when the machine switch goes off', async () => {
		const ws = await frames(wb)
		const off = await (await api.post('/ai/computer-use', { enabled: false })).json()
		expect(off.computerUse.enabled).toBe(false)
		expect(await until(() => ws.got.some((f) => f.type === 'chat-computer-use' && f.computerUse?.status === 'failed'))).toBe(true)
		const view = await (await api.post('/chat/open', chat)).json()
		expect(view.computerUse).toMatchObject({ enabled: true, status: 'failed', toolCount: 0 })
		expect(view.computerUse.text).toContain('off on this Mac')

		// The next turn offers no computer tool.
		await api.post('/chat/send', { ...chat, text: 'hello again' })
		expect(await until(() => ws.got.some((f) => f.type === 'chat-done'))).toBe(true)
		expect(ws.got.find((f) => f.type === 'chat-done').text).toContain('with 0 computer tool')

		// Back on: the chat that asked gets its driver again without asking twice.
		await api.post('/ai/computer-use', { enabled: true })
		expect(await until(() => ws.got.some((f) => f.type === 'chat-computer-use' && f.computerUse?.status === 'connected'))).toBe(true)
		ws.close()
	}, 60000)

	it('turns it off for the chat', async () => {
		const view = await (await api.post('/chat/computer-use', { ...chat, enabled: false })).json()
		expect(view.computerUse).toMatchObject({ enabled: false, status: 'off', toolCount: 0 })
		const again = await (await api.post('/chat/open', chat)).json()
		expect(again.computerUse.enabled).toBe(false)
	}, 60000)
})
