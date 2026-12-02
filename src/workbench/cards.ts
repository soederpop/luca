/**
 * Chat cards for the workbench: a small native view in a chat that the host
 * owns and the app draws.
 *
 * A card is a list of blocks: text, key/value rows, a status line, a choice
 * list, a text input, buttons. The app draws each block as sent and posts
 * back what the person picked or typed. It knows nothing else about the
 * card, so a plugin makes a new kind of card with no app change.
 *
 * A card either belongs to a tool call (`inline`: the `askUser` question,
 * drawn where the call is in the transcript) or to the conversation (pinned
 * above the message box until its owner removes it).
 *
 * `chatCards` is one feature instance per conversation,
 * `container.feature('chatCards', { chat: conversationId })`. `ChatSessions`
 * turns its events into `chat-card` frames and `POST /chat/card` into
 * `answer()` or `cancel()`.
 */
import { z } from 'zod'
import { Feature } from '../node/feature.js'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../schemas/base.js'
import type { ToolsBundle } from '../helper.js'

declare module 'luca/feature' {
	interface AvailableFeatures {
		chatCards: typeof ChatCards
	}
}

const ToneSchema = z.enum(['good', 'warn', 'bad', 'info', 'accent', 'muted'])

export const CardOptionSchema = z.object({
	value: z.string().describe('What the answer carries when this option is picked'),
	label: z.string().describe('The text shown'),
	detail: z.string().optional().describe('One line under the label'),
	recommended: z.boolean().optional().describe('Shown with a badge; picked already in a multiple choice'),
})

export const CardBlockSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('text'), text: z.string().describe('Markdown') }),
	z.object({
		type: z.literal('fields'),
		rows: z.array(z.object({ label: z.string(), value: z.string() })).describe('Key and value rows'),
	}),
	z.object({
		type: z.literal('status'),
		text: z.string().describe('One line: what is going on'),
		tone: ToneSchema.optional().describe('The color of the line'),
		progress: z.number().min(0).max(1).optional().describe('A progress bar, 0 to 1'),
	}),
	z.object({
		type: z.literal('choice'),
		id: z.string().describe('The key of this block in the answer values'),
		label: z.string().optional(),
		options: z.array(CardOptionSchema),
		multiple: z.boolean().optional().describe('Checkboxes: any number of options'),
		other: z.boolean().optional().describe('Add a text field for an answer that is not an option. Its text is the value `<id>.other`'),
		submit: z.boolean().optional().describe('A click on an option sends the card at once (single choice only)'),
	}),
	z.object({
		type: z.literal('input'),
		id: z.string().describe('The key of this block in the answer values'),
		label: z.string().optional(),
		placeholder: z.string().optional(),
		secret: z.boolean().optional().describe('Draw a password field. The value still comes back in the answer: keep it out of the conversation yourself'),
		multiline: z.boolean().optional(),
	}),
	z.object({
		type: z.literal('buttons'),
		buttons: z.array(z.object({
			value: z.string().describe('The `action` of the answer'),
			label: z.string(),
			tone: ToneSchema.optional(),
		})),
	}),
])
export type CardBlock = z.infer<typeof CardBlockSchema>

export const CardSpecSchema = z.object({
	id: z.string().optional().describe('Give one to update the same card later. Made up when left out'),
	title: z.string().optional().describe('The headline'),
	chip: z.string().optional().describe('A short topic label over the headline'),
	blocks: z.array(CardBlockSchema).describe('What the card shows, top to bottom'),
})
export type CardSpec = z.infer<typeof CardSpecSchema>

export const CardAnswerSchema = z.object({
	action: z.string().describe('The value of the button pressed; `submit` when the card had none'),
	values: z.record(z.string(), z.array(z.string())).describe('Per block id: the option values picked, or the text typed as one entry. `<id>.other` holds a choice\'s free text'),
})
export type CardAnswer = z.infer<typeof CardAnswerSchema>

export const CardSchema = CardSpecSchema.extend({
	id: z.string(),
	status: z.enum(['open', 'waiting', 'answered', 'cancelled']).describe('open: shown, its buttons work, nothing waits on it. waiting: a caller of ask() waits. answered and cancelled: settled, drawn read only'),
	inline: z.boolean().describe('True for a card that belongs to a tool call; false for one pinned to the conversation'),
	answerText: z.string().optional().describe('The answer in one line, once there is one'),
})
export type Card = z.infer<typeof CardSchema>

const interactive = (block: CardBlock) => block.type === 'choice' || block.type === 'input' || block.type === 'buttons'

/**
 * A spec as the app draws it. A card with a field to fill and no button gets
 * a Send button, so the app never has to decide how a card is sent. A single
 * choice that sends on click needs none. Pure.
 */
export function normalizeBlocks(blocks: CardBlock[]): CardBlock[] {
	const fields = blocks.filter((b) => b.type === 'choice' || b.type === 'input')
	if (!fields.length || blocks.some((b) => b.type === 'buttons')) return blocks
	const only = fields.length === 1 ? fields[0]! : null
	if (only?.type === 'choice' && only.submit && !only.multiple && !only.other) return blocks
	return [...blocks, { type: 'buttons', buttons: [{ value: 'submit', label: 'Send' }] }]
}

/** The answer in one line: the labels picked, the text typed, else the button. Secret values are left out. Pure. */
export function answerText(blocks: CardBlock[], answer: CardAnswer): string {
	const parts: string[] = []
	for (const block of blocks) {
		if (block.type === 'choice') {
			for (const value of answer.values[block.id] ?? []) parts.push(block.options.find((o) => o.value === value)?.label ?? value)
			const other = answer.values[`${block.id}.other`]?.[0]?.trim()
			if (other) parts.push(other)
		}
		if (block.type === 'input') {
			const text = answer.values[block.id]?.[0]?.trim()
			if (text) parts.push(block.secret ? `${block.label || block.id}: (hidden)` : text)
		}
	}
	if (parts.length) return parts.join(', ')
	for (const block of blocks) {
		if (block.type !== 'buttons') continue
		const button = block.buttons.find((b) => b.value === answer.action)
		if (button) return button.label
	}
	return answer.action
}

/**
 * A card after it is settled: what it said stays, its fields and buttons go,
 * and one status line says what was answered. Pure.
 */
export function settledBlocks(blocks: CardBlock[], text: string, cancelled: boolean): CardBlock[] {
	return [
		...blocks.filter((b) => !interactive(b)),
		{ type: 'status', text: cancelled ? 'Skipped' : text, tone: cancelled ? 'muted' : 'good' },
	]
}

/**
 * An answer checked against the card: unknown option values and block ids
 * are dropped, a single choice keeps one value. Throws one line when the
 * card has fields and none of them is filled. Pure.
 */
export function checkAnswer(blocks: CardBlock[], raw: unknown): CardAnswer {
	const given = raw && typeof raw === 'object' ? raw as any : {}
	const list = (key: string): string[] => {
		const v = given.values?.[key]
		return (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]).map((x: unknown) => String(x)).filter((x: string) => x.trim() !== '')
	}
	const values: Record<string, string[]> = {}
	let fields = 0
	for (const block of blocks) {
		if (block.type === 'choice') {
			fields++
			const known = list(block.id).filter((v) => block.options.some((o) => o.value === v))
			const picked = block.multiple ? [...new Set(known)] : known.slice(0, 1)
			if (picked.length) values[block.id] = picked
			const other = block.other ? list(`${block.id}.other`).slice(0, 1) : []
			if (other.length && (block.multiple || !picked.length)) values[`${block.id}.other`] = other
		}
		if (block.type === 'input') {
			fields++
			const text = list(block.id).slice(0, 1)
			if (text.length) values[block.id] = text
		}
	}
	const buttons = blocks.flatMap((b) => (b.type === 'buttons' ? b.buttons : []))
	const action = typeof given.action === 'string' && given.action ? given.action : 'submit'
	if (buttons.length && !buttons.some((b) => b.value === action)) throw new Error(`This card has no button "${action}"`)
	// Only the plain Send needs something to send; a named button (Approve, Stop) is an answer by itself.
	if (fields && !Object.keys(values).length && action === 'submit') throw new Error('Pick an option or type an answer first')
	return { action, values }
}

/**
 * An answer from one line of text, for the command line (`:answer 2`): an
 * option by its number, label or value, a button by its label, else the
 * text itself for the card's free text field. Throws when the text fits
 * nothing on the card. Pure.
 */
export function answerFromText(blocks: CardBlock[], text: string): CardAnswer {
	const typed = text.trim()
	const same = (a: string) => a.trim().toLowerCase() === typed.toLowerCase()
	const choice = blocks.find((b) => b.type === 'choice')
	if (choice?.type === 'choice') {
		const n = /^\d+$/.test(typed) ? Number(typed) : 0
		const option = choice.options[n - 1] ?? choice.options.find((o) => same(o.label) || same(o.value))
		if (option) return checkAnswer(blocks, { values: { [choice.id]: [option.value] } })
	}
	for (const block of blocks) {
		if (block.type !== 'buttons') continue
		const button = block.buttons.find((b) => same(b.label) || same(b.value))
		if (button && button.value !== 'submit') return checkAnswer(blocks, { action: button.value, values: {} })
	}
	const input = blocks.find((b) => b.type === 'input')
	if (input?.type === 'input') return checkAnswer(blocks, { values: { [input.id]: [typed] } })
	if (choice?.type === 'choice' && choice.other) return checkAnswer(blocks, { values: { [`${choice.id}.other`]: [typed] } })
	throw new Error(`"${typed}" is not one of this card's options`)
}

// --- askUser ---

export const askUserSchema = z.object({
	kind: z.enum(['select', 'multiselect', 'confirm', 'text']).describe('select: one choice. multiselect: checkboxes, only when the options do not exclude each other. confirm: yes or no. text: a free answer.'),
	question: z.string().min(1).max(2000).describe('The one question shown to the user.'),
	header: z.string().max(24).optional().describe('A short topic label over the question, like "Pricing".'),
	options: z.array(z.object({
		label: z.string().min(1).max(200).describe('Short option text. Do not add "(Recommended)": the card shows a badge.'),
		value: z.string().max(200).optional().describe('What comes back when it is picked. The label when left out.'),
		description: z.string().max(300).optional().describe('One line of detail under the label.'),
		recommended: z.boolean().optional().describe('The option you recommend.'),
	})).max(10).optional().describe('Choices for select and multiselect (2 to 10). Leave out for confirm and text. Never add an "Other" option: the card has a text field for that.'),
	recommendation: z.string().max(500).optional().describe('Why you recommend the marked option, in one or two sentences.'),
	allowOther: z.boolean().optional().describe('Let the user type an answer that is not an option. On by default.'),
}).describe('Ask the user ONE question in a card in the chat and wait for the answer. The result is `{ value, label }` (select, confirm, text), `{ values, labels }` (multiselect), with `other` set when the user typed their own answer, or `{ cancelled: true }` when they skipped it. Respect a skip: go on without the answer and do not ask again at once.')
export type AskUserArgs = z.infer<typeof askUserSchema>

export const ASK_USER_PROMPT = [
	'## Asking The User',
	'You can use askUser to ask the user a question in a card in the chat. It waits for the answer and returns it as the tool result.',
	'Ask one question per call, and only when the answer changes what you do next. Mark the option you recommend and say why in `recommendation`.',
	'If the result is `{ cancelled: true }` the user skipped the question: go on without that answer and do not ask again at once.',
].join('\n')

/** The card of one askUser question. `answer` is the id of its one field. Pure. */
export function askUserCard(args: AskUserArgs): CardSpec {
	const other = args.allowOther !== false
	const options = (args.options ?? []).map((o) => ({
		value: o.value || o.label,
		label: o.label,
		...(o.description ? { detail: o.description } : {}),
		...(o.recommended ? { recommended: true } : {}),
	}))
	const why: CardBlock[] = args.recommendation ? [{ type: 'text', text: `**Recommended:** ${args.recommendation}` }] : []
	let blocks: CardBlock[]
	if (args.kind === 'text') {
		blocks = [{ type: 'input', id: 'answer', multiline: true, placeholder: 'Your answer' }]
	} else if (args.kind === 'confirm') {
		blocks = [{ type: 'choice', id: 'answer', options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }], submit: true, other }, ...why]
	} else if (args.kind === 'multiselect') {
		blocks = [{ type: 'choice', id: 'answer', options, multiple: true, other }, ...why]
	} else {
		blocks = [{ type: 'choice', id: 'answer', options, submit: true, other }, ...why]
	}
	return { title: args.question, ...(args.header ? { chip: args.header } : {}), blocks }
}

/** What askUser returns to the model for an answer to `askUserCard(args)`. Pure. */
export function askUserResult(args: AskUserArgs, card: CardSpec, answer: CardAnswer) {
	const picked = answer.values.answer ?? []
	const other = answer.values['answer.other']?.[0]
	const choice = card.blocks.find((b) => b.type === 'choice')
	const label = (value: string) => (choice?.type === 'choice' ? choice.options.find((o) => o.value === value)?.label : undefined) ?? value
	if (args.kind === 'multiselect') return { values: picked, labels: picked.map(label), ...(other ? { other } : {}) }
	if (other !== undefined) return { value: other, label: other, other: true }
	const value = picked[0] ?? ''
	return { value, label: label(value) }
}

/**
 * The card of an askUser call read back from a saved conversation: the
 * question with its answer, settled. `result` is the tool result as saved;
 * a missing one (the turn was stopped) reads as skipped. Null when the
 * arguments are not an askUser call. Pure.
 */
export function askUserCardFromHistory(id: string, rawArgs: unknown, rawResult: unknown): Card | null {
	const parse = (v: unknown) => { if (typeof v !== 'string') return v; try { return JSON.parse(v) } catch { return undefined } }
	const args = askUserSchema.safeParse(parse(rawArgs))
	if (!args.success) return null
	const spec = askUserCard(args.data)
	const result: any = parse(rawResult)
	const cancelled = !result || typeof result !== 'object' || result.cancelled === true || 'error' in result
	const text = cancelled ? '' : [...(Array.isArray(result.labels) ? result.labels : [result.label ?? result.value]), ...(Array.isArray(result.labels) && result.other ? [result.other] : [])]
		.filter((x) => typeof x === 'string' && x).join(', ')
	return {
		id, title: spec.title, ...(spec.chip ? { chip: spec.chip } : {}),
		blocks: settledBlocks(spec.blocks, text, cancelled),
		status: cancelled ? 'cancelled' : 'answered', inline: true,
		...(cancelled ? {} : { answerText: text }),
	}
}

// --- The feature ---

export const ChatCardsStateSchema = FeatureStateSchema.extend({
	cards: z.array(CardSchema).default([]).describe('The cards of this conversation, oldest first: pinned ones, and the questions of the turn in flight'),
}).describe('The cards of one conversation')
export type ChatCardsState = z.infer<typeof ChatCardsStateSchema>

export const ChatCardsOptionsSchema = FeatureOptionsSchema.extend({
	chat: z.string().describe('The conversation id the cards belong to'),
}).describe('Options for the cards of one conversation')
export type ChatCardsOptions = z.infer<typeof ChatCardsOptionsSchema>

type Waiter = { resolve: (answer: CardAnswer | null) => void }

/**
 * The cards of one workbench chat. A card is a small native view in the
 * chat, built from blocks (text, fields, a status line, a choice list, a
 * text input, buttons). Luca Desktop draws it and posts back what the person
 * picked.
 *
 * There is one instance per conversation. Pass exactly `{ chat }`, since
 * instances are cached by their options: the workbench host listens on that
 * same instance.
 *
 * - `show()` pins a card over the message box and `update()` changes it in
 *   place: a build's progress, a plan with an Approve button. A press of one
 *   of its buttons emits `answered`; the card stays until `remove()`.
 * - `ask()` shows a card and waits for its answer. One card waits at a time.
 * - `toTools()` gives an assistant `askUser`, which is `ask()` with a
 *   question card.
 *
 * Workbench only: registered when the workbench host starts.
 *
 * @example
 * ```typescript
 * const cards = container.feature('chatCards', { chat: conversationId })
 * cards.show({ id: 'build', title: 'Building', blocks: [{ type: 'status', text: 'Step 1 of 3', progress: 0.33 }] })
 * cards.update('build', { blocks: [{ type: 'status', text: 'Done', tone: 'good', progress: 1 }] })
 * const answer = await cards.ask({ title: 'Deploy now?', blocks: [{ type: 'buttons', buttons: [{ value: 'yes', label: 'Deploy' }, { value: 'no', label: 'Not yet' }] }] })
 * ```
 */
export class ChatCards extends Feature<ChatCardsState, ChatCardsOptions> {
	static override shortcut = 'features.chatCards' as const
	static override stability = 'experimental' as const
	static override category = 'ai-assistants' as const
	static override stateSchema = ChatCardsStateSchema
	static override optionsSchema = ChatCardsOptionsSchema
	static override eventsSchema = FeatureEventsSchema.extend({
		cardChanged: z.tuple([CardSchema.describe('The card as it now is')]).describe('A card was shown, updated or settled'),
		cardRemoved: z.tuple([z.string().describe('The card id')]).describe('A card was taken away'),
		answered: z.tuple([z.string().describe('The card id'), CardAnswerSchema.describe('The button pressed and the values')]).describe('The person answered a card. An open card stays as it is; a waiting one is settled'),
	})
	static { Feature.register(this, 'chatCards') }

	private waiters = new Map<string, Waiter>()
	/** Blocks as given, by card id: an answer is checked against these after the card is settled too. */
	private specs = new Map<string, CardBlock[]>()

	/** The conversation id. */
	get chat(): string { return this.options.chat }

	/** Every card of the conversation, oldest first. */
	get cards(): Card[] { return this.state.get('cards') ?? [] }

	/** The card a caller of `ask()` waits on, if any. */
	get waiting(): Card | null { return this.cards.find((c) => c.status === 'waiting') ?? null }

	/**
	 * One card by its id.
	 *
	 * @param id The card id
	 * @returns The card, or null
	 * @example
	 * ```typescript
	 * cards.card('build')?.status
	 * ```
	 */
	card(id: string): Card | null { return this.cards.find((c) => c.id === id) ?? null }

	private put(card: Card) {
		const has = this.cards.some((c) => c.id === card.id)
		this.state.set('cards', has ? this.cards.map((c) => (c.id === card.id ? card : c)) : [...this.cards, card])
		this.emit('cardChanged', card)
	}

	private make(spec: CardSpec, status: Card['status'], inline: boolean): Card {
		const parsed = CardSpecSchema.parse(spec)
		const id = parsed.id || `card-${String(this.container.utils.uuid()).slice(0, 8)}`
		const blocks = normalizeBlocks(parsed.blocks)
		this.specs.set(id, blocks)
		return { id, ...(parsed.title ? { title: parsed.title } : {}), ...(parsed.chip ? { chip: parsed.chip } : {}), blocks, status, inline }
	}

	/**
	 * Pin a card to the conversation, or replace the one with the same id.
	 * Nothing waits on it. Its buttons work: a press emits `answered`.
	 *
	 * @param spec The card: `id` (to update it later), `title`, `chip`, `blocks`
	 * @returns The card as shown
	 * @example
	 * ```typescript
	 * cards.show({ id: 'plan', title: 'Plan', blocks: [
	 *   { type: 'fields', rows: [{ label: 'Steps', value: '3' }] },
	 *   { type: 'buttons', buttons: [{ value: 'approve', label: 'Approve', tone: 'good' }] },
	 * ] })
	 * cards.on('answered', (id, answer) => { if (id === 'plan' && answer.action === 'approve') start() })
	 * ```
	 */
	show(spec: CardSpec): Card {
		const card = this.make(spec, 'open', false)
		this.put(card)
		return card
	}

	/**
	 * Change a card in place. Only the fields given change.
	 *
	 * @param id The card id
	 * @param patch New `title`, `chip` or `blocks`
	 * @returns The card as it now is, or null when there is no such card
	 * @example
	 * ```typescript
	 * cards.update('build', { blocks: [{ type: 'status', text: 'Step 2 of 3', progress: 0.66 }] })
	 * ```
	 */
	update(id: string, patch: Partial<Omit<CardSpec, 'id'>>): Card | null {
		const current = this.card(id)
		if (!current) return null
		const next: Card = { ...current }
		if (patch.title !== undefined) next.title = patch.title
		if (patch.chip !== undefined) next.chip = patch.chip
		if (patch.blocks) {
			next.blocks = normalizeBlocks(z.array(CardBlockSchema).parse(patch.blocks))
			this.specs.set(id, next.blocks)
		}
		this.put(next)
		return next
	}

	/**
	 * Take a card away. A caller waiting on it gets null.
	 *
	 * @param id The card id
	 * @returns True when there was one
	 * @example
	 * ```typescript
	 * cards.remove('build')
	 * ```
	 */
	remove(id: string): boolean {
		if (!this.card(id)) return false
		this.waiters.get(id)?.resolve(null)
		this.waiters.delete(id)
		this.specs.delete(id)
		this.state.set('cards', this.cards.filter((c) => c.id !== id))
		this.emit('cardRemoved', id)
		return true
	}

	/**
	 * Show a card and wait for its answer. The card is then settled: it stays,
	 * read only, with the answer in one line. Throws when another card waits:
	 * a person answers one question at a time.
	 *
	 * @param spec The card
	 * @param options `inline: true` for a card that belongs to a tool call (the host draws it at that call); `signal` cancels the wait
	 * @returns The answer, or null when the person skipped it or the wait was cancelled
	 * @example
	 * ```typescript
	 * const answer = await cards.ask({ title: 'Which port?', blocks: [{ type: 'input', id: 'port', placeholder: '3000' }] })
	 * const port = answer?.values.port?.[0]
	 * ```
	 */
	async ask(spec: CardSpec, options: { inline?: boolean; signal?: AbortSignal } = {}): Promise<CardAnswer | null> {
		if (this.waiting) throw new Error('A card is already waiting for an answer. Ask one question at a time.')
		const card = this.make(spec, 'waiting', !!options.inline)
		const answer = new Promise<CardAnswer | null>((resolve) => this.waiters.set(card.id, { resolve }))
		const onAbort = () => { this.cancel(card.id) }
		options.signal?.addEventListener('abort', onAbort, { once: true })
		this.put(card)
		if (options.signal?.aborted) onAbort()
		try { return await answer } finally { options.signal?.removeEventListener('abort', onAbort) }
	}

	/**
	 * Answer a card, as the person's click does. The answer is checked against
	 * the card first.
	 *
	 * @param id The card id
	 * @param answer `{ action, values }` as the app posts it
	 * @returns The checked answer
	 * @throws When there is no such card, it is settled already, or the answer does not fit it
	 * @example
	 * ```typescript
	 * cards.answer(card.id, { action: 'submit', values: { answer: ['yes'] } })
	 * ```
	 */
	answer(id: string, answer: unknown): CardAnswer {
		const card = this.card(id)
		if (!card) throw new Error('That card is gone')
		if (card.status === 'answered' || card.status === 'cancelled') throw new Error('That card is answered already')
		const blocks = this.specs.get(id) ?? card.blocks
		const checked = checkAnswer(blocks, answer)
		if (card.status === 'waiting') {
			const text = answerText(blocks, checked)
			this.put({ ...card, status: 'answered', answerText: text, blocks: settledBlocks(blocks, text, false) })
			this.waiters.get(id)?.resolve(checked)
			this.waiters.delete(id)
		}
		this.emit('answered', id, checked)
		return checked
	}

	/**
	 * Answer the waiting card from one line of text: an option by number,
	 * label or value, a button by its label, else the text for its free field.
	 *
	 * @param id The card id
	 * @param text What was typed
	 * @returns The checked answer
	 * @example
	 * ```typescript
	 * cards.answerWithText(card.id, '2')
	 * ```
	 */
	answerWithText(id: string, text: string): CardAnswer {
		const card = this.card(id)
		if (!card) throw new Error('That card is gone')
		return this.answer(id, answerFromText(this.specs.get(id) ?? card.blocks, text))
	}

	/**
	 * Skip a waiting card: its caller gets null and the card is settled as
	 * skipped. An open card is left alone.
	 *
	 * @param id The card id
	 * @returns True when a waiting card was skipped
	 * @example
	 * ```typescript
	 * cards.cancel(card.id)
	 * ```
	 */
	cancel(id: string): boolean {
		const card = this.card(id)
		if (!card || card.status !== 'waiting') return false
		this.put({ ...card, status: 'cancelled', blocks: settledBlocks(this.specs.get(id) ?? card.blocks, '', true) })
		this.waiters.get(id)?.resolve(null)
		this.waiters.delete(id)
		return true
	}

	/**
	 * Skip whatever waits. The host calls it when a reply is stopped or ends.
	 *
	 * @returns How many cards were skipped
	 * @example
	 * ```typescript
	 * cards.cancelWaiting()
	 * ```
	 */
	cancelWaiting(): number {
		return this.cards.filter((c) => c.status === 'waiting').filter((c) => this.cancel(c.id)).length
	}

	/**
	 * Drop the settled cards of tool calls. The host calls it when a turn
	 * ends: from then on the saved conversation has them.
	 *
	 * @example
	 * ```typescript
	 * cards.forgetSettled()
	 * ```
	 */
	forgetSettled(): void {
		const gone = this.cards.filter((c) => c.inline && c.status !== 'waiting')
		if (!gone.length) return
		for (const c of gone) this.specs.delete(c.id)
		this.state.set('cards', this.cards.filter((c) => !gone.includes(c)))
	}

	/**
	 * The tools an assistant gets: `askUser`, one question in a card. Use it
	 * with `assistant.use(cards.toTools())`; the bundle's setup tells the
	 * assistant when to ask.
	 *
	 * @returns `{ schemas, handlers, setup }`
	 * @example
	 * ```typescript
	 * assistant.use(container.feature('chatCards', { chat: conversationId }).toTools())
	 * ```
	 */
	override toTools(): ToolsBundle {
		return {
			schemas: { askUser: askUserSchema },
			handlers: {
				askUser: async (raw: unknown) => {
					const parsed = askUserSchema.safeParse(raw)
					if (!parsed.success) return { error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') }
					const args = parsed.data
					if ((args.kind === 'select' || args.kind === 'multiselect') && !args.options?.length) return { error: `kind '${args.kind}' needs options` }
					const spec = askUserCard(args)
					let answer: CardAnswer | null
					try { answer = await this.ask(spec, { inline: true }) } catch (err: any) { return { error: String(err?.message ?? err) } }
					return answer ? askUserResult(args, spec, answer) : { cancelled: true }
				},
			},
			setup: (consumer: any) => { consumer.addSystemPromptExtension?.('chatCards', ASK_USER_PROMPT) },
			provider: { name: 'chatCards' } as any,
		}
	}
}

export default ChatCards
