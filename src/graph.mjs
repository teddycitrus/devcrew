import { matches, normalize, overlaps } from './glob.mjs'

export const LANES = ['contained', 'wide', 'hard']
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/

// Every unit that must finish before `id` can start, transitively.
export function ancestorsOf(units) {
  const byId = new Map(units.map(u => [u.id, u]))
  const memo = new Map()
  const visit = (id, stack = new Set()) => {
    if (memo.has(id)) return memo.get(id)
    if (stack.has(id)) return new Set()
    stack.add(id)
    const out = new Set()
    for (const dep of byId.get(id)?.depends_on ?? []) {
      out.add(dep.unit)
      for (const a of visit(dep.unit, stack)) out.add(a)
    }
    stack.delete(id)
    memo.set(id, out)
    return out
  }
  for (const u of units) visit(u.id)
  return memo
}

export function findCycle(units) {
  const byId = new Map(units.map(u => [u.id, u]))
  const state = new Map()
  const path = []
  const dfs = id => {
    state.set(id, 1)
    path.push(id)
    for (const dep of byId.get(id)?.depends_on ?? []) {
      if (!byId.has(dep.unit)) continue
      if (state.get(dep.unit) === 1) return [...path.slice(path.indexOf(dep.unit)), dep.unit]
      if (!state.get(dep.unit)) {
        const found = dfs(dep.unit)
        if (found) return found
      }
    }
    path.pop()
    state.set(id, 2)
    return null
  }
  for (const u of units) {
    if (!state.get(u.id)) {
      const found = dfs(u.id)
      if (found) return found
    }
  }
  return null
}

// The code node between the splitter and the workers. Every rule has one correct answer,
// so none of this goes through a model.
const COMPOUND = /[;|`{}$]|&&|@\(/

export function validatePlan(units, { protectedFiles = [], existing = [] } = {}) {
  const errors = []
  const all = [...existing, ...units]
  if (!units.length) errors.push('The plan has no units.')
  const seen = new Set(existing.map(u => u.id))
  for (const u of units) {
    if (!ID.test(u.id ?? '')) errors.push(`Unit id "${u.id}" must be lowercase letters, digits and dashes, at most 40 characters.`)
    if (seen.has(u.id)) errors.push(`Unit id "${u.id}" is used twice.`)
    seen.add(u.id)
    if (!LANES.includes(u.lane)) errors.push(`Unit ${u.id}: lane must be one of ${LANES.join(', ')}.`)
    if (!u.goal?.trim()) errors.push(`Unit ${u.id}: goal is empty.`)
    if (!u.owns?.length) errors.push(`Unit ${u.id}: owns lists no files, so no diff could pass the scope check.`)
    if (!u.checks?.length || u.checks.some(c => !c.command?.trim())) {
      errors.push(`Unit ${u.id}: needs at least one check command that a program can evaluate.`)
    }
    // A headless worker may run only single plain commands: the CLI refuses chains, pipes,
    // variables and subexpressions in -p mode, so a check written that way could never be run by it.
    for (const c of (u.checks ?? []).filter(c => COMPOUND.test(c.command ?? ''))) {
      errors.push(`Unit ${u.id}: check "${c.command}" is not a single plain command (it uses ;, |, &&, $, @( or braces), which a headless worker is not allowed to run. Put that logic in a test file and make the check run it, for example python tests/check_x.py.`)
    }
    const owned = (u.owns ?? []).filter(p => protectedFiles.some(f => matches(f, [p])))
    if (owned.length) errors.push(`Unit ${u.id}: owns test files that are written before work starts (${owned.join(', ')}). Checks must not be editable by the unit they judge.`)
    for (const dep of u.depends_on ?? []) {
      if (!all.some(x => x.id === dep.unit)) errors.push(`Unit ${u.id}: depends on unknown unit "${dep.unit}".`)
      if (!dep.consumes?.trim()) {
        errors.push(`Edge ${dep.unit} -> ${u.id} names nothing it consumes. If no output crosses, remove the edge so both run in parallel.`)
      }
      const target = all.find(x => x.id === dep.unit)
      if (target?.lane === 'hard' && u.lane !== 'hard') {
        errors.push(`Unit ${u.id} depends on hard-lane unit ${dep.unit}, which never runs automatically. Reorder so automatic work does not wait on it.`)
      }
    }
  }
  const cycle = findCycle(all)
  if (cycle) errors.push(`Dependency cycle: ${cycle.join(' -> ')}.`)
  if (!cycle) errors.push(...assessCut(units, { existing }))
  if (!cycle) {
    const anc = ancestorsOf(all)
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++) {
        const a = all[i]
        const b = all[j]
        if (!units.includes(a) && !units.includes(b)) continue
        const ordered = anc.get(a.id)?.has(b.id) || anc.get(b.id)?.has(a.id)
        if (!ordered && overlaps(a.owns ?? [], b.owns ?? [])) {
          errors.push(`Units ${a.id} and ${b.id} can run in parallel but own overlapping files. Split ownership or add an edge that names what crosses.`)
        }
      }
    }
  }
  return errors
}

const topFolder = p => {
  const n = normalize(p)
  const i = n.indexOf('/')
  return i < 0 ? '.' : n.slice(0, i).toLowerCase()
}
const wholeFolder = p => {
  const n = normalize(p)
  return /\/\*\*$/.test(n) || (!/[*?]/.test(n) && !/\.[^/]+$/.test(n))
}

// Code node: is this a cut by blast radius, or a cut by folder? Units that each own whole
// folders, or a larger plan crammed into one folder, audit the same files from the same angle.
// Parallel units also need distinct lenses, or four workers produce one opinion and three echoes.
export function assessCut(units, { existing = [] } = {}) {
  const errors = []
  const fresh = units.filter(u => u.lane !== 'hard')
  if (!existing.length && fresh.length >= 2 && fresh.every(u => u.owns?.length && u.owns.every(wholeFolder))) {
    errors.push('Every unit owns whole folders, which is a cut by folder. Cut by blast radius: give each unit the specific files its change touches.')
  }
  if (!existing.length && fresh.length >= 3) {
    const tops = new Set(fresh.flatMap(u => (u.owns ?? []).map(topFolder)))
    if (tops.size === 1) errors.push(`All ${fresh.length} units sit in one top-level folder (${[...tops][0]}). Cut by blast radius so each unit sees something the others cannot.`)
  }
  const all = [...existing, ...units]
  const anc = ancestorsOf(all)
  for (const u of units) {
    if (!u.lens?.trim()) errors.push(`Unit ${u.id} has no lens.`)
  }
  for (const a of units) {
    for (const b of all) {
      if (a === b || (units.includes(b) && units.indexOf(b) < units.indexOf(a))) continue
      const parallel = !(anc.get(a.id)?.has(b.id) || anc.get(b.id)?.has(a.id))
      const lens = x => (x.lens ?? '').trim().toLowerCase()
      if (parallel && lens(a) && lens(a) === lens(b)) {
        errors.push(`Units ${a.id} and ${b.id} run in parallel with the same lens ("${a.lens}"). Give each a distinct angle or merge them.`)
      }
    }
  }
  return errors
}

// Runs units as their dependencies merge. `runUnit` resolves to
// { status: 'merged' | 'failed' | 'held', replacements? }. Replacements take the unit's
// place in the graph, and its dependents wait on them instead.
// `initial` carries statuses from an interrupted run: final ones (merged, held, failed, replaced)
// stay, anything else runs again. `canStart` returning a reason stops new work (the budget);
// ready units are then skipped while in-flight units finish. `onGraph` sees every rewiring.
export const FINAL = new Set(['merged', 'held', 'failed', 'replaced'])

export async function schedule(units, runUnit, { concurrency = 2, onEvent = () => {}, initial = {}, canStart = () => null, onGraph = () => {} } = {}) {
  const graph = units.map(u => ({ ...u, depends_on: [...(u.depends_on ?? [])] }))
  const status = new Map(graph.map(u => [u.id, FINAL.has(initial[u.id]) ? initial[u.id] : 'pending']))
  const results = new Map()
  const running = new Map()
  const stuck = s => s === 'failed' || s === 'held' || s === 'blocked' || s === 'skipped'

  for (;;) {
    let changed = true
    while (changed) {
      changed = false
      for (const u of graph) {
        if (status.get(u.id) !== 'pending') continue
        const bad = u.depends_on.find(d => stuck(status.get(d.unit)))
        if (bad) {
          status.set(u.id, 'blocked')
          results.set(u.id, { status: 'blocked', reason: `waits on ${bad.unit}, which ${status.get(bad.unit)}` })
          onEvent({ unit: u.id, status: 'blocked', reason: results.get(u.id).reason })
          changed = true
        }
      }
    }
    const ready = graph.filter(u => status.get(u.id) === 'pending' && u.depends_on.every(d => status.get(d.unit) === 'merged'))
    const stop = ready.length ? canStart() : null
    if (stop) {
      for (const u of ready) {
        status.set(u.id, 'skipped')
        results.set(u.id, { status: 'skipped', reason: stop })
        onEvent({ unit: u.id, status: 'skipped', reason: stop })
      }
      ready.length = 0
      if (!running.size) continue
    }
    while (running.size < concurrency && ready.length) {
      const u = ready.shift()
      status.set(u.id, 'running')
      onEvent({ unit: u.id, status: 'running' })
      running.set(u.id, Promise.resolve()
        .then(() => runUnit(u))
        .then(res => ({ u, res }), err => ({ u, res: { status: 'failed', reason: String(err?.message ?? err) } })))
    }
    if (!running.size) break
    const { u, res } = await Promise.race(running.values())
    running.delete(u.id)
    if (res.replacements?.length) {
      const ids = new Set(res.replacements.map(r => r.id))
      const fed = new Set(res.replacements.flatMap(r => (r.depends_on ?? []).map(d => d.unit)))
      const sinks = res.replacements.filter(r => !fed.has(r.id)).map(r => r.id)
      for (const r of res.replacements) {
        graph.push({ ...r, depends_on: [...(r.depends_on ?? [])] })
        status.set(r.id, 'pending')
      }
      for (const other of graph) {
        if (ids.has(other.id)) continue
        other.depends_on = other.depends_on.flatMap(d => d.unit === u.id ? sinks.map(s => ({ unit: s, consumes: d.consumes })) : [d])
      }
      status.set(u.id, 'replaced')
      onGraph(graph)
      results.set(u.id, { ...res, status: 'replaced' })
      onEvent({ unit: u.id, status: 'replaced', reason: `replanned into ${[...ids].join(', ')}` })
    } else {
      status.set(u.id, res.status)
      results.set(u.id, res)
      onEvent({ unit: u.id, status: res.status, reason: res.reason })
    }
  }
  return { status, results, graph }
}
