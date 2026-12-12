/**
 * Docs for helpers that come from a file: the project's, a plugin's, a
 * borrowed one. Their JSDoc is only known after `luca introspect` writes a
 * generated file, which most projects never run, so the workbench showed
 * bare method names. This reads the one source file instead, when it is
 * first asked for and again after an edit. Nothing is written.
 */
import { setBuildTimeData } from '../introspection/index.js'
import type { HelperOrigin } from './origins.js'

const CLASS_TYPES = ['features', 'clients', 'servers']
/** Source file -> its mtime when it was read. */
const scanned = new Map<string, number>()

export async function refreshHelperDocs(container: any, registry: string, origin: HelperOrigin | undefined): Promise<void> {
	const file = origin?.file
	if (!file || origin.kind === 'builtin' || !CLASS_TYPES.includes(registry) || !/\.tsx?$/.test(file)) return
	try {
		const mtime = Number(container.feature('fs').statSync(file).mtimeMs)
		if (scanned.get(file) === mtime) return
		scanned.set(file, mtime)
		// TypeScript's parser comes with it, so load it only when a project helper is looked at.
		await import('../introspection/scan.js')
		const scanner = container.feature('introspectionScanner', { src: [file], importSource: 'luca/introspection' })
		for (const result of await scanner.scan()) setBuildTimeData(result.id, result)
	} catch (err: any) {
		// The names and signatures still come from the class.
		console.error(`[workbench] could not read the docs of ${file}: ${err?.message ?? err}`)
	}
}
