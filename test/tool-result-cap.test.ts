import { describe, it, expect } from 'bun:test'
import { AGIContainer } from '../src/agi/container.server'
import type { Conversation } from '../src/agi/features/conversation'
import os from 'os'
import { join } from 'path'
import { mkdtempSync, writeFileSync } from 'fs'

function makeConversation(opts: Record<string, any> = {}) {
	const container = new AGIContainer()
	const providers = container.feature('modelProviders')
	// Pin the provider so the fake transport below runs, not the machine's default.
	const conv = container.feature('conversation', { provider: 'openai', model: 'gpt-5', api: 'chat', ...opts }) as Conversation
	return { providers, conv }
}

/** Transport that asks for one `dump` tool call, then answers with final text. */
function installToolCallingTransport(providers: any) {
	const requests: any[] = []
	providers.registerTransport('openai-chat-completions', {
		apiMode: 'openai-chat-completions',
		async *stream(request: any) {
			requests.push(request)
			if (requests.length === 1) {
				yield {
					type: 'response',
					response: { content: '', toolCalls: [{ id: 'call_1', name: 'dump', arguments: {}, rawArguments: '{}' }] },
				} as const
				return
			}
			yield { type: 'response', response: { content: 'done', toolCalls: [] } } as const
		},
	})
	return requests
}

describe('tool result size cap', () => {
	it('cuts an oversized result before it enters the history', async () => {
		const { providers, conv } = makeConversation({ maxToolResultChars: 1000 })
		installToolCallingTransport(providers)

		conv.addTool('dump', {
			description: 'Return a lot of text',
			parameters: { type: 'object', properties: {} },
			handler: async () => 'x'.repeat(7_100_000),
		})

		const truncated: any[] = []
		conv.on('toolResultTruncated', (tool: string, full: number, max: number) => truncated.push([tool, full, max]))

		expect(await conv.ask('go')).toBe('done')

		const toolMessage = conv.messages.find(m => m.role === 'tool') as any
		expect(toolMessage.content.startsWith('x'.repeat(1000))).toBe(true)
		expect(toolMessage.content.length).toBeLessThan(1300)
		expect(toolMessage.content).toContain('showing the first 1000 of 7100000 characters')
		expect(truncated).toEqual([['dump', 7_100_000, 1000]])
	})

	it('defaults to 100000 characters and leaves smaller results untouched', () => {
		const { conv } = makeConversation()
		expect(conv.maxToolResultChars).toBe(100_000)

		const fits = 'y'.repeat(100_000)
		expect(conv.serializeToolResult('t', fits)).toBe(fits)

		const big = conv.serializeToolResult('t', { rows: 'z'.repeat(200_000) })
		expect(big.length).toBeLessThan(100_300)
		expect(big).toContain('[t result truncated')
	})

	it('a value of 0 or less disables the cap', () => {
		const big = 'x'.repeat(300_000)
		expect(makeConversation({ maxToolResultChars: 0 }).conv.serializeToolResult('t', big)).toBe(big)
		expect(makeConversation({ maxToolResultChars: -1 }).conv.serializeToolResult('t', big)).toBe(big)
	})
})

describe('search tools on files with very long lines', () => {
	const dir = mkdtempSync(join(os.tmpdir(), 'luca-long-lines-'))
	// One JSONL line of 200k characters, the shape of a saved session log
	writeFileSync(join(dir, 'log.jsonl'), `{"needle":"${'a'.repeat(200_000)}"}\n{"needle":"short"}\n`)

	it('searchFiles cuts each matched line', async () => {
		const container = new AGIContainer({ cwd: dir })
		const out = await container.feature('fileTools').searchFiles({ pattern: 'needle' })
		const matches = JSON.parse(out)

		expect(matches).toHaveLength(2)
		expect(out.length).toBeLessThan(2000)
		expect(matches[0].content).toContain('more characters on this line')
		expect(matches[1].content).toBe('{"needle":"short"}')
	})

	it('rg previews long lines unless the caller sets a column limit', async () => {
		const container = new AGIContainer({ cwd: dir })
		const tools = container.feature('codingTools')
		if (!container.feature('grep').hasRipgrep) return

		const capped = await tools.rg({ args: 'needle log.jsonl' })
		expect(capped.length).toBeLessThan(2000)
		expect(capped).toContain('short')

		const own = await tools.rg({ args: '--max-columns=50 needle log.jsonl' })
		expect(own.length).toBeLessThan(400)
	})
})
