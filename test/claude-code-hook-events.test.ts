import { describe, expect, it } from 'bun:test'
import { AGIContainer } from '../src/agi/container.server'

// Event shapes captured from `claude -p --include-hook-events` (CLI 2.1.308).
const SID = 'cli-session-1'
const hookStarted = { type: 'system', subtype: 'hook_started', hook_id: 'h1', hook_name: 'PreToolUse:Bash', hook_event: 'PreToolUse', uuid: 'u1', session_id: SID }
const hookResponse = { type: 'system', subtype: 'hook_response', hook_id: 'h1', hook_name: 'PreToolUse:Bash', hook_event: 'PreToolUse', output: 'pre\n', stdout: '', stderr: 'pre\n', exit_code: 0, outcome: 'success', uuid: 'u2', session_id: SID }
const taskSummary = { type: 'system', subtype: 'task_summary', detail: 'ran echo', uuid: 'u3', session_id: SID }
const init = { type: 'system', subtype: 'init', session_id: SID, cwd: '/tmp', model: 'haiku', tools: [], mcp_servers: [], permissionMode: 'default', claude_code_version: '2.1.308' }

function setup() {
  const cc = new AGIContainer().feature('claudeCode')
  const local = 'local-1'
  cc.setState({ sessions: { [local]: { id: local, status: 'running', prompt: 'hi', costUsd: 0, turns: 0, messages: [] } } })
  const seen: Record<string, any[]> = { init: [], hook: [] }
  cc.on('session:init', (e: any) => seen.init.push(e))
  cc.on('session:hook', (e: any) => seen.hook.push(e))
  const feed = (event: any) => (cc as any).handleEvent(local, event)
  return { cc, local, seen, feed }
}

describe('claudeCode hook events', () => {
  it('passes --include-hook-events only when asked', async () => {
    const cc = new AGIContainer().feature('claudeCode')
    expect(await (cc as any).buildArgs('hi', {})).not.toContain('--include-hook-events')
    expect(await (cc as any).buildArgs('hi', { includeHookEvents: true })).toContain('--include-hook-events')
  })

  it('defaults from LUCA_CLAUDE_HOOK_EVENTS, and explicit options win', async () => {
    const cc = new AGIContainer().feature('claudeCode')
    const prev = process.env.LUCA_CLAUDE_HOOK_EVENTS
    try {
      process.env.LUCA_CLAUDE_HOOK_EVENTS = '1'
      expect(await (cc as any).buildArgs('hi', {})).toContain('--include-hook-events')
      expect(await (cc as any).buildArgs('hi', { includeHookEvents: false })).not.toContain('--include-hook-events')
      process.env.LUCA_CLAUDE_HOOK_EVENTS = '0'
      expect(await (cc as any).buildArgs('hi', {})).not.toContain('--include-hook-events')
    } finally {
      if (prev === undefined) delete process.env.LUCA_CLAUDE_HOOK_EVENTS
      else process.env.LUCA_CLAUDE_HOOK_EVENTS = prev
    }
  })

  it('emits session:hook for hook events and session:init only for init', () => {
    const { seen, feed } = setup()
    // Hook events arrive before init in the real stream.
    feed(hookStarted)
    feed(hookResponse)
    feed(init)
    feed(taskSummary)

    expect(seen.init).toHaveLength(1)
    expect(seen.init[0].init.model).toBe('haiku')
    expect(seen.hook.map(h => h.phase)).toEqual(['started', 'response'])
    expect(seen.hook[1]).toMatchObject({ hookEvent: 'PreToolUse', hookName: 'PreToolUse:Bash' })
    expect(seen.hook[1].hook.stderr).toBe('pre\n')
  })

  it('does not let other system events overwrite the CLI session id', () => {
    const { cc, local, feed } = setup()
    feed(init)
    feed({ type: 'system', subtype: 'post_turn_summary', uuid: 'u4' })
    expect(cc.state.current.sessions[local].sessionId).toBe(SID)
  })
})
