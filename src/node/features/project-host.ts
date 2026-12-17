import { z } from 'zod'
import { Feature } from '../feature.js'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'

/** A server that already runs for this project. */
export type ProjectHostServer = {
	/** Its base URL, for example `http://localhost:3000`. */
	url: string
}

/** One saved conversation, as a chat app names it. */
export type ProjectHostThread = { assistant: string; conversationId: string }

/** How a project names its saved conversations in `conversationHistory`. */
export type ProjectHostThreads = {
	/** The history thread of a conversation. Null when this project does not save it under a name of its own. */
	threadId(thread: ProjectHostThread): string | null
	/** The inverse of `threadId`. Null for a thread that is not one of these. */
	parse(threadId: string): ProjectHostThread | null
	/**
	 * Why this process must not write to the conversation now, as a line to
	 * show. Null when it may. A save writes the whole conversation, so two
	 * processes that write one lose messages. `startedHere`: the asking app
	 * made this conversation.
	 */
	readOnly?(thread: ProjectHostThread & { startedHere: boolean }): string | null | Promise<string | null>
}

/** What a project or plugin tells the apps that open it. */
export type ProjectHostProvider = {
	/** Names the provider. A second `provide()` with the same name replaces the first. */
	name: string
	/** Find the server that runs now. Null when none does. Check that it is this project's: ports are reused. */
	server?: () => ProjectHostServer | null | Promise<ProjectHostServer | null>
	threads?: ProjectHostThreads
}

export const ProjectHostStateSchema = FeatureStateSchema.extend({
	providers: z.array(z.string()).default([]).describe('Names of the providers, in the order they are asked'),
})
export type ProjectHostState = z.infer<typeof ProjectHostStateSchema>

export const ProjectHostOptionsSchema = FeatureOptionsSchema.extend({
	timeoutMs: z.number().positive().default(5000).describe('How long to wait for one answer of a provider, in milliseconds'),
})
export type ProjectHostOptions = z.infer<typeof ProjectHostOptionsSchema>

export const ProjectHostEventsSchema = FeatureEventsSchema.extend({
	changed: z.tuple([z.array(z.string()).describe('Names of the providers now')]).describe('A provider was added, replaced or removed'),
})

/**
 * What a project tells the apps that open it: which server already runs for
 * it, and how it names its saved chats. A project or a plugin calls
 * `provide()`. An app such as Luca Desktop asks, and never has to know which
 * plugin answered. With no provider every answer is null, and the app does
 * what it does for any project.
 *
 * @example
 * ```typescript
 * // (no-run) in a plugin's attach(container)
 * container.feature('projectHost').provide({
 *   name: 'my-plugin',
 *   server: async () => (await isMyServerUp()) ? { url: 'http://localhost:4000' } : null,
 * })
 * ```
 */
export class ProjectHost extends Feature<ProjectHostState, ProjectHostOptions> {
	static override shortcut = 'features.projectHost' as const
	static override stability = 'experimental' as const
	static override category = 'dev-tools' as const
	static override stateSchema = ProjectHostStateSchema
	static override optionsSchema = ProjectHostOptionsSchema
	static override eventsSchema = ProjectHostEventsSchema
	static { Feature.register(this, 'projectHost') }

	private _providers: ProjectHostProvider[] = []

	/**
	 * Add a provider, or replace the one with the same name. Providers are
	 * asked in the order they were added, and the first answer is used.
	 *
	 * @param provider - Its name, and the questions it can answer
	 * @returns A function that removes this provider
	 *
	 * @example
	 * ```typescript
	 * const host = container.feature('projectHost')
	 * const remove = host.provide({ name: 'demo', server: () => ({ url: 'http://localhost:4000' }) })
	 * await host.server()   // { url: 'http://localhost:4000' }
	 * remove()
	 * await host.server()   // null
	 * ```
	 */
	provide(provider: ProjectHostProvider): () => void {
		if (!provider?.name) throw new Error('A projectHost provider needs a name')
		const at = this._providers.findIndex((p) => p.name === provider.name)
		if (at >= 0) this._providers[at] = provider
		else this._providers.push(provider)
		this.changed()
		return () => {
			if (!this._providers.includes(provider)) return
			this._providers = this._providers.filter((p) => p !== provider)
			this.changed()
		}
	}

	private changed() {
		const names = this._providers.map((p) => p.name)
		this.state.set('providers', names)
		this.emit('changed', names)
	}

	/** One provider's answer. Throws when it is too slow, so a stuck provider never blocks the app. */
	private async ask<T>(answer: () => T | Promise<T>): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined
		const timeoutMs = this.options.timeoutMs ?? 5000
		try {
			return await Promise.race([
				Promise.resolve().then(answer),
				new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer after ${timeoutMs} ms`)), timeoutMs) }),
			])
		} finally {
			clearTimeout(timer)
		}
	}

	/**
	 * The server that runs for this project now. It is asked for each time,
	 * since a server can start and stop. A provider that throws counts as no server.
	 *
	 * @returns Its base URL without a trailing slash, or null when no provider knows one
	 *
	 * @example
	 * ```typescript
	 * const running = await container.feature('projectHost').server()
	 * // => null, or { url: 'http://localhost:4000' }
	 * ```
	 */
	async server(): Promise<ProjectHostServer | null> {
		for (const provider of this._providers) {
			if (!provider.server) continue
			try {
				const found = await this.ask(() => provider.server!())
				if (!found?.url) continue
				if (!/^https?:$/.test(new URL(found.url).protocol)) throw new Error(`${found.url} is not an http URL`)
				return { url: found.url.replace(/\/+$/, '') }
			} catch (err: any) {
				console.error(`[projectHost] ${provider.name} could not name its server: ${err?.message ?? err}`)
			}
		}
		return null
	}

	/**
	 * The project's own history thread for a conversation.
	 *
	 * @param thread - The assistant and conversation id
	 * @returns The thread, or null when no provider names it. A name that does not parse back to the same conversation is not used
	 *
	 * @example
	 * ```typescript
	 * container.feature('projectHost').threadIdFor({ assistant: 'helper', conversationId: 'c1' })   // null with no provider
	 * ```
	 */
	threadIdFor(thread: ProjectHostThread): string | null {
		return this.naming(thread)?.threadId ?? null
	}

	private naming(thread: ProjectHostThread): { threads: ProjectHostThreads; threadId: string } | null {
		for (const { threads } of this._providers) {
			if (!threads) continue
			try {
				const threadId = threads.threadId(thread)
				const back = threadId ? threads.parse(threadId) : null
				if (threadId && back?.assistant === thread.assistant && back.conversationId === thread.conversationId) return { threads, threadId }
			} catch {}
		}
		return null
	}

	/**
	 * The conversation a history thread holds.
	 *
	 * @param threadId - A `conversationHistory` thread
	 * @returns Its assistant and conversation id, or null when it is not one a provider names
	 *
	 * @example
	 * ```typescript
	 * container.feature('projectHost').parseThread('some:thread')   // null with no provider
	 * ```
	 */
	parseThread(threadId: string): ProjectHostThread | null {
		for (const { threads } of this._providers) {
			try {
				const thread = threads?.parse(threadId)
				if (thread) return { assistant: thread.assistant, conversationId: thread.conversationId }
			} catch {}
		}
		return null
	}

	/**
	 * Why this process must not write to a conversation now. When the provider
	 * fails to answer, the conversation is read-only: a wrong yes loses messages.
	 *
	 * @param thread - The assistant and conversation id
	 * @param thread.startedHere - True when the asking app made this conversation
	 * @returns A line to show, or null when it may write
	 *
	 * @example
	 * ```typescript
	 * await container.feature('projectHost').readOnly({ assistant: 'helper', conversationId: 'c1', startedHere: true })   // null with no provider
	 * ```
	 */
	async readOnly(thread: ProjectHostThread & { startedHere: boolean }): Promise<string | null> {
		const threads = this.naming(thread)?.threads
		if (!threads?.readOnly) return null
		try {
			return (await this.ask(() => threads.readOnly!(thread))) || null
		} catch (err: any) {
			return `Read-only: could not check whether another app is using this chat (${err?.message ?? err}).`
		}
	}
}

export default ProjectHost
