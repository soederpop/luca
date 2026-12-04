import { z } from 'zod'
import { commands, CommandOptionsSchema } from 'luca'
import type { ContainerContext } from 'luca'

declare module 'luca' {
  interface AvailableCommands {
    bakeManualDemos: ReturnType<typeof commands.registerHandler>
  }
}

// Framework source, loaded by a non-literal specifier so the VM bundler leaves it alone (see try-manual).
async function importSource(specifier: string): Promise<any> {
  return import(specifier)
}

const MANUALS_DIR = 'apps/desktop/assistants/lucaArchitect/manuals'

export const argsSchema = CommandOptionsSchema.extend({
  out: z.string().describe('Folder to write the demo pages into, e.g. the website\'s public/manuals'),
  attempts: z.string().default('attempts').describe('Folder that holds the try-manual runs'),
  scrub: z.string().default('~/.luca/publish-scrub.txt').describe('Private scrub rules, kept out of the repo: "pattern => replacement" rewrites, a bare pattern fails the bake'),
})

/** One thing in the replayed chat. */
type ChatItem =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; tool: string; summary: string; input: string; output: string; error: boolean }

type StepReplay = {
  number: number
  title: string
  built: boolean
  reason: string
  seconds: number | null
  costUsd: number | null
  turns: number | null
  items: ChatItem[]
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more characters)` : s)

/**
 * Makes a log safe to publish. The runs happened in a real home folder, so
 * paths and the account name show up in commands, tool output and `ls -la`.
 */
function makeScrubber(project: string, repo: string, home: string, user: string, emails: string[], extra: Array<[RegExp, string]>) {
  const rules: Array<[RegExp | string, string]> = [
    // A coding agent's scratch folder: the folder name encodes the project path and a session id.
    [/\/private\/tmp\/claude-\d+\/[^/\s"'`]+\/[0-9a-f-]{36}\//g, '/tmp/'],
    [/\/private\/tmp\/claude-\d+\//g, '/tmp/'],
    [/\/private\/var\/folders\/[^/\s"'`]+\/[^/\s"'`]+\/T\b/g, '/tmp'],
    [/\/private\/tmp\b/g, '/tmp'],
    // The harness names every folder the author's session could reach when it refuses a command.
    [/(working directories for this session)[^\n]*?(\.|$)/gm, "$1: '~/my-project'."],
    [project, '~/my-project'],
    [repo, '~/luca'],
    [repo.replace(home, '~'), '~/luca'],
    [home, '~'],
    [new RegExp(`\\b${user}\\b`, 'g'), 'you'],
    // Key shapes, in case a run printed one.
    [/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-REDACTED'],
    [/\b(gh[pousr]_[A-Za-z0-9]{20,})/g, 'REDACTED'],
    [/\bxox[abpr]-[A-Za-z0-9-]{10,}/g, 'REDACTED'],
    [/\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g, 'REDACTED-BOT-TOKEN'],
    [/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, 'REDACTED'],
    [/(Bearer\s+)[A-Za-z0-9._~+/-]{20,}/g, '$1REDACTED'],
    [/^(\s*[A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Z0-9_]*\s*=\s*)\S+/gm, '$1REDACTED'],
    // The author's own addresses. Sample data uses made-up ones, which stay.
    ...emails.map((e): [string, string] => [e, 'you@example.com']),
    ...extra,
  ]
  return (text: string) => {
    let out = String(text ?? '')
    for (const [pattern, to] of rules) out = typeof pattern === 'string' ? out.split(pattern).join(to) : out.replace(pattern, to)
    return out
  }
}

const OUTSIDE_HOME = /~\/(?!my-project\b|luca\b)[\w@.]/

/**
 * The publisher's own scrub list, kept outside the repo so its words never
 * land in public source. One rule per line: `pattern => replacement` rewrites
 * text, a bare `pattern` is forbidden and fails the bake if any page still
 * has it. Patterns are case-insensitive regular expressions. `#` starts a comment.
 */
async function readPrivateRules(fs: any, file: string) {
  const replace: Array<[RegExp, string]> = []
  const forbid: RegExp[] = []
  if (!fs.existsSync(file)) return { replace, forbid }
  for (const raw of String(await fs.readFileAsync(file)).split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const [pattern, to] = line.split(/\s+=>\s+/)
    if (to != null) replace.push([new RegExp(pattern!, 'gi'), to])
    else forbid.push(new RegExp(pattern!, 'i'))
  }
  return { replace, forbid }
}

/** A one-line label for a tool call, the way the app's activity line names it. */
function toolSummary(tool: string, input: any, scrub: (s: string) => string): string {
  const pick = input?.command ?? input?.file_path ?? input?.path ?? input?.pattern ?? input?.url ?? input?.query ?? input?.description ?? ''
  const one = scrub(String(pick)).replace(/^~\/my-project\//, '').split('\n')[0]
  return one.length > 140 ? `${one.slice(0, 139)}…` : one
}

function toolInput(tool: string, input: any, scrub: (s: string) => string): string {
  if (input?.command) return scrub(String(input.command))
  if (tool === 'Write' && input?.content != null) return scrub(String(input.content))
  if (tool === 'Edit' && input?.new_string != null) return scrub(`- ${String(input.old_string ?? '').split('\n').join('\n- ')}\n+ ${String(input.new_string).split('\n').join('\n+ ')}`)
  return scrub(JSON.stringify(input ?? {}, null, 2))
}

/** Turn one step's Claude Code events into chat items: the agent's words and its tool calls with their results. */
function readStep(text: string, scrub: (s: string) => string) {
  const items: ChatItem[] = []
  const byId = new Map<string, Extract<ChatItem, { kind: 'tool' }>>()
  const out = { items, seconds: null as number | null, costUsd: null as number | null, turns: null as number | null }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let event: any
    try { event = JSON.parse(line) } catch { continue }
    if (event.type === 'result') {
      out.seconds = typeof event.duration_ms === 'number' ? Math.round(event.duration_ms / 1000) : null
      out.costUsd = typeof event.total_cost_usd === 'number' ? event.total_cost_usd : null
      out.turns = typeof event.num_turns === 'number' ? event.num_turns : null
      continue
    }
    // Sub-agent traffic would read as noise in the main chat.
    if (event.parent_tool_use_id) continue
    if (event.type !== 'assistant' && event.type !== 'user') continue
    const parts = Array.isArray(event.message?.content) ? event.message.content : []
    for (const part of parts) {
      if (event.type === 'assistant' && part.type === 'text' && String(part.text ?? '').trim()) {
        items.push({ kind: 'text', text: scrub(part.text) })
      } else if (event.type === 'assistant' && part.type === 'tool_use') {
        const item = { kind: 'tool' as const, tool: String(part.name), summary: toolSummary(part.name, part.input, scrub), input: clip(toolInput(part.name, part.input, scrub), 4000), output: '', error: false }
        byId.set(part.id, item)
        items.push(item)
      } else if (part.type === 'tool_result') {
        const item = byId.get(part.tool_use_id)
        if (!item) continue
        const body = typeof part.content === 'string' ? part.content : (part.content ?? []).map((c: any) => c.text ?? '').join('\n')
        const clean = scrub(body)
        // Output that shows the author's home beyond the project and the framework is theirs, not the demo's.
        item.output = OUTSIDE_HOME.test(clean) || OUTSIDE_HOME.test(item.input) ? '(output hidden: it showed files outside the project)' : clip(clean, 2500)
        item.error = !!part.is_error
      }
    }
  }
  return out
}

/** The best run of a manual: the most steps built, then the latest attempt. */
async function bestRun(fs: any, attemptsDir: string, id: string) {
  const prefix = `manual-${id}-attempt-`
  const names = (await fs.readdir(attemptsDir) as string[]).filter((n) => n.startsWith(prefix) && n.endsWith('-logs'))
  let best: { logs: string; project: string; summary: any; built: number; attempt: number } | null = null
  for (const name of names) {
    const logs = `${attemptsDir}/${name}`
    if (!fs.existsSync(`${logs}/summary.json`)) continue
    const summary = await fs.readJsonAsync(`${logs}/summary.json`)
    const built = (summary.steps ?? []).filter((s: any) => s.built === true).length
    const attempt = Number(name.slice(prefix.length).replace(/-logs$/, ''))
    if (!best || built > best.built || (built === best.built && attempt > best.attempt)) best = { logs, project: logs.replace(/-logs$/, ''), summary, built, attempt }
  }
  return best
}

const esc = (s: string) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string))
// JSON inside a script tag: a "</script" in the data would end the tag early.
const scriptJson = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c')

function head(title: string, description: string, path: string) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}" />
<link rel="canonical" href="https://luca-js.soederpop.com/manuals/${path}" />
<link rel="stylesheet" href="/manuals/kit.css" />
<link rel="stylesheet" href="/manuals/player.css" />
</head>`
}

function manualPage(data: any) {
  return `${head(`${data.manual.title} · Luca manual`, data.manual.description, `${data.manual.id}/`)}
<body class="al-page">
<script id="manual-data" type="application/json">${scriptJson(data)}</script>
<div id="app"></div>
<script src="/manuals/booklet.js"></script>
<script type="module" src="/manuals/player.js"></script>
</body>
</html>
`
}

// The index wears the site's look (site.css, fonts, nav, footer); the manual pages get theirs from player.js and player.css.
const CARD_COLORS = ['red', 'blue', 'yellow', 'green', 'orange', 'purple', 'teal', 'pink']

function indexPage(rows: any[]) {
  const good = rows.filter((r) => r.built === r.steps).length
  const cards = rows.map((r, i) => `<a class="manual" href="/manuals/${esc(r.id)}/" style="--c:var(--${CARD_COLORS[i % CARD_COLORS.length]})">
  <span class="m-no">${String(i + 1).padStart(2, '0')}</span>
  <span class="m-steps">${r.steps} steps · ${r.pieces} pieces</span>
  <b>${esc(r.title)}</b>
  <span class="m-desc">${esc(r.description)}</span>
  <span class="m-run" data-tone="${r.built === r.steps ? 'good' : 'stop'}">${r.built === r.steps ? `Built all ${r.steps} steps` : `Built ${r.built} of ${r.steps}: stopped for your sign-in`} · ${esc(r.model)} · ${r.minutes} min</span>
</a>`).join('\n')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Luca: Instruction manuals</title>
<meta name="description" content="Every recipe in Luca Desktop, built step by step by an AI model, replayed as it happened." />
<link rel="canonical" href="https://luca-js.soederpop.com/manuals/" />
<meta property="og:type" content="website" />
<meta property="og:site_name" content="Luca" />
<meta property="og:url" content="https://luca-js.soederpop.com/manuals/" />
<meta property="og:title" content="Luca: Instruction manuals" />
<meta property="og:description" content="Every recipe in Luca Desktop, built step by step by an AI model, replayed as it happened." />
<meta property="og:image" content="https://luca-js.soederpop.com/assets/og-manuals.png" />
<meta property="og:image:width" content="1200" />
<meta property="og:image:height" content="630" />
<meta property="og:image:alt" content="Luca instruction manuals: ${rows.length} recipes, built step by step." />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="Luca: Instruction manuals" />
<meta name="twitter:description" content="Every recipe in Luca Desktop, built step by step by an AI model, replayed as it happened." />
<meta name="twitter:image" content="https://luca-js.soederpop.com/assets/og-manuals.png" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Archivo:wght@400;600;700&family=Archivo+Black&family=IBM+Plex+Mono:wght@400;600;700&display=swap" rel="stylesheet" />
<link rel="stylesheet" href="/assets/site.css" />
<style>
  .shelf { padding: 0 0 80px; border-bottom: 2px solid var(--rule); }
  .manuals { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 18px; }
  .manual { position: relative; display: flex; flex-direction: column; gap: 8px; padding: 18px 18px 16px; background: var(--card); border: 2px solid var(--rule); border-top: 10px solid var(--c); text-decoration: none; box-shadow: 6px 6px 0 var(--rule); transition: transform .12s, box-shadow .12s; }
  .manual:hover { transform: translate(-2px, -2px); box-shadow: 8px 8px 0 var(--rule); }
  .manual:focus-visible { outline: 3px solid var(--red); outline-offset: 3px; }
  .m-no { position: absolute; top: 12px; right: 14px; font-family: var(--display); font-size: 28px; line-height: 1; color: var(--muted); }
  .m-steps { font-family: var(--mono); font-size: 12px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
  .manual b { font-family: var(--display); font-weight: 400; font-size: 22px; line-height: 1.12; letter-spacing: -0.015em; padding-right: 44px; }
  .m-desc { color: var(--muted); font-size: 15.5px; line-height: 1.45; flex: 1; }
  .m-run { font-family: var(--mono); font-size: 12.5px; padding-top: 10px; border-top: 2px dashed var(--rule); display: flex; gap: 8px; align-items: baseline; }
  .m-run::before { content: "✓"; flex: none; width: 18px; height: 18px; display: grid; place-items: center; font-weight: 700; font-size: 11px; color: #fff; background: var(--green); border: 2px solid var(--rule); }
  .m-run[data-tone=stop]::before { content: "!"; background: var(--yellow); color: #1a1815; }
</style>
</head>
<body>

<header class="bar">
  <div class="wrap">
    <a class="logo" href="/"><i data-logo></i><span>luca</span></a>
    <nav>
      <a href="/story/">Story</a>
      <a href="/cli/">CLI</a>
      <a href="/sdk/">SDK</a>
      <a href="/desktop/">Desktop</a>
      <a href="/manuals/" aria-current="page">Manuals</a>
      <a href="/gym/">Gym</a>
      <a href="/local/">Browser AI</a>
      <a href="https://github.com/soederpop/luca">GitHub</a>
    </nav>
  </div>
</header>

<section class="cover" style="border-bottom:0">
  <div class="wrap" style="grid-template-columns:1fr">
    <div>
      <div class="set-tag"><span class="num">Manuals</span><span>${rows.length} recipes · Luca Desktop</span></div>
      <h1>Instruction manuals.</h1>
      <p class="lede" style="max-width:58ch">Each recipe in Luca Desktop is a manual: pieces, then steps that snap them together. We gave every manual to Claude Sonnet in a fresh project, one step at a time, and recorded what it did. Open one to replay the build.</p>
      <div class="box-facts"><div><b>${rows.length}</b>manuals</div><div><b>${good}</b>built every step</div><div><b>${rows.length - good}</b>stopped for your sign-in</div></div>
    </div>
  </div>
</section>

<section class="shelf">
  <div class="wrap">
    <div class="manuals">
${cards}
    </div>
  </div>
</section>

<section class="closing">
  <div class="wrap">
    <h2>Build one yourself.</h2>
    <p>Every manual is a recipe in Luca Desktop. Open the app, pick a recipe, and follow the steps.</p>
    <p><a class="btn" href="/desktop/" style="background:var(--ink);color:var(--paper);font-weight:700">Get Luca Desktop</a></p>
  </div>
</section>

<footer class="foot">
  <div class="wrap">
    <span>Luca · Lightweight Universal Conversational Architecture</span>
    <span><a href="/story/">Story</a> · <a href="/cli/">CLI</a> · <a href="/sdk/">SDK</a> · <a href="/desktop/">Desktop</a> · <a href="/gym/">Gym</a> · <a href="https://github.com/soederpop/luca">GitHub</a></span>
  </div>
</footer>

<script type="module">
import { boot } from '/assets/bricks.js'
boot()
</script>
</body>
</html>
`
}

export async function bakeManualDemos(options: z.infer<typeof argsSchema>, context: ContainerContext) {
  const container = context.container as any
  const fs = container.feature('fs')
  const os = container.feature('os')
  const print = (text: string) => container.ui.print(text)

  const manualLib = await importSource(container.paths.resolve('src/workbench/manual.ts'))
  const { MANUAL_PAGE_JS } = await importSource(container.paths.resolve('src/workbench/manual-page.ts'))
  const { desktopKitCss } = await importSource(container.paths.resolve('src/web/desktop/css.ts'))

  const out = container.paths.resolve(options.out)
  const attemptsDir = container.paths.resolve(options.attempts)
  const home = os.homedir
  const user = home.split('/').pop() as string
  const git = await container.proc.spawnAndCapture('git', ['config', '--get-all', 'user.email'], {})
  const emails = String(git.stdout ?? '').split('\n').map((s) => s.trim()).filter(Boolean)
  const scrubFile = options.scrub.replace(/^~(?=\/)/, home)
  const rules = await readPrivateRules(fs, scrubFile)
  if (!fs.existsSync(scrubFile)) print(`No private scrub rules at ${options.scrub}: only paths, account name and key shapes get cleaned`)
  fs.ensureFolder(out)

  const ids = (await fs.readdir(MANUALS_DIR) as string[]).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, '')).sort()
  const rows: any[] = []
  for (const id of ids) {
    const manual = await manualLib.parseManual(id, String(await fs.readFileAsync(`${MANUALS_DIR}/${id}.md`)))
    const run = await bestRun(fs, attemptsDir, id)
    if (!run) { print(`skip ${id}: no run in ${options.attempts}`); continue }
    const scrub = makeScrubber(run.project, container.cwd, home, user, emails, rules.replace)

    const steps: StepReplay[] = []
    for (const [i, stat] of (run.summary.steps ?? []).entries()) {
      const number = i + 1
      const file = `${run.logs}/step-${number}-events.ndjson`
      const read = readStep(fs.existsSync(file) ? String(await fs.readFileAsync(file)) : '', scrub)
      steps.push({
        number,
        title: manual.steps[i]?.title ?? stat.title ?? `Step ${number}`,
        built: stat.built === true,
        reason: scrub(String(stat.reason ?? '')),
        seconds: read.seconds,
        costUsd: read.costUsd ?? stat.costUsd ?? null,
        turns: read.turns,
        items: read.items,
      })
    }

    const data = {
      manual: {
        id: manual.id,
        title: manual.title,
        description: manual.description,
        pieces: manual.pieces,
        connections: manualLib.manualConnections(manual),
        pages: manualLib.manualPages(manual),
        prompts: manual.steps.map((s: any) => s.prompt),
      },
      run: { model: String(run.summary.model ?? ''), attempt: run.attempt },
      steps,
    }
    fs.ensureFolder(`${out}/${id}`)
    await fs.writeFileAsync(`${out}/${id}/index.html`, manualPage(data))

    const seconds = steps.reduce((n, s) => n + (s.seconds ?? 0), 0)
    rows.push({ id, title: manual.title, description: manual.description, steps: manual.steps.length, pieces: manual.pieces.length, built: steps.filter((s) => s.built).length, model: data.run.model, minutes: Math.max(1, Math.round(seconds / 60)) })
    print(`${id}: attempt ${run.attempt}, ${run.built} of ${manual.steps.length} built, ${steps.reduce((n, s) => n + s.items.length, 0)} chat items`)
  }

  // The app evals the booklet code as a function body with these globals; the player calls it the same way.
  await fs.writeFileAsync(`${out}/booklet.js`, `// Built from luca src/workbench/manual-page.ts. Do not edit: run luca bake-manual-demos.\nwindow.mountBooklet = function (stage, emit, excalidraw) {\n${MANUAL_PAGE_JS}\n}\n`)
  await fs.writeFileAsync(`${out}/kit.css`, desktopKitCss())
  await fs.writeFileAsync(`${out}/index.html`, indexPage(rows))

  // Last gate: nothing private may leave this machine.
  const leaks: string[] = []
  const addresses = new Set<string>()
  for (const row of rows) {
    const html = String(await fs.readFileAsync(`${out}/${row.id}/index.html`))
    if (html.includes(home) || html.includes('/private/') || new RegExp(`\\b${user}\\b`).test(html) || emails.some((e) => html.includes(e)) || rules.forbid.some((r) => r.test(html))) leaks.push(row.id)
    // Sample data should only use made-up domains. Anything else gets a human look.
    for (const m of html.matchAll(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g)) if (!/\.(example|test)$|@example\.(com|org|net)$/i.test(m[0])) addresses.add(m[0])
  }
  if (leaks.length) throw new Error(`Private data left in: ${leaks.join(', ')}`)
  if (addresses.size) print(`Check these addresses are made up: ${[...addresses].sort().join(', ')}`)
  print(`Wrote ${rows.length} manuals to ${out}`)
}

export default {
  description: 'Bake each desktop manual and its best try-manual run into a static replay page for the website.',
  argsSchema,
  handler: bakeManualDemos,
}
