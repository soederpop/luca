/**
 * The `luca-welcome` guide scene: the first thing a new user sees in Luca
 * Desktop. It is page code for the guide canvas (see `Guides.scenes`).
 *
 * The container from the website builds itself tray by tray, the page splits
 * in two, and the node's card body is typed out beside it. Then the node's
 * choices show as buttons. A click on "Skip" (or Enter, Space, Escape) goes
 * straight to the end, and so does a second visit in the same page.
 *
 * The drawing is the website's own `container-scene.js`, imported as text, so
 * the app and the site cannot drift. It runs with no chapters on the page and
 * leaves `window.lucaContainerScene` for this code to move by time.
 */
import containerScene from '../../container-scene.js' with { type: 'text' }

/** The scene's name in a guide file: `scene: luca-welcome`. */
export const WELCOME_SCENE = 'luca-welcome'

const CSS = `
.lw { position: absolute; inset: 0; overflow: hidden; background: #151719; color: #f0f1ee; font: 16px/1.6 "Helvetica Neue", Helvetica, Arial, sans-serif; -webkit-font-smoothing: antialiased; }
.lw-art { position: absolute; left: 0; top: 0; bottom: 0; width: 100%; transform: translateY(-9%); transition: width .9s cubic-bezier(.2,.7,.2,1), height .9s cubic-bezier(.2,.7,.2,1), transform .9s cubic-bezier(.2,.7,.2,1); }
.lw-art svg { display: block; width: 100%; height: 100%; overflow: visible; }
.lw-art text { font-family: "SFMono-Regular", Consolas, Menlo, monospace; }
.lw-art .module-label { font-size: 9px; }
.lw-art .layer-label { font-size: 11px; }
.lw-art .lid-title { font: 500 38px "Helvetica Neue", Helvetica, Arial, sans-serif; letter-spacing: -2px; }
.lw-copy { position: absolute; right: 0; top: 0; bottom: 0; width: 56%; box-sizing: border-box; padding: 40px 56px 40px 24px; display: flex; flex-direction: column; justify-content: center; opacity: 0; transform: translateX(18px); transition: opacity .6s ease .35s, transform .6s ease .35s; overflow: auto; }
.lw.split .lw-art { width: 44%; transform: none; }
.lw.split .lw-copy { opacity: 1; transform: none; }
.lw-mark { font-size: 44px; font-weight: 700; letter-spacing: -3px; line-height: 1; margin-bottom: 26px; }
.lw-mark span { display: inline-block; width: 7px; height: 7px; background: #f0f1ee; margin-left: 6px; }
.lw-text { max-width: 560px; min-height: 1.6em; }
.lw-text p { margin: 0 0 14px; color: #c9cdd0; }
.lw-text p:first-child { color: #f0f1ee; font-size: 19px; line-height: 1.45; }
.lw-caret { display: inline-block; width: 8px; height: 1.05em; margin-left: 2px; vertical-align: text-bottom; background: #c4d4df; animation: lw-blink 1s steps(1) infinite; }
@keyframes lw-blink { 50% { opacity: 0 } }
.lw-ask { max-width: 560px; margin-top: 12px; opacity: 0; transform: translateY(8px); transition: opacity .45s ease, transform .45s ease; pointer-events: none; }
.lw-ask.on { opacity: 1; transform: none; pointer-events: auto; }
.lw-prompt { font-weight: 600; margin: 6px 0 14px; color: #f0f1ee; }
.lw-buttons { display: flex; flex-wrap: wrap; gap: 10px; }
.lw-button { font: inherit; font-size: 15px; font-weight: 600; padding: 11px 18px; border-radius: 3px; border: 1px solid #444a50; background: transparent; color: #f0f1ee; cursor: pointer; transition: border-color .12s, background .12s; }
.lw-button:hover { border-color: #c4d4df; background: #1c1f22; }
.lw-button.primary { background: #f0f1ee; border-color: #f0f1ee; color: #151719; }
.lw-button.primary:hover { background: #fff; border-color: #fff; }
.lw-button:active { transform: translateY(1px); }
.lw-skip { position: absolute; right: 18px; bottom: 14px; font: 12px "SFMono-Regular", Consolas, Menlo, monospace; color: #a4a9ad; background: none; border: 0; cursor: pointer; padding: 6px 8px; }
.lw-skip:hover { color: #f0f1ee; }
.lw.done .lw-skip { display: none; }
.lw.busy { pointer-events: none; }
.lw.busy .lw-ask { opacity: .5; }
@media (max-width: 760px) {
  .lw.split .lw-art { width: 100%; height: 38%; bottom: auto; }
  .lw-copy { width: 100%; top: 38%; padding: 16px 24px 40px; justify-content: flex-start; }
}
@media (prefers-reduced-motion: reduce) {
  .lw-art, .lw-copy, .lw-ask { transition: none; }
  .lw-caret { animation: none; }
}
`

/**
 * The page code of the welcome scene. `card` is in scope: `body` is typed
 * out (blank lines cut paragraphs), `prompt` and `choices` become the
 * question and its buttons, `actions` open tiles.
 */
export function welcomeScene(): string {
	return `
{
  const root = document.getElementById('guide')
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (!document.getElementById('lw-css')) {
    const css = document.createElement('style')
    css.id = 'lw-css'
    css.textContent = ${JSON.stringify(CSS)}
    document.head.appendChild(css)
  }
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
  const paragraphs = String(card.body || '').split(/\\n\\s*\\n/).map((p) => p.replace(/\\s+/g, ' ').trim()).filter(Boolean)

  const wrap = document.createElement('div')
  wrap.className = 'lw'
  wrap.innerHTML =
    '<div class="lw-art"><svg class="scene-canvas" id="container-scene" viewBox="20 0 760 880" role="img" aria-label="The Luca container: eight trays of components that stack into one box"></svg></div>' +
    '<div class="lw-copy"><div class="lw-mark" aria-label="Luca">luca<span aria-hidden="true"></span></div><div class="lw-text"></div>' +
    '<div class="lw-ask"><div class="lw-prompt"></div><div class="lw-buttons"></div></div></div>' +
    '<button class="lw-skip" type="button">Skip</button>'
  root.classList.remove('g-busy')
  root.replaceChildren(wrap)

  // The website's scene: it finds #container-scene, builds it, and leaves window.lucaContainerScene.
  ${containerScene}
  const scene = window.lucaContainerScene
  const parts = scene ? scene.parts() : []
  const lid = scene ? scene.lid() : null
  const last = parts.length - 1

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
  const easeOut = (t) => 1 - Math.pow(1 - Math.min(1, Math.max(0, t)), 3)
  let finished = false
  let typed = false

  const showAll = () => {
    text.innerHTML = paragraphs.map((p) => '<p>' + esc(p) + '</p>').join('')
    typed = true
    ask.classList.add('on')
    wrap.classList.add('done')
  }

  // The stack breathes while the page is up: each tray opens in turn, as on the website's scroll.
  const idle = (from) => {
    if (!scene) return
    if (reduce) { scene.draw(0); return }
    const span = 2600
    const loop = (now) => {
      if (!alive()) return
      const t = (now - from) / span
      const cycle = last * 2
      const at = cycle ? t % cycle : 0
      scene.draw(at <= last ? at : cycle - at)
      requestAnimationFrame(loop)
    }
    requestAnimationFrame(loop)
  }

  const finish = () => {
    if (finished) return
    finished = true
    window.__lucaWelcomeSeen = true
    wrap.classList.add('split')
    for (const part of parts) part.node.style.opacity = ''
    if (lid) lid.style.opacity = ''
    showAll()
    idle(performance.now())
  }

  const type = () => {
    let p = 0
    let n = 0
    let wait = 0
    let before = performance.now()
    let el = null
    const caret = document.createElement('span')
    caret.className = 'lw-caret'
    const step = (now) => {
      if (!alive() || finished) return
      const dt = now - before
      before = now
      if (wait > 0) { wait -= dt; requestAnimationFrame(step); return }
      if (p >= paragraphs.length) { caret.remove(); typed = true; ask.classList.add('on'); wrap.classList.add('done'); window.__lucaWelcomeSeen = true; finished = true; return }
      if (!el) { el = document.createElement('p'); text.appendChild(el); el.appendChild(document.createTextNode('')); el.appendChild(caret) }
      const full = paragraphs[p]
      n = Math.min(full.length, n + Math.max(1, Math.round(dt * 0.075)))
      el.firstChild.nodeValue = full.slice(0, n)
      const ch = full[n - 1]
      if (n >= full.length) { p++; n = 0; el = null; wait = 420 }
      else if (ch === '.' || ch === '?') wait = 180
      else if (ch === ',') wait = 70
      requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  }

  wrap.querySelector('.lw-skip').onclick = finish
  const onKey = (e) => {
    if (!alive()) { window.removeEventListener('keydown', onKey); return }
    if (!finished && (e.key === 'Enter' || e.key === ' ' || e.key === 'Escape')) { e.preventDefault(); finish() }
  }
  window.addEventListener('keydown', onKey)

  if (reduce || window.__lucaWelcomeSeen || !scene) finish()
  else {
    // Build: trays drop in from above, the execution tray first, then the lid seats.
    const order = []
    for (let i = last; i >= 0; i--) order.push({ node: parts[i].node, z: (last - i) * scene.pitch })
    order.push({ node: lid, z: parts.length * scene.pitch })
    const stagger = 190
    const fall = 560
    const drop = 420
    for (const item of order) { item.node.style.opacity = '0'; item.node.setAttribute('transform', 'translate(0 ' + -(item.z + drop) + ')') }
    const began = performance.now() + 250
    const total = stagger * (order.length - 1) + fall
    const build = (now) => {
      if (!alive() || finished) return
      const t = now - began
      order.forEach((item, i) => {
        const k = easeOut((t - i * stagger) / fall)
        item.node.style.opacity = String(Math.min(1, k * 1.6))
        item.node.setAttribute('transform', 'translate(0 ' + -(item.z + drop * (1 - k)) + ')')
      })
      if (t < total + 700) { requestAnimationFrame(build); return }
      for (const item of order) item.node.style.opacity = ''
      wrap.classList.add('split')
      idle(performance.now() + 900)
      setTimeout(() => { if (alive() && !finished) type() }, 1100)
    }
    requestAnimationFrame(build)
  }
}
`
}
