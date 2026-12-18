import { Feature } from '../feature'
import { z } from 'zod'
import { FeatureStateSchema } from '../../schemas/base'
import OpenAI from 'openai'
import { lucaHome } from '../../setup/paths'
import { expandEnvIn } from '../../node/env-vars.js'
import { PROJECT_FILE } from '../../node/project-manifest.js'

declare module 'luca/feature' {
  interface AvailableFeatures {
    modelProviders: typeof ModelProviders
  }
}

export type ModelProviderApiMode =
  | 'openai-responses'
  | 'openai-chat-completions'
  | 'anthropic-messages'
  | 'claude-session'
  | 'openai-codex'
  | 'antigravity'
  | string

export type ModelProviderAuth = 'apiKey' | 'codex' | 'claudeSessionController' | 'antigravity' | 'none' | string

export interface ModelProviderProfile {
  id: string
  label?: string
  apiMode: ModelProviderApiMode
  auth: ModelProviderAuth
  baseURL?: string
  apiKey?: string
  apiKeyEnv?: string
  defaultModel?: string
  headers?: Record<string, string>
  providerOptions?: Record<string, any>
  capabilities?: Record<string, any>
}

export interface ModelProviderSummary {
  id: string
  label?: string
  apiMode: ModelProviderApiMode
  auth: ModelProviderAuth
  defaultModel?: string
  baseURL?: string
  hasApiKey: boolean
  apiKeyEnv?: string
  transportAvailable: boolean
}

export interface ModelProviderInlineInput {
  id?: string
  preset?: string
  baseURL: string
  model?: string
  apiKey?: string
  apiKeyEnv?: string
  headers?: Record<string, string>
  auth?: 'apiKey' | 'none'
  apiMode?: ModelProviderApiMode
}

export type ModelProviderInput = string | ModelProviderProfile | ModelProviderInlineInput

/** Options for `registerLocal` beyond the required baseURL and default model. */
export interface LocalProviderOptions {
  /** Human-friendly label. Defaults to the profile id. */
  label?: string
  /** API key value. When set (or apiKeyEnv is), auth defaults to 'apiKey'. */
  apiKey?: string
  /** Env var name to read the API key from at resolve() time. */
  apiKeyEnv?: string
  /** Extra request headers to send to the endpoint. */
  headers?: Record<string, string>
  /** Override the wire dialect. Defaults to 'openai-chat-completions'. */
  apiMode?: ModelProviderApiMode
  /** Force auth mode. Defaults to 'apiKey' when a key is supplied, else 'none'. */
  auth?: ModelProviderAuth
}

/** A YAML file that may contribute provider profiles. See `ModelProviders.configSources`. */
export interface ModelProviderConfigSource {
  /** Absolute path to the YAML file. Missing files are skipped silently. */
  path: string
  /**
   * Top-level key holding the providers map. When omitted the whole document is
   * the map, unless it has a `providers:` key, which is then used instead.
   */
  key?: string
}

/** Keys inside a `providers:` map that are not provider ids. */
// `default` names the provider assistants use when they name none.
const PROVIDER_CONFIG_RESERVED_KEYS = new Set(['hosts', 'default'])

/** apiMode assumed per `kind` when a config entry doesn't name one. */
const DEFAULT_API_MODE_BY_KIND: Record<string, ModelProviderApiMode> = {
  llm: 'openai-chat-completions',
  stt: 'openai-audio',
  tts: 'openai-audio',
}

/**
 * Ports commonly used by local OpenAI-compatible LLM servers, probed by
 * `discover()`. The hint is a human-readable guess at what usually listens there.
 */
export const KNOWN_LLM_PORTS: Array<{ port: number; hint: string }> = [
  { port: 1234, hint: 'LM Studio' },
  { port: 11434, hint: 'Ollama' },
  { port: 8080, hint: 'llama.cpp llama-server' },
  { port: 8000, hint: 'vLLM' },
  { port: 8143, hint: 'luca local llama-server' },
  { port: 8888, hint: 'OpenAI-compatible server' },
  { port: 5000, hint: 'text-generation-webui' },
  { port: 4891, hint: 'GPT4All' },
]

/** A live OpenAI-compatible LLM server found by `discover()`. */
export interface DiscoveredModelServer {
  /** OpenAI-compatible base URL, e.g. http://127.0.0.1:1234/v1 */
  baseURL: string
  /** Host or IP the server was reached at. */
  host: string
  port: number
  /** Where the host came from: the local machine or a tailscale peer. */
  source: 'localhost' | 'tailscale'
  /** Tailscale node hostname, when the host is a tailscale peer. */
  hostname?: string
  /** Best guess at which server usually listens on this port. */
  hint?: string
  /** Model ids reported by GET /v1/models. */
  models: string[]
  /** Round-trip time of the /v1/models probe. */
  latencyMs: number
  /** Provider profile id serving this baseURL — an existing profile that matched, or the one created by `register: true`. */
  profileId?: string
}

/**
 * A `model-providers.yml`-shaped document distilled from discovery results:
 * a `hosts:` map of named base URLs plus one shorthand `id: host/model` entry
 * per server. Feed it to `luca setup --providers` or write it yourself.
 */
export interface ModelProviderConfigSuggestion {
  /** Named base URLs, ready for the `hosts:` key of a config file. */
  hosts: Record<string, string>
  /**
   * Provider entries keyed by id. Normally a `host/model` shorthand string;
   * an object form is used when the model id itself contains a slash (a
   * llama-server gguf path, say), which the shorthand cannot express.
   */
  providers: Record<string, string | { host: string; model: string }>
}

export const ModelProvidersStateSchema = FeatureStateSchema.extend({
  discoveredServers: z.array(z.object({
    baseURL: z.string(),
    host: z.string(),
    port: z.number(),
    source: z.enum(['localhost', 'tailscale']),
    hostname: z.string().optional(),
    hint: z.string().optional(),
    models: z.array(z.string()),
    latencyMs: z.number(),
    profileId: z.string().optional(),
  })).default([]).describe('Servers from the most recently completed discovery'),
  discoveryKey: z.string().optional().describe('Scan options identifying the cached discovery'),
  discoveredAt: z.number().optional().describe('Time of the cached scan in milliseconds since epoch'),
  configuredProviderIds: z.array(z.string()).default([]).describe('Profile ids registered from YAML config files, in registration order'),
  loadedConfigSources: z.array(z.string()).default([]).describe('Config files that existed and were parsed on the last loadConfigFiles()'),
  configuredDefault: z.string().optional().describe('The `default:` provider id the config files name (a later file wins), if any'),
  configuredDefaultSource: z.string().optional().describe('The config file the configured default came from'),
})

export type ModelProvidersState = z.infer<typeof ModelProvidersStateSchema>

/** Options for `discover()`. */
export interface ModelProviderDiscoverOptions {
  /** Ports to probe on every host. Defaults to KNOWN_LLM_PORTS. */
  ports?: number[]
  /** Extra hosts to probe in addition to localhost (IPs or hostnames). */
  hosts?: string[]
  /** Probe localhost. Default true. */
  localhost?: boolean
  /** Look for online tailscale peers and probe them too. Default true; silently skipped when tailscale isn't installed or running. */
  tailscale?: boolean
  /** Per-probe timeout in milliseconds. Default 1500. */
  timeoutMs?: number
  /** Register each discovered server as a provider profile (via registerLocal) unless one with the same baseURL already exists. Default false. */
  register?: boolean
  /** Bypass cached results and scan again. Concurrent scans with the same options are shared. */
  refresh?: boolean
  /** Injectable fetch used for probes — for tests. Defaults to global fetch. */
  probe?: (url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<any> }>
}

export interface ModelProviderResolveOptions {
  provider?: ModelProviderInput
  model?: string
  providerOptions?: Record<string, any>
}

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant' | 'tool' | string
  content: any
  name?: string
  tool_call_id?: string
}

export interface ModelToolCall {
  id?: string
  name: string
  arguments: Record<string, any>
  /** The raw, unparsed arguments string from the model — preserved so callers can surface JSON parse errors themselves. */
  rawArguments?: string
}

export interface ModelTool {
  type?: 'function'
  function: {
    name: string
    description?: string
    parameters?: Record<string, any>
  }
}

/** Reasoning depth a request asks a thinking model for. Transports map it to their own knob (reasoning_effort, reasoning.effort, --effort, model_reasoning_effort) and clamp values the backend does not accept. */
export type ReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'

/** Fit an effort to the three levels the claude-code CLI accepts. */
export function clampEffortToClaudeCode(effort: ReasoningEffort): 'low' | 'medium' | 'high' {
  if (effort === 'minimal') return 'low'
  if (effort === 'xhigh') return 'high'
  return effort
}

/** Fit an effort to the levels the Antigravity CLI (`agy --effort`) accepts. */
export function clampEffortToAntigravity(effort: ReasoningEffort): 'low' | 'medium' | 'high' | 'xhigh' {
  if (effort === 'minimal') return 'low'
  return effort
}

export interface ModelRequest {
  model?: string
  /** How hard a thinking model should reason on this request. Omitted = the model's default. */
  reasoningEffort?: ReasoningEffort
  messages: ModelMessage[]
  /** Additional instructions for this request only; callers need not persist them as a message. */
  instructions?: string
  tools?: ModelTool[]
  temperature?: number
  maxTokens?: number
  topP?: number
  topK?: number
  frequencyPenalty?: number
  presencePenalty?: number
  stop?: string[]
  /** OpenAI structured-output config ({ name, schema, strict }) — mapped to response_format / text.format by transports that support it. */
  responseFormat?: { name: string; schema: Record<string, any>; strict: true }
  /** Abort signal forwarded to the underlying network request. */
  signal?: AbortSignal
  /** Extra HTTP headers for this one request (e.g. X-Luca-Source). Only the HTTP transports send them; CLI-backed transports (codex, claude-session) ignore them. */
  headers?: Record<string, string>
  /** When true, transports that support incremental streaming from the underlying API should stream (emitting chunk events per delta). */
  stream?: boolean
  /** Extra keys merged verbatim into the chat-completions request body — the escape hatch for server-specific params the schema doesn't model (e.g. llama-server/vLLM's `chat_template_kwargs`). Request-level keys win over `providerOptions.extraBody` from the provider profile. */
  extraBody?: Record<string, any>
  providerOptions?: Record<string, any>
}

export interface ModelResponse {
  content: string
  toolCalls?: ModelToolCall[]
  usage?: Record<string, any>
  finishReason?: string
  providerData?: Record<string, any>
}

export type ModelStreamEvent =
  | { type: 'chunk'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'toolCall'; toolCall: ModelToolCall }
  | { type: 'response'; response: ModelResponse }
  | { type: 'rawEvent'; event: any }
  /**
   * A tool a coding agent (claude-code, codex) ran in its own loop. The
   * conversation announces it as toolCall / toolResult / toolError and never
   * runs it: the agent already did.
   */
  | { type: 'agentTool'; phase: 'call' | 'result' | 'error'; id?: string; name: string; args?: any; result?: any }

export interface ModelTransport {
  apiMode: ModelProviderApiMode
  stream(request: ModelRequest, provider: ResolvedModelProvider): AsyncIterable<ModelStreamEvent>
}

export interface ResolvedModelProvider extends ModelProviderProfile {
  model: string
  transport: ModelTransport
}

const BUILTIN_PROFILES: ModelProviderProfile[] = [
  {
    id: 'local',
    label: 'Local llama-server',
    apiMode: 'openai-chat-completions',
    auth: 'none',
    baseURL: 'http://127.0.0.1:8143/v1',
    defaultModel: 'gemma-4-E2B-it-Q4_K_M',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    apiMode: 'openai-chat-completions',
    auth: 'apiKey',
    baseURL: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    defaultModel: 'gpt-5.4-mini',
  },
  {
    id: 'openai-responses',
    label: 'OpenAI Responses API',
    apiMode: 'openai-responses',
    auth: 'apiKey',
    baseURL: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    defaultModel: 'gpt-5.4-mini',
  },
  {
    id: 'openai-chat',
    label: 'OpenAI Chat Completions',
    apiMode: 'openai-chat-completions',
    auth: 'apiKey',
    baseURL: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    defaultModel: 'gpt-5.4-mini',
  },
  {
    id: 'openai-compatible',
    label: 'OpenAI-compatible endpoint',
    apiMode: 'openai-chat-completions',
    auth: 'apiKey',
    defaultModel: 'local-model',
  },
  {
    id: 'lmstudio',
    label: 'LM Studio',
    apiMode: 'openai-chat-completions',
    auth: 'none',
    baseURL: 'http://localhost:1234/v1',
    defaultModel: 'local-model',
  },
  {
    id: 'ollama',
    label: 'Ollama OpenAI-compatible endpoint',
    apiMode: 'openai-chat-completions',
    auth: 'none',
    baseURL: 'http://localhost:11434/v1',
    defaultModel: 'llama3.2',
  },
  {
    id: 'openai-codex',
    label: 'OpenAI Codex auth',
    apiMode: 'openai-codex',
    auth: 'codex',
    // A placeholder: codex picks its own model, which is the one a ChatGPT
    // subscription allows. A named model is passed as --model.
    defaultModel: 'codex',
  },
  {
    id: 'codex',
    label: 'OpenAI Codex auth',
    apiMode: 'openai-codex',
    auth: 'codex',
    // A placeholder: codex picks its own model, which is the one a ChatGPT
    // subscription allows. A named model is passed as --model.
    defaultModel: 'codex',
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    apiMode: 'anthropic-messages',
    auth: 'apiKey',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    defaultModel: 'claude-sonnet-4-5',
  },
  {
    id: 'claude-code',
    label: 'Claude Code interactive session',
    apiMode: 'claude-session',
    auth: 'claudeSessionController',
    defaultModel: 'claude-code',
  },
  {
    id: 'antigravity',
    label: 'Antigravity (Gemini)',
    apiMode: 'antigravity',
    auth: 'antigravity',
    defaultModel: 'gemini-4-neon',
  },
  {
    id: 'agy',
    label: 'Antigravity (Gemini)',
    apiMode: 'antigravity',
    auth: 'antigravity',
    defaultModel: 'gemini-4-neon',
  },
  {
    id: 'gemini',
    label: 'Antigravity (Gemini)',
    apiMode: 'antigravity',
    auth: 'antigravity',
    defaultModel: 'gemini-4-neon',
  },
]

const BUILTIN_PROFILE_IDS = new Set(BUILTIN_PROFILES.map(profile => profile.id))

function isPlainObject(value: any): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function cloneProfile(profile: ModelProviderProfile): ModelProviderProfile {
  return {
    ...profile,
    headers: profile.headers ? { ...profile.headers } : undefined,
    providerOptions: profile.providerOptions ? { ...profile.providerOptions } : undefined,
    capabilities: profile.capabilities ? { ...profile.capabilities } : undefined,
  }
}

/** Parse a tool-call arguments string, returning {} instead of throwing on malformed JSON. */
function safeParseArguments(raw: any): Record<string, any> {
  if (raw == null) return {}
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw || '{}')
  } catch {
    return {}
  }
}

/**
 * Returns the correct parameter name for limiting output tokens on OpenAI-style
 * chat completions. Newer OpenAI models require max_completion_tokens; local and
 * legacy models use max_tokens.
 */
export function resolveMaxTokensParam(model: string): 'max_tokens' | 'max_completion_tokens' {
  const needsCompletionTokens = ['gpt-4o', 'gpt-4.1', 'gpt-5', 'o1', 'o3', 'o4']
  return needsCompletionTokens.some((prefix) => model.startsWith(prefix)) ? 'max_completion_tokens' : 'max_tokens'
}

/** Convert user content (string or content parts) into a Responses API input message item. */
export function toResponsesUserMessage(content: string | any[]): OpenAI.Responses.ResponseInputItem.Message {
  if (typeof content === 'string') {
    return {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: content }],
    }
  }

  const parts = content.map((part: any) => {
    if (part.type === 'text') {
      return { type: 'input_text' as const, text: part.text }
    }
    if (part.type === 'input_audio') {
      return { type: 'input_audio' as const, data: part.data, format: part.format }
    }
    if (part.type === 'input_file') {
      return { type: 'input_file' as const, file_data: part.file_data, filename: part.filename }
    }

    return {
      type: 'input_image' as const,
      image_url: part.image_url?.url ?? part.image_url,
      detail: part.image_url?.detail || 'auto',
    }
  }) as OpenAI.Responses.ResponseInputMessageContentList

  return {
    type: 'message',
    role: 'user',
    content: parts,
  }
}

/**
 * Convert Chat Completions-style message history into Responses API input items.
 * System/developer messages are skipped (they travel via the instructions param),
 * and tool results are skipped since replayed assistant tool_calls won't have
 * matching server-side IDs.
 */
export function messagesToResponsesInput(messages: ModelMessage[]): OpenAI.Responses.ResponseInput {
  const input: OpenAI.Responses.ResponseInput = []

  for (const msg of messages) {
    if (msg.role === 'system' || msg.role === 'developer') continue

    if (msg.role === 'user') {
      if (typeof msg.content === 'string') {
        input.push({
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: msg.content }],
        })
      } else if (Array.isArray(msg.content)) {
        input.push(toResponsesUserMessage(msg.content))
      }
      continue
    }

    if (msg.role === 'assistant') {
      const content = typeof msg.content === 'string' ? msg.content : (msg.content || []).map((p: any) => p.text || '').join('')
      if (content) {
        input.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: content, annotations: [] }],
          id: `msg_replay-${input.length}`,
          status: 'completed',
        } as any)
      }
      continue
    }
  }

  return input
}

/** Extract system/developer message text to use as Responses API instructions. */
function responsesInstructionsFrom(messages: ModelMessage[]): string | undefined {
  for (const message of messages) {
    if ((message.role === 'system' || message.role === 'developer') && typeof message.content === 'string') {
      return message.content
    }
  }
  return undefined
}

function combineInstructions(...values: Array<string | undefined>): string | undefined {
  const combined = values.map(value => value?.trim()).filter(Boolean).join('\n\n')
  return combined || undefined
}

function withRequestInstructions(messages: ModelMessage[], instructions?: string): ModelMessage[] {
  const trimmed = instructions?.trim()
  if (!trimmed) return messages

  const userIndex = messages.findLastIndex(message => message.role === 'user')
  if (userIndex >= 0) {
    return messages.map((message, index) => {
      if (index !== userIndex) return message
      const suffix = `\n\nInstructions for this request only:\n${trimmed}`
      if (typeof message.content === 'string') {
        return { ...message, content: `${message.content}${suffix}` }
      }
      if (Array.isArray(message.content)) {
        return {
          ...message,
          content: [...message.content, { type: 'text', text: suffix.trimStart() }],
        }
      }
      return message
    })
  }

  const insertionIndex = messages.findIndex(message => message.role !== 'system' && message.role !== 'developer')
  const index = insertionIndex < 0 ? messages.length : insertionIndex
  return [
    ...messages.slice(0, index),
    { role: 'system', content: trimmed },
    ...messages.slice(index),
  ]
}

/** Per-request options for the OpenAI SDK: the abort signal plus any request headers. */
function httpRequestOptions(request: ModelRequest): { signal?: AbortSignal; headers?: Record<string, string> } | undefined {
  const options: { signal?: AbortSignal; headers?: Record<string, string> } = {}
  if (request.signal) options.signal = request.signal
  if (request.headers && Object.keys(request.headers).length) options.headers = request.headers
  return Object.keys(options).length ? options : undefined
}

function abortError(): Error {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

async function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) throw abortError()
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/**
 * Incremental `<think>…</think>` segmenter for models whose chat template
 * leaves reasoning inline in the content stream (qwen3, DeepSeek-R1 via
 * llama-server without --reasoning-format, etc.).
 *
 * Feed it content deltas; it routes text inside the tags to `reasoning` and
 * everything else to `content`, holding back a partial tag split across chunk
 * boundaries until the next delta resolves it. An opening tag only counts
 * while the turn has produced nothing but whitespace — a literal `<think>`
 * mentioned mid-answer stays in the content.
 */
export class ThinkTagSplitter {
  private inside = false
  private pending = ''
  private sawContent = false

  push(text: string): { content: string; reasoning: string } {
    this.pending += text
    let content = ''
    let reasoning = ''

    while (true) {
      if (!this.inside && this.sawContent) {
        // Past the point where an opening tag is plausible — pass through.
        content += this.pending
        this.pending = ''
        break
      }
      const tag = this.inside ? '</think>' : '<think>'
      const idx = this.pending.indexOf(tag)
      if (idx === -1) {
        const keep = partialTagSuffix(this.pending, tag)
        const emit = this.pending.slice(0, this.pending.length - keep)
        if (this.inside) reasoning += emit
        else {
          content += emit
          if (emit.trim()) this.sawContent = true
        }
        this.pending = this.pending.slice(this.pending.length - keep)
        break
      }
      const emit = this.pending.slice(0, idx)
      if (this.inside) reasoning += emit
      else {
        content += emit
        if (emit.trim()) this.sawContent = true
      }
      this.pending = this.pending.slice(idx + tag.length)
      if (!this.inside && this.sawContent) {
        // The tag opened after real content — it was literal text, put it back.
        content += tag
      } else {
        this.inside = !this.inside
      }
    }

    return { content, reasoning }
  }

  /** Emit whatever is still held back (call once, at stream end). */
  flush(): { content: string; reasoning: string } {
    const emit = this.pending
    this.pending = ''
    return this.inside ? { content: '', reasoning: emit } : { content: emit, reasoning: '' }
  }
}

/** Length of the longest suffix of `s` that is a proper prefix of `tag`. */
function partialTagSuffix(s: string, tag: string): number {
  const max = Math.min(s.length, tag.length - 1)
  for (let len = max; len > 0; len--) {
    if (tag.startsWith(s.slice(s.length - len))) return len
  }
  return 0
}

class NotImplementedTransport implements ModelTransport {
  constructor(public apiMode: ModelProviderApiMode) {}
  async *stream(): AsyncIterable<ModelStreamEvent> {
    throw new Error(`No model transport is registered for api mode: ${this.apiMode}`)
  }
}

export class OpenAIChatCompletionsTransport implements ModelTransport {
  apiMode = 'openai-chat-completions'

  private resolveClient(request: ModelRequest, provider: ResolvedModelProvider): OpenAI {
    const providerOptions = { ...(provider.providerOptions ?? {}), ...(request.providerOptions ?? {}) }
    const injected = providerOptions.client ?? providerOptions.clientFactory?.()
    if (injected) return injected

    if (!provider.baseURL) throw new Error(`Provider ${provider.id} requires baseURL for chat completions`)
    if (provider.auth !== 'none' && !provider.apiKey) throw new Error(`Provider ${provider.id} requires an API key`)

    return new OpenAI({
      apiKey: provider.apiKey ?? 'not-needed',
      baseURL: provider.baseURL,
      defaultHeaders: provider.headers,
    })
  }

  private buildParams(request: ModelRequest, provider: ResolvedModelProvider): Record<string, any> {
    const providerOptions = { ...(provider.providerOptions ?? {}), ...(request.providerOptions ?? {}) }
    const model = request.model ?? provider.model
    const maxTokensParam = providerOptions.maxTokensParam ?? resolveMaxTokensParam(model)

    return {
      model,
      messages: withRequestInstructions(request.messages, request.instructions),
      tools: request.tools?.length ? request.tools : undefined,
      ...(request.tools?.length ? { tool_choice: 'auto' } : {}),
      temperature: request.temperature,
      ...(request.maxTokens != null ? { [maxTokensParam]: request.maxTokens } : {}),
      ...(request.topP != null ? { top_p: request.topP } : {}),
      ...(request.topK != null ? { top_k: request.topK } : {}),
      ...(request.frequencyPenalty != null ? { frequency_penalty: request.frequencyPenalty } : {}),
      ...(request.presencePenalty != null ? { presence_penalty: request.presencePenalty } : {}),
      ...(request.stop ? { stop: request.stop } : {}),
      ...(request.reasoningEffort ? { reasoning_effort: request.reasoningEffort } : {}),
      ...(request.responseFormat ? { response_format: { type: 'json_schema', json_schema: request.responseFormat } } : {}),
      ...(request.stream && providerOptions.includeUsage !== false ? { stream_options: { include_usage: true } } : {}),
      // Escape hatch for params the schema doesn't model (chat_template_kwargs, …).
      // Profile-level extraBody applies to every request; request-level wins per key.
      ...(providerOptions.extraBody ?? {}),
      ...(request.extraBody ?? {}),
    }
  }

  async *stream(request: ModelRequest, provider: ResolvedModelProvider): AsyncIterable<ModelStreamEvent> {
    const client = this.resolveClient(request, provider)
    const params = this.buildParams(request, provider)
    const requestOptions = httpRequestOptions(request)

    if (request.stream) {
      yield* this.streamCompletion(client, params, requestOptions)
      return
    }

    const json = await client.chat.completions.create({ ...params, stream: false } as any, requestOptions) as any
    yield { type: 'rawEvent', event: json }
    const choice = json.choices?.[0]
    const message = choice?.message ?? {}
    // llama-server/vLLM/DeepSeek surface reasoning as reasoning_content;
    // OpenRouter as reasoning; some templates leave it inline in <think> tags
    const messageReasoning = message.reasoning_content ?? message.reasoning
    if (typeof messageReasoning === 'string' && messageReasoning) {
      yield { type: 'reasoning', text: messageReasoning }
    }
    let content = typeof message.content === 'string' ? message.content : ''
    if (content) {
      const splitter = new ThinkTagSplitter()
      const split = splitter.push(content)
      const tail = splitter.flush()
      const inlineReasoning = split.reasoning + tail.reasoning
      if (inlineReasoning) yield { type: 'reasoning', text: inlineReasoning }
      content = split.content + tail.content
    }
    if (content) yield { type: 'chunk', text: content }
    yield {
      type: 'response',
      response: {
        content,
        toolCalls: (message.tool_calls ?? []).map((call: any) => ({
          id: call.id,
          name: call.function?.name,
          arguments: safeParseArguments(call.function?.arguments),
          rawArguments: typeof call.function?.arguments === 'string' ? call.function.arguments : JSON.stringify(call.function?.arguments ?? {}),
        })).filter((call: ModelToolCall) => !!call.name),
        usage: json.usage,
        finishReason: choice?.finish_reason,
        providerData: { id: json.id, model: json.model },
      },
    }
  }

  private async *streamCompletion(client: OpenAI, params: Record<string, any>, requestOptions?: { signal?: AbortSignal; headers?: Record<string, string> }): AsyncIterable<ModelStreamEvent> {
    const stream = await client.chat.completions.create({ ...params, stream: true } as any, requestOptions) as any

    let content = ''
    let finishReason: string | undefined
    let usage: Record<string, any> | undefined
    let responseId: string | undefined
    let responseModel: string | undefined
    const toolCalls: Array<{ id: string; function: { name: string; arguments: string } }> = []

    const splitter = new ThinkTagSplitter()

    for await (const chunk of stream) {
      yield { type: 'rawEvent', event: chunk }

      const choice = chunk.choices?.[0]
      const delta = choice?.delta

      // Structured reasoning deltas (llama-server/vLLM: reasoning_content,
      // OpenRouter: reasoning) stream separately from content
      const reasoningDelta = (delta as any)?.reasoning_content ?? (delta as any)?.reasoning
      if (typeof reasoningDelta === 'string' && reasoningDelta) {
        yield { type: 'reasoning', text: reasoningDelta }
      }

      if (delta?.content) {
        // Inline <think> tags (template-dependent) are segmented out so
        // reasoning never lands in the visible content or message history
        const split = splitter.push(delta.content)
        if (split.reasoning) yield { type: 'reasoning', text: split.reasoning }
        if (split.content) {
          content += split.content
          yield { type: 'chunk', text: split.content }
        }
      }

      if (delta?.tool_calls) {
        for (const tc of delta.tool_calls) {
          if (!toolCalls[tc.index]) {
            toolCalls[tc.index] = { id: tc.id || '', function: { name: '', arguments: '' } }
          }
          if (tc.id) toolCalls[tc.index]!.id = tc.id
          if (tc.function?.name) toolCalls[tc.index]!.function.name += tc.function.name
          if (tc.function?.arguments) toolCalls[tc.index]!.function.arguments += tc.function.arguments
        }
      }

      if (choice?.finish_reason) finishReason = choice.finish_reason
      if (chunk.id) responseId = chunk.id
      if (chunk.model) responseModel = chunk.model

      if (chunk.usage) {
        usage = {
          prompt_tokens: (usage?.prompt_tokens ?? 0) + (chunk.usage.prompt_tokens || 0),
          completion_tokens: (usage?.completion_tokens ?? 0) + (chunk.usage.completion_tokens || 0),
          total_tokens: (usage?.total_tokens ?? 0) + (chunk.usage.total_tokens || 0),
          prompt_tokens_details: {
            cached_tokens: (usage?.prompt_tokens_details?.cached_tokens ?? 0) + (chunk.usage.prompt_tokens_details?.cached_tokens || 0),
          },
          completion_tokens_details: {
            reasoning_tokens: (usage?.completion_tokens_details?.reasoning_tokens ?? 0) + (chunk.usage.completion_tokens_details?.reasoning_tokens || 0),
          },
        }
      }
    }

    const tail = splitter.flush()
    if (tail.reasoning) yield { type: 'reasoning', text: tail.reasoning }
    if (tail.content) {
      content += tail.content
      yield { type: 'chunk', text: tail.content }
    }

    yield {
      type: 'response',
      response: {
        content,
        toolCalls: toolCalls
          .filter(call => !!call?.function?.name)
          .map(call => ({
            id: call.id,
            name: call.function.name,
            arguments: safeParseArguments(call.function.arguments),
            rawArguments: call.function.arguments || '{}',
          })),
        usage,
        finishReason,
        providerData: { id: responseId, model: responseModel },
      },
    }
  }
}

export class OpenAIResponsesTransport implements ModelTransport {
  apiMode = 'openai-responses'

  private resolveClient(providerOptions: Record<string, any>, provider: ResolvedModelProvider): OpenAI {
    const injected = providerOptions.client ?? providerOptions.clientFactory?.()
    if (injected) return injected
    if (provider.auth !== 'none' && !provider.apiKey) throw new Error(`Provider ${provider.id} requires an API key`)

    return new OpenAI({
      apiKey: provider.apiKey ?? 'not-needed',
      baseURL: provider.baseURL ?? 'https://api.openai.com/v1',
      defaultHeaders: provider.headers,
    })
  }

  /**
   * Build the Responses API tools array: local function tools from the request
   * (strict mode, additionalProperties: false) plus remote MCP servers from
   * providerOptions.mcpServers keyed by server label.
   */
  private buildTools(request: ModelRequest, providerOptions: Record<string, any>): OpenAI.Responses.Tool[] {
    const functionTools = (request.tools ?? []).map(tool => ({
      type: 'function' as const,
      name: tool.function.name,
      description: tool.function.description,
      parameters: { ...(tool.function.parameters ?? { type: 'object', properties: {} }), additionalProperties: false },
      strict: true,
    }))

    const mcpTools = Object.entries((providerOptions.mcpServers ?? {}) as Record<string, any>)
      .filter(([, server]) => !!server?.url)
      .map(([serverLabel, server]) => ({
        type: 'mcp' as const,
        server_label: serverLabel,
        server_url: server.url,
        ...(server.headers ? { headers: server.headers } : {}),
        ...(server.allowedTools ? { allowed_tools: server.allowedTools } : {}),
        ...(server.requireApproval ? { require_approval: server.requireApproval } : {}),
      }))

    return [...functionTools, ...mcpTools] as OpenAI.Responses.Tool[]
  }

  async *stream(request: ModelRequest, provider: ResolvedModelProvider): AsyncIterable<ModelStreamEvent> {
    const providerOptions = { ...(provider.providerOptions ?? {}), ...(request.providerOptions ?? {}) }
    const client = this.resolveClient(providerOptions, provider)

    const tools = this.buildTools(request, providerOptions)
    const instructions = combineInstructions(
      providerOptions.instructions ?? responsesInstructionsFrom(request.messages),
      request.instructions,
    )
    const input: OpenAI.Responses.ResponseInput = providerOptions.input ?? messagesToResponsesInput(request.messages)
    const previousResponseId = providerOptions.previousResponseId ?? providerOptions.previousProviderData?.responseId

    const stream: AsyncIterable<any> = await (client.responses.create as any)({
      model: (request.model ?? provider.model) as OpenAI.Responses.ResponseCreateParams['model'],
      input,
      stream: true,
      previous_response_id: previousResponseId,
      ...(tools.length ? { tools, tool_choice: 'auto' as const, parallel_tool_calls: true } : {}),
      ...(instructions ? { instructions } : {}),
      ...(request.maxTokens != null ? { max_output_tokens: request.maxTokens } : {}),
      ...(request.temperature != null ? { temperature: request.temperature } : {}),
      ...(request.topP != null ? { top_p: request.topP } : {}),
      ...(request.topK != null ? { top_k: request.topK } : {}),
      ...(request.frequencyPenalty != null ? { frequency_penalty: request.frequencyPenalty } : {}),
      ...(request.presencePenalty != null ? { presence_penalty: request.presencePenalty } : {}),
      ...(request.stop ? { stop: request.stop } : {}),
      ...(request.reasoningEffort ? { reasoning: { effort: request.reasoningEffort } } : {}),
      ...(request.responseFormat ? { text: { format: { type: 'json_schema' as const, ...request.responseFormat } } } : {}),
    }, httpRequestOptions(request))

    let content = ''
    let finalResponse: OpenAI.Responses.Response | undefined

    for await (const event of stream) {
      yield { type: 'rawEvent', event }

      if (event.type === 'response.output_text.delta') {
        const delta = event.delta || ''
        content += delta
        yield { type: 'chunk', text: delta }
      }

      // OpenAI never returns raw chain-of-thought — these are the reasoning
      // summaries (requested via reasoning.summary on o-series/gpt-5 models)
      if (event.type === 'response.reasoning_summary_text.delta' || event.type === 'response.reasoning_text.delta') {
        if (event.delta) yield { type: 'reasoning', text: event.delta }
      }

      if (event.type === 'response.completed') {
        finalResponse = event.response
      }
    }

    if (!finalResponse) {
      throw new Error('Responses stream ended without a completed response')
    }

    const functionCalls = (finalResponse.output || []).filter((item) => item.type === 'function_call') as OpenAI.Responses.ResponseFunctionToolCall[]

    yield {
      type: 'response',
      response: {
        content: content || finalResponse.output_text || '',
        toolCalls: functionCalls.map(call => ({
          id: call.call_id,
          name: call.name,
          arguments: safeParseArguments(call.arguments),
          rawArguments: call.arguments || '{}',
        })),
        usage: finalResponse.usage as Record<string, any> | undefined,
        finishReason: finalResponse.status,
        providerData: { responseId: finalResponse.id, response: finalResponse },
      },
    }
  }
}

/**
 * The MCP servers a coding-agent session gets: `providerOptions.mcpServers`,
 * plus `luca mcp --assistant <name>` when `providerOptions.assistant` names
 * one, so the agent can call the assistant's own tools. Pure.
 */
export function agentMcpServers(providerOptions: Record<string, any>): Record<string, any> {
  const servers: Record<string, any> = { ...(providerOptions.mcpServers ?? {}) }
  const name = assistantMcpServerName(providerOptions)
  if (name) {
    const mcpArgs = ['mcp', '--assistant', providerOptions.assistant, '--transport', 'stdio']
    if (providerOptions.askOnly) mcpArgs.push('--ask-only')
    const filters = providerOptions.assistantToolFilters ?? {}
    for (const pattern of filters.allowTools ?? []) mcpArgs.push('--allow-tool', pattern)
    for (const pattern of filters.forbidTools ?? []) mcpArgs.push('--forbid-tool', pattern)
    for (const toolName of filters.toolNames ?? []) mcpArgs.push('--tool-name', toolName)
    servers[name] = { command: providerOptions.lucaBin ?? 'luca', args: mcpArgs }
  }
  return servers
}

/** The name of the assistant's own luca MCP server, or undefined when no assistant is set. Pure. */
export function assistantMcpServerName(providerOptions: Record<string, any>): string | undefined {
  const assistant = providerOptions.assistant
  if (typeof assistant !== 'string' || assistant.length === 0) return undefined
  return providerOptions.mcpServerName ?? `luca-${assistant}`
}

/**
 * MCP servers as codex `-c` config entries (`mcp_servers.<name>.command`, …).
 * A stdio server is `{command, args, env}`; an HTTP one `{url, headers}`. Pure.
 */
/** The `--model` for codex: none for the `codex` placeholder, so codex uses its own default. Pure. */
export function codexModel(model: string | undefined): string | undefined {
  return model && model !== 'codex' ? model : undefined
}

export function codexMcpConfig(servers: Record<string, any>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [name, server] of Object.entries(servers)) {
    if (!server || typeof server !== 'object') continue
    const key = `mcp_servers.${name}`
    if (typeof server.url === 'string') {
      out[`${key}.url`] = server.url
      for (const [header, value] of Object.entries(server.headers ?? {})) out[`${key}.http_headers.${header}`] = String(value)
    } else if (typeof server.command === 'string') {
      out[`${key}.command`] = server.command
      if (Array.isArray(server.args)) out[`${key}.args`] = server.args.map(String)
      for (const [envName, value] of Object.entries(server.env ?? {})) out[`${key}.env.${envName}`] = String(value)
    }
  }
  return out
}

export interface ClaudeSessionTransportOptions {
  /** Inject a claudeCode-like backend (with a `run()` method) — used by tests. */
  claudeCode?: { run: (prompt: string, options?: any) => Promise<any> }
}

/** Events pushed from a callback while a run goes, read as an async stream. */
class LiveEvents {
  private queue: ModelStreamEvent[] = []
  private wake: (() => void) | undefined
  private ended = false

  push(event: ModelStreamEvent) {
    this.queue.push(event)
    this.wake?.()
  }

  end() {
    this.ended = true
    this.wake?.()
  }

  async *drain(): AsyncIterable<ModelStreamEvent> {
    while (true) {
      while (this.queue.length) yield this.queue.shift()!
      if (this.ended) return
      await new Promise<void>((resolve) => { this.wake = resolve })
      this.wake = undefined
    }
  }
}

/** A claude tool_result's content (a string, or text and image blocks) as text. Pure. */
export function toolResultText(content: any): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content)
  return content.map((part: any) => typeof part === 'string' ? part : part?.type === 'text' ? String(part.text ?? '') : `[${part?.type ?? 'content'}]`).join('\n')
}

/**
 * One `codex exec --json` event as stream events: a message is a chunk,
 * reasoning is reasoning, and each thing codex ran itself (a command, an MCP
 * tool, a file change, a web search) is an agentTool call and its result.
 * `afterText` is true once a message went out, so the next one starts a new
 * paragraph. Pure.
 */
export function codexStreamEvents(event: any, afterText = false): ModelStreamEvent[] {
  const item = event?.item
  if (!item || (event.type !== 'item.started' && event.type !== 'item.completed')) return []
  const done = event.type === 'item.completed'
  const call = (name: string, args: any): ModelStreamEvent => ({ type: 'agentTool', phase: 'call', id: item.id, name, args })
  const end = (name: string, failed: boolean, result: any): ModelStreamEvent => ({ type: 'agentTool', phase: failed ? 'error' : 'result', id: item.id, name, result })
  switch (item.type) {
    case 'agent_message':
      return done && item.text ? [{ type: 'chunk', text: (afterText ? '\n\n' : '') + item.text.trimEnd() }] : []
    case 'reasoning':
      return done && item.text ? [{ type: 'reasoning', text: `${item.text}\n\n` }] : []
    case 'command_execution': {
      if (!done) return [call('shell', { command: item.command ?? '' })]
      const failed = item.status === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0)
      return [end('shell', failed, item.aggregated_output || `exit ${item.exit_code ?? '?'}`)]
    }
    case 'mcp_tool_call': {
      const name = `mcp__${item.server}__${item.tool}`
      if (!done) return [call(name, item.arguments ?? {})]
      const failed = item.status === 'failed' || !!item.error
      return [end(name, failed, failed ? (item.error?.message ?? item.error ?? 'failed') : toolResultText(item.result?.content ?? item.result))]
    }
    // These two arrive once, when they are over.
    case 'file_change':
      return done ? [call('apply_patch', { changes: item.changes ?? [] }), end('apply_patch', item.status === 'failed', item.status ?? 'completed')] : []
    case 'web_search':
      return done ? [call('web_search', { query: item.query ?? '' }), end('web_search', false, 'done')] : []
    default:
      return []
  }
}

export class OpenAICodexTransport implements ModelTransport {
  apiMode = 'openai-codex'

  constructor(private container: any) {}

  async *stream(request: ModelRequest, provider: ResolvedModelProvider): AsyncIterable<ModelStreamEvent> {
    const codex = this.container.feature('openaiCodex') as any
    const providerOptions = { ...(provider.providerOptions ?? {}), ...(request.providerOptions ?? {}) }
    const previousThreadId = providerOptions.previousProviderData?.codexThreadId
    const systemText = this.systemInstructions(request.messages)
    const developerInstructions = combineInstructions(
      previousThreadId ? undefined : systemText,
      request.instructions,
    )
    const prompt = previousThreadId
      ? this.lastUserMessage(request.messages)
      : this.promptFromMessages(request.messages)
    const config = {
      // The assistant's own tools (and any extra servers) as codex MCP servers.
      ...codexMcpConfig(agentMcpServers(providerOptions)),
      ...(providerOptions.config ?? {}),
      ...(request.reasoningEffort ? { model_reasoning_effort: request.reasoningEffort } : {}),
      ...(developerInstructions ? { developer_instructions: developerInstructions } : {}),
    }
    // run() only resolves when codex's whole loop is done, which can take
    // minutes. Its onEvent hook hands us each CLI event as it lands, so the
    // messages, reasoning and tool runs are yielded while the run still goes.
    const live = new LiveEvents()
    let streamedText = false
    const onEvent = (event: any) => {
      for (const out of codexStreamEvents(event, streamedText)) {
        if (out.type === 'chunk') streamedText = true
        live.push(out)
      }
    }
    let result: any
    let failure: unknown
    const runPromise = withAbort<any>(codex.run(prompt, {
      // An assistant's project folder need not be a git repository codex trusts.
      skipGitRepoCheck: true,
      ...providerOptions,
      previousProviderData: undefined,
      config: Object.keys(config).length ? config : undefined,
      model: codexModel(request.model ?? provider.model),
      ...(previousThreadId ? { resumeSessionId: previousThreadId } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
      onEvent,
    }), request.signal).then(
      (value) => { result = value },
      (err) => { failure = err },
    ).finally(() => live.end())
    yield* live.drain()
    await runPromise
    if (failure) throw failure
    const content = typeof result === 'string' ? result : (result?.result ?? result?.content ?? '')
    const status = typeof result === 'object' ? result?.status : undefined
    if (status === 'error') {
      const errorPayload = typeof result === 'object' ? (result?.error ?? result?.messages ?? result) : result
      throw new Error(`codex session failed: ${typeof errorPayload === 'string' ? errorPayload : JSON.stringify(errorPayload)}`)
    }
    const threadId = typeof result === 'object' ? result?.threadId : undefined
    // Backends that never streamed (test fakes) still deliver whole.
    if (content && !streamedText) yield { type: 'chunk', text: content }
    yield {
      type: 'response',
      response: {
        content,
        toolCalls: [],
        usage: typeof result === 'object' ? result?.usage : undefined,
        providerData: {
          ...(threadId ? { codexThreadId: threadId } : {}),
        },
      },
    }
  }

  private systemInstructions(messages: ModelMessage[]): string {
    return messages
      .filter(message => message.role === 'system' || message.role === 'developer')
      .map(message => this.contentToText(message.content))
      .filter(Boolean)
      .join('\n\n')
  }

  private promptFromMessages(messages: ModelMessage[]): string {
    return messages
      .filter(message => message.role !== 'assistant' && message.role !== 'tool' && message.role !== 'system' && message.role !== 'developer')
      .map(message => this.contentToText(message.content))
      .filter(Boolean)
      .join('\n\n')
  }

  private lastUserMessage(messages: ModelMessage[]): string {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m && m.role === 'user') return this.contentToText(m.content)
    }
    return ''
  }

  private contentToText(content: any): string {
    if (typeof content === 'string') return content
    if (Array.isArray(content)) return content.map(part => typeof part === 'string' ? part : part.text ?? part.content ?? '').filter(Boolean).join('\n')
    return String(content ?? '')
  }
}

export class ClaudeSessionTransport implements ModelTransport {
  apiMode = 'claude-session'

  constructor(private container: any, private options: ClaudeSessionTransportOptions = {}) {}

  /**
   * Drive the claude-code backend headlessly via `claudeCode.run()` (which runs
   * `claude -p --output-format stream-json`). Claude runs its own agentic loop
   * with its own tools/MCP, so it returns a final text answer — no tool calls
   * are surfaced to the conversation loop. Multi-turn continuity is handled by
   * resuming claude's own session id, captured as providerData.
   */
  async *stream(request: ModelRequest, provider: ResolvedModelProvider): AsyncIterable<ModelStreamEvent> {
    const providerOptions = { ...(provider.providerOptions ?? {}), ...(request.providerOptions ?? {}) }
    const claudeCode = this.options.claudeCode ?? (this.container.feature('claudeCode') as any)

    const prompt = this.promptFromMessages(request.messages)
    const previousSessionId = providerOptions.previousProviderData?.claudeSessionId
    const systemText = this.systemInstructions(request.messages)
    const appendSystemPrompt = combineInstructions(
      previousSessionId ? undefined : systemText,
      request.instructions,
    )
    const mcpServers = this.resolveMcpServers(providerOptions)
    const allowedTools = this.resolveAllowedTools(providerOptions, claudeCode)

    // provider.defaultModel is the 'claude-code' placeholder — don't pass that
    // as --model. Only forward a real model name when one was explicitly set.
    const requestedModel = request.model ?? provider.model
    const model = requestedModel && requestedModel !== 'claude-code' ? requestedModel : undefined

    const runOptions: Record<string, any> = {
      cwd: providerOptions.cwd ?? this.container.cwd ?? process.cwd(),
      ...(model ? { model } : {}),
      // The system prompt only needs to go over on the first turn; resuming a
      // session carries it (and the history) server-side.
      ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
      ...(Object.keys(mcpServers).length ? { mcpServers } : {}),
      ...(previousSessionId ? { resumeSessionId: previousSessionId } : {}),
      ...(providerOptions.permissionMode ? { permissionMode: providerOptions.permissionMode } : {}),
      ...(allowedTools ? { allowedTools } : {}),
      ...(request.reasoningEffort ? { effort: clampEffortToClaudeCode(request.reasoningEffort) } : {}),
      ...(providerOptions.runOptions ?? {}),
    }

    // run() only resolves when claude's whole agentic loop is done, which can
    // take minutes. Its onEvent hook hands us each CLI event as it lands, so we
    // queue the text deltas and yield them while the run is still going.
    const live = new LiveEvents()
    const push = (event: ModelStreamEvent) => live.push(event)
    // tool_use id -> name: a tool_result names only the id.
    const toolNames = new Map<string, string>()
    let streamedText = false
    const onEvent = (event: any) => {
      // Subagent output carries a parent_tool_use_id. Keep it out of the reply.
      if (event?.parent_tool_use_id) return
      if (event?.type === 'stream_event') {
        const inner = event.event
        // Each assistant message in claude's loop opens a new text block.
        // Separate them so "Let me check." and the answer don't run together.
        if (inner?.type === 'content_block_start' && inner.content_block?.type === 'text' && streamedText) {
          push({ type: 'chunk', text: '\n\n' })
        } else if (inner?.type === 'content_block_delta' && inner.delta?.type === 'text_delta' && inner.delta.text) {
          streamedText = true
          push({ type: 'chunk', text: inner.delta.text })
        } else if (inner?.type === 'content_block_delta' && inner.delta?.type === 'thinking_delta' && inner.delta.thinking) {
          push({ type: 'reasoning', text: inner.delta.thinking })
        }
      } else if (event?.type === 'assistant') {
        // Claude runs these tools itself. A toolCall event would make the
        // conversation loop run them again, so they go out as agentTool.
        for (const block of event.message?.content ?? []) {
          if (block?.type === 'tool_use') {
            toolNames.set(block.id, block.name)
            push({ type: 'rawEvent', event: { type: 'claude.tool_use', id: block.id, name: block.name, input: block.input } })
            push({ type: 'agentTool', phase: 'call', id: block.id, name: block.name, args: block.input ?? {} })
          }
        }
      } else if (event?.type === 'user') {
        const content = event.message?.content
        for (const block of Array.isArray(content) ? content : []) {
          if (block?.type !== 'tool_result') continue
          const name = toolNames.get(block.tool_use_id)
          if (!name) continue
          toolNames.delete(block.tool_use_id)
          push({ type: 'agentTool', phase: block.is_error ? 'error' : 'result', id: block.tool_use_id, name, result: toolResultText(block.content) })
        }
      }
    }

    let session: any
    let failure: unknown
    const runPromise = withAbort<any>(claudeCode.run(prompt, {
      ...runOptions,
      streaming: true,
      onEvent,
      ...(request.signal ? { signal: request.signal } : {}),
    }), request.signal).then(
      (value) => { session = value },
      (err) => { failure = err },
    ).finally(() => live.end())

    yield* live.drain()
    await runPromise
    if (failure) throw failure

    if (session?.status === 'error') {
      throw new Error(`claude session failed: ${session.error ?? session.result ?? 'unknown error'}`)
    }

    const content = typeof session?.result === 'string' ? session.result : ''
    // Backends that never streamed (older CLI, test fakes) still deliver whole.
    if (content && !streamedText) yield { type: 'chunk', text: content }
    yield {
      type: 'response',
      response: {
        content,
        toolCalls: [],
        usage: { costUsd: session?.costUsd, turns: session?.turns },
        providerData: { claudeSessionId: session?.sessionId },
      },
    }
  }

  /**
   * Build the MCP servers map for the claude run. When providerOptions.assistant
   * is a name, register a `luca mcp --assistant <name>` stdio server so the
   * spawned Claude can call back into luca for tool execution. Honors
   * `mcpServers` (extra servers), `lucaBin`, `askOnly`, and `mcpServerName`.
   */
  private resolveMcpServers(providerOptions: Record<string, any>): Record<string, any> {
    return agentMcpServers(providerOptions)
  }

  /**
   * Build the allowed-tools list for the claude run. A headless session refuses
   * every MCP tool that is not allowed, so the assistant's own server is always
   * granted: those are the tools the assistant declares, and its allow/forbid
   * filters already limit what the server exposes. The grant is added to the
   * caller's list, or to the claudeCode feature default that an explicit list
   * would otherwise replace.
   */
  private resolveAllowedTools(providerOptions: Record<string, any>, claudeCode: any): string[] | undefined {
    // Every server the caller passed is granted too: passing one is the ask to use it.
    const granted = Object.keys(agentMcpServers(providerOptions)).map((name) => `mcp__${name}`)
    if (!granted.length) return providerOptions.allowedTools
    const base: string[] = providerOptions.allowedTools ?? claudeCode?.options?.allowedTools ?? []
    return [...new Set([...base, ...granted])]
  }

  private systemInstructions(messages: ModelMessage[]): string {
    return messages
      .filter(message => message.role === 'system' || message.role === 'developer')
      .map(message => this.contentToText(message.content))
      .filter(Boolean)
      .join('\n\n')
  }

  private contentToText(content: any): string {
    if (typeof content === 'string') return content
    if (Array.isArray(content)) return content.map(part => typeof part === 'string' ? part : part?.text ?? part?.content ?? '').filter(Boolean).join('\n')
    return String(content ?? '')
  }

  private promptFromMessages(messages: ModelMessage[]): string {
    const lastUser = [...messages].reverse().find(message => message.role === 'user')
    const content = lastUser?.content ?? messages[messages.length - 1]?.content ?? ''
    return this.contentToText(content)
  }
}

export interface AntigravityTransportOptions {
  /** Inject an antigravity-like backend (with a `run()` method) — used by tests. */
  antigravity?: { run: (prompt: string, options?: any) => Promise<any> }
}

/** The `--model` for agy: none for placeholder ids (`antigravity`, `agy`, `gemini`), so agy uses its own default. Pure. */
export function antigravityModel(model: string | undefined): string | undefined {
  if (!model || model === 'antigravity' || model === 'agy' || model === 'gemini') return undefined
  return model
}

/**
 * One `agy --output-format stream-json` event as stream events: text deltas
 * become chunks (with paragraph breaks between distinct response steps),
 * thought deltas become reasoning, and tool steps become agentTool call/result
 * events. Pure apart from updating the passed-in step state tracker.
 */
export function antigravityStreamEvents(
  event: any,
  state: { activeTextStep?: number; streamedText: boolean } = { streamedText: false },
): ModelStreamEvent[] {
  if (event?.event !== 'step_update') return []
  const step = event.step_update
  if (!step) return []

  const out: ModelStreamEvent[] = []
  if (step.step_type === 'agent_response') {
    if (step.thought_delta) {
      out.push({ type: 'reasoning', text: step.thought_delta })
    }
    if (step.text_delta) {
      if (state.streamedText && state.activeTextStep !== undefined && state.activeTextStep !== step.step_index) {
        out.push({ type: 'chunk', text: '\n\n' })
      }
      state.activeTextStep = step.step_index
      state.streamedText = true
      out.push({ type: 'chunk', text: step.text_delta })
    }
  } else if (step.step_type === 'tool') {
    const id = `agy-step-${step.step_index}`
    const name = step.tool_name ?? step.tool_info?.name ?? 'tool'
    if (step.state === 'ACTIVE') {
      out.push({ type: 'agentTool', phase: 'call', id, name, args: step.tool_info?.parameters ?? {} })
    } else if (step.state === 'DONE') {
      const rawErr = step.tool_info?.error
      const failed = !!rawErr
      const result = failed
        ? (typeof rawErr === 'string' ? rawErr : rawErr.message ?? JSON.stringify(rawErr))
        : (step.tool_info?.output ?? '')
      out.push({ type: 'agentTool', phase: failed ? 'error' : 'result', id, name, result })
    }
  }
  return out
}

export class AntigravityTransport implements ModelTransport {
  apiMode = 'antigravity'

  constructor(private container: any, private options: AntigravityTransportOptions = {}) {}

  /**
   * Drive the Antigravity CLI (`agy`) headlessly via `antigravity.run()`.
   * Antigravity runs its own agentic loop with its own tools and MCP servers,
   * streaming text deltas, reasoning, and tool runs live while the turn runs.
   * Multi-turn continuity is handled by resuming agy's conversation ID,
   * captured as `providerData.antigravityConversationId`.
   */
  async *stream(request: ModelRequest, provider: ResolvedModelProvider): AsyncIterable<ModelStreamEvent> {
    const providerOptions = { ...(provider.providerOptions ?? {}), ...(request.providerOptions ?? {}) }
    const agy = this.options.antigravity ?? (this.container.feature('antigravity') as any)

    const previousConversationId = providerOptions.previousProviderData?.antigravityConversationId
    const systemText = this.systemInstructions(request.messages)
    const systemPrompt = combineInstructions(
      previousConversationId ? undefined : systemText,
      request.instructions,
    )
    const prompt = previousConversationId
      ? this.lastUserMessage(request.messages)
      : this.promptFromMessages(request.messages)
    const mcpServers = agentMcpServers(providerOptions)
    const model = antigravityModel(request.model ?? provider.model)

    const runOptions: Record<string, any> = {
      cwd: providerOptions.cwd ?? this.container.cwd ?? process.cwd(),
      ...(model ? { model } : {}),
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(Object.keys(mcpServers).length ? { mcpServers } : {}),
      ...(previousConversationId ? { resumeSessionId: previousConversationId } : {}),
      ...(providerOptions.mode ? { mode: providerOptions.mode } : {}),
      ...(providerOptions.agent ? { agent: providerOptions.agent } : {}),
      ...(providerOptions.sandbox != null ? { sandbox: providerOptions.sandbox } : {}),
      ...(providerOptions.dangerouslySkipPermissions != null ? { dangerouslySkipPermissions: providerOptions.dangerouslySkipPermissions } : {}),
      ...(providerOptions.settings ? { settings: providerOptions.settings } : {}),
      ...(request.reasoningEffort ? { effort: clampEffortToAntigravity(request.reasoningEffort) } : {}),
      ...(request.responseFormat ? { jsonSchema: request.responseFormat.schema } : {}),
      ...(providerOptions.runOptions ?? {}),
    }

    const live = new LiveEvents()
    const streamState: { activeTextStep?: number; streamedText: boolean } = { streamedText: false }
    const onEvent = (event: any) => {
      for (const out of antigravityStreamEvents(event, streamState)) {
        live.push(out)
      }
    }

    let session: any
    let failure: unknown
    const runPromise = withAbort<any>(agy.run(prompt, {
      ...runOptions,
      onEvent,
      ...(request.signal ? { signal: request.signal } : {}),
    }), request.signal).then(
      (value) => { session = value },
      (err) => { failure = err },
    ).finally(() => live.end())

    yield* live.drain()
    await runPromise
    if (failure) throw failure

    if (session?.status === 'error') {
      throw new Error(`antigravity session failed: ${session.error ?? session.result ?? 'unknown error'}`)
    }

    const content = typeof session === 'string' ? session : (session?.result ?? session?.content ?? '')
    if (content && !streamState.streamedText) yield { type: 'chunk', text: content }
    const conversationId = typeof session === 'object' ? session?.conversationId : undefined
    yield {
      type: 'response',
      response: {
        content,
        toolCalls: [],
        usage: typeof session === 'object' ? session?.usage : undefined,
        providerData: {
          ...(conversationId ? { antigravityConversationId: conversationId } : {}),
        },
      },
    }
  }

  private systemInstructions(messages: ModelMessage[]): string {
    return messages
      .filter(message => message.role === 'system' || message.role === 'developer')
      .map(message => this.contentToText(message.content))
      .filter(Boolean)
      .join('\n\n')
  }

  private promptFromMessages(messages: ModelMessage[]): string {
    return messages
      .filter(message => message.role !== 'assistant' && message.role !== 'tool' && message.role !== 'system' && message.role !== 'developer')
      .map(message => this.contentToText(message.content))
      .filter(Boolean)
      .join('\n\n')
  }

  private lastUserMessage(messages: ModelMessage[]): string {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m && m.role === 'user') return this.contentToText(m.content)
    }
    return ''
  }

  private contentToText(content: any): string {
    if (typeof content === 'string') return content
    if (Array.isArray(content)) return content.map(part => typeof part === 'string' ? part : part?.text ?? part?.content ?? '').filter(Boolean).join('\n')
    return String(content ?? '')
  }
}

/**
 * Registry of model provider profiles (OpenAI, Anthropic, Codex, local
 * OpenAI-compatible servers, …) plus the transports that speak each wire
 * dialect. Assistants name a provider by id (`provider: chief` in CORE.md
 * frontmatter) and `resolve()` turns that into a ready-to-call endpoint.
 *
 * Profiles come from three places, in this order (later wins on the same id):
 *
 *   1. Built-in presets (`openai`, `anthropic`, `lmstudio`, `ollama`, `local`, …).
 *   2. YAML config files, loaded once when the feature is first created:
 *      `~/.luca/model-providers.yml` (per machine, honours `LUCA_HOME`), then
 *      `assistants.providers` in `luca.yml`, then the `providers:` section of
 *      `assistants/options.yml` (both per project).
 *   3. Code — `registerLocal()` / `registerProfile()` from `luca.cli.ts`.
 *
 * A config file is a map of provider id → entry. An entry is either a
 * shorthand string or a full profile object, and `hosts:` names base URLs you
 * reuse. Hosts declared in the machine file are visible to the project file.
 * Any value can read the environment with `${VAR}` or `${VAR:-fallback}`; a
 * value that names an unset variable with no fallback is left out.
 *
 * ```yaml
 * # ~/.luca/model-providers.yml
 * hosts:
 *   chief: http://chief:1234/v1
 *   spark: http://spark-f941:8888/v1
 * qwen36: chief                        # model defaults to the provider id
 * gemma4: chief/writer                 # host/model
 * deepseek-v4: spark/deepseek-v4-flash
 * secure-box:                          # object form for anything unusual
 *   host: chief
 *   model: mixtral
 *   apiKeyEnv: BOX_API_KEY
 * kokoro:
 *   kind: tts                          # llm (default) | stt | tts — picks the apiMode
 *   baseURL: http://chief:8002
 *   defaultModel: kokoro
 * ```
 *
 * ```yaml
 * # luca.yml — same shape, under assistants.providers:
 * assistants:
 *   providers:
 *     box:
 *       baseURL: http://${BOX_HOST:-localhost}:8000/v1
 *       apiKey: ${BOX_API_KEY}
 * ```
 *
 * ```yaml
 * # assistants/options.yml — same shape, nested under providers:
 * providers:
 *   chief: http://chief:1234/v1        # bare URL, model defaults to the id
 *   secure-box:
 *     enabled: false                   # skip an entry without deleting it
 * ```
 *
 * Entries merge over an already-registered profile with the same id, so a
 * project can patch one field of a machine-level or built-in profile without
 * redeclaring the rest.
 *
 * @example
 * // Which config files were found, and what they registered:
 * const mp = container.feature('modelProviders')
 * mp.loadedConfigSources   // ['/Users/me/.luca/model-providers.yml']
 * mp.configuredProviderIds // ['qwen36', 'gemma4', 'deepseek-v4', 'secure-box', 'kokoro']
 *
 * @example
 * // Re-read the files after editing them in a long-running process:
 * container.feature('modelProviders').loadConfigFiles()
 */
export class ModelProviders extends Feature<ModelProvidersState> {
  static override stateSchema = ModelProvidersStateSchema
  static override description = 'Resolve model provider profiles and route requests to provider transports.'
  static override shortcut = 'features.modelProviders' as const
  static override stability = 'core' as const
  static override category = 'ai-assistants' as const
  static override optionsSchema = Feature.optionsSchema.extend({
    useConfigFiles: z.boolean().optional().describe('Read model-providers.yml / assistants/options.yml at construction (default true). Pass false for a hermetic instance that sees only the built-in profiles — tests must, or the developer\'s own machine config changes what they assert'),
  })
  static { Feature.register(this, 'modelProviders') }

  private discoveryPending = new Map<string, Promise<DiscoveredModelServer[]>>()
  private probeIds = new WeakMap<NonNullable<ModelProviderDiscoverOptions['probe']>, number>()
  private nextProbeId = 0

  override get initialState(): ModelProvidersState {
    return { ...super.initialState, discoveredServers: [] }
  }

  /** Servers from the last completed discovery, cloned for safe synchronous access. Empty before discovery. */
  get discoveredServers(): DiscoveredModelServer[] {
    return (this.state.get('discoveredServers') ?? []).map(server => ({ ...server, models: [...server.models] }))
  }

  /** Unique model ids advertised by the last discovered servers. Empty before discovery. */
  get discoveredModels(): string[] {
    return [...new Set(this.discoveredServers.flatMap(server => server.models))]
  }

  /** Whether discovery has completed, including a scan that found no servers. */
  get hasDiscovered(): boolean {
    return this.discoveredAt !== undefined
  }

  /** Time of the last completed scan in milliseconds since epoch, or undefined before discovery. */
  get discoveredAt(): number | undefined {
    return this.state.get('discoveredAt')
  }

  private transports = new Map<ModelProviderApiMode, ModelTransport>()

  private get profileMap(): Map<string, ModelProviderProfile> {
    let profiles = this.state.get('profiles' as any) as Map<string, ModelProviderProfile> | undefined
    if (!profiles) {
      profiles = new Map<string, ModelProviderProfile>()
      this.state.set('profiles' as any, profiles as any)
    }
    return profiles
  }

  constructor(options: any, context: any) {
    super(options, context)
    for (const profile of BUILTIN_PROFILES) this.registerProfile(profile)
    this.registerTransport('openai-chat-completions', new OpenAIChatCompletionsTransport())
    this.registerTransport('openai-responses', new OpenAIResponsesTransport())
    this.registerTransport('openai-codex', new OpenAICodexTransport(this.container))
    this.registerTransport('claude-session', new ClaudeSessionTransport(this.container))
    this.registerTransport('antigravity', new AntigravityTransport(this.container))
    // Opt-out exists because this reads the developer's home directory: a unit
    // test that skips it asserts against the built-ins alone, not against
    // whatever providers happen to be configured on the machine running it.
    if ((this.options as any).useConfigFiles !== false) {
      try {
        this.loadConfigFiles()
      } catch (err: any) {
        console.warn(`Warning: failed to load model provider config files: ${err?.message || err}`)
      }
    }
  }

  /**
   * Files consulted by `loadConfigFiles()`, in load order — a later file wins
   * on the same provider id, so project config overrides machine config.
   *
   *   1. `<LUCA_HOME>/model-providers.yml` (default `~/.luca/model-providers.yml`)
   *   2. `<cwd>/luca.yml`, `assistants.providers` section only
   *   3. `<cwd>/assistants/options.yml`, `providers:` section only
   */
  get configSources(): ModelProviderConfigSource[] {
    const { paths } = this.container
    return [
      { path: paths.resolve(lucaHome(), 'model-providers.yml') },
      { path: paths.resolve(PROJECT_FILE), key: 'assistants.providers' },
      { path: paths.resolve('assistants/options.yml'), key: 'providers' },
    ]
  }

  /** Profile ids registered from YAML config files, in registration order. Empty when no file declared any. */
  get configuredProviderIds(): string[] {
    return [...(this.state.get('configuredProviderIds') ?? [])]
  }

  /** The `default:` provider id the config files name, if any. `luca setup` writes it. */
  get configuredDefault(): string | undefined {
    return (this.state.get('configuredDefault' as any) as string | undefined) || undefined
  }

  /**
   * Whether a provider runs a coding agent's own loop (Claude Code, Codex)
   * instead of answering tool calls. An assistant on one of these gets its
   * tools through a `luca mcp` server the agent starts.
   *
   * The agent runs those tools in its own process, so the assistant's `toolCall`
   * events do not fire and `assistantsManager.testAssistant()` reports `toolCalls: []`
   * even when a tool ran. Check the tool's side effect instead.
   *
   * @example
   * ```typescript
   * const mp = container.feature('modelProviders')
   * mp.isAgentProvider('claude-code')            // true
   * mp.isAgentProvider('codex')                  // true
   * mp.isAgentProvider('openai')                 // false
   * mp.isAgentProvider(mp.resolveDefaultId())    // is the default provider an agent?
   * ```
   */
  isAgentProvider(id: string | undefined): boolean {
    if (!id) return false
    const mode = this.get(id)?.apiMode
    return mode === 'claude-session' || mode === 'openai-codex' || mode === 'antigravity'
  }

  /** Config files that existed and parsed on the last `loadConfigFiles()`. */
  get loadedConfigSources(): string[] {
    return [...(this.state.get('loadedConfigSources') ?? [])]
  }

  /**
   * Read every config source and register the providers it declares. Runs once
   * in the constructor; call it again to pick up edits in a long-running
   * process. Missing files are skipped; a file that fails to parse is reported
   * with `console.warn` and skipped so a typo can't break startup.
   *
   * `hosts:` maps from all sources are pooled before any entry is registered,
   * so `~/.luca/model-providers.yml` can name the machines and
   * `assistants/options.yml` can just say `mybox: chief/model`.
   *
   * @param sources Override the files to read. Defaults to `configSources`.
   * @returns The provider ids registered, in order.
   *
   * @example
   * const ids = container.feature('modelProviders').loadConfigFiles()
   */
  loadConfigFiles(sources: ModelProviderConfigSource[] = this.configSources): string[] {
    const sections: Array<{ path: string; section: Record<string, any> }> = []
    const hosts: Record<string, string> = {}

    for (const source of sources) {
      const section = this.readConfigSection(source)
      if (!section) continue
      sections.push({ path: source.path, section })
      if (section.hosts && typeof section.hosts === 'object') Object.assign(hosts, section.hosts)
    }

    const registered: string[] = []
    let configuredDefault: string | undefined
    let configuredDefaultSource: string | undefined
    for (const { path, section } of sections) {
      registered.push(...this.registerFromConfig(section, { hosts, source: path }))
      if (typeof section.default === 'string' && section.default.trim()) {
        configuredDefault = section.default.trim()
        configuredDefaultSource = path
      }
    }

    this.state.set('loadedConfigSources', sections.map(s => s.path))
    this.state.set('configuredProviderIds', registered)
    this.state.set('configuredDefault' as any, configuredDefault as any)
    this.state.set('configuredDefaultSource' as any, configuredDefaultSource as any)
    return registered
  }

  /**
   * Register the entries of one `providers:` map (the YAML shape documented on
   * the class) without touching the filesystem. Useful for tests and for
   * plugins that keep provider config somewhere else.
   *
   * @param section Map of provider id → shorthand string or profile object.
   * @param options.hosts Named base URLs; merged over the section's own `hosts:`.
   * @param options.source Label used in warnings, typically the file path.
   * @returns The provider ids registered, in order. Disabled entries are omitted.
   *
   * @example
   * mp.registerFromConfig({ hosts: { chief: 'http://chief:1234/v1' }, qwen36: 'chief', writer: 'chief/gemma4' })
   */
  registerFromConfig(
    section: Record<string, any>,
    options: { hosts?: Record<string, string>; source?: string } = {},
  ): string[] {
    const ownHosts = section.hosts && typeof section.hosts === 'object' ? section.hosts : {}
    const hosts: Record<string, string> = { ...ownHosts, ...(options.hosts ?? {}) }
    const label = options.source ?? 'provider config'
    const registered: string[] = []

    for (const [id, value] of Object.entries(section)) {
      if (PROVIDER_CONFIG_RESERVED_KEYS.has(id)) continue
      const patch = this.normalizeConfigEntry(id, value, hosts, label)
      if (!patch) continue

      const existing = this.get(id)
      const profile: ModelProviderProfile = { ...(existing ?? {}), ...patch, id } as ModelProviderProfile
      profile.label ??= id
      profile.apiMode ??= DEFAULT_API_MODE_BY_KIND[(profile as any).kind ?? 'llm'] ?? 'openai-chat-completions'
      profile.auth ??= profile.apiKey || profile.apiKeyEnv ? 'apiKey' : 'none'

      try {
        this.registerProfile(profile)
        registered.push(id)
      } catch (err: any) {
        console.warn(`Warning: ${label}: failed to register provider "${id}": ${err?.message || err}`)
      }
    }

    return registered
  }

  /** Parse one config file and return its providers map, or undefined when absent, empty, or unparseable. */
  private readConfigSection(source: ModelProviderConfigSource): Record<string, any> | undefined {
    const { fs } = this.container
    if (!fs.exists(source.path)) return undefined

    let doc: any
    try {
      const raw = fs.readFileSync(source.path, 'utf8') as string
      doc = this.container.feature('yaml').parse(raw)
    } catch (err: any) {
      console.warn(`Warning: failed to parse ${source.path}: ${err?.message || err}`)
      return undefined
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return undefined

    const keyed = source.key
      ? source.key.split('.').reduce((at: any, key) => (isPlainObject(at) ? at[key] : undefined), doc)
      : undefined
    const section = source.key ? keyed : (isPlainObject(doc.providers) ? doc.providers : doc)
    return isPlainObject(section) ? expandEnvIn(section, source.path) : undefined
  }

  /**
   * Turn one config entry into a profile patch. Shorthand strings:
   * `host`, `host/model`, or `https://…/v1`. Objects may use `host`
   * (looked up in `hosts`) and `model` as friendlier aliases for
   * `baseURL` / `defaultModel`. Returns null for `enabled: false`.
   */
  private normalizeConfigEntry(
    id: string,
    value: any,
    hosts: Record<string, string>,
    label: string,
  ): Partial<ModelProviderProfile> | null {
    let raw: Record<string, any>
    if (typeof value === 'string') {
      if (/^https?:\/\//.test(value)) raw = { baseURL: value, model: id }
      else {
        const slash = value.indexOf('/')
        raw = slash === -1 ? { host: value, model: id } : { host: value.slice(0, slash), model: value.slice(slash + 1) }
      }
    } else if (isPlainObject(value)) {
      raw = { ...value }
    } else {
      console.warn(`Warning: ${label}: provider "${id}" must be a string or object, got ${value === null ? 'null' : typeof value}`)
      return null
    }
    if (raw.enabled === false) return null

    const { enabled: _enabled, host, model, ...rest } = raw
    const patch: Record<string, any> = { ...rest }

    if (host) {
      const baseURL = hosts[host]
      if (!baseURL && !/^https?:\/\//.test(host)) {
        console.warn(`Warning: ${label}: provider "${id}" references unknown host "${host}" — add it under hosts:`)
      }
      patch.baseURL = baseURL || host
    }
    if (model) patch.defaultModel = model
    return patch
  }

  /**
   * Register a provider profile, or replace the one with the same id. Returns this.
   * For a plain OpenAI-compatible server, `registerLocal` is shorter.
   *
   * @example
   * ```typescript
   * const mp = container.feature('modelProviders')
   * mp.registerProfile({
   *   id: 'shop-box',
   *   label: 'Shop GPU box',
   *   apiMode: 'openai-chat-completions',   // or 'openai-responses'
   *   auth: 'none',                          // 'apiKey' reads apiKey, then process.env[apiKeyEnv]
   *   baseURL: 'http://192.168.1.50:8000/v1',
   *   defaultModel: 'qwen3-8b',
   * })
   * const assistant = container.feature('assistant', { provider: 'shop-box', systemPrompt: 'You are helpful.' })
   * ```
   */
  registerProfile(profile: ModelProviderProfile) {
    const profiles = new Map(this.profileMap)
    profiles.set(profile.id, cloneProfile(profile))
    this.state.set('profiles' as any, profiles as any)
    return this
  }

  /**
   * Register a self-hosted, OpenAI-compatible endpoint with sensible defaults —
   * the common case for local LLM servers (LM Studio, Ollama, vLLM, llama.cpp,
   * a LAN GPU box). Defaults to the `openai-chat-completions` dialect and no
   * auth, since most local servers ignore the API key. You just provide a
   * `baseURL` and a default `model`.
   *
   * Pass `apiKey` or `apiKeyEnv` when a server does require a bearer token —
   * `auth` flips to `'apiKey'` automatically. Override `apiMode`, `label`, or
   * `headers` through the same options object for anything unusual.
   *
   * @example
   * // In luca.cli.ts main(container), seed once at startup:
   * const mp = container.feature('modelProviders')
   * mp.registerLocal('chief', 'http://chief:1234/v1', 'qwen2.5-32b')
   * mp.registerLocal('dgx', 'http://192.168.1.50:8000/v1', 'llama-3.3-70b')
   * // Then an assistant's CORE.md frontmatter: `provider: chief`
   *
   * @example
   * // A server that does want a key, read from the environment:
   * mp.registerLocal('secure-box', 'http://10.0.0.5:8000/v1', 'mixtral', {
   *   apiKeyEnv: 'BOX_API_KEY',
   * })
   */
  registerLocal(id: string, baseURL: string, model: string, options: LocalProviderOptions = {}) {
    const hasKey = !!(options.apiKey || options.apiKeyEnv)
    return this.registerProfile({
      id,
      label: options.label ?? id,
      apiMode: options.apiMode ?? 'openai-chat-completions',
      auth: options.auth ?? (hasKey ? 'apiKey' : 'none'),
      baseURL,
      defaultModel: model,
      apiKey: options.apiKey,
      apiKeyEnv: options.apiKeyEnv,
      headers: options.headers,
    })
  }

  /**
   * Register the transport that serves one API mode. A transport is an object with
   * `apiMode` and an async generator `stream(request, provider)` that yields
   * `chunk` events and ends with one `response` event. Returns this.
   *
   * @example
   * ```typescript
   * const mp = container.feature('modelProviders')
   * mp.registerTransport('echo', {
   *   apiMode: 'echo',
   *   async *stream(request) {
   *     const last = request.messages[request.messages.length - 1]
   *     const text = `You said: ${last?.content}`
   *     yield { type: 'chunk', text }
   *     yield { type: 'response', response: { content: text, toolCalls: [] } }
   *   },
   * })
   * mp.registerProfile({ id: 'echo', apiMode: 'echo', auth: 'none', defaultModel: 'echo-1' })
   * mp.hasTransport('echo')   // true
   * ```
   */
  registerTransport(apiMode: ModelProviderApiMode, transport: ModelTransport) {
    this.transports.set(apiMode, transport)
    return this
  }

  /**
   * Returns true when a provider profile with this id is registered.
   * A profile can exist with no transport behind it: check `hasTransport(profile.apiMode)` too.
   *
   * @example
   * ```typescript
   * mp.hasProfile('claude-code')   // true, built in
   * mp.hasProfile('shop-box')      // false until you register it
   * ```
   */
  hasProfile(id: string): boolean {
    return this.profileMap.has(id)
  }

  /**
   * Returns true when a transport is registered for this API mode.
   *
   * @example
   * ```typescript
   * mp.hasTransport('openai-chat-completions')   // true
   * mp.hasTransport('anthropic-messages')        // false unless something registered one
   * mp.transportsAvailable   // ['openai-chat-completions', 'openai-responses', 'openai-codex', 'claude-session']
   * ```
   */
  hasTransport(apiMode: ModelProviderApiMode): boolean {
    return this.transports.has(apiMode)
  }

  /**
   * The transport registered for this API mode, if any.
   *
   * @example
   * ```typescript
   * mp.getTransport('openai-responses')?.apiMode   // 'openai-responses'
   * mp.getTransport('no-such-mode')                // undefined
   * ```
   */
  getTransport(apiMode: ModelProviderApiMode): ModelTransport | undefined {
    return this.transports.get(apiMode)
  }

  /**
   * One provider profile by id, or undefined. The result is a copy: change a profile
   * with `setDefaultModel`, `setBaseURL` or `registerProfile`, not by editing this object.
   *
   * @example
   * ```typescript
   * mp.get('openai')
   * // => { id: 'openai', label: 'OpenAI', apiMode: 'openai-chat-completions', auth: 'apiKey',
   * //      baseURL: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY', defaultModel: 'gpt-5.4-mini' }
   * mp.get('no-such-provider')   // undefined
   * ```
   */
  get(id: string): ModelProviderProfile | undefined {
    const profile = this.profileMap.get(id)
    return profile ? cloneProfile(profile) : undefined
  }

  /**
   * Every registered profile, as copies. Built-in ids: local, openai, openai-responses,
   * openai-chat, openai-compatible, lmstudio, ollama, openai-codex, codex, anthropic, claude-code.
   *
   * @example
   * ```typescript
   * mp.list().map(profile => profile.id)
   * // => ['local', 'openai', 'openai-responses', ..., 'claude-code', plus any from config files]
   * ```
   */
  list(): ModelProviderProfile[] {
    return Array.from(this.profileMap.values()).map(cloneProfile)
  }

  /** Provider profile ids available for `provider: "..."` lookups. */
  get available(): string[] {
    return this.profileIds
  }

  /** Provider profile ids available for `provider: "..."` lookups. */
  get profileIds(): string[] {
    return Array.from(this.profileMap.keys())
  }

  /** Registered profiles keyed by provider id. Returned profiles are cloned. */
  get profiles(): Record<string, ModelProviderProfile> {
    return Object.fromEntries(this.list().map(profile => [profile.id, profile]))
  }

  /** API modes with registered transports. */
  get transportsAvailable(): string[] {
    return Array.from(this.transports.keys())
  }

  /** API modes referenced by profiles or directly registered as transports. */
  get apiModes(): string[] {
    return this.container.utils.lodash.uniq([
      ...this.list().map(profile => profile.apiMode),
      ...this.transportsAvailable,
    ])
  }

  /** Default model by provider id. */
  get defaults(): Record<string, string | undefined> {
    return Object.fromEntries(this.list().map(profile => [profile.id, profile.defaultModel]))
  }

  /**
   * REPL-friendly provider overview that never exposes raw API keys.
   *
   * @example
   * ```typescript
   * mp.summary()
   * // => [{ id: 'local', label: 'Local llama-server', apiMode: 'openai-chat-completions', auth: 'none',
   * //       defaultModel: 'gemma-4-E2B-it-Q4_K_M', baseURL: 'http://127.0.0.1:8143/v1',
   * //       hasApiKey: false, apiKeyEnv: undefined, transportAvailable: true }, ...]
   * const usable = mp.summary().filter(p => p.transportAvailable && (p.auth !== 'apiKey' || p.hasApiKey))
   * ```
   */
  summary(): ModelProviderSummary[] {
    return this.list().map(profile => this.summarizeProfile(profile))
  }

  /**
   * Describe one provider or, when no id is supplied, all providers.
   * This is intentionally concise and safe for REPL output.
   * An unknown id throws "Unknown model provider: <id>".
   *
   * @example
   * ```typescript
   * mp.describeProvider('openai')
   * // => { id: 'openai', label: 'OpenAI', apiMode: 'openai-chat-completions', auth: 'apiKey',
   * //      defaultModel: 'gpt-5.4-mini', baseURL: 'https://api.openai.com/v1',
   * //      hasApiKey: false, apiKeyEnv: 'OPENAI_API_KEY', transportAvailable: true }
   * mp.describeProvider()   // the same as summary(): an array
   * ```
   */
  describeProvider(id?: string): ModelProviderSummary | ModelProviderSummary[] {
    if (!id) return this.summary()
    const profile = this.get(id)
    if (!profile) throw new Error(`Unknown model provider: ${id}`)
    return this.summarizeProfile(profile)
  }

  /**
   * Set a provider's default model. Returns this. Throws for an unknown provider id.
   * The change lasts for this process only. It is not written to a config file.
   *
   * @example
   * ```typescript
   * mp.setDefaultModel('openai', 'gpt-5.4')
   * mp.get('openai')?.defaultModel   // 'gpt-5.4'
   * ```
   */
  setDefaultModel(providerId: string, model: string) {
    return this.updateProfile(providerId, { defaultModel: model })
  }

  /**
   * Set a provider's base URL. Returns this. Throws for an unknown provider id.
   *
   * @example
   * ```typescript
   * mp.setBaseURL('lmstudio', 'http://192.168.1.50:1234/v1')
   * ```
   */
  setBaseURL(providerId: string, baseURL: string) {
    return this.updateProfile(providerId, { baseURL })
  }

  /**
   * Remove a registered provider profile.
   *
   * @example
   * ```typescript
   * mp.removeProfile('shop-box')   // true
   * mp.removeProfile('shop-box')   // false: it was not registered
   * ```
   */
  removeProfile(id: string): boolean {
    if (!this.profileMap.has(id)) return false
    const profiles = new Map(this.profileMap)
    const removed = profiles.delete(id)
    this.state.set('profiles' as any, profiles as any)
    return removed
  }

  /**
   * Pin the default provider explicitly, overriding the automatic selection.
   * Pass a registered profile id; clear with `setDefault(undefined)`.
   *
   * @example
   * ```typescript
   * container.feature('modelProviders').setDefault('anthropic')
   * ```
   */
  setDefault(id: string | undefined) {
    if (id && !this.hasProfile(id)) throw new Error(`Unknown model provider: ${id}`)
    this.state.set('defaultProvider' as any, id as any)
    return this
  }

  /**
   * The provider a blank assistant/conversation uses when no `provider` option
   * is configured, or undefined when nothing usable is available. Selection
   * order, designed around a brand-new user of the framework:
   *
   *   1. An explicit `setDefault(id)` or the LUCA_DEFAULT_PROVIDER env var
   *   2. `default: <id>` in a config file (`~/.luca/model-providers.yml`, or
   *      `providers.default` in `assistants/options.yml`, which wins)
   *   3. `openai` when OPENAI_API_KEY is set
   *   4. `local` when the llama-server binary and a chat model are installed (`luca setup`)
   *   5. `anthropic` when ANTHROPIC_API_KEY is set
   *   6. The first user-registered custom profile whose auth is satisfied
   *
   * @example
   * ```typescript
   * const id = container.feature('modelProviders').resolveDefaultId()
   * // => 'openai', 'local', 'claude-code', ... or undefined when nothing is usable
   * if (!id) console.log('Set OPENAI_API_KEY or run `luca setup`')
   * ```
   */
  resolveDefaultId(): string | undefined {
    const pinned = (this.state.get('defaultProvider' as any) as string | undefined) || process.env.LUCA_DEFAULT_PROVIDER
    if (pinned && this.hasProfile(pinned)) return pinned
    const configured = this.configuredDefault
    if (configured && this.hasProfile(configured)) return configured

    // Older `luca bootstrap` wrote a live `OPENAI_API_KEY=set-your-own` into
    // .env; treat that placeholder as no key so those projects fall back to local.
    if (process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY !== 'set-your-own') return 'openai'
    if (this.localChatReady) return 'local'
    // Only a default candidate when an anthropic-messages transport has been registered
    if (process.env.ANTHROPIC_API_KEY && this.hasTransport('anthropic-messages')) return 'anthropic'

    for (const profile of this.list()) {
      if (BUILTIN_PROFILE_IDS.has(profile.id)) continue
      const keySatisfied = profile.auth === 'none' || !!this.resolveApiKey(profile)
      if (profile.baseURL && keySatisfied && this.hasTransport(profile.apiMode)) return profile.id
    }
    return undefined
  }

  /**
   * Like resolveDefaultId(), but throws an actionable error when no provider
   * is available — a brand-new user with no API key and no local model gets
   * told exactly how to fix it instead of a downstream auth failure.
   *
   * @example
   * ```typescript
   * const mp = container.feature('modelProviders')
   * const id = mp.requireDefaultId()   // throws 'No model provider is available. ...' when there is none
   * if (mp.isAgentProvider(id)) console.log(`${id} runs its own tool loop`)
   * ```
   */
  requireDefaultId(): string {
    const id = this.resolveDefaultId()
    if (id) return id
    throw new Error(
      'No model provider is available. Luca needs at least one of:\n' +
      '  • OPENAI_API_KEY set in the environment (uses OpenAI)\n' +
      '  • a local model — run `luca setup` to download llama-server and a local chat model\n' +
      '  • a custom provider declared in ~/.luca/model-providers.yml or under providers: in assistants/options.yml, e.g. mybox: http://host:port/v1\n' +
      "  • a custom provider registered in luca.cli.ts, e.g. container.feature('modelProviders').registerLocal('mybox', 'http://host:port/v1', 'model-name')"
    )
  }

  /** Whether the local llama-server stack (binary + chat model weights) is installed on this machine. */
  get localChatReady(): boolean {
    try {
      return (this.container.feature('llamaServer') as any).chatReady === true
    } catch {
      return false
    }
  }

  /**
   * Scan for live OpenAI-compatible LLM servers by probing `GET /v1/models` on
   * well-known ports (LM Studio 1234, Ollama 11434, llama.cpp 8080, vLLM 8000,
   * and friends — see KNOWN_LLM_PORTS). Probes localhost by default, plus any
   * extra `hosts` you pass, plus every online tailscale peer when the
   * `tailscale` CLI is installed and running. Everything fails gracefully: a
   * host that isn't listening, times out, or answers with something that isn't
   * a models list is simply omitted, and a missing tailscale is skipped
   * silently — discover() never throws for an unreachable target.
   *
   * Results (including empty scans) are cached in state for the latest scan
   * options for this feature instance. Repeat calls reuse them; pass
   * `refresh: true` to rescan. Changed hosts, ports, timeout, tailscale settings,
   * or probe function trigger a new scan. Concurrent identical scans are shared.
   * Read discoveredServers, discoveredModels, hasDiscovered, and discoveredAt
   * synchronously after awaiting discovery.
   *
   * Pass `register: true` to turn each hit into a provider profile
   * (via registerLocal) so assistants can use it immediately; servers whose
   * baseURL already matches a registered profile are reported with that
   * profileId instead of creating a duplicate.
   *
   * @example
   * // What's running on this machine?
   * const found = await container.feature('modelProviders').discover()
   * // [{ baseURL: 'http://127.0.0.1:1234/v1', hint: 'LM Studio', models: ['qwen2.5-32b'], ... }]
   *
   * @example
   * // Sweep the tailnet and register everything found as usable providers
   * const servers = await container.feature('modelProviders').discover({ register: true })
   * for (const s of servers) console.log(s.profileId, s.baseURL, s.models)
   */
  async discover(options: ModelProviderDiscoverOptions = {}): Promise<DiscoveredModelServer[]> {
    if (options.probe && !this.probeIds.has(options.probe)) {
      this.probeIds.set(options.probe, ++this.nextProbeId)
    }
    const key = JSON.stringify({
      ports: [...new Set(options.ports ?? KNOWN_LLM_PORTS.map(entry => entry.port))].sort((a, b) => a - b),
      hosts: [...new Set(options.hosts ?? [])].sort(),
      localhost: options.localhost !== false,
      tailscale: options.tailscale !== false,
      timeoutMs: options.timeoutMs ?? 1500,
      probe: options.probe ? this.probeIds.get(options.probe) : 0,
    })
    let pending = this.discoveryPending.get(key)
    let found: DiscoveredModelServer[]
    let discoveredAt: number
    if (!pending && !options.refresh && this.state.get('discoveryKey') === key && this.hasDiscovered) {
      found = this.discoveredServers
      discoveredAt = this.discoveredAt!
    } else {
      if (!pending) {
        pending = this.scanServers(options)
        this.discoveryPending.set(key, pending)
      }
      try {
        found = (await pending).map(server => ({ ...server, models: [...server.models] }))
        discoveredAt = Date.now()
      } finally {
        if (this.discoveryPending.get(key) === pending) this.discoveryPending.delete(key)
      }
    }
    this.matchDiscoveredProfiles(found, options.register)
    this.setState({ discoveredServers: found, discoveryKey: key, discoveredAt })
    return this.discoveredServers
  }

  private async scanServers(options: ModelProviderDiscoverOptions): Promise<DiscoveredModelServer[]> {
    const ports = options.ports ?? KNOWN_LLM_PORTS.map(entry => entry.port)
    const timeoutMs = options.timeoutMs ?? 1500
    const probe = options.probe ?? ((url: string, init: { signal: AbortSignal }) => fetch(url, init))
    const hints = new Map(KNOWN_LLM_PORTS.map(entry => [entry.port, entry.hint]))

    const targets: Array<{ host: string; source: 'localhost' | 'tailscale'; hostname?: string }> = []
    if (options.localhost !== false) targets.push({ host: '127.0.0.1', source: 'localhost' })
    for (const host of options.hosts ?? []) targets.push({ host, source: 'localhost' })
    if (options.tailscale !== false) {
      for (const peer of await this.tailscalePeers()) {
        targets.push({ host: peer.host, source: 'tailscale', hostname: peer.hostname })
      }
    }

    const probes = targets.flatMap(target => ports.map(async (port): Promise<DiscoveredModelServer | null> => {
      const baseURL = `http://${target.host}:${port}/v1`
      const started = Date.now()
      try {
        const response = await probe(`${baseURL}/models`, { signal: AbortSignal.timeout(timeoutMs) })
        if (!response.ok) return null
        const body = await response.json()
        // Require the OpenAI models-list shape so a random HTTP server on a
        // known port doesn't read as an LLM endpoint.
        if (!body || !Array.isArray(body.data)) return null
        return {
          baseURL,
          host: target.host,
          port,
          source: target.source,
          hostname: target.hostname,
          hint: hints.get(port),
          models: body.data.map((model: any) => model?.id).filter((id: any) => typeof id === 'string'),
          latencyMs: Date.now() - started,
        }
      } catch {
        return null
      }
    }))

    return (await Promise.all(probes)).filter((server): server is DiscoveredModelServer => server !== null)
  }

  private matchDiscoveredProfiles(found: DiscoveredModelServer[], register = false): void {
    const byBaseURL = new Map(this.list().filter(profile => profile.baseURL).map(profile => [this.normalizeBaseURL(profile.baseURL!), profile.id]))
    for (const server of found) {
      const existing = byBaseURL.get(this.normalizeBaseURL(server.baseURL))
      if (existing) {
        server.profileId = existing
        continue
      }
      delete server.profileId
      if (register) {
        const name = (server.hostname ?? server.host).replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase()
        const id = `${name}-${server.port}`
        this.registerLocal(id, server.baseURL, server.models[0] ?? 'local-model', {
          label: server.hint ? `${server.hint} @ ${server.hostname ?? server.host}` : id,
        })
        byBaseURL.set(this.normalizeBaseURL(server.baseURL), id)
        server.profileId = id
      }
    }
  }

  /** localhost/loopback aliases and trailing slashes all describe the same server. */
  private normalizeBaseURL(baseURL: string): string {
    return baseURL.replace(/\/+$/, '').replace('://localhost:', '://127.0.0.1:').replace('://0.0.0.0:', '://127.0.0.1:')
  }

  /** A config-file host name for a discovered server: `local` for loopback, else its tailscale hostname or host. */
  private hostKeyFor(server: DiscoveredModelServer): string {
    const loopback = ['127.0.0.1', 'localhost', '0.0.0.0', '::1']
    const raw = server.source === 'localhost' && loopback.includes(server.host)
      ? 'local'
      : (server.hostname ?? server.host)
    const key = raw.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase()
    return key || `server-${server.port}`
  }

  /**
   * Shape discovery results as a config-file document — a `hosts:` map plus
   * `id: host/model` shorthand entries — which is exactly the format
   * `loadConfigFiles()` reads. The building block behind
   * `luca setup --providers`.
   *
   * Host names are `local` for loopback servers and the tailscale hostname (or
   * bare host) otherwise. Provider ids are `<host>-<port>`, matching what
   * `discover({ register: true })` registers. Use the options to merge into an
   * existing file without clobbering what's already declared there:
   *
   *   - `hosts` — host names already present. A server whose baseURL is already
   *     named reuses that name; a name taken by a *different* URL gets the port
   *     appended so nothing is overwritten.
   *   - `existingProviderIds` — ids already present. A collision gets a `-2`,
   *     `-3`, … suffix instead of replacing the user's entry.
   *   - `models` — per-baseURL default model override, keyed by `server.baseURL`.
   *
   * @example
   * const found = await container.feature('modelProviders').discover()
   * const config = container.feature('modelProviders').suggestConfig(found)
   * // { hosts: { local: 'http://127.0.0.1:1234/v1' }, providers: { 'local-1234': 'local/qwen3' } }
   */
  suggestConfig(
    servers: DiscoveredModelServer[],
    options: {
      hosts?: Record<string, string>
      existingProviderIds?: string[]
      models?: Record<string, string>
    } = {},
  ): ModelProviderConfigSuggestion {
    const hosts: Record<string, string> = { ...(options.hosts ?? {}) }
    const hostKeyByURL = new Map<string, string>()
    for (const [key, url] of Object.entries(hosts)) hostKeyByURL.set(this.normalizeBaseURL(url), key)

    const taken = new Set(options.existingProviderIds ?? [])
    const providers: Record<string, string | { host: string; model: string }> = {}

    for (const server of servers) {
      const url = this.normalizeBaseURL(server.baseURL)
      const name = this.hostKeyFor(server)
      let hostKey = hostKeyByURL.get(url)
      if (!hostKey) {
        hostKey = name
        if (hosts[hostKey] !== undefined && this.normalizeBaseURL(hosts[hostKey]!) !== url) {
          hostKey = `${name}-${server.port}`
        }
        hosts[hostKey] = server.baseURL
        hostKeyByURL.set(url, hostKey)
      }

      const baseId = `${name}-${server.port}`
      let id = baseId
      for (let n = 2; taken.has(id); n++) id = `${baseId}-${n}`
      taken.add(id)

      const model = options.models?.[server.baseURL] ?? server.models[0] ?? 'local-model'
      // `host/model` parses at the first slash, so a slashed model id needs the
      // explicit object form to survive a config round-trip.
      providers[id] = model.includes('/') ? { host: hostKey, model } : `${hostKey}/${model}`
    }

    return { hosts, providers }
  }

  /**
   * Online tailscale peers as probe targets, or [] when tailscale isn't
   * installed, isn't running, or its output can't be parsed. Never throws.
   */
  private async tailscalePeers(): Promise<Array<{ host: string; hostname?: string }>> {
    try {
      const tailscale = this.container.feature('tailscale')
      if (!await tailscale.ensureAvailable()) return []
      const { peers } = await tailscale.refresh()
      return peers
        .filter(peer => peer.online)
        .map(peer => ({ host: peer.ipv4 ?? peer.ips[0]!, hostname: peer.hostname || peer.dnsName }))
        .filter(peer => !!peer.host)
    } catch {
      // tailscale daemon down or its output changed — discovery just skips the tailnet
      return []
    }
  }

  /**
   * Turn a provider id, a profile, or an inline `{ baseURL, model }` object into a
   * ready-to-use provider: the profile plus `model`, the `apiKey` value and the
   * `transport`. With no `provider` it uses the default one. Resolving `local`
   * starts the llama-server when it is not running. An unknown id throws
   * "Unknown model provider: <id>".
   *
   * The result holds the real API key. Do not log it.
   *
   * @example
   * ```typescript
   * const mp = container.feature('modelProviders')
   * const provider = await mp.resolve({ provider: { baseURL: 'http://localhost:1234/v1', model: 'phi-4' } })
   * // => { id: 'custom', apiMode: 'openai-chat-completions', auth: 'none', baseURL: 'http://localhost:1234/v1',
   * //      defaultModel: 'phi-4', model: 'phi-4', apiKey: undefined, providerOptions: {}, transport }
   * const byId = await mp.resolve({ provider: 'openai', model: 'gpt-5.4' })   // model overrides the profile default
   *
   * // Send one request through it (this part needs a running server):
   * // for await (const event of provider.transport.stream({ model: provider.model, messages: [{ role: 'user', content: 'Hi' }] }, provider)) {
   * //   if (event.type === 'response') console.log(event.response.content)
   * // }
   * ```
   */
  async resolve(options: ModelProviderResolveOptions = {}): Promise<ResolvedModelProvider> {
    const input = options.provider ?? this.requireDefaultId()
    const profile = this.profileFromInput(input)

    // The `local` provider is backed by a llama-server this machine may not have
    // running yet — make sure it is healthy (spawning it on first use) and let the
    // llamaServer feature's configuration win over the static profile defaults.
    if (profile.id === 'local') {
      const llama = this.container.feature('llamaServer') as any
      profile.baseURL = await llama.ensureChatServer()
      profile.defaultModel = llama.chatModelId
    }
    const providerOptions = { ...(profile.providerOptions ?? {}), ...(options.providerOptions ?? {}) }
    const apiKey = this.resolveApiKey(profile)
    const transport = this.transports.get(profile.apiMode) ?? new NotImplementedTransport(profile.apiMode)

    return {
      ...profile,
      apiKey,
      providerOptions,
      model: options.model ?? (typeof input === 'object' && input && 'model' in input ? input.model : undefined) ?? profile.defaultModel ?? 'gpt-5.4-mini',
      transport,
    }
  }

  private profileFromInput(input: ModelProviderInput): ModelProviderProfile {
    if (typeof input === 'string') {
      const profile = this.get(input)
      if (!profile) throw new Error(`Unknown model provider: ${input}`)
      return profile
    }

    if ('baseURL' in input && !input.apiMode) {
      const inline = input as ModelProviderInlineInput
      return {
        id: inline.id ?? 'custom',
        apiMode: 'openai-chat-completions',
        auth: inline.auth ?? (inline.apiKey || inline.apiKeyEnv ? 'apiKey' : 'none'),
        baseURL: inline.baseURL,
        apiKey: inline.apiKey,
        apiKeyEnv: inline.apiKeyEnv,
        headers: inline.headers,
        defaultModel: inline.model,
      }
    }

    return cloneProfile(input as ModelProviderProfile)
  }

  private resolveApiKey(profile: ModelProviderProfile): string | undefined {
    if (profile.auth === 'none' || profile.auth === 'claudeSessionController' || profile.auth === 'antigravity' || profile.auth === 'codex') return undefined
    if (profile.apiKey) return profile.apiKey
    if (profile.apiKeyEnv) return process.env[profile.apiKeyEnv]
    return undefined
  }

  private updateProfile(id: string, updates: Partial<ModelProviderProfile>) {
    const profile = this.get(id)
    if (!profile) throw new Error(`Unknown model provider: ${id}`)
    this.registerProfile({ ...profile, ...updates, id })
    return this
  }

  private summarizeProfile(profile: ModelProviderProfile): ModelProviderSummary {
    return {
      id: profile.id,
      label: profile.label,
      apiMode: profile.apiMode,
      auth: profile.auth,
      defaultModel: profile.defaultModel,
      baseURL: profile.baseURL,
      hasApiKey: !!(profile.apiKey || (profile.apiKeyEnv && process.env[profile.apiKeyEnv])),
      apiKeyEnv: profile.apiKeyEnv,
      transportAvailable: this.hasTransport(profile.apiMode),
    }
  }
}

export default ModelProviders
