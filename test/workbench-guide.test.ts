import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { Guides, validateGuide, matchChoice, command, fill, guideIdOf, guideFolders, askText, pieces, guideCanvasSetup, holds, visibleChoices, guideCanvasId, standaloneConversationId } from '../src/workbench/guide'
import { NodeContainer } from '../src/node/container'
import { findBinary, pickDefault, tailscaleFacts, localModelAdvice, GOOD_LOCAL_MODEL, GOOD_LOCAL_MODELS } from '../src/workbench/first-run'
import { welcomeScene, WELCOME_SCENE } from '../src/workbench/welcome-scene'
import { endpointEntry, ENDPOINT_PRESETS } from '../src/commands/setup'
import { CHAT_MODEL_SOURCES, DEFAULT_CHAT_MODEL } from '../src/node/features/llama-server'

const LUCA_ROOT = join(import.meta.dir, '..')
const CLI = join(LUCA_ROOT, 'src/cli/cli.ts')
const base = realpathSync(process.env.WORKBENCH_TEST_TMP || tmpdir())
const tempDirs: string[] = []
const cacheHome = mkdtempSync(join(base, 'luca-guide-cache-'))
tempDirs.push(cacheHome)

const TOUR = `id: tour
title: A Tiny Tour
description: Two questions.
start: hello
nodes:
  hello:
    say: Hi there. This is {{project}}.
    ask:
      prompt: Who are you?
      choices:
        - label: A developer
          match: [dev, code]
          next: dev
          set: { track: dev }
        - label: Someone new
          match: [new, learn]
          next: fresh
          set: { track: new }
  dev:
    say: Welcome, {{track}}.
    next: more
  more:
    say: One more thing.
    actions:
      - label: Console
        open: console
    ask:
      prompt: Name?
      free: { set: name, next: bye }
  fresh:
    say: Welcome, newcomer.
    canvas: "window.drawn = true"
    end: true
  bye:
    say: Bye, {{name}}.
    end: true
`

const BRANCHY = `id: branchy
title: Branchy
start: probe
nodes:
  probe:
    task: no-such-task
    say: Probing.
    when:
      - if: taskError
        next: failed
    next: never
  never:
    say: Should not get here.
    end: true
  failed:
    say: "The task failed: {{taskError}}."
    ask:
      prompt: Pick
      choices:
        - label: Hidden one
          if: "!taskError"
          next: never
        - label: Shown one
          if: taskError
          next: fork
          set: { mode: fast }
  fork:
    when:
      - if: mode=fast
        next: fast
    next: slow
  fast:
    say: Went fast.
    end: true
  slow:
    say: Went slow.
    end: true
`

const SOLO = `id: solo
title: Solo
start: hello
standalone: true
nodes:
  hello:
    scene: luca-welcome
    say: Hi.
    card:
      body: Typed out.
    ask:
      prompt: Go on?
      choices:
        - label: Yes
          next: bye
  bye:
    say: Bye.
    end: true
`

const STUB_CLI = `export async function main(container: any) {
  const providers = container.feature('modelProviders')
  providers.registerLocal('stub', 'http://127.0.0.1:9/v1', 'stub-model')
}
`

function makeProject(): string {
	const dir = mkdtempSync(join(base, 'luca-guide-'))
	tempDirs.push(dir)
	writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'wb-guide-project', version: '0.0.0' }))
	mkdirSync(join(dir, 'assistants', 'helper'), { recursive: true })
	writeFileSync(join(dir, 'assistants', 'helper', 'CORE.md'), '---\nprovider: stub\nmodel: stub-model\n---\n\nYou help.\n')
	mkdirSync(join(dir, 'guides'), { recursive: true })
	writeFileSync(join(dir, 'guides', 'tour.yml'), TOUR)
	writeFileSync(join(dir, 'guides', 'branchy.yml'), BRANCHY)
	writeFileSync(join(dir, 'guides', 'solo.yml'), SOLO)
	writeFileSync(join(dir, 'guides', 'first-time-user.yml'), readFileSync(join(LUCA_ROOT, 'apps/desktop/assistants/lucaArchitect/guides/first-time-user.yml'), 'utf8'))
	writeFileSync(join(dir, 'guides', 'broken.yml'), 'id: broken\ntitle: Broken\nstart: nowhere\nnodes: {}\n')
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

async function start(cwd: string): Promise<Running> {
	// LUCA_HOME in scratch: the first-time-user guide may write ~/.luca/model-providers.yml.
	const env = { ...process.env, XDG_CACHE_HOME: cacheHome, LUCA_HOME: join(cacheHome, 'luca-home'), LUCA_GUIDE_DELAY_MS: '0', LUCA_WORKBENCH_GUIDES: '' }
	delete (env as any).LUCA_PLUGINS
	const proc = Bun.spawn(['bun', 'run', CLI, 'workbench'], { cwd, stdin: 'pipe', stdout: 'pipe', stderr: 'inherit', env })
	const info = JSON.parse(await readFirstLine(proc))
	return { proc, port: info.port, token: info.token, base: `http://127.0.0.1:${info.port}` }
}

const api = (wb: Running) => {
	const headers = { Authorization: `Bearer ${wb.token}`, 'content-type': 'application/json' }
	return {
		get: (path: string) => fetch(wb.base + path, { headers }),
		post: (path: string, body: any = {}) => fetch(wb.base + path, { method: 'POST', headers, body: JSON.stringify(body) }),
	}
}

/** A stand-in for the canvas page: evals succeed, and it can press a button. */
async function fakePage(wb: Running, id: string, key: string) {
	const got: any[] = []
	const ws = new WebSocket(`ws://127.0.0.1:${wb.port}/canvas/${id}/link?key=${key}`)
	await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error('link refused')) })
	ws.onmessage = (e) => {
		const msg = JSON.parse(String(e.data))
		got.push(msg)
		if (msg.type === 'eval') ws.send(JSON.stringify({ type: 'result', requestId: msg.requestId, ok: true, value: true, kind: 'boolean', logs: [] }))
	}
	ws.send(JSON.stringify({ type: 'hello', width: 640, height: 480, fresh: true }))
	return { ws, got, press: (data: any) => ws.send(JSON.stringify({ type: 'event', name: 'guide', data })) }
}

async function frames(wb: Running) {
	const list: any[] = []
	const ws = new WebSocket(`ws://127.0.0.1:${wb.port}/ws?token=${wb.token}`)
	await new Promise<void>((resolve) => { ws.onmessage = (e) => { const f = JSON.parse(String(e.data)); if (f.type === 'hello') resolve(); else list.push(f) } })
	return { ws, list }
}

async function until(pred: () => boolean, ms = 5000) {
	const deadline = Date.now() + ms
	while (!pred() && Date.now() < deadline) await Bun.sleep(20)
	expect(pred()).toBe(true)
}

describe('guide helpers', () => {
	const tour = validateGuide(parseYaml(TOUR))

	it('names guides as assistants', () => {
		expect(guideIdOf('guide:onboarding')).toBe('onboarding')
		expect(guideIdOf('lucaArchitect')).toBeNull()
		expect(guideIdOf('guide:')).toBeNull()
		expect(guideIdOf('guide:Bad Name')).toBeNull()
	})

	it('validates the graph', () => {
		expect(tour.start).toBe('hello')
		expect(() => validateGuide({ id: 'x', title: 'X', start: 'nowhere', nodes: {} })).toThrow(/start names no node/)
		expect(() => validateGuide({ id: 'x', title: 'X', start: 'a', nodes: { a: { say: 'hi' } } })).toThrow(/neither asks/)
		expect(() => validateGuide({ id: 'x', title: 'X', start: 'a', nodes: { a: { say: 'hi', ask: { choices: [{ label: 'go', next: 'b' }] } } } })).toThrow(/names no node: b/)
		expect(() => validateGuide({ id: 'x', title: 'X', start: 'a', nodes: { a: { say: 'hi', next: 'a', ask: { choices: [{ label: 'go', next: 'a' }] } } } })).toThrow(/both asks and has next/)
	})

	it('matches typed answers by number, label, keyword, regex, and words', () => {
		const choices = tour.nodes.hello!.ask!.choices
		expect(matchChoice('1', choices)).toBe(0)
		expect(matchChoice('2.', choices)).toBe(1)
		expect(matchChoice('3', choices)).toBeNull()
		expect(matchChoice('a developer', choices)).toBe(0)
		expect(matchChoice("I'm a dev, I write code", choices)).toBe(0)
		expect(matchChoice('I want to learn', choices)).toBe(1)
		expect(matchChoice('someone who is NEW here', choices)).toBe(1)
		expect(matchChoice('developer please', choices)).toBe(0)
		expect(matchChoice('banana', choices)).toBeNull()
		expect(matchChoice('', choices)).toBeNull()
		expect(matchChoice('x', [{ label: 'A', match: ['/^x$/'], next: 'a' }, { label: 'B', next: 'b' }])).toBe(0)
		// A word both labels share decides nothing.
		expect(matchChoice('thing', [{ label: 'red thing', next: 'a' }, { label: 'blue thing', next: 'b' }])).toBeNull()
	})

	it('knows the steering words', () => {
		expect(command('start over')).toBe('restart')
		expect(command('Back!')).toBe('back')
		expect(command('?')).toBe('help')
		expect(command('a developer')).toBeNull()
	})

	it('fills variables and leaves unknown ones', () => {
		expect(fill('Hi {{ name }}, {{nope}}', { name: 'Jo' })).toBe('Hi Jo, {{nope}}')
		expect(askText(tour.nodes.hello!.ask!, {})).toBe('Who are you?\n1. A developer\n2. Someone new')
		expect(askText(tour.nodes.more!.ask!, {})).toBe('Name?')
		expect(pieces('one two\n\nthree').join('')).toBe('one two\n\nthree')
	})

	it('searches the project, ~/.luca and every assistant folder', () => {
		const list = (dir: string) => (dir.endsWith('/.luca/assistants') ? ['lucaArchitect'] : dir.endsWith('/p/assistants') ? ['own'] : [])
		const folders = guideFolders('/p', '/home', 'x:y', (...p) => p.join('/'), list)
		expect(folders).toEqual(['x', 'y', '/p/guides', '/home/.luca/guides', '/home/.luca/assistants/lucaArchitect/guides', '/p/assistants/own/guides'])
	})

	it('ships an onboarding guide that validates', () => {
		const file = join(LUCA_ROOT, 'apps/desktop/assistants/lucaArchitect/guides/onboarding.yml')
		const guide = validateGuide(parseYaml(readFileSync(file, 'utf8')))
		expect(guide.id).toBe('onboarding')
		expect(guide.nodes.welcome!.ask!.choices.length).toBe(2)
		expect(guide.nodes.handoff!.actions.some((a) => a.open.includes('lucaArchitect'))).toBe(true)
		// Every node is reachable from the start.
		const seen = new Set<string>()
		const walk = (id: string) => {
			if (seen.has(id)) return
			seen.add(id)
			const n = guide.nodes[id]!
			if (n.next) walk(n.next)
			for (const c of n.ask?.choices ?? []) walk(c.next)
			if (n.ask?.free) walk(n.ask.free.next)
		}
		walk(guide.start)
		expect([...seen].sort()).toEqual(Object.keys(guide.nodes).sort())
	})

	it('checks conditions on variables', () => {
		const vars = { a: true, b: false, n: 0, s: 'x', empty: '', f: 'false' }
		expect(holds('a', vars)).toBe(true)
		expect(holds('b', vars)).toBe(false)
		expect(holds('!b', vars)).toBe(true)
		expect(holds('n', vars)).toBe(false)
		expect(holds('empty', vars)).toBe(false)
		expect(holds('f', vars)).toBe(false)
		expect(holds('missing', vars)).toBe(false)
		expect(holds('!missing', vars)).toBe(true)
		expect(holds('s=x', vars)).toBe(true)
		expect(holds('s!=x', vars)).toBe(false)
		expect(holds('missing=', vars)).toBe(true)
		expect(holds(undefined, vars)).toBe(true)
	})

	it('hides choices whose condition fails, and numbers what is left', () => {
		const guide = validateGuide(parseYaml(BRANCHY))
		const ask = guide.nodes.failed!.ask!
		expect(visibleChoices(ask, { taskError: 'boom' }).map((c) => c.label)).toEqual(['Shown one'])
		expect(askText(ask, { taskError: 'boom' })).toBe('Pick\n1. Shown one')
		expect(visibleChoices(ask, {}).map((c) => c.label)).toEqual(['Hidden one'])
	})

	it('checks that every when names a node', () => {
		expect(() => validateGuide({ id: 'w', title: 'W', start: 'a', nodes: { a: { when: [{ if: 'x', next: 'gone' }], end: true } } })).toThrow('a.when[0].next names no node: gone')
	})

	it('ships a first-time-user guide that validates and reaches every node', () => {
		const file = join(LUCA_ROOT, 'apps/desktop/assistants/lucaArchitect/guides/first-time-user.yml')
		const guide = validateGuide(parseYaml(readFileSync(file, 'utf8')))
		expect(guide.id).toBe('first-time-user')
		expect(guide.nodes.check!.task).toBe('ai-check')
		expect(guide.nodes.pick!.task).toBe('ai-use-best')
		expect(guide.nodes.network!.task).toBe('tailscale-check')
		// Every way out of the model part offers Tailscale before the end.
		const toFinish = Object.entries(guide.nodes).filter(([, n]) => n.next === 'finish' || n.ask?.choices.some((c) => c.next === 'finish')).map(([id]) => id)
		expect(toFinish.sort()).toEqual(['tailscale-connect', 'tailscale-install', 'tailscale-offer', 'tailscale-ready'])
		// A host with no such task (an older luca) skips the Tailscale part.
		expect(guide.nodes.network!.when[0]).toEqual({ if: 'taskError', next: 'finish' })
		const seen = new Set<string>()
		const walk = (id: string) => {
			if (seen.has(id)) return
			seen.add(id)
			const n = guide.nodes[id]!
			if (n.next) walk(n.next)
			for (const w of n.when) walk(w.next)
			for (const c of n.ask?.choices ?? []) walk(c.next)
			if (n.ask?.free) walk(n.ask.free.next)
		}
		walk(guide.start)
		expect([...seen].sort()).toEqual(Object.keys(guide.nodes).sort())
		// Every terminal it opens is one the app's whitelist knows.
		const runs = Object.values(guide.nodes).flatMap((n) => n.actions).map((a) => /[?&]run=([\w-]+)/.exec(a.open)?.[1]).filter(Boolean)
		expect([...new Set(runs)].sort()).toEqual(['chat-model', 'chat-model-e4b', 'claude', 'codex', 'endpoint', 'tailscale'])
		// It opens as one canvas with no chat: the welcome scene first, and it runs standalone.
		expect(guide.standalone).toBe(true)
		expect(guide.start).toBe('welcome')
		expect(guide.nodes.welcome!.scene).toBe(WELCOME_SCENE)
		expect(guide.nodes.welcome!.ask!.choices.map((c) => c.next)).toEqual(['looking', 'docs', 'recipes'])
		// With no chat nothing can be said only in passing: a node with no card of its own never goes straight on,
		// except the ones that only run a check.
		const passing = Object.entries(guide.nodes).filter(([, n]) => n.next && !n.task && !n.card && n.say.trim()).map(([id]) => id)
		expect(passing).toEqual([])
		const swift = readFileSync(join(LUCA_ROOT, 'apps/desktop/Sources/Tiles/Terminal/TerminalContent.swift'), 'utf8')
		for (const r of runs) expect(swift).toContain(`"${r}":`)
	})

	it('finds a CLI on PATH, then where installers put it', () => {
		const have = new Set(['/home/u/.local/bin/claude', '/usr/bin/codex'])
		expect(findBinary('codex', '/usr/bin:/bin', '/home/u', (p) => have.has(p))).toBe('/usr/bin/codex')
		expect(findBinary('claude', '/usr/bin:/bin', '/home/u', (p) => have.has(p))).toBe('/home/u/.local/bin/claude')
		expect(findBinary('hermes', '/usr/bin', '/home/u', (p) => have.has(p))).toBeNull()
	})

	it('does not count a shared install that is not on this user\'s PATH', () => {
		// Another account's Homebrew cask: runnable, but not from this user's shell.
		const have = new Set(['/opt/homebrew/bin/claude'])
		expect(findBinary('claude', '/usr/bin:/bin', '/Users/luca', (p) => have.has(p))).toBeNull()
		expect(findBinary('claude', '/opt/homebrew/bin:/usr/bin', '/Users/luca', (p) => have.has(p))).toBe('/opt/homebrew/bin/claude')
	})

	it('picks the default: coding agents, then keys, then a server, then local', () => {
		expect(pickDefault({ claudeLoggedIn: true, codexLoggedIn: true, openaiKey: true })).toBe('claude-code')
		expect(pickDefault({ codexLoggedIn: true, openaiKey: true })).toBe('codex')
		expect(pickDefault({ openaiKey: true, anthropicKey: true })).toBe('openai')
		expect(pickDefault({ anthropicKey: true, serverProvider: 'lmstudio-1234' })).toBe('anthropic')
		// A hosted endpoint the user added (Cloudflare, OpenRouter) comes before a server that happens to run.
		expect(pickDefault({ endpointProvider: 'cloudflare', serverProvider: 'lmstudio-1234', localReady: true })).toBe('cloudflare')
		expect(pickDefault({ serverProvider: 'lmstudio-1234', localReady: true })).toBe('lmstudio-1234')
		expect(pickDefault({ localReady: true })).toBe('local')
		expect(pickDefault({})).toBeNull()
	})

	it('sizes the local model to the machine, and warns when only the small one fits', () => {
		// A 16 GB Mac reports a little under 16.
		const good = localModelAdvice({ memoryGB: 15.9, appleSilicon: true, freeDiskGB: 200 })
		expect(good.localTier).toBe('good')
		expect(good.localModel).toBe(GOOD_LOCAL_MODEL)
		// More memory gets a larger model, and every model on the list has a download source.
		expect(localModelAdvice({ memoryGB: 23.9, appleSilicon: true, freeDiskGB: 200 }).localModel).toBe('Inkling-2-Mini-UD-Q3_K_XL')
		const best = localModelAdvice({ memoryGB: 32, appleSilicon: true, freeDiskGB: 200 })
		expect(best.localTier).toBe('good')
		expect(best.localModel).toBe('Inkling-2-Mini-UD-Q4_K_XL')
		expect(best.localText).toContain('calls tools reliably')
		for (const { model } of GOOD_LOCAL_MODELS) expect(CHAT_MODEL_SOURCES[model]).toBeTruthy()
		const bare = localModelAdvice({ memoryGB: 8, appleSilicon: true, freeDiskGB: 200 })
		expect(bare.localTier).toBe('bare')
		expect(bare.localModel).toBe(DEFAULT_CHAT_MODEL)
		expect(bare.localText).toContain('bare-bones')
		// No Apple silicon: the small model at most, however much memory.
		expect(localModelAdvice({ memoryGB: 64, appleSilicon: false }).localTier).toBe('bare')
		const none = localModelAdvice({ memoryGB: 4, appleSilicon: true })
		expect(none.localTier).toBe('none')
		expect(none.localModel).toBe('')
		expect(none.localText).toContain('4 GB of memory is too little')
		// A full disk steps down: no room for the better model, then none at all.
		expect(localModelAdvice({ memoryGB: 32, appleSilicon: true, freeDiskGB: 17 }).localModel).toBe('Inkling-2-Mini-UD-Q3_K_XL')
		expect(localModelAdvice({ memoryGB: 32, appleSilicon: true, freeDiskGB: 10 }).localModel).toBe(GOOD_LOCAL_MODEL)
		expect(localModelAdvice({ memoryGB: 32, appleSilicon: true, freeDiskGB: 6 }).localTier).toBe('bare')
		const full = localModelAdvice({ memoryGB: 32, appleSilicon: true, freeDiskGB: 3 })
		expect(full.localTier).toBe('none')
		expect(full.localText).toContain('only 3 GB of disk is free')
	})

	it('builds a provider entry for a hosted endpoint', () => {
		expect(ENDPOINT_PRESETS[0]!.id).toBe('cloudflare')
		const cf = endpointEntry({ id: 'cloudflare', baseURL: ENDPOINT_PRESETS[0]!.baseURL!, account: 'abc123', model: '@cf/zai-org/glm-4.7-flash', apiKey: ' tok ' })
		// The entry names the variable; the value comes back apart from it and never goes in the config file.
		expect(cf).toEqual({ id: 'cloudflare', entry: { baseURL: 'https://api.cloudflare.com/client/v4/accounts/abc123/ai/v1', defaultModel: '@cf/zai-org/glm-4.7-flash', apiKeyEnv: 'CLOUDFLARE_API_KEY' }, secret: { env: 'CLOUDFLARE_API_KEY', value: 'tok' } })
		expect(endpointEntry({ id: 'box', baseURL: 'http://box:8000/v1/', model: 'm' }).entry).toEqual({ baseURL: 'http://box:8000/v1', defaultModel: 'm' })
		expect(endpointEntry({ id: 'box', baseURL: 'http://box:8000/v1/', model: 'm' }).secret).toBeUndefined()
		expect(() => endpointEntry({ id: 'cloudflare', baseURL: ENDPOINT_PRESETS[0]!.baseURL!, account: '', model: 'm' })).toThrow('account id')
		expect(() => endpointEntry({ id: 'x', baseURL: 'not a url', model: 'm' })).toThrow('is not a URL')
		expect(() => endpointEntry({ id: 'x', baseURL: 'https://a/v1', model: '' })).toThrow('model name')
		expect(() => endpointEntry({ id: 'Bad Id', baseURL: 'https://a/v1', model: 'm' })).toThrow('provider id')
	})

	it('says where Tailscale stands: missing, signed out, stopped or running', () => {
		expect(tailscaleFacts({ installed: false })).toEqual({ tailscaleInstalled: false, tailscaleRunning: false, tailscaleState: 'missing', tailscaleName: '', tailscaleText: 'not installed' })
		// A daemon state without an install (a stale read) is still "missing".
		expect(tailscaleFacts({ installed: false, backendState: 'Running' }).tailscaleRunning).toBe(false)
		expect(tailscaleFacts({ installed: true, backendState: 'NeedsLogin' })).toMatchObject({ tailscaleInstalled: true, tailscaleRunning: false, tailscaleState: 'signed-out', tailscaleText: 'installed, but not signed in' })
		expect(tailscaleFacts({ installed: true, backendState: 'Stopped', dnsName: 'mac.tail1.ts.net.' })).toMatchObject({ tailscaleRunning: false, tailscaleState: 'stopped', tailscaleName: '' })
		// The app is there but its CLI answered nothing.
		expect(tailscaleFacts({ installed: true }).tailscaleState).toBe('stopped')
		expect(tailscaleFacts({ installed: true, backendState: 'Running', dnsName: 'mac.tail1.ts.net.' })).toEqual({ tailscaleInstalled: true, tailscaleRunning: true, tailscaleState: 'running', tailscaleName: 'mac.tail1.ts.net', tailscaleText: 'connected as mac.tail1.ts.net' })
		expect(tailscaleFacts({ installed: true, backendState: 'Running' }).tailscaleText).toBe('connected')
	})

	it('offers Tailscale after the model part, gives the steps, and goes on once it is connected', async () => {
		// The real guide file with stand-in tasks: no host, no machine checks, nothing saved to disk.
		const real: any = new NodeContainer({ cwd: makeProject() })
		const saved = new Map<string, any>()
		const diskCache = { has: async (k: string) => saved.has(k), get: async (k: string) => saved.get(k), set: async (k: string, v: any) => { saved.set(k, v) }, rm: async (k: string) => { saved.delete(k) } }
		const container = new Proxy(real, {
			get(target, key) {
				if (key === 'feature') return (name: string, ...rest: any[]) => (name === 'conversationHistory' ? { diskCache } : target.feature(name, ...rest))
				return Reflect.get(target, key, target)
			},
		})
		const delay = process.env.LUCA_GUIDE_DELAY_MS
		process.env.LUCA_GUIDE_DELAY_MS = '0'
		const done: any[] = []
		const guides = new Guides(container, (f) => { if (f.type === 'chat-done') done.push(f) })
		if (delay === undefined) delete process.env.LUCA_GUIDE_DELAY_MS
		else process.env.LUCA_GUIDE_DELAY_MS = delay
		let tailscale = tailscaleFacts({ installed: false })
		guides.tasks.set('ai-check', () => ({ defaultProvider: 'claude-code', aiReady: true, claudeLoggedIn: true, codexLoggedIn: true, found: '- ✓ **Claude Code**: signed in' }))
		guides.tasks.set('tailscale-check', () => tailscale)
		const reply = async (act: () => Promise<{ status: number; body: any }>) => {
			const before = done.length
			const answer = await act()
			expect(answer.status).toBe(200)
			await until(() => done.length > before)
			return { text: String(done[done.length - 1].text), body: answer.body }
		}
		const name = 'guide:first-time-user'

		// No Tailscale: the pitch, then the steps on a yes, then the end once it is connected.
		// It opens on the welcome; "Set up my AI" runs the check.
		const begin = async () => {
			const first = await reply(() => guides.open(name, 'new'))
			expect(first.text).toContain('Are you ready to set up your AI?')
			const checked = await reply(() => guides.send(name, first.body.conversationId, 'Set up my AI'))
			return { text: checked.text, id: String(first.body.conversationId) }
		}
		const opened = await begin()
		expect(opened.text).toContain('Luca is ready')
		const id = opened.id
		const offer = await reply(() => guides.send(name, id, "I'm done"))
		expect(offer.text).toContain('does not have **Tailscale**')
		expect(offer.text).toContain('from your phone')
		expect(offer.text).toContain('Want to install Tailscale?')
		expect(offer.text).not.toContain("You're set")
		const steps = await reply(() => guides.send(name, id, 'yes'))
		expect(steps.text).toContain('Here are the steps')
		expect(steps.text).toContain('Connected?')
		// Not connected yet: the same check sends them to the steps again, not to the end.
		tailscale = tailscaleFacts({ installed: true, backendState: 'NeedsLogin' })
		const again = await reply(() => guides.send(name, id, 'Done, check again'))
		expect(again.text).toContain('installed, but not signed in')
		expect(again.text).not.toContain("You're set")
		tailscale = tailscaleFacts({ installed: true, backendState: 'Running', dnsName: 'mac.tail1.ts.net.' })
		const ready = await reply(() => guides.send(name, id, 'Done, check again'))
		expect(ready.text).toContain('Tailscale is connected as mac.tail1.ts.net.')
		expect(ready.text).toContain('luca serve --tailnet')
		// It stops there, so a user with no chat tile reads it, then goes on to the end.
		expect(ready.text).toContain('Ready to go on?')
		const end = await reply(() => guides.send(name, id, 'Continue'))
		expect(end.text).toContain("You're set")
		expect((await guides.open(name, id)).body.guide.ended).toBe(true)

		// A host that cannot check (an older luca) never claims Tailscale is missing.
		guides.tasks.delete('tailscale-check')
		const old = (await begin()).id
		const skipped = await reply(() => guides.send(name, old, "I'm done"))
		expect(skipped.text).toContain("You're set")
		expect(skipped.text).not.toContain('does not have **Tailscale**')
		guides.tasks.set('tailscale-check', () => tailscale)

		// A no goes straight to the end.
		tailscale = tailscaleFacts({ installed: false })
		const second = (await begin()).id
		await reply(() => guides.send(name, second, "I'm done"))
		const no = await reply(() => guides.send(name, second, 'not now'))
		expect(no.text).toContain("You're set")
		expect(no.text).not.toContain('Here are the steps')
		guides.closeAll()
	})

	it('builds a card renderer that is plain JavaScript', () => {
		expect(() => new Function(guideCanvasSetup())).not.toThrow()
	})

	it('builds a welcome scene that is plain JavaScript and stays light', () => {
		const code = welcomeScene()
		expect(() => new Function('card', 'emit', code)).not.toThrow()
		expect(code).toContain('lw-bricks')
		// Nothing runs each frame: an earlier scene did, and made the canvas slow.
		expect(code).not.toContain('requestAnimationFrame')
		expect(code).not.toContain('<filter')
		expect(code).toContain("emit('guide', { choice: i, label })")
	})

	it('names a guide\'s canvas and its canvas-only conversation', () => {
		expect(guideCanvasId('first-time-user')).toBe('guide-first-time-user')
		expect(standaloneConversationId('first-time-user')).toBe('canvas-first-time-user')
	})
})

describe('workbench guides', () => {
	let wb: Running
	let project: string

	beforeAll(async () => {
		project = makeProject()
		wb = await start(project)
	}, 90_000)

	afterAll(() => {
		try { wb?.proc.kill() } catch {}
		for (const d of tempDirs) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
	})

	let conversationId = ''

	it('lists guides under recipes, not among the assistants', async () => {
		const view = await (await api(wb).get('/assistants')).json()
		expect(view.assistants.some((a: any) => String(a.name).startsWith('guide:'))).toBe(false)
		expect(view.assistants.some((a: any) => a.name === 'helper')).toBe(true)
		const recipes = await (await api(wb).get('/recipes')).json()
		const guide = recipes.walkthroughs.find((g: any) => g.id === 'tour')
		expect(guide).toMatchObject({ assistant: 'guide:tour', description: 'Two questions.' })
		expect(recipes.walkthroughs.find((g: any) => g.id === 'broken')).toBeUndefined()
		expect(recipes.errors.some((e: any) => /broken/.test(e.file))).toBe(true)
	})

	it('opens a guide and plays the start node with no model, as chat frames', async () => {
		const { ws, list } = await frames(wb)
		const opened = await (await api(wb).post('/chat/open', { assistant: 'guide:tour', conversationId: 'new' })).json()
		expect(opened.ok).toBe(true)
		expect(opened.assistant).toBe('guide:tour')
		expect(opened.modelText).toBe('scripted · no model')
		conversationId = opened.conversationId
		expect(conversationId).toMatch(/^tour-/)
		await until(() => list.some((f) => f.type === 'chat-done' && f.conversationId === conversationId))
		const done = list.find((f) => f.type === 'chat-done' && f.conversationId === conversationId)
		expect(done.text).toContain('Hi there. This is wb-guide-project.')
		expect(done.text).toContain('1. A developer')
		expect(list.find((f) => f.type === 'chat-start' && f.conversationId === conversationId).text).toBe('')
		expect(list.filter((f) => f.type === 'chat-delta' && f.conversationId === conversationId).length).toBeGreaterThan(3)
		// It asked the desktop for its canvas.
		expect(list.some((f) => f.type === 'canvas-open' && f.id === 'guide-tour')).toBe(true)
		ws.close()
	})

	it('answers a typed choice and follows next nodes in one turn', async () => {
		const { ws, list } = await frames(wb)
		const sent = await (await api(wb).post('/chat/send', { assistant: 'guide:tour', conversationId, text: "I'm a dev" })).json()
		expect(sent.ok).toBe(true)
		await until(() => list.some((f) => f.type === 'chat-done'))
		const done = list.find((f) => f.type === 'chat-done')
		expect(done.text).toContain('Welcome, dev.')
		expect(done.text).toContain('One more thing.')
		expect(done.text).toContain('Name?')
		const reopened = await (await api(wb).post('/chat/open', { assistant: 'guide:tour', conversationId })).json()
		expect(reopened.messages.map((m: any) => m.role)).toEqual(['assistant', 'user', 'assistant'])
		expect(reopened.messages[1].text).toBe("I'm a dev")
		expect(reopened.guide.node).toBe('more')
		ws.close()
	})

	it('draws the card on the canvas, and a button press is an answer', async () => {
		const view = await (await api(wb).get('/canvases/guide-tour')).json()
		const key = new URL(view.url).searchParams.get('key')!
		const page = await fakePage(wb, 'guide-tour', key)
		// A fresh page gets the current card again.
		await until(() => page.got.some((m) => m.type === 'eval' && m.code.includes('window.guide.show') && m.code.includes('One more thing')))
		const shown = page.got.filter((m) => m.type === 'eval' && m.code.includes('window.guide.show')).pop()
		expect(shown.code).toMatch(/actions: \[\{ label: "Console", open: "console" \}\]/)
		expect(view.evals).toBe(0) // nothing kept in the canvas log

		const { ws, list } = await frames(wb)
		page.press({ command: 'back' })
		await until(() => list.some((f) => f.type === 'chat-done'))
		expect(list.find((f) => f.type === 'chat-start').text).toBe('back')
		expect(list.find((f) => f.type === 'chat-done').text).toContain('Who are you?')
		list.length = 0
		page.press({ choice: 1, label: 'Someone new' })
		await until(() => list.some((f) => f.type === 'chat-done'))
		expect(list.find((f) => f.type === 'chat-start').text).toBe('Someone new')
		expect(list.find((f) => f.type === 'chat-done').text).toContain('Welcome, newcomer.')
		// The node's own canvas code ran in the page.
		expect(page.got.some((m) => m.type === 'eval' && m.code.includes('window.drawn = true'))).toBe(true)
		ws.close()
		page.ws.close()
	})

	it('starts a standalone guide when its canvas links with no chat, and draws its scene', async () => {
		const { ws, list } = await frames(wb)
		const made = await (await api(wb).post('/canvases', { id: 'guide-solo', open: false })).json()
		const key = new URL(made.canvas.url).searchParams.get('key')!
		const page = await fakePage(wb, 'guide-solo', key)
		// No chat asked: the page linking is what starts it, in the guide's one canvas conversation.
		await until(() => list.some((f) => f.type === 'chat-done' && f.conversationId === 'canvas-solo'))
		await until(() => page.got.some((m) => m.type === 'eval' && m.code.includes('lw-bricks')))
		const scene = page.got.filter((m) => m.type === 'eval' && m.code.includes('lw-bricks')).pop()
		expect(scene.code).toContain('const card = {')
		expect(scene.code).toContain('Typed out.')
		expect(scene.code).not.toContain('window.guide.show(')
		// A button on the canvas answers it; the next node is a plain card.
		list.length = 0
		page.press({ choice: 0, label: 'Yes' })
		await until(() => list.some((f) => f.type === 'chat-done' && f.conversationId === 'canvas-solo'))
		expect(list.find((f) => f.type === 'chat-done').text).toContain('Bye.')
		await until(() => page.got.some((m) => m.type === 'eval' && m.code.includes('window.guide.show') && m.code.includes('Bye.')))
		// A guide that is not standalone stays quiet until a chat opens it.
		const quiet = await (await api(wb).post('/canvases', { id: 'guide-branchy', open: false })).json()
		const other = await fakePage(wb, 'guide-branchy', new URL(quiet.canvas.url).searchParams.get('key')!)
		await Bun.sleep(300)
		expect(other.got.some((m) => m.type === 'eval')).toBe(false)
		ws.close()
		page.ws.close()
		other.ws.close()
	})

	it('explains itself on a miss and at the end, and starts over', async () => {
		const { ws, list } = await frames(wb)
		await api(wb).post('/chat/send', { assistant: 'guide:tour', conversationId, text: 'hello?' })
		await until(() => list.some((f) => f.type === 'chat-done'))
		expect(list.find((f) => f.type === 'chat-done').text).toContain('end of the guide')
		list.length = 0
		await api(wb).post('/chat/send', { assistant: 'guide:tour', conversationId, text: 'start over' })
		await until(() => list.some((f) => f.type === 'chat-done'))
		expect(list.find((f) => f.type === 'chat-done').text).toContain('Who are you?')
		list.length = 0
		await api(wb).post('/chat/send', { assistant: 'guide:tour', conversationId, text: 'purple' })
		await until(() => list.some((f) => f.type === 'chat-done'))
		expect(list.find((f) => f.type === 'chat-done').text).toContain('not a model')
		list.length = 0
		// Free input lands in a variable.
		await api(wb).post('/chat/send', { assistant: 'guide:tour', conversationId, text: '1' })
		await until(() => list.some((f) => f.type === 'chat-done'))
		list.length = 0
		await api(wb).post('/chat/send', { assistant: 'guide:tour', conversationId, text: 'Ada' })
		await until(() => list.some((f) => f.type === 'chat-done'))
		expect(list.find((f) => f.type === 'chat-done').text).toContain('Bye, Ada.')
		ws.close()
	})

	it('reads the file again on the next message', async () => {
		writeFileSync(join(project, 'guides', 'tour.yml'), TOUR.replace('Bye, {{name}}.', 'Farewell, {{name}}.'))
		const { ws, list } = await frames(wb)
		await api(wb).post('/chat/retry', { assistant: 'guide:tour', conversationId })
		await until(() => list.some((f) => f.type === 'chat-done'))
		expect(list.find((f) => f.type === 'chat-done').text).toContain('Farewell, Ada.')
		ws.close()
	})

	it('runs tasks, branches on when, and hides choices by if', async () => {
		const { ws, list } = await frames(wb)
		const opened = await (await api(wb).post('/chat/open', { assistant: 'guide:branchy', conversationId: 'new' })).json()
		await until(() => list.some((f) => f.type === 'chat-done' && f.conversationId === opened.conversationId))
		const first = list.find((f) => f.type === 'chat-done' && f.conversationId === opened.conversationId)
		expect(first.text).toContain('the host does not have: no-such-task')
		expect(first.text).toContain('The task failed: no task no-such-task.')
		expect(first.text).toContain('1. Shown one')
		expect(first.text).not.toContain('Hidden one')
		expect(first.text).not.toContain('Should not get here')
		list.length = 0
		await api(wb).post('/chat/send', { assistant: 'guide:branchy', conversationId: opened.conversationId, text: '1' })
		await until(() => list.some((f) => f.type === 'chat-done'))
		expect(list.find((f) => f.type === 'chat-done').text).toBe('Went fast.')
		ws.close()
	})

	it('checks this machine for AI in the first-time-user guide', async () => {
		const { ws, list } = await frames(wb)
		const opened = await (await api(wb).post('/chat/open', { assistant: 'guide:first-time-user', conversationId: 'new' })).json()
		expect(opened.ok).toBe(true)
		await until(() => list.some((f) => f.type === 'chat-done' && f.conversationId === opened.conversationId), 40_000)
		expect(list.find((f) => f.type === 'chat-done' && f.conversationId === opened.conversationId).text).toContain('Are you ready to set up your AI?')
		list.length = 0
		await api(wb).post('/chat/send', { assistant: 'guide:first-time-user', conversationId: opened.conversationId, text: 'Set up my AI' })
		await until(() => list.some((f) => f.type === 'chat-done' && f.conversationId === opened.conversationId), 40_000)
		const done = list.find((f) => f.type === 'chat-done' && f.conversationId === opened.conversationId)
		expect(done.text).toContain('Here is what I found')
		expect(done.text).toContain('**Claude Code**')
		expect(done.text).toContain('**Model server**')
		expect(done.text).toContain('**Hosted endpoint**')
		expect(done.text).not.toContain('failed:')
		ws.close()
	}, 60_000)

	it('has no model to change, exports, and deletes', async () => {
		const settings = await (await api(wb).post('/chat/settings', { assistant: 'guide:tour', conversationId, provider: 'stub' })).json()
		expect(settings.ok).toBe(false)
		expect((await (await api(wb).get(`/chat/extensions?assistant=guide:tour&conversationId=${conversationId}`)).json()).features).toEqual([])
		const exported = await (await api(wb).get(`/chat/export?assistant=guide:tour&conversationId=${conversationId}`)).json()
		expect(exported.markdown).toContain('## You')
		expect(exported.markdown).toContain('Farewell, Ada.')
		expect((await (await api(wb).get('/assistants/guide:tour/conversations')).json()).conversations).toEqual([])
		const missing = await (await api(wb).post('/chat/open', { assistant: 'guide:nope', conversationId: 'new' })).json()
		expect(missing.ok).toBe(false)
		expect(missing.error).toContain('No guide "nope"')
		expect(missing.error).toContain('broken.yml')
		const removed = await (await api(wb).post('/chat/delete', { assistant: 'guide:tour', conversationId })).json()
		expect(removed.ok).toBe(true)
		const fresh = await (await api(wb).post('/chat/open', { assistant: 'guide:tour', conversationId })).json()
		expect(fresh.messages.length).toBe(0)
		expect(fresh.busy).toBe(true)
	})
})
