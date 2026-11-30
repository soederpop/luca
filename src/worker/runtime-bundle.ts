/**
 * Finds or builds the Worker runtime: `src/worker/index.ts` compiled into one
 * ES module (`dist/worker.mjs`). `luca deploy` uploads that file next to the
 * project's own code, so a project needs no copy of luca in node_modules.
 *
 * Node only: nothing the Worker bundle imports may import this file.
 */

import pkg from '../../package.json'

/** The file name the runtime is uploaded under, and what project code imports it as. */
export const WORKER_RUNTIME_MODULE = 'luca-worker.mjs'

/** The prebuilt runtime on this machine, if there is one. */
export function findWorkerBundle(container: any): string | undefined {
	const fs = container.feature('fs')
	const paths = container.paths
	const candidates: string[] = []
	if (process.env.LUCA_WORKER_BUNDLE) candidates.push(process.env.LUCA_WORKER_BUNDLE)
	// A compiled `dist/luca` has `dist/worker.mjs` beside it.
	try { candidates.push(paths.resolve(paths.dirname(process.execPath), 'worker.mjs')) } catch {}
	try { candidates.push(paths.resolve(container.feature('os').homedir, '.luca', 'worker', 'worker.mjs')) } catch {}
	return candidates.find((p) => { try { return fs.exists(p) && !fs.isDirectory(p) } catch { return false } })
}

/** The same runtime on unpkg, for a machine with no local copy. Pure. */
export function workerBundleCdnUrl(version: string = String((pkg as any).version || 'latest')): string {
	return `https://unpkg.com/luca@${version}/dist/worker.mjs`
}

/**
 * Download the runtime that matches this luca version and keep it under
 * `~/.luca/worker/`, so the next deploy finds it locally.
 *
 * @returns The runtime as ES module text
 * @throws When the download fails or the file is not the runtime
 */
export async function downloadWorkerBundle(container: any): Promise<string> {
	const url = workerBundleCdnUrl()
	const response = await fetch(url)
	if (!response.ok) throw new Error(`Could not download the luca Worker runtime from ${url} (HTTP ${response.status})`)
	const code = await response.text()
	if (!code.includes('createWorker')) throw new Error(`${url} did not return the luca Worker runtime`)
	try {
		const fs = container.feature('fs')
		const target = container.paths.resolve(container.feature('os').homedir, '.luca', 'worker', 'worker.mjs')
		fs.ensureFile(target, code, true)
	} catch {
		// A read-only home folder only costs the next deploy another download.
	}
	return code
}

/** `<repo>/src/worker`, when luca runs from source. Undefined inside the compiled binary. */
export function workerSourceDir(container: any): string | undefined {
	try {
		const here = new URL(import.meta.url)
		if (here.protocol !== 'file:') return undefined
		const dir = container.paths.dirname(decodeURIComponent(here.pathname))
		return container.feature('fs').exists(container.paths.resolve(dir, 'index.ts')) ? dir : undefined
	} catch {
		return undefined
	}
}

/**
 * Compile the runtime from source. Works only where `Bun.build` exists, which
 * is when luca runs under bun from a checkout. The compiled binary does not
 * have the bundler and uses the prebuilt file instead.
 *
 * @returns The runtime as ES module text
 */
export async function buildWorkerRuntime(sourceDir: string): Promise<string> {
	const bun = (globalThis as any).Bun
	if (typeof bun?.build !== 'function') {
		throw new Error('The Worker runtime can be built only under bun, from a luca checkout')
	}
	const result = await bun.build({
		entrypoints: [`${sourceDir}/index.ts`],
		target: 'browser',
		format: 'esm',
		conditions: ['workerd', 'worker'],
		define: { 'process.env.NODE_ENV': JSON.stringify('production') },
		plugins: [{
			name: 'luca-worker-shims',
			setup(build: any) {
				// node-uuid reads a random seed while it loads, which Cloudflare forbids in global scope.
				build.onResolve({ filter: /^node-uuid$/ }, () => ({ path: `${sourceDir}/shims/uuid.ts` }))
			},
		}],
	})
	if (!result.success) {
		throw new Error(`Worker runtime build failed:\n${result.logs.map((log: any) => String(log?.message || log)).join('\n')}`)
	}
	return await result.outputs[0].text()
}
