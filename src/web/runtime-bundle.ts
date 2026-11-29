/**
 * Where a Luca server finds the web runtime (`dist/browser.mjs`, what a page
 * imports as `luca/web`) to hand to its own pages, so a page needs no CDN
 * and always gets the runtime of the server it talks to.
 *
 * Node only: nothing the browser bundle imports may import this file.
 */
import pkg from '../../package.json'

/** The route a Luca server serves the web runtime at. */
export const WEB_RUNTIME_ROUTE = '/_luca/web.mjs'

/** The web runtime file on this machine, if there is one. */
export function findWebBundle(container: any): string | undefined {
	const fs = container.feature('fs')
	const paths = container.paths
	const candidates: string[] = []
	if (process.env.LUCA_WEB_BUNDLE) candidates.push(process.env.LUCA_WEB_BUNDLE)
	// A compiled `dist/luca` has `dist/browser.mjs` beside it.
	try { candidates.push(paths.resolve(paths.dirname(process.execPath), 'browser.mjs')) } catch {}
	// Run from source: `<repo>/src/web/runtime-bundle.ts` -> `<repo>/dist/browser.mjs`.
	try {
		const here = new URL(import.meta.url)
		if (here.protocol === 'file:') candidates.push(paths.resolve(decodeURIComponent(here.pathname), '..', '..', '..', 'dist', 'browser.mjs'))
	} catch {}
	try { candidates.push(paths.resolve(container.feature('os').homedir, '.luca', 'web', 'browser.mjs')) } catch {}
	return candidates.find((p) => { try { return fs.exists(p) && !fs.isDirectory(p) } catch { return false } })
}

/** The same runtime on unpkg, for a machine with no local build. Pure. */
export function webBundleCdnUrl(version: string = String((pkg as any).version || 'latest')): string {
	return `https://unpkg.com/luca@${version}/dist/browser.mjs`
}
