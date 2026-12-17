import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

// lucaPortfolio's copyHelpers through a real host with a stand-in model: one
// question in the chat, and the `copy` event only after a yes. Luca Desktop
// makes the copy; here the test writes the files in its place.

const ROOT = join(import.meta.dir, '..')
const CLI = join(ROOT, 'src/cli/cli.ts')
const dirs: string[] = []
const scratch = (name: string) => {
	const dir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), name)))
	dirs.push(dir)
	return dir
}

const put = (root: string, file: string, text: string) => {
	mkdirSync(dirname(join(root, file)), { recursive: true })
	writeFileSync(join(root, file), text)
}

const feature = (id: string, extra = '') => `import { Feature } from 'luca'
/** The ${id} feature. */
export class C${id} extends Feature {
  static override stability = 'experimental' as const
  static { Feature.register(this, '${id}') }
  ${extra}
}
export default C${id}
`

let work: string, shop: string, poker: string, portfolio: string
let proc: ReturnType<typeof Bun.spawn>
let base: string, headers: Record<string, string>
let ws: WebSocket
const frames: any[] = []

const post = async (path: string, body: any) => (await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) })).json() as any
async function until<T>(find: () => T | undefined | null | false, ms = 20000): Promise<T> {
	const deadline = Date.now() + ms
	for (;;) {
		const found = find()
		if (found) return found
		if (Date.now() > deadline) throw new Error('timed out; frames: ' + frames.map((f) => f.type).join(' '))
		await Bun.sleep(25)
	}
}

beforeAll(async () => {
	work = scratch('wb-portfolio-work-')
	shop = join(work, 'shop')
	poker = join(work, 'poker')
	// Known by luca.yml alone: no package.json, no luca.cli.ts.
	put(shop, 'luca.yml', 'name: shop\ndescription: Sells bikes\n')
	put(shop, 'features/greeter.ts', feature('greeter', `hi() { return this.container.feature('helperOfGreeter') }`))
	put(shop, 'features/helper-of-greeter.ts', feature('helperOfGreeter'))
	put(shop, 'features/counter.ts', feature('counter', `key() { return process.env.COUNTER_KEY }`))
	put(shop, 'notes.txt', 'not a helper')
	put(poker, 'luca.yml', 'name: poker\n')
	put(poker, 'features/counter.ts', feature('counter', '// poker has its own'))

	portfolio = scratch('wb-portfolio-')
	cpSync(join(ROOT, 'apps/desktop/portfolio'), portfolio, { recursive: true })
	writeFileSync(join(portfolio, 'portfolio.yml'), `roots:\n  - ${work}\nnewProjectsFolder: ${work}\nskip: []\n`)
	const core = join(portfolio, 'assistants/lucaPortfolio/CORE.md')
	const prompt = readFileSync(core, 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '')
	writeFileSync(core, `---\nprovider: stub\nmodel: stub-model\n---\n${prompt}`)
	// "copy <json>" makes the model call copyHelpers with that JSON, then say the result.
	writeFileSync(join(portfolio, 'luca.cli.ts'), `export async function main(container: any) {
  const providers = container.feature('modelProviders')
  providers.registerLocal('stub', 'http://127.0.0.1:9/v1', 'stub-model')
  providers.registerTransport('openai-chat-completions', {
    apiMode: 'openai-chat-completions',
    async *stream(request: any) {
      const last = (request.messages || []).at(-1)
      const text = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content)
      if (last?.role === 'user') {
        const raw = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
        yield { type: 'response', response: { content: '', toolCalls: [{ id: 'c1', name: 'copyHelpers', arguments: JSON.parse(raw), rawArguments: raw }] } }
        return
      }
      yield { type: 'chunk', text }
      yield { type: 'response', response: { content: text, toolCalls: [] } }
    },
  })
}
`)
	const home = scratch('wb-portfolio-home-')
	proc = Bun.spawn(['bun', 'run', CLI, 'workbench'], {
		cwd: portfolio, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore',
		env: { ...process.env, HOME: home, XDG_CACHE_HOME: join(home, 'cache'), LUCA_PLUGINS: '' },
	})
	const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
	let line = ''
	while (!line.includes('\n')) {
		const { value, done } = await reader.read()
		if (done) throw new Error('the host ended early: ' + line)
		line += new TextDecoder().decode(value)
	}
	const info = JSON.parse(line.split('\n')[0]!)
	base = `http://127.0.0.1:${info.port}`
	headers = { Authorization: `Bearer ${info.token}`, 'content-type': 'application/json' }
	ws = new WebSocket(`ws://127.0.0.1:${info.port}/ws?token=${info.token}`)
	ws.onmessage = (e) => { frames.push(JSON.parse(String(e.data))) }
	await until(() => frames.some((f) => f.type === 'hello'))
}, 120000)

afterAll(() => {
	try { ws?.close() } catch {}
	try { proc?.kill() } catch {}
	for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const assistant = 'lucaPortfolio'
/** Ask for a copy in a new chat, and wait for its card, or for the end when there is none. */
async function ask(args: any) {
	frames.length = 0
	const { conversationId } = await post('/chat/open', { assistant })
	await post('/chat/send', { assistant, conversationId, text: 'copy ' + JSON.stringify(args) })
	const card = () => frames.filter((f) => f.type === 'chat-tool' && f.tool?.card).at(-1)?.tool
	const done = () => frames.find((f) => f.type === 'chat-done' || f.type === 'chat-error')
	await until(() => card() || done())
	return {
		tool: card(),
		answer: (action: string) => post('/chat/card', { assistant, conversationId, cardId: card().card.id, action, values: {} }),
		result: async () => JSON.parse((await until(done)).text),
	}
}
const copyEvents = () => frames.filter((f) => f.type === 'event' && f.name === 'copy')

describe('copyHelpers', () => {
	it('asks once, on its own tool call, with every file and what it replaces; a no writes nothing', async () => {
		const chat = await ask({ from: 'shop', to: 'poker', files: ['features/greeter.ts', 'features/counter.ts'] })
		expect(chat.tool.name).toBe('copyHelpers')
		expect(chat.tool.card.title).toContain('Copy 2 helpers from')
		expect(chat.tool.card.blocks[0].rows).toEqual([
			{ label: 'features/greeter.ts', value: 'new' },
			{ label: 'features/counter.ts', value: 'replaces a different file' },
		])
		expect(copyEvents()).toEqual([])
		await chat.answer('no')
		expect(await chat.result()).toMatchObject({ copied: false, reason: expect.stringContaining('said no') })
		expect(copyEvents()).toEqual([])
		expect(existsSync(join(poker, 'features/greeter.ts'))).toBe(false)
	}, 60000)

	it('a yes sends the copy to Luca Desktop, and the tool reports the files that landed', async () => {
		const chat = await ask({ from: 'shop', to: 'poker', files: ['features/greeter.ts', 'features/counter.ts', 'notes.txt'] })
		await chat.answer('copy')
		const event = await until(() => copyEvents()[0])
		expect(event).toMatchObject({ registry: 'features', id: 'portfolio' })
		const body = event.args[0]
		expect(body.target).toBe(poker)
		// The yes covers the file the card named, and no other.
		expect(body.replaces).toEqual([join(poker, 'features/counter.ts')])
		expect(body.changes).toEqual([
			{ registry: 'features', id: 'greeter', file: join(shop, 'features/greeter.ts'), root: shop },
			{ registry: 'features', id: 'counter', file: join(shop, 'features/counter.ts'), root: shop },
		])
		for (const c of body.changes) cpSync(c.file, join(poker, c.file.slice(shop.length + 1)))
		const result = await chat.result()
		expect(result).toMatchObject({ copied: true, written: ['features/greeter.ts', 'features/counter.ts'], notHelpers: ['notes.txt'], envVars: ['COUNTER_KEY'] })
		expect(result.helperDeps).toEqual([{ helper: 'features/helperOfGreeter', file: 'features/helper-of-greeter.ts' }])
	}, 60000)

	it('does not ask when the files are there already', async () => {
		const chat = await ask({ from: 'shop', to: 'poker', files: ['features/greeter.ts'] })
		expect(chat.tool).toBeUndefined()
		expect(await chat.result()).toMatchObject({ copied: false, reason: expect.stringContaining('has the same files already') })
	}, 60000)
})
