/**
 * Instruction manuals for the workbench: a booklet that shows a project
 * coming together from known pieces, page by page, with an assistant that
 * builds each step.
 *
 * A manual is one markdown file. It reads as a manual on its own, and
 * contentbase turns it into data: frontmatter, a `## Pieces` table, then one
 * `## Step N: title` section per page. Page 0 is the box: every piece loose
 * in a tray. Each step page moves that step's pieces onto the baseplate.
 *
 * Manuals are read from `<project>/manuals`, `~/.luca/manuals`,
 * `~/.luca/assistants/<name>/manuals` and `<project>/assistants/<name>/manuals`
 * (first folder with an id wins; `LUCA_WORKBENCH_MANUALS` adds folders,
 * checked first). The id is the file name.
 *
 * To the app a manual is an assistant named `manual:<id>`, so any chat
 * route opens it. That assistant only holds the booklet: its `buildStep`
 * tool hands the step's prompt to the architect assistant, which does the
 * work and keeps one conversation for the whole manual.
 *
 * The picture is drawn in a canvas page with Excalidraw. The page keeps the
 * page the reader looks at; the host keeps the step the build is on, so the
 * reader can page ahead and come back.
 *
 * Workbench only: both features register when the workbench host loads.
 */
import { z } from 'zod'
import { parse, toString } from 'contentbase'
import { Feature } from '../node/feature.js'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../schemas/base.js'
import type { ToolsBundle } from '../helper.js'
import { MANUAL_PAGE_JS } from './manual-page.js'

declare module 'luca/feature' {
	interface AvailableFeatures {
		manuals: typeof Manuals
		manualSession: typeof ManualSession
	}
}

export const MANUAL_PREFIX = 'manual:'
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}$/
const PROMPT_KEY = 'manual'
const MAX_REPORT = 4000

export const PIECE_KINDS = ['feature', 'client', 'server', 'command', 'endpoint', 'assistant', 'selector', 'file', 'other'] as const

const pieceSchema = z.object({
	id: z.string().describe('The piece name as a slug: what steps use to name it'),
	label: z.string().min(1).describe('What the brick says'),
	kind: z.enum(PIECE_KINDS).describe('The helper type. It picks the brick color'),
	col: z.number().int().min(-1).max(40).describe('Column of its left edge in the finished model, in cells. -1 means the table gave no slot, which the check reports'),
	row: z.number().int().min(-1).max(20).describe('Row in the finished model. Row 0 sits on the baseplate'),
	span: z.number().int().min(1).max(8).describe('Width in cells'),
	note: z.string().describe('One line: what the piece does'),
})

const connectionSchema = z.object({
	from: z.string(),
	to: z.string(),
	label: z.string().default(''),
})

const stepSchema = z.object({
	title: z.string().min(1),
	caption: z.string().default('').describe('Shown under the picture'),
	adds: z.array(z.string()).default([]).describe('Ids of the pieces this step puts on the model'),
	connects: z.array(connectionSchema).default([]).describe('Arrows this step draws between placed pieces'),
	ask: z.string().default('').describe('What the person decides before this step builds: the follower asks it and passes the answer on'),
	prompt: z.string().min(1).describe('What the architect is asked to build'),
	done: z.string().default('').describe('How to know the step worked'),
})

export const manualSchema = z.object({
	id: z.string().regex(ID_PATTERN, 'a manual id is lowercase letters, digits and dashes'),
	title: z.string().min(1),
	description: z.string().default(''),
	recipe: z.string().default('').describe('The recipe this manual follows: a path or a link'),
	architect: z.string().default('lucaArchitect').describe('The assistant that builds each step'),
	pieces: z.array(pieceSchema).min(1),
	steps: z.array(stepSchema).min(1),
})

export type Manual = z.infer<typeof manualSchema>
export type ManualPiece = z.infer<typeof pieceSchema>
export type ManualStep = z.infer<typeof stepSchema>
export type ManualFile = Manual & { file: string }
export type StepStatus = 'pending' | 'building' | 'done' | 'failed'

/** `manual:todo-api` → `todo-api`; anything else → null. Pure. */
export function manualIdOf(assistant: string): string | null {
	if (typeof assistant !== 'string' || !assistant.startsWith(MANUAL_PREFIX)) return null
	const id = assistant.slice(MANUAL_PREFIX.length)
	return ID_PATTERN.test(id) ? id : null
}

/** `Rate limit` → `rate-limit`. Pure. */
export function pieceSlug(text: string): string {
	return String(text ?? '').replace(/`/g, '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

/** `a -> b (label); c -> d` as connections. Arrows may be `->` or `→`. Pure. */
export function parseConnections(text: string): Array<{ from: string; to: string; label: string }> {
	const out: Array<{ from: string; to: string; label: string }> = []
	for (const part of String(text ?? '').split(';')) {
		const m = /^\s*(.+?)\s*(?:->|→)\s*([^()]+?)\s*(?:\((.*)\))?\s*$/.exec(part)
		if (m) out.push({ from: pieceSlug(m[1]!), to: pieceSlug(m[2]!), label: (m[3] ?? '').trim() })
	}
	return out
}

/**
 * Read a manual from its markdown. The text is the manual a person reads:
 *
 * - frontmatter: `title` (else the H1), `description`, `recipe`, `architect`
 * - `## Pieces`: a table with the columns Piece, Kind, Slot (`col,row`),
 *   Width (cells, default 2) and What it does
 * - `## Step 1: A title` per page: paragraphs are the caption, a list holds
 *   `Adds: a, b` and `Connects: a -> b (label)`, `### You decide` is what
 *   the person is asked first, `### Prompt` is what the architect is
 *   asked, `### Done when` is the check
 *
 * Throws with every problem listed.
 */
export async function parseManual(id: string, markdown: string): Promise<Manual> {
	const doc = await parse(String(markdown ?? '') + '\n')
	const meta = doc.meta as Record<string, unknown>
	const top = doc.ast.children as any[]
	const text = (node: any) => toString(node).trim()
	const h2 = top.map((node, index) => ({ node, index })).filter((x) => x.node.type === 'heading' && x.node.depth === 2)
	const under = (at: number) => {
		const next = h2.find((x) => x.index > at)
		return top.slice(at + 1, next ? next.index : top.length)
	}

	const pieces: ManualPiece[] = []
	const piecesAt = h2.find((x) => /^(pieces|parts|in the box|what.s in the box)$/i.test(text(x.node)))
	const table = piecesAt ? under(piecesAt.index).find((n) => n.type === 'table') : undefined
	if (table) {
		const rows = (table.children as any[]).map((row) => (row.children as any[]).map(text))
		const head = (rows.shift() ?? []).map((h) => h.toLowerCase())
		const column = (...names: string[]) => head.findIndex((h) => names.some((n) => h.startsWith(n)))
		const at = { piece: column('piece', 'name', 'part'), kind: column('kind', 'type'), slot: column('slot', 'at', 'place'), width: column('width', 'span', 'size'), note: column('what', 'note', 'does', 'description') }
		for (const row of rows) {
			const label = (row[at.piece] ?? '').replace(/`/g, '').trim()
			if (!label) continue
			const slot = /^\s*(\d+)\s*[, ]\s*(\d+)\s*$/.exec(row[at.slot] ?? '')
			const kind = pieceSlug(row[at.kind] ?? '')
			pieces.push({
				id: pieceSlug(label),
				label,
				kind: (PIECE_KINDS as readonly string[]).includes(kind) ? (kind as ManualPiece['kind']) : 'other',
				col: slot ? Number(slot[1]) : -1,
				row: slot ? Number(slot[2]) : -1,
				span: Math.max(1, Number.parseInt(row[at.width] ?? '', 10) || 2),
				note: at.note >= 0 ? (row[at.note] ?? '') : '',
			})
		}
	}

	const steps: any[] = []
	for (const { node, index } of h2) {
		const m = /^step\s*\d*\s*[:.\-–—]?\s*(.*)$/i.exec(text(node))
		if (!m) continue
		const body = under(index)
		const firstSub = body.findIndex((n) => n.type === 'heading' && n.depth === 3)
		const lead = firstSub < 0 ? body : body.slice(0, firstSub)
		const step: any = { title: m[1]!.trim() || `Step ${steps.length + 1}`, caption: '', adds: [], connects: [], ask: '', prompt: '', done: '' }
		// Captions keep their inline code marks: the page draws them.
		step.caption = lead.filter((n) => n.type === 'paragraph').map((n) => { const p = n.position; return p ? doc.content.slice(p.start.offset, p.end.offset).replace(/\s+/g, ' ').trim() : text(n) }).join('\n\n')
		for (const list of lead.filter((n) => n.type === 'list')) {
			for (const item of list.children as any[]) {
				const line = /^([a-z ]+?)\s*:\s*(.*)$/is.exec(text(item))
				if (!line) continue
				const key = line[1]!.toLowerCase()
				if (key === 'adds' || key === 'add' || key === 'pieces') step.adds.push(...line[2]!.split(',').map(pieceSlug).filter(Boolean))
				else if (key === 'connects' || key === 'connect') step.connects.push(...parseConnections(line[2]!))
			}
		}
		// A subsection keeps its markdown as written: the prompt may hold lists and code.
		const subs = body.map((n, i) => ({ n, i })).filter((x) => x.n.type === 'heading' && x.n.depth === 3)
		for (const [k, sub] of subs.entries()) {
			const nodes = body.slice(sub.i + 1, subs[k + 1]?.i ?? body.length)
			const from = nodes[0]?.position?.start?.offset
			const to = nodes[nodes.length - 1]?.position?.end?.offset
			const source = typeof from === 'number' && typeof to === 'number' ? doc.content.slice(from, to).trim() : nodes.map(text).join('\n\n')
			const name = text(sub.n).toLowerCase()
			if (name === 'prompt' || name === 'build') step.prompt = source
			else if (name.startsWith('done')) step.done = source
			else if (name === 'you decide' || name === 'ask' || name === 'your part') step.ask = source
		}
		steps.push(step)
	}

	const raw = {
		id,
		title: String(meta.title || doc.title || '').trim(),
		description: String(meta.description || '').trim(),
		recipe: String(meta.recipe || '').trim(),
		...(typeof meta.architect === 'string' && meta.architect.trim() ? { architect: meta.architect.trim() } : {}),
		pieces,
		steps,
	}
	return validateManual(raw)
}

/**
 * Check a manual: every piece has a slot and is added by exactly one step,
 * no two pieces share a cell, steps name pieces that exist, and an arrow
 * joins pieces that are on the model by then. Throws with every problem. Pure.
 */
export function validateManual(raw: unknown): Manual {
	const parsed = manualSchema.safeParse(raw)
	if (!parsed.success) {
		const id = (raw as any)?.id ?? '?'
		throw new Error(`manual ${id}: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'manual'}: ${i.message}`).join('; ')}`)
	}
	const manual = parsed.data
	const problems: string[] = []
	const byId = new Map<string, ManualPiece>()
	const cells = new Map<string, string>()
	for (const p of manual.pieces) {
		if (!p.id) { problems.push(`a piece has no name`); continue }
		if (byId.has(p.id)) problems.push(`piece ${p.id} is listed twice`)
		byId.set(p.id, p)
		if (p.col < 0 || p.row < 0) { problems.push(`piece ${p.id} has no slot (write it as col,row)`); continue }
		for (let c = p.col; c < p.col + p.span; c++) {
			const key = `${c},${p.row}`
			if (cells.has(key)) problems.push(`pieces ${cells.get(key)} and ${p.id} share cell ${key}`)
			cells.set(key, p.id)
		}
	}
	const addedAt = new Map<string, number>()
	for (const [i, step] of manual.steps.entries()) {
		const n = i + 1
		for (const id of step.adds) {
			if (!byId.has(id)) problems.push(`step ${n} adds a piece that is not in the table: ${id}`)
			else if (addedAt.has(id)) problems.push(`piece ${id} is added by step ${addedAt.get(id)} and step ${n}`)
			else addedAt.set(id, n)
		}
		for (const c of step.connects) {
			for (const end of [c.from, c.to]) {
				if (!byId.has(end)) problems.push(`step ${n} connects a piece that is not in the table: ${end}`)
				else if (!addedAt.has(end)) problems.push(`step ${n} connects ${end} before a step adds it`)
			}
		}
	}
	for (const p of manual.pieces) if (p.id && !addedAt.has(p.id)) problems.push(`no step adds the piece ${p.id}`)
	if (problems.length) throw new Error(`manual ${manual.id}: ${problems.join('; ')}`)
	return manual
}

export type ManualPage = {
	/** 0 is the box; a step's page has the step's number. */
	number: number
	title: string
	caption: string
	/** Pieces on the model on this page. */
	placed: string[]
	/** Pieces this page puts there. */
	added: string[]
	/** Indexes into `manualConnections()` of the arrows this page shows. */
	arrows: number[]
	done: string
	/** What the person decides before this step builds. Empty for most steps. */
	ask: string
}

/** Every arrow of a manual, in step order, with the step that draws it. Pure. */
export function manualConnections(manual: Manual): Array<{ from: string; to: string; label: string; step: number }> {
	return manual.steps.flatMap((s, i) => s.connects.map((c) => ({ ...c, step: i + 1 })))
}

/** The pages of the booklet: the box, then one page per step. Pure. */
export function manualPages(manual: Manual): ManualPage[] {
	const pages: ManualPage[] = [{ number: 0, title: manual.title, caption: manual.description, placed: [], added: [], arrows: [], done: '', ask: '' }]
	const all = manualConnections(manual)
	const placed: string[] = []
	for (const [i, step] of manual.steps.entries()) {
		placed.push(...step.adds)
		pages.push({
			number: i + 1,
			title: step.title,
			caption: step.caption,
			placed: [...placed],
			added: [...step.adds],
			arrows: all.map((c, k) => (c.step <= i + 1 ? k : -1)).filter((k) => k >= 0),
			done: step.done,
			ask: step.ask,
		})
	}
	return pages
}

export type ManualProgress = {
	/** The step the build is on, from 1. After the last step it stays there with `finished`. */
	current: number
	finished: boolean
	statuses: StepStatus[]
	/** The page the reader looks at. */
	viewing: number
}

/** Progress for a manual nobody has started. Pure. */
export function freshProgress(manual: Pick<Manual, 'steps'>): ManualProgress {
	return { current: 1, finished: false, statuses: manual.steps.map(() => 'pending'), viewing: 0 }
}

/** Saved progress made to fit the manual as it is now (a step added or removed since). Pure. */
export function fitProgress(saved: any, manual: Pick<Manual, 'steps'>): ManualProgress {
	const n = manual.steps.length
	const statuses: StepStatus[] = manual.steps.map((_, i) => {
		const s = Array.isArray(saved?.statuses) ? saved.statuses[i] : undefined
		// A build cannot outlive the host that ran it.
		return s === 'done' || s === 'failed' ? s : 'pending'
	})
	const firstOpen = statuses.findIndex((s) => s !== 'done')
	const finished = firstOpen < 0
	const current = finished ? n : firstOpen + 1
	const viewing = Number.isInteger(saved?.viewing) ? Math.min(Math.max(0, saved.viewing), n) : 0
	return { current, finished, statuses, viewing }
}

/** What the follower is told about itself. The booklet and the progress come in a prompt extension. */
export function followerPrompt(manual: Pick<Manual, 'title' | 'architect'>): string {
	return [
		`You guide one person through the instruction manual "${manual.title}" in Luca Desktop.`,
		'',
		'The manual is open beside this chat as a booklet. It shows the pieces of the project and, page by page, how they go together. The person can turn its pages freely. You hold the booklet and keep the place; you do not build. Building is done by another assistant that your `buildStep` tool calls.',
		'',
		'How to work:',
		'',
		'- **One step at a time.** `buildStep` builds the step the manual is on and returns a report. Call it when the person asks to build, start, go on, or says yes. Do not build two steps in one turn unless they ask for the rest in one go.',
		'- **Say where you are.** Before you build, one short line: "Step 2 of 5: Add the status endpoint." After, say what was made, how it was checked, and what the next step is. Then stop and let them decide.',
		'- **A step that fails is not a dead end.** Say what went wrong in plain words. Offer to try again, and pass what the person tells you as `note` to `buildStep`.',
		'- **Some steps need the person to decide something first.** The booklet marks them "ask first". Ask what it says, in your own short words, one question at a time, and offer the suggestion the manual gives. Pass what they decide to `buildStep` as `answer`, complete and in their words. If they say "you pick", pass the manual\'s suggestion. Never make up their decision without telling them.',
		'- **Their own wishes go in `note`.** A port, a name, a different folder: `buildStep({ note })` gives it to the builder with the step.',
		'- **Questions about the manual** you answer from the booklet below. `turnToPage` shows a page while you explain it. `manualStatus` gives the reports of the steps already built.',
		'- **To build a step again or skip back**, `goToStep` moves the place.',
		'- You do not build. Even when you have file, code or shell tools of your own, leave them alone here: every change to the project goes through `buildStep`, so the booklet and the project stay in step. Never write code in the chat as a stand-in for building.',
		'',
		'Write short. Plain words. The person may be new to code.',
	].join('\n')
}

/** The booklet as the follower reads it, with the place marked. Pure. */
export function manualBrief(manual: Manual, progress: ManualProgress, answers: string[] = []): string {
	const n = manual.steps.length
	const lines = [`## The manual: ${manual.title}`, '']
	if (manual.description) lines.push(manual.description, '')
	lines.push(progress.finished ? `**Place: finished. All ${n} steps are built.**` : `**Place: step ${progress.current} of ${n}.**`, '')
	lines.push('Pieces:')
	for (const p of manual.pieces) lines.push(`- ${p.label} (${p.kind})${p.note ? `: ${p.note}` : ''}`)
	lines.push('', 'Steps:')
	const label = (id: string) => manual.pieces.find((p) => p.id === id)?.label ?? id
	for (const [i, step] of manual.steps.entries()) {
		const status = progress.statuses[i] ?? 'pending'
		const here = !progress.finished && progress.current === i + 1
		const mark = status === 'done' ? 'built' : status === 'building' ? 'building now' : status === 'failed' ? 'failed, not built' : here ? 'next to build' : 'not built yet'
		lines.push(`${i + 1}. ${step.title} [${mark}]${here ? ' <- you are here' : ''}`)
		if (step.caption) lines.push(`   ${step.caption.replace(/\s+/g, ' ')}`)
		if (step.adds.length) lines.push(`   Adds: ${step.adds.map(label).join(', ')}`)
		if (step.done) lines.push(`   Done when: ${step.done.replace(/\s+/g, ' ')}`)
		if (step.ask) lines.push(answers[i] ? `   The person decided: ${answers[i]!.replace(/\s+/g, ' ')}` : `   Ask first (pass the answer to buildStep as \`answer\`): ${step.ask.replace(/\s+/g, ' ')}`)
	}
	const reader = progress.viewing === 0 ? 'the first page (the box)' : `the page of step ${progress.viewing}`
	lines.push('', `The person is looking at ${reader}.`)
	return lines.join('\n')
}

export const RESULT_BUILT = 'RESULT: built'
export const RESULT_BLOCKED = 'RESULT: blocked'

/** What the architect is asked for one step. Pure. */
export function stepPrompt(manual: Manual, number: number, note = '', answers: string[] = []): string {
	const step = manual.steps[number - 1]!
	const label = (id: string) => { const p = manual.pieces.find((x) => x.id === id); return p ? `${p.label} (${p.kind})${p.note ? `: ${p.note}` : ''}` : id }
	const before = manual.steps.slice(0, number - 1).flatMap((s) => s.adds)
	const lines = [
		`You are building step ${number} of ${manual.steps.length} of the instruction manual "${manual.title}": ${step.title}.`,
		'',
		step.prompt,
	]
	if (step.adds.length) lines.push('', 'Pieces this step puts in place:', ...step.adds.map((id) => `- ${label(id)}`))
	if (before.length) lines.push('', `Earlier steps already put these in place: ${before.map((id) => manual.pieces.find((x) => x.id === id)?.label ?? id).join(', ')}. Build on them; do not make them again.`)
	if (step.ask && answers[number - 1]?.trim()) lines.push('', 'The person following the manual decided this, for this step. Use it as given:', '', answers[number - 1]!.trim())
	const earlier = manual.steps.slice(0, number - 1).map((s, i) => (s.ask && answers[i]?.trim() ? `Step ${i + 1} (${s.title}): ${answers[i]!.trim()}` : '')).filter(Boolean)
	if (earlier.length) lines.push('', 'What the person decided in earlier steps:', '', ...earlier)
	if (step.done) lines.push('', `Done when: ${step.done}`)
	if (note.trim()) lines.push('', `The person following the manual adds: ${note.trim()}`)
	lines.push(
		'',
		'Build only this step, in the current project. Check that it works before you answer.',
		'Answer with a short report for a person who may be new to code: what you made (files, names) and the proof it works.',
		`End with one line by itself: \`${RESULT_BUILT}\`, or \`${RESULT_BLOCKED}: <the reason>\` when the step is not done.`,
	)
	return lines.join('\n')
}

/** Read the architect's last line: built or blocked, and the report without it. Pure. */
export function readReport(text: string): { built: boolean; reason: string; report: string } {
	const raw = String(text ?? '').trim()
	const blocked = /(^|\n)[`*\s]*RESULT:\s*blocked\b[`*\s]*:?\s*(.*?)[`*\s]*$/is.exec(raw)
	const report = raw.replace(/(^|\n)[`*\s]*RESULT:\s*(built|blocked)\b[^\n]*\s*$/i, '').trim()
	if (blocked) return { built: false, reason: blocked[2]!.trim() || 'the builder said the step is not done', report }
	return { built: true, reason: '', report }
}

/** One line for what the architect is doing: `writeFile endpoints/todos.ts`. Pure. */
export function activityText(tool: string, args: any): string {
	let detail = ''
	if (args && typeof args === 'object') {
		for (const key of ['path', 'file', 'command', 'args', 'name', 'query', 'pattern']) {
			if (typeof args[key] === 'string' && args[key].trim()) { detail = args[key].trim().split('\n')[0]!; break }
		}
	}
	return `${tool}${detail ? ' ' + (detail.length > 70 ? detail.slice(0, 69) + '…' : detail) : ''}`
}

/** Where manual files are, in the order they are searched. Pure given its inputs. */
export function manualFolders(cwd: string, home: string, env: string | undefined, resolve: (...p: string[]) => string, list: (dir: string) => string[]): string[] {
	const out: string[] = []
	for (const extra of String(env || '').split(':').map((s) => s.trim()).filter(Boolean)) out.push(extra)
	out.push(resolve(cwd, 'manuals'))
	out.push(resolve(home, '.luca', 'manuals'))
	for (const name of list(resolve(home, '.luca', 'assistants'))) out.push(resolve(home, '.luca', 'assistants', name, 'manuals'))
	for (const name of list(resolve(cwd, 'assistants'))) out.push(resolve(cwd, 'assistants', name, 'manuals'))
	return out
}

/** The canvas of one conversation's manual: `m-todo-api-1a2b3c`. Pure. */
export function manualCanvasId(manual: string, conversation: string, hash: (v: unknown) => string): string {
	return `m-${manual}-${String(hash(conversation)).replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 6) || '0'}`
}

/**
 * The booklet's page code. It runs once per page load and defines
 * `window.manual.show(data, progress)`. See `manual-page.ts`.
 */
export function manualCanvasSetup(): string {
	return MANUAL_PAGE_JS
}

// ---------------------------------------------------------------------------

export const ManualSessionStateSchema = FeatureStateSchema.extend({
	title: z.string().default('').describe('The manual title'),
	current: z.number().default(1).describe('The step the build is on, from 1'),
	finished: z.boolean().default(false).describe('Every step is built'),
	statuses: z.array(z.enum(['pending', 'building', 'done', 'failed'])).default([]).describe('One status per step'),
	viewing: z.number().default(0).describe('The page the reader looks at. 0 is the box'),
	activity: z.string().default('').describe('What the architect is doing right now, while a step builds'),
	canvasId: z.string().nullable().default(null).describe('The canvas that shows the booklet'),
	reports: z.array(z.string()).default([]).describe('The architect\'s last report for each step'),
	answers: z.array(z.string()).default([]).describe('What the person decided for each step that asks. Empty for the others'),
	turn: z.number().default(0).describe('Counts the page turns the host asked for'),
}).describe('One conversation following one manual')
export type ManualSessionState = z.infer<typeof ManualSessionStateSchema>

export const ManualSessionOptionsSchema = FeatureOptionsSchema.extend({
	manual: z.string().describe('The manual id'),
	conversation: z.string().describe('The conversation that follows it'),
}).describe('Options for one conversation following one manual')
export type ManualSessionOptions = z.infer<typeof ManualSessionOptionsSchema>

/**
 * One conversation following one manual. It keeps the place (the step the
 * build is on, each step's status), shows the booklet on a canvas, and
 * gives the assistant that follows the manual its tools. There is one
 * instance per conversation: `manuals.session(manualId, conversationId)`.
 *
 * `buildStep` sends the step's prompt to the architect assistant and moves
 * the place on when the architect reports the step built.
 *
 * @example
 * ```typescript
 * const session = container.feature('manuals').session('todo-api', conversationId)
 * assistant.use(session)
 * session.on('stepFinished', ({ number, built }) => console.log(number, built))
 * await session.buildStep({})
 * ```
 */
export class ManualSession extends Feature<ManualSessionState, ManualSessionOptions> {
	static override shortcut = 'features.manualSession' as const
	static override stability = 'experimental' as const
	static override category = 'ai-assistants' as const
	static override stateSchema = ManualSessionStateSchema
	static override optionsSchema = ManualSessionOptionsSchema
	static override eventsSchema = FeatureEventsSchema.extend({
		stepStarted: z.tuple([z.object({ number: z.number(), title: z.string() })]).describe('A step went to the architect'),
		stepFinished: z.tuple([z.object({ number: z.number(), title: z.string(), built: z.boolean(), reason: z.string() })]).describe('The architect answered: built, or not and why'),
		pageTurned: z.tuple([z.number().describe('The page the reader looks at now')]).describe('The reader turned the page'),
	})
	static { Feature.register(this, 'manualSession') }

	override get initialState(): ManualSessionState {
		return { ...super.initialState, title: '', current: 1, finished: false, statuses: [], viewing: 0, activity: '', canvasId: null, reports: [], answers: [], turn: 0 }
	}

	static override tools = {
		manualStatus: {
			schema: z.object({}).describe('Where the manual is: the step the build is on, each step\'s status, the page the person looks at, and the report of every step built so far.'),
		},
		buildStep: {
			schema: z.object({
				answer: z.string().optional().describe('For a step marked "ask first": what the person decided, complete and in their words. It is kept, and later steps get it too'),
				note: z.string().optional().describe('What the person asked for on top of the step: a port, a name, what to do differently after a failure'),
			}).describe('Build the step the manual is on. The step\'s instructions go to the builder assistant, which does the work in the project and reports. It can take minutes. A step that asks first is refused until you pass `answer`. On success the place moves to the next step. Returns the step, whether it was built, the report, and the next step.'),
		},
		goToStep: {
			schema: z.object({
				step: z.number().int().min(1).describe('The step number to make current'),
			}).describe('Move the place to a step: to build one again, or to go back. That step and the ones after it count as not built. Does not undo files already made.'),
		},
		turnToPage: {
			schema: z.object({
				page: z.number().int().min(0).describe('0 is the first page (the box); a step\'s page has the step\'s number'),
			}).describe('Turn the booklet beside the chat to a page, for when you explain a step. It does not move the place.'),
		},
	}

	private loaded: Promise<void> | null = null
	private follower: any = null
	private architectInstance: any = null
	private drawing: Promise<void> = Promise.resolve()
	private drawTimer: ReturnType<typeof setTimeout> | null = null
	private stopped = false

	get manualId(): string { return this.options.manual }
	get conversation(): string { return this.options.conversation }

	private get library(): Manuals { return this.container.feature('manuals') as Manuals }

	/** The manual as it is on disk now, or undefined when its file is gone. */
	get manual(): ManualFile | undefined { return this.library.find(this.manualId) }

	private get cache(): any { return this.container.feature('conversationHistory').diskCache }
	private get storeKey(): string { return `workbench-manual:${this.manualId}:${this.conversation}` }

	get progress(): ManualProgress {
		const s = this.state.current
		return { current: s.current, finished: s.finished, statuses: [...s.statuses], viewing: s.viewing }
	}

	/** Read the saved place once. A build that was running when the host stopped is not built. */
	ready(): Promise<void> {
		this.loaded ??= (async () => {
			await this.library.refresh()
			const manual = this.manual
			if (!manual) return
			let saved: any = null
			try { if (await this.cache.has(this.storeKey)) saved = await this.cache.get(this.storeKey, true) } catch {}
			const progress = saved ? fitProgress(saved, manual) : freshProgress(manual)
			const reports = manual.steps.map((_, i) => (Array.isArray(saved?.reports) && typeof saved.reports[i] === 'string' ? saved.reports[i] : ''))
			const answers = manual.steps.map((_, i) => (Array.isArray(saved?.answers) && typeof saved.answers[i] === 'string' ? saved.answers[i] : ''))
			this.state.setState({ title: manual.title, ...progress, reports, answers, activity: '' })
		})()
		return this.loaded
	}

	private saving: Promise<void> = Promise.resolve()

	/** Save the place. Saves run one after another, so the last one written is the newest. */
	private save(): Promise<void> {
		this.saving = this.saving.then(async () => {
			const s = this.state.current
			try { await this.cache.set(this.storeKey, { manual: this.manualId, current: s.current, finished: s.finished, statuses: s.statuses, viewing: s.viewing, reports: s.reports, answers: s.answers }) }
			catch (err: any) { console.error(`[workbench] could not save the place in manual ${this.manualId}: ${err?.message}`) }
		})
		return this.saving
	}

	/** Resolves when the place is on disk. */
	saved(): Promise<void> { return this.saving }

	/** The place changed: save it, tell the follower, draw it. */
	private changed() {
		void this.save()
		this.brief()
		this.draw()
		const s = this.state.current
		this.library.emit('progress', { manual: this.manualId, conversation: this.conversation, current: s.current, finished: s.finished, statuses: [...s.statuses] })
	}

	private brief() {
		const manual = this.manual
		if (!manual || !this.follower) return
		try { this.follower.addSystemPromptExtension(PROMPT_KEY, manualBrief(manual, this.progress, this.state.get('answers') ?? [])) } catch {}
	}

	/**
	 * `assistant.use(session)` lands here: the assistant becomes the follower.
	 * It gets the booklet in its system prompt, kept up to date with the
	 * place, and the booklet opens on a canvas beside its chat.
	 */
	override setupToolsConsumer(consumer: any) {
		this.follower = consumer
		this.stopped = false
		void this.ready().then(() => {
			this.brief()
			this.openCanvas()
		})
	}

	// --- The canvas ---

	private get canvases(): any | undefined {
		try { return this.container.features.has('canvasHost') ? this.container.feature('canvasHost') : undefined } catch { return undefined }
	}

	/** Make the booklet's canvas and ask the app to show it beside the chat. */
	openCanvas(): string | null {
		const canvases = this.canvases
		const manual = this.manual
		if (!canvases || !manual) return null
		const id = manualCanvasId(this.manualId, this.conversation, (v) => String(this.container.utils.hashObject(v)))
		const made = canvases.create({ id, title: manual.title, chat: this.conversation })
		if (made.status !== 200) return null
		this.state.set('canvasId', id)
		this.library.track(this)
		this.draw()
		return id
	}

	/** Draw the booklet soon. Several changes in a row draw once. */
	draw() {
		if (this.drawTimer) return
		this.drawTimer = setTimeout(() => {
			this.drawTimer = null
			this.drawing = this.drawing.then(() => this.drawNow()).catch(() => {})
		}, 60)
	}

	/** Push the manual and the place to the page. A page that is not open is skipped: it draws when it links. */
	private async drawNow() {
		const canvases = this.canvases
		const id = this.state.get('canvasId')
		const manual = this.manual
		if (!canvases || !id || !manual) return
		if (!canvases.get(id)?.open) return
		const setup = await canvases.eval(id, manualCanvasSetup(), { keep: false, timeoutMs: 20_000 })
		if (!setup?.ok) { console.error(`[workbench] manual ${this.manualId}: could not set the canvas up: ${setup?.error}`); return }
		const s = this.state.current
		const data = {
			id: manual.id,
			title: manual.title,
			description: manual.description,
			pieces: manual.pieces,
			connections: manualConnections(manual),
			pages: manualPages(manual),
		}
		const place = { ...this.progress, activity: s.activity, turn: s.turn, architect: manual.architect, answers: manual.steps.map((_, i) => s.answers[i] ?? '') }
		const shown = await canvases.eval(id, `return window.manual.show(${JSON.stringify(data)}, ${JSON.stringify(place)})`, { keep: false, timeoutMs: 20_000 })
		if (!shown?.ok) console.error(`[workbench] manual ${this.manualId}: could not draw the page: ${shown?.error}`)
	}

	/** What the booklet page sent with `emit('manual', …)`: a page turn, or the build button. */
	fromPage(data: any) {
		if (!data || typeof data !== 'object') return
		const manual = this.manual
		if (!manual) return
		if (Number.isInteger(data.viewing)) {
			const page = Math.min(Math.max(0, data.viewing), manual.steps.length)
			if (page !== this.state.get('viewing')) {
				this.state.set('viewing', page)
				void this.save()
				this.brief()
				this.emit('pageTurned', page)
			}
		}
		if (data.build === true) {
			const s = this.state.current
			if (s.finished || s.statuses[s.current - 1] === 'building') return
			const step = manual.steps[s.current - 1]!
			const again = s.statuses[s.current - 1] === 'failed'
			this.library.emit('buildRequested', {
				assistant: MANUAL_PREFIX + this.manualId,
				conversation: this.conversation,
				step: s.current,
				text: `${again ? 'Try' : 'Build'} step ${s.current}${again ? ' again' : ''}: ${step.title}`,
			})
		}
	}

	// --- The tools ---

	/** The place, as the tools and the host's routes give it. */
	async manualStatus(_args: Record<string, never> = {}) {
		await this.ready()
		const manual = this.manual
		if (!manual) return { ok: false, error: `the manual ${this.manualId} is gone from disk` }
		const s = this.state.current
		return {
			ok: true,
			manual: manual.id,
			title: manual.title,
			steps: manual.steps.length,
			current: s.finished ? null : { number: s.current, title: manual.steps[s.current - 1]!.title },
			finished: s.finished,
			viewing: s.viewing,
			activity: s.activity || undefined,
			list: manual.steps.map((step, i) => ({ number: i + 1, title: step.title, status: s.statuses[i] ?? 'pending', ...(step.ask ? { ask: step.ask, answer: s.answers[i] || null } : {}), ...(s.reports[i] ? { report: s.reports[i] } : {}) })),
		}
	}

	/** Move the place to a step. That step and the later ones count as not built. */
	async goToStep(args: { step: number }) {
		await this.ready()
		const manual = this.manual
		if (!manual) return { ok: false, error: `the manual ${this.manualId} is gone from disk` }
		const n = Math.trunc(Number(args?.step))
		if (!(n >= 1 && n <= manual.steps.length)) return { ok: false, error: `the manual has steps 1 to ${manual.steps.length}` }
		const s = this.state.current
		if (s.statuses.includes('building')) return { ok: false, error: 'a step is building. Wait for it, or stop it.' }
		const statuses = s.statuses.map((st, i) => (i >= n - 1 ? 'pending' : st)) as StepStatus[]
		this.state.setState({ current: n, finished: false, statuses, viewing: n, turn: s.turn + 1 })
		this.changed()
		return { ok: true, current: { number: n, title: manual.steps[n - 1]!.title } }
	}

	/** Turn the booklet to a page. The place stays. */
	async turnToPage(args: { page: number }) {
		await this.ready()
		const manual = this.manual
		if (!manual) return { ok: false, error: `the manual ${this.manualId} is gone from disk` }
		const page = Math.min(Math.max(0, Math.trunc(Number(args?.page) || 0)), manual.steps.length)
		this.state.setState({ viewing: page, turn: this.state.get('turn')! + 1 })
		void this.save()
		this.brief()
		this.draw()
		return { ok: true, page, title: page === 0 ? manual.title : manual.steps[page - 1]!.title }
	}

	/** The architect for this manual: one instance, one saved conversation for all its steps. */
	private async architect(manual: Manual): Promise<any> {
		if (this.architectInstance) return this.architectInstance
		const manager = this.container.feature('assistantsManager')
		if (!manager.state.get('discovered')) await manager.discover()
		if (!manager.list().some((e: any) => e.name === manual.architect)) {
			throw new Error(`the builder assistant ${manual.architect} is not installed. Luca Desktop and \`luca setup\` install it to ~/.luca/assistants.`)
		}
		const architect: any = manager.create(manual.architect, { cached: false, historyMode: 'session', delegationDisabled: true })
		try { architect.disableDelegation?.() } catch {}
		// Its work shows up as a conversation of its own, so a person can read the raw build.
		architect.resumeThread(manager.threadPrefixFor(manual.architect) + `manual-${this.manualId}-${this.conversation}`)
		architect.on('toolCall', (name: string, args: any) => {
			this.state.set('activity', activityText(name, args))
			this.draw()
		})
		this.library.emit('architectStarted', architect, { manual: this.manualId, conversation: this.conversation })
		await architect.start()
		this.architectInstance = architect
		return architect
	}

	/**
	 * Build the step the manual is on: its prompt goes to the architect, and
	 * the place moves on when the architect reports it built.
	 */
	async buildStep(args: { answer?: string; note?: string } = {}) {
		await this.ready()
		await this.library.refresh()
		const manual = this.manual
		if (!manual) return { ok: false, error: `the manual ${this.manualId} is gone from disk` }
		const s = this.state.current
		const total = manual.steps.length
		if (s.finished) return { ok: false, finished: true, error: `all ${total} steps are built. goToStep builds one again.` }
		if (s.statuses.includes('building')) return { ok: false, error: 'a step is building already' }
		const number = s.current
		const step = manual.steps[number - 1]!
		if (step.ask) {
			const given = String(args?.answer ?? '').trim()
			if (given) {
				const answers = manual.steps.map((_, i) => this.state.get('answers')![i] ?? '')
				answers[number - 1] = given.slice(0, 8000)
				this.state.set('answers', answers)
			}
			// Nothing is built on a decision the person has not made.
			if (!this.state.get('answers')![number - 1]) return { ok: false, needsAnswer: true, step: { number, of: total, title: step.title }, ask: step.ask, error: 'this step asks the person first. Ask them, then call buildStep with `answer`.' }
		}
		const mark = (status: StepStatus, more: Partial<ManualSessionState> = {}) => {
			const statuses = [...this.state.get('statuses')!] as StepStatus[]
			statuses[number - 1] = status
			this.state.setState({ statuses, ...more })
			this.changed()
		}
		this.stopped = false
		mark('building', { activity: `handing the step to ${manual.architect}` })
		this.emit('stepStarted', { number, title: step.title })
		let answer = ''
		try {
			const architect = await this.architect(manual)
			answer = String(await architect.ask(stepPrompt(manual, number, args?.note ?? '', this.state.get('answers') ?? [])) ?? '')
		} catch (err: any) {
			const stopped = this.stopped || err?.name === 'ConversationAbortError'
			const reason = stopped ? 'stopped before it finished' : String(err?.message ?? err).split('\n')[0]!.slice(0, 300)
			// A stop is not a failure: the step is simply not built yet.
			mark(stopped ? 'pending' : 'failed', { activity: '' })
			this.emit('stepFinished', { number, title: step.title, built: false, reason })
			return { ok: false, step: { number, of: total, title: step.title }, built: false, ...(stopped ? { stopped: true } : {}), error: reason }
		}
		const read = readReport(answer)
		const reports = [...this.state.get('reports')!]
		reports[number - 1] = read.report.length > MAX_REPORT ? read.report.slice(0, MAX_REPORT) + '…' : read.report
		if (!read.built) {
			mark('failed', { activity: '', reports })
			this.emit('stepFinished', { number, title: step.title, built: false, reason: read.reason })
			return { ok: false, step: { number, of: total, title: step.title }, built: false, error: read.reason, report: read.report }
		}
		const finished = number === total
		mark('done', { activity: '', reports, finished, current: finished ? total : number + 1 })
		this.emit('stepFinished', { number, title: step.title, built: true, reason: '' })
		const next = finished ? null : { number: number + 1, of: total, title: manual.steps[number]!.title }
		return { ok: true, step: { number, of: total, title: step.title }, built: true, report: read.report, next, finished }
	}

	/** Stop the step that is building. The step stays not built. */
	stop(): boolean {
		if (!this.state.get('statuses')!.includes('building')) return false
		this.stopped = true
		try { this.architectInstance?.abort() } catch {}
		return true
	}
}

// ---------------------------------------------------------------------------

export const ManualsStateSchema = FeatureStateSchema.extend({
	manuals: z.array(z.string()).default([]).describe('Ids of the manuals on disk'),
	sessions: z.array(z.object({ manual: z.string(), conversation: z.string(), canvasId: z.string() })).default([]).describe('Conversations with a booklet open'),
}).describe('The manuals of this project')
export type ManualsState = z.infer<typeof ManualsStateSchema>
export const ManualsOptionsSchema = FeatureOptionsSchema.extend({}).describe('Options for the manuals library')
export type ManualsOptions = z.infer<typeof ManualsOptionsSchema>

/**
 * The instruction manuals this project can follow. One per host. It reads
 * the manual files, lists each as an assistant named `manual:<id>`, and
 * makes one `manualSession` per conversation that follows one.
 *
 * Workbench only: registered when the workbench host loads.
 *
 * @example
 * ```typescript
 * const manuals = container.feature('manuals')
 * await manuals.refresh()
 * manuals.list().map((m) => m.title)
 * const session = manuals.session('todo-api', 'desk-1')
 * await session.buildStep({})
 * ```
 */
export class Manuals extends Feature<ManualsState, ManualsOptions> {
	static override shortcut = 'features.manuals' as const
	static override stability = 'experimental' as const
	static override category = 'ai-assistants' as const
	static override stateSchema = ManualsStateSchema
	static override optionsSchema = ManualsOptionsSchema
	static override eventsSchema = FeatureEventsSchema.extend({
		buildRequested: z.tuple([z.object({ assistant: z.string(), conversation: z.string(), step: z.number(), text: z.string() })]).describe('The reader pressed the build button on the booklet. `text` is what to send to the chat'),
		architectStarted: z.tuple([z.any().describe('The architect assistant, before it starts'), z.object({ manual: z.string(), conversation: z.string() })]).describe('A manual made its architect: give it more tools here'),
		progress: z.tuple([z.object({ manual: z.string(), conversation: z.string(), current: z.number(), finished: z.boolean(), statuses: z.array(z.string()) })]).describe('The place in a manual changed'),
	})
	static { Feature.register(this, 'manuals') }

	override get initialState(): ManualsState {
		return { ...super.initialState, manuals: [], sessions: [] }
	}

	private found = new Map<string, ManualFile>()
	private problems: Array<{ file: string; error: string }> = []
	private registered = new Set<string>()
	private watching = false

	/** Where manual files are looked for, in order. */
	folders(): string[] {
		const fs = this.container.feature('fs')
		const list = (dir: string): string[] => { try { return fs.exists(dir) ? fs.readdirSync(dir).filter((n: string) => !n.startsWith('.')) : [] } catch { return [] } }
		return manualFolders(String(this.container.cwd), String(this.container.feature('os').homedir), process.env.LUCA_WORKBENCH_MANUALS, (...p) => this.container.paths.resolve(...p), list)
	}

	/**
	 * Read every manual from disk again and list each as an assistant. An
	 * edit to a manual file shows after the next refresh.
	 */
	async refresh(): Promise<this> {
		const fs = this.container.feature('fs')
		const found = new Map<string, ManualFile>()
		const problems: Array<{ file: string; error: string }> = []
		for (const dir of this.folders()) {
			let names: string[] = []
			try { if (fs.exists(dir)) names = fs.readdirSync(dir) } catch { continue }
			for (const name of names.sort()) {
				if (!/\.mdx?$/.test(name) || /^readme\.mdx?$/i.test(name)) continue
				const file = this.container.paths.resolve(dir, name)
				const id = name.replace(/\.mdx?$/, '')
				if (found.has(id)) continue
				try { found.set(id, { ...(await parseManual(id, String(fs.readFile(file, 'utf8')))), file }) }
				catch (err: any) { problems.push({ file, error: String(err?.message ?? err) }) }
			}
		}
		this.found = found
		this.problems = problems
		this.state.set('manuals', [...found.keys()])
		this.registerAssistants()
		return this
	}

	/** Manual files that did not load, and why. */
	get errors(): Array<{ file: string; error: string }> { return [...this.problems] }

	/** A manual by id, as of the last refresh. */
	find(id: string): ManualFile | undefined { return this.found.get(id) }

	/** The manuals, as of the last refresh. */
	list(): Array<{ id: string; assistant: string; title: string; description: string; recipe: string; steps: number; pieces: number; file: string }> {
		return [...this.found.values()].map((m) => ({ id: m.id, assistant: MANUAL_PREFIX + m.id, title: m.title, description: m.description, recipe: m.recipe, steps: m.steps.length, pieces: m.pieces.length, file: m.file }))
	}

	/** True for an assistant name that follows a manual on disk. */
	owns(assistant: string): boolean {
		const id = manualIdOf(assistant)
		return !!id && this.found.has(id)
	}

	/**
	 * Each manual is an assistant, `manual:<id>`: a registered factory on
	 * the assistants manager, so every chat route can open it. The assistant
	 * has four tools and no others.
	 */
	private registerAssistants() {
		let manager: any
		try { manager = this.container.feature('assistantsManager') } catch { return }
		for (const id of this.found.keys()) {
			const name = MANUAL_PREFIX + id
			if (this.registered.has(name)) continue
			this.registered.add(name)
			manager.register(name, (options: Record<string, any>) => {
				const manual = this.find(id)
				if (!manual) throw new Error(`the manual ${id} is gone from disk`)
				return this.container.feature('assistant', {
					...options,
					name,
					systemPrompt: followerPrompt(manual),
					allowTools: Object.keys(ManualSession.tools),
				} as any)
			})
		}
	}

	/** The session of one conversation following one manual. */
	session(manual: string, conversation: string): ManualSession {
		return this.container.feature('manualSession', { manual, conversation }) as ManualSession
	}

	/**
	 * What the host gives a chat of `manual:<id>`: the session's tools. The
	 * bundle's setup makes that chat's assistant the follower. Null for any
	 * other assistant.
	 */
	toolsFor(assistant: string, conversation: string): ToolsBundle | null {
		const id = manualIdOf(assistant)
		if (!id || !this.found.has(id) || !conversation) return null
		return this.session(id, conversation).toTools()
	}

	/** Fill in what `GET /assistants` shows for the manual assistants. */
	decorate(assistants: any[]): any[] {
		for (const a of assistants) {
			const manual = this.find(manualIdOf(a?.name) ?? '')
			if (!manual) continue
			a.description = `Instruction manual: ${manual.title}. ${manual.steps.length} steps, built by ${manual.architect}.`
			a.source = 'manual'
			a.folder = this.container.paths.dirname(manual.file)
		}
		return assistants
	}

	/** @internal A session opened its canvas: page events for that canvas go to it. */
	track(session: ManualSession) {
		const canvasId = session.state.get('canvasId')
		if (!canvasId) return
		const rest = this.state.get('sessions')!.filter((s) => s.canvasId !== canvasId)
		this.state.set('sessions', [...rest, { manual: session.manualId, conversation: session.conversation, canvasId }])
		this.watchCanvases()
	}

	private sessionOfCanvas(canvasId: string): ManualSession | undefined {
		const s = this.state.get('sessions')!.find((x) => x.canvasId === canvasId)
		return s ? this.session(s.manual, s.conversation) : undefined
	}

	/** Hear the booklet pages: a button press, a page turn, a page that loaded again. */
	watchCanvases() {
		if (this.watching) return
		let canvases: any
		try { canvases = this.container.features.has('canvasHost') ? this.container.feature('canvasHost') : undefined } catch {}
		if (!canvases) return
		this.watching = true
		canvases.on('pageEvent', (id: string, name: string, data: unknown) => { if (name === 'manual') this.sessionOfCanvas(id)?.fromPage(data) })
		canvases.on('pageReady', (id: string) => { this.sessionOfCanvas(id)?.draw() })
	}

	/** Stop the step a conversation is building, if one is. */
	stop(assistant: string, conversation: string): boolean {
		const id = manualIdOf(assistant)
		if (!id || !this.found.has(id) || !conversation) return false
		return this.session(id, conversation).stop()
	}
}
