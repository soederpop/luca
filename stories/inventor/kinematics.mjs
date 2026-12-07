// Assembly and motion for an invention that has no hand-made canvas in public/motion/.
// Reads the motion test (docs/inventions/<slug>.test.json, as /api/inventions/:slug gives it):
// parts fly in along `assembly` one at a time, then the machine runs.
//
// Joint values come, in order of trust, from the first study in `drives` (keyed values,
// which hold a linkage's solved poses), then `couplings` (b = ratio · a), then
// `expect.profile` curves, then the driver's `expect.limits`. Revolute values are
// degrees, slider values mm. Joint points and axes are in the assembly frame at home.
//
// A part joined by two revolute pins to parts already placed (a linkage's coupler) is
// placed so both pins line up, in the plane normal to the first pin. A part still
// unplaced after that rides with whatever it is joined to. Spatial loops such as a
// universal joint's cross are only approximate.
//
// No dependencies: matrices are column-major arrays of 16, as THREE.Matrix4.fromArray reads.

const I = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]

export function mul(a, b) {
  const o = new Array(16)
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3]
  }
  return o
}
const translate = ([x, y, z]) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]
const norm = (v) => { const l = Math.hypot(...v) || 1; return v.map((x) => x / l) }
const sub = (a, b) => a.map((x, i) => x - b[i])
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
export const apply = (m, [x, y, z]) => [0, 1, 2].map((r) => m[r] * x + m[4 + r] * y + m[8 + r] * z + m[12 + r])
const applyDir = (m, [x, y, z]) => [0, 1, 2].map((r) => m[r] * x + m[4 + r] * y + m[8 + r] * z)

// Rotation by `deg` about the line through p along unit axis k (Rodrigues).
export function rotateAbout(p, k, deg) {
  const [x, y, z] = norm(k), a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a), t = 1 - c
  const R = [
    t * x * x + c, t * x * y + s * z, t * x * z - s * y, 0,
    t * x * y - s * z, t * y * y + c, t * y * z + s * x, 0,
    t * x * z + s * y, t * y * z - s * x, t * z * z + c, 0,
    0, 0, 0, 1,
  ]
  return mul(translate(p), mul(R, translate(p.map((v) => -v))))
}

function jointMatrix(j, v) {
  const p = j.a.point || [0, 0, 0], z = j.a.z || [0, 0, 1]
  if (j.type === 'slider') return translate(norm(z).map((c) => c * v))
  return rotateAbout(p, z, v)
}

// Piecewise linear through [[x, v], ...], clamped at the ends.
export function interp(points, x) {
  if (!points?.length) return 0
  if (x <= points[0][0]) return points[0][1]
  for (let i = 1; i < points.length; i++) {
    const [x0, v0] = points[i - 1], [x1, v1] = points[i]
    if (x <= x1) return x1 === x0 ? v1 : v0 + ((v1 - v0) * (x - x0)) / (x1 - x0)
  }
  return points.at(-1)[1]
}

// A smooth curve through [[x, v], ...] (Catmull-Rom), for profiles sampled coarsely
// from a smooth motion: straight lines between 30° samples leave a linkage pin 0.5 mm off.
export function curve(points, x) {
  const n = points.length
  if (n < 3 || x <= points[0][0] || x >= points[n - 1][0]) return interp(points, x)
  let i = 1
  while (points[i][0] < x) i++
  const P = (k) => points[Math.max(0, Math.min(n - 1, k))]
  const [x1, v1] = P(i - 1), [x2, v2] = P(i), [x0, v0] = P(i - 2), [x3, v3] = P(i + 1)
  const h = x2 - x1, t = (x - x1) / h
  // Tangents scaled to this interval, so uneven spacing stays smooth.
  const m1 = i - 2 < 0 ? (v2 - v1) : ((v2 - v0) / (x2 - x0)) * h
  const m2 = i + 1 > n - 1 ? (v2 - v1) : ((v3 - v1) / (x3 - x1)) * h
  const t2 = t * t, t3 = t2 * t
  return (2 * t3 - 3 * t2 + 1) * v1 + (t3 - 2 * t2 + t) * m1 + (-2 * t3 + 3 * t2) * v2 + (t3 - t2) * m2
}

const ease = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2)
const smooth = (x) => x * x * (3 - 2 * x)

/** Joint values over one pass of the run, u in [0, 1). */
export function driveOf(model) {
  const joints = model.joints || [], byName = Object.fromEntries(joints.map((j) => [j.name, j]))
  const couplings = model.couplings || [], profiles = model.profiles || model.expect?.profile || []
  const limits = model.limits || model.expect?.limits || []
  const study = (model.drives || []).find((d) => d.keys?.length)
  const followed = new Set([...couplings.map((c) => c.b), ...profiles.map((p) => p.follow)])

  let driver = study?.keys[0].joint
  if (!driver) driver = couplings.map((c) => c.a).find((n) => !followed.has(n))
  if (!driver) driver = profiles[0]?.drive
  if (!driver) driver = joints.find((j) => j.type !== 'rigid' && !followed.has(j.name))?.name
  if (!driver || !byName[driver]) return null

  // Does the driver, through couplings, push a slider? Then it must not spin on forever.
  const reach = new Set([driver])
  for (let n = 0; n < couplings.length; n++) for (const c of couplings) if (reach.has(c.a)) reach.add(c.b)
  const pushesSlider = [...reach].some((n) => byName[n]?.type === 'slider')

  let base, periodic = false
  if (study) {
    const steps = study.steps || Math.max(...study.keys.flatMap((k) => k.points.map((p) => p[0])))
    const key = study.keys.find((k) => k.joint === driver)
    const span = key.points.at(-1)[1] - key.points[0][1]
    periodic = byName[driver].type === 'revolute' && Math.abs(span) >= 359.5 && Math.abs(span % 360) < 0.5
    base = (u) => Object.fromEntries(study.keys.map((k) => [k.joint, interp(k.points, u * steps)]))
  } else {
    const lim = limits.find((l) => l.joint === driver)
    if (lim) {
      // 0 → max → min → 0, eased, so the run starts and ends at the home pose.
      const pts = [[0, 0], [1, lim.max], [2, lim.min], [3, 0]]
      base = (u) => { const x = u * 3, i = Math.min(2, Math.floor(x)); return { [driver]: pts[i][1] + (pts[i + 1][1] - pts[i][1]) * smooth(x - i) } }
    } else if (byName[driver].type === 'revolute' && !pushesSlider) {
      periodic = true
      base = (u) => ({ [driver]: 360 * u })
    } else {
      const amp = byName[driver].type === 'slider' ? 20 : 180
      base = (u) => ({ [driver]: amp * Math.sin(2 * Math.PI * u) })
    }
  }

  return {
    driver,
    periodic,
    values(u) {
      const v = base(u)
      for (let n = 0; n <= couplings.length + profiles.length; n++) {
        for (const c of couplings) if (v[c.a] !== undefined && v[c.b] === undefined) v[c.b] = c.ratio * v[c.a]
        for (const p of profiles) {
          if (v[p.drive] === undefined || v[p.follow] !== undefined) continue
          const xs = p.points.map((q) => q[0]), lo = Math.min(...xs), hi = Math.max(...xs)
          let x = v[p.drive]
          if (byName[p.drive]?.type === 'revolute' && hi - lo >= 359.5) x = lo + ((((x - lo) % 360) + 360) % 360)
          v[p.follow] = curve(p.points, x)
        }
      }
      return v
    },
  }
}

/** Each part's motion from home, in the assembly frame, for these joint values. */
export function solvePose(model, values) {
  const names = model.parts.map((p) => p.name), joints = model.joints || []
  const M = new Map()
  const moved = new Set(joints.map((j) => j.b.part))
  for (const n of names) if (!moved.has(n)) M.set(n, I())
  if (!M.size) M.set(names[0], I())

  const chain = () => {
    for (let progress = true; progress;) {
      progress = false
      for (const j of joints) {
        const a = j.a.part, b = j.b.part, v = values[j.name]
        if (j.type === 'rigid') {
          if (M.has(a) && !M.has(b)) { M.set(b, M.get(a)); progress = true }
          else if (M.has(b) && !M.has(a)) { M.set(a, M.get(b)); progress = true }
        } else if (v !== undefined) {
          if (M.has(a) && !M.has(b)) { M.set(b, mul(M.get(a), jointMatrix(j, v))); progress = true }
          else if (M.has(b) && !M.has(a)) { M.set(a, mul(M.get(b), jointMatrix(j, -v))); progress = true }
        }
      }
    }
  }
  const twoPin = () => {
    for (const n of names) {
      if (M.has(n)) continue
      const pins = joints
        .filter((j) => j.type === 'revolute' && (j.a.part === n || j.b.part === n))
        .map((j) => ({ j, other: j.a.part === n ? j.b.part : j.a.part }))
        .filter((p) => M.has(p.other))
      const second = pins.find((p) => Math.hypot(...sub(p.j.a.point, pins[0].j.a.point)) > 1e-6)
      if (!second) continue
      const [p1, p2] = [pins[0].j.a.point, second.j.a.point]
      const q1 = apply(M.get(pins[0].other), p1), q2 = apply(M.get(second.other), p2)
      const k = norm(applyDir(M.get(pins[0].other), pins[0].j.a.z || [0, 0, 1]))
      const flat = (v) => sub(v, k.map((c) => c * dot(v, k)))
      const from = flat(sub(p2, p1)), to = flat(sub(q2, q1))
      const ang = (Math.atan2(dot(k, cross(from, to)), dot(from, to)) * 180) / Math.PI
      M.set(n, mul(translate(sub(q1, p1)), rotateAbout(p1, k, ang)))
      return true
    }
    return false
  }
  const ride = () => {
    for (const j of joints) {
      if (M.has(j.a.part) && !M.has(j.b.part)) { M.set(j.b.part, M.get(j.a.part)); return true }
      if (M.has(j.b.part) && !M.has(j.a.part)) { M.set(j.a.part, M.get(j.b.part)); return true }
    }
    return false
  }
  chain()
  while (twoPin() || ride()) chain()
  for (const n of names) if (!M.has(n)) M.set(n, I())
  return M
}

/**
 * The whole animation: assembly, a hold, the run, a hold, then it loops.
 * @param model - /api/inventions/:slug detail (parts, joints, couplings, assembly, drives, profiles, limits)
 * @returns { total, frame(t) } where frame gives per part `matrix` (motion from home), `offset` (mm) and `visible`, plus a caption.
 */
// Parts going on one at a time: each `step` seconds one part flies in from its `from` offset.
function assembly(model, step) {
  const names = model.parts.map((p) => p.name)
  let steps = (model.assembly || []).filter((s) => names.includes(s.part))
  if (!steps.length) {
    // No assembly order recorded: the first part is the base, the rest drop in from above.
    steps = names.slice(1).map((part) => ({ part, from: [0, 0, 60], note: `${part} goes on` }))
  }
  const listed = new Set(steps.map((s) => s.part))
  return {
    names, steps, end: steps.length * step,
    at(t) {
      const offset = {}, visible = {}
      for (const n of names) visible[n] = !listed.has(n)
      steps.forEach((s, i) => {
        const k = (t - i * step) / step
        if (k < 0) return
        visible[s.part] = true
        const e = ease(Math.min(1, k)), from = s.from || offset[s.part] || [0, 0, 0], to = s.to || [0, 0, 0]
        offset[s.part] = from.map((v, j) => v + (to[j] - v) * e)
      })
      const i = Math.min(steps.length - 1, Math.floor(t / step))
      const note = t < steps.length * step ? { index: i + 1, count: steps.length, note: steps[i]?.note || steps[i]?.say || '' } : null
      return { offset, visible, step: note }
    },
  }
}

export function createMotion(model, { step = 0.9, hold = 1.2, pass = 4, passes = 2 } = {}) {
  const asm = assembly(model, step), { names, steps } = asm
  const drive = driveOf(model)
  const asmEnd = asm.end
  const runStart = asmEnd + hold
  const run = drive ? pass * passes : 0
  const total = runStart + run + hold

  function frame(t) {
    t = ((t % total) + total) % total
    const { offset, visible } = asm.at(t)

    let values = {}, u = null
    if (drive && t >= runStart && t < runStart + run) {
      const x = (t - runStart) / pass, n = Math.floor(x), f = x - n
      // A periodic drive (a full turn) keeps turning; anything else goes there and back.
      u = drive.periodic ? f : n % 2 ? 1 - f : f
      values = drive.values(u)
    } else if (drive && t >= runStart + run && !drive.periodic) {
      values = drive.values(passes % 2 ? 1 : 0)
    }
    const M = solvePose(model, values)

    const assembling = t < asmEnd
    const i = Math.min(steps.length - 1, Math.floor(t / step))
    return {
      phase: assembling ? 'assembly' : u === null ? 'hold' : 'run',
      parts: Object.fromEntries(names.map((n) => [n, { matrix: M.get(n), offset: offset[n] || [0, 0, 0], visible: visible[n] }])),
      step: assembling ? { index: i + 1, count: steps.length, note: steps[i]?.note || steps[i]?.say || '' } : null,
      values,
      driver: drive?.driver || null,
    }
  }
  return { total, asmEnd, steps, driver: drive?.driver || null, frame }
}

/**
 * Assembly, then each physics sim scenario played from its recorded trace, then it loops.
 * A scenario is slowed so it lasts about `target` seconds (never sped up, at most `maxSlow`
 * times slower): a drawer crosses its travel in 0.3 s, too fast to follow at real speed.
 * Each scenario shows its start pose for `lead` seconds, plays, and holds its end pose.
 * @param model - /api/inventions/:slug detail with `sim.scenarios` [{ name, seconds, trace: [{ t, <joint>: value }] }]
 * @returns { total, asmEnd, frame(t) }; frame adds `scenario` { index, count, name, time, seconds, slow, playing }.
 */
export function createSimMotion(model, { step = 0.9, hold = 1.2, lead = 0.8, target = 4, maxSlow = 10 } = {}) {
  const asm = assembly(model, step), { names } = asm
  const scenarios = (model.sim?.scenarios || []).filter((s) => s.trace?.length).map((s) => {
    const seconds = s.seconds || s.trace.at(-1).t
    const slow = Math.min(maxSlow, Math.max(1, target / seconds))
    const joints = Object.keys(s.trace[0]).filter((k) => k !== 't')
    const points = Object.fromEntries(joints.map((j) => [j, s.trace.map((p) => [p.t, p[j]])]))
    return { ...s, seconds, slow, points, length: lead + seconds * slow + hold }
  })
  const asmEnd = asm.end
  const total = asmEnd + hold + scenarios.reduce((a, s) => a + s.length, 0)

  function frame(t) {
    t = ((t % total) + total) % total
    const { offset, visible, step: note } = asm.at(t)
    let values = {}, scenario = null
    let start = asmEnd + hold
    for (const [i, s] of scenarios.entries()) {
      if (t < start) break
      if (t < start + s.length) {
        const time = Math.max(0, Math.min(s.seconds, (t - start - lead) / s.slow))
        // Linear between samples: a curve overshoots where the trace stops dead at a limit.
        values = Object.fromEntries(Object.entries(s.points).map(([j, pts]) => [j, interp(pts, time)]))
        scenario = { index: i + 1, count: scenarios.length, name: s.name, time, seconds: s.seconds, slow: s.slow, playing: t >= start + lead && time < s.seconds }
        break
      }
      start += s.length
    }
    const M = solvePose(model, values)
    return {
      phase: note ? 'assembly' : scenario ? 'sim' : 'hold',
      parts: Object.fromEntries(names.map((n) => [n, { matrix: M.get(n), offset: offset[n] || [0, 0, 0], visible: visible[n] }])),
      step: note,
      values,
      driver: null,
      scenario,
    }
  }
  return { total, asmEnd, steps: asm.steps, driver: null, frame }
}
