// Replays a recorded manual build the way Luca Desktop shows it: the booklet
// on the left, the chat on the right. The booklet is the app's own page code
// (booklet.js, baked from luca). The chat replays a try-manual run.
// The site frame (nav, cover, parts box, footer) is drawn here, not in the page
// shell, because luca bake-manual-demos rewrites every shell.

import { boot, icon } from '/assets/bricks.js'

const EXCALIDRAW = '0.18.1'
const REACT = '19.2.4'

const data = JSON.parse(document.getElementById('manual-data').textContent)
const { manual, steps, run } = data
const prefersDark = () => window.matchMedia('(prefers-color-scheme: dark)').matches

// The app's canvas gives the booklet an excalidraw() helper. This one loads the same version from a CDN.
async function excalidraw(target, skeletons, options) {
  window.EXCALIDRAW_ASSET_PATH = `https://unpkg.com/@excalidraw/excalidraw@${EXCALIDRAW}/dist/prod/`
  if (!document.querySelector('link[data-excalidraw]')) {
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = `https://unpkg.com/@excalidraw/excalidraw@${EXCALIDRAW}/dist/prod/index.css`
    link.setAttribute('data-excalidraw', '')
    document.head.appendChild(link)
  }
  const deps = `?deps=react@${REACT},react-dom@${REACT}`
  const [X, R, { createRoot }] = await Promise.all([
    import(`https://esm.sh/@excalidraw/excalidraw@${EXCALIDRAW}${deps}`),
    import(`https://esm.sh/react@${REACT}`),
    import(`https://esm.sh/react-dom@${REACT}/client${deps}`),
  ])
  const api = await new Promise((resolve) => {
    const props = { theme: prefersDark() ? 'dark' : 'light', ...(options || {}), excalidrawAPI: resolve, initialData: { elements: [], appState: { viewBackgroundColor: 'transparent' } } }
    if (target.__root) target.__root.unmount()
    target.__root = createRoot(target)
    target.__root.render(R.createElement(X.Excalidraw, props))
  })
  // Labels are measured when elements are made: wait for the font first, or they are sized to a fallback.
  const deadline = Date.now() + 3000
  const has = (f) => [...document.fonts].some((x) => x.family.replace(/["']/g, '') === f)
  while (!has('Excalifont') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
  await Promise.race([document.fonts.load('20px "Assistant"').catch(() => null), new Promise((r) => setTimeout(r, 800))])
  api.updateScene({ elements: X.convertToExcalidrawElements(skeletons) })
  return api
}

// ---------- page frame ----------

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
const builtAll = steps.length === manual.pages.length - 1 && steps.every((s) => s.built)
const totalSec = steps.reduce((n, s) => n + (s.seconds || 0), 0)
const totalCost = steps.reduce((n, s) => n + (s.costUsd || 0), 0)
const model = run.model === 'sonnet' ? 'Claude Sonnet' : run.model

const builtCount = steps.filter((s) => s.built).length
// Brick colours follow the booklet's colour for each kind of piece.
const BRICK = { feature: 'blue', client: 'teal', server: 'purple', command: 'green', endpoint: 'orange', assistant: 'yellow', selector: 'pink', file: 'slate' }
const parts = manual.pieces.map((p) => `<li title="${esc(p.note || '')}">${icon(BRICK[p.kind] || 'grey', 2, 1)}<span class="qty">1x</span><span>${esc(p.label)}</span></li>`).join('')

const app = document.getElementById('app')
app.innerHTML = `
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
<section class="cover lw-cover">
  <div class="wrap">
    <div>
      <a class="lw-back" href="/manuals/">&larr; All manuals</a>
      <div class="set-tag"><span class="num">Manual</span><span>${manual.pages.length - 1} steps · ${manual.pieces.length} pieces</span></div>
      <h1>${esc(manual.title)}</h1>
      <p class="lede">${esc(manual.description)}</p>
      <div class="box-facts">
        <div><b>${builtCount} of ${manual.pages.length - 1}</b>steps built</div>
        <div><b>${Math.max(1, Math.round(totalSec / 60))} min</b>${esc(model)}</div>
      </div>
    </div>
    <div class="parts"><div class="parts-title"><span>Pieces needed</span><span>${manual.pieces.length}</span></div><ul>${parts}</ul></div>
  </div>
</section>
<div class="lw">
  <div class="lw-body">
    <section class="lw-tile lw-book">
      <header class="lw-head"><span>Manual</span><span class="lw-sub">${esc(manual.id)}</span></header>
      <div class="lw-stage" id="stage"></div>
    </section>
    <section class="lw-tile lw-chat">
      <header class="lw-head"><span>Chat</span><span class="lw-sub">manual:${esc(manual.id)}</span></header>
      <div class="ch-log" id="log" aria-live="polite"></div>
      <div class="ch-bar">
        <button class="ch-btn ch-primary" data-c="play">Play the build</button>
        <button class="ch-btn" data-c="speed" title="Replay speed">1×</button>
        <button class="ch-btn" data-c="all">Show everything</button>
      </div>
    </section>
  </div>
  <p class="lw-note">A recording, not a live chat. ${esc(model)} built each step in a fresh project with <code>luca try-manual</code>,
  ${steps.filter((s) => s.built).length} of ${manual.pages.length - 1} steps, in ${Math.max(1, Math.round(totalSec / 60))} minutes for $${totalCost.toFixed(2)}.
  ${builtAll ? '' : 'It stops where the next step needs your own sign-in or decision. '}In the app, the lucaArchitect assistant does this work on your machine.</p>
</div>
<section class="closing">
  <div class="wrap">
    <h2>Build it yourself.</h2>
    <p>This manual is a recipe in Luca Desktop. Open the app, pick the recipe, and follow the steps.</p>
    <p><a class="btn" href="/desktop/">Get Luca Desktop</a> <a class="btn ghost" href="/manuals/">All manuals</a></p>
  </div>
</section>
<footer class="foot">
  <div class="wrap">
    <span>Luca · Lightweight Universal Conversational Architecture</span>
    <span><a href="/story/">Story</a> · <a href="/cli/">CLI</a> · <a href="/sdk/">SDK</a> · <a href="/desktop/">Desktop</a> · <a href="/gym/">Gym</a> · <a href="https://github.com/soederpop/luca">GitHub</a></span>
  </div>
</footer>`
boot()

const log = document.getElementById('log')
const stage = document.getElementById('stage')

// ---------- booklet ----------

const place = { current: 1, finished: false, statuses: steps.map(() => 'pending').concat(Array(Math.max(0, manual.pages.length - 1 - steps.length)).fill('pending')), viewing: 0, activity: '', turn: 0, architect: model, answers: [] }
const show = () => window.manual && window.manual.show(manual, { ...place, statuses: [...place.statuses], answers: [...place.answers] })
const turnTo = (n) => { place.viewing = n; place.turn++; show() }

function emit(name, msg) {
  if (name !== 'manual') return
  if (msg.build) playStep()
  if (msg.viewing != null) {
    place.viewing = msg.viewing
    const head = log.querySelector(`[data-step="${msg.viewing}"]`)
    if (head) head.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
}

window.mountBooklet(stage, emit, excalidraw)
show()

// ---------- chat ----------

/** Just enough markdown for an agent's replies: fences, headings, lists, bold, code. */
function md(text) {
  const out = []
  const blocks = String(text).split(/(```[\s\S]*?```)/g)
  for (const block of blocks) {
    if (block.startsWith('```')) {
      out.push(`<pre><code>${esc(block.replace(/^```[^\n]*\n?/, '').replace(/```$/, ''))}</code></pre>`)
      continue
    }
    for (const para of block.split(/\n{2,}/)) {
      const lines = para.split('\n').filter((l) => l.trim())
      if (!lines.length) continue
      if (lines.every((l) => /^\s*([-*]|\d+\.)\s/.test(l))) {
        const tag = /^\s*\d+\./.test(lines[0]) ? 'ol' : 'ul'
        out.push(`<${tag}>${lines.map((l) => `<li>${inline(l.replace(/^\s*([-*]|\d+\.)\s/, ''))}</li>`).join('')}</${tag}>`)
      } else if (/^#{1,6}\s/.test(lines[0]) && lines.length === 1) {
        out.push(`<h4>${inline(lines[0].replace(/^#+\s/, ''))}</h4>`)
      } else if (lines.every((l) => l.trim().startsWith('|'))) {
        out.push(`<pre class="ch-table">${esc(lines.join('\n'))}</pre>`)
      } else {
        out.push(`<p>${lines.map(inline).join('<br>')}</p>`)
      }
    }
  }
  return out.join('')
}
function inline(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
}

function add(html, cls) {
  const el = document.createElement('div')
  el.className = cls
  el.innerHTML = html
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80
  log.appendChild(el)
  if (atBottom || playing) log.scrollTop = log.scrollHeight
  return el
}

function toolHtml(item) {
  const out = item.output ? `<pre class="ch-out${item.error ? ' ch-err' : ''}">${esc(item.output)}</pre>` : ''
  return `<details><summary><span class="ch-tname">${esc(item.tool)}</span><code>${esc(item.summary || '')}</code>${item.error ? '<span class="ch-flag">error</span>' : ''}</summary><pre class="ch-in">${esc(item.input)}</pre>${out}</details>`
}

function stepHead(step) {
  const prompt = manual.prompts[step.number - 1] || ''
  return `<div class="ch-who">You</div><p>Build step ${step.number}: <strong>${esc(step.title)}</strong></p>${prompt ? `<details class="ch-prompt"><summary>What the builder is asked</summary>${md(prompt)}</details>` : ''}`
}

function resultHtml(step) {
  const bits = [step.seconds != null ? `${step.seconds} s` : '', step.turns != null ? `${step.turns} turns` : '', step.costUsd != null ? `$${step.costUsd.toFixed(2)}` : ''].filter(Boolean).join(' · ')
  return step.built
    ? `<b>Step ${step.number} built</b> <span>${bits}</span>`
    : `<b>Stopped at step ${step.number}</b> <span>${bits}</span>${step.reason ? `<p>${inline(step.reason)}</p>` : ''}`
}

add(`<div class="ch-who">Manual</div>${md(`This manual builds **${manual.title}** in ${manual.pages.length - 1} steps from ${manual.pieces.length} pieces. ${manual.description}\n\nPress **Play the build** to watch ${model} build it, or **Start building** in the booklet to go one step at a time.`)}`, 'ch-msg ch-bot')

// ---------- replay ----------

const SPEEDS = [1, 3, 10]
let speed = 1
let playing = false
let mode = 'step'
let stepIdx = 0
let itemIdx = -1
let timer = 0
const bar = document.querySelector('.ch-bar')
const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches

function setButtons() {
  const done = stepIdx >= steps.length || (stepIdx > 0 && !steps[stepIdx - 1].built && itemIdx < 0)
  const play = bar.querySelector('[data-c=play]')
  play.textContent = playing ? 'Pause' : done ? 'Replay from the start' : itemIdx >= 0 || stepIdx > 0 ? 'Keep playing' : 'Play the build'
  bar.querySelector('[data-c=speed]').textContent = `${speed}×`
  bar.querySelector('[data-c=all]').disabled = done && !playing
}

function delayFor(item) {
  if (!item) return 700
  const base = item.kind === 'text' ? Math.min(2600, 500 + item.text.length * 9) : 420
  return still ? 0 : base / speed
}

function tick() {
  clearTimeout(timer)
  if (!playing) return
  const step = steps[stepIdx]
  if (!step) return stop()
  if (itemIdx < 0) {
    add(stepHead(step), 'ch-msg ch-me')
    log.lastChild.dataset.step = String(step.number)
    place.current = step.number
    place.statuses[step.number - 1] = 'building'
    if (manual.pages[step.number] && manual.pages[step.number].ask) place.answers[step.number - 1] = 'You pick: take the suggestion.'
    turnTo(step.number)
    itemIdx = 0
    timer = setTimeout(tick, still ? 0 : 900 / speed)
    return
  }
  const item = step.items[itemIdx]
  if (item) {
    if (item.kind === 'text') add(`<div class="ch-who">${esc(model)}</div>${md(item.text)}`, 'ch-msg ch-bot')
    else { add(toolHtml(item), 'ch-tool'); place.activity = `${item.tool} ${item.summary || ''}`.slice(0, 60); show() }
    itemIdx++
    timer = setTimeout(tick, delayFor(step.items[itemIdx]))
    return
  }
  // The step is over.
  add(resultHtml(step), `ch-result ${step.built ? 'ok' : 'stop'}`)
  place.statuses[step.number - 1] = step.built ? 'done' : 'failed'
  place.activity = ''
  stepIdx++
  itemIdx = -1
  if (step.built && stepIdx < manual.pages.length - 1) place.current = stepIdx + 1
  if (step.built && stepIdx >= manual.pages.length - 1) { place.finished = true; turnTo(0) } else show()
  if (!step.built || stepIdx >= steps.length || mode === 'step') return stop()
  timer = setTimeout(tick, still ? 0 : 1400 / speed)
}

function start(m) { mode = m; playing = true; setButtons(); tick() }
function stop() { playing = false; clearTimeout(timer); setButtons() }

function reset() {
  stop()
  stepIdx = 0; itemIdx = -1
  while (log.children.length > 1) log.lastChild.remove()
  place.current = 1; place.finished = false; place.activity = ''; place.answers = []
  place.statuses = place.statuses.map(() => 'pending')
  turnTo(0)
}

function playStep() {
  if (playing) return
  if (stepIdx >= steps.length) return
  start('step')
}

function showAll() {
  stop()
  const s = speed
  speed = Infinity
  playing = true
  mode = 'all'
  // Run the replay with no waits.
  while (playing) {
    const before = [stepIdx, itemIdx]
    const step = steps[stepIdx]
    if (!step) break
    tickNow()
    if (before[0] === stepIdx && before[1] === itemIdx) break
  }
  speed = s
  stop()
  log.scrollTop = 0
}
function tickNow() {
  const real = window.setTimeout
  window.setTimeout = () => 0
  try { tick() } finally { window.setTimeout = real }
}

bar.addEventListener('click', (e) => {
  const b = e.target.closest('button')
  if (!b) return
  const what = b.dataset.c
  if (what === 'play') {
    if (playing) return stop()
    if (stepIdx >= steps.length || (stepIdx > 0 && !steps[stepIdx - 1].built)) { reset(); return start('all') }
    start('all')
  } else if (what === 'speed') {
    speed = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length]
    setButtons()
  } else if (what === 'all') {
    showAll()
  }
})
setButtons()
