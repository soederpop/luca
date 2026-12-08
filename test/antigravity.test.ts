import { describe, it, expect } from 'bun:test'
import { EventEmitter } from 'node:events'
import { AGIContainer } from '../src/agi/container.server'
import {
  resolveAntigravityModelAndEffort,
  normalizeAntigravityMcpServer,
  type AntigravityEvent,
} from '../src/agi/features/antigravity'

describe('Antigravity helper functions', () => {
  it('resolves model and effort without triggering agy model/effort conflicts', () => {
    expect(resolveAntigravityModelAndEffort('gemini-4-neon', 'high')).toEqual({
      model: 'gemini-4-neon',
      effort: 'high',
    })
    expect(resolveAntigravityModelAndEffort('gemini-4-neon-high', 'high')).toEqual({
      model: 'gemini-4-neon-high',
    })
    expect(resolveAntigravityModelAndEffort('gemini-4-neon-medium', 'xhigh')).toEqual({
      model: 'gemini-4-neon',
      effort: 'xhigh',
    })
    expect(resolveAntigravityModelAndEffort('gemini-4-neon-low', undefined)).toEqual({
      model: 'gemini-4-neon-low',
    })
    expect(resolveAntigravityModelAndEffort(undefined, 'medium')).toEqual({
      effort: 'medium',
    })
  })

  it('normalizes stdio and http MCP server entries for agy mcp_config.json', () => {
    expect(normalizeAntigravityMcpServer({
      command: 'luca',
      args: ['mcp', '--assistant', 'writer', '--transport', 'stdio'],
      env: { FOO: 'bar' },
    })).toEqual({
      command: 'luca',
      args: ['mcp', '--assistant', 'writer', '--transport', 'stdio'],
      env: { FOO: 'bar' },
    })

    expect(normalizeAntigravityMcpServer({
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer tok' },
    })).toEqual({
      serverUrl: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer tok' },
    })
  })
})

describe('Antigravity feature', () => {
  it('builds stream-json args and auto-allows injected MCP servers in --settings', () => {
    const c = new AGIContainer()
    const agy = c.feature('antigravity')
    const args = agy.buildArgs(
      {
        model: 'gemini-4-neon-medium',
        effort: 'high',
        mode: 'accept-edits',
        resumeSessionId: 'conv-123',
        addDirs: ['/tmp/extra'],
        sandbox: true,
        jsonSchema: { type: 'object' },
      },
      { 'luca-writer': { command: 'luca', args: ['mcp', '--assistant', 'writer'] } },
    )

    expect(args).toContain('--input-format')
    expect(args).toContain('--output-format')
    expect(args).toContain('--disable-slash-commands')
    expect(args).toContain('--model')
    expect(args[args.indexOf('--model') + 1]).toBe('gemini-4-neon')
    expect(args[args.indexOf('--effort') + 1]).toBe('high')
    expect(args[args.indexOf('--mode') + 1]).toBe('accept-edits')
    expect(args[args.indexOf('--conversation') + 1]).toBe('conv-123')
    expect(args[args.indexOf('--add-dir') + 1]).toBe('/tmp/extra')
    expect(args).toContain('--sandbox')
    expect(args).toContain('--json-schema')

    const settingsIdx = args.indexOf('--settings')
    expect(settingsIdx).toBeGreaterThan(-1)
    const parsed = JSON.parse(args[settingsIdx + 1]!)
    expect(parsed.permissions.allow).toContain('mcp(luca-writer/*)')
  })

  it('streams init, text deltas, tool calls, and result from a spawned agy process', async () => {
    const c = new AGIContainer()
    const agy = c.feature('antigravity')
    const proc = c.feature('proc') as any

    const fakeProc: any = new EventEmitter()
    fakeProc.stdout = new EventEmitter()
    fakeProc.stderr = new EventEmitter()
    fakeProc.kill = () => fakeProc.emit('close', 1)

    let capturedStdin = ''
    proc.spawn = (_cmd: string, _args: string[], opts: any) => {
      capturedStdin = Buffer.isBuffer(opts.stdin) ? opts.stdin.toString('utf8') : String(opts.stdin ?? '')
      queueMicrotask(() => {
        const lines = [
          { event: 'init', conversation_id: 'conv-1', init: { model: 'gemini-4-neon', cwd: '/tmp', tools: ['run_command'] } },
          { event: 'step_update', step_update: { conversation_id: 'conv-1', step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'ls' } } } },
          { event: 'step_update', step_update: { conversation_id: 'conv-1', step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'run_command', duration_seconds: 0.1, tool_info: { name: 'run_command', parameters: { CommandLine: 'ls' }, output: 'a.ts\n' } } },
          { event: 'step_update', step_update: { conversation_id: 'conv-1', step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Hello ' } },
          { event: 'step_update', step_update: { conversation_id: 'conv-1', step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'world!', usage: { input_tokens: 10, output_tokens: 5 } } },
          { event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'Hello world!', num_turns: 1, duration_seconds: 0.5, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
        ]
        fakeProc.stdout.emit('data', Buffer.from(lines.map((l) => JSON.stringify(l)).join('\n') + '\n'))
        fakeProc.stdout.emit('end')
        fakeProc.emit('close', 0)
      })
      return fakeProc
    }

    const deltas: string[] = []
    const seenEvents: AntigravityEvent[] = []
    agy.on('session:delta', ({ text }) => deltas.push(text))

    const session = await agy.run('Say hi', {
      systemPrompt: 'Be brief.',
      onEvent: (ev) => seenEvents.push(ev),
    })

    expect(JSON.parse(capturedStdin.trim())).toEqual({
      event: 'user',
      message: { content: 'Be brief.\n\nSay hi' },
    })
    expect(session.status).toBe('completed')
    expect(session.conversationId).toBe('conv-1')
    expect(session.result).toBe('Hello world!')
    expect(session.toolCalls).toHaveLength(1)
    expect(session.toolCalls[0]?.name).toBe('run_command')
    expect(deltas.join('')).toBe('Hello world!')
    expect(seenEvents).toHaveLength(6)
  })

  it('merges and restores .agents/mcp_config.json around a run', async () => {
    const c = new AGIContainer()
    const fs = c.feature('fs')
    const agy = c.feature('antigravity')
    const proc = c.feature('proc') as any

    const tmpDir = c.paths.resolve('/tmp', `luca-agy-mcp-${Date.now()}`)
    const configPath = c.paths.resolve(tmpDir, '.agents', 'mcp_config.json')
    fs.ensureFolder(c.paths.resolve(tmpDir, '.agents'))
    const original = JSON.stringify({ mcpServers: { existing: { command: 'node', args: ['a.js'] } } }, null, 2)
    fs.writeFile(configPath, original)

    let seenDuringRun: any = null
    proc.spawn = () => {
      seenDuringRun = JSON.parse(String(fs.readFile(configPath, 'utf-8')))
      const fakeProc: any = new EventEmitter()
      fakeProc.stdout = new EventEmitter()
      fakeProc.stderr = new EventEmitter()
      fakeProc.kill = () => fakeProc.emit('close', 1)
      queueMicrotask(() => {
        fakeProc.stdout.emit('data', Buffer.from(JSON.stringify({
          event: 'result',
          result: { conversation_id: 'c1', status: 'SUCCESS', response: 'ok', num_turns: 1 },
        }) + '\n'))
        fakeProc.stdout.emit('end')
        fakeProc.emit('close', 0)
      })
      return fakeProc
    }

    try {
      await agy.run('hi', {
        cwd: tmpDir,
        mcpServers: { 'luca-helper': { command: 'luca', args: ['mcp', '--assistant', 'helper'] } },
      })

      expect(seenDuringRun.mcpServers.existing).toEqual({ command: 'node', args: ['a.js'] })
      expect(seenDuringRun.mcpServers['luca-helper']).toEqual({ command: 'luca', args: ['mcp', '--assistant', 'helper'] })
      expect(String(fs.readFile(configPath, 'utf-8'))).toBe(original)
    } finally {
      await fs.rm(tmpDir, { recursive: true })
    }
  })
})
