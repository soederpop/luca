/**
 * Baking CSS filters into canvas pixels, for snapshots.
 *
 * Luca Desktop takes a canvas snapshot with WKWebView.takeSnapshot, which
 * leaves CSS `filter` out. Excalidraw's dark mode is `filter: invert(93%)
 * hue-rotate(180deg)` on its canvases, so the snapshot shows dark strokes on
 * a dark ground while the screen is right. Before the app takes the picture
 * the host asks the page to write each filtered canvas's filter into its
 * pixels and set the CSS filter to none; right after, it puts both back.
 *
 * Only the per-pixel color filters are done (brightness, contrast, grayscale,
 * hue-rotate, invert, opacity, saturate, sepia), in order, clamped after each
 * step as the spec says. A canvas with blur, drop-shadow or url() is left as
 * it is. Only 2D canvases: a WebGL canvas can't give its pixels back.
 *
 * This is page code, a string the boot script includes, so the tests can run
 * the same text.
 */
export const BAKE_FILTERS_JS = `
/** 'invert(0.93) hue-rotate(180deg)' -> [['invert', 0.93], ['hue-rotate', 180]], or null for a filter it can't bake. */
function cssFilterOps(filter) {
  if (!filter || filter === 'none') return []
  const ops = []
  const re = /([a-z-]+)\\(([^)]*)\\)/g
  let m, seen = ''
  while ((m = re.exec(filter))) {
    seen += m[0]
    const name = m[1], arg = m[2].trim()
    if (!['brightness', 'contrast', 'grayscale', 'hue-rotate', 'invert', 'opacity', 'saturate', 'sepia'].includes(name)) return null
    let v
    if (name === 'hue-rotate') {
      const a = /^(-?[\\d.]+)(deg|rad|turn|grad)?$/.exec(arg)
      if (!a) return null
      const n = parseFloat(a[1]), unit = a[2] || 'deg'
      v = unit === 'rad' ? n * 180 / Math.PI : unit === 'turn' ? n * 360 : unit === 'grad' ? n * 0.9 : n
    } else {
      v = arg === '' ? 1 : arg.endsWith('%') ? parseFloat(arg) / 100 : parseFloat(arg)
      if (!Number.isFinite(v)) return null
    }
    ops.push([name, v])
  }
  // Text the pattern did not read (a url(), a typo) means a filter this can't reproduce.
  if (seen.replace(/\\s+/g, '') !== filter.replace(/\\s+/g, '')) return null
  return ops
}

/** Apply ops to RGBA bytes in place. */
function applyFilterOps(px, ops) {
  const mats = ops.map(([name, v]) => {
    if (name === 'opacity') return { alpha: Math.max(0, Math.min(1, v)) }
    if (name === 'brightness') return { m: [v, 0, 0, 0, v, 0, 0, 0, v], o: [0, 0, 0] }
    if (name === 'contrast') { const o = 0.5 - 0.5 * v; return { m: [v, 0, 0, 0, v, 0, 0, 0, v], o: [o, o, o] } }
    if (name === 'invert') { const k = 1 - 2 * v; return { m: [k, 0, 0, 0, k, 0, 0, 0, k], o: [v, v, v] } }
    if (name === 'grayscale') { const a = 1 - Math.min(1, v); return { m: [0.2126 + 0.7874 * a, 0.7152 - 0.7152 * a, 0.0722 - 0.0722 * a, 0.2126 - 0.2126 * a, 0.7152 + 0.2848 * a, 0.0722 - 0.0722 * a, 0.2126 - 0.2126 * a, 0.7152 - 0.7152 * a, 0.0722 + 0.9278 * a], o: [0, 0, 0] } }
    if (name === 'sepia') { const a = 1 - Math.min(1, v); return { m: [0.393 + 0.607 * a, 0.769 - 0.769 * a, 0.189 - 0.189 * a, 0.349 - 0.349 * a, 0.686 + 0.314 * a, 0.168 - 0.168 * a, 0.272 - 0.272 * a, 0.534 - 0.534 * a, 0.131 + 0.869 * a], o: [0, 0, 0] } }
    if (name === 'saturate') { const s = v; return { m: [0.213 + 0.787 * s, 0.715 - 0.715 * s, 0.072 - 0.072 * s, 0.213 - 0.213 * s, 0.715 + 0.285 * s, 0.072 - 0.072 * s, 0.213 - 0.213 * s, 0.715 - 0.715 * s, 0.072 + 0.928 * s], o: [0, 0, 0] } }
    // hue-rotate
    const r = v * Math.PI / 180, c = Math.cos(r), s = Math.sin(r)
    return { m: [
      0.213 + c * 0.787 - s * 0.213, 0.715 - c * 0.715 - s * 0.715, 0.072 - c * 0.072 + s * 0.928,
      0.213 - c * 0.213 + s * 0.143, 0.715 + c * 0.285 + s * 0.140, 0.072 - c * 0.072 - s * 0.283,
      0.213 - c * 0.213 - s * 0.787, 0.715 - c * 0.715 + s * 0.715, 0.072 + c * 0.928 + s * 0.072,
    ], o: [0, 0, 0] }
  })
  const clamp = (x) => x < 0 ? 0 : x > 1 ? 1 : x
  for (let i = 0; i < px.length; i += 4) {
    if (px[i + 3] === 0) continue
    let r = px[i] / 255, g = px[i + 1] / 255, b = px[i + 2] / 255, a = px[i + 3] / 255
    for (const t of mats) {
      if (t.alpha !== undefined) { a = clamp(a * t.alpha); continue }
      const m = t.m, o = t.o
      const nr = clamp(m[0] * r + m[1] * g + m[2] * b + o[0])
      const ng = clamp(m[3] * r + m[4] * g + m[5] * b + o[1])
      const nb = clamp(m[6] * r + m[7] * g + m[8] * b + o[2])
      r = nr; g = ng; b = nb
    }
    px[i] = Math.round(r * 255); px[i + 1] = Math.round(g * 255); px[i + 2] = Math.round(b * 255); px[i + 3] = Math.round(a * 255)
  }
}

/** Write each filtered 2D canvas's CSS filter into its pixels. Gives how many it baked. */
window.__bakeFilters = () => {
  window.__unbakeFilters()
  const baked = []
  for (const c of document.querySelectorAll('canvas')) {
    if (!c.width || !c.height || c.__kind === 'webgl' || c.__kind === 'webgl2') continue
    const filter = getComputedStyle(c).filter
    const ops = cssFilterOps(filter)
    if (!ops || !ops.length) continue
    let g
    try { g = c.getContext('2d') } catch { g = null }
    if (!g) continue
    try {
      const before = g.getImageData(0, 0, c.width, c.height)
      const after = new ImageData(new Uint8ClampedArray(before.data), c.width, c.height)
      applyFilterOps(after.data, ops)
      g.putImageData(after, 0, 0)
      baked.push({ c, before, style: c.style.getPropertyValue('filter'), priority: c.style.getPropertyPriority('filter') })
      c.style.setProperty('filter', 'none', 'important')
    } catch {}
  }
  window.__baked = baked
  return baked.length
}

/** Put back what __bakeFilters changed. */
window.__unbakeFilters = () => {
  const baked = window.__baked || []
  window.__baked = []
  for (const b of baked) {
    try { b.c.getContext('2d').putImageData(b.before, 0, 0) } catch {}
    if (b.style) b.c.style.setProperty('filter', b.style, b.priority)
    else b.c.style.removeProperty('filter')
  }
  return baked.length
}
`
