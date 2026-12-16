import { describe, expect, it } from 'bun:test'
import { AGIContainer } from '../src/agi/container.server'
import { encodeVoiceFrame } from '../src/voice/protocol'
import { matchVoiceCommand, spokenWords, type VoiceCommandApp } from '../src/workbench/voice-commands'

const APPS: VoiceCommandApp[] = [
	{ name: 'Slack', bundleId: 'com.tinyspeck.slackmacgap' },
	{ name: 'Google Chrome', bundleId: 'com.google.Chrome' },
	{ name: 'System Settings', bundleId: 'com.apple.systempreferences' },
]
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('matchVoiceCommand', () => {
	it('reads what speech-to-text really writes', () => {
		expect(spokenWords(' Hey Luca, could you scroll down, please? ')).toBe('scroll down')
		expect(matchVoiceCommand('Scroll down.')).toEqual({ action: 'scroll', direction: 'down', amount: 10 })
		expect(matchVoiceCommand('Hey, uh, scroll up.')).toEqual({ action: 'scroll', direction: 'up', amount: 10 })
		expect(matchVoiceCommand('Page up')).toEqual({ action: 'scroll', direction: 'up', amount: 10 })
		expect(matchVoiceCommand('scroll up a little')).toEqual({ action: 'scroll', direction: 'up', amount: 3 })
		expect(matchVoiceCommand('Go to the next tab!')).toEqual({ action: 'tab', direction: 'next' })
		expect(matchVoiceCommand('Open Slack.', APPS)).toEqual({ action: 'open', app: APPS[0]! })
		expect(matchVoiceCommand('switch to Chrome', APPS)).toEqual({ action: 'open', app: APPS[1]! })
		expect(matchVoiceCommand('open the settings app', APPS)).toEqual({ action: 'open', app: APPS[2]! })
	})

	it('leaves everything else to the model', () => {
		for (const text of ['', 'Scroll down and find the price', 'Why did you scroll down?', "don't scroll down", 'open the pod bay doors', 'open constructor', 'close tab', 'more', 'What is the next tab about?'])
			expect(matchVoiceCommand(text, APPS)).toBeNull()
	})

	it('repeats a scroll only when there was one', () => {
		const last = { action: 'scroll', direction: 'up', amount: 25 } as const
		expect(matchVoiceCommand('more', [], last)).toEqual(last)
		expect(matchVoiceCommand('A little more.', [], last)).toEqual({ action: 'scroll', direction: 'up', amount: 3 })
		expect(matchVoiceCommand('more', [], { action: 'tab', direction: 'next' })).toBeNull()
	})
})

/** A voiceCommands instance on a stand-in driver that records each tool call. */
async function commands(over: Record<string, (args: any) => any> = {}) {
	const calls: Array<{ name: string; args: any }> = []
	const answers: Record<string, (args: any) => any> = {
		get_cursor_position: () => ({ structuredContent: { x: 100, y: 200 } }),
		get_screen_size: () => ({ structuredContent: { width: 1440, height: 900, scale_factor: 2 } }),
		list_apps: () => ({ structuredContent: { apps: APPS.map((a) => ({ name: a.name, bundle_id: a.bundleId })) } }),
		...over,
	}
	const switches = { machine: true, chat: true }
	const seen = { connects: 0, disconnects: 0 }
	const computer: any = {
		blocked: async () => (switches.machine ? null : 'off'),
		settings: async () => ({ enabled: switches.machine }),
		connect: async () => {
			seen.connects++
			return { bridge: { on() {}, getServer: () => ({ client: { callTool: async ({ name, arguments: args }: any) => { calls.push({ name, args }); return answers[name]?.(args) ?? { content: [] } } } }) } }
		},
		disconnect: async () => { seen.disconnects++ },
	}
	const feature: any = new AGIContainer().feature('voiceCommands' as any, { chat: `t|${crypto.randomUUID()}` })
	feature.configure({ computer, wanted: () => switches.chat })
	await feature.refresh()
	await sleep(5)
	calls.length = 0
	return { feature, calls, switches, seen }
}

describe('voiceCommands', () => {
	it('scrolls under the pointer, in screen pixels', async () => {
		const { feature, calls } = await commands()
		expect(await feature.run(feature.match('scroll down'))).toBe('Scrolled down')
		expect(calls.at(-1)).toEqual({ name: 'scroll', args: { scope: 'desktop', x: 200, y: 400, direction: 'down', by: 'line', amount: 10 } })
		// And now "more" means that scroll.
		expect(feature.match('more')).toMatchObject({ action: 'scroll', direction: 'down' })
	})

	it('does not scroll some other place when the pointer is on a second display', async () => {
		const { feature, calls } = await commands({ get_cursor_position: () => ({ structuredContent: { x: -300, y: 200 } }) })
		await expect(feature.run(feature.match('scroll down'))).rejects.toThrow('main display')
		expect(calls.some((c) => c.name === 'scroll')).toBe(false)
	})

	it('switches tabs', async () => {
		const { feature, calls } = await commands()
		await feature.run(feature.match('previous tab'))
		expect(calls.at(-1)).toEqual({ name: 'hotkey', args: { scope: 'desktop', keys: ['cmd', 'shift', '['] } })
	})

	it('opens an app the way the Dock does, so it needs no window id', async () => {
		const { feature, calls } = await commands()
		const ran: any[] = []
		let answer = { exitCode: 0, stdout: '', stderr: '' }
		feature.container.feature('proc').spawnAndCapture = async (...a: any[]) => { ran.push(a); return answer }
		expect(await feature.run(feature.match('open slack'))).toBe('Opened Slack')
		expect(ran).toEqual([['/usr/bin/open', ['-b', APPS[0]!.bundleId]]])
		expect(calls).toEqual([])
		answer = { exitCode: 1, stdout: '', stderr: 'Unable to find application\n' }
		await expect(feature.run(feature.match('open slack'))).rejects.toThrow('Unable to find application')
	})

	it('says why when the driver refuses, and does not try again', async () => {
		const { feature, calls } = await commands({ hotkey: () => ({ isError: true, content: [{ type: 'text', text: 'no front app\nmore detail' }] }) })
		const events: any[] = []
		feature.on('commandRan', (...a: any[]) => events.push(a))
		await expect(feature.run(feature.match('next tab'), 'next tab')).rejects.toThrow('no front app')
		expect(calls.length).toBe(1)
		expect(events[0].slice(2)).toEqual([false, 'no front app'])
	})

	it('needs both switches, and reads the machine one again before it acts', async () => {
		const { feature, calls, switches, seen } = await commands()
		const command = feature.match('scroll down')
		switches.machine = false
		await expect(feature.run(command)).rejects.toThrow('off')
		expect(calls).toEqual([])
		switches.machine = true
		switches.chat = false
		expect(feature.match('scroll down')).toBeNull()
		await feature.refresh()
		expect(seen.disconnects).toBe(1)
		expect(feature.state.get('status')).toBe('off')
		switches.chat = true
		await feature.refresh()
		expect(seen.connects).toBe(2)
		expect(feature.ready).toBe(true)
	})
})

const TURN = '00112233-4455-6677-8899-aabbccddeeff'

/** voiceChat with one command, "scroll down". `heard` is what each transcription answers, in order. */
async function spoken(heard: string[], o: { sttMs?: number; ready?: boolean; cloud?: boolean; fail?: boolean } = {}) {
	const c = new AGIContainer()
	const providers: any = c.feature('voiceProviders' as any)
	const calls = { stt: 0, aborted: 0, ran: 0, turns: [] as string[] }
	providers.isCloud = () => !!o.cloud
	providers.speechToText = () => ({
		name: 'fake',
		transcribe: async (_: any, { signal }: any) => {
			const text = heard[Math.min(calls.stt++, heard.length - 1)]!
			signal?.addEventListener('abort', () => calls.aborted++, { once: true })
			await sleep(o.sttMs ?? 1)
			return text
		},
	})
	providers.textToSpeech = () => ({ name: 'fake', voice: 'v', synthesize: async () => ({ pcm: new Uint8Array(960), sampleRate: 24_000, channels: 1, encoding: 'pcm16le' }) })
	const voice: any = c.feature('voiceChat' as any, { minUtteranceSeconds: 0.01, commandPauseMilliseconds: 40 })
	const texts: any[] = []
	const host = {
		runTurn: async (text: string, t: any) => { calls.turns.push(text); t.onTextDelta('A reply that is long enough to speak.') },
		abort() {},
		commands: {
			ready: o.ready ?? true,
			match: (text: string) => (/^scroll down/i.test(text) && text.length < 13 ? { run: async () => { calls.ran++; if (o.fail) throw new Error('no pointer'); return 'Scrolled down' } } : null),
		},
	}
	const session = voice.open({ id: `a|${crypto.randomUUID()}`, peer: { isOpen: true, sendText: (t: string) => texts.push(JSON.parse(t)), sendBinary() {} }, host })
	const send = (type: string, more: any = {}) => session.receive(JSON.stringify({ type, turnId: TURN, ...more }))
	const audio = () => session.receive(encodeVoiceFrame({ kind: 'input-pcm', turnId: TURN, sampleRate: 16_000, flags: 0, pcm: new Uint8Array(3200) }))
	await send('voice.session.start', { protocolVersion: 1 })
	await send('voice.input.started', { sampleRate: 16_000 })
	await audio()
	const did = () => texts.filter((m) => m.type === 'voice.command').map((m) => m.status)
	return { calls, texts, send, audio, did, session }
}

describe('voiceChat commands', () => {
	it('runs a command in the pause, with no model and no end of input', async () => {
		const h = await spoken(['Scroll down.'])
		await h.send('voice.input.paused')
		await sleep(80)
		expect(h.calls).toMatchObject({ stt: 1, ran: 1, turns: [] })
		expect(h.did()).toEqual(['running', 'done'])
		expect(h.texts.at(-1)).toMatchObject({ type: 'voice.state', state: 'listening' })
		// An end that was already on the wire starts nothing.
		await h.send('voice.input.ended')
		expect(h.calls).toMatchObject({ stt: 1, ran: 1, turns: [] })
	})

	it('does not act when the user goes on talking', async () => {
		const h = await spoken(['Scroll down', 'Scroll down and find the price'])
		await h.send('voice.input.paused')
		await sleep(15)
		await h.send('voice.input.resumed')
		await h.audio()
		await sleep(60)
		expect(h.calls.ran).toBe(0)
		await h.send('voice.input.ended')
		expect(h.calls.ran).toBe(0)
		expect(h.calls.turns).toEqual(['Scroll down and find the price'])
	})

	it('hears a normal sentence again in full, because the early words can miss its quiet end', async () => {
		const h = await spoken(['What time is it?', 'What time is it in Tokyo?'])
		await h.send('voice.input.paused')
		await sleep(60)
		await h.send('voice.input.ended')
		expect(h.calls).toMatchObject({ stt: 2, ran: 0, turns: ['What time is it in Tokyo?'] })
	})

	it('runs the command once when the input ends while it still transcribes', async () => {
		const h = await spoken(['Scroll down'], { sttMs: 60 })
		await h.send('voice.input.paused')
		await h.send('voice.input.ended')
		await sleep(60)
		expect(h.calls).toMatchObject({ stt: 2, ran: 1, turns: [] })
	})

	it('does not guess with a paid engine, and still finds the command at the end', async () => {
		const h = await spoken(['Scroll down'], { cloud: true })
		await h.send('voice.input.paused')
		await sleep(60)
		expect(h.calls.stt).toBe(0)
		await h.send('voice.input.ended')
		expect(h.calls).toMatchObject({ stt: 1, ran: 1, turns: [] })
	})

	it('changes nothing for a chat with commands off', async () => {
		const h = await spoken(['Scroll down'], { ready: false })
		await h.send('voice.input.paused')
		await sleep(60)
		expect(h.calls.stt).toBe(0)
		await h.send('voice.input.ended')
		expect(h.calls).toMatchObject({ stt: 1, ran: 0, turns: ['Scroll down'] })
	})

	it('reports a failed command and does not hand it to the model', async () => {
		const h = await spoken(['Scroll down'], { fail: true })
		await h.send('voice.input.paused')
		await sleep(80)
		expect(h.did()).toEqual(['running', 'failed'])
		expect(h.texts.find((m) => m.status === 'failed').text).toBe('no pointer')
		expect(h.calls.turns).toEqual([])
	})

	it('drops the early work when voice goes off', async () => {
		const h = await spoken(['Scroll down'], { sttMs: 20 })
		await h.send('voice.input.paused')
		await h.send('voice.session.stop')
		await sleep(80)
		expect(h.calls).toMatchObject({ aborted: 1, ran: 0, turns: [] })
	})
})
