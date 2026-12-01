/**
 * The booklet page of an instruction manual (`manual.ts`).
 *
 * This is page code, a string the host evals in the manual's canvas, so the
 * tests can run the same text. It defines `window.manual.show(data, place)`:
 * `data` is the manual (pieces, arrows, pages), `place` is where the build
 * is. Calling it again only moves what changed.
 *
 * The picture is one Excalidraw scene, made once with every piece at its
 * slot in the finished model. A page is a set of offsets on top of that: a
 * piece not placed yet sits in the tray, and turning the page moves each
 * piece between the tray and its slot. Arrows fade in after the pieces land.
 *
 * The page keeps the page the reader looks at and tells the host with
 * `emit('manual', { viewing })`. The build button sends
 * `emit('manual', { build: true })`; the host turns that into a chat message.
 *
 * No backticks and no dollar-brace in the code below: it sits in a template
 * literal.
 */
export const MANUAL_PAGE_JS = String.raw`
if (!window.manual) {
  const CELL_W = 110, CELL_H = 78, STUD_W = 30, STUD_H = 11, TRAY_GAP = 22
  // A plain system font: the hand-drawn one is hard to read at this size, and this one needs no load.
  const FONT = 2
  // Excalidraw's own palette: it reads well on its light ground and through its dark-mode filter.
  const KIND = {
    feature: ['#1971c2', '#a5d8ff'], client: ['#0c8599', '#99e9f2'], server: ['#6741d9', '#d0bfff'],
    command: ['#2f9e44', '#b2f2bb'], endpoint: ['#e8590c', '#ffd8a8'], assistant: ['#f08c00', '#ffec99'],
    selector: ['#c2255c', '#fcc2d7'], file: ['#846358', '#eaddd7'], other: ['#495057', '#e9ecef'],
  }
  const colors = (kind) => KIND[kind] || KIND.other

  const css = document.createElement('style')
  css.id = 'manual-css'
  css.textContent = [
    '#canvas { display: none; }',
    '#manual { position: absolute; inset: 0; display: flex; flex-direction: column; gap: 10px; padding: 14px 16px 12px; box-sizing: border-box; font: var(--al-text-sm, 14px)/1.45 var(--al-font-sans, -apple-system, sans-serif); color: var(--al-text, #1a1a1f); -webkit-font-smoothing: antialiased; }',
    '.m-head { display: flex; align-items: center; gap: 16px; flex: none; }',
    '.m-num { flex: none; min-width: 58px; height: 58px; padding: 0 10px; box-sizing: border-box; border-radius: 12px; display: grid; place-items: center; font-size: 34px; font-weight: 750; line-height: 1; color: var(--al-accent-on, #fff); background: var(--al-accent, #3a7bd5); }',
    '.m-titles { flex: 1 1 auto; min-width: 0; }',
    '.m-kicker { font-size: 12.5px; letter-spacing: .07em; text-transform: uppercase; font-weight: 650; color: var(--al-text-muted, #7a7a86); }',
    '.m-title { margin: 2px 0 0; font-size: 24px; font-weight: 650; line-height: 1.2; letter-spacing: -.01em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.m-badge { flex: none; font-size: 14px; font-weight: 650; padding: 5px 11px; border-radius: 999px; border: 1px solid var(--al-border, #e2e2e6); color: var(--al-text-muted, #7a7a86); white-space: nowrap; }',
    '.m-badge[data-tone=good] { color: var(--al-good, #2f9e44); border-color: var(--al-good, #2f9e44); }',
    '.m-badge[data-tone=here] { color: var(--al-accent, #3a7bd5); border-color: var(--al-accent, #3a7bd5); }',
    '.m-badge[data-tone=busy] { color: var(--al-info, #3a7bd5); border-color: var(--al-info, #3a7bd5); animation: m-pulse 1.4s ease-in-out infinite; }',
    '.m-badge[data-tone=bad] { color: var(--al-bad, #d6336c); border-color: var(--al-bad, #d6336c); }',
    '.m-badge:empty { display: none; }',
    '@keyframes m-pulse { 50% { opacity: .45 } }',
    '.m-board { position: relative; flex: 1 1 auto; min-height: 180px; border: 1px solid var(--al-border, #e2e2e6); border-radius: 14px; overflow: hidden; background: var(--al-surface, #fff); }',
    '.m-draw { position: absolute; inset: 0; }',
    '.m-draw.m-wait { visibility: hidden; }',
    '.m-draw .layer-ui__wrapper, .m-draw .App-menu, .m-draw .App-bottom-bar, .m-draw .disable-zen-mode { display: none !important; }',
    '.m-text { flex: none; }',
    '.m-caption { color: var(--al-text-body, #3a3a44); font-size: 17px; line-height: 1.45; max-width: 900px; }',
    '.m-caption code, .m-done code, .m-ask code { font: 0.9em var(--al-font-mono, ui-monospace, Menlo, monospace); background: var(--al-inset, #f0f0f3); padding: 1px 5px; border-radius: 4px; }',
    '.m-ask { margin-top: 6px; padding: 7px 11px; border-left: 3px solid var(--al-accent, #3a7bd5); background: var(--al-inset, #f0f0f3); border-radius: 0 8px 8px 0; font-size: 15px; max-width: 900px; color: var(--al-text-body, #3a3a44); }',
    '.m-ask b { color: var(--al-text, #1a1a1f); }',
    '.m-ask:empty { display: none; }',
    '.m-done { margin-top: 4px; color: var(--al-text-muted, #7a7a86); font-size: 15px; max-width: 900px; }',
    '.m-parts { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }',
    '.m-part { display: inline-flex; align-items: center; gap: 8px; font-size: 14px; padding: 4px 11px 4px 5px; border-radius: 8px; border: 1px solid var(--al-border, #e2e2e6); color: var(--al-text-body, #3a3a44); }',
    '.m-part i { width: 26px; height: 16px; border-radius: 3px; border: 2px solid; box-sizing: border-box; }',
    '.m-part b { font-weight: 650; color: var(--al-text, #1a1a1f); }',
    '.m-part span { color: var(--al-text-muted, #7a7a86); }',
    '.m-activity { flex: none; height: 18px; font: 13px var(--al-font-mono, ui-monospace, Menlo, monospace); color: var(--al-text-muted, #7a7a86); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.m-pager { flex: none; display: flex; align-items: center; gap: 10px; }',
    '.m-pager button { font: inherit; font-size: 15px; font-weight: 600; color: var(--al-text, #1a1a1f); background: var(--al-surface, #fff); border: 1px solid var(--al-border, #e2e2e6); border-radius: 9px; padding: 9px 16px; cursor: pointer; white-space: nowrap; }',
    '.m-pager button:hover:not(:disabled) { border-color: var(--al-accent, #3a7bd5); }',
    '.m-pager button:disabled { opacity: .4; cursor: default; }',
    '.m-pager button.m-primary { color: var(--al-accent-on, #fff); background: var(--al-accent, #3a7bd5); border-color: var(--al-accent, #3a7bd5); }',
    '.m-pager button.m-here { color: var(--al-accent, #3a7bd5); border-color: var(--al-accent, #3a7bd5); }',
    '.m-pager button[hidden] { display: none; }',
    '.m-dots { display: flex; align-items: center; gap: 6px; }',
    '.m-dot { width: 26px; height: 8px; padding: 0; border-radius: 3px; border: 0; background: var(--al-border, #d8d8de); cursor: pointer; }',
    '.m-dot.done { background: var(--al-good, #2f9e44); }',
    '.m-dot.current { background: var(--al-accent, #3a7bd5); }',
    '.m-dot.viewing { outline: 2px solid var(--al-text, #1a1a1f); outline-offset: 2px; }',
    '.m-spacer { flex: 1 1 auto; }',
  ].join('\n')
  document.head.appendChild(css)

  const root = document.createElement('div')
  root.id = 'manual'
  root.innerHTML = [
    '<div class="m-head"><div class="m-num"></div><div class="m-titles"><div class="m-kicker"></div><h1 class="m-title"></h1></div><div class="m-badge"></div></div>',
    '<div class="m-board"><div class="m-draw m-wait"></div></div>',
    '<div class="m-text"><div class="m-caption"></div><div class="m-ask"></div><div class="m-done"></div><div class="m-parts"></div></div>',
    '<div class="m-activity"></div>',
    '<div class="m-pager"><button data-m="back">&#8249; Back</button><div class="m-dots"></div><button data-m="next">Next &#8250;</button><span class="m-spacer"></span><button data-m="current" class="m-here" hidden>Go to current step</button><button data-m="build" class="m-primary" hidden></button></div>',
  ].join('')
  stage.appendChild(root)
  const $ = (sel) => root.querySelector(sel)

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
  const TICK = String.fromCharCode(96)
  const CODE = new RegExp(TICK + '([^' + TICK + ']+)' + TICK, 'g')
  const inline = (s) => esc(s).replace(CODE, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')

  const st = { key: '', data: null, place: null, viewing: 0, api: null, base: [], home: {}, tray: {}, offsets: {}, arrows: {}, version: 1, run: 0, sentViewing: -1, asked: 0 }

  /** Where every piece sits in the finished model, and where it waits in the tray. */
  function layout(data, tall) {
    const pieces = data.pieces
    const maxRow = Math.max(0, ...pieces.map((p) => p.row))
    const cols = Math.max(1, ...pieces.map((p) => p.col + p.span))
    const home = {}
    for (const p of pieces) home[p.id] = { x: p.col * CELL_W, y: (maxRow - p.row) * CELL_H, w: p.span * CELL_W, h: CELL_H }
    const plate = { x: -20, y: (maxRow + 1) * CELL_H, w: cols * CELL_W + 40, h: 14 }
    // The tray lists the pieces in the order the steps use them.
    const order = []
    for (const page of data.pages) for (const id of page.added) if (!order.includes(id)) order.push(id)
    for (const p of pieces) if (!order.includes(p.id)) order.push(p.id)
    // Loose pieces lie in rows in the tray, wrapping at its width.
    const maxW = Math.max(...pieces.map((p) => p.span * CELL_W))
    // On a tall board the tray lies over the model, as wide as the baseplate; on a wide one it stands beside it.
    const inner = tall ? Math.max(maxW, plate.w - 48) : Math.max(maxW, CELL_W * 4 + 24)
    const slotH = CELL_H + STUD_H + TRAY_GAP
    const spots = []
    let x = 0, line = 0
    for (const id of order) {
      const w = home[id].w
      if (x > 0 && x + w > inner) { x = 0; line++ }
      spots.push({ id, x, line })
      x += w + 24
    }
    const trayW = inner + 40
    const trayH = (line + 1) * slotH - TRAY_GAP + 58
    const modelMid = ((maxRow + 1) * CELL_H + plate.h) / 2
    const frame = tall
      ? { x: plate.x + (plate.w - trayW) / 2, y: -STUD_H - 76 - trayH, w: trayW, h: trayH }
      : { x: plate.x - 44 - trayW, y: modelMid - trayH / 2, w: trayW, h: trayH }
    const top = Math.min(frame.y, -STUD_H - 30)
    const bounds = { x: Math.min(frame.x, plate.x), y: top, w: Math.max(frame.x + frame.w, plate.x + plate.w) - Math.min(frame.x, plate.x), h: Math.max(frame.y + frame.h, plate.y + plate.h) - top }
    const tray = {}
    for (const s of spots) tray[s.id] = { x: frame.x + 20 + s.x, y: frame.y + 38 + STUD_H + s.line * slotH }
    return { home, tray, plate, frame, maxRow, bounds }
  }

  /** The point where the line from one box's middle to another's leaves the box, a little outside it. */
  function edge(a, b) {
    const ax = a.x + a.w / 2, ay = a.y + a.h / 2, bx = b.x + b.w / 2, by = b.y + b.h / 2
    const dx = bx - ax, dy = by - ay
    if (!dx && !dy) return { x: ax, y: ay }
    const t = Math.min(dx ? (a.w / 2 + 8) / Math.abs(dx) : Infinity, dy ? (a.h / 2 + 8) / Math.abs(dy) : Infinity)
    return { x: ax + dx * t, y: ay + dy * t }
  }

  const zoomFor = (b, box) => Math.max(0.1, Math.min(1.6, (box.width * 0.97) / b.w, (box.height * 0.95) / b.h))
  function bestTall(data) {
    const box = $('.m-board').getBoundingClientRect()
    if (box.width < 40 || box.height < 40) return false
    return zoomFor(layout(data, true).bounds, box) > zoomFor(layout(data, false).bounds, box)
  }

  function skeletons(data, L) {
    const out = []
    out.push({ type: 'rectangle', customData: { m: 'tray' }, x: L.frame.x, y: L.frame.y, width: L.frame.w, height: L.frame.h, strokeColor: '#868e96', backgroundColor: 'transparent', strokeStyle: 'dashed', strokeWidth: 1, roughness: 1, roundness: { type: 3 } })
    out.push({ type: 'text', customData: { m: 'tray-label' }, x: L.frame.x + 16, y: L.frame.y + 8, text: 'Pieces', fontSize: 20, fontFamily: FONT, strokeColor: '#868e96' })
    out.push({ type: 'rectangle', customData: { m: 'plate' }, x: L.plate.x, y: L.plate.y, width: L.plate.w, height: L.plate.h, strokeColor: '#868e96', backgroundColor: '#dee2e6', fillStyle: 'solid', strokeWidth: 1, roughness: 1 })
    // Lower rows first: a brick drawn later covers the studs of the one under it.
    const byRow = [...data.pieces].sort((a, b) => a.row - b.row || a.col - b.col)
    for (const p of byRow) {
      const h = L.home[p.id], c = colors(p.kind)
      const studs = p.span * 2
      const step = h.w / studs
      for (let i = 0; i < studs; i++) {
        out.push({ type: 'rectangle', customData: { m: 'p-' + p.id + '-s' + i }, x: h.x + step * i + (step - STUD_W) / 2, y: h.y - STUD_H, width: STUD_W, height: STUD_H + 3, strokeColor: c[0], backgroundColor: c[1], fillStyle: 'solid', strokeWidth: 2, roughness: 1 })
      }
      out.push({ type: 'rectangle', customData: { m: 'p-' + p.id }, x: h.x, y: h.y, width: h.w, height: h.h, strokeColor: c[0], backgroundColor: c[1], fillStyle: 'solid', strokeWidth: 2, roughness: 1, label: { text: p.label, fontSize: Math.max(15, Math.min(30, Math.floor((h.w - 22) / (Math.max(4, p.label.length) * 0.56)))), fontFamily: FONT, strokeColor: '#1e1e1e' } })
    }
    data.connections.forEach((c, k) => {
      const a = L.home[c.from], b = L.home[c.to]
      if (!a || !b) return
      const from = edge(a, b), to = edge(b, a)
      const arrow = { type: 'arrow', customData: { m: 'c-' + k }, x: from.x, y: from.y, width: Math.abs(to.x - from.x), height: Math.abs(to.y - from.y), points: [[0, 0], [to.x - from.x, to.y - from.y]], strokeColor: '#343a40', strokeWidth: 2, roughness: 1, endArrowhead: 'arrow' }
      if (c.label) arrow.label = { text: c.label, fontSize: 20, fontFamily: FONT, strokeColor: '#343a40' }
      out.push(arrow)
    })
    return out
  }

  /** Make the scene once, at the finished layout, and remember which element belongs to which piece or arrow. */
  async function build(data) {
    const el = $('.m-draw')
    el.classList.add('m-wait')
    // Tray beside the model or over it: whichever shows the bricks bigger on this board.
    st.tall = bestTall(data)
    st.boardW = $('.m-board').getBoundingClientRect().width
    const L = layout(data, st.tall)
    st.bounds = L.bounds
    st.home = L.home
    st.tray = L.tray
    st.api = await excalidraw(el, skeletons(data, L), {
      viewModeEnabled: true,
      zenModeEnabled: true,
      UIOptions: { canvasActions: { loadScene: false, saveToActiveFile: false, export: false, saveAsImage: false, clearCanvas: false, changeViewBackgroundColor: false, toggleTheme: false } },
    })
    const all = st.api.getSceneElements()
    // Excalidraw gives every element a new id, so each skeleton carries its name in customData. A label is bound to its box by the box's new id.
    const names = {}
    for (const e of all) if (e.customData && e.customData.m) names[e.id] = e.customData.m
    st.base = all.map((e) => {
      const owner = names[e.containerId] || names[e.id] || ''
      const piece = /^p-(.+?)(-s\d+)?$/.exec(owner)
      const arrow = /^c-(\d+)$/.exec(owner)
      return { el: e, piece: piece ? piece[1] : null, body: !!piece && !piece[2] && !e.containerId, arrow: arrow ? Number(arrow[1]) : -1 }
    })
    st.version = Math.max(1, ...all.map((e) => e.version || 1))
    st.offsets = {}
    st.arrows = {}
    fit()
  }

  /** Show the whole table, tray and model, at one zoom for every page, so nothing jumps when a page turns. */
  function fit() {
    if (!st.api || !st.bounds) return
    const box = $('.m-board').getBoundingClientRect()
    if (box.width < 40 || box.height < 40) return
    const b = st.bounds
    const zoom = zoomFor(b, box)
    try { st.api.updateScene({ appState: { zoom: { value: zoom }, scrollX: (box.width / zoom - b.w) / 2 - b.x, scrollY: (box.height / zoom - b.h) / 2 - b.y } }) } catch (e) {}
  }

  /** The offsets and arrow opacities of a page. */
  function target(page) {
    const placed = new Set(page.placed)
    const offsets = {}, arrows = {}
    for (const id of Object.keys(st.home)) offsets[id] = placed.has(id) ? { x: 0, y: 0 } : { x: st.tray[id].x - st.home[id].x, y: st.tray[id].y - st.home[id].y }
    st.data.connections.forEach((c, k) => { arrows[k] = page.arrows.includes(k) ? 100 : 0 })
    return { offsets, arrows }
  }

  /** Put every element where the offsets say. New elements each time: Excalidraw draws what changed. */
  function apply(offsets, arrows, added) {
    const v = ++st.version
    const elements = st.base.map((b) => {
      if (b.piece) {
        const o = offsets[b.piece] || { x: 0, y: 0 }
        const more = b.body ? { strokeWidth: added.has(b.piece) ? 4 : 2 } : {}
        return { ...b.el, ...more, x: b.el.x + o.x, y: b.el.y + o.y, version: v, versionNonce: v * 7919 + b.el.x }
      }
      if (b.arrow >= 0) return { ...b.el, opacity: Math.round(arrows[b.arrow] == null ? 0 : arrows[b.arrow]), version: v, versionNonce: v * 7919 + b.el.x }
      return b.el
    })
    st.api.updateScene({ elements })
  }

  const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)

  /** Move the picture to a page. Pieces travel one after another, on a small arc; arrows fade in last. */
  function drawPage(number, instant) {
    if (!st.api || !st.data) return
    const page = st.data.pages[number]
    const to = target(page)
    const added = new Set(page.added)
    const run = ++st.run
    const still = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const from = { offsets: { ...st.offsets }, arrows: { ...st.arrows } }
    const moving = Object.keys(to.offsets).filter((id) => { const a = from.offsets[id], b = to.offsets[id]; return !a || a.x !== b.x || a.y !== b.y })
    if (instant || still || !Object.keys(from.offsets).length) {
      st.offsets = to.offsets
      st.arrows = to.arrows
      apply(to.offsets, to.arrows, added)
      return
    }
    const FLY = 620, STAGGER = 110, FADE = 260
    const flight = moving.length ? FLY + (moving.length - 1) * STAGGER : 0
    const start = performance.now()
    const frame = (now) => {
      if (run !== st.run) return
      const t = now - start
      const offsets = {}
      for (const id of Object.keys(to.offsets)) {
        const a = from.offsets[id] || to.offsets[id], b = to.offsets[id]
        const i = moving.indexOf(id)
        if (i < 0) { offsets[id] = b; continue }
        const k = ease(Math.min(1, Math.max(0, (t - i * STAGGER) / FLY)))
        offsets[id] = { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k - 46 * Math.sin(Math.PI * k) }
      }
      const f = Math.min(1, Math.max(0, (t - flight) / FADE))
      const arrows = {}
      for (const key of Object.keys(to.arrows)) {
        const a = from.arrows[key] || 0, b = to.arrows[key]
        // An arrow that goes away leaves at once, before its pieces move.
        arrows[key] = b < a ? a + (b - a) * Math.min(1, t / 140) : a + (b - a) * f
      }
      st.offsets = offsets
      st.arrows = arrows
      apply(offsets, arrows, added)
      if (t < flight + FADE) requestAnimationFrame(frame)
      else { st.offsets = to.offsets; st.arrows = to.arrows; apply(to.offsets, to.arrows, added) }
    }
    requestAnimationFrame(frame)
  }

  /** The page of the step the build is on. */
  const currentPage = () => (st.place ? st.place.current : 1)
  const untouched = () => !!st.place && !st.place.finished && st.place.current === 1 && st.place.statuses[0] === 'pending'

  function render() {
    const data = st.data, place = st.place
    if (!data || !place) return
    const n = data.pages.length - 1
    const page = data.pages[st.viewing]
    const status = st.viewing > 0 ? place.statuses[st.viewing - 1] : null
    const here = !place.finished && st.viewing === place.current
    $('.m-num').textContent = st.viewing === 0 ? String(data.pieces.length) : String(st.viewing)
    $('.m-kicker').textContent = st.viewing === 0 ? 'Instruction manual · ' + data.pieces.length + ' pieces · ' + n + ' steps' : 'Step ' + st.viewing + ' of ' + n
    $('.m-title').textContent = page.title
    const badge = $('.m-badge')
    const tone = st.viewing === 0 ? (place.finished ? ['good', 'Finished'] : ['', ''])
      : status === 'done' ? ['good', 'Built']
      : status === 'building' ? ['busy', 'Building']
      : status === 'failed' ? ['bad', 'Did not build']
      : here ? ['here', 'You are here'] : ['', 'Not built yet']
    badge.dataset.tone = tone[0]
    badge.textContent = tone[1]
    $('.m-caption').innerHTML = inline(page.caption || '')
    $('.m-done').innerHTML = page.done ? 'Done when: ' + inline(page.done) : ''
    const said = st.viewing > 0 && place.answers ? place.answers[st.viewing - 1] : ''
    const clip = (t) => { const one = String(t).replace(/\s+/g, ' ').trim(); return one.length > 220 ? one.slice(0, 219) + '…' : one }
    $('.m-ask').innerHTML = !page.ask ? '' : said ? '<b>You decided:</b> ' + esc(clip(said)) : '<b>You decide first:</b> ' + inline(clip(page.ask))
    const parts = st.viewing === 0 ? data.pieces.map((p) => p.id) : page.added
    $('.m-parts').innerHTML = parts.map((id) => {
      const p = data.pieces.find((x) => x.id === id)
      if (!p) return ''
      const c = colors(p.kind)
      return '<span class="m-part" title="' + esc(p.note) + '"><i style="border-color:' + c[0] + ';background:' + c[1] + '"></i><b>1&times; ' + esc(p.label) + '</b><span>' + esc(p.kind) + '</span></span>'
    }).join('')
    $('.m-activity').textContent = place.statuses.includes('building') ? (place.architect || 'builder') + ' · ' + (place.activity || 'working') : ''
    $('.m-dots').innerHTML = data.pages.map((p, i) => {
      const cls = ['m-dot']
      if (i > 0 && place.statuses[i - 1] === 'done') cls.push('done')
      else if (i > 0 && !place.finished && i === place.current) cls.push('current')
      if (i === st.viewing) cls.push('viewing')
      return '<button class="' + cls.join(' ') + '" data-page="' + i + '" title="' + esc(i === 0 ? 'The box' : 'Step ' + i + ': ' + p.title) + '"></button>'
    }).join('')
    $('[data-m=back]').disabled = st.viewing <= 0
    $('[data-m=next]').disabled = st.viewing >= n
    const build = $('[data-m=build]')
    const cur = $('[data-m=current]')
    const building = place.statuses.includes('building')
    const start = st.viewing === 0 && untouched()
    const canBuild = start || (here && (status === 'pending' || status === 'failed' || status === 'building'))
    build.hidden = !canBuild
    build.disabled = building || Date.now() - st.asked < 4000
    build.textContent = building ? 'Building' : start ? 'Start building' : status === 'failed' ? 'Try this step again' : 'Build this step'
    cur.hidden = canBuild || st.viewing === currentPage()
    cur.textContent = place.finished ? 'Go to the finished build' : 'Go to current step'
  }

  /** Turn to a page: move the picture, redraw the text, tell the host. */
  function go(number, opts) {
    if (!st.data) return
    const n = Math.min(Math.max(0, number | 0), st.data.pages.length - 1)
    const changed = n !== st.viewing
    st.viewing = n
    if (changed || (opts && opts.force)) drawPage(n, opts && opts.instant)
    render()
    if (st.sentViewing !== n) { st.sentViewing = n; if (!(opts && opts.quiet)) emit('manual', { viewing: n }) }
  }

  root.addEventListener('click', (e) => {
    const b = e.target.closest('button')
    if (!b) return
    if (b.dataset.page != null) return go(Number(b.dataset.page))
    const what = b.dataset.m
    if (what === 'back') go(st.viewing - 1)
    else if (what === 'next') go(st.viewing + 1)
    else if (what === 'current') go(currentPage())
    else if (what === 'build') { st.asked = Date.now(); render(); emit('manual', { build: true }); setTimeout(render, 4100) }
  })
  window.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    if (e.key === 'ArrowRight' || e.key === 'PageDown') go(st.viewing + 1)
    else if (e.key === 'ArrowLeft' || e.key === 'PageUp') go(st.viewing - 1)
    else if (e.key === 'Home') go(currentPage())
  })
  let refit = 0
  new ResizeObserver(() => {
    clearTimeout(refit)
    refit = setTimeout(() => {
      // A board whose width changed may show the other arrangement bigger: lay the table out again.
      // Not for a change of height alone: a longer caption must not rearrange the table between pages.
      const w = $('.m-board').getBoundingClientRect().width
      const reshaped = Math.abs(w - (st.boardW || w)) > 40
      st.boardW = w
      if (reshaped && st.data && st.place && st.api && bestTall(st.data) !== st.tall) { st.key = ''; window.manual.show(st.data, { ...st.place, viewing: st.viewing }) }
      else fit()
    }, 150)
  }).observe($('.m-board'))

  let queue = Promise.resolve()
  window.manual = {
    state: st,
    go,
    /** Draw a manual and the place of its build. Called again with the same manual, it only moves what changed. */
    show(data, place) {
      queue = queue.then(async () => {
        const key = JSON.stringify([data.id, data.pieces, data.connections, data.pages.map((p) => [p.placed, p.arrows])])
        const fresh = key !== st.key
        const before = st.place
        st.data = data
        st.place = place
        if (fresh) {
          st.key = key
          await build(data)
          st.sentViewing = place.viewing
          st.viewing = Math.min(Math.max(0, place.viewing | 0), data.pages.length - 1)
          drawPage(st.viewing, true)
          fit()
          $('.m-draw').classList.remove('m-wait')
          render()
          return
        }
        let to = st.viewing
        if (before && place.turn !== before.turn) to = place.viewing
        else if (before) {
          // A build that starts takes a reader who was following along to its page. One who paged elsewhere stays.
          const was = before.statuses[place.current - 1], now = place.statuses[place.current - 1]
          if (now === 'building' && was !== 'building' && (st.viewing === place.current - 1 || st.viewing === 0)) to = place.current
        }
        if (to !== st.viewing) go(to)
        else render()
      }).catch((err) => { console.error('manual: ' + (err && err.message || err)) })
      return queue.then(() => ({ viewing: st.viewing, pages: st.data ? st.data.pages.length : 0 }))
    },
  }
}
return true
`
