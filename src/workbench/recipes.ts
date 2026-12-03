/**
 * Recipes: what the app shows a person for the manuals and the scripted
 * guides. Each one runs on an assistant (`manual:<id>`, `guide:<id>`), but a
 * person does not pick it from the assistants list: it has its own list.
 *
 * Pure functions, so the host route and the tests share them.
 */
import { GUIDE_PREFIX } from './guide.js'
import { MANUAL_PREFIX } from './manual.js'

/** True for the assistant behind a manual or a guide. */
export function isRecipeAssistant(name: unknown): boolean {
	return typeof name === 'string' && (name.startsWith(MANUAL_PREFIX) || name.startsWith(GUIDE_PREFIX))
}

/** The assistants view with the manuals and guides taken out: the list of real assistants. */
export function withoutRecipes<V extends { assistants: any[]; recent?: any[]; notice?: string | null }>(view: V): V {
	const assistants = view.assistants.filter((a) => !isRecipeAssistant(a?.name))
	return {
		...view,
		assistants,
		recent: (view.recent ?? []).filter((c) => !isRecipeAssistant(c?.assistant)),
		notice: assistants.length ? null : 'This project has no assistants. An assistant is a folder with a CORE.md under assistants/.',
	}
}

export type RecipeStart = { conversationId: string; title: string; messageCount: number; updatedAt: string; updatedText: string }

export type RecipeRow = {
	id: string
	/** The assistant a chat opens with. The app never shows this name. */
	assistant: string
	title: string
	description: string
	steps: number
	pieces: number
	file: string
	/** The builds a person started, newest first. */
	started: RecipeStart[]
}

export type WalkthroughRow = {
	id: string
	assistant: string
	title: string
	description: string
	file: string
	started: RecipeStart[]
}

export type RecipesView = {
	recipes: RecipeRow[]
	walkthroughs: WalkthroughRow[]
	errors: Array<{ file: string; error: string }>
}

function starts(conversations: any[] | undefined): RecipeStart[] {
	return (conversations ?? []).map((c) => ({
		conversationId: String(c.conversationId),
		title: String(c.title || 'Untitled'),
		messageCount: Number(c.messageCount || 0),
		updatedAt: String(c.updatedAt || ''),
		updatedText: String(c.updatedText || ''),
	}))
}

/**
 * The recipes list: manuals by title, then the scripted guides.
 * `conversations` holds each assistant's past conversations, newest first.
 */
export function recipesView(input: {
	manuals: Array<{ id: string; assistant: string; title: string; description: string; steps: number; pieces: number; file: string }>
	guides: Array<{ id: string; title: string; description: string; file: string }>
	conversations: Record<string, any[]>
	errors: Array<{ file: string; error: string }>
}): RecipesView {
	const byTitle = <T extends { title: string }>(a: T, b: T) => a.title.localeCompare(b.title)
	return {
		recipes: input.manuals.map((m) => ({
			id: m.id,
			assistant: m.assistant,
			title: m.title,
			description: m.description,
			steps: m.steps,
			pieces: m.pieces,
			file: m.file,
			started: starts(input.conversations[m.assistant]),
		})).sort(byTitle),
		walkthroughs: input.guides.map((g) => ({
			id: g.id,
			assistant: GUIDE_PREFIX + g.id,
			title: g.title,
			description: g.description,
			file: g.file,
			started: starts(input.conversations[GUIDE_PREFIX + g.id]),
		})).sort(byTitle),
		errors: input.errors,
	}
}
