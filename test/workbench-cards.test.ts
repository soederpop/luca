import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	normalizeBlocks, answerText, settledBlocks, checkAnswer, answerFromText,
	askUserCard, askUserResult, askUserCardFromHistory, ChatCards, type CardBlock,
} from '../src/workbench/cards'
import { messagesView, transcriptMarkdown } from '../src/workbench/chat'
import { NodeContainer } from '../src/node/container'

// Chat cards: the block rules, the chatCards feature, and an askUser
// question answered through a real host with a stand-in model.

const LUCA_ROOT = join(import.meta.dir, '..')
const CLI = join(LUCA_ROOT, 'src/cli/cli.ts')
const base = realpathSync(process.env.WORKBENCH_TEST_TMP || tmpdir())
const tempDirs: string[] = []
const cacheHome = mkdtempSync(join(base, 'luca-workbench-cards-cache-'))
tempDirs.push(cacheHome)

const ASK = { kind: 'select', question: 'Which database?', header: 'Storage', options: [{ label: 'SQLite', value: 'sqlite', recommended: true }, { label: 'Postgres', value: 'pg', description: 'A server' }], recommendation: 'It needs no server.' }

/**
 * A stand-in model: no LLM. "ask" makes it call askUser; after the tool
 * result it says what came back.
 */
const STUB_CLI = `export async function main(container: any) {
  const providers = container.feature('modelProviders')
  providers.registerLocal('stub', 'http://127.0.0.1:9/v1', 'stub-model')
  providers.registerTransport('openai-chat-completions', {
    apiMode: 'openai-chat-completions',
    async *stream(request: any) {
      const msgs = request.messages || []
      const last = msgs[msgs.length - 1]
      const user = [...msgs].reverse().find((m: any) => m.role === 'user')?.content
      const text = typeof user === 'string' ? user : JSON.stringify(user)
      if (last?.role === 'user' && /ask/i.test(text)) {
        const args = ${JSON.stringify(ASK)}
        yield { type: 'response', response: { content: '', toolCalls: [{ id: 'call_ask', name: 'askUser', arguments: args, rawArguments: JSON.stringify(args) }] } }
        return
      }
      const reply = last?.role === 'tool' ? 'Got ' + last.content : 'You said ' + text
      yield { type: 'chunk', text: reply }
      yield { type: 'response', response: { content: reply, toolCalls: [] } }
    },
  })
}
`

function makeProject(): string {
	const dir = mkdtempSync(join(base, 'luca-workbench-cards-'))
	tempDirs.push(dir)
	writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'wb-cards-project', version: '0.0.0' }))
	mkdirSync(join(dir, 'assistants', 'helper'), { recursive: true })
	writeFileSync(join(dir, 'assistants', 'helper', 'CORE.md'), '---\nprovider: stub\nmodel: stub-model\ndescription: Asks\n---\n\nYou help.\n')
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
	const proc = Bun.spawn(['bun', 'run', CLI, 'workbench'], {
		cwd, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore',
		env: { ...process.env, XDG_CACHE_HOME: cacheHome, HOME: join(cacheHome, 'home') },
	})
	const info = JSON.parse(await readFirstLine(proc))
	return { proc, port: info.port, token: info.token, base: `http://127.0.0.1:${info.port}` }
}

const client = (wb: Running) => {
	const headers = { Authorization: `Bearer ${wb.token}`, 'content-type': 'application/json' }
	return { post: async (path: string, body: any = {}) => fetch(wb.base + path, { method: 'POST', headers, body: JSON.stringify(body) }) }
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

afterAll(() => {
	for (const d of tempDirs) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
})

describe('card rules', () => {
	const choice: CardBlock = { type: 'choice', id: 'db', options: [{ value: 'sqlite', label: 'SQLite' }, { value: 'pg', label: 'Postgres' }], other: true }

	it('adds a Send button only when the card needs one', () => {
		expect(normalizeBlocks([{ type: 'text', text: 'hi' }])).toHaveLength(1)
		expect(normalizeBlocks([{ type: 'input', id: 'name' }]).at(-1)).toEqual({ type: 'buttons', buttons: [{ value: 'submit', label: 'Send' }] })
		expect(normalizeBlocks([choice]).at(-1)!.type).toBe('buttons')
		// A click on an option sends it, and there is no other field to fill.
		expect(normalizeBlocks([{ ...choice, other: false, submit: true }])).toHaveLength(1)
		const own: CardBlock[] = [choice, { type: 'buttons', buttons: [{ value: 'go', label: 'Go' }] }]
		expect(normalizeBlocks(own)).toBe(own)
	})

	it('checks an answer against the card', () => {
		expect(checkAnswer([choice], { values: { db: ['pg', 'nope'], junk: ['x'] } })).toEqual({ action: 'submit', values: { db: ['pg'] } })
		expect(checkAnswer([choice], { values: { 'db.other': ['DuckDB'] } })).toEqual({ action: 'submit', values: { 'db.other': ['DuckDB'] } })
		// A single choice is one answer: a picked option wins over typed text.
		expect(checkAnswer([choice], { values: { db: ['pg'], 'db.other': ['x'] } }).values).toEqual({ db: ['pg'] })
		expect(checkAnswer([{ ...choice, multiple: true }], { values: { db: ['pg', 'sqlite', 'pg'], 'db.other': ['x'] } }).values).toEqual({ db: ['pg', 'sqlite'], 'db.other': ['x'] })
		expect(() => checkAnswer([choice], { values: {} })).toThrow('Pick an option')
		const buttons: CardBlock = { type: 'buttons', buttons: [{ value: 'approve', label: 'Approve' }] }
		expect(checkAnswer([buttons], { action: 'approve' })).toEqual({ action: 'approve', values: {} })
		expect(() => checkAnswer([buttons], { action: 'delete' })).toThrow('no button')
		// A named button is an answer by itself, also with an empty field beside it.
		expect(checkAnswer([{ type: 'input', id: 'note' }, buttons], { action: 'approve' }).values).toEqual({})
	})

	it('reads an answer from one line of text', () => {
		expect(answerFromText([choice], '2').values).toEqual({ db: ['pg'] })
		expect(answerFromText([choice], 'sqlite').values).toEqual({ db: ['sqlite'] })
		expect(answerFromText([choice], 'DuckDB').values).toEqual({ 'db.other': ['DuckDB'] })
		expect(() => answerFromText([{ ...choice, other: false }], 'DuckDB')).toThrow('not one of')
		expect(answerFromText([{ type: 'input', id: 'port' }], ' 3000 ').values).toEqual({ port: ['3000'] })
		expect(answerFromText([{ type: 'buttons', buttons: [{ value: 'approve', label: 'Approve' }] }], 'approve').action).toBe('approve')
	})

	it('says the answer in one line and never shows a secret', () => {
		expect(answerText([choice], { action: 'submit', values: { db: ['pg'] } })).toBe('Postgres')
		expect(answerText([{ type: 'input', id: 'key', label: 'API key', secret: true }], { action: 'submit', values: { key: ['sk-123'] } })).toBe('API key: (hidden)')
		expect(answerText([{ type: 'buttons', buttons: [{ value: 'approve', label: 'Approve' }] }], { action: 'approve', values: {} })).toBe('Approve')
		expect(settledBlocks([{ type: 'text', text: 'why' }, choice], 'Postgres', false)).toEqual([{ type: 'text', text: 'why' }, { type: 'status', text: 'Postgres', tone: 'good' }])
		expect(settledBlocks([choice], '', true)).toEqual([{ type: 'status', text: 'Skipped', tone: 'muted' }])
	})

	it('builds the askUser card and its result', () => {
		const args = ASK as any
		const card = askUserCard(args)
		expect(card.title).toBe('Which database?')
		expect(card.chip).toBe('Storage')
		expect(card.blocks[0]).toMatchObject({ type: 'choice', id: 'answer', submit: true, other: true })
		expect(card.blocks[1]).toEqual({ type: 'text', text: '**Recommended:** It needs no server.' })
		expect(askUserResult(args, card, { action: 'submit', values: { answer: ['pg'] } })).toEqual({ value: 'pg', label: 'Postgres' })
		expect(askUserResult(args, card, { action: 'submit', values: { 'answer.other': ['DuckDB'] } })).toEqual({ value: 'DuckDB', label: 'DuckDB', other: true })
		const multi = { ...args, kind: 'multiselect' }
		expect(askUserResult(multi, askUserCard(multi), { action: 'submit', values: { answer: ['pg', 'sqlite'] } })).toEqual({ values: ['pg', 'sqlite'], labels: ['Postgres', 'SQLite'] })
		expect(askUserCard({ kind: 'confirm', question: 'Sure?' } as any).blocks[0]).toMatchObject({ options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }] })
		expect(askUserCard({ kind: 'text', question: 'Name?' } as any).blocks[0]).toMatchObject({ type: 'input', id: 'answer' })
	})

	it('reads a saved askUser call back as a settled card', () => {
		const answered = askUserCardFromHistory('t1', JSON.stringify(ASK), JSON.stringify({ value: 'pg', label: 'Postgres' }))!
		expect(answered).toMatchObject({ id: 't1', status: 'answered', inline: true, answerText: 'Postgres', title: 'Which database?' })
		expect(answered.blocks.at(-1)).toEqual({ type: 'status', text: 'Postgres', tone: 'good' })
		expect(askUserCardFromHistory('t2', ASK, JSON.stringify({ cancelled: true }))!.status).toBe('cancelled')
		expect(askUserCardFromHistory('t3', ASK, undefined)!.status).toBe('cancelled')
		expect(askUserCardFromHistory('t4', { nope: 1 }, '{}')).toBeNull()

		const view = messagesView([
			{ role: 'user', content: 'ask me' },
			{ role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'askUser', arguments: JSON.stringify(ASK) } }] },
			{ role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ value: 'pg', label: 'Postgres' }) },
			{ role: 'assistant', content: 'Postgres it is.' },
		])
		expect(view[1]!.tools[0]!.card).toMatchObject({ status: 'answered', answerText: 'Postgres' })
		const md = transcriptMarkdown('T', 'helper', view)
		expect(md).toContain('> **Asked:** Which database?')
		expect(md).toContain('> **Answer:** Postgres')
	})
})

describe('chatCards', () => {
	const cardsFor = (chat: string) => new NodeContainer().feature('chatCards', { chat }) as ChatCards

	it('pins, updates and removes a card', () => {
		const cards = cardsFor('c1')
		const seen: string[] = []
		cards.on('cardChanged', (card) => seen.push(`${card.id}:${card.status}`))
		cards.on('cardRemoved', (id) => seen.push(`gone:${id}`))
		const card = cards.show({ id: 'build', title: 'Building', blocks: [{ type: 'status', text: 'Step 1', progress: 0.3 }] })
		expect(card).toMatchObject({ id: 'build', status: 'open', inline: false })
		expect(cards.update('build', { blocks: [{ type: 'status', text: 'Done', tone: 'good', progress: 1 }] })!.blocks[0]).toMatchObject({ text: 'Done' })
		expect(cards.update('nope', { title: 'x' })).toBeNull()
		expect(cards.state.get('cards')).toHaveLength(1)
		expect(cards.remove('build')).toBe(true)
		expect(cards.cards).toEqual([])
		expect(seen).toEqual(['build:open', 'build:open', 'gone:build'])
	})

	it('an open card keeps its buttons: each press emits answered', () => {
		const cards = cardsFor('c2')
		const presses: string[] = []
		cards.on('answered', (id, answer) => presses.push(`${id}:${answer.action}`))
		cards.show({ id: 'plan', blocks: [{ type: 'buttons', buttons: [{ value: 'approve', label: 'Approve' }, { value: 'stop', label: 'Stop' }] }] })
		cards.answer('plan', { action: 'approve' })
		cards.answer('plan', { action: 'stop' })
		expect(presses).toEqual(['plan:approve', 'plan:stop'])
		expect(cards.card('plan')!.status).toBe('open')
	})

	it('ask waits for one answer and settles the card', async () => {
		const cards = cardsFor('c3')
		const asked = cards.ask({ title: 'Port?', blocks: [{ type: 'input', id: 'port' }] })
		const card = cards.waiting!
		expect(card.blocks.at(-1)!.type).toBe('buttons')
		await expect(cards.ask({ blocks: [{ type: 'input', id: 'x' }] })).rejects.toThrow('already waiting')
		expect(() => cards.answer(card.id, { values: {} })).toThrow('Pick an option')
		cards.answerWithText(card.id, '3000')
		expect(await asked).toEqual({ action: 'submit', values: { port: ['3000'] } })
		expect(cards.card(card.id)).toMatchObject({ status: 'answered', answerText: '3000' })
		expect(() => cards.answer(card.id, { values: { port: ['1'] } })).toThrow('answered already')
		expect(cards.waiting).toBeNull()
	})

	it('a skip, a signal and a removal each end the wait with null', async () => {
		const cards = cardsFor('c4')
		const first = cards.ask({ blocks: [{ type: 'input', id: 'a' }] })
		expect(cards.cancelWaiting()).toBe(1)
		expect(await first).toBeNull()
		expect(cards.cards[0]!.blocks).toEqual([{ type: 'status', text: 'Skipped', tone: 'muted' }])

		const stop = new AbortController()
		const second = cards.ask({ blocks: [{ type: 'input', id: 'a' }] }, { signal: stop.signal, inline: true })
		stop.abort()
		expect(await second).toBeNull()

		const third = cards.ask({ id: 'q', blocks: [{ type: 'input', id: 'a' }] })
		cards.remove('q')
		expect(await third).toBeNull()

		// The settled question of a tool call goes when its turn ends; a pinned card stays.
		cards.show({ id: 'pin', blocks: [{ type: 'text', text: 'x' }] })
		cards.forgetSettled()
		expect(cards.cards.map((c) => c.id)).toEqual([cards.cards[0]!.id, 'pin'])
		expect(cards.cards[0]!.inline).toBe(false)
	})

	it('askUser asks in a card and returns what the model reads', async () => {
		const cards = cardsFor('c5')
		const tools = cards.toTools()
		expect(Object.keys(tools.schemas)).toEqual(['askUser'])
		const result = tools.handlers.askUser!(ASK)
		expect(cards.waiting).toMatchObject({ inline: true, title: 'Which database?' })
		cards.answer(cards.waiting!.id, { values: { answer: ['sqlite'] } })
		expect(await result).toEqual({ value: 'sqlite', label: 'SQLite' })

		const skipped = tools.handlers.askUser!({ kind: 'confirm', question: 'Sure?' })
		cards.cancelWaiting()
		expect(await skipped).toEqual({ cancelled: true })
		expect(await tools.handlers.askUser!({ kind: 'select', question: 'Which?' })).toEqual({ error: "kind 'select' needs options" })
		expect((await tools.handlers.askUser!({ kind: 'nope' })).error).toBeTruthy()
	})
})

describe('a real host', () => {
	let wb: Running
	let api: ReturnType<typeof client>

	beforeAll(async () => {
		wb = await start(makeProject())
		api = client(wb)
	}, 120000)

	afterAll(() => { try { wb?.proc.kill() } catch {} })

	const open = async () => (await (await api.post('/chat/open', { assistant: 'helper' })).json()) as any
	const waitingCard = (sock: { got: any[] }, from: number) => sock.got.slice(from).filter((f) => f.type === 'chat-tool' && f.tool?.card).at(-1)?.tool.card
	const ended = (sock: { got: any[] }, from: number) => sock.got.slice(from).find((f) => f.type === 'chat-done' || f.type === 'chat-error')

	it('gives every chat askUser', async () => {
		expect((await open()).tools).toContain('askUser')
	})

	it('a question rides on its tool call, waits, and the answer goes to the model', async () => {
		const sock = await frames(wb)
		const chat = await open()
		const id = chat.conversationId
		expect(chat.cards).toEqual([])
		expect((await (await api.post('/chat/send', { assistant: 'helper', conversationId: id, text: 'ask me' })).json()).ok).toBe(true)
		expect(await until(() => waitingCard(sock, 0)?.status === 'waiting')).toBe(true)
		const card = waitingCard(sock, 0)
		expect(card).toMatchObject({ title: 'Which database?', chip: 'Storage', inline: true })
		expect(card.blocks[0].options.map((o: any) => o.label)).toEqual(['SQLite', 'Postgres'])
		// A tile that opens now gets the question with the reply in flight.
		expect((await (await api.post('/chat/open', { assistant: 'helper', conversationId: id })).json()).live.tools[0].card.status).toBe('waiting')

		const refused = await api.post('/chat/card', { assistant: 'helper', conversationId: id, cardId: card.id, values: {} })
		expect(refused.status).toBe(400)
		expect((await refused.json()).error).toContain('Pick an option')
		const answered = await (await api.post('/chat/card', { assistant: 'helper', conversationId: id, cardId: card.id, action: 'submit', values: { answer: ['pg'] } })).json()
		expect(answered).toEqual({ ok: true, answer: { action: 'submit', values: { answer: ['pg'] } } })

		expect(await until(() => !!ended(sock, 0))).toBe(true)
		expect(ended(sock, 0)).toMatchObject({ type: 'chat-done', text: 'Got {"value":"pg","label":"Postgres"}' })
		expect(waitingCard(sock, 0)).toMatchObject({ status: 'answered', answerText: 'Postgres' })
		// Saved: a reopen draws the same settled card from the history.
		const again = await (await api.post('/chat/open', { assistant: 'helper', conversationId: id })).json()
		expect(again.messages[1].tools[0].card).toMatchObject({ status: 'answered', answerText: 'Postgres', title: 'Which database?' })
		expect((await api.post('/chat/card', { assistant: 'helper', conversationId: id, text: '1' })).status).toBe(409)
		sock.close()
	}, 60000)

	it('answers the waiting card from one line of text, and skips one', async () => {
		const sock = await frames(wb)
		const id = (await open()).conversationId
		await api.post('/chat/send', { assistant: 'helper', conversationId: id, text: 'ask me' })
		expect(await until(() => waitingCard(sock, 0)?.status === 'waiting')).toBe(true)
		expect((await (await api.post('/chat/card', { assistant: 'helper', conversationId: id, text: 'DuckDB' })).json()).answer.values).toEqual({ 'answer.other': ['DuckDB'] })
		expect(await until(() => !!ended(sock, 0))).toBe(true)
		expect(ended(sock, 0).text).toContain('"other":true')

		const from = sock.got.length
		await api.post('/chat/send', { assistant: 'helper', conversationId: id, text: 'ask again' })
		expect(await until(() => waitingCard(sock, from)?.status === 'waiting')).toBe(true)
		expect(await (await api.post('/chat/card', { assistant: 'helper', conversationId: id, cancel: true })).json()).toEqual({ ok: true, cancelled: true })
		expect(await until(() => !!ended(sock, from))).toBe(true)
		expect(ended(sock, from).text).toBe('Got {"cancelled":true}')
		expect(waitingCard(sock, from).status).toBe('cancelled')
		sock.close()
	}, 60000)

	it('a stopped reply skips its question', async () => {
		const sock = await frames(wb)
		const id = (await open()).conversationId
		await api.post('/chat/send', { assistant: 'helper', conversationId: id, text: 'ask me' })
		expect(await until(() => waitingCard(sock, 0)?.status === 'waiting')).toBe(true)
		expect((await (await api.post('/chat/stop', { assistant: 'helper', conversationId: id })).json()).stopped).toBe(true)
		expect(await until(() => !!ended(sock, 0))).toBe(true)
		expect(ended(sock, 0)).toMatchObject({ type: 'chat-done', aborted: true })
		expect(waitingCard(sock, 0).status).toBe('cancelled')
		expect((await api.post('/chat/card', { assistant: 'helper', conversationId: 'nope', text: 'x' })).status).toBe(404)
		sock.close()
	}, 60000)
})
