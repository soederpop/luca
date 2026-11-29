import { z } from 'zod'
// The fs feature opens files by path. The parent hands this process two
// already-open pipes (fd 3 and fd 4), and only node's fs can wrap a raw fd.
import { createReadStream, writeSync } from 'fs'
import { commands } from '../command.js'
import { CommandOptionsSchema } from '../schemas/base.js'
import type { ContainerContext } from '../container.js'
import { runAssistantHost } from '../agi/lib/assistant-host.js'
import { HOST_ENV_FLAG, HOST_READ_FD, HOST_WRITE_FD } from '../agi/lib/assistant-wire.js'

declare module '../command.js' {
	interface AvailableCommands {
		'assistant-host': ReturnType<typeof commands.registerHandler>
	}
}

export const argsSchema = CommandOptionsSchema.extend({})

/**
 * Child half of `assistantsManager.create(name, { isolation: 'process' })`.
 * Not for people: the parent spawns it with two extra pipes (fd 3 in, fd 4
 * out) and drives it with newline-delimited JSON. stdout and stderr stay free
 * for whatever tool code prints.
 */
export default async function assistantHost(_options: z.infer<typeof argsSchema>, context: ContainerContext) {
	if (!process.env[HOST_ENV_FLAG]) {
		console.error(
			'luca assistant-host is an internal command. It is started by assistantsManager.create(name, { isolation: "process" }) ' +
			'and cannot be run by hand.',
		)
		process.exit(1)
	}

	const input = createReadStream('', { fd: HOST_READ_FD })
	const output = { write: (chunk: string) => writeNow(HOST_WRITE_FD, chunk) }

	// One assistant's failure must not take the host down mid-reply; the parent
	// sees the error through the failed request or the exit.
	process.on('unhandledRejection', (reason: any) => {
		console.error(`[assistant-host] unhandled rejection: ${reason?.stack || reason}`)
	})

	await runAssistantHost(context.container as any, { input, output })
	process.exit(0)
}

/**
 * Write to the parent before returning. A stream would queue the bytes until
 * the event loop turns, and a tool that blocks right after the `toolCall`
 * event would take that event (and everything queued before it) down with
 * the process: the parent would never see which tool hung.
 */
function writeNow(fd: number, chunk: string) {
	const bytes = Buffer.from(chunk)
	let offset = 0
	while (offset < bytes.length) {
		try {
			offset += writeSync(fd, bytes, offset)
		} catch (err: any) {
			if (err?.code === 'EAGAIN') {
				// The pipe is full: give the parent a moment to read.
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1)
				continue
			}
			// The parent is gone. End quietly.
			process.exit(0)
		}
	}
}

commands.registerHandler('assistant-host', {
	description: 'Internal: serve one assistant to a parent process (used by isolation: "process")',
	argsSchema,
	hidden: true,
	handler: assistantHost,
})
