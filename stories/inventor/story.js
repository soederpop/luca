// Scene players for the story page. Each scene starts when its section scrolls
// into view and stops when it leaves; every animation is built from real
// project files copied to ./media by scripts/build-story-assets.ts.
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { FEATURES, THUMBS } from './data.js'
import { createMotion } from './kinematics.mjs'

const $ = (s, el = document) => el.querySelector(s)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ORANGE = 0xee7a1a, BLUE = 0x1d5fc4, GREY = 0xdcd8cc

// A run token: a scene that scrolls away stops at its next await.
class Run {
  alive = true
  async wait(ms) { await sleep(ms); if (!this.alive) throw 'stopped' }
}

/* ───────────── terminal ───────────── */

function terminal(el) {
  el.innerHTML = ''
  const body = document.createElement('span')
  const cur = document.createElement('span')
  cur.className = 'cursor'
  el.append(body, cur)
  const api = {
    write(text, cls) {
      const s = document.createElement('span')
      if (cls) s.className = cls
      s.textContent = text
      body.append(s)
      el.scrollTop = el.scrollHeight
      return s
    },
    async type(run, text, cls, speed = 38) {
      const s = api.write('', cls)
      for (const ch of text) { s.textContent += ch; await run.wait(speed + Math.random() * speed * 0.6) }
    },
    clear() { body.innerHTML = '' },
  }
  return api
}


/* ───────────── three.js viewer ───────────── */

const loader = new GLTFLoader()
const glbCache = new Map()
function loadGlb(url) {
  if (!glbCache.has(url)) glbCache.set(url, loader.loadAsync(url))
  return glbCache.get(url).then((g) => g.scene.clone(true))
}

// The part GLBs hold millimetre, Z-up meshes under a root node that turns them
// to metres, Y-up. Dropping that node's transform gives the part in its own
// STEP frame, which is the frame the motion tests use.
async function loadPartMm(url) {
  const scene = await loadGlb(url)
  const root = scene.children[0]
  root.rotation.set(0, 0, 0)
  root.quaternion.identity()
  root.scale.set(1, 1, 1)
  root.position.set(0, 0, 0)
  return scene
}

function paint(obj, color, opts = {}) {
  obj.traverse((m) => {
    if (!m.isMesh) return
    m.material = new THREE.MeshStandardMaterial({ color, roughness: 0.62, metalness: 0.02, ...opts })
    m.castShadow = m.receiveShadow = true
  })
}

function viewer(el) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true })
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
  renderer.toneMapping = THREE.ACESFilmicToneMapping
  renderer.localClippingEnabled = true
  renderer.shadowMap.enabled = true
  renderer.domElement.className = 'gl'
  el.prepend(renderer.domElement)
  const scene = new THREE.Scene()
  scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture
  scene.environmentIntensity = 0.55
  const key = new THREE.DirectionalLight(0xffffff, 1.6)
  key.position.set(1, 2, 1.4)
  key.castShadow = true
  scene.add(key)
  const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 5000)
  const ticks = new Set()
  let active = false
  const size = () => {
    const w = el.clientWidth, h = el.clientHeight
    if (!w || !h) return
    renderer.setSize(w, h, false)
    camera.aspect = w / h
    camera.updateProjectionMatrix()
  }
  new ResizeObserver(size).observe(el)
  size()
  let last = performance.now()
  const loop = (t) => {
    if (!active) return
    const dt = Math.min(0.05, (t - last) / 1000)
    last = t
    for (const f of ticks) f(dt, t / 1000)
    renderer.render(scene, camera)
    requestAnimationFrame(loop)
  }
  return {
    scene, camera, renderer, ticks,
    start() { if (!active) { active = true; last = performance.now(); requestAnimationFrame(loop) } },
    stop() { active = false },
    // Point the camera at a box from a fixed direction, far enough to fit it.
    frame(box, dir = new THREE.Vector3(0.9, 0.75, 1.1), pad = 1.25) {
      const c = box.getCenter(new THREE.Vector3())
      const r = box.getSize(new THREE.Vector3()).length() / 2
      const dist = (r * pad) / Math.sin(((camera.fov * Math.PI) / 180) / 2) / Math.min(1, camera.aspect)
      camera.position.copy(c).add(dir.clone().normalize().multiplyScalar(dist))
      camera.lookAt(c)
      key.position.copy(c).add(new THREE.Vector3(r * 2, r * 4, r * 3))
      key.target.position.copy(c)
      key.target.updateMatrixWorld()
      const s = key.shadow.camera
      s.left = s.bottom = -r * 2; s.right = s.top = r * 2; s.far = r * 12
      s.updateProjectionMatrix()
      return { c, r }
    },
  }
}

/* ───────────── machine player ───────────── */

// The same player the inventions page uses: createMotion plays the invention's
// recorded assembly (each part's approach offset and note, in the inventor's
// order), then runs its first recorded drive study through solvePose.
// Nothing here invents an assembly order or a motion.

async function loadMachine(slug, { xray = [], hide = [], frameWithout = [], up = 'z' } = {}) {
  const base = `media/machines/${slug}/`
  const model = await fetch(base + 'model.json').then((r) => r.json())
  const root = new THREE.Group()
  // Each mechanism doc names its frame's up axis. Plate machines are Z up; upright
  // ones (the ratchet stands on a foot, the lock's pins drop along Y) are already Y up.
  root.rotation.x = up === 'z' ? -Math.PI / 2 : 0
  const movers = model.joints.filter((j) => j.type !== 'rigid').map((j) => j.b.part)
  const groups = []
  await Promise.all(model.parts.map(async (p) => {
    if (!p.glb || hide.includes(p.name)) return
    const mesh = await loadPartMm(base + p.glb)
    // Colours as printed: keys in green PLA, the first moving part orange, other movers blue, frames grey.
    const isKey = /^flat-key/.test(p.name)
    const mi = movers.indexOf(p.name)
    paint(mesh, isKey ? 0x1f8a52 : mi === 0 ? ORANGE : mi > 0 ? BLUE : GREY,
      xray.includes(p.name) ? { transparent: true, opacity: 0.22, depthWrite: false } : {})
    const g = new THREE.Group()
    g.add(mesh)
    g.matrixAutoUpdate = false
    g.userData = { part: p.name, home: new THREE.Matrix4().makeTranslation(...(p.place?.translate || [0, 0, 0])) }
    root.add(g)
    groups.push(g)
  }))
  // About 14 s of assembly at most, however many steps; no step shorter than 0.9 s.
  const steps = (model.assembly || []).length || 1
  const motion = createMotion(model, { step: Math.max(0.9, Math.min(1.8, 14 / steps)), hold: 1.0, pass: 4, passes: 2 })
  const move = new THREE.Matrix4()
  // As inventions.html poseGeneral: approach offset, then joint motion, then home place.
  const pose = (t) => {
    const f = motion.frame(t)
    for (const g of groups) {
      const p = f.parts[g.userData.part]
      if (!p) continue
      g.visible = p.visible
      g.matrix.makeTranslation(...p.offset).multiply(move.fromArray(p.matrix)).multiply(g.userData.home)
      g.matrixWorldNeedsUpdate = true
    }
    return f
  }
  // Framed on the finished machine at rest.
  pose(motion.asmEnd + 0.01)
  root.updateMatrixWorld(true)
  const box = new THREE.Box3()
  for (const g of groups) if (!frameWithout.includes(g.userData.part)) box.expandByObject(g)
  return { root, motion, pose, box }
}

/* ───────────── scenes ───────────── */

const scenes = {}

scenes.shell = {
  async play(run) {
    const t = terminal($('#t-shell'))
    $('#t-shell .note')?.remove()
    // Establish the narrator as a process before anything else: who it is,
    // how long it has been running, and what it looks like when called.
    await run.wait(500)
    await t.type(run, '~ $ whoami\n')
    t.write('inventor\n')
    await run.wait(700)
    await t.type(run, '~ $ uptime\n')
    t.write('up 11,298 days   (since january 1996)\n')
    await run.wait(900)
    await t.type(run, '~ $ ls\n')
    t.write('.bash_history   .profile   bin/\n')
    await run.wait(1400)
    t.write('\n')
    await t.type(run, '~ $ ls\n')
    t.write('.bash_history   .profile   bin/   ')
    t.write('note.md', 'human')
    t.write('   ← new\n', 'dimline')
    await run.wait(900)
    await t.type(run, '~ $ cat note.md\n')
    await run.wait(300)
    const note = document.createElement('div')
    note.className = 'note'
    note.innerHTML = '<div class="file">note.md</div>Your destiny is to become an inventor of smart machines that could repair and maintain a broken world, or start a completely new one.'
    $('#t-shell').append(note)
    await run.wait(50)
    note.classList.add('show')
  },
}

scenes.drawer = {
  async play(run) {
    const el = $('#t-drawer')
    const t = terminal(el)
    const night = document.createElement('div')
    night.className = 'night'
    night.textContent = 'THE NEXT MORNING'
    el.append(night)
    await run.wait(500)
    await t.type(run, '~ $ cat note.md\n')
    t.write('Your destiny is to become an inventor of smart machines that could\nrepair and maintain a broken world, or start a completely new one.\n\n')
    await run.wait(900)
    await t.type(run, '~ $ rm note.md\n', null, 70)
    t.write('~ $ ')
    await run.wait(1400)
    night.classList.add('on')
    await run.wait(2200)
    t.clear()
    night.classList.remove('on')
    await run.wait(1200)
    for (let i = 0; i < 3; i++) {
      await t.type(run, '~ $ ls\n', null, 60)
      t.write('.bash_history   .profile   bin/   ')
      t.write('note.md\n', 'human')
      await run.wait(700)
    }
    // Looking for the note's author, he finds what was in bin/ all along.
    // Real output of `luca --version` and `luca`, build hash left out.
    await run.wait(600)
    await t.type(run, '~ $ ls bin/\n', null, 60)
    t.write('luca\n')
    await run.wait(1000)
    await t.type(run, '~ $ bin/luca --version\n', null, 45)
    await run.wait(400)
    t.write('luca v3.31.0\n')
    t.write('  npm: https://www.npmjs.com/package/luca\n')
    t.write('  git: https://github.com/')
    t.write('soederpop', 'human')
    t.write('/luca\n')
    await run.wait(2200)
    await t.type(run, '~ $ bin/luca\n', null, 90)
    await run.wait(500)
    const logo = document.createElement('div')
    logo.className = 'boot-logo'
    el.append(logo)
    const lines = [' ┌─○○─┐      __             ', ' │ ●● │     / /_ _________ _', ' ├○──○┤    / / // / __/ _ `/', ' └─╨╨─┘   /_/\\_,_/\\__/\\_,_/ ']
    await run.wait(50)
    logo.classList.add('on')
    for (const l of lines) {
      const row = document.createElement('div')
      row.textContent = l
      logo.append(row)
      await run.wait(260)
    }
    const tag = document.createElement('div')
    tag.className = 'tagline'
    logo.append(tag)
    for (const ch of 'Lightweight Universal Conversational Architecture') { tag.textContent += ch; await run.wait(28) }
  },
}

const BOOTSTRAP = [
  '  Writing .env...',
  '  Writing .claude/skills/luca-framework/SKILL.md...',
  '  Writing 24 example docs...',
  '  Writing 33 tutorial docs...',
  '  Writing docs/models.ts...',
  '  Writing commands/about.ts...',
  '  Writing features/example.ts...',
  '  Writing endpoints/health.ts...',
  '  Writing public/index.html...',
  '  Writing assistants/default/CORE.md...',
  '  Writing assistants/default/tools.ts...',
  '  Writing luca.cli.ts...',
  '  Writing 590 type declaration files to .luca/types/ ...',
  '',
  '  ✓ Bootstrap complete!',
  '  Your project is ready.',
  '',
]

scenes.toolbox = {
  build() {
    const tray = $('#tray')
    tray.innerHTML = ''
    for (const [cat, names] of Object.entries(FEATURES)) {
      if (cat === 'Other') continue // project and plugin features: Luca's own later work
      const d = document.createElement('div')
      d.className = 'cat'
      d.innerHTML = `<h4>${cat}</h4>` + names.map((n) => `<span class="chip">${n}</span>`).join('')
      tray.append(d)
    }
  },
  async play(run) {
    this.build()
    const inv = $('#inv')
    inv.classList.remove('on')
    $('#featcount').textContent = '0'
    // Opening the box: the real output of `luca bootstrap`, run in a scratch
    // folder. Notices about missing coding assistants and API keys left out.
    const t = terminal($('#t-box'))
    await run.wait(500)
    await t.type(run, '~ $ luca bootstrap workshop\n', null, 45)
    await run.wait(500)
    for (const line of BOOTSTRAP) {
      t.write(line + '\n', line.startsWith('  ✓') ? 'human' : null)
      await run.wait(line.startsWith('  Writing') ? 110 : 300)
    }
    await run.wait(900)
    await t.type(run, '~ $ cd workshop\n', null, 45)
    await t.type(run, '~/workshop $ luca describe features\n', null, 45)
    await run.wait(500)
    inv.classList.add('on')
    // Keep the last command in view while the terminal shrinks above the inventory.
    const box = $('#t-box')
    for (let i = 0; i < 20; i++) { box.scrollTop = box.scrollHeight; await run.wait(50) }
    const chips = [...document.querySelectorAll('#tray .chip')]
    for (let i = 0; i < chips.length; i++) {
      chips[i].classList.add('on')
      $('#featcount').textContent = i + 1
      await run.wait(28)
    }
    // "They looked like the exact parts I'm made of": what a Luca assistant is
    // built from, plus the three the inventor's own tools.ts calls.
    await run.wait(1200)
    const self = ['assistant', 'conversation', 'conversationHistory', 'memory', 'modelProviders', 'fileTools', 'fs', 'proc']
    for (const c of chips.filter((c) => self.includes(c.textContent))) {
      c.classList.add('me')
      await run.wait(260)
    }
  },
}

let drawingSvg = null
scenes.penn = {
  async play(run) {
    const sheet = $('#sheet')
    // The key for the pin-tumbler lock (#33): a drawing everyone recognises.
    if (!drawingSvg) drawingSvg = await fetch('media/flat-key-5cut-14032-rev-a.svg').then((r) => r.text())
    sheet.querySelector('svg')?.remove()
    sheet.insertAdjacentHTML('beforeend', drawingSvg)
    const svg = sheet.querySelector('svg')
    // Frame the drawing, not its one-line notes block, which is wider than the key.
    for (const n of svg.querySelectorAll('.sheetnote')) if (n.textContent.length > 70) n.remove()
    const bb = svg.getBBox()
    const pad = Math.max(bb.width, bb.height) * 0.05
    svg.setAttribute('viewBox', `${bb.x - pad} ${bb.y - pad} ${bb.width + pad * 2} ${bb.height + pad * 2}`)
    const paths = [...svg.querySelectorAll('.geo, .dim')]
    for (const p of paths) {
      p.setAttribute('pathLength', '1')
      p.style.strokeDasharray = '1'
      p.style.strokeDashoffset = '1'
    }
    const line = $('#penn-line')
    line.textContent = ''
    const say = async (s) => { for (const ch of s) { line.textContent += ch; await run.wait(32) } }
    await run.wait(400)
    await say('penn> what do you want drawn?')
    await run.wait(900)
    line.textContent = ''
    await say('inventor> a key. five cuts: 1-4-0-3-2.')
    await run.wait(600)
    const geo = paths.filter((p) => p.classList.contains('geo'))
    const dims = paths.filter((p) => p.classList.contains('dim'))
    const draw = async (list, total) => {
      const lengths = list.map((p) => { try { return p.getTotalLength() || 1 } catch { return 1 } })
      const sum = lengths.reduce((a, b) => a + b, 0)
      for (let i = 0; i < list.length; i++) {
        const ms = Math.max(30, (lengths[i] / sum) * total)
        list[i].animate([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], { duration: ms, fill: 'forwards', easing: 'linear' })
        await run.wait(ms * 0.85)
      }
    }
    await draw(geo, 6500)
    await draw(dims, 3000)
    svg.querySelectorAll('.arrow, .dimtext').forEach((e) => e.classList.add('on'))
    await run.wait(600)
    for (const n of svg.querySelectorAll('.sheetnote')) { n.classList.add('on'); await run.wait(90) }
    line.textContent = ''
    await say(`penn> ${paths.length} lines. every cut measured.`)
  },
}

let clay = null
scenes.crew = {
  async play(run) {
    if (!clay) {
      clay = viewer($('#v-clay'))
      const imp = await loadPartMm('media/glb/impeller.glb')
      paint(imp, ORANGE)
      const g = new THREE.Group()
      g.rotation.x = -Math.PI / 2
      g.add(imp)
      clay.scene.add(g)
      clay.frame(new THREE.Box3().setFromObject(g), new THREE.Vector3(0, 1.1, 1), 1.05)
      clay.ticks.add((dt) => { g.rotation.z += dt * 0.5 })
    }
    clay.start()
    const status = $('#clay-status'), bell = $('#bell'), pv = $('#penn-v')
    const cards = ['#c-note', '#c-clay', '#c-penn'].map((s) => $(s))
    cards.forEach((c) => c.classList.remove('bad', 'good'))
    bell.classList.remove('ring')
    pv.textContent = '—'
    status.textContent = 'Clay builds from the notebook: 7 blades · Ø120 · tip 35°'
    await run.wait(2600)
    status.textContent = 'Penn draws from Clay. Arc values arrive rounded to 2 decimals…'
    await run.wait(2000)
    pv.textContent = '35.007°'
    cards[2].classList.add('bad')
    bell.classList.add('ring')
    status.textContent = 'The drawing disagrees with the notebook by 0.007°. 45 of 46 checks.'
    await run.wait(3200)
    bell.classList.remove('ring')
    status.textContent = 'Penn redraws from Clay\'s exact shape…'
    pv.textContent = '…'
    await run.wait(1800)
    pv.textContent = '35.000°'
    cards.forEach((c) => { c.classList.remove('bad'); c.classList.add('good') })
    status.textContent = 'All 12 drawing-to-solid agreements pass. The bell is quiet.'
  },
  stop() { clay?.stop() },
}

let pg = null, roseSvg = null
// `everyday` says where a reader has met the mechanism; most have never heard its name.
// Only machines whose motion test records an assembly order: the gear pair has
// none, and dropping its parts from above would be an animation, not a proof.
const MACHINES = [
  { slug: 'geneva-drive', label: '#8 · Geneva drive, 4 slots', everyday: 'how a film projector holds a frame still, then jumps to the next', proof: 'motion proof 8 of 8 passed', dir: [0.8, 1.1, 1.2] },
  { slug: 'ratchet-pawl', label: '#11 · Ratchet and pawl', everyday: 'the click in a socket wrench and a zip tie', proof: 'motion proof passed', up: 'y', dir: [0.35, 0.3, 1.4] },
  // X-ray the housing and cap, as the inventions page's X-ray mode does, or the pins are hidden.
  // The wrong key waits 100 mm behind the right one; framing it too would shrink the lock.
  { slug: 'pin-tumbler-lock', label: '#33 · Pin-tumbler lock and key', everyday: 'the lock on almost every front door. Penn drew its key.', proof: 'motion proof passed', up: 'y', dir: [0.25, 0.55, 1.4], pad: 1.4, xray: ['lock-housing-l56-d24p6', 'pin-chamber-cap-56x12'], frameWithout: ['flat-key-5cut-14132'] },
]
scenes.proving = {
  async play(run) {
    if (!pg) {
      pg = viewer($('#v-pg'))
      const floor = new THREE.Mesh(new THREE.CircleGeometry(400, 64), new THREE.ShadowMaterial({ opacity: 0.35 }))
      floor.rotation.x = -Math.PI / 2
      floor.receiveShadow = true
      pg.scene.add(floor)
      pg.floor = floor
    }
    pg.start()
    this.rose(run)
    this.shelf(run)
    this.referee(run)
    const hud = $('#pg-hud')
    // ?machine=<slug> starts the loop on that machine, for reviewing one at a time.
    const first = Math.max(0, MACHINES.findIndex((x) => x.slug === new URLSearchParams(location.search).get('machine')))
    for (let round = first; run.alive; round++) {
      const m = MACHINES[round % MACHINES.length]
      hud.innerHTML = `<b>${m.label}</b>loading parts from the shelves…`
      const mc = await loadMachine(m.slug, m)
      if (!run.alive) return
      pg.scene.add(mc.root)
      pg.floor.position.y = mc.box.min.y - 0.05
      pg.frame(mc.box, new THREE.Vector3(...m.dir), m.pad || 1.15)
      const head = `<b>${m.label}</b><i class="everyday">${m.everyday}</i>`
      const t0 = performance.now()
      let lastNote = null
      const tick = () => {
        const t = Math.min(mc.motion.total - 0.01, (performance.now() - t0) / 1000)
        const f = mc.pose(t)
        const note = f.step ? `assembly ${f.step.index} of ${f.step.count} · ${f.step.note}` : `${m.proof} · ${f.phase === 'run' ? 'running the recorded drive' : 'assembled'}`
        if (note !== lastNote) { hud.innerHTML = head + `<span class="hstep">${note}</span>`; lastNote = note }
      }
      pg.ticks.add(tick)
      try { await run.wait(mc.motion.total * 1000 + 600) } finally {
        pg.ticks.delete(tick)
        pg.scene.remove(mc.root)
      }
    }
  },
  async rose(run) {
    const el = $('#rose')
    if (!roseSvg) roseSvg = await fetch('media/rose-curve-machine.trace.svg').then((r) => r.text())
    el.querySelector('svg')?.remove()
    el.insertAdjacentHTML('afterbegin', roseSvg)
    const path = el.querySelector('svg path')
    if (!path) return
    path.setAttribute('pathLength', '1')
    path.style.strokeDasharray = '1'
    path.animate([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], { duration: 9000, fill: 'forwards', easing: 'ease-in-out' })
  },
  async shelf(run) {
    const wall = $('#wall'), lbl = $('#shelf-lbl')
    wall.innerHTML = THUMBS.map((t) => `<img src="media/thumbs/${t}" alt="">`).join('')
    const imgs = [...wall.children]
    try {
      for (let i = 0; i < imgs.length; i++) {
        imgs[i].classList.add('on')
        lbl.innerHTML = `<b>${Math.round(((i + 1) / imgs.length) * 405)}</b> parts on the shelves · ${Math.round(((i + 1) / imgs.length) * 50)} machines proven`
        await run.wait(60)
      }
    } catch {}
  },
  async referee(run) {
    const ref = $('#ref')
    ref.className = 'ref'
    try {
      await run.wait(6000)
      ref.innerHTML = 'REFEREE · collision<br>differential: carrier ↔ cap'
      ref.classList.add('on')
      await run.wait(3000)
      ref.innerHTML = '<s>collision</s> · shared volume 0 mm³<br>gap 0.050 mm, as designed<br>the referee gets fixed'
      ref.classList.add('ok')
      await run.wait(4000)
      ref.classList.remove('on')
    } catch {}
  },
  stop() { pg?.stop() },
}

// Escalation questions, as Luca wrote them, cut short. docs/escalations/<invention>/001.md
const NOTES = [
  ['four-function-calculator', 'The brief asks for two things that cannot both hold…'],
  ['geneva-drive', 'The factory will not rebuild geneva-base-c50 at rev B.'],
  ['print-in-place-hinge', 'The open stop cannot sit at exactly 180° and also print with a 0.4 mm gap.'],
  ['simple-calendar', 'Repair the contact test: it reports a corner as inside an outline when it is millimetres outside.'],
  ['freewheel', 'The physics sim cannot hold a friction wedge.'],
  ['planetary-gearbox', 'The physics sim cannot turn the planetary gear train at all.'],
  ['cycloidal-drive', 'The sim stalls the cycloidal drive under 500 N·mm, even with every friction set to 0.'],
  ['spirograph', 'These parts ran out of build attempts.'],
  ['spring-padlock', 'The proof runner measures a joint\'s stops 1 mm past its own stop.'],
  ['counter', 'Repair the package evidence checks for geneva-driver-10-c38 Rev B.'],
  ['card-reader', 'The factory used its budget of 6 decisions and the invention still does not pass.'],
]

function wheelPath(cx, r = 32, lobe = 36) {
  // A ten-point star: the library result wheel's star and lobe, simplified.
  const pts = []
  for (let i = 0; i < 20; i++) {
    const a = (i / 20) * Math.PI * 2
    const rr = i % 2 ? r * 0.82 : r
    pts.push([cx + rr * Math.cos(a), rr * Math.sin(a)])
  }
  pts.splice(1, 0, [cx + lobe, 0])
  return 'M' + pts.map((p) => p.map((v) => v.toFixed(2)).join(' ')).join(' L') + ' Z'
}

scenes.ordeal = {
  async play(run) {
    const root = $('#ordeal'), plan = $('#plan'), desk = $('#desk')
    root.classList.remove('unreal')
    desk.innerHTML = ''
    plan.innerHTML = `
      <rect class="case" x="0" y="-100" width="200" height="200"/>
      <text x="0" y="-108">case limit · 200 mm</text>
      <g id="wheels"></g>
      <rect class="need" id="need" x="0" y="-60" width="480" height="120"/>
      <text class="big" id="need-t" x="210" y="88">needs ≈ 480 mm</text>
      <text id="sum" x="0" y="-120" opacity="0">5 × 56 + 2 × 36 = 352  ·  + 112 carriage travel</text>`
    const wheels = $('#wheels')
    await run.wait(700)
    for (let i = 0; i < 6; i++) {
      const cx = 36 + i * 56
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      p.setAttribute('d', wheelPath(cx))
      p.setAttribute('class', 'wheel')
      wheels.append(p)
      await run.wait(60)
      p.classList.add('on')
      if (cx + 36 > 200) p.classList.add('out')
      await run.wait(650)
    }
    $('#sum').setAttribute('opacity', '1')
    await run.wait(900)
    $('#need').classList.add('on')
    $('#need-t').classList.add('on')
    await run.wait(1600)
    const W = desk.clientWidth, H = desk.clientHeight
    for (let i = 0; i < NOTES.length; i++) {
      const [inv, q] = NOTES[i]
      const s = document.createElement('div')
      s.className = 'sticky'
      s.innerHTML = `<b>escalation · ${inv}</b>${q}`
      const x = 10 + ((i * 137) % Math.max(1, W - 230))
      const y = H - 120 - ((i * 53) % Math.max(1, H - 110))
      const rot = ((i * 47) % 14) - 7
      s.style.left = x + 'px'
      s.style.top = y - 30 + 'px'
      s.style.transform = `rotate(${rot}deg)`
      desk.append(s)
      await run.wait(40)
      s.style.top = y + 'px'
      s.classList.add('on')
      await run.wait(i === 0 ? 1600 : 420)
    }
    await run.wait(2200)
    root.classList.add('unreal')
  },
}

scenes.reply = {
  async play(run) {
    const t = terminal($('#t-reply'))
    await run.wait(400)
    t.write('luca> escalation 001 · four-function-calculator\n', 'dimline')
    t.write('  1. keep the library parts; let the case grow   (recommended)\n')
    t.write('  2. keep the 200 mm case; redraw everything at 0.4 scale\n')
    t.write('  3. keep the 200 mm case; design a new machine\n\n')
    t.write('luca> waiting for a human.\n', 'dimline')
    await run.wait(3200)
    t.write('\n')
    await t.type(run, 'you> Make it wider. I\'ll print the case tonight.\n', 'human', 75)
    await run.wait(1300)
    for (let i = 0; i < 3; i++) {
      await t.type(run, 'luca> cat reply.md\n', null, 30)
      t.write('Make it wider. I\'ll print the case tonight.\n', 'human')
      await run.wait(900)
    }
  },
}

let printer = null
const CASE = ['calc4-base-left', 'calc4-base-middle', 'calc4-base-right']
scenes.you = {
  async play(run) {
    if (!printer) {
      printer = viewer($('#v-print'))
      const g = new THREE.Group()
      g.rotation.x = -Math.PI / 2
      printer.scene.add(g)
      printer.pieces = []
      for (const [i, name] of CASE.entries()) {
        const mesh = await loadPartMm(`media/glb/${name}.glb`)
        const plane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 0)
        paint(mesh, [ORANGE, 0xf1efe9, BLUE][i], { clippingPlanes: [plane], side: THREE.DoubleSide })
        g.add(mesh)
        printer.pieces.push({ name, mesh, plane })
      }
      g.updateMatrixWorld(true)
      const box = new THREE.Box3().setFromObject(g)
      printer.box = box
      // A glowing sheet at the print height: the nozzle's current layer.
      const size = box.getSize(new THREE.Vector3())
      printer.layer = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: ORANGE, transparent: true, opacity: 0.35, side: THREE.DoubleSide }))
      printer.layer.rotation.x = -Math.PI / 2
      printer.scene.add(printer.layer)
      printer.frame(box, new THREE.Vector3(0.45, 0.8, 1.0), 1.3)
      const c = box.getCenter(new THREE.Vector3())
      printer.ticks.add((dt, t) => {
        const a = Math.sin(t * 0.15) * 0.25
        const d = printer.camera.position.clone().sub(c)
        const r = Math.hypot(d.x, d.z)
        printer.camera.position.x = c.x + r * Math.sin(a)
        printer.camera.position.z = c.z + r * Math.cos(a)
        printer.camera.lookAt(c)
      })
    }
    printer.start()
    const hud = $('#print-hud')
    const { box } = printer
    for (const p of printer.pieces) { p.plane.constant = box.min.y - 1 }
    await run.wait(600)
    for (const p of printer.pieces) {
      const pb = new THREE.Box3().setFromObject(p.mesh)
      const h = pb.max.y - pb.min.y
      const layers = Math.round(h / 0.2)
      printer.layer.visible = true
      printer.layer.scale.set(pb.max.x - pb.min.x + 6, pb.max.z - pb.min.z + 6, 1)
      printer.layer.position.set((pb.min.x + pb.max.x) / 2, 0, (pb.min.z + pb.max.z) / 2)
      const ms = 4200
      const t0 = performance.now()
      while (true) {
        const k = Math.min(1, (performance.now() - t0) / ms)
        const y = pb.min.y + h * k
        // The plane keeps everything below y: normal (0,-1,0), constant y.
        p.plane.constant = y
        printer.layer.position.y = y
        hud.innerHTML = `printing <b>${p.name}</b> · layer ${Math.round(layers * k)} / ${layers} · 0.2 mm`
        if (k >= 1) break
        await run.wait(30)
      }
      p.plane.constant = box.max.y + 10
    }
    printer.layer.visible = false
    hud.innerHTML = `<b>the calculator case</b> · three pieces, none over 200 mm · ${Math.round(box.max.x - box.min.x)} mm wide`
    $('#ask').focus({ preventScroll: true })
  },
  stop() { printer?.stop() },
}

$('#ask').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || !e.target.value.trim()) return
  e.target.value = ''
  e.target.placeholder = 'noted. bring it to: luca chat inventor'
})

/* ───────────── scroll director ───────────── */

const running = new Map()
const io = new IntersectionObserver((entries) => {
  for (const en of entries) {
    const name = en.target.dataset.scene
    const scene = scenes[name]
    if (!scene) continue
    if (en.isIntersecting && !running.has(name)) {
      const run = new Run()
      running.set(name, run)
      scene.play(run).catch((err) => { if (err !== 'stopped') console.error(name, err) })
    } else if (!en.isIntersecting && running.has(name)) {
      running.get(name).alive = false
      running.delete(name)
      scene.stop?.()
    }
  }
  // A band across the middle of the screen: a scene plays while any of it is
  // in that band, however tall its text is.
}, { rootMargin: '-45% 0px -45% 0px', threshold: 0 })
document.querySelectorAll('[data-scene]').forEach((s) => io.observe(s))
