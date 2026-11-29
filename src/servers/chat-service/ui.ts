/**
 * The chat page: one HTML file that is a whole chat frontend for a
 * `chatService` server. The server's `ui` option serves it.
 *
 * - The page is `ui.html` beside this file. It is kept as a real HTML file
 *   so it reads, and copies, as the example of a Luca frontend it is. The
 *   import below carries it into the compiled binary.
 * - `GET /_luca/web.mjs` is the Luca web runtime the page imports
 *   (`dist/browser.mjs` on this machine, else the same version from unpkg).
 *
 * The page uses `container.client('chatServiceClient')` against its own origin.
 */
import page from './ui.html' with { type: 'text' }
import { WEB_RUNTIME_ROUTE, findWebBundle, webBundleCdnUrl } from '../../web/runtime-bundle.js'

const DEFAULT_BASE_PATH = '/api/chat'
/** The tag in the page that names the server's REST prefix. */
const BASE_PATH_META = `<meta name="luca-chat-base-path" content="${DEFAULT_BASE_PATH}">`

/** The path the `ui` option asks for: true is the root, a string is that path. Undefined when it is off. Pure. */
export function chatUiPath(ui: boolean | string | undefined | null): string | undefined {
	if (!ui) return undefined
	if (ui === true) return '/'
	const path = '/' + String(ui).trim().replace(/^\/+|\/+$/g, '')
	return path
}

/** The page. With the default basePath it is `ui.html` byte for byte; another basePath is written into its meta tag. Pure. */
export function chatUiHtml(opts: { basePath?: string } = {}): string {
	// bun's types call every `*.html` import an HTMLBundle; `type: 'text'` makes it the file's text.
	const html = page as unknown as string
	const basePath = (opts.basePath || DEFAULT_BASE_PATH).replace(/\/+$/, '') || '/'
	if (basePath === DEFAULT_BASE_PATH) return html
	const safe = basePath.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
	return html.replace(BASE_PATH_META, BASE_PATH_META.replace(DEFAULT_BASE_PATH, safe))
}

/**
 * Mount the page and the web runtime on an express app. Both are public:
 * the page holds no secret, and a chat service with a token asks for it in
 * the page.
 */
export function mountChatUi(app: any, container: any, opts: { path?: string; basePath?: string } = {}): void {
	let bundle: string | undefined | null = null

	app.get(opts.path || '/', (_req: any, res: any) => {
		res.set({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
		res.send(chatUiHtml({ basePath: opts.basePath }))
	})

	app.get(WEB_RUNTIME_ROUTE, (_req: any, res: any) => {
		if (bundle === null) bundle = findWebBundle(container)
		// No local build: the same version from unpkg.
		if (!bundle) return res.redirect(302, webBundleCdnUrl())
		// no-cache: the browser asks again each load and gets a 304 until the bundle is rebuilt.
		res.type('text/javascript')
		res.sendFile(bundle, { dotfiles: 'allow', cacheControl: false, headers: { 'cache-control': 'no-cache' } }, (err: any) => {
			if (err && !res.headersSent) res.status(500).json({ error: String(err?.message ?? err) })
		})
	})
}
