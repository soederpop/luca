---
name: luca-browser
description: Build web pages and frontends with Luca's browser container. Covers single HTML files with no build step, React apps with the luca/react hooks, live updates over WebSocket, and browser features such as speech, encryption and in-page models. Use when a project that has Luca needs a page, dashboard, form or web UI, or when code imports luca/web or luca/react. For the API and WebSocket behind the page, use luca-server. For the CLI and everything else, use luca-framework.
---
# Build in the browser with Luca

The browser gets its own container: the same state, events and `container.feature()` you use on the server, with browser features in place of Node ones. Put the app's data and actions in a feature. Keep the view thin.

## Start from a working app

[The live todo board](references/live-todo-board/README.md) is one backend with two frontends that stay in sync. Copy the half you need:

| You want | Copy |
|---|---|
| One HTML file, no install, no build | [public/index.html](references/live-todo-board/public/index.html) |
| React with types | [react/](references/live-todo-board/react/main.tsx), `package.json`, `tsconfig.json` |
| The API and WebSocket behind either one | [features/](references/live-todo-board/features/todoBoard.ts), [endpoints/](references/live-todo-board/endpoints/todos.ts), [luca.serve.ts](references/live-todo-board/luca.serve.ts) |

Choose the single file for a tool, a dashboard or a demo. Choose React when the UI has many parts or the project already uses it. The store is the same class in both, so you can start with the file and move later.

`luca serve` serves `public/`, `endpoints/` and the WebSocket on one port, so there is no CORS to set up. Open pages through it: a page opened as a `file://` URL cannot reach `/api`.

## How the container lives in a page

- **One container per page load.** Each tab has its own, and a reload starts a new one with a new `uuid` and empty state. Anything that must survive goes to the server or to `localStorage`.
- **Two tabs share nothing.** They stay in sync only because the server tells both.
- **The module URL decides which container you get.** Every import of the same URL gives the same container. Two different URLs on one page, such as `luca/web` and `luca@3.34.1/web`, give two containers with separate state, and the last one to load takes `window.luca`. Write the URL once, in an import map.
- **The server's container is a different object.** It lives as long as the process and every request shares it. It has `fs`, `proc`, `sqlite` and `container.servers`. The page has none of these, and no `container.paths`. Put that work behind an endpoint.

## Load the runtime

In a page with no build, use an import map before the first module script:

```html
<script type="importmap">
  { "imports": { "luca/web": "https://esm.sh/luca@3.34.1/web" } }
</script>
<script type="module">
  import container from 'luca/web'
</script>
```

Pin a version, 3.34.1 or newer. 3.34.0 has no web build on npm, and clients before it do not reconnect. For a page that must work offline, copy `dist/browser.mjs` from the npm package into `public/` and point the import map at it. The file has no imports of its own.

In a package build, `bun add luca` and write the same import. It is one bundle of about 2 MB before compression.

## Write the store as a feature

```js
import container from 'luca/web'
const { Feature } = container

class CartStore extends Feature {
  static { Feature.register(this, 'cartStore') }

  get items() { return this.state.get('items') || [] }
  add(item) { this.state.set('items', [...this.items, item]) }
}

const cart = container.feature('cartStore')   // the same instance everywhere
cart.on('stateChange', render)
```

- **Set a new value. Never change one in place.** `this.items.push(item)` tells nobody, and setting the same array again does nothing either, because state compares by reference.
- **`stateChange` fires for every key that changes,** and gives the listener the whole state. `setState({ a, b })` fires twice. Make `render` cheap and safe to repeat.
- **Same name and options, same instance.** For one store per room, pass the room as an option instead of keeping a map. Declare it first: `static optionsSchema = Feature.optionsSchema.extend({ room: container.z.string() })`. An option you do not declare is dropped, and every room gets the same store.
- **Keep the view out of the store.** No DOM and no React. That is what lets a test, a second view or an assistant use it.
- **Keep the text someone is typing out of the store.** It belongs to the form.
- **Do not name a method or getter `options`, `state`, `on`, `emit` or `container`.** The feature already has them, and yours replaces them. A method called `options` makes `this.options.path` undefined. This is true on the server too.
- **Do not reuse the name of a built-in feature,** such as `vision` or `network`. Yours replaces it.

## Render it

**Plain DOM.** Render on `stateChange`. Update the rows you have and build only new ones: rebuilding the list on every push takes the focus away from a keyboard user. Put text in with `textContent`, never `innerHTML`.

**React.** The hooks come from `luca/react`:

```tsx
import { ContainerProvider, useFeature, useStateValue } from 'luca/react'

function Cart() {
  const cart = useFeature('cartStore')                  // needs <ContainerProvider container={container}>
  const items = useStateValue<Item[]>(cart, 'items') ?? []
  return <ul>{items.map((item) => <li key={item.id}>{item.title}</li>)}</ul>
}
```

- **Subscribe to what you read.** `useStateValue(helper, key)` for one value, `useContainerState(helper)` for all of them, `useStateVersion(helper)` when you read through getters. `useFeature` alone gives you the feature and does not re-render.
- **Install the exact React version Luca depends on:** `npm view luca dependencies.react`. With any other version `luca/react` gets its own copy, and every hook fails with "Invalid hook call". From a CDN, add `?external=react` to the `luca/react` and `react-dom` URLs.
- **Start the store once, outside React,** beside `createRoot`. In an effect, a remount starts it again.
- **Give features their type** with `declare module 'luca' { interface AvailableFeatures { cartStore: typeof CartStore } }`. Use the name `'luca'`, not `'luca/feature'`.

[Reactive browser UIs](../luca-framework/references/tutorials/22-reactive-frontend.md) has every hook and the React-from-a-CDN page.

## Talk to the server

| Need | Use |
|---|---|
| Load or save | `container.client('rest', { baseURL: '/api' })` |
| The server tells the page something changed | `container.client('websocket', { baseURL, reconnect: true })` |
| The page asks over the socket and waits for an answer | `await socket.ask('type', data)` |
| Server code, or an assistant on the server, acts in the page | [containerLink](../luca-framework/references/tutorials/23-assistant-driven-ui.md) |
| A chat in the page with tools that run in the page | `container.feature('browserAssistant')` |

```js
const api = container.client('rest', { baseURL: '/api', throwOnError: true })
const todos = await api.get('/todos')            // parsed JSON, not a Response

const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
const live = container.client('websocket', { baseURL: `${scheme}://${location.host}/live`, reconnect: true })
live.on('message', (message) => store.receive(message))
live.connect().catch(() => {})                   // `reconnect` keeps trying
```

- **Without `throwOnError`, a failed request does not throw.** It gives back an object with `name: 'AxiosError'`, `status`, and the server's answer in `data`. A `try/catch` around it never runs.
- **A wrong path can look like a success.** `luca serve` answers an unknown `/api/typo` with `index.html` and status 200, so you get a string of HTML. If data looks odd, check the path first.
- **Save over REST, push over the socket.** A save needs a status and an error to show. Then let the push update every page, the one that saved included.
- **Send the whole list, on connect and on every change,** until it is too big. A page that was offline is then correct after one message, and a reconnect needs no code.
- **When pages follow different things,** such as one room each, let the page say which: send `{ type: 'join', room }` on every `open` event. That covers reconnects too. The server keeps the room of each socket and sends only to those.
- **Load first, then connect.** The other way round, a slow load can overwrite a newer push.

On the server, `container.server('websocket', { server, path: '/live' })` shares the port. See [luca.serve.ts](references/live-todo-board/luca.serve.ts), and the [luca-server skill](../luca-server/SKILL.md) for endpoints, guards and what a handler answers.

## Browser features

```sh
luca describe features --platform web            # all of them
luca describe transcriber --platform web         # one, with examples
```

Pass `--platform web`. `vault`, `vm`, `helpers` and `containerLink` exist on both sides with different APIs.

- **Speech:** `speech` says text (`say()`), `voice` listens (`result` event). `voice` throws in a browser without `webkitSpeechRecognition`, Firefox for one.
- **Models that run in the page:** `localLlm`, `transcriber`, `vision`, `embeddings`. The first use downloads from 23 MB to 500 MB, so ask first and show progress from their state.
- **Make images and music in the page:** `imageGenerator` (3.3 GB first download), `musicGenerator` (11 GB). They need WebGPU and have no fallback, so call `checkAvailability()` first. Download progress is in `.diffusers.state`.
- **Data and libraries:** `vault` encrypts local data, `network` follows online and offline, `assetLoader` loads scripts and `importModule('d3@7')` from unpkg.

Browsers add two rules. The microphone works only on `https` or `localhost`, and sound plays only after the person has clicked something.

**Never send a server secret to the page,** not even encrypted. What the page can decrypt, the person can read.

## Look inside a running page

In the console, `luca` is the container:

```js
luca.feature('cartStore').state.current
luca.features.available
console.log(luca.feature('speech').introspectAsText())
```

## Check it before you say it works

1. Open the page through `luca serve` (`--no-open` keeps it from opening a browser) and read the console.
2. Open it in two tabs. Change something in one and watch the other.
3. Stop the server: the page should say it is offline, and a failed save should say so. Start it again: the page should recover without a reload.
4. Use it with only the keyboard, in light mode and in dark mode.

Bun can drive a headless page, so most of this can be a test. `Bun.WebView` needs no install on macOS; elsewhere pass `{ backend: 'chrome' }`.

```ts
const page = new Bun.WebView()
await page.navigate('http://localhost:3000/')
await page.click('#title')
await page.type('Buy milk')
await page.press('Enter')
console.log(await page.evaluate('document.body.innerText'))
```

Run it with `bun`, not `luca run`.
