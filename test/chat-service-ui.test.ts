import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { AGIContainer } from '../src/agi/container.server'
import type { ChatServiceServer } from '../src/servers/chat-service'
import { chatUiHtml, chatUiPath } from '../src/servers/chat-service/ui'
import { webBundleCdnUrl } from '../src/web/runtime-bundle'

let container: AGIContainer
const servers: ChatServiceServer[] = []
let nextPort = 4860

async function makeServer(options: Record<string, any> = {}) {
	const port = await container.feature('networking').findOpenPort(nextPort)
	nextPort = port + 1
	const chat = container.server('chatService', { port, host: '127.0.0.1', cached: false, ...options }) as ChatServiceServer
	servers.push(chat)
	await chat.start()
	return { chat, url: `http://127.0.0.1:${chat.port}` }
}

beforeAll(async () => {
	container = new AGIContainer()
	await container.feature('assistantsManager').discover()
})

afterAll(async () => {
	for (const chat of servers) await chat.stop().catch(() => {})
})

describe('the chat page', () => {
	const html = chatUiHtml()

	it('is one file that loads the kit and the web runtime from its own server', () => {
		expect(html.startsWith('<!doctype html>')).toBe(true)
		expect(html).toContain('href="/_luca/desktop/kit.css"')
		expect(html).toContain("SERVER + '/_luca/web.mjs'")
		// Nothing else is loaded: no other stylesheet, no other script file.
		expect(html.match(/<link[^>]+href=/g)?.length).toBe(1)
		expect(html.match(/<script[^>]+src=/g)?.length).toBe(1)
	})

	it('talks to the chat service through the chatServiceClient and gives it page tools', () => {
		expect(html).toContain("container.client('chatServiceClient'")
		for (const tool of ['canvas_render', 'canvas_run', 'canvas_read', 'canvas_clear']) expect(html).toContain(`chat.registerTool('${tool}'`)
		// The canvas frame is sandboxed without allow-same-origin: it cannot reach the page or its token.
		expect(html).toMatch(/<iframe[^>]+sandbox="[^"]*allow-scripts[^"]*"/)
		expect(html).not.toContain('allow-same-origin')
	})

	it('has a module script that parses', () => {
		const script = html.match(/<script type="module">([\s\S]*?)<\/script>\s*<\/body>/)?.[1] ?? ''
		expect(script.length).toBeGreaterThan(1000)
		expect(() => new Bun.Transpiler({ loader: 'js' }).transformSync(script)).not.toThrow()
	})

	it('carries the basePath of the server that sends it', () => {
		expect(html).toContain('<meta name="luca-chat-base-path" content="/api/chat">')
		expect(chatUiHtml({ basePath: '/api/chat/' })).toBe(html)
		const moved = chatUiHtml({ basePath: '/talk' })
		expect(moved).toContain('<meta name="luca-chat-base-path" content="/talk">')
		expect(moved.length).toBe(html.length - '/api/chat'.length + '/talk'.length)
		// A path is text in an attribute, never markup.
		expect(chatUiHtml({ basePath: '/a"><script>' })).toContain('content="/a&quot;>&lt;script>"')
	})
})

describe('chatUiPath', () => {
	it('reads the ui option', () => {
		expect(chatUiPath(undefined)).toBeUndefined()
		expect(chatUiPath(false)).toBeUndefined()
		expect(chatUiPath('')).toBeUndefined()
		expect(chatUiPath(true)).toBe('/')
		expect(chatUiPath('/')).toBe('/')
		expect(chatUiPath('chat')).toBe('/chat')
		expect(chatUiPath('/chat/')).toBe('/chat')
	})
})

describe('chatService ui option', () => {
	it('serves nothing at the root without it', async () => {
		const { chat, url } = await makeServer()
		expect(chat.uiPath).toBeUndefined()
		expect((await fetch(url + '/')).status).toBe(404)
		expect((await fetch(url + '/_luca/web.mjs', { redirect: 'manual' })).status).toBe(404)
		// The service itself is there.
		expect((await fetch(url + '/api/chat/health')).status).toBe(200)
	})

	it('serves the page at the root, and the web runtime, with ui: true', async () => {
		const { chat, url } = await makeServer({ ui: true, token: 'sesame' })
		expect(chat.uiPath).toBe('/')
		const page = await fetch(url + '/')
		expect(page.status).toBe(200)
		expect(page.headers.get('content-type')).toContain('text/html')
		// Public with a token set: the page asks for the token itself.
		expect(await page.text()).toBe(chatUiHtml())
		expect((await fetch(url + '/api/chat/assistants')).status).toBe(401)

		// dist/browser.mjs when it is built, else a redirect to the same version on unpkg.
		const runtime = await fetch(url + '/_luca/web.mjs', { redirect: 'manual' })
		expect([200, 302]).toContain(runtime.status)
		if (runtime.status === 200) expect(runtime.headers.get('content-type')).toContain('javascript')
		else expect(runtime.headers.get('location')).toBe(webBundleCdnUrl())
		expect(webBundleCdnUrl('1.2.3')).toBe('https://unpkg.com/luca@1.2.3/dist/browser.mjs')
	})

	it('serves the page at a path, with the server basePath in it', async () => {
		const { chat, url } = await makeServer({ ui: '/chat', basePath: '/talk' })
		expect(chat.uiPath).toBe('/chat')
		expect((await fetch(url + '/')).status).toBe(404)
		const page = await fetch(url + '/chat')
		expect(page.status).toBe(200)
		expect(await page.text()).toContain('<meta name="luca-chat-base-path" content="/talk">')
		expect((await fetch(url + '/talk/health')).status).toBe(200)
	})
})
