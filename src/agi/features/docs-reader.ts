import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import { type AvailableFeatures } from 'luca/feature'
import { Feature } from '../feature.js'
import type { ContentDb } from '@/node.js'
import type Assistant from './assistant.js'

declare module 'luca/feature' {
	interface AvailableFeatures {
		docsReader: typeof DocsReader
	}
}

export const DocsReaderStateSchema = FeatureStateSchema.extend({
	started: z.boolean().describe('Whether the docs reader has been started'),
})

export const DocsReaderOptionsSchema = FeatureOptionsSchema.extend({
	contentDb: z.union([
		z.string(),
		z.any()
	]).describe('Either the contentDb instance or the path to the contentDb you want to load'),
	model: z.string().optional().describe('The model to use for the conversation. Omit to use the container default provider chain (openai when OPENAI_API_KEY is set, else the local default).'),
}).loose()

export const DocsReaderEventsSchema = FeatureEventsSchema.extend({
	loaded: z.tuple([]).describe('Fired after the docs reader has been started'),
}).describe('DocsReader events')

export type DocsReaderState = z.infer<typeof DocsReaderStateSchema>
export type DocsReaderOptions = z.infer<typeof DocsReaderOptionsSchema>

/**
 * The DocsReader feature is an AI Assisted wrapper around a ContentDB feature.
 *
 * You can ask it questions about the content, and it will use the ContentDB to find the answers
 * from the documents.
 *
 * The `contentDb` option is required: a folder path, or a contentDb instance you
 * already made. Each different options object gives a separate reader.
 *
 * @example
 * ```typescript
 * // (no-run) needs a model
 * const reader = container.feature('docsReader', { contentDb: container.paths.resolve('docs') })
 * const answer = await reader.ask('How do I return a bicycle?')   // a string
 *
 * // Or give an assistant the askDocs tool:
 * const assistant = container.feature('assistant', { systemPrompt: 'You answer support questions.' })
 * assistant.use(reader)
 * await assistant.ask('What is the return policy?')
 * ```
*/
export class DocsReader extends Feature<DocsReaderState, DocsReaderOptions> {
	static override stateSchema = DocsReaderStateSchema
	static override optionsSchema = DocsReaderOptionsSchema
	static override eventsSchema = DocsReaderEventsSchema
	static override shortcut = 'features.docsReader' as const
	static override stability = 'stable' as const
	static override category = 'content-nlp' as const

	static { Feature.register(this, 'docsReader') }

	/** Tools an assistant gains when it calls `assistant.use(docsReader)`. */
	static override tools: Record<string, { schema: z.ZodType; handler?: Function }> = {
		askDocs: {
			schema: z.object({
				question: z.string().describe('A natural-language question about the documentation collection'),
			}).describe(
				'Ask a question about the documentation collection and get an answer synthesized from the documents. Answers are cached per question.'
			),
			handler: (args: { question: string }, docsReader: DocsReader) => docsReader.askCached(args.question),
		},
	}

	/** @returns Default state with started=false. */
	override get initialState(): DocsReaderState {
		return {
			...super.initialState,
			started: false,
		}
	}

	/** Whether the docs reader has been started. */
	get isStarted(): boolean {
		return !!this.state.get('started')
	}

	/**
	 * The disk cache key for a question: a hash of the question text and the current git commit.
	 * A new commit makes every cached answer stale.
	 */
	calculateCacheKeyForQuestion(question: string) {
		return this.container.utils.hashObject({
			question,
			sha: this.container.git?.sha,
		})
	}

	/** The diskCache feature that `askCached` stores answers in. */
	get answerCache() {
		return this.container.feature('diskCache')
	}

	/** The contentDb this reader searches, made from the `contentDb` option (a path or an instance). */
	get contentDb() : ContentDb {
		return typeof this.options.contentDb === 'object' ?
			this.options.contentDb as ContentDb :
			this.container.feature('contentDb', { rootPath: this.options.contentDb })
	}

	/**
	 * Ask a question about the documents. Starts the reader on first use. Every call
	 * goes to the model and adds to one shared conversation, so later questions can
	 * refer to earlier ones.
	 *
	 * @param question - A plain-language question
	 * @returns The answer text
	 *
	 * @example
	 * ```typescript
	 * // (no-run) needs a model
	 * const reader = container.feature('docsReader', { contentDb: container.paths.resolve('docs') })
	 * const answer = await reader.ask('Which tutorials cover tire repair?')
	 * console.log(answer)   // a string that cites document ids
	 * ```
	 */
	async ask(question: string) {
		if (!this.isStarted) {
			await this.start()
		}

		if (!this.assistant) {
			throw new Error('DocsReader not started')
		}

		return this.assistant.ask(question)
	}

	/**
	 * Like `ask`, but an answer is stored in the disk cache and returned without a
	 * model call the next time. The key is the exact question text plus the current
	 * git commit, so a different wording or a new commit asks the model again.
	 *
	 * @param question - A plain-language question
	 * @returns The answer text
	 *
	 * @example
	 * ```typescript
	 * // (no-run) needs a model
	 * const first = await reader.askCached('What is the return policy?')    // model call
	 * const second = await reader.askCached('What is the return policy?')   // from the cache, same text
	 * ```
	 */
	async askCached(question: string) {
		if (!this.isStarted) {
			await this.start()
		}

		if (!this.assistant) {
			throw new Error('DocsReader not started')
		}

		const cacheKey = this.calculateCacheKeyForQuestion(question)
		if (await this.answerCache.has(cacheKey)) {
			return this.answerCache.get(cacheKey)
		}

		const answer = await this.assistant.ask(question)
		await this.answerCache.set(cacheKey, answer)
		return answer
	}

	assistant?: Assistant


	private generateSpecificCollectionExplainer() {
		const { contentDb } = this
		const fileTree = contentDb.fileTree
		const modelDefinitionTable = contentDb.modelDefinitionTable
		const modelNames = contentDb.modelNames
		
		const domainTermSummary = this.container.feature('ui').endent(`
		## Domain Specific Terms 
		
		When the user is referring to one of the following nouns: ${modelNames.join(', ')} they are likely
		referencing one of the documents defined by the following content models:

		${Object.entries(modelDefinitionTable).map(([name, { description, glob, routePatterns }]) => `
		- **${name}**: ${description}
		Glob: ${glob}
		Route Patterns: ${routePatterns.join(', ')}
		`).join('\n')}
		`)

		return domainTermSummary
	}

	/**
	 * Start the docs reader by loading the contentDb and wiring its tools into an assistant.
	 * `ask` and `askCached` call this for you. Call it yourself to reach `reader.assistant`
	 * before the first question. Makes no model call.
	 *
	 * @example
	 * ```typescript
	 * const reader = container.feature('docsReader', { contentDb: container.paths.resolve('docs') })
	 * await reader.start()
	 * reader.isStarted                        // true
	 * Object.keys(reader.assistant!.tools)
	 * // => ['getCollectionOverview', 'listDocuments', 'readDocument', 'queryDocuments', 'searchContent', ...]
	 * ```
	 */
	async start(): Promise<DocsReader> {
		if (this.isStarted) return this

		const contentDb = this.contentDb
		if (!contentDb.isLoaded) await contentDb.load()
			

		this.assistant = this.container.feature('assistant', {
			systemPrompt: [CONTENT_DB_SYSTEM_PROMPT, this.generateSpecificCollectionExplainer()].filter(Boolean).join('\n\n'),
			...(this.options.model ? { model: this.options.model } : {}),
		}).use(contentDb)


		this.state.set('started', true)
		this.emit('started')

		return this
	}
}

export default DocsReader

export const CONTENT_DB_SYSTEM_PROMPT = `You answer questions using a collection of structured documents. Follow this workflow:

1. Start with getCollectionOverview to understand the collection structure, available models, and document counts
2. Use listDocuments or queryDocuments to find relevant documents by model, glob pattern, or metadata filters
3. Use searchContent for text/regex search or semanticSearch for natural language queries
4. Use readDocument to read specific documents — use include/exclude to focus on relevant sections and avoid loading unnecessary content
5. Synthesize your answer from the documents you've read

Be precise: read only what you need, use section filtering to stay focused, and cite document IDs in your answers.`
