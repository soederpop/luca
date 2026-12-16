import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../schemas/base.js'
import { Feature } from '../node/feature.js'
import { COMPUTER_SERVER, type ComputerLink, type ComputerUse } from './computer-use.js'

declare module 'luca/feature' {
	interface AvailableFeatures {
		voiceCommands: typeof VoiceCommands
	}
}

/** An app a spoken "open …" can name. */
export type VoiceCommandApp = { name: string; bundleId: string }

/** What a spoken sentence asks for, when it is one of the built-in commands. */
export type VoiceCommand =
	| { action: 'scroll'; direction: 'up' | 'down'; amount: number }
	| { action: 'tab'; direction: 'next' | 'previous' }
	| { action: 'open'; app: VoiceCommandApp }

/** Wheel notches for one spoken scroll. */
const SCROLL = { bit: 3, normal: 10, lot: 25 }

/** What people call an app, and the name it is installed under. */
const APP_ALIASES: Record<string, string[]> = {
	chrome: ['google chrome'],
	'vs code': ['visual studio code'],
	vscode: ['visual studio code'],
	code: ['visual studio code'],
	settings: ['system settings', 'system preferences'],
	iterm: ['iterm2', 'iterm'],
	word: ['microsoft word'],
	excel: ['microsoft excel'],
	powerpoint: ['microsoft powerpoint'],
}

/** Speech-to-text as a command is compared: lower case, no punctuation at the ends, no politeness, no "hey, uh" at the start. Pure. */
export function spokenWords(text: string): string {
	return String(text || '')
		.toLowerCase()
		.replace(/[“”"]/g, '')
		.replace(/\s+/g, ' ')
		.trim()
		.replace(/^[\s.,!?…-]+|[\s.,!?…-]+$/g, '')
		.replace(/^(?:(?:hey|ok|okay|alright|so|now|uh|um|er|luca)\b[\s.,!?…-]+)+/, '')
		.replace(/^(?:can|could|would) you /, '')
		.replace(/^please,? /, '')
		.replace(/,? please$/, '')
		.trim()
}

/**
 * The built-in command a sentence is, or null. The whole sentence must match:
 * "scroll down and find the price" is for the model. Only actions that change
 * nothing are here (scroll, switch tab, open an app), because a command runs
 * with no model and no question, and speech-to-text can mishear. Pure.
 *
 * @param last - The scroll that "a little more" repeats, when it is recent
 */
export function matchVoiceCommand(text: string, apps: VoiceCommandApp[] = [], last: VoiceCommand | null = null): VoiceCommand | null {
	const said = spokenWords(text)
	if (!said) return null

	const scroll = /^(?:scroll|page) (up|down)(?: (a bit|a little|a little bit|slightly|a lot))?$/.exec(said)
	if (scroll) {
		const size = !scroll[2] ? SCROLL.normal : scroll[2] === 'a lot' ? SCROLL.lot : SCROLL.bit
		return { action: 'scroll', direction: scroll[1] as 'up' | 'down', amount: size }
	}
	if (last?.action === 'scroll') {
		if (/^a (?:little|bit|little bit) more$/.test(said)) return { ...last, amount: SCROLL.bit }
		if (/^(?:more|again|keep going|keep scrolling)$/.test(said)) return last
	}

	const tab = /^(?:(?:go|switch) to )?(?:the )?(next|previous) tab$/.exec(said)
	if (tab) return { action: 'tab', direction: tab[1] as 'next' | 'previous' }

	const open = /^(?:open|launch|switch to) (?:the )?(.+?)(?: app)?$/.exec(said)
	if (open) {
		const wanted = [open[1]!, ...(Object.hasOwn(APP_ALIASES, open[1]!) ? APP_ALIASES[open[1]!]! : [])]
		for (const name of wanted) {
			const app = apps.find((a) => a.name.toLowerCase() === name)
			if (app) return { action: 'open', app }
		}
	}
	return null
}

export const VoiceCommandsOptionsSchema = FeatureOptionsSchema.extend({
	chat: z.string().default('').describe('The chat these commands belong to (`assistant|conversationId`). One instance per chat'),
	repeatSeconds: z.number().default(15).describe('How long after a scroll "a little more" still repeats it'),
})
export type VoiceCommandsOptions = z.infer<typeof VoiceCommandsOptionsSchema>

export const VoiceCommandsStateSchema = FeatureStateSchema.extend({
	status: z.enum(['off', 'connecting', 'ready', 'failed']).default('off').describe('ready: a spoken command runs with no model'),
	error: z.string().nullable().default(null).describe('Why the driver did not start'),
	appCount: z.number().default(0).describe('Installed apps "open …" can name'),
	ran: z.number().default(0).describe('Commands run since the chat turned voice on'),
	lastResult: z.string().nullable().default(null).describe('What the last command did'),
})
export type VoiceCommandsState = z.infer<typeof VoiceCommandsStateSchema>

export const VoiceCommandsEventsSchema = FeatureEventsSchema.extend({
	commandRan: z.tuple([z.string().describe('What the user said'), z.any().describe('The VoiceCommand'), z.boolean().describe('Whether it worked'), z.string().describe('What it did, or why it failed')]).describe('A spoken command ran'),
})

/**
 * Spoken commands that skip the model: "scroll down", "next tab", "open
 * Slack". One instance per workbench chat. It keeps its own cua-driver
 * connection, so it works the same for a chat whose provider is a coding
 * agent with tools of its own.
 *
 * It adds no permission: it is ready only while the machine's computer use
 * switch is on and this chat turned computer use on, and it reads both again
 * before each command.
 *
 * @example
 * ```typescript
 * const commands = container.feature('voiceCommands', { chat: 'helper|desk-1' })
 * commands.configure({ computer, wanted: () => true })
 * await commands.refresh()
 * commands.match('Scroll down.')   // { action: 'scroll', direction: 'down', amount: 10 }
 * ```
 */
export class VoiceCommands extends Feature<VoiceCommandsState, VoiceCommandsOptions> {
	static override shortcut = 'features.voiceCommands' as const
	static override stability = 'experimental' as const
	static override category = 'media-browser' as const
	static override stateSchema = VoiceCommandsStateSchema
	static override optionsSchema = VoiceCommandsOptionsSchema
	static override eventsSchema = VoiceCommandsEventsSchema
	static { Feature.register(this, 'voiceCommands') }

	private computer: ComputerUse | null = null
	private wanted: () => boolean = () => false
	private link: ComputerLink | null = null
	private apps: VoiceCommandApp[] = []
	private lastScroll: { command: VoiceCommand; at: number } | null = null
	private work: Promise<void> = Promise.resolve()

	/**
	 * Wire the instance to its host. Call it before `refresh()`.
	 *
	 * @param options.computer - The workbench's computer use (machine switch and driver)
	 * @param options.wanted - Whether this chat has voice and computer use on now
	 */
	configure(options: { computer: ComputerUse; wanted: () => boolean }): this {
		this.computer = options.computer
		this.wanted = options.wanted
		return this
	}

	/** True when a spoken command can run now. */
	get ready(): boolean {
		return this.link !== null && this.wanted()
	}

	/**
	 * Connect or disconnect the driver to match the switches. Call it when a
	 * switch changes. Never throws: a failure is in `state.error`.
	 */
	refresh(): Promise<void> {
		this.work = this.work.then(() => this.apply()).catch(() => {})
		return this.work
	}

	/** Disconnect and forget the chat's last scroll. */
	stop(): Promise<void> {
		this.wanted = () => false
		return this.refresh()
	}

	private async apply(): Promise<void> {
		const on = !!this.computer && this.wanted() && !(await this.computer.blocked())
		if (!on) {
			await this.drop('off')
			return
		}
		if (this.link) return
		this.state.setState({ status: 'connecting', error: null })
		let link: ComputerLink
		try {
			link = await this.computer!.connect()
		} catch (err: any) {
			this.state.setState({ status: 'failed', error: oneLine(err) })
			return
		}
		// A switch can go off while the driver starts.
		if (!this.wanted()) {
			await this.computer!.disconnect(link)
			this.state.setState({ status: 'off' })
			return
		}
		this.link = link
		link.bridge.on('serverDisconnected', () => {
			if (this.link !== link) return
			this.link = null
			this.state.setState({ status: 'failed', error: 'cua-driver stopped' })
		})
		this.state.setState({ status: 'ready' })
		// Listing apps takes over a second, so "scroll down" does not wait for it.
		void this.loadApps(link)
	}

	private async drop(status: 'off' | 'failed'): Promise<void> {
		const link = this.link
		this.link = null
		this.apps = []
		this.lastScroll = null
		this.state.setState({ status, error: null, appCount: 0 })
		if (link) await this.computer?.disconnect(link)
	}

	private async loadApps(link: ComputerLink): Promise<void> {
		try {
			const found = await this.call(link, 'list_apps', {})
			if (this.link !== link) return
			this.apps = (Array.isArray(found?.apps) ? found.apps : [])
				.filter((a: any) => a?.name && a?.bundle_id)
				.map((a: any) => ({ name: String(a.name), bundleId: String(a.bundle_id) }))
			this.state.set('appCount', this.apps.length)
		} catch {}
	}

	/**
	 * The command a sentence is, or null: the sentence is for the model, or
	 * commands are not ready.
	 *
	 * @param text - What speech-to-text heard
	 */
	match(text: string): VoiceCommand | null {
		if (!this.ready) return null
		const recent = this.lastScroll && Date.now() - this.lastScroll.at < this.options.repeatSeconds * 1000 ? this.lastScroll.command : null
		return matchVoiceCommand(text, this.apps, recent)
	}

	/**
	 * Run a matched command. Answers one line that says what it did. Throws
	 * one line when it could not, and never tries a second time.
	 *
	 * @param command - What `match()` answered
	 * @param text - What the user said, for the `commandRan` event
	 */
	async run(command: VoiceCommand, text = ''): Promise<string> {
		try {
			const result = await this.perform(command)
			this.state.setState({ ran: (this.state.get('ran') ?? 0) + 1, lastResult: result })
			this.emit('commandRan', text, command, true, result)
			return result
		} catch (err) {
			const reason = oneLine(err)
			this.state.set('lastResult', reason)
			this.emit('commandRan', text, command, false, reason)
			throw new Error(reason)
		}
	}

	private async perform(command: VoiceCommand): Promise<string> {
		// The switch is a file every project's host shares: another one may have turned it off.
		const link = this.link
		if (!link || !this.wanted() || !(await this.computer!.settings()).enabled) throw new Error('Computer use is off for this chat')

		if (command.action === 'scroll') {
			// The wheel turns under the pointer, as a hand on the mouse would do it.
			// Page keys would go to the focused control and move a text cursor.
			const [pointer, screen] = await Promise.all([this.call(link, 'get_cursor_position', {}), this.call(link, 'get_screen_size', {})])
			const { x, y } = pointer ?? {}
			const { width, height, scale_factor: scale = 1 } = screen ?? {}
			if (![x, y, width, height].every(Number.isFinite)) throw new Error('cua-driver did not say where the pointer is')
			if (x < 0 || y < 0 || x >= width || y >= height) throw new Error('The pointer is not on the main display')
			await this.call(link, 'scroll', { scope: 'desktop', x: Math.round(x * scale), y: Math.round(y * scale), direction: command.direction, by: 'line', amount: command.amount })
			this.lastScroll = { command, at: Date.now() }
			return `Scrolled ${command.direction}`
		}
		if (command.action === 'tab') {
			await this.call(link, 'hotkey', { scope: 'desktop', keys: ['cmd', 'shift', command.direction === 'next' ? ']' : '['] })
			return command.direction === 'next' ? 'Next tab' : 'Previous tab'
		}
		// macOS does this one, as a click in the Dock would. The driver's launch_app
		// leaves the app behind the others, and its bring_to_front wants a window id
		// as soon as an app has more than one window. Chrome has a dozen hidden ones.
		const opened = await this.container.feature('proc').spawnAndCapture('/usr/bin/open', ['-b', command.app.bundleId])
		if (opened.exitCode !== 0) throw new Error(String(opened.stderr || '').trim() || `Could not open ${command.app.name}`)
		return `Opened ${command.app.name}`
	}

	/** One driver tool. Throws what the driver said when it refused. */
	private async call(link: ComputerLink, name: string, args: Record<string, any>): Promise<any> {
		const server = link.bridge.getServer(COMPUTER_SERVER)
		if (!server) throw new Error('cua-driver is not connected')
		const answer: any = await server.client.callTool({ name, arguments: args })
		const said = (answer?.content ?? []).map((part: any) => part?.text ?? '').join(' ').trim()
		if (answer?.isError) throw new Error(said || `${name} failed`)
		return answer?.structuredContent ?? {}
	}
}

function oneLine(err: any): string {
	return String(err?.message ?? err).split('\n')[0]!.slice(0, 240)
}

export default VoiceCommands
