import { z } from 'zod'
import { commands, CommandOptionsSchema } from 'luca'
import type { ContainerContext } from 'luca'

declare module 'luca' {
  interface AvailableCommands {
    tryManual: ReturnType<typeof commands.registerHandler>
  }
}

// The manual parser is framework source. A non-literal specifier keeps the VM
// bundler from inlining the framework, so this command runs only under lucadev.
async function importSource(specifier: string): Promise<any> {
  return import(specifier)
}

const MANUALS_DIR = 'apps/desktop/assistants/lucaArchitect/manuals'

export const argsSchema = CommandOptionsSchema.extend({
  model: z.string().default('sonnet').describe('Model the coding agent uses for every step'),
  'base-url': z.string().optional().describe('Anthropic-compatible server the coding agent talks to instead of Anthropic, with no /v1 (for a local model)'),
  'auth-token': z.string().default('local').describe('Token sent to --base-url'),
  'time-limit': z.number().default(15).describe('Minutes one step may take before it counts as blocked'),
  answers: z.string().optional().describe('JSON file: an array with the person\'s answer for each step that asks first (null for the others)'),
  list: z.boolean().default(false).describe('List the manuals that can be tried'),
})

type StepStats = {
  step: number
  title: string
  built: boolean
  reason: string
  timedOut: boolean
  minutes: number
  costUsd: number | null
  turns: number | null
  toolCalls: number
  describeCalls: number
  evalCalls: number
  scaffoldCalls: number
  refused: number
  errors: Array<{ tool: string; input: string; error: string }>
}

/** Read one step's Claude Code events: the final text, the cost, and every tool call that failed. */
function readEvents(text: string) {
  const calls = new Map<string, { tool: string; input: string }>()
  const stats = { result: '', lastText: '', costUsd: null as number | null, turns: null as number | null, toolCalls: 0, describeCalls: 0, evalCalls: 0, scaffoldCalls: 0, refused: 0, errors: [] as StepStats['errors'] }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let event: any
    try { event = JSON.parse(line) } catch { continue }
    if (event.type === 'result') {
      stats.result = String(event.result ?? '')
      stats.costUsd = typeof event.total_cost_usd === 'number' ? event.total_cost_usd : stats.costUsd
      stats.turns = typeof event.num_turns === 'number' ? event.num_turns : stats.turns
      continue
    }
    const parts = Array.isArray(event.message?.content) ? event.message.content : []
    for (const part of parts) {
      if (part.type === 'text' && event.type === 'assistant') stats.lastText = String(part.text ?? '')
      if (part.type === 'tool_use') {
        stats.toolCalls++
        const command = String(part.input?.command ?? '')
        if (/\bluca\s+describe\b/.test(command)) stats.describeCalls++
        if (/\bluca\s+eval\b/.test(command)) stats.evalCalls++
        if (/\bluca\s+scaffold\b/.test(command)) stats.scaffoldCalls++
        calls.set(part.id, { tool: part.name, input: (command || JSON.stringify(part.input ?? {})).slice(0, 300) })
      }
      if (part.type === 'tool_result' && part.is_error) {
        const call = calls.get(part.tool_use_id) ?? { tool: '?', input: '' }
        const body = typeof part.content === 'string' ? part.content : (part.content ?? []).map((c: any) => c.text ?? '').join('\n')
        // A refused shell command is the harness's permission mode, not trouble with Luca. Count it apart.
        if (/requires approval|permission to use|was blocked|haven't granted/i.test(String(body))) stats.refused++
        else stats.errors.push({ ...call, error: String(body).slice(0, 400) })
      }
    }
  }
  return stats
}

export async function tryManual(options: z.infer<typeof argsSchema>, context: ContainerContext) {
  const container = context.container as any
  const fs = container.feature('fs')
  const print = (text: string) => container.ui.print(text)

  const ids = (await fs.readdir(MANUALS_DIR) as string[]).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, ''))
  const id = String(options._[1] ?? '')
  if (options.list || !id) {
    print('Manuals:')
    ids.forEach((name) => print(`- ${name}`))
    return
  }
  if (!ids.includes(id)) throw new Error(`No manual named ${id} in ${MANUALS_DIR}`)

  const manualLib = await importSource(container.paths.resolve('src/workbench/manual.ts'))
  const manual = await manualLib.parseManual(id, String(await fs.readFileAsync(`${MANUALS_DIR}/${id}.md`)))

  fs.ensureFolder('attempts')
  const prefix = `manual-${id}-attempt-`
  const attempt = (await fs.readdir('attempts') as string[]).filter((name) => name.startsWith(prefix) && !name.endsWith('-logs')).length + 1
  const project = container.paths.resolve('attempts', `${prefix}${attempt}`)
  const logs = `${project}-logs`
  fs.ensureFolder(project)
  fs.ensureFolder(logs)

  // A step that asks first needs the person's answer. With no answers file, take the manual's own suggestion.
  const given: Array<string | null> = options.answers ? await fs.readJsonAsync(options.answers) : []
  const answers: string[] = manual.steps.map((step: any, i: number) =>
    step.ask ? (given[i] ?? `You pick. Take the suggestion in this question: ${step.ask}`) : '')

  print(`Manual: ${manual.title} (${manual.steps.length} steps), model ${options.model}`)
  print(`Project: ${project}`)

  await container.proc.spawnAndCapture('luca', ['bootstrap', '.'], { cwd: project })

  // Claude Code also calls small and sub-agent models by alias. On another server each alias must mean the same model.
  const server = options['base-url'] ? ['--base-url', options['base-url'], '--auth-token', options['auth-token']] : []
  if (options['base-url']) {
    for (const alias of ['HAIKU', 'SONNET', 'OPUS']) process.env[`ANTHROPIC_DEFAULT_${alias}_MODEL`] = options.model
  }

  const results: StepStats[] = []
  for (let number = 1; number <= manual.steps.length; number++) {
    const step = manual.steps[number - 1]
    const promptFile = `${logs}/step-${number}-prompt.md`
    const eventsFile = `${logs}/step-${number}-events.ndjson`
    const lessons = [
      `Housekeeping, before your final report: append a section \`## Step ${number}\` to \`LESSONS.md\` in the project root.`,
      'Three to eight lines: what you guessed wrong, which commands or APIs failed and why, and the one thing in the project instructions or skills that would have saved you the most time.',
      'If nothing went wrong, write "No trouble." Then give the report the task asks for.',
      // Nobody answers a headless agent: a turn that ends on "waiting for the background job" ends the step with no report.
      'Run every command in the foreground and wait for it to end, however long it takes. Do not end your turn before the RESULT line.',
    ].join(' ')
    await fs.writeFileAsync(promptFile, `${manualLib.stepPrompt(manual, number, '', answers)}\n\n${lessons}\n`)

    print(`Step ${number} of ${manual.steps.length}: ${step.title}`)
    const started = Date.now()
    const run = container.proc.spawnAndCapture('luca', [
      'prompt', 'claude', promptFile,
      '--model', options.model,
      '--in-folder', project,
      '--events-file', eventsFile,
      '--out-file', `${logs}/step-${number}-session.md`,
      '--dont-touch-file',
      ...server,
    ], {})
    let timer: any
    const limit = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), options['time-limit'] * 60_000) })
    const outcome = await Promise.race([run.then(() => 'done' as const).catch(() => 'done' as const), limit])
    clearTimeout(timer)

    const events = readEvents(fs.existsSync(eventsFile) ? String(await fs.readFileAsync(eventsFile)) : '')
    const text = events.result || events.lastText
    const report = manualLib.readReport(text)
    // No result line at all is not a pass: the agent stopped without saying it built the step.
    const said = /RESULT:\s*(built|blocked)/i.test(text)
    const stats: StepStats = {
      step: number,
      title: step.title,
      built: outcome === 'done' && said && report.built,
      reason: outcome === 'timeout' ? `no answer in ${options['time-limit']} minutes` : !said ? 'the agent ended with no RESULT line' : report.reason,
      timedOut: outcome === 'timeout',
      minutes: Math.round((Date.now() - started) / 6000) / 10,
      costUsd: events.costUsd,
      turns: events.turns,
      toolCalls: events.toolCalls,
      describeCalls: events.describeCalls,
      evalCalls: events.evalCalls,
      scaffoldCalls: events.scaffoldCalls,
      refused: events.refused,
      errors: events.errors,
    }
    results.push(stats)
    await fs.writeFileAsync(`${logs}/step-${number}-report.md`, text)
    await fs.writeJsonAsync(`${logs}/summary.json`, { manual: id, model: options.model, baseUrl: options['base-url'] ?? null, project, steps: results })
    print(`  ${stats.built ? 'built' : `blocked: ${stats.reason}`} · ${stats.minutes} min · ${stats.toolCalls} tool calls · ${stats.errors.length} errors${stats.costUsd != null ? ` · $${stats.costUsd.toFixed(2)}` : ''}`)
    if (!stats.built) break
  }

  const builtCount = results.filter((r) => r.built).length
  print(`${builtCount} of ${manual.steps.length} steps built. Logs: ${logs}`)
  // spawnAndCapture children can keep the event loop alive after a timeout.
  process.exit(builtCount === manual.steps.length ? 0 : 1)
}

export default {
  description: 'Run a desktop manual step by step through a coding agent in a fresh project, and log where it struggles.',
  argsSchema,
  handler: tryManual,
}
