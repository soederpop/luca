type Proc = ReturnType<typeof Bun.spawn>

/**
 * Read the workbench host's handshake (its first stdout line) with a real
 * deadline. Bun's hook timeout does not cut a pending stream read short: a
 * host that never printed held a beforeAll for 655 s in a full-suite run. On
 * timeout or early exit this kills the host and throws with the tail of its
 * stderr, so the failure says why. Spawn the host with `stderr: 'pipe'`; the
 * pipe is drained here so it can never fill and stall the host.
 */
export async function readHandshake(proc: Proc, timeoutMs = 60_000): Promise<any> {
	let errTail = ''
	const stderr = proc.stderr as ReadableStream<Uint8Array> | undefined
	if (stderr && typeof (stderr as any).getReader === 'function') {
		const errReader = stderr.getReader()
		const dec = new TextDecoder()
		;(async () => {
			for (;;) {
				const r = await errReader.read().catch(() => ({ done: true, value: undefined }))
				if (r.done) return
				errTail = (errTail + dec.decode(r.value)).slice(-4000)
			}
		})()
	}

	const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
	const dec = new TextDecoder()
	let buf = ''
	let timer: ReturnType<typeof setTimeout> | undefined
	const fail = (why: string) => {
		try { proc.kill() } catch {}
		return new Error(`workbench host ${why}; stdout so far: ${JSON.stringify(buf)}; stderr tail:\n${errTail}`)
	}

	const read = (async () => {
		for (;;) {
			const r = await reader.read()
			if (r.done) throw fail(`exited (code ${proc.exitCode}) before its handshake`)
			buf += dec.decode(r.value)
			const i = buf.indexOf('\n')
			if (i >= 0) { reader.releaseLock(); return buf.slice(0, i) }
		}
	})()
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			reject(fail(`printed no handshake in ${timeoutMs / 1000}s`))
			reader.cancel().catch(() => {})
		}, timeoutMs)
	})

	try {
		return JSON.parse(await Promise.race([read, deadline]))
	} finally {
		clearTimeout(timer)
	}
}
