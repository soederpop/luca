import { describe, expect, it } from 'bun:test'
import { checkPackage, entryFiles } from '../scripts/lib/check-package'
import pkg from '../package.json'

const good = [
	...entryFiles(pkg).map((path) => ({ path: path.replace('*', 'x'), size: 1 })),
	{ path: 'dist/worker.mjs', size: 1 },
	{ path: 'dist/canvas-vendor/excalidraw.mjs', size: 1 },
]
const withFile = (path: string, size = 1, text?: string) => checkPackage(pkg, [...good, { path, size, text }])

describe('checkPackage', () => {
	it('accepts a package with only its entry files', () => expect(checkPackage(pkg, good)).toEqual([]))

	it('rejects files that leaked into earlier releases', () => {
		for (const path of ['scripts/anything.sh', 'dist/luca.prev', 'dist/browser.js', '.env', 'design/a.html']) {
			expect(withFile(path)).toEqual([`not allowed in the package: ${path}`])
		}
	})

	it('rejects secrets, big files and unbuilt stubs', () => {
		expect(withFile('src/a.ts', 1, `key = "ghp_${'a'.repeat(36)}"`)[0]).toContain('secret')
		expect(withFile('src/a.ts', 40e6)[0]).toContain('too big')
		expect(withFile('src/bootstrap/generated.ts', 1, '// Stub written by x')[0]).toContain('stub')
	})

	it('rejects a package without a file its exports name', () => {
		expect(checkPackage(pkg, good.filter((f) => f.path !== 'dist/browser.mjs'))).toEqual(['missing: dist/browser.mjs'])
	})
})

describe('package.json', () => {
	it('lists what it ships', () => {
		expect((pkg as any).files).toContain('src')
		expect((pkg as any).files).not.toContain('dist')
		expect((pkg as any).files).not.toContain('scripts')
	})
})
