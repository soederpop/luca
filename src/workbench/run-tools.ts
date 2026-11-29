/**
 * Run tools for chat assistants: start a shell command as a host run, read
 * its output later, stop it. A tool call returns at once, so a server or a
 * watcher keeps going after the call. The runs are the host's own
 * (`CommandRuns`), the same ones `GET /runs/<id>` and `POST /runs/<id>/stop`
 * answer for.
 *
 * Tile rule: a run opens as a tile in Luca Desktop (a `run-open` frame, tagged
 * with the chat) only when the human asked to see it (`show`) or when it is
 * long-running (`longRunning`). Every other run is headless: the model reads
 * it with `readRun`.
 */
import { z } from 'zod'
import type { CommandRuns, RunView } from './runs.js'

/** Most text one `readRun` gives back. The rest stays for the next read. */
export const READ_RUN_MAX_CHARS = 20_000
const MAX_WAIT_MS = 60_000

type Broadcast = (frame: any) => void

export type RunToolsOptions = {
	/** The conversation id: the tile opens beside that chat. */
	chat?: string
	/** The project folder. A relative `cwd` resolves against it. */
	projectDir: string
	/** Is this path a folder? */
	isDirectory: (path: string) => boolean
	resolve: (...parts: string[]) => string
}

/** What `readRun` and `listRuns` say about a run, without its output. */
function summary(view: RunView) {
	return {
		runId: view.runId,
		command: view.display,
		status: view.status,
		code: view.code,
		statusText: view.statusText,
		stopped: view.stopped,
		ms: view.ms,
		...(view.meta?.longRunning ? { longRunning: true } : {}),
		...(view.meta?.show || view.meta?.longRunning ? { shown: true } : {}),
	}
}

/**
 * The output of a run after `since`: text of chunks with `seq >= since`,
 * at most `READ_RUN_MAX_CHARS`, and the seq to pass next. Pure, so it is tested.
 */
export function readChunks(view: Pick<RunView, 'chunks' | 'dropped'>, since = 0, maxChars = READ_RUN_MAX_CHARS) {
	const from = Math.max(0, since)
	let output = ''
	let next = from
	let more = false
	const missed = from < view.dropped ? view.dropped - from : 0
	for (const chunk of view.chunks) {
		if (chunk.seq < from) continue
		const text = chunk.stream === 'note' ? `[luca] ${chunk.text}` : chunk.text
		if (output.length + text.length > maxChars && output.length > 0) { more = true; break }
		output += text.length > maxChars ? text.slice(-maxChars) : text
		next = chunk.seq + 1
	}
	return { output, next, more, ...(missed ? { missed } : {}) }
}

export function runTools(runs: CommandRuns, broadcast: Broadcast, opts: RunToolsOptions) {
	const chat = opts.chat
	const schemas = {
		startRun: z.object({
			command: z.string().min(1).describe('A bash command line, e.g. "luca serve --port 3000", "bun run dev", "bun test --watch".'),
			cwd: z.string().optional().describe('The folder to run in. Default: the project folder. A relative path resolves against it.'),
			show: z.boolean().optional().describe('True only when the human asked to see this command or its output. Opens a tile with its output beside the chat.'),
			longRunning: z.boolean().optional().describe('True for a command that does not exit by itself: a foreground server, a watcher, a dev server. Opens a tile beside the chat so the human can watch and stop it.'),
		}).describe('Start a shell command as a run of the workbench host and return its runId at once. It does not wait for the command to exit, so use it for servers and watchers instead of `&`. Read the output with readRun, stop it with stopRun. A tile opens beside the chat ONLY when show or longRunning is true. Leave both off for a short command you only need the result of: it runs headless and you read it with readRun.'),
		readRun: z.object({
			runId: z.string().describe('The runId from startRun'),
			since: z.number().optional().describe('Only output after this point: pass the `next` value of the last read. Default 0, from the start.'),
			waitMs: z.number().optional().describe('Wait up to this long (max 60000) for the run to exit before answering. Use it for a short command instead of reading again and again. Default 0.'),
		}).describe('The status of a run (running or exited, the exit code) and its output after `since`. Pass `next` from the answer as `since` next time to get only new output. `more: true` means there is more output: read again with that `next`.'),
		stopRun: z.object({
			runId: z.string().describe('The runId from startRun'),
		}).describe('Stop a run: SIGTERM to its process group, SIGKILL after 3 seconds. Stop the servers and watchers you started when you are done with them, unless the human wants them to keep going.'),
		listRuns: z.object({}).describe('The runs the host keeps: the running ones and the last finished ones, newest first, without their output.'),
	}

	const handlers = {
		startRun: async (args: { command: string; cwd?: string; show?: boolean; longRunning?: boolean }) => {
			const command = String(args?.command || '').trim()
			if (!command) return { ok: false, error: 'command is empty' }
			const cwd = args?.cwd ? opts.resolve(opts.projectDir, String(args.cwd)) : opts.projectDir
			if (!opts.isDirectory(cwd)) return { ok: false, error: `no folder ${cwd}` }
			const show = args?.show === true
			const longRunning = args?.longRunning === true
			const view = runs.startShell(command, { cwd, meta: { ...(chat ? { conversationId: chat } : {}), show, longRunning } })
			const tile = show || longRunning
			if (tile) broadcast({ type: 'run-open', runId: view.runId, display: view.display, ...(chat ? { conversationId: chat } : {}), at: Date.now() })
			return {
				ok: true,
				runId: view.runId,
				cwd,
				tile,
				note: tile ? 'A tile with its output opens beside the chat.' : 'Headless: read it with readRun.',
			}
		},
		readRun: async (args: { runId: string; since?: number; waitMs?: number }) => {
			const runId = String(args?.runId || '')
			const wait = Math.min(MAX_WAIT_MS, Math.max(0, Number(args?.waitMs) || 0))
			const deadline = Date.now() + wait
			let view = runs.get(runId)
			while (view && view.status === 'running' && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, Math.min(200, deadline - Date.now())))
				view = runs.get(runId)
			}
			if (!view) return { ok: false, error: `unknown run: ${runId}` }
			return { ok: true, ...summary(view), ...readChunks(view, Number(args?.since) || 0) }
		},
		stopRun: async (args: { runId: string }) => {
			const runId = String(args?.runId || '')
			return runs.stop(runId) ? { ok: true, runId } : { ok: false, error: `unknown run: ${runId}` }
		},
		listRuns: async () => ({ runs: runs.list().map(summary) }),
	}
	return { schemas, handlers }
}

/** Two tool sets as one, for `assistant.use()` and the MCP route. */
export function mergeTools(...sets: Array<{ schemas: Record<string, any>; handlers: Record<string, any> }>) {
	return {
		schemas: Object.assign({}, ...sets.map((s) => s.schemas)),
		handlers: Object.assign({}, ...sets.map((s) => s.handlers)),
	}
}
