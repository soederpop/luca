// @ts-nocheck
import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import { type AvailableFeatures } from 'luca/feature'
import { Feature } from '../feature.js'

declare module 'luca/feature' {
  interface AvailableFeatures {
    antigravity: typeof Antigravity
  }
}

// --- Stream JSON types from the Antigravity CLI (`agy --output-format stream-json`) ---

export interface AntigravityUsage {
  input_tokens?: number
  output_tokens?: number
  thinking_tokens?: number
  cache_read_tokens?: number
  total_tokens?: number
}

export interface AntigravityInitEvent {
  event: 'init'
  conversation_id: string
  init: {
    model?: string
    agent?: string
    cwd?: string
    tools?: string[]
    permission_mode?: string
    json_schema?: Record<string, any>
  }
}

export interface AntigravityToolInfo {
  name?: string
  parameters?: Record<string, any>
  output?: string
  error?: { type?: string; message?: string } | string
}

export interface AntigravityStepUpdate {
  conversation_id: string
  step_index: number
  state: 'ACTIVE' | 'DONE' | string
  step_type: 'user_input' | 'agent_response' | 'tool' | 'checkpoint' | string
  tool_name?: string
  text_delta?: string
  thought_delta?: string
  duration_seconds?: number
  usage?: AntigravityUsage
  tool_info?: AntigravityToolInfo
  subagent_info?: Record<string, any>
}

export interface AntigravityStepUpdateEvent {
  event: 'step_update'
  step_update: AntigravityStepUpdate
}

export interface AntigravityResultPayload {
  conversation_id: string
  status: 'SUCCESS' | 'ERROR' | 'CANCELED' | 'INTERRUPTED' | 'INVALID' | 'WAITING' | 'RUNNING' | string
  response: string
  error?: string
  duration_seconds?: number
  num_turns?: number
  structured_output?: any
  json_schema?: Record<string, any>
  usage?: AntigravityUsage
  finished_reason?: string
}

export interface AntigravityResultEvent {
  event: 'result'
  result: AntigravityResultPayload
}

export type AntigravityEvent =
  | AntigravityInitEvent
  | AntigravityStepUpdateEvent
  | AntigravityResultEvent
  | { event?: string; [key: string]: any }

/** Normalized message emitted via session:message for downstream consumers. */
export interface AntigravityMessageEvent {
  type: 'message'
  role: 'assistant'
  content: Array<{ type: 'text'; text: string }>
  usage?: AntigravityUsage
}

/** Normalized tool execution record from a completed tool step. */
export interface AntigravityToolEvent {
  stepIndex: number
  name: string
  parameters?: Record<string, any>
  output?: string
  error?: string
  durationSeconds?: number
}

/** Available model entry parsed from `agy models`. */
export interface AntigravityModelInfo {
  id: string
  label: string
}

// --- Session types ---

export interface AntigravitySession {
  id: string
  conversationId?: string
  status: 'idle' | 'running' | 'completed' | 'error'
  prompt: string
  result?: string
  structuredOutput?: any
  error?: string
  turns: number
  durationSeconds?: number
  usage?: AntigravityUsage
  messages: AntigravityMessageEvent[]
  toolCalls: AntigravityToolEvent[]
  process?: any
}

export type AntigravityEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type AntigravityMode = 'accept-edits' | 'auto' | 'plan'

// --- Feature state, options, and events ---

export const AntigravityStateSchema = FeatureStateSchema.extend({
  sessions: z.record(z.string(), z.any()).describe('Map of session IDs to AntigravitySession objects'),
  activeSessions: z.array(z.string()).describe('List of currently running session IDs'),
  agyAvailable: z.boolean().describe('Whether the agy CLI binary is available'),
  agyVersion: z.string().optional().describe('Detected agy CLI version string'),
})

export const AntigravityOptionsSchema = FeatureOptionsSchema.extend({
  agyPath: z.string().optional().describe('Path to the agy CLI binary'),
  model: z.string().optional().describe('Default model slug to use for sessions (e.g. gemini-4-neon, gemini-4-neon-high)'),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional().describe('Default reasoning effort level'),
  cwd: z.string().optional().describe('Default working directory for sessions'),
  mode: z.enum(['accept-edits', 'auto', 'plan']).optional().describe('Default agent execution mode'),
  agent: z.string().optional().describe('Default agent name for sessions'),
  sandbox: z.boolean().optional().describe('Run in a sandbox with terminal restrictions enabled'),
  dangerouslySkipPermissions: z.boolean().optional().describe('Auto-approve all tool permission requests without prompting'),
  mcpServers: z.record(z.string(), z.any()).optional().describe('MCP server configs keyed by name, merged into workspace .agents/mcp_config.json for the session'),
  settings: z.record(z.string(), z.any()).optional().describe('Session-only settings.json overrides passed via --settings'),
  printTimeout: z.string().optional().describe('Optional time limit for headless mode (e.g. 10m)'),
})

export const AntigravityEventsSchema = FeatureEventsSchema.extend({
  'session:start': z.tuple([z.object({ sessionId: z.string(), prompt: z.string() })]).describe('Fired when a new Antigravity CLI session is spawned'),
  'session:init': z.tuple([z.object({ sessionId: z.string(), conversationId: z.string(), init: z.any() })]).describe('Fired when the CLI emits its init event'),
  'session:event': z.tuple([z.object({ sessionId: z.string(), event: z.any() })]).describe('Fired for every parsed JSON event from the agy CLI stream'),
  'session:delta': z.tuple([z.object({ sessionId: z.string(), text: z.string(), role: z.string() })]).describe('Fired for each text delta from an agent response'),
  'session:reasoning': z.tuple([z.object({ sessionId: z.string(), text: z.string() })]).describe('Fired for each thinking/reasoning delta when present'),
  'session:message': z.tuple([z.object({ sessionId: z.string(), message: z.any() })]).describe('Fired when an agent response step completes'),
  'session:tool-start': z.tuple([z.object({ sessionId: z.string(), stepIndex: z.number(), name: z.string(), parameters: z.any() })]).describe('Fired when a tool step begins'),
  'session:tool': z.tuple([z.object({ sessionId: z.string(), tool: z.any() })]).describe('Fired when a tool step completes'),
  'session:result': z.tuple([z.object({ sessionId: z.string(), result: z.string(), conversationId: z.string().optional() })]).describe('Fired when a session completes with a final result'),
  'session:warning': z.tuple([z.object({ sessionId: z.string(), message: z.string() })]).describe('Fired when a per-session onEvent handler throws'),
  'session:error': z.tuple([z.object({ sessionId: z.string(), error: z.any(), exitCode: z.number().optional() })]).describe('Fired when a session encounters an error'),
  'session:abort': z.tuple([z.object({ sessionId: z.string() })]).describe('Fired when a session is aborted by the user'),
  'session:parse-error': z.tuple([z.object({ sessionId: z.string(), line: z.string() })]).describe('Fired when a JSON line from the CLI cannot be parsed'),
}).describe('Antigravity CLI events')

export type AntigravityState = z.infer<typeof AntigravityStateSchema>
export type AntigravityOptions = z.infer<typeof AntigravityOptionsSchema>

export interface AntigravityRunOptions {
  /** Abort the spawned agy process. */
  signal?: AbortSignal
  /** Override model slug for this session (e.g. gemini-4-neon, gemini-4-neon-high). */
  model?: string
  /** Override reasoning effort level (low, medium, high, xhigh, max). */
  effort?: AntigravityEffort
  /** Override working directory. */
  cwd?: string
  /** System instructions prepended to the first turn when not resuming a conversation. */
  systemPrompt?: string
  /** Agent execution mode (accept-edits, auto, plan). */
  mode?: AntigravityMode
  /** Agent name for this session. */
  agent?: string
  /** Resume a previous conversation by ID (--conversation). */
  resumeSessionId?: string
  /** Continue the most recent conversation (--continue). */
  continue?: boolean
  /** Additional directories to add to the workspace (--add-dir). */
  addDirs?: string[]
  /** Run in a sandbox with terminal restrictions enabled (--sandbox). */
  sandbox?: boolean
  /** Auto-approve all tool permission requests without prompting (--dangerously-skip-permissions). */
  dangerouslySkipPermissions?: boolean
  /** JSON schema string or object to enforce structured output (--json-schema). */
  jsonSchema?: string | Record<string, any>
  /** Disable slash command and skill expansion in print mode. Defaults to true. */
  disableSlashCommands?: boolean
  /** Optional time limit for print mode (e.g. 10m). */
  printTimeout?: string
  /** MCP servers to inject for this session, keyed by server name. */
  mcpServers?: Record<string, any>
  /** Session-only settings.json overrides passed via --settings. */
  settings?: Record<string, any>
  /** Additional arbitrary CLI flags. */
  extraArgs?: string[]
  /**
   * Called with every parsed CLI event for this session only, as it arrives.
   * Saves callers from matching session ids on the feature-wide events when
   * several sessions run at once.
   */
  onEvent?: (event: AntigravityEvent) => void
}

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/

/**
 * Normalize model + effort so agy never rejects a suffixed model slug paired
 * with a conflicting `--effort` flag (e.g. `gemini-4-neon-medium` + `high` ->
 * `gemini-4-neon` + `--effort high`). Pure.
 */
export function resolveAntigravityModelAndEffort(
  model: string | undefined,
  effort: AntigravityEffort | undefined,
): { model?: string; effort?: AntigravityEffort } {
  const trimmed = model?.trim() || undefined
  if (!trimmed) return { effort }
  if (!effort) return { model: trimmed }
  const match = trimmed.match(EFFORT_SUFFIX_RE)
  if (!match) return { model: trimmed, effort }
  if (match[1] === effort) return { model: trimmed }
  return { model: trimmed.replace(EFFORT_SUFFIX_RE, ''), effort }
}

/**
 * Normalize a Luca MCP server entry into the shape agy expects in
 * `.agents/mcp_config.json`. Pure.
 */
export function normalizeAntigravityMcpServer(server: Record<string, any>): Record<string, any> {
  if (typeof server.serverUrl === 'string' || typeof server.url === 'string') {
    const out: Record<string, any> = {
      serverUrl: server.serverUrl ?? server.url,
    }
    if (server.headers && typeof server.headers === 'object') out.headers = { ...server.headers }
    if (server.timeoutSeconds != null) out.timeoutSeconds = server.timeoutSeconds
    return out
  }
  const out: Record<string, any> = {
    command: server.command,
  }
  if (Array.isArray(server.args)) out.args = server.args.map(String)
  if (server.env && typeof server.env === 'object') out.env = { ...server.env }
  if (typeof server.cwd === 'string') out.cwd = server.cwd
  if (server.timeoutSeconds != null) out.timeoutSeconds = server.timeoutSeconds
  return out
}

/**
 * Antigravity CLI (`agy`) wrapper feature. Spawns and manages Antigravity
 * coding agent sessions as subprocesses, streaming structured NDJSON events
 * back through the container's event system.
 *
 * Mirrors the ClaudeCode and OpenAICodex feature pattern: each call to `run()`
 * spawns `agy --input-format stream-json --output-format stream-json`, writes
 * the prompt to stdin, parses NDJSON from stdout line-by-line, and emits typed
 * events on the feature's event bus.
 *
 * @extends Feature
 *
 * @example
 * ```typescript
 * const agy = container.feature('antigravity')
 *
 * agy.on('session:delta', ({ text }) => process.stdout.write(text))
 *
 * const session = await agy.run('Explain the architecture of this project', {
 *   model: 'gemini-4-neon',
 *   effort: 'medium',
 * })
 * console.log(session.result)
 * ```
 */
export class Antigravity extends Feature<AntigravityState, AntigravityOptions> {
  static override stateSchema = AntigravityStateSchema
  static override optionsSchema = AntigravityOptionsSchema
  static override eventsSchema = AntigravityEventsSchema
  static override shortcut = 'features.antigravity' as const
  static override stability = 'stable' as const
  static override category = 'agent-wrappers' as const

  static { Feature.register(this, 'antigravity') }

  override get initialState(): AntigravityState {
    return {
      ...super.initialState,
      sessions: {},
      activeSessions: [],
      agyAvailable: false,
    }
  }

  private _resolvedAgyPath: string | null = null
  private sessionEventHandlers: Map<string, (event: AntigravityEvent) => void> = new Map()
  private stepTextBuffers: Map<string, Map<number, string>> = new Map()
  private mcpConfigLocks: Map<string, { refCount: number; hadDir: boolean; hadFile: boolean; originalContent: string | null; injectedNames: Set<string> }> = new Map()

  /** @returns The path to the agy CLI binary, falling back to 'agy' on the PATH. */
  get agyPath(): string {
    if (this.options.agyPath) return this.options.agyPath
    if (this._resolvedAgyPath) return this._resolvedAgyPath
    try {
      this._resolvedAgyPath = this.container.feature('proc').resolveRealPath('agy')
    } catch {
      this._resolvedAgyPath = 'agy'
    }
    return this._resolvedAgyPath
  }

  /**
   * Check if the Antigravity CLI (`agy`) is available and capture its version.
   *
   * @returns {Promise<boolean>} True if the agy binary was found and responded to --version
   *
   * @example
   * ```typescript
   * const agy = container.feature('antigravity')
   * if (await agy.checkAvailability()) {
   *   console.log(agy.state.get('agyVersion'))
   * }
   * ```
   */
  async checkAvailability(): Promise<boolean> {
    try {
      const proc = this.container.feature('proc')
      const result = await proc.spawnAndCapture(this.agyPath, ['--version'])
      if (result.exitCode === 0) {
        const version = result.stdout.trim()
        this.setState({ agyAvailable: true, agyVersion: version })
        return true
      }
      this.setState({ agyAvailable: false })
      return false
    } catch {
      this.setState({ agyAvailable: false })
      return false
    }
  }

  /**
   * Query the models available to the signed-in account via `agy models`.
   *
   * @returns {Promise<AntigravityModelInfo[]>} Available model slugs and labels
   */
  async listModels(): Promise<AntigravityModelInfo[]> {
    const proc = this.container.feature('proc')
    const result = await proc.spawnAndCapture(this.agyPath, ['models'])
    if (result.exitCode !== 0) {
      throw new Error(`agy models failed: ${result.stderr || result.stdout}`)
    }
    const models: AntigravityModelInfo[] = []
    for (const rawLine of result.stdout.split('\n')) {
      // Strip any carriage-return spinner prefix before the first slug
      const cleaned = rawLine.replace(/^.*\r/, '').trim()
      if (!cleaned) continue
      const match = cleaned.match(/^([a-z0-9][a-z0-9._-]+)\s{2,}(.+)$/)
      if (match) {
        models.push({ id: match[1]!, label: match[2]!.trim() })
      }
    }
    return models
  }

  /**
   * Build the argument array for an `agy` CLI invocation.
   */
  buildArgs(options: AntigravityRunOptions = {}, mergedMcpServers?: Record<string, any>): string[] {
    const args: string[] = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
    ]

    if (options.disableSlashCommands !== false) {
      args.push('--disable-slash-commands')
    }

    const { model, effort } = resolveAntigravityModelAndEffort(
      options.model ?? this.options.model,
      options.effort ?? this.options.effort,
    )
    if (model) args.push('--model', model)
    if (effort) args.push('--effort', effort)

    const mode = options.mode ?? this.options.mode
    if (mode) args.push('--mode', mode)

    const agent = options.agent ?? this.options.agent
    if (agent) args.push('--agent', agent)

    if (options.resumeSessionId) {
      args.push('--conversation', options.resumeSessionId)
    } else if (options.continue) {
      args.push('--continue')
    }

    if (options.addDirs?.length) {
      for (const dir of options.addDirs) {
        args.push('--add-dir', dir)
      }
    }

    const sandbox = options.sandbox ?? this.options.sandbox
    if (sandbox) args.push('--sandbox')

    const skipPermissions = options.dangerouslySkipPermissions ?? this.options.dangerouslySkipPermissions
    if (skipPermissions) args.push('--dangerously-skip-permissions')

    const printTimeout = options.printTimeout ?? this.options.printTimeout
    if (printTimeout) args.push('--print-timeout', printTimeout)

    if (options.jsonSchema) {
      const schemaStr = typeof options.jsonSchema === 'string'
        ? options.jsonSchema
        : JSON.stringify(options.jsonSchema)
      args.push('--json-schema', schemaStr)
    }

    // Build session-only --settings JSON, merging feature + run settings and
    // auto-allowing any injected MCP servers so headless runs don't soft-deny them.
    const settings: Record<string, any> = {
      ...(this.options.settings ?? {}),
      ...(options.settings ?? {}),
    }
    const mcpNames = Object.keys(mergedMcpServers ?? {})
    if (mcpNames.length > 0 && !skipPermissions) {
      const existingPermissions = settings.permissions && typeof settings.permissions === 'object' ? settings.permissions : {}
      const existingAllow = Array.isArray(existingPermissions.allow) ? existingPermissions.allow : []
      const mcpRules = mcpNames.map((name) => `mcp(${name}/*)`)
      settings.permissions = {
        ...existingPermissions,
        allow: [...new Set([...existingAllow, ...mcpRules])],
      }
    }
    if (Object.keys(settings).length > 0) {
      args.push('--settings', JSON.stringify(settings))
    }

    if (options.extraArgs?.length) {
      args.push(...options.extraArgs)
    }

    return args
  }

  /**
   * Temporarily merge session MCP servers into `<cwd>/.agents/mcp_config.json`
   * so `agy` discovers them as workspace MCP servers, returning a cleanup
   * callback that restores the previous file state.
   */
  private prepareMcpConfig(cwd: string, servers: Record<string, any>): () => void {
    const names = Object.keys(servers)
    if (names.length === 0) return () => {}

    const fs = this.container.feature('fs')
    const { paths } = this.container
    const agentsDir = paths.resolve(cwd, '.agents')
    const configPath = paths.resolve(agentsDir, 'mcp_config.json')

    let entry = this.mcpConfigLocks.get(configPath)
    if (!entry) {
      const hadDir = fs.exists(agentsDir)
      const hadFile = fs.exists(configPath)
      const originalContent = hadFile ? String(fs.readFile(configPath, 'utf-8')) : null
      entry = { refCount: 0, hadDir, hadFile, originalContent, injectedNames: new Set() }
      this.mcpConfigLocks.set(configPath, entry)
    }
    entry.refCount += 1

    let existingDoc: Record<string, any> = {}
    if (fs.exists(configPath)) {
      try {
        existingDoc = JSON.parse(String(fs.readFile(configPath, 'utf-8'))) || {}
      } catch {
        existingDoc = {}
      }
    }
    const mergedServers: Record<string, any> = {
      ...(existingDoc.mcpServers && typeof existingDoc.mcpServers === 'object' ? existingDoc.mcpServers : {}),
    }
    for (const [name, server] of Object.entries(servers)) {
      if (!server || typeof server !== 'object') continue
      mergedServers[name] = normalizeAntigravityMcpServer(server)
      entry.injectedNames.add(name)
    }

    fs.ensureFolder(agentsDir)
    fs.writeFile(configPath, JSON.stringify({ ...existingDoc, mcpServers: mergedServers }, null, 2))

    let cleaned = false
    return () => {
      if (cleaned) return
      cleaned = true
      const current = this.mcpConfigLocks.get(configPath)
      if (!current) return
      current.refCount -= 1
      if (current.refCount > 0) return
      this.mcpConfigLocks.delete(configPath)
      try {
        if (current.hadFile && current.originalContent !== null) {
          fs.writeFile(configPath, current.originalContent)
        } else if (fs.exists(configPath)) {
          fs.rm(configPath)
          if (!current.hadDir && fs.exists(agentsDir)) {
            const remaining = fs.readdirSync(agentsDir)
            if (!remaining || remaining.length === 0) fs.rmdir(agentsDir)
          }
        }
      } catch {
        // Best-effort cleanup
      }
    }
  }

  private buildStdinPayload(prompt: string, options: AntigravityRunOptions): Buffer {
    const content = options.systemPrompt && !options.resumeSessionId && !options.continue
      ? `${options.systemPrompt}\n\n${prompt}`
      : prompt
    return Buffer.from(JSON.stringify({ event: 'user', message: { content } }) + '\n')
  }

  private createSessionId(): string {
    return `agy_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  }

  private updateSession(sessionId: string, patch: Partial<AntigravitySession>) {
    const sessions = { ...this.state.current.sessions }
    if (sessions[sessionId]) {
      sessions[sessionId] = { ...sessions[sessionId], ...patch }
      this.setState({ sessions })
    }
  }

  private removeActiveSession(sessionId: string) {
    const activeSessions = this.state.current.activeSessions.filter((id: string) => id !== sessionId)
    this.setState({ activeSessions })
  }

  /**
   * Handle a single parsed NDJSON event from `agy --output-format stream-json`.
   */
  private handleEvent(sessionId: string, event: AntigravityEvent) {
    this.emit('session:event', { sessionId, event })

    const onEvent = this.sessionEventHandlers.get(sessionId)
    if (onEvent) {
      try {
        onEvent(event)
      } catch (err: any) {
        this.emit('session:warning', { sessionId, message: `onEvent handler threw: ${err?.message || err}` })
      }
    }

    if (event.event === 'init') {
      const initEv = event as AntigravityInitEvent
      if (initEv.conversation_id) {
        this.updateSession(sessionId, { conversationId: initEv.conversation_id })
      }
      this.emit('session:init', {
        sessionId,
        conversationId: initEv.conversation_id,
        init: initEv.init,
      })
      return
    }

    if (event.event === 'step_update') {
      const step = (event as AntigravityStepUpdateEvent).step_update
      if (!step) return

      if (step.conversation_id) {
        const current = this.state.current.sessions[sessionId]
        if (current && !current.conversationId) {
          this.updateSession(sessionId, { conversationId: step.conversation_id })
        }
      }

      if (step.step_type === 'agent_response') {
        if (step.thought_delta) {
          this.emit('session:reasoning', { sessionId, text: step.thought_delta })
        }
        if (step.text_delta) {
          let buffers = this.stepTextBuffers.get(sessionId)
          if (!buffers) {
            buffers = new Map()
            this.stepTextBuffers.set(sessionId, buffers)
          }
          buffers.set(step.step_index, (buffers.get(step.step_index) ?? '') + step.text_delta)
          this.emit('session:delta', { sessionId, text: step.text_delta, role: 'assistant' })
        }
        if (step.state === 'DONE') {
          const text = this.stepTextBuffers.get(sessionId)?.get(step.step_index) ?? ''
          this.stepTextBuffers.get(sessionId)?.delete(step.step_index)
          if (text) {
            const msg: AntigravityMessageEvent = {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'text', text }],
              ...(step.usage ? { usage: step.usage } : {}),
            }
            const current = this.state.current.sessions[sessionId]
            if (current) {
              this.updateSession(sessionId, { messages: [...current.messages, msg] })
            }
            this.emit('session:message', { sessionId, message: msg })
          }
        }
      } else if (step.step_type === 'tool') {
        const name = step.tool_name ?? step.tool_info?.name ?? 'tool'
        if (step.state === 'ACTIVE') {
          this.emit('session:tool-start', {
            sessionId,
            stepIndex: step.step_index,
            name,
            parameters: step.tool_info?.parameters ?? {},
          })
        } else if (step.state === 'DONE') {
          const rawErr = step.tool_info?.error
          const error = rawErr
            ? (typeof rawErr === 'string' ? rawErr : rawErr.message ?? JSON.stringify(rawErr))
            : undefined
          const toolRecord: AntigravityToolEvent = {
            stepIndex: step.step_index,
            name,
            parameters: step.tool_info?.parameters,
            output: step.tool_info?.output,
            ...(error ? { error } : {}),
            ...(step.duration_seconds != null ? { durationSeconds: step.duration_seconds } : {}),
          }
          const current = this.state.current.sessions[sessionId]
          if (current) {
            this.updateSession(sessionId, { toolCalls: [...current.toolCalls, toolRecord] })
          }
          this.emit('session:tool', { sessionId, tool: toolRecord })
        }
      }
      return
    }

    if (event.event === 'result') {
      const res = (event as AntigravityResultEvent).result
      if (!res) return
      const isOk = res.status === 'SUCCESS'
      this.updateSession(sessionId, {
        ...(res.conversation_id ? { conversationId: res.conversation_id } : {}),
        status: isOk ? 'completed' : 'error',
        result: res.response ?? '',
        ...(res.structured_output !== undefined ? { structuredOutput: res.structured_output } : {}),
        ...(res.error ? { error: res.error } : (!isOk ? { error: `agy finished with status ${res.status}` } : {})),
        turns: res.num_turns ?? 1,
        durationSeconds: res.duration_seconds,
        usage: res.usage,
      })
      if (isOk) {
        this.emit('session:result', {
          sessionId,
          result: res.response ?? '',
          conversationId: res.conversation_id,
        })
      } else {
        this.emit('session:error', {
          sessionId,
          error: res.error ?? `agy finished with status ${res.status}`,
        })
      }
    }
  }

  /**
   * Run a prompt and wait for the Antigravity session to complete.
   *
   * @param {string} prompt - The instruction for the Antigravity agent
   * @param {AntigravityRunOptions} [options] - Optional overrides for model, effort, cwd, MCP servers, etc.
   * @returns {Promise<AntigravitySession>} The completed session object including result, conversationId, and usage
   *
   * @example
   * ```typescript
   * const agy = container.feature('antigravity')
   * const session = await agy.run('Summarize README.md', { model: 'gemini-4-neon' })
   * console.log(session.result)
   * ```
   */
  async run(prompt: string, options: AntigravityRunOptions = {}): Promise<AntigravitySession> {
    if (options.signal?.aborted) {
      const error = new Error('The operation was aborted')
      error.name = 'AbortError'
      throw error
    }
    const id = this.createSessionId()
    const cwd = options.cwd ?? this.options.cwd ?? (this.container as any).cwd
    const mergedMcpServers = {
      ...(this.options.mcpServers ?? {}),
      ...(options.mcpServers ?? {}),
    }
    const args = this.buildArgs(options, mergedMcpServers)

    const session: AntigravitySession = {
      id,
      status: 'running',
      prompt,
      turns: 0,
      messages: [],
      toolCalls: [],
    }

    const sessions = { ...this.state.current.sessions, [id]: session }
    const activeSessions = [...this.state.current.activeSessions, id]
    this.setState({ sessions, activeSessions })

    if (options.onEvent) this.sessionEventHandlers.set(id, options.onEvent)
    this.emit('session:start', { sessionId: id, prompt })

    const cleanupMcp = this.prepareMcpConfig(cwd, mergedMcpServers)
    let proc: any
    try {
      proc = this.container.feature('proc').spawn(this.agyPath, args, {
        cwd,
        stdout: 'pipe',
        stderr: 'pipe',
        stdin: this.buildStdinPayload(prompt, options),
        environment: { ...process.env },
      })
    } catch (err) {
      cleanupMcp()
      this.sessionEventHandlers.delete(id)
      this.removeActiveSession(id)
      throw err
    }

    this.updateSession(id, { process: proc })
    const onAbort = () => proc.kill()
    options.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      await this.consumeStream(id, proc)
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
      cleanupMcp()
    }
    if (options.signal?.aborted) {
      const error = new Error('The operation was aborted')
      error.name = 'AbortError'
      throw error
    }

    return this.state.current.sessions[id]!
  }

  /**
   * Run a prompt without waiting for completion. Returns the session ID
   * immediately so you can subscribe to events.
   *
   * @param {string} prompt - The instruction for the Antigravity agent
   * @param {AntigravityRunOptions} [options] - Optional overrides for model, effort, cwd, etc.
   * @returns {string} The session ID, which can be used with getSession() or waitForSession()
   */
  start(prompt: string, options: AntigravityRunOptions = {}): string {
    const id = this.createSessionId()
    const cwd = options.cwd ?? this.options.cwd ?? (this.container as any).cwd
    const mergedMcpServers = {
      ...(this.options.mcpServers ?? {}),
      ...(options.mcpServers ?? {}),
    }
    const args = this.buildArgs(options, mergedMcpServers)

    const session: AntigravitySession = {
      id,
      status: 'running',
      prompt,
      turns: 0,
      messages: [],
      toolCalls: [],
    }

    const sessions = { ...this.state.current.sessions, [id]: session }
    const activeSessions = [...this.state.current.activeSessions, id]
    this.setState({ sessions, activeSessions })

    if (options.onEvent) this.sessionEventHandlers.set(id, options.onEvent)
    this.emit('session:start', { sessionId: id, prompt })

    const cleanupMcp = this.prepareMcpConfig(cwd, mergedMcpServers)
    const proc = this.container.feature('proc').spawn(this.agyPath, args, {
      cwd,
      stdout: 'pipe',
      stderr: 'pipe',
      stdin: this.buildStdinPayload(prompt, options),
      environment: { ...process.env },
    })

    this.updateSession(id, { process: proc })
    this.consumeStream(id, proc).finally(cleanupMcp)

    return id
  }

  private async consumeStream(sessionId: string, proc: any): Promise<void> {
    try {
      await this.readStream(sessionId, proc)
    } finally {
      this.sessionEventHandlers.delete(sessionId)
      this.stepTextBuffers.delete(sessionId)
    }
  }

  private async readStream(sessionId: string, proc: any): Promise<void> {
    if (!proc?.stdout || !proc?.stderr) {
      const error = 'Process streams are not available'
      this.updateSession(sessionId, { status: 'error', error })
      this.emit('session:error', { sessionId, error })
      this.removeActiveSession(sessionId)
      return
    }

    let buffer = ''
    let stderr = ''

    proc.stderr.on('data', (chunk: Buffer | string) => {
      stderr += Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk)
    })

    const stdoutDone = new Promise<void>((resolve, reject) => {
      proc.stdout.on('data', (chunk: Buffer | string) => {
        buffer += Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk)
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''

        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed) continue
          try {
            const event = JSON.parse(trimmed) as AntigravityEvent
            this.handleEvent(sessionId, event)
          } catch {
            this.emit('session:parse-error', { sessionId, line: trimmed })
          }
        }
      })

      proc.stdout.on('end', () => {
        if (buffer.trim()) {
          try {
            const event = JSON.parse(buffer.trim()) as AntigravityEvent
            this.handleEvent(sessionId, event)
          } catch {
            // ignore trailing partial data
          }
        }
        resolve()
      })

      proc.stdout.on('error', reject)
    })

    const exitDone = new Promise<number>((resolve) => {
      proc.on('close', (code: number | null) => resolve(code ?? 0))
      proc.on('error', () => resolve(1))
    })

    try {
      await stdoutDone
      const exitCode = await exitDone
      const current = this.state.current.sessions[sessionId]

      if (current && current.status === 'running') {
        if (exitCode !== 0) {
          const error = stderr.trim() || `agy process exited with code ${exitCode}`
          this.updateSession(sessionId, { status: 'error', error })
          this.emit('session:error', { sessionId, error, exitCode })
        } else {
          const fallbackText = current.messages
            .flatMap((m: AntigravityMessageEvent) => m.content.map((c) => c.text))
            .join('\n')
          this.updateSession(sessionId, { status: 'completed', result: fallbackText })
          this.emit('session:result', { sessionId, result: fallbackText, conversationId: current.conversationId })
        }
      }
    } catch (err: any) {
      this.updateSession(sessionId, { status: 'error', error: err.message })
      this.emit('session:error', { sessionId, error: err.message })
    } finally {
      this.removeActiveSession(sessionId)
    }
  }

  /**
   * Abort a running Antigravity session by killing its subprocess.
   *
   * @param {string} sessionId - The session ID to abort
   */
  abort(sessionId: string): void {
    const session = this.state.current.sessions[sessionId]
    if (!session || session.status !== 'running') return
    try {
      session.process?.kill()
    } catch {
      // process may already have exited
    }
    this.updateSession(sessionId, { status: 'error', error: 'Aborted by user' })
    this.removeActiveSession(sessionId)
    this.emit('session:abort', { sessionId })
  }

  /**
   * Get a session object by ID.
   *
   * @param {string} sessionId - The session ID
   * @returns {AntigravitySession | undefined}
   */
  getSession(sessionId: string): AntigravitySession | undefined {
    return this.state.current.sessions[sessionId]
  }

  /**
   * Wait for an active session (started via `start()`) to complete.
   *
   * @param {string} sessionId - The session ID to wait for
   * @returns {Promise<AntigravitySession>}
   */
  async waitForSession(sessionId: string): Promise<AntigravitySession> {
    const existing = this.getSession(sessionId)
    if (!existing) throw new Error(`Unknown antigravity session: ${sessionId}`)
    if (existing.status === 'completed' || existing.status === 'error') return existing

    return new Promise((resolve) => {
      const done = ({ sessionId: sid }: { sessionId: string }) => {
        if (sid !== sessionId) return
        this.off('session:result', done)
        this.off('session:error', done)
        this.off('session:abort', done)
        resolve(this.getSession(sessionId)!)
      }
      this.on('session:result', done)
      this.on('session:error', done)
      this.on('session:abort', done)
    })
  }
}

export default Antigravity
