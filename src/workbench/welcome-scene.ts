/**
 * The `luca-welcome` guide scene: the first thing a new user sees in Luca
 * Desktop. It is page code for the guide canvas (see `Guides.scenes`).
 *
 * It shows the website's hero: a small stack of bricks, drawn once as SVG,
 * that snaps together one time with a CSS transition. Beside it are the
 * brick logo, the node's card body typed out, and the node's choices as
 * buttons. "Skip" (or Enter, Space, Escape) shows all the text at once, and
 * so does a second visit in the same page.
 *
 * Keep it light. Nothing here runs each frame: the bricks move by one CSS
 * transition and the text by one timer. An earlier scene redrew a filtered
 * SVG on every frame and made the whole canvas slow.
 *
 * The brick drawing is a port of the website's `assets/bricks.js` (the
 * site is a separate repo, so this is a copy: same shape, colors and stack).
 */

/** The scene's name in a guide file: `scene: luca-welcome`. */
export const WELCOME_SCENE = 'luca-welcome'

const CSS = `
.lw { position: absolute; inset: 0; overflow: auto; display: grid; grid-template-columns: minmax(0, 46fr) minmax(0, 54fr); align-items: center; background: var(--al-surface, #f4efe4); color: var(--al-text, #1a1815); font: 16px/1.6 var(--al-font-sans, "Helvetica Neue", Helvetica, Arial, sans-serif); -webkit-font-smoothing: antialiased; }
.lw-art { padding: 32px 8px 32px 40px; box-sizing: border-box; }
.lw-bricks { display: block; width: 100%; height: auto; max-height: 78vh; overflow: visible; }
.lw-bricks text { font: 12px var(--al-font-mono, "SFMono-Regular", Menlo, monospace); fill: var(--al-text, #1a1815); }
.lw-bricks .lead { stroke: var(--al-text, #1a1815); stroke-width: 1; fill: none; }
.lw-bricks .piece { transition: transform .9s cubic-bezier(.3,1.4,.5,1); }
.lw-copy { padding: 40px 56px 40px 24px; box-sizing: border-box; }
.lw-mark { display: flex; align-items: center; gap: 12px; font-size: 40px; font-weight: 800; letter-spacing: -.03em; line-height: 1; margin-bottom: 24px; }
.lw-mark svg { width: 46px; height: 42px; overflow: visible; }
.lw-text { max-width: 560px; min-height: 1.6em; }
.lw-text p { margin: 0 0 14px; color: var(--al-text-body, #3a3630); }
.lw-text p:first-child { color: var(--al-text, #1a1815); font-size: 19px; line-height: 1.45; }
.lw-ask { max-width: 560px; margin-top: 12px; opacity: 0; transition: opacity .3s ease; pointer-events: none; }
.lw-ask.on { opacity: 1; pointer-events: auto; }
.lw-prompt { font-weight: 600; margin: 6px 0 14px; }
.lw-buttons { display: flex; flex-wrap: wrap; gap: 10px; }
.lw-button { font: inherit; font-size: 15px; font-weight: 600; padding: 11px 18px; border-radius: 3px; border: 2px solid var(--al-text, #1a1815); background: transparent; color: var(--al-text, #1a1815); cursor: pointer; }
.lw-button:hover { background: var(--al-inset, rgba(127,127,127,.15)); }
.lw-button.primary { background: #d7301f; border-color: #d7301f; color: #fff; }
.lw-button.primary:hover { background: #c02a1b; }
.lw-skip { position: absolute; right: 18px; bottom: 14px; font: 12px var(--al-font-mono, "SFMono-Regular", Menlo, monospace); color: var(--al-text-muted, #645d52); background: none; border: 0; cursor: pointer; padding: 6px 8px; }
.lw.done .lw-skip { display: none; }
.lw.busy { pointer-events: none; }
.lw.busy .lw-ask { opacity: .5; }
@media (prefers-color-scheme: dark) {
  .lw { background: var(--al-surface, #171512); color: var(--al-text, #f1ebdd); }
  .lw-bricks text { fill: var(--al-text, #f1ebdd); }
  .lw-bricks .lead { stroke: var(--al-text, #f1ebdd); }
  .lw-text p { color: var(--al-text-body, #cfc7b6); }
  .lw-text p:first-child { color: var(--al-text, #f1ebdd); }
  .lw-button { border-color: var(--al-text, #f1ebdd); color: var(--al-text, #f1ebdd); }
  .lw-skip { color: var(--al-text-muted, #b1a895); }
}
@media (max-width: 760px) {
  .lw { grid-template-columns: 1fr; align-items: start; }
  .lw-art { padding: 20px 24px 0; }
  .lw-bricks { max-height: 34vh; }
  .lw-copy { padding: 16px 24px 48px; }
}
@media (prefers-reduced-motion: reduce) {
  .lw-bricks .piece, .lw-ask { transition: none; }
}
`

// The page code. It is a plain string: no backticks and no dollar-brace inside.
const PAGE = String.raw`
{
  const root = document.getElementById('guide')
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (!document.getElementById('lw-css')) {
    const css = document.createElement('style')
    css.id = 'lw-css'
    css.textContent = __CSS__
    document.head.appendChild(css)
  }

  // The website's brick: a block with one square tab on each cell, in isometric view.
  const COLORS = { red: '#d7301f', blue: '#1d5fc4', yellow: '#f2b705', green: '#1f8a52', purple: '#7a4bc4', plate: '#c9c2b3' }
  const INK = '#1a1815'
  const COS = Math.cos(Math.PI / 6)
  const shade = (hex, f) => {
    const n = parseInt(hex.slice(1), 16)
    const ch = (v) => Math.max(0, Math.min(255, Math.round(v * f)))
    return '#' + ((1 << 24) | (ch(n >> 16) << 16) | (ch((n >> 8) & 255) << 8) | ch(n & 255)).toString(16).slice(1)
  }
  const iso = (x, y, z, U) => [(x - y) * COS * U, (x + y) * 0.5 * U - z * U]
  const poly = (pts, fill, sw) => '<polygon points="' + pts.map((p) => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ') + '" fill="' + fill + '" stroke="' + INK + '" stroke-width="' + sw + '" stroke-linejoin="round"/>'
  const box = (x, y, z, w, d, h, color, U, sw) => {
    const P = (a, b, c) => iso(a, b, c, U)
    const top = [P(x, y, z + h), P(x + w, y, z + h), P(x + w, y + d, z + h), P(x, y + d, z + h)]
    const left = [P(x, y + d, z), P(x + w, y + d, z), P(x + w, y + d, z + h), P(x, y + d, z + h)]
    const right = [P(x + w, y, z), P(x + w, y + d, z), P(x + w, y + d, z + h), P(x + w, y, z + h)]
    return poly(left, shade(color, 0.82), sw) + poly(right, shade(color, 0.66), sw) + poly(top, color, sw)
  }
  const brick = (p, U, sw) => {
    const color = COLORS[p.color]
    let s = box(p.x, p.y, p.z, p.w, p.d, p.h, color, U, sw)
    const cells = []
    for (let i = 0; i < p.w; i++) for (let j = 0; j < p.d; j++) cells.push([i, j])
    cells.sort((a, b) => a[0] + a[1] - (b[0] + b[1]))
    for (const c of cells) s += box(p.x + c[0] + 0.25, p.y + c[1] + 0.25, p.z + p.h, 0.5, 0.5, 0.22, color, U, sw * 0.9)
    return s
  }

  // The website's hero stack: an app built from five bricks on a plate.
  const U = 30
  const pieces = [
    { x: 0, y: 0, z: 0, w: 4, d: 3, h: 0.4, color: 'plate', label: 'your project' },
    { x: 0, y: 0, z: 0.4, w: 4, d: 3, h: 1.1, color: 'blue', label: 'express · web server' },
    { x: 1, y: 0, z: 1.5, w: 3, d: 3, h: 1.1, color: 'yellow', label: 'sqlite · database' },
    { x: 1, y: 0, z: 2.6, w: 3, d: 2, h: 1.1, color: 'green', label: 'scheduler · on a clock' },
    { x: 2, y: 0, z: 3.7, w: 2, d: 2, h: 1.1, color: 'purple', label: 'internetMail · a door in' },
    { x: 2, y: 0, z: 4.8, w: 2, d: 1, h: 1.1, color: 'red', label: 'assistant · the brain' },
  ]
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  pieces.forEach((p, i) => {
    p.lift = i * 1.1 * U
    for (const zz of [p.z, p.z + p.h + 0.3 + i * 1.1]) for (const c of [[0, 0], [p.w, 0], [p.w, p.d], [0, p.d]]) {
      const q = iso(p.x + c[0], p.y + c[1], zz, U)
      minX = Math.min(minX, q[0]); maxX = Math.max(maxX, q[0]); minY = Math.min(minY, q[1]); maxY = Math.max(maxY, q[1])
    }
  })
  let body = ''
  for (const p of pieces) {
    const a = iso(p.x + p.w, p.y, p.z + p.h * 0.6, U)
    const tx = Math.max(a[0] + 18, maxX + 14)
    body += '<g class="piece" style="transform: translateY(' + -p.lift + 'px)">' + brick(p, U, 1.3) +
      '<polyline class="lead" points="' + a[0].toFixed(1) + ',' + a[1].toFixed(1) + ' ' + (a[0] + 10).toFixed(1) + ',' + (a[1] - 8).toFixed(1) + ' ' + tx.toFixed(1) + ',' + (a[1] - 8).toFixed(1) + '"/>' +
      '<text x="' + (tx + 4).toFixed(1) + '" y="' + (a[1] - 4).toFixed(1) + '">' + p.label + '</text></g>'
  }
  const view = [minX - 20, minY - 20, maxX - minX + 220, maxY - minY + 40].map((v) => v.toFixed(0)).join(' ')
  const logo = '<svg viewBox="-24 -26 48 44" aria-hidden="true">' + brick({ x: -1, y: -1, z: 0, w: 2, d: 2, h: 1, color: 'red' }, 12, 1.4) + '</svg>'

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
  const paragraphs = String(card.body || '').split(/\n\s*\n/).map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean)

  const wrap = document.createElement('div')
  wrap.className = 'lw'
  wrap.innerHTML =
    '<div class="lw-art"><svg class="lw-bricks" viewBox="' + view + '" role="img" aria-label="An app built from bricks">' + body + '</svg></div>' +
    '<div class="lw-copy"><div class="lw-mark" aria-label="Luca">' + logo + '<span>luca</span></div><div class="lw-text"></div>' +
    '<div class="lw-ask"><div class="lw-prompt"></div><div class="lw-buttons"></div></div></div>' +
    '<button class="lw-skip" type="button">Skip</button>'
  root.classList.remove('g-busy')
  root.replaceChildren(wrap)

  const text = wrap.querySelector('.lw-text')
  const ask = wrap.querySelector('.lw-ask')
  wrap.querySelector('.lw-prompt').textContent = card.prompt || ''
  const buttons = wrap.querySelector('.lw-buttons')
  ;(card.choices || []).forEach((label, i) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'lw-button' + (i === 0 ? ' primary' : '')
    b.textContent = label
    b.onclick = () => { wrap.classList.add('busy'); emit('guide', { choice: i, label }) }
    buttons.appendChild(b)
  })
  ;(card.actions || []).forEach((a) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'lw-button'
    b.textContent = a.label
    b.onclick = () => {
      const bridge = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.alHost
      if (bridge) bridge.postMessage({ kind: 'open', uri: a.open })
    }
    buttons.appendChild(b)
  })

  const alive = () => root.contains(wrap)
  const snap = () => { for (const g of wrap.querySelectorAll('.piece')) g.style.transform = 'translateY(0px)' }
  let finished = false
  let timer = 0

  const finish = () => {
    if (finished) return
    finished = true
    clearInterval(timer)
    window.__lucaWelcomeSeen = true
    snap()
    text.innerHTML = paragraphs.map((p) => '<p>' + esc(p) + '</p>').join('')
    ask.classList.add('on')
    wrap.classList.add('done')
  }

  // One timer types the text: a few letters each tick, a short rest after each paragraph.
  const type = () => {
    let p = 0
    let n = 0
    let rest = 0
    let el = null
    timer = setInterval(() => {
      if (!alive()) { clearInterval(timer); return }
      if (rest > 0) { rest--; return }
      if (p >= paragraphs.length) { finish(); return }
      if (!el) { el = document.createElement('p'); el.appendChild(document.createTextNode('')); text.appendChild(el) }
      const full = paragraphs[p]
      n = Math.min(full.length, n + 4)
      el.firstChild.nodeValue = full.slice(0, n)
      if (n >= full.length) { p++; n = 0; el = null; rest = 8 }
    }, 40)
  }

  wrap.querySelector('.lw-skip').onclick = finish
  const onKey = (e) => {
    if (!alive()) { window.removeEventListener('keydown', onKey); return }
    if (!finished && (e.key === 'Enter' || e.key === ' ' || e.key === 'Escape')) { e.preventDefault(); finish() }
  }
  window.addEventListener('keydown', onKey)

  if (reduce || window.__lucaWelcomeSeen) finish()
  else {
    // The one movement: the bricks start apart and snap together, as on the website.
    setTimeout(() => { if (alive()) snap() }, 600)
    setTimeout(() => { if (alive() && !finished) type() }, 900)
  }
}
`

/**
 * The page code of the welcome scene. `card` is in scope: `body` is typed
 * out (blank lines cut paragraphs), `prompt` and `choices` become the
 * question and its buttons, `actions` open tiles.
 */
export function welcomeScene(): string {
	return PAGE.replace('__CSS__', () => JSON.stringify(CSS))
}
