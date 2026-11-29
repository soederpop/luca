import { describe, it, expect, afterEach } from 'bun:test'
import { AGIContainer } from '../src/agi/container.server'
import type { Conversation } from '../src/agi/features/conversation'

const ORIGINAL_ENV = process.env.LUCA_SOURCE_HEADER

afterEach(() => {
	if (ORIGINAL_ENV === undefined) delete process.env.LUCA_SOURCE_HEADER
	else process.env.LUCA_SOURCE_HEADER = ORIGINAL_ENV
})

function fakeChatClient(calls: Array<{ body: any; options: any }>) {
	return {
		chat: {
			completions: {
				create: async (body: any, options: any) => {
					calls.push({ body, options })
					if (body.stream) {
						return (async function* () {
							yield { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }
						})()
					}
					return { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { total_tokens: 1 } }
				},
			},
		},
	}
}

function makeConversation(opts: Record<string, any> = {}, calls: Array<{ body: any; options: any }> = []) {
	const container = new AGIContainer()
	container.feature('modelProviders').registerProfile({
		id: 'fake-chat',
		apiMode: 'openai-chat-completions',
		auth: 'none',
		baseURL: 'http://localhost:9999/v1',
		defaultModel: 'fake-model',
		providerOptions: { client: fakeChatClient(calls) },
	})
	return container.feature('conversation', { cached: false, provider: 'fake-chat', ...opts }) as Conversation
}

describe('X-Luca-Source header', () => {
	it('is off by default', () => {
		delete process.env.LUCA_SOURCE_HEADER
		expect(makeConversation().sourceHeaders).toBeUndefined()
	})

	it('turns on with LUCA_SOURCE_HEADER=1 and reports project, assistant, and conversation id', () => {
		process.env.LUCA_SOURCE_HEADER = '1'
		const conv = makeConversation({ id: 'conv-123', sourceAssistant: 'researcher' })
		const value = conv.sourceHeaders!['X-Luca-Source']
		expect(value).toMatch(/^project=[^;]+; assistant=researcher; conversation=conv-123$/)
	})

	it('treats LUCA_SOURCE_HEADER=0 as off', () => {
		process.env.LUCA_SOURCE_HEADER = '0'
		expect(makeConversation().sourceHeaders).toBeUndefined()
	})

	it('lets an explicit sourceHeader option win over the env var', () => {
		process.env.LUCA_SOURCE_HEADER = '1'
		expect(makeConversation({ sourceHeader: false }).sourceHeaders).toBeUndefined()
		delete process.env.LUCA_SOURCE_HEADER
		expect(makeConversation({ sourceHeader: true }).sourceHeaders).toBeDefined()
	})

	it('URL-encodes values so non-ASCII names cannot break the request', () => {
		const conv = makeConversation({ sourceHeader: true, sourceAssistant: 'café; x=y' })
		expect(conv.sourceHeaders!['X-Luca-Source']).toContain('assistant=caf%C3%A9%3B%20x%3Dy')
	})

	it('sends the header on the HTTP request when enabled', async () => {
		const calls: Array<{ body: any; options: any }> = []
		const conv = makeConversation({ id: 'conv-abc', sourceHeader: true, sourceAssistant: 'helper' }, calls)
		await conv.ask('hi')
		expect(calls.length).toBeGreaterThan(0)
		expect(calls[0].options?.headers?.['X-Luca-Source']).toContain('conversation=conv-abc')
		expect(calls[0].options?.headers?.['X-Luca-Source']).toContain('assistant=helper')
	})

	it('sends no extra header when disabled', async () => {
		delete process.env.LUCA_SOURCE_HEADER
		const calls: Array<{ body: any; options: any }> = []
		await makeConversation({}, calls).ask('hi')
		expect(calls[0].options?.headers).toBeUndefined()
	})
})
