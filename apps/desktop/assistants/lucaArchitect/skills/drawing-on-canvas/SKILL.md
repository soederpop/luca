---
name: drawing-on-canvas
description: Draws, charts, maps and builds small interactive views on a canvas — a locked-down web page the workbench host serves and an assistant drives with createCanvas, canvasEval and canvasSnapshot. The page has the Luca web runtime, React with luca/react hooks, the project's own React components, Excalidraw whiteboards, loads packages from unpkg, gets street map tiles from the host, and talks to servers the assistant starts and to the workbench host's read-only routes. Use when someone asks to draw, sketch, chart, plot, visualize, diagram or prototype something on screen, to "show me" data, to put places, addresses, coordinates or other geodata on a map, or to build a live view of data that a project server provides.
---

# Drawing on a Canvas

A canvas is a blank web page in a Luca Desktop tile. You make it, then run code in it. The page is yours to draw on: a `<canvas>`, the DOM, SVG, WebGL, any package from unpkg.

The workbench host serves the page, so canvas tools exist only in a chat the workbench host runs (Luca Desktop's chat tile). The page also opens in a plain browser: `createCanvas` and `listCanvases` give its `url`.

## The tools

| Tool | What it does |
|---|---|
| `createCanvas({ title })` | Makes a canvas and opens it beside the chat. Returns `canvas.id`. `createCanvas({ id })` reopens one. |
| `canvasEval({ id, code })` | Runs JavaScript or TypeScript in the page. Returns `{ ok, value, logs }` or `{ ok: false, error, stack, logs }`. |
| `canvasSnapshot({ id })` | Gives you a PNG of the page. **Look after you draw.** |
| `canvasEvents({ id, since })` | Events the page sent with `emit(name, data)`, and page errors (name `error`). |
| `listCanvases()` | All canvases of the project, open or not. |
| `resetCanvas({ id })` | Drops the saved code and reloads: a blank canvas. |
| `replaceCanvas({ id, from, title? })` | Puts a copy of canvas `from` in canvas `id`, in place. `from` stays as it is; what `id` had is lost. Use it to show a draft you drew on another canvas. Copies saved code only. |

## The loop: draw, look, fix

1. `createCanvas` with a short title.
2. `canvasEval` small steps: load a library, then draw, then add labels. A small step that fails is easy to fix.
3. `canvasSnapshot` after each visible change. Read the picture. Fix what is wrong before you say it is done.

## How code runs

- **One expression gives back its value.** `canvas.width` works. For more than one statement, use `return`.
- **Top-level `await` works.**
- **TypeScript, JSX and `import` work.** `import { useState } from 'react'` becomes a dynamic import that the page's import map resolves. Write `<App />` freely.
- **Local variables end with the call.** Keep what later calls need on `window`: `window.chart = ...`.
- **Code that worked is saved** and runs again, in order, when the page reloads or the canvas opens again after a restart. So write each step so it can run again from a blank page. Pass `keep: false` for a question that draws nothing (`canvasEval({ id, code: 'stage.clientWidth', keep: false })`).
- `console.log` output comes back in `logs`.

## Globals in the page

| Name | What it is |
|---|---|
| `container` (also `luca`) | The Luca web container. `container.feature('assetLoader')`, `container.client('rest', { baseURL })`, `container.feature('vm')`, `container.feature('esbuild')` and the rest of the web runtime. |
| `stage` | The full-page `<div>`. Put DOM and SVG here. |
| `canvas` | A `<canvas>` that fills the stage. Its bitmap is in device pixels. |
| `ctx` | Its 2D context, **already scaled to CSS pixels**: `ctx.fillRect(0, 0, stage.clientWidth, stage.clientHeight)` fills the stage. Made on first use, so `canvas.getContext('webgl')` still works if you never touch `ctx`. |
| `dpr` | `devicePixelRatio`. |
| `mount(element, target?)` | Renders React on the stage inside luca/react's `ContainerProvider`. Mount again to re-render. |
| `excalidraw(target?, scene, options?)` | An editable Excalidraw whiteboard. Resolves to its API. |
| `unpkg(pkg)` | Imports an ES module from unpkg: `const d3 = await unpkg('d3@7')`. |
| `unpkg(pkg, globalName)` | Loads a UMD script and returns its global: `await unpkg('chart.js@4', 'Chart')`. |
| `loadStylesheet(href)` | A stylesheet from unpkg: `loadStylesheet('leaflet@1.9.4/dist/leaflet.css')`. |
| `workbench.get(path, query?)` | Reads the workbench host (routes below). |
| `mapTiles()` | Street map tiles (OpenStreetMap) through the host: `{ url, attribution, maxZoom }` for a Leaflet tile layer. See "A map with points". |
| `emit(name, data)` | Sends an event you read with `canvasEvents`. Use it for clicks and picks. |
| `clear()` | Wipes the stage now. The saved code still runs on reload: use `resetCanvas` to start over for real. |
| `theme` | The app's theme: `theme.get('accent')` gives one token's value, `theme.scheme` is `light` or `dark`, `theme.onChange(fn)` hears a switch. |
| `palette(n)` | `n` colors for chart series, from the theme's hues. |

Pin versions (`d3@7`, `three@0.170.0`). An unpinned package can change under a saved canvas.

## React

The page has one React (19), served by the host. Never load React from unpkg: a second copy breaks hooks.

| Import | What it is |
|---|---|
| `react`, `react-dom/client` | React itself |
| `luca/react` | Container hooks: `useContainer()`, `useFeature(id, opts)`, `useContainerState(target)`, `useStateValue(target, key)`, `useEvent(target, event, fn)`, `useWaitFor(target, event)`, `useHelperState(helper)` |
| `@project/<Name>` | A file in the project's `components/` folder (`components/Board.tsx`) |
| `@excalidraw/excalidraw` | Excalidraw, on the same React |

```tsx
import { useState } from 'react'

function Counter() {
  const [n, setN] = useState(0)
  return <button onClick={() => setN(n + 1)}>clicked {n}</button>
}
await mount(<Counter />)
```

- **`mount` wraps the tree in `ContainerProvider`**, so any component can call `useContainer()` and the other hooks. A hook re-renders when the helper's state changes: no polling.
- **React renders after `mount` returns.** Read the DOM in your next call, or `canvasSnapshot`.
- **Components live in the project, not in canvas code.** When the same piece is needed twice, or the person wants to keep it, write it to `components/<Name>.tsx` with your own file tools and import it as `@project/<Name>`. The host bundles it on each load, so an edit shows on the next page reload. Its own imports (other files, npm packages in the project) are bundled in; `react`, `luca/react` and `@project/*` come from the page.
- **`createCanvas` lists the components** in `components`, with the first JSDoc block of each file as its description. Give every component a one-line JSDoc.
- **Style with `var(--al-*)`** in `style` props, the same as plain DOM.

## Excalidraw

For a diagram the person can edit by hand:

```js
window.board = await excalidraw(null, `flowchart TD
  A[Request] --> B{Cached?}
  B -->|yes| C[Answer]
  B -->|no| D[Fetch]`)
return board.getSceneElements().length
```

- **`scene` is Mermaid source** (flowchart, sequence and class diagrams become shapes) **or element skeletons**: `{ type: 'rectangle', id, x, y, width, height, label: { text } }`, arrows with `start: { id }` and `end: { id }`.
- **No target gives a 75vh box on the stage.** Pass an element with a fixed height for another size.
- **Keep the API on `window`.** `board.getSceneElements()` reads what the person drew; `board.updateScene({ elements })` changes it.
- It follows the theme's light or dark when made. Its fonts come from the host, CJK included.

## Size and theme: you are told, so use them

The page loads the Luca Desktop kit. Its ground, text and font already follow the theme the person picked (`Space T`), light or dark. Draw to match it.

- **Every tool answer has `stage`**: `{ width, height, scheme, theme }`, the stage in CSS px and the theme's name. Lay out from it.
- **`tokens` comes with the first answer after you get a new theme**: every `--al-*` value (`--al-ground`, `--al-surface`, `--al-text`, `--al-text-muted`, `--al-accent`, `--al-good`, `--al-warn`, `--al-bad`, `--al-hue-1` to `--al-hue-8`, the type scale `--al-text-xs` to `--al-text-3xl`, `--al-font-sans`, `--al-font-mono`).
- **A user message can hold a `<canvas-update>` block.** It may come after a recalled-memories block. The host puts it there when your canvas changed size or theme since your last turn. It is not the person's words. Redraw what depends on it before you answer, and do not mention the note.

Two rules:

1. **In CSS and SVG attributes, use `var(--al-*)`**, never a hex value. A theme switch then restyles the page with no redraw: `svg.attr('fill', 'var(--al-accent)')`, `el.style.color = 'var(--al-text-muted)'`.
2. **Use the values (`theme.get(...)`, `palette(n)`) only where a library needs a real color**: canvas 2D `ctx.fillStyle`, WebGL, Chart.js. Those do not follow a switch: redraw in `theme.onChange`.

**How it should look.** One accent color for the thing that matters, muted colors for the rest. Text in `--al-text`, labels and axes in `--al-text-muted`, lines in `--al-border`. Cards and panels on `--al-surface`. Leave space around things; a crowded drawing is hard to read. Label data in place instead of with a legend when you can. Remove what carries no information: heavy grid lines, borders on everything, 3D.

## What the page can reach

The page is locked down. The host's CSP header and Luca Desktop's content rules both enforce it.

- **Scripts**: the host itself and `https://unpkg.com`. Nothing else: not esm.sh, not jsdelivr, not inline `<script>` tags.
- **Network**: its own host, `127.0.0.1` and `localhost` on any port, Tailscale by MagicDNS name (`*.ts.net`), and unpkg.
- **Tailscale by IP (`100.x.y.z`) does not work** from code: the CSP can only match names. Use the machine's `*.ts.net` name.
- Packages that fetch from their own CDN (fonts from Google, a map library's default tile server) do not load. Pick packages that bundle their assets, or serve the assets yourself (below).
- **A project can allow more HTTPS hosts.** `createCanvas` returns `canvas.allowDomains`: the hosts this canvas may load from or call, beyond the ones above (`*.x.com` means its subdomains). Only a person can add one, in your config: `config.canvas.allowDomains` in your CORE.md frontmatter or the project's `assistants/options.yml`. If you need a host that is not there, say which one and why, and let them decide. Never try to get around the lockdown.
- **Map tiles are the exception: use `mapTiles()`.** The host fetches each tile and keeps it on disk. Never give a map library a public tile address (`tile.openstreetmap.org`, Mapbox, Carto): the map stays grey.

## Data: start a server, then a client in the page

You run in the workbench host's process, so a server you start there is up for as long as the host is. The page connects to it like any client.

1. Start the server with `evalCode` (in your own process, not the page). Express turns CORS on by default, and the page needs it, because the server's port is a different origin:

   ```ts
   const server = container.server('express', { port: 43917 })
   server.app.get('/sales', (req, res) => res.json(rows))
   await server.start()
   ```

   For a live feed, a websocket server:

   ```ts
   const ws = container.server('websocket', { port: 43918, json: true })
   ws.on('connection', (socket) => socket.send(JSON.stringify(latest)))
   await ws.start()
   ```

   A project with `endpoints/` can use `luca serve` instead. The workbench's servers tile shows what is running.

2. Read it in the page:

   ```js
   const api = container.client('rest', { baseURL: 'http://127.0.0.1:43917' })
   window.rows = await api.get('/sales')
   ```

   Or `new WebSocket('ws://127.0.0.1:43918')` for the feed.

Pick a port that is free; `luca` gives you `container.feature('networking').findOpenPort(43000)` in your own process.

**A project on another machine** (opened over ssh): the host and your servers run there, but `127.0.0.1` in the page is this Mac. Bind the server to that machine's Tailscale address and use its `*.ts.net` name in the page.

## Reading the workbench host

`workbench.get(path)` reads these routes, and only these. They are read-only.

| Path | What it gives |
|---|---|
| `/project` | name, folder, Luca version, registry counts |
| `/registries`, `/registry/<name>` | the project's helpers, as card stacks |
| `/helper/<registry>/<id>` | one helper's docs, methods, live state |
| `/docs`, `/docs/models`, `/docs/item?id=` | contentbase documents and models |
| `/servers` | running servers and the servers registry |
| `/endpoints`, `/serve` | the project's routes and the `luca serve` child |

Everything else (eval, files, saving, chat) is refused with the canvas key. When the page needs other data, give it a server of your own.

## Patterns

**A chart with d3, in the theme:**

```js
const d3 = await unpkg('d3@7')
const rows = await container.client('rest', { baseURL: 'http://127.0.0.1:43917' }).get('/sales')
window.drawSales = () => {
  stage.querySelector('svg')?.remove()
  const w = stage.clientWidth, h = stage.clientHeight, m = { t: 48, r: 24, b: 36, l: 48 }
  const x = d3.scaleBand(rows.map((r) => r.month), [m.l, w - m.r]).padding(0.25)
  const y = d3.scaleLinear([0, d3.max(rows, (r) => r.total)], [h - m.b, m.t]).nice()
  const top = d3.max(rows, (r) => r.total)
  const svg = d3.select(stage).append('svg').attr('width', w).attr('height', h).style('position', 'absolute').style('inset', 0)
    .style('font', 'var(--al-text-sm) var(--al-font-sans)')
  svg.append('text').attr('x', m.l).attr('y', 28).text('Sales by month')
    .style('font-size', 'var(--al-text-lg)').style('font-weight', 600).attr('fill', 'var(--al-text)')
  svg.append('g').attr('transform', `translate(${m.l},0)`)
    .call(d3.axisLeft(y).ticks(4).tickSize(-(w - m.l - m.r)))
    .call((g) => g.select('.domain').remove())
    .call((g) => g.selectAll('line').attr('stroke', 'var(--al-border)'))
    .call((g) => g.selectAll('text').attr('fill', 'var(--al-text-muted)'))
  svg.selectAll('rect').data(rows).join('rect')
    .attr('x', (r) => x(r.month)).attr('y', (r) => y(r.total)).attr('rx', 3)
    .attr('width', x.bandwidth()).attr('height', (r) => y(0) - y(r.total))
    .attr('fill', (r) => r.total === top ? 'var(--al-accent)' : 'var(--al-text-faint)')
  svg.append('g').attr('transform', `translate(0,${h - m.b})`).call(d3.axisBottom(x).tickSize(0))
    .call((g) => g.select('.domain').attr('stroke', 'var(--al-border)'))
    .call((g) => g.selectAll('text').attr('fill', 'var(--al-text-muted)').attr('dy', '1em'))
}
drawSales()
window.addEventListener('resize', drawSales)
return rows.length
```

The colors are all `var(--al-*)`, so a theme switch needs nothing. The size is not: the `resize` handler draws again.

**A map with points** (a street map, with Leaflet):

Step 1, the library. Wait for the stylesheet, or the map draws with broken layout.

```js
await loadStylesheet('leaflet@1.9.4/dist/leaflet.css')
window.L = await unpkg('leaflet@1.9.4/dist/leaflet.js', 'L')
return L.version
```

Step 2, the map.

```js
window.points = [
  { name: 'Chicago', lat: 41.8781, lng: -87.6298 },
  { name: 'Madison', lat: 43.0731, lng: -89.4012 },
]
window.drawMap = () => {
  if (window.map) window.map.remove()
  stage.querySelector('#map')?.remove()
  const el = document.createElement('div')
  el.id = 'map'
  el.style.cssText = 'position:absolute;inset:0'
  stage.appendChild(el)
  const t = mapTiles()
  window.map = L.map(el)
  L.tileLayer(t.url, { attribution: t.attribution, maxZoom: t.maxZoom }).addTo(map)
  const accent = theme.get('accent')
  for (const p of points) {
    L.circleMarker([p.lat, p.lng], { radius: 7, color: '#fff', weight: 2, fillColor: accent, fillOpacity: 1 })
      .bindTooltip(p.name, { permanent: true, direction: 'right', offset: [8, 0] })
      .on('click', () => emit('picked', p))
      .addTo(map)
  }
  window.fitMap()
}
window.fitMap = () => {
  map.invalidateSize()
  map.fitBounds(L.latLngBounds(points.map((p) => [p.lat, p.lng])), { padding: [40, 40], maxZoom: 14 })
}
drawMap()
window.addEventListener('resize', fitMap)
return { zoom: map.getZoom(), points: points.length }
```

Then `canvasSnapshot`. Tiles need a second or two the first time; a later view of the same place is instant.

- **Keep the attribution.** `t.attribution` on the tile layer is what OpenStreetMap's license asks for. Do not hide Leaflet's attribution control.
- **This is for looking at a map, not for downloading one.** The host fetches two tiles at a time and stops at 600 new tiles in 5 minutes (the page gets a 429; tiles already seen still load). Never loop over tiles to fetch an area ahead of time.
- **A zoom of 19 in the answer means the map had no size when it fit.** Call `fitMap()` again. The `resize` handler does it when the tile changes size.
- **Many points** (hundreds): turn the labels off (`permanent: false` shows a name on hover) and pass `{ renderer: L.canvas() }` to `L.map`.
- **Lines and areas**: `L.polyline(latlngs)`, `L.polygon(latlngs)`, `L.geoJSON(data)`. Colors must be real values (`theme.get('accent')`, `palette(n)`): Leaflet writes them into SVG attributes, where `var(--al-*)` does not work.
- `L.marker` (the blue pin) works too: its picture comes from unpkg. A `circleMarker` in the theme's color reads better.
- **The tiles are OpenStreetMap's light style in every theme.** Leaflet's controls and labels stay light too.
- **Only an address, no coordinates?** The page cannot reach a geocoder. Look the place up in your own process, or ask the person, then plot the coordinates.
- **No streets needed** (countries, states, a choropleth): d3-geo with `world-atlas@2/countries-110m.json` or `us-atlas@3/states-10m.json` from unpkg needs no tiles at all and follows the theme.

**Ask the user to pick:**

```js
stage.addEventListener('click', (e) => emit('picked', { x: e.clientX, y: e.clientY }))
```

Then `canvasEvents({ id })` after they say they clicked.

## Gotchas

- **A snapshot shows CSS color filters on a 2D `<canvas>`** (invert, hue-rotate, brightness and the like: the host bakes them in for the picture, which is how Excalidraw's dark mode comes out right). It does not show `blur` or `drop-shadow`, or any filter on an HTML or SVG element. If those look missing in the PNG, the person still sees them.
- **A snapshot from Luca Desktop is the whole page.** Without the app (a browser), the page can copy only its `<canvas>` elements: SVG and HTML are left out, and the answer says `partial: true`.
- **The tile can be resized.** The default canvas keeps its drawing, but layout you computed from `stage.clientWidth` does not follow. Put the drawing in a function on `window` and call it again in a `window.addEventListener('resize', ...)` handler. A `<canvas-update>` note tells you when the size changed.
- **A saved step that fails on replay** is logged on the host and skipped. If a canvas comes back wrong, `resetCanvas` and draw again.
- **Big results are cut.** Return a summary (`rows.length`), not the whole data set.
