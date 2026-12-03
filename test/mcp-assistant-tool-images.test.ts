import { describe, it, expect } from 'bun:test'
import { AGIContainer } from '../src/agi/container.server'
import { executeAssistantTool } from '../src/commands/mcp'

const RED = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const BLUE = 'Ymx1ZQ=='
const dataUrl = (b64: string) => `data:image/png;base64,${b64}`

async function setup(handler: (args: any) => Promise<any>) {
	const container = new AGIContainer()
	const asst = container.feature('assistant', { systemPrompt: 'test', provider: 'openai', model: 'gpt-5' } as any) as any
	asst.addTool('shot', handler)
	await asst.start()
	const call = (args: any = {}) => executeAssistantTool(container, asst, 'shot', asst.tools.shot, args)
	return { asst, call }
}

describe('luca mcp --assistant: tool images', () => {
	it('returns the picture as MCP image content', async () => {
		const { call } = await setup(async () => ({ path: 'a.png', images: [dataUrl(RED)] }))
		const result = await call()
		expect(result.content[0].text).toContain('1 image(s) attached')
		expect(result.content[0].text).not.toContain(RED)
		expect(result.content.at(-1)).toEqual({ type: 'image', mimeType: 'image/png', data: RED })
	})

	it('keeps parallel calls apart', async () => {
		const { call } = await setup(async ({ data, wait }) => {
			await Bun.sleep(wait)
			return { images: [dataUrl(data)] }
		})
		const [a, b] = await Promise.all([call({ data: RED, wait: 20 }), call({ data: BLUE, wait: 1 })])
		const pictures = (r: any) => r.content.filter((c: any) => c.type === 'image').map((c: any) => c.data)
		expect(pictures(a)).toEqual([RED])
		expect(pictures(b)).toEqual([BLUE])
	})

	it('sends the vision description when a delegate replaces the picture', async () => {
		const { asst, call } = await setup(async () => ({ images: [dataUrl(RED)] }))
		asst.conversation.imageDelegate = async (parts: any[]) => parts.map(p => p.type === 'image_url' ? { type: 'text', text: 'a red pixel' } : p)
		const result = await call()
		expect(result.content.every((c: any) => c.type === 'text')).toBe(true)
		expect(result.content.at(-1).text).toBe('a red pixel')
	})

	it('downloads a web URL, and says so when it cannot', async () => {
		const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => req.url.endsWith('.png')
			? new Response(Buffer.from(RED, 'base64'), { headers: { 'content-type': 'image/png' } })
			: new Response('no', { status: 404 }) })
		try {
			const base = `http://127.0.0.1:${server.port}`
			const { call } = await setup(async () => ({ images: [`${base}/x.png`, `${base}/gone`] }))
			const result = await call()
			expect(result.content.at(-2)).toEqual({ type: 'image', mimeType: 'image/png', data: RED })
			expect(result.content.at(-1).text).toContain('Image not delivered')
		} finally {
			server.stop(true)
		}
	})

	it('leaves a plain result as text', async () => {
		const { call } = await setup(async () => ({ ok: true }))
		expect(await call()).toBe('{"ok":true}')
	})
})
