import { z } from 'zod'
import { Feature, FeatureStateSchema, FeatureOptionsSchema } from 'luca'

declare module 'luca' {
  interface AvailableFeatures {
    assistantTrace: typeof AssistantTrace
  }
}

export const AssistantTraceStateSchema = FeatureStateSchema.extend({
  attached: z.number().default(0).describe('How many assistants are being traced in this process'),
})
export type AssistantTraceState = z.infer<typeof AssistantTraceStateSchema>

export const AssistantTraceOptionsSchema = FeatureOptionsSchema.extend({
  root: z.string().default('logs/traces').describe('Folder, relative to the project, that holds one subfolder per traced thread'),
  maxResultChars: z.number().default(200_000).describe('Tool results longer than this are cut, with a note, so one giant result cannot bloat the trace'),
})
export type AssistantTraceOptions = z.infer<typeof AssistantTraceOptionsSchema>

/** One line in a thread's events.jsonl. */
export type TraceEvent = {
  ts: number
  turn: number
  type: 'turnStart' | 'turnEnd' | 'user' | 'reasoning' | 'toolCall' | 'toolResult' | 'toolError' | 'response' | 'attached'
  [key: string]: any
}

export type TraceSummary = {
  id: string
  assistant: string
  thread: string
  startedAt: number
  updatedAt: number
  turns: number
  toolCalls: number
  images: number
  bytes: number
}

const SAFE = /[^a-zA-Z0-9._-]+/g

/**
 * Records everything a Luca assistant sees and does, per thread, so a run can
 * be audited after the fact: the user's messages, the model's reasoning, each
 * tool call and its result, the response, and the exact images the model was
 * shown. Images are copied out of the data URLs the conversation injects, so
 * the trace shows the resized `look` and `zoom` crops the model received, not
 * the originals, and it survives the scratch folders being cleaned.
 *
 * Attach it from an assistant's hooks.ts `started` hook:
 * ```typescript
 * export async function started() {
 *   assistant.container.feature('assistantTrace').attach(assistant)
 * }
 * ```
 *
 * Read traces back with `list()` and `read(id)`; the `inspect.html` viewer and
 * the `/api/traces` endpoints are thin wrappers over those.
 *
 * @extends Feature
 */
export class AssistantTrace extends Feature<AssistantTraceState, AssistantTraceOptions> {
  static override shortcut = 'features.assistantTrace' as const
  static override stateSchema = AssistantTraceStateSchema
  static override optionsSchema = AssistantTraceOptionsSchema
  static override description = 'Per-thread audit trace of an assistant: reasoning, tool calls, results, and the images the model saw'
  static { Feature.register(this, 'assistantTrace') }

  get fs() {
    return this.container.feature('fs')
  }

  get root() {
    return this.container.paths.resolve(this.options.root)
  }

  /**
   * Start recording an assistant. Call once per assistant after `start()`, so
   * the conversation and thread id exist. A second call on the same assistant
   * is a no-op.
   *
   * @param assistant - A started Luca assistant
   * @returns The trace id its events are written under
   */
  attach(assistant: any): string {
    if (assistant.__traceId) return assistant.__traceId

    const conversation = assistant.conversation
    // `luca prompt` builds the assistant with the generic name "assistant" and
    // native sessions suffix it with the session key, so the folder is the
    // stable, readable identity.
    const folder = String(assistant.resolvedFolder || '').split('/').filter(Boolean).pop()
    const name = String(folder || assistant.name || 'assistant')
    const thread = String(assistant.currentThreadId || assistant.uuid || Date.now())
    const id = `${name}--${thread}`.replace(SAFE, '_')
    const traceDir = this.container.paths.resolve(this.root, id)
    const images = this.container.paths.resolve(traceDir, 'images')
    this.fs.ensureDir(images)
    assistant.__traceId = id

    let turn = 0
    let reasoning = ''
    let imageCount = 0

    const write = (event: Omit<TraceEvent, 'ts' | 'turn'>) => {
      const line = JSON.stringify({ ts: Date.now(), turn, ...event })
      this.fs.appendFileSync(this.container.paths.resolve(traceDir, 'events.jsonl'), line + '\n')
    }

    // Reasoning streams as deltas. Hold them until the model does something
    // (a tool call or an answer), so one block of thinking sits right before
    // the action it led to.
    const flushReasoning = () => {
      if (!reasoning.trim()) return
      write({ type: 'reasoning', text: reasoning })
      reasoning = ''
    }

    // The conversation injects images as user messages with data URLs. Save
    // the bytes to a file and keep the file name in the trace instead.
    const saveParts = (content: any) => {
      if (typeof content === 'string') return content
      if (!Array.isArray(content)) return content
      return content.map((part: any) => {
        if (part?.type !== 'image_url') return part
        const url: string = part.image_url?.url || ''
        const m = url.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i)
        if (!m) return { type: 'image', url }
        const ext = m[1].split('/')[1].replace('jpeg', 'jpg')
        imageCount += 1
        const file = `${String(imageCount).padStart(4, '0')}-${Date.now()}.${ext}`
        this.fs.writeFileSync(this.container.paths.resolve(images, file), Buffer.from(m[2], 'base64'))
        return { type: 'image', file, detail: part.image_url?.detail }
      })
    }

    const parseResult = (result: any) => {
      let value = result
      if (typeof result === 'string') {
        try { value = JSON.parse(result) } catch { value = result }
      }
      const text = typeof value === 'string' ? value : JSON.stringify(value)
      if (text.length > this.options.maxResultChars) {
        return { truncated: true, chars: text.length, head: text.slice(0, this.options.maxResultChars) }
      }
      return value
    }

    write({ type: 'attached', assistant: name, thread, model: conversation?.state?.get?.('model') ?? assistant.options?.model })

    conversation.on('turnStart', (info: any) => {
      turn = info?.turn ?? turn + 1
      write({ type: 'turnStart', isFollowUp: !!info?.isFollowUp })
    })
    // The conversation pushes tool images (and user-attached images) as a user
    // message with image_url parts, but only `pushMessage` sees that push: the
    // mid-turn injection after tool results never emits `userMessage`. Wrap
    // pushMessage to catch every image-bearing user message, and skip those in
    // the `userMessage` listener so a user-attached image is not written twice.
    const hasImages = (content: any) => Array.isArray(content) && content.some((p: any) => p?.type === 'image_url')
    const originalPush = conversation.pushMessage.bind(conversation)
    conversation.pushMessage = (message: any, ...rest: any[]) => {
      if (message?.role === 'user' && hasImages(message.content)) {
        flushReasoning()
        write({ type: 'user', content: saveParts(message.content) })
      }
      return originalPush(message, ...rest)
    }
    conversation.on('userMessage', (content: any) => {
      if (hasImages(content)) return
      flushReasoning()
      write({ type: 'user', content: saveParts(content) })
    })
    conversation.on('reasoning', (text: string) => { reasoning += text })

    // An Assistant installs its own tool executor on the conversation, and that
    // executor emits toolCall/toolResult/toolError on the assistant, never on
    // the conversation. The assistant also relays the conversation's own tool
    // events, so it is the one complete source; a bare conversation (no
    // assistant) emits them itself.
    const toolSource = typeof assistant.on === 'function' ? assistant : conversation
    toolSource.on('toolCall', (tool: string, args: any) => {
      flushReasoning()
      write({ type: 'toolCall', tool, args })
    })
    toolSource.on('toolResult', (tool: string, result: any) => {
      write({ type: 'toolResult', tool, result: parseResult(result) })
    })
    toolSource.on('toolError', (tool: string, error: any) => {
      write({ type: 'toolError', tool, error: String(error?.message || error) })
    })
    conversation.on('response', (text: string) => {
      flushReasoning()
      write({ type: 'response', text })
    })
    conversation.on('turnEnd', (info: any) => {
      flushReasoning()
      write({ type: 'turnEnd', hasToolCalls: !!info?.hasToolCalls })
    })

    this.state.set('attached', (this.state.get('attached') || 0) + 1)
    return id
  }

  /**
   * Summaries of every recorded thread, newest first.
   *
   * @returns One summary per trace folder
   */
  list(): TraceSummary[] {
    if (!this.fs.exists(this.root)) return []
    const out: TraceSummary[] = []
    for (const id of this.fs.readdirSync(this.root)) {
      const events = this.container.paths.resolve(this.root, id, 'events.jsonl')
      if (!this.fs.exists(events)) continue
      const lines = this.readEvents(id)
      if (!lines.length) continue
      const first = lines[0]!
      const last = lines[lines.length - 1]!
      const imagesDir = this.container.paths.resolve(this.root, id, 'images')
      out.push({
        id,
        assistant: first.assistant || id.split('--')[0],
        thread: first.thread || '',
        startedAt: first.ts,
        updatedAt: last.ts,
        turns: lines.filter((e) => e.type === 'turnStart').length,
        toolCalls: lines.filter((e) => e.type === 'toolCall').length,
        images: this.fs.exists(imagesDir) ? this.fs.readdirSync(imagesDir).length : 0,
        bytes: this.fs.statSync(events).size,
      })
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /**
   * Every event of one trace, in order. A line that fails to parse is skipped.
   *
   * @param id - A trace id from `list()`
   * @returns The events, or an empty array for an unknown id
   */
  readEvents(id: string): TraceEvent[] {
    const file = this.container.paths.resolve(this.root, this.safeId(id), 'events.jsonl')
    if (!this.fs.exists(file)) return []
    const text = this.fs.readFileSync(file, 'utf8') as string
    const out: TraceEvent[] = []
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try { out.push(JSON.parse(line)) } catch { /* a partial last line while a turn is being written */ }
    }
    return out
  }

  /**
   * Absolute path of one saved image in a trace, or null when it does not exist.
   * Both ids are sanitized so a request cannot reach outside the trace folder.
   *
   * @param id - A trace id
   * @param file - The image file name from an event's content part
   */
  imagePath(id: string, file: string): string | null {
    const path = this.container.paths.resolve(this.root, this.safeId(id), 'images', String(file).replace(SAFE, '_'))
    return this.fs.exists(path) ? path : null
  }

  private safeId(id: string) {
    return String(id).replace(SAFE, '_')
  }
}

export default AssistantTrace
