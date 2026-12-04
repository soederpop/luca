import { describe, it, expect, afterEach } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { AGIContainer } from '../src/agi/container.server'
import { chatModelPath, isGgufPath, resolvedChatContext, resolvedMmproj, PINNED_LLAMA_RELEASE } from '../src/node/features/llama-server'

const KEYS = ['LUCA_CHAT_MODEL', 'LUCA_CHAT_MMPROJ', 'LUCA_HOME', 'LUCA_LLAMA_RELEASE', 'LUCA_CHAT_CONTEXT']
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
let cleanup: Array<() => void> = []

afterEach(() => {
	for (const k of KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k])
	for (const fn of cleanup) fn()
	cleanup = []
})

/** A temp LUCA_HOME with a fake binary, a weights file, and a fake server that says which file it loaded. */
function setup(served: (gguf: string) => string) {
	const tmp = mkdtempSync(join(tmpdir(), 'luca-gguf-'))
	const bin = join(tmp, 'llama-cpp', PINNED_LLAMA_RELEASE)
	mkdirSync(bin, { recursive: true })
	writeFileSync(join(bin, 'llama-server'), '#!/bin/sh\n')
	const gguf = join(tmp, 'My-Model-Q4.gguf')
	writeFileSync(gguf, 'fake')
	const server = Bun.serve({
		port: 0,
		fetch: (req) => new URL(req.url).pathname === '/props' ? Response.json({ model_path: served(gguf), default_generation_settings: { n_ctx: 4096 } }) : Response.json({ status: 'ok' }),
	})
	cleanup.push(() => { server.stop(true); rmSync(tmp, { recursive: true, force: true }) })
	process.env.LUCA_HOME = tmp
	delete process.env.LUCA_LLAMA_RELEASE
	delete process.env.LUCA_CHAT_MMPROJ
	delete process.env.LUCA_CHAT_CONTEXT
	process.env.LUCA_CHAT_MODEL = gguf
	const container = new AGIContainer()
	const llama = container.feature('llamaServer', { chatPort: server.port!, idleTimeoutMs: 0 } as any) as any
	return { container, llama, gguf, port: server.port }
}

describe('LUCA_CHAT_MODEL as a .gguf path', () => {
	it('tells a path from a name and expands ~', () => {
		expect(isGgufPath('gemma-4-E2B-it-Q4_K_M')).toBe(false)
		expect(chatModelPath('~/m/x.gguf')).toBe(join(homedir(), 'm', 'x.gguf'))
		expect(chatModelPath('gemma-4-E2B-it-Q4_K_M')).toContain('hf_unsloth_gemma')
		process.env.LUCA_CHAT_MMPROJ = '~/m/mmproj.gguf'
		expect(resolvedMmproj()).toBe(join(homedir(), 'm', 'mmproj.gguf'))
	})

	it('uses the file, and sends its name as the model id', async () => {
		const { llama, gguf, port } = setup((path) => path)
		expect(llama.chatModelPath).toBe(gguf)
		expect(llama.chatModelId).toBe('My-Model-Q4')
		expect(llama.chatReady).toBe(true)
		expect(await llama.ensureChatServer()).toBe(`http://127.0.0.1:${port}/v1`)
	})

	it('refuses a running server that loaded another file', async () => {
		const { llama } = setup(() => '/elsewhere/gemma.gguf')
		let message = ''
		try { await llama.ensureChatServer() } catch (err: any) { message = err.message }
		expect(message).toContain('already serves /elsewhere/gemma.gguf')
	})

	it('names the missing file', async () => {
		const { llama, gguf } = setup((path) => path)
		rmSync(gguf)
		let message = ''
		try { await llama.ensureChatServer() } catch (err: any) { message = err.message }
		expect(message).toContain(`No model file at ${gguf}`)
		expect(message).toContain('LUCA_CHAT_MODEL')
	})

	it('names a missing vision projector', async () => {
		const { llama } = setup((path) => path)
		process.env.LUCA_CHAT_MMPROJ = '/nope/mmproj.gguf'
		let message = ''
		try { await llama.ensureChatServer() } catch (err: any) { message = err.message }
		expect(message).toContain('Vision projector not found at /nope/mmproj.gguf')
	})

	it('is the model a local conversation reports', () => {
		const { container } = setup((path) => path)
		expect((container.feature('conversation', { provider: 'local', history: [] } as any) as any).model).toBe('My-Model-Q4')
	})
})

describe('LUCA_CHAT_CONTEXT', () => {
	it('sets the size, below the option and above the default', () => {
		delete process.env.LUCA_CHAT_CONTEXT
		expect(resolvedChatContext()).toBe(16384)
		process.env.LUCA_CHAT_CONTEXT = '32768'
		expect(resolvedChatContext()).toBe(32768)
		expect(resolvedChatContext(8192)).toBe(8192)
		process.env.LUCA_CHAT_CONTEXT = '32k'
		expect(() => resolvedChatContext()).toThrow('LUCA_CHAT_CONTEXT')
	})

	it('is the window of a local conversation, until the server reports its own', async () => {
		const { container, llama } = setup((path) => path)
		process.env.LUCA_CHAT_CONTEXT = '32768'
		const local = container.feature('conversation', { provider: 'local', history: [] } as any) as any
		expect(local.contextWindow).toBe(32768)
		expect(local.state.get('contextWindow')).toBe(32768)
		await llama.ensureChatServer()
		expect(llama.chatContextSize).toBe(4096)
		llama.stopServer()
	})

	it('leaves an explicit contextWindow and other providers alone', () => {
		const { container } = setup((path) => path)
		process.env.LUCA_CHAT_CONTEXT = '32768'
		expect((container.feature('conversation', { provider: 'local', contextWindow: 5000, history: [] } as any) as any).contextWindow).toBe(5000)
		expect((container.feature('conversation', { provider: 'openai', model: 'gpt-4o', history: [] } as any) as any).contextWindow).toBe(128000)
	})
})
