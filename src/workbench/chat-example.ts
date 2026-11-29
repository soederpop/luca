/**
 * The chat example: one HTML page that is a whole chat frontend for a
 * `chatService` server, served by every chat service the workbench starts.
 *
 * - `GET /` (and `/example.html`): the page, `chat-example.html` beside
 *   this file. It is kept as a real HTML file so it reads, and copies, as
 *   the example it is. The import below carries it into the compiled binary.
 * - `GET /_luca/web.mjs`: the Luca web runtime the page imports
 *   (`dist/browser.mjs` on this machine, else the same version from unpkg).
 *
 * The page uses `container.client('chatService')` with no options but the
 * server's own origin, so it needs nothing from the workbench host: no
 * token of the host, no route of the host.
 */
import page from './chat-example.html' with { type: 'text' }
import { findWebBundle } from './canvas.js'

/** Where the page is, on a chat service's own origin. */
export const CHAT_EXAMPLE_ROUTES = ['/', '/example.html']
/** Where the page finds the Luca web runtime. */
export const WEB_RUNTIME_ROUTE = '/_luca/web.mjs'

/** The page, byte for byte. */
export function chatExampleHtml(): string {
	// bun's types call every `*.html` import an HTMLBundle; `type: 'text'` makes it the file's text.
	return page as unknown as string
}

/**
 * Mount the page and the web runtime on an express app. Both are public:
 * the page holds no secret, and a chat service with a token asks for it in
 * the page.
 */
export function mountChatExample(app: any, container: any, opts: { lucaVersion?: string } = {}): void {
	let bundle: string | undefined | null = null

	app.get(CHAT_EXAMPLE_ROUTES, (_req: any, res: any) => {
		res.set({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
		res.send(chatExampleHtml())
	})

	app.get(WEB_RUNTIME_ROUTE, (_req: any, res: any) => {
		if (bundle === null) bundle = findWebBundle(container)
		if (!bundle) {
			// No local build: the same version from unpkg.
			return res.redirect(302, `https://unpkg.com/luca@${opts.lucaVersion || 'latest'}/dist/browser.mjs`)
		}
		// no-cache: the browser asks again each load and gets a 304 until the bundle is rebuilt.
		res.type('text/javascript')
		res.sendFile(bundle, { dotfiles: 'allow', cacheControl: false, headers: { 'cache-control': 'no-cache' } }, (err: any) => {
			if (err && !res.headersSent) res.status(500).json({ error: String(err?.message ?? err) })
		})
	})
}
