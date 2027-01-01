import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from './config.mjs'
import { loadRoster, loadUsage, NEARLY_OUT } from './accounts.mjs'
import { createCrew } from './crew.mjs'
import { Trace, makeAgents, runProcess, resolveCli } from './harness.mjs'
import { loadOverlay, TUNABLE, STEERABLE } from './overlay.mjs'
import { loadTasks, leakTerms, leakIn, runTask as benchRunTask, evalRoster, BENCH_DIR, STAGES } from './bench.mjs'
import { matches } from './glob.mjs'
import { git, gitTry, isClean } from './git.mjs'
import * as S from './schemas.mjs'
import { dataRoot, ensureDir, readJson, readText, runsRoot, say as print, writeJson, writeText } from './util.mjs'

// devcrew evolve: recursive self-improvement of devcrew's own harness.
//
// Each generation an improver agent reads the full history of earlier candidates (their patches,
// hypotheses, verdicts and the raw traces of every benchmark run) and makes one falsifiable change to
// the harness in its own git worktree. Code validates the change, a small batch of benchmark tasks
// screens it, the rest of the search split scores it, and hidden checks the agents never see decide
// every task. Parents are picked by how well their descendants do, so a change to the improver's own
// strategy (harness/proposer.md, which is part of the harness) survives only if candidates built after it
// improve. The evaluator, the selection rules, the gate, the checks and the benchmark are fixed.

export const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

export const TIERS = {
  overlay: ['harness/**', 'node-rules.md'],
  code: ['harness/**', 'node-rules.md', 'src/prompts.mjs', 'src/run.mjs', 'src/crew.mjs', 'src/accounts.mjs', 'src/trajectory.mjs', 'src/memory.mjs', 'src/graph.mjs'],
}
// Never changed by a candidate, whatever the tier: what scores, selects, gates and checks.
export const PROTECTED = ['src/evolve.mjs', 'src/bench.mjs', 'src/overlay.mjs', 'src/gate.mjs', 'src/checks.mjs', 'src/harness.mjs', 'src/budget.mjs', 'src/config.mjs', 'src/cli.mjs', 'src/git.mjs', 'test/**', 'bench/**', 'package.json', 'devcrew.ps1']

// Final pick weights over (score, cost), as in HarnessPro's lite, medium and heavy modes.
export const MODES = { lite: [1, 2], balanced: [1, 1], heavy: [2, 1] }

export const DEFAULTS = {
  generations: 4, budgetUsd: 40, codexTokens: 6000000, taskBudgetUsd: 3, minibatch: 2, repeats: 1,
  mode: 'heavy', tier: 'overlay', seed: 1, maxPatchLines: 300, realRuns: 5, codexUsdPerMTok: 1.5, promote: false,
}

const campaignsRoot = () => ensureDir(path.join(dataRoot(), 'evolve'))
const dirOf = id => path.join(campaignsRoot(), id)
const pad = n => `c${String(n).padStart(4, '0')}`

// Seeded randomness, so a campaign's choices are reproducible.
export function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
function gamma(k, rand) {
  if (k < 1) return gamma(k + 1, rand) * rand() ** (1 / k)
  const d = k - 1 / 3
  const c = 1 / Math.sqrt(9 * d)
  for (;;) {
    let x, v
    do {
      const u1 = rand() || 1e-12, u2 = rand()
      x = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2)
      v = 1 + c * x
    } while (v <= 0)
    v = v ** 3
    const u = rand()
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v
  }
}
export function betaSample(a, b, rand) {
  const x = gamma(a, rand)
  return x / (x + gamma(b, rand))
}

// Search-split success counts per candidate, and summed over each candidate's clade (itself and every
// descendant). The clade ratio is the Huxley-Godel Machine's estimate of a candidate's productivity:
// how good the agents built from it turn out, not only how good it is.
export function cladeCounts(state) {
  const own = {}
  for (const c of Object.values(state.candidates)) {
    const rs = Object.values(c.results ?? {}).filter(r => r.split === 'search' && !r.infra)
    own[c.id] = { s: rs.filter(r => r.success).length, f: rs.filter(r => !r.success).length }
  }
  const clade = Object.fromEntries(Object.keys(own).map(id => [id, { ...own[id] }]))
  for (const c of Object.values(state.candidates)) {
    for (let p = c.parent; p; p = state.candidates[p]?.parent) {
      clade[p].s += own[c.id].s
      clade[p].f += own[c.id].f
    }
  }
  return { own, clade }
}

const scoreable = c => ['evaluated', 'rejected'].includes(c.status) && Object.keys(c.results ?? {}).length

// Thompson sampling over clades. Temperature grows with the generation, so later picks exploit more.
export function selectParent(state, rand) {
  const { clade } = cladeCounts(state)
  const tau = 1 + state.gen / 2
  let best = null
  for (const c of Object.values(state.candidates).filter(scoreable)) {
    const k = clade[c.id]
    const draw = betaSample(tau * (1 + k.s), tau * (1 + k.f), rand)
    if (!best || draw > best.draw) best = { id: c.id, draw }
  }
  return best?.id ?? 'c0000'
}

const costOf = (r, cfg) => r.costUsd + (r.tokens / 1e6) * cfg.codexUsdPerMTok
export function summarize(c, tasks, cfg, split = 'search') {
  const rs = tasks.filter(t => t.split === split).map(t => c.results?.[t.id]).filter(Boolean)
  if (!rs.length) return null
  const n = rs.length
  return {
    n, score: rs.reduce((s, r) => s + r.fraction, 0) / n, pass: rs.filter(r => r.success).length / n,
    cost: rs.reduce((s, r) => s + costOf(r, cfg), 0) / n, complete: n === tasks.filter(t => t.split === split).length,
  }
}

// Cost per run of the same harness on the same task varies by half or more, so a lower mean says little.
// A cost claim is judged per task instead: the child's cost over the other's on each task both ran with the
// same outcome and no account fallback (a failed or rerouted run costs what it costs for other reasons).
export function costRatios(child, other, tasks, cfg, split = 'search') {
  const out = []
  for (const t of tasks.filter(x => x.split === split)) {
    const a = child.results?.[t.id], b = other.results?.[t.id]
    if (!a || !b || a.infra || b.infra || hadFallback(a) || hadFallback(b) || a.success !== b.success) continue
    const ca = costOf(a, cfg), cb = costOf(b, cfg)
    if (ca > 0 && cb > 0) out.push({ id: t.id, ratio: ca / cb })
  }
  return out
}
// The same pairing on the cost of the stages a candidate named in target_stages, before it was scored.
// One stage varies far less than a whole run, so a real cut there shows where the total cannot.
const stageCostOf = (r, stages, cfg) => stages.reduce((s, k) => s + (r.stages?.cost?.[k] ?? 0) + ((r.stages?.tokens?.[k] ?? 0) / 1e6) * cfg.codexUsdPerMTok, 0)
export const targetStages = c => [...new Set((c?.intent?.target_stages ?? []).filter(k => k in STAGES))]
// The search tasks a candidate said its change shows on; unknown ids and held-out tasks are dropped.
export const targetTasks = (c, tasks) => [...new Set((c?.intent?.target_tasks ?? []).filter(id => tasks.some(t => t.id === id && t.split === 'search')))]
export function stageRatios(child, other, tasks, cfg, split = 'search', stages = targetStages(child)) {
  if (!stages.length) return []
  const out = []
  for (const t of tasks.filter(x => x.split === split)) {
    const a = child.results?.[t.id], b = other.results?.[t.id]
    if (!a || !b || a.infra || b.infra || hadFallback(a) || hadFallback(b) || a.success !== b.success) continue
    const ca = stageCostOf(a, stages, cfg), cb = stageCostOf(b, stages, cfg)
    if (cb > 0) out.push({ id: t.id, ratio: Math.max(ca, 1e-6) / cb })
  }
  return out
}
export const geoMean = ratios => (ratios.length ? Math.exp(ratios.reduce((s, r) => s + Math.log(r.ratio), 0) / ratios.length) : 1)

// Reliably cheaper: at least four paired tasks, cheaper on all but one in five of them, and a geometric
// mean ratio at or below `max`. With no real change, passing that by chance is about one in ten or rarer.
export function reliablyCheaper(ratios, { max = 0.85 } = {}) {
  const n = ratios.length
  if (n < 4) return false
  return ratios.filter(r => r.ratio < 1).length >= n - Math.floor(n / 5) && geoMean(ratios) <= max
}

// Cheaper where it said it would be: the stages it named pass the per-task test, and the whole run is
// cheaper on the whole too (geometric mean below 1), so a cut in one stage cannot hide a rise elsewhere.
// By chance alone this is rarer than reliablyCheaper, which it requires of the named stages.
export function cheaperWhereClaimed(child, other, tasks, cfg, split = 'search') {
  const totals = costRatios(child, other, tasks, cfg, split)
  return reliablyCheaper(stageRatios(child, other, tasks, cfg, split)) && totals.length >= 4 && geoMean(totals) < 1
}
// A win on named stages holds out when: the named stages are cheaper on the held-out tasks too, since they
// are the claim and the part a held-out split tests; the whole run is not clearly dearer there (at most 10
// percent, the screening allowance, since four whole runs are mostly noise); and the whole run is cheaper over
// the search and held-out tasks together, the most evidence there is that the cut is not paid for elsewhere.
export function stageWinHolds(child, other, tasks, cfg) {
  const held = costRatios(child, other, tasks, cfg, 'heldout')
  const heldStage = stageRatios(child, other, tasks, cfg, 'heldout')
  const all = [...costRatios(child, other, tasks, cfg), ...held]
  return heldStage.length > 0 && geoMean(heldStage) < 1 && held.length > 0 && geoMean(held) <= 1.1 && all.length >= 4 && geoMean(all) < 1
}
// A fix that shows only on the tasks it named (target_tasks): each of them at most 0.75 of the other's
// cost with no loss of score, both sides averaged over at least two runs there since one run of a task
// with returns can swing by half, and the tasks it did not name level (geometric mean at most 1.05 over at
// least four of them), so the cut is not paid for elsewhere.
export const TARGET_RUNS = 2
export function targetedWin(child, other, tasks, cfg) {
  const targets = targetTasks(child, tasks)
  if (!targets.length) return false
  const onTargets = targets.every(id => {
    const a = child.results?.[id], b = other.results?.[id]
    if (!a || !b || a.infra || b.infra || hadFallback(a) || hadFallback(b)) return false
    if ((a.n ?? 1) < TARGET_RUNS || (b.n ?? 1) < TARGET_RUNS || (a.fraction ?? 0) < (b.fraction ?? 0) - 1e-9) return false
    const ca = costOf(a, cfg), cb = costOf(b, cfg)
    return cb > 0 && ca <= cb * 0.75
  })
  const rest = costRatios(child, other, tasks, cfg).filter(r => !targets.includes(r.id))
  return onTargets && rest.length >= 4 && geoMean(rest) <= 1.05
}
export const cheaperThan = (child, other, tasks, cfg) =>
  reliablyCheaper(costRatios(child, other, tasks, cfg)) || cheaperWhereClaimed(child, other, tasks, cfg) || targetedWin(child, other, tasks, cfg)

// Candidates no other candidate beats on both score and cost, among those scored on the whole search split.
export function frontier(state, tasks, cfg) {
  const scored = Object.values(state.candidates).filter(c => c.status === 'evaluated')
    .map(c => ({ c, s: summarize(c, tasks, cfg) })).filter(x => x.s?.complete)
  return scored.filter(x => !scored.some(y => y !== x && y.s.score >= x.s.score && y.s.cost <= x.s.cost && (y.s.score > x.s.score || y.s.cost < x.s.cost)))
}

// The final pick: candidates at or above the starting harness's score (the floor), closest to the ideal
// point under the mode's weights on normalized score and cost.
export function pickBest(state, tasks, cfg) {
  const front = frontier(state, tasks, cfg)
  const floor = summarize(state.candidates.c0000, tasks, cfg)?.score ?? 0
  // Above the floor on score, or level with it and reliably cheaper than the starting harness per task.
  // A lower mean cost alone is noise and never makes a candidate eligible.
  const base = state.candidates.c0000
  const eligible = front.filter(x => x.c.id === 'c0000' || x.s.score > floor + 1e-9
    || (x.s.score >= floor - 1e-9 && cheaperThan(x.c, base, tasks, cfg)))
  if (!eligible.length) return 'c0000'
  const [wp, wc] = MODES[cfg.mode] ?? MODES.heavy
  const lo = Math.min(...eligible.map(x => x.s.cost)), hi = Math.max(...eligible.map(x => x.s.cost))
  const smin = Math.min(...eligible.map(x => x.s.score)), smax = Math.max(...eligible.map(x => x.s.score))
  const j = x => wp * (smax > smin ? (smax - x.s.score) / (smax - smin) : 0) ** 2 + wc * (hi > lo ? (x.s.cost - lo) / (hi - lo) : 0) ** 2
  return eligible.sort((a, b) => j(a) - j(b) || b.s.score - a.s.score)[0].c.id
}

// A run where an account hit its usage limit and its work fell through to another account.
export const hadFallback = r => (r?.fallbacks?.count ?? 0) > 0

// Per-task change against the parent, as AutoSaddler records it. A flip where either run fell through
// to another account is confounded: account availability, not the change, may explain it.
export function transitions(child, parent) {
  const out = { fixed: [], regressed: [], confounded: [], stillFailing: [], stillPassing: [] }
  for (const [id, r] of Object.entries(child.results ?? {})) {
    const p = parent.results?.[id]
    if (!p || r.infra || p.infra) continue
    if (r.success !== p.success && (hadFallback(r) || hadFallback(p))) out.confounded.push(id)
    else if (r.success && !p.success) out.fixed.push(id)
    else if (!r.success && p.success) out.regressed.push(id)
    else if (r.success) out.stillPassing.push(id)
    else out.stillFailing.push(id)
  }
  return out
}

// What the outcome says about the hypothesis. A single run per task is noisy, so one flip is "uncertain"
// unless it matches what the improver predicted. Confounded flips count for neither side, and when they
// are the only flips the score and cost deltas are confounded too. "cheaper" needs the per-task test in
// reliablyCheaper, never a lower mean.
export function verdictOf(t, intent, sChild, sParent, ratios = [], claimed = false) {
  const predicted = new Set(intent?.expected_fixes ?? [])
  const hit = t.fixed.filter(id => predicted.has(id)).length
  if (t.fixed.length && !t.regressed.length) return hit || t.fixed.length > 1 ? 'supported' : 'uncertain'
  if (t.regressed.length && !t.fixed.length) return 'refuted'
  if (t.fixed.length && t.regressed.length) return 'mixed'
  if (t.confounded?.length) return 'uncertain'
  if (reliablyCheaper(ratios) || claimed) return 'cheaper'
  if (sChild && sParent && Math.abs(sChild.score - sParent.score) > 0.05) return sChild.score > sParent.score ? 'supported' : 'refuted'
  return predicted.size ? 'refuted' : 'uncertain'
}

// A task's result from several runs: the majority decides success, the means decide fraction and cost,
// and a fallback in any run confounds it. `have` is an earlier merged result to add to, or null.
export function mergeRuns(have, runs, split) {
  const n0 = have ? (have.n ?? 1) : 0
  const n = n0 + runs.length
  const wins = (have ? (have.wins ?? (have.success ? n0 : 0)) : 0) + runs.filter(r => r.success).length
  const mean = key => ((have ? (have[key] ?? 0) * n0 : 0) + runs.reduce((s, r) => s + (r[key] ?? 0), 0)) / n
  const last = runs[runs.length - 1] ?? have
  return {
    ...last, split: split ?? have?.split ?? last.split, n, wins, success: wins * 2 > n,
    fraction: mean('fraction'), costUsd: mean('costUsd'), tokens: mean('tokens'),
    fallbacks: {
      count: (have?.fallbacks?.count ?? 0) + runs.reduce((s, r) => s + (r.fallbacks?.count ?? 0), 0),
      nodes: [...new Set([...(have?.fallbacks?.nodes ?? []), ...runs.flatMap(r => r.fallbacks?.nodes ?? [])])],
    },
  }
}

// One run of a task is one draw, and the pick is the best of several noisy scores, so a task where the pick
// and the starting harness disagree is run again until each side has CONFIRM_RUNS, and the majority settles
// it. Campaign evo-20261202-081425-3761 turned down a sound candidate over one unlucky held-out run that two
// reruns by hand both passed; a lucky run would promote an unsound one the same way.
export const CONFIRM_RUNS = 3
// Held-out reruns may pass the campaign budget, like the held-out check itself, but for this many tasks at most.
export const CONFIRM_HELDOUT = 2
// The tasks where candidate `a` and `b` disagree on too few runs. One where a run fell through to another
// account stays on the list whatever its count, since account availability may explain it.
export function unsettled(a, b, tasks, split) {
  return tasks.filter(t => t.split === split).map(t => t.id).filter(id => {
    const x = a.results?.[id], y = b.results?.[id]
    return x && y && !x.infra && !y.infra && Math.abs((x.fraction ?? 0) - (y.fraction ?? 0)) > 1e-9
      && ((x.n ?? 1) < CONFIRM_RUNS || (y.n ?? 1) < CONFIRM_RUNS || hadFallback(x) || hadFallback(y))
  })
}
// The mean score with settled tasks counted by their majority: one passed in most of its runs counts in full.
export function settledScore(c, tasks, split = 'search') {
  const rs = tasks.filter(t => t.split === split).map(t => c.results?.[t.id]).filter(Boolean)
  return rs.length ? rs.reduce((s, r) => s + ((r.n ?? 1) >= CONFIRM_RUNS && r.success ? 1 : r.fraction), 0) / rs.length : null
}

// Stage one screens on a small batch: the tasks the candidate named in target_tasks, then the parent's
// failures (where a change can show), plus one task it passes (where a change can break something). With
// `rand`, the passing tasks are shuffled, so the candidates of a parent that passes everything are not all
// screened on the same two tasks' noise. Named tasks take at most all but one place, so a task the change
// is not about always checks that it breaks nothing.
export function minibatchFor(parent, tasks, size, rand = null, targets = []) {
  if (targets.length) {
    const named = targets.slice(0, Math.max(1, size - 1))
    const rest = minibatchFor(parent, tasks.filter(t => !named.includes(t.id)), Math.max(1, size - named.length), rand)
    return [...named, ...rest].slice(0, Math.max(1, size))
  }
  const shuffle = ids => {
    if (!rand) return ids
    const out = [...ids]
    for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [out[i], out[j]] = [out[j], out[i]] }
    return out
  }
  const search = tasks.filter(t => t.split === 'search').map(t => t.id)
  const failing = search.filter(id => !parent.results?.[id]?.success)
  const passing = shuffle(search.filter(id => parent.results?.[id]?.success))
  const pick = [...failing.slice(0, Math.max(1, size - (passing.length ? 1 : 0))), ...passing.slice(0, 1)]
  for (const id of [...failing, ...passing]) if (pick.length < size && !pick.includes(id)) pick.push(id)
  return pick.slice(0, Math.max(1, size))
}

// The change must stay inside the tier, leave protected files alone, carry no benchmark content, parse,
// and (in the code tier) keep the test suite green.
export async function validateCandidate(wt, { tier, terms, words = [], maxPatchLines, testCommand }) {
  const allowed = TIERS[tier]
  const status = (await git(wt, 'status', '--porcelain', '--untracked-files=all')).split(/\r?\n/).filter(Boolean)
  const changed = []
  const outside = []
  for (const line of status) {
    // The output is trimmed, so the first line may have lost the leading space of its status code.
    const m = line.match(/^([MADRCTU?! ]{1,2}) (.+)$/)
    if (!m) continue
    const code = m[1]
    const file = m[2].replace(/^"|"$/g, '').split(' -> ').pop()
    if (file.startsWith('.evolve/')) continue
    if (file.startsWith('bench/') && code.includes('D')) continue
    if (matches(file, allowed) && !matches(file, PROTECTED)) changed.push(file)
    else outside.push(file)
  }
  if (outside.length) return { ok: false, reason: `changed files outside the ${tier} tier: ${outside.slice(0, 8).join(', ')}` }
  if (!changed.length) return { ok: false, reason: 'the improver changed nothing' }
  await git(wt, 'add', '-A', '--', ...changed)
  const diff = await git(wt, 'diff', '--cached')
  const added = diff.split(/\r?\n/).filter(l => l.startsWith('+') && !l.startsWith('+++'))
  if (added.length + diff.split(/\r?\n/).filter(l => l.startsWith('-') && !l.startsWith('---')).length > maxPatchLines) {
    return { ok: false, reason: `the patch is larger than ${maxPatchLines} lines`, changed }
  }
  const leak = leakIn(added.join('\n'), [...terms, 'bench/', 'hidden_test'], words)
  if (leak) return { ok: false, reason: `the patch names benchmark content (${String(leak).slice(0, 60)})`, changed }
  const problems = loadOverlay(path.join(wt, 'harness')).problems
  if (problems.length) return { ok: false, reason: `the overlay does not load: ${problems.join('; ')}`, changed }
  for (const f of changed.filter(f => f.endsWith('.mjs'))) {
    const r = await runProcess([process.execPath], ['--check', path.join(wt, f)], { cwd: wt, timeoutMs: 60000 })
    if (r.code !== 0) return { ok: false, reason: `${f} does not parse: ${r.stderr.slice(0, 300)}`, changed }
  }
  if (tier === 'code' && testCommand) {
    // The suite includes tests of the shipped benchmark, which the improver's checkout leaves out. The
    // improver is done by now, so the benchmark comes back for the test run and goes again after it.
    const withheld = !fs.existsSync(path.join(wt, 'bench'))
    if (withheld) await gitTry(wt, 'checkout', '--', 'bench')
    let r
    try {
      r = await runProcess(testCommand, [], { cwd: wt, timeoutMs: 20 * 60000 })
    } finally {
      if (withheld) fs.rmSync(path.join(wt, 'bench'), { recursive: true, force: true })
    }
    if (r.code !== 0) return { ok: false, reason: `the test suite fails: ${(r.stdout + r.stderr).slice(-600)}`, changed }
  }
  return { ok: true, changed, diff }
}

// npm is a Node script. Run it on this Node, since npm's own Windows shim is not the kind resolveCli
// unwraps and a bare 'npm' cannot be spawned there without a shell.
export function npmCommand() {
  for (const cli of [process.env.npm_execpath, path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')]) {
    if (cli && /npm-cli\.js$/.test(cli) && fs.existsSync(cli)) return [process.execPath, cli]
  }
  return resolveCli('npm')
}

// A worktree of the devcrew repository at a commit, with the benchmark left out of its checkout.
async function checkout(root, wt, commit, branch) {
  await gitTry(root, 'worktree', 'remove', '--force', wt)
  fs.rmSync(wt, { recursive: true, force: true })
  if (branch && (await gitTry(root, 'rev-parse', '--verify', `refs/heads/${branch}`)).code === 0) {
    await git(root, 'worktree', 'add', '--no-checkout', '-q', wt, branch)
  } else if (branch) {
    await git(root, 'worktree', 'add', '--no-checkout', '-q', '-b', branch, wt, commit)
  } else {
    await git(root, 'worktree', 'add', '--no-checkout', '-q', '--detach', wt, commit)
  }
  await git(wt, 'reset', '-q')
  await git(wt, 'checkout', '--', '.', ':(exclude)bench')
}

function copyDir(from, to) {
  if (fs.existsSync(from)) fs.cpSync(from, to, { recursive: true })
}

// Everything the improver may read, laid out on disk: the index, then for the parent's lineage, the
// frontier and the latest candidates, each one's intent, outcome, patch and raw benchmark runs.
// What earlier finished campaigns tried, so a new one does not start blind: up to three, newest first,
// each candidate's change, verdict and per-task stage costs against its parent.
// Their numbers come from an older harness and other runs, so they are leads to test, not results.
export function earlierCampaigns(state, cfg, { limit = 3 } = {}) {
  const out = []
  let ids = []
  try { ids = fs.readdirSync(campaignsRoot()).filter(id => id.startsWith('evo-') && id !== state.id).sort().reverse() } catch { return out }
  for (const id of ids) {
    if (out.length >= limit) break
    const past = readJson(path.join(dirOf(id), 'state.json'), null)
    if (!past || past.status !== 'finished') continue
    const money = (r, k) => (r?.stages?.cost?.[k] ?? 0) + ((r?.stages?.tokens?.[k] ?? 0) / 1e6) * cfg.codexUsdPerMTok
    const lines = Object.values(past.candidates ?? {}).filter(c => c.id !== 'c0000').map(c => {
      const base = past.candidates[c.parent] ?? past.candidates.c0000
      const tasksRun = Object.keys(c.results ?? {}).filter(t => base?.results?.[t] && !c.results[t].infra)
      const per = tasksRun.map(t => {
        const a = base.results[t], b = c.results[t]
        const moved = Object.keys(STAGES).filter(k => Math.abs(money(b, k) - money(a, k)) >= 0.05).map(k => `${k} ${money(a, k).toFixed(2)} to ${money(b, k).toFixed(2)}`)
        return `${t} ${a.success ? 'pass' : 'fail'} to ${b.success ? 'pass' : 'fail'}, $${costOf(a, cfg).toFixed(2)} to $${costOf(b, cfg).toFixed(2)}${moved.length ? ` (${moved.join(', ')})` : ''}`
      })
      const what = String(c.intent?.hypothesis ?? '').replace(/\s+/g, ' ').slice(0, 300)
      return `- ${id}/${c.id}, ${c.intent?.kind ?? '-'}, ${c.verdict ?? c.status}${c.reason ? ` (${c.reason})` : ''}: ${what || '(no intent)'}${per.length ? ` Against its parent ${c.parent}: ${per.join('; ')}.` : ''}`
    })
    out.push({ id, base: past.base, promoted: past.promoted ?? null, best: past.best, lines })
  }
  return out
}

function writeEvidence(state, wt, parentId, tasks, cfg) {
  const ev = ensureDir(path.join(wt, '.evolve'))
  writeText(path.join(ev, 'INDEX.md'), indexMarkdown(state, tasks, cfg))
  for (const past of earlierCampaigns(state, cfg)) {
    for (const c of fs.readdirSync(path.join(dirOf(past.id), 'candidates'), { withFileTypes: true }).filter(d => d.isDirectory() && d.name !== 'c0000')) {
      for (const f of ['intent.json', 'outcome.json', 'patch.diff']) {
        const from = path.join(dirOf(past.id), 'candidates', c.name, f)
        if (fs.existsSync(from)) { ensureDir(path.join(ev, 'earlier', past.id, c.name)); fs.copyFileSync(from, path.join(ev, 'earlier', past.id, c.name, f)) }
      }
    }
  }
  const ids = new Set()
  for (let p = parentId; p; p = state.candidates[p]?.parent) ids.add(p)
  for (const x of frontier(state, tasks, cfg)) ids.add(x.c.id)
  for (const id of Object.keys(state.candidates).slice(-4)) ids.add(id)
  for (const id of ids) copyDir(path.join(dirOf(state.id), 'candidates', id), path.join(ev, 'candidates', id))
  if (cfg.realRuns > 0) {
    const real = ensureDir(path.join(ev, 'real-runs'))
    const root = runsRoot()
    const recent = fs.existsSync(root) ? fs.readdirSync(root).sort().reverse() : []
    let n = 0
    for (const runId of recent) {
      if (n >= cfg.realRuns) break
      const st = readJson(path.join(root, runId, 'state.json'), null)
      const report = path.join(root, runId, 'report.md')
      if (!st || st.eval || !fs.existsSync(report)) continue
      fs.copyFileSync(report, path.join(real, `${runId}.md`))
      n++
    }
  }
}

function stageRows(state, tasks, cfg) {
  const rows = []
  for (const c of Object.values(state.candidates)) {
    const rs = tasks.filter(t => t.split === 'search').map(t => c.results?.[t.id]).filter(r => r?.stages && !r.infra)
    if (!rs.length) continue
    const mean = f => rs.reduce((s, r) => s + f(r), 0) / rs.length
    const cells = Object.keys(STAGES).map(s => `$${mean(r => (r.stages.cost[s] ?? 0) + ((r.stages.tokens[s] ?? 0) / 1e6) * cfg.codexUsdPerMTok).toFixed(2)}`)
    rows.push(`| ${c.id} | ${cells.join(' | ')} | ${mean(r => r.stages.reviewRounds).toFixed(1)} | ${mean(r => r.stages.buildAttempts).toFixed(1)} | ${mean(r => r.stages.returns).toFixed(1)} |`)
  }
  return rows.length ? rows : ['| (no runs yet) |']
}

export function indexMarkdown(state, tasks, cfg) {
  const fmt = s => (s ? `${s.score.toFixed(2)} | ${(s.pass * 100).toFixed(0)}% | $${s.cost.toFixed(2)}` : '- | - | -')
  const search = tasks.filter(t => t.split === 'search')
  const front = new Set(frontier(state, tasks, cfg).map(x => x.c.id))
  const rows = Object.values(state.candidates).map(c => {
    const s = summarize(c, tasks, cfg)
    const t = c.transitions ?? {}
    const cell = v => String(v ?? '').replace(/\|/g, '/').replace(/\r?\n/g, ' ').slice(0, 220)
    return `| ${c.id}${front.has(c.id) ? ' *' : ''} | ${c.parent ?? '-'} | ${c.status} | ${c.intent?.kind ?? '-'} | ${fmt(s)} | ${(t.fixed ?? []).join(' ') || '-'} | ${(t.regressed ?? []).join(' ') || '-'} | ${c.verdict ?? '-'} | ${cell(c.intent?.hypothesis ?? c.reason ?? '')} |`
  })
  const grid = search.map(t => `| ${t.id} | ${Object.values(state.candidates).map(c => {
    const r = c.results?.[t.id]
    const mark = hadFallback(r) ? '*' : ''
    return !r ? '' : r.infra ? 'infra' : r.success ? `pass${mark}` : `fail${mark} ${r.checks.filter(k => k.ok).length}/${r.checks.length}`
  }).join(' | ')} |`)
  const lessons = Object.values(state.candidates).filter(c => c.verdict && c.id !== 'c0000')
    .map(c => `- ${c.id} from ${c.parent}, ${c.intent?.kind}, ${c.verdict}: ${c.intent?.hypothesis ?? ''} Fixed: ${(c.transitions?.fixed ?? []).join(', ') || 'none'}. Regressed: ${(c.transitions?.regressed ?? []).join(', ') || 'none'}.${c.transitions?.confounded?.length ? ` Confounded: ${c.transitions.confounded.join(', ')}.` : ''}`)
  const invalid = Object.values(state.candidates).filter(c => c.status === 'invalid').map(c => `- ${c.id}: ${c.reason}`)
  const earlier = earlierCampaigns(state, cfg).flatMap(p => [
    `### ${p.id} (from commit ${String(p.base).slice(0, 7)}; best ${p.best ?? '-'}${p.promoted ? `, promoted ${p.promoted}` : ', nothing promoted'})`, '', ...(p.lines.length ? p.lines : ['(no candidates)']), ''])
  return [
    `# Evolve campaign ${state.id}`,
    '',
    `Tier: ${state.opts.tier}. Generation ${state.gen} of ${state.opts.generations}. Spent: $${state.spent.usd.toFixed(2)} estimated, ${state.spent.tokens} Codex tokens.`,
    'Score is the mean fraction of hidden checks passed per search task; pass is the share of tasks with every hidden check green; cost is estimated dollars per task. * marks the Pareto frontier (no other candidate is both better and cheaper).',
    '',
    '| Candidate | Parent | Status | Kind | Score | Pass | Cost | Fixed | Regressed | Verdict | Hypothesis or reason |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    '## Where the cost went',
    '',
    'Mean estimated dollars per search task by stage (Codex tokens priced in), and mean review rounds, build attempts and gate returns per task. Per-task numbers are in each outcome.json under stages.',
    '',
    `| Candidate | ${Object.keys(STAGES).join(' | ')} | Review rounds | Build attempts | Returns |`,
    `| --- | ${Object.keys(STAGES).map(() => '---').join(' | ')} | --- | --- | --- |`,
    ...stageRows(state, tasks, cfg),
    '',
    '## Hidden check results per search task',
    '',
    'pass* or fail* means an account hit its usage limit during that run and its work fell through to another account (see fallbacks in outcome.json); a flip involving such a run is confounded, not fixed or regressed.',
    '',
    `| Task | ${Object.keys(state.candidates).join(' | ')} |`,
    `| --- | ${Object.keys(state.candidates).map(() => '---').join(' | ')} |`,
    ...grid,
    '',
    '## Lessons',
    '',
    ...(lessons.length ? lessons : ['(none yet)']),
    '',
    '## Rejected before evaluation',
    '',
    ...(invalid.length ? invalid : ['(none)']),
    '',
    '## Earlier campaigns',
    '',
    'What earlier campaigns tried, each candidate against its parent. Those runs used an older harness, and one run per task is noisy, so read these as leads to test and evidence of what did not work, not as results. A change rejected on a two-task screen may still be worth naming target_stages for. Their intent.json, outcome.json and patch.diff are in .evolve/earlier/<campaign>/<candidate>/.',
    '',
    ...(earlier.length ? earlier : ['(none)', '']),
    'Raw runs: candidates/<id>/tasks/<task>/run/ holds trace.jsonl, report.md, state.json and one folder per node with its request and answer. candidates/<id>/patch.diff is the change.',
    '',
  ].join('\n')
}

export function improverPrompt({ state, parentId, tasks, cfg, wt }) {
  const strategy = readText(path.join(wt, 'harness', 'proposer.md')).trim()
  const gen = state.gen
  const phase = gen <= Math.ceil(state.opts.generations / 3)
    ? 'This early generation, prefer a capability change: a setting, a rule or a mechanism.'
    : 'This generation, prefer steering or refining what already helped.'
  return `You are improving devcrew, a harness that turns one brief into verified code by running coding agents through a graph of nodes (spec, split, tests, unit builders, reviews). README.md and src/ describe it. The goal is a higher hidden-check pass rate on devcrew runs over a benchmark of briefs, then a lower cost per run.

You are in a git worktree of candidate ${parentId}. Make one change that tests one falsifiable hypothesis about why runs fail or cost too much.

Evidence:
- .evolve/INDEX.md lists every earlier candidate: parent, kind, hypothesis, verdict, the tasks it fixed or broke, score and cost, and the hidden-check result of every task.
- .evolve/candidates/<id>/ holds each candidate's intent.json, outcome.json, patch.diff and, under tasks/<task>/run/, the raw devcrew run of every benchmark task: trace.jsonl, report.md, state.json and one folder per node with its request and answer. Read the raw runs of the failing tasks before deciding. A summary loses the detail that explains a failure.
- .evolve/real-runs/ holds reports of recent real devcrew runs, as extra evidence of how runs go wrong.
- .evolve/earlier/<campaign>/<candidate>/ holds the intent, outcome and patch of candidates from earlier campaigns, summed up under "Earlier campaigns" in INDEX.md. Do not repeat one that was refuted; one left uncertain by a noisy screen may be worth trying again with target_stages, or with target_tasks when it was screened on tasks its change cannot reach.

Rules, enforced by code. A candidate that breaks one is discarded:
- Change only files matching: ${TIERS[state.opts.tier].join(', ')}. The evaluator, the gate, the checks, the tests and the benchmark are fixed.
- The hidden checks and task files are not available to you. Do not name tasks, add task-specific text or special-case any brief; a change must help briefs in general.
- harness/config.json accepts only: ${Object.keys(TUNABLE).join(', ')} (unitAttempts 1-5, replansPerUnit 0-2, splitRetries 0-3, integrationRounds 0-3, maxDiffLines 100-3000, maxParallel "auto" or 1-8, effort values low, medium, high or xhigh per node: spec, split, replan, tests, unitReview, review, builder, outsider, learn). harness/steering.json maps a node kind (${STEERABLE.join(', ')}) to guidance appended to that node's prompt.
- Keep the patch under ${cfg.maxPatchLines} changed lines. Prefer one additive change; a bundle of edits cannot tell you which one helped.
${state.opts.tier === 'code' ? "- npm test must pass. Run it before you answer. The test 'the shipped benchmark loads' fails here because the benchmark is left out of this checkout; devcrew runs the suite with the benchmark in place.\n" : ''}- Do not run devcrew or any benchmark. Do not commit; devcrew commits your change.
- ${phase}

The improver's strategy follows. It is harness/proposer.md, and it is part of the harness: you may change it too, and a better strategy is judged by how the candidates built after it do.

${strategy}

Answer with: kind (capability or steering), hypothesis, evidence (files you read and what they showed), change (what you edited), expected_fixes (task ids from INDEX.md you expect to flip from fail to pass; may be empty), target_stages (for a cost change, the stages in "Where the cost went" you expect to cost less: plan, tests, build, unitReview, review or docs; they are compared task by task, which shows a cut of one stage that whole-run costs hide, while the whole run must still come out cheaper; empty for a score change), target_tasks (search task ids where the change should show when it fixes something only some tasks hit, such as one repository shape; screening runs on them, so name them whenever a change cannot show on every task; empty otherwise), risk.`
}

function newState(opts, base, tasksDir) {
  const id = `evo-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-')}-${Math.random().toString(16).slice(2, 6)}`
  return {
    version: 1, id, root: opts.root, base, tasksDir, status: 'running', started: new Date().toISOString(), gen: 0,
    opts, spent: { usd: 0, tokens: 0 }, candidates: { c0000: { id: 'c0000', parent: null, commit: base, branch: null, status: 'evaluating', results: {} } },
    heldout: {}, best: null, promoted: null,
  }
}

export class Paused extends Error {}

// Runs the campaign until its generations or budget are used up. deps can replace the improver and the
// task runner (the tests do); everything else is the real thing.
export async function runCampaign(state, deps = {}) {
  const cfg = { ...DEFAULTS, ...state.opts }
  const say = deps.say ?? print
  const dir = ensureDir(dirOf(state.id))
  const save = () => writeJson(path.join(dir, 'state.json'), state)
  const tasks = deps.tasks ?? loadTasks(state.tasksDir)
  const terms = leakTerms(tasks)
  const rand = rng(cfg.seed + state.gen * 7919)
  const wtRoot = ensureDir(path.join(dir, 'wt'))
  const over = () => state.spent.usd >= cfg.budgetUsd || state.spent.tokens >= cfg.codexTokens
  // The held-out check runs two candidates on every held-out task, so new generations stop early enough to
  // leave that much budget, estimated from the mean cost of the runs so far. The check itself always finishes.
  const heldoutCount = tasks.filter(t => t.split === 'heldout').length
  const meanRun = () => {
    const rs = Object.values(state.candidates).flatMap(c => Object.values(c.results ?? {}))
    return rs.length ? rs.reduce((x, r) => x + r.costUsd, 0) / rs.length : cfg.taskBudgetUsd
  }
  const reserve = () => 2 * heldoutCount * meanRun()
  const noRoomForGeneration = () => over() || state.spent.usd + reserve() >= cfg.budgetUsd
  const runTask = deps.runTask ?? (async (args) => {
    const { drop } = await import('./run.mjs')
    return benchRunTask({ ...args, dropRun: id => drop(id) })
  })
  let crew = null
  const propose = deps.propose ?? (async ({ wt, prompt, stageDir }) => {
    if (!crew) {
      const pcfg = loadConfig(state.root)
      const trace = new Trace(dir)
      crew = createCrew({ roster: loadRoster(pcfg), raw: makeAgents({ cfg: pcfg, trace }), cfg: pcfg, trace, say })
    }
    const checks = state.opts.tier === 'code' ? [{ name: 'tests', command: 'npm test' }] : []
    return crew.ask({ node: 'improve', stageDir, cwd: wt, prompt, schema: S.IMPROVE, checks, effort: loadConfig(state.root).effort.improve })
  })

  const evaluate = async (c, wt, ids, { always = false } = {}) => {
    for (const id of ids) {
      if (c.results[id] && !c.results[id].infra) continue
      if (!always && over()) return false
      const task = tasks.find(t => t.id === id)
      const runs = []
      for (let k = 0; k < cfg.repeats; k++) {
        say(`  ${c.id} on ${id}${cfg.repeats > 1 ? ` (run ${k + 1})` : ''}...`)
        let r = await runTask({ task, harnessRoot: wt, out: path.join(dir, 'candidates', c.id, 'tasks', id), budgetUsd: cfg.taskBudgetUsd, accounts: cfg.accounts })
        if (r.infra && !r.limited) r = await runTask({ task, harnessRoot: wt, out: path.join(dir, 'candidates', c.id, 'tasks', id), budgetUsd: cfg.taskBudgetUsd, accounts: cfg.accounts })
        state.spent.usd += r.costUsd
        state.spent.tokens += r.tokens
        if (r.limited) { save(); throw new Paused(`The benchmark run of ${id} paused, so the campaign pauses too. ${r.error}`) }
        runs.push(r)
      }
      c.results[id] = mergeRuns(null, runs, task.split)
      say(`    ${c.results[id].infra ? 'infra failure' : c.results[id].success ? 'pass' : 'fail'}: ${c.results[id].checks.filter(k => k.ok).length}/${task.checks.length} hidden checks, $${c.results[id].costUsd.toFixed(2)}`)
      save()
    }
    return true
  }
  // More runs of one task, merged into its result, until it has `total` (target tasks need two a side).
  const addRuns = async (c, wt, id, total, { why = 'a named task', always = false } = {}) => {
    const have = c.results[id]
    if (!have || have.infra || (have.n ?? 1) >= total) return true
    const task = tasks.find(t => t.id === id)
    const runs = []
    for (let k = have.n ?? 1; k < total; k++) {
      if (!always && over()) return false
      say(`  ${c.id} on ${id} (run ${k + 1}, ${why})...`)
      const r = await runTask({ task, harnessRoot: wt, out: path.join(dir, 'candidates', c.id, 'tasks', `${id}-run${k + 1}`), budgetUsd: cfg.taskBudgetUsd, accounts: cfg.accounts })
      state.spent.usd += r.costUsd
      state.spent.tokens += r.tokens
      if (r.limited) { save(); throw new Paused(`The benchmark run of ${id} paused, so the campaign pauses too. ${r.error}`) }
      if (r.infra) return false
      runs.push(r)
    }
    c.results[id] = mergeRuns(have, runs, task.split)
    say(`    ${id}: $${c.results[id].costUsd.toFixed(2)} per run over ${c.results[id].n} runs`)
    save()
    return true
  }
  const recordOutcome = c => {
    writeJson(path.join(dir, 'candidates', c.id, 'outcome.json'), {
      status: c.status, verdict: c.verdict ?? null, transitions: c.transitions ?? null, reason: c.reason ?? null,
      summary: summarize(c, tasks, cfg), targetStages: targetStages(c),
      // Cost over the parent's per paired task, whole run and named stages, and their geometric means.
      ...(c.costRatios ? { costRatios: c.costRatios, costRatio: geoMean(c.costRatios) } : {}),
      ...(c.stageRatios?.length ? { stageRatios: c.stageRatios, stageRatio: geoMean(c.stageRatios) } : {}), results: Object.fromEntries(Object.entries(c.results).map(([k, r]) => [k, { success: r.success, fraction: r.fraction, runs: r.n ?? 1, checks: r.checks, costUsd: r.costUsd, tokens: r.tokens, status: r.status, review: r.review, infra: r.infra, runFailed: r.runFailed ?? false, failedNode: r.failedNode ?? null, accounts: r.accounts ?? {}, fallbacks: r.fallbacks ?? { count: 0, nodes: [] }, stages: r.stages ?? null }])),
    })
    writeText(path.join(dir, 'INDEX.md'), indexMarkdown(state, tasks, cfg))
    save()
  }

  try {
    // The starting harness, scored on the whole search split: the floor every candidate must clear.
    const root = state.candidates.c0000
    if (root.status === 'evaluating') {
      say(`Scoring the starting harness (${root.commit.slice(0, 8)}) on ${tasks.filter(t => t.split === 'search').length} search task(s).`)
      const wt = path.join(wtRoot, 'c0000')
      await checkout(state.root, wt, root.commit)
      try {
        if (!(await evaluate(root, wt, tasks.filter(t => t.split === 'search').map(t => t.id)))) { say('The budget ran out while scoring the starting harness.') }
      } finally { await gitTry(state.root, 'worktree', 'remove', '--force', wt) }
      root.status = 'evaluated'
      root.verdict = 'baseline'
      recordOutcome(root)
    }

    // A candidate interrupted mid-evaluation is finished first; one interrupted while proposing is redone.
    const unfinished = () => Object.values(state.candidates).find(x => x.id !== 'c0000' && (x.status === 'evaluating' || x.status === 'screening'))
    for (const x of Object.values(state.candidates)) {
      if (x.status === 'proposing') { delete state.candidates[x.id]; state.gen-- }
    }
    while ((state.gen < cfg.generations && !noRoomForGeneration()) || (unfinished() && !over())) {
      let c = unfinished()
      if (!c) {
        state.gen++
        const parentId = selectParent(state, rand)
        const parent = state.candidates[parentId]
        const id = pad(Object.keys(state.candidates).length)
        c = { id, parent: parentId, depth: (parent.depth ?? 0) + 1, branch: `evolve/${state.id}/${id}`, status: 'proposing', results: {} }
        state.candidates[id] = c
        save()
        say(`Generation ${state.gen}: ${id} from ${parentId}.`)
        const wt = path.join(wtRoot, id)
        await checkout(state.root, wt, parent.commit, c.branch)
        try {
          writeEvidence(state, wt, parentId, tasks, cfg)
          const stageDir = ensureDir(path.join(dir, 'candidates', id, 'improver'))
          let answer
          try {
            const r = await propose({ wt, prompt: improverPrompt({ state, parentId, tasks, cfg, wt }), stageDir, state, parentId })
            answer = r.answer
            state.spent.usd += r.costUsd ?? 0
            state.spent.tokens += r.tokens ?? 0
          } catch (err) {
            if (err.limited) { delete state.candidates[id]; state.gen--; save(); throw new Paused(`The improver could not run: ${err.message}`) }
            c.status = 'invalid'
            c.reason = `the improver failed: ${err.message.slice(0, 300)}`
            recordOutcome(c)
            say(`  ${id} discarded: ${c.reason}`)
            continue
          }
          c.intent = answer
          writeJson(path.join(dir, 'candidates', id, 'intent.json'), answer)
          const v = await validateCandidate(wt, { tier: cfg.tier, terms, words: tasks.map(t => t.id), maxPatchLines: cfg.maxPatchLines, testCommand: deps.testCommand ?? [...npmCommand(), 'test'] })
          if (!v.ok) {
            c.status = 'invalid'
            c.reason = v.reason
            recordOutcome(c)
            say(`  ${id} discarded: ${v.reason}`)
            continue
          }
          writeText(path.join(dir, 'candidates', id, 'patch.diff'), v.diff)
          const kind = answer.kind === 'capability' ? 'capability' : 'steering'
          await git(wt, 'commit', '-q', '-m', `updated harness: ${kind} change ${id}`.slice(0, 72))
          c.commit = await git(wt, 'rev-parse', 'HEAD')
          c.files = v.changed
          c.status = 'screening'
          save()
          say(`  ${id} (${kind}): ${String(answer.hypothesis).slice(0, 200)}`)
        } finally { await gitTry(state.root, 'worktree', 'remove', '--force', wt) }
      }

      const parent = state.candidates[c.parent]
      const wt = path.join(wtRoot, c.id)
      await checkout(state.root, wt, c.commit)
      try {
        if (c.status === 'screening') {
          // Seeded by the campaign seed and the candidate, so a resume screens on the same batch.
          const targets = targetTasks(c, tasks)
          const batch = minibatchFor(parent, tasks, cfg.minibatch, rng((cfg.seed ?? 1) * 7919 + Number(c.id.slice(1))), targets)
          say(`  Screening ${c.id} on ${batch.join(', ')}.`)
          if (!(await evaluate(c, wt, batch))) break
          const sum = (x, ids) => ids.reduce((s, id) => s + (x.results[id]?.fraction ?? 0), 0)
          const cost = (x, ids) => ids.reduce((s, id) => s + (x.results[id] ? costOf(x.results[id], cfg) : 0), 0)
          const better = sum(c, batch) > sum(parent, batch) + 1e-9
          // Level on score and cheaper on every screened task, not just on the total. Or, for a candidate
          // that named its stages: those stages at least 15 percent cheaper on every screened task, with the
          // total no more than 10 percent up, since two whole runs cannot show a cut of one stage.
          const level = Math.abs(sum(c, batch) - sum(parent, batch)) < 1e-9
          const both = id => c.results[id] && parent.results[id]
          const named = targetStages(c)
          // A candidate that named tasks is judged for cost on those; the other batch task is a canary that
          // must keep its score and come out no more than 25 percent dearer, the most one run's noise gives.
          const judged = batch.filter(id => targets.includes(id))
          const on = judged.length ? judged : batch
          const canaryOk = batch.filter(id => !judged.includes(id)).every(id => both(id)
            && (c.results[id].fraction ?? 0) >= (parent.results[id].fraction ?? 0) - 1e-9
            && (!judged.length || costOf(c.results[id], cfg) <= costOf(parent.results[id], cfg) * 1.25))
          const cheaper = level && canaryOk && ((cost(c, on) < cost(parent, on) * 0.9
            && on.every(id => both(id) && costOf(c.results[id], cfg) < costOf(parent.results[id], cfg)))
            || (named.length > 0 && cost(c, on) <= cost(parent, on) * 1.1
              && on.every(id => both(id) && stageCostOf(parent.results[id], named, cfg) > 0
                && stageCostOf(c.results[id], named, cfg) <= stageCostOf(parent.results[id], named, cfg) * 0.85)))
          if (!better && !cheaper) {
            c.status = 'rejected'
            c.transitions = transitions(c, parent)
            c.verdict = verdictOf(c.transitions, c.intent, null, null)
            c.reason = 'did not beat its parent on the screening batch'
            recordOutcome(c)
            say(`  ${c.id} rejected on the screening batch (${c.verdict}).`)
            continue
          }
          c.status = 'evaluating'
          save()
        }
        say(`  ${c.id} passed screening; scoring it on the rest of the search split.`)
        const done = await evaluate(c, wt, tasks.filter(t => t.split === 'search').map(t => t.id))
        const named = targetTasks(c, tasks)
        if (done && named.length) {
          for (const id of named) await addRuns(c, wt, id, TARGET_RUNS)
          const root = state.candidates.c0000
          if (named.some(id => (root.results[id]?.n ?? 1) < TARGET_RUNS)) {
            const rootWt = path.join(wtRoot, 'c0000')
            await checkout(state.root, rootWt, root.commit)
            try { for (const id of named) await addRuns(root, rootWt, id, TARGET_RUNS) } finally { await gitTry(state.root, 'worktree', 'remove', '--force', rootWt) }
          }
        }
        c.transitions = transitions(c, parent)
        c.costRatios = costRatios(c, parent, tasks, cfg)
        c.stageRatios = stageRatios(c, parent, tasks, cfg)
        c.verdict = verdictOf(c.transitions, c.intent, summarize(c, tasks, cfg), summarize(parent, tasks, cfg), c.costRatios, cheaperWhereClaimed(c, parent, tasks, cfg) || targetedWin(c, state.candidates.c0000, tasks, cfg))
        c.status = 'evaluated'
        if (!done) c.reason = 'the budget ran out before every search task was scored'
        recordOutcome(c)
        const s = summarize(c, tasks, cfg)
        say(`  ${c.id}: score ${s.score.toFixed(2)}, pass ${(s.pass * 100).toFixed(0)}%, $${s.cost.toFixed(2)} per task, ${c.verdict}.`)
      } finally { await gitTry(state.root, 'worktree', 'remove', '--force', wt) }
    }

    // Held-out confirmation: the pick and the starting harness on tasks no selection step has seen.
    state.best = pickBest(state, tasks, cfg)
    // Settles the tasks where the pick and the starting harness disagree, and returns those left open. On
    // search tasks the reruns must leave the held-out check its budget; what does not fit stays open. Held out,
    // only a task the pick did worse on can change the answer, so only those run again.
    const settle = async split => {
      const pair = [state.candidates[state.best], state.candidates.c0000]
      const held = split === 'heldout'
      const ids = state.best === 'c0000' ? [] : unsettled(...pair, tasks, split)
        .filter(id => !held || pair[0].results[id].fraction < pair[1].results[id].fraction)
      let now = ids.filter(id => !pair.some(c => hadFallback(c.results[id])))
      if (held) now = now.slice(0, CONFIRM_HELDOUT)
      else {
        let spend = state.spent.usd + reserve()
        now = now.filter(id => {
          const cost = pair.reduce((s, c) => s + Math.max(0, CONFIRM_RUNS - (c.results[id].n ?? 1)) * meanRun(), 0)
          if (spend + cost > cfg.budgetUsd) return false
          spend += cost
          return true
        })
      }
      if (now.length) {
        say(`Running ${now.join(', ')} again: ${state.best} and the starting harness disagree there.`)
        for (const c of pair) {
          const wt = path.join(wtRoot, `${held ? 'heldout-' : ''}settle-${c.id}`)
          await checkout(state.root, wt, c.commit)
          try { for (const id of now) await addRuns(c, wt, id, CONFIRM_RUNS, { why: 'to settle a disagreement', always: held }) } finally { await gitTry(state.root, 'worktree', 'remove', '--force', wt) }
          recordOutcome(c)
        }
      }
      state.settled = [...(state.settled ?? []), ...ids.map(id => ({ id, split, best: [pair[0].results[id].wins ?? Number(pair[0].results[id].success), pair[0].results[id].n ?? 1], start: [pair[1].results[id].wins ?? Number(pair[1].results[id].success), pair[1].results[id].n ?? 1] }))]
      return unsettled(...pair, tasks, split)
    }
    state.settled = []
    const openSearch = await settle('search')
    const heldout = tasks.filter(t => t.split === 'heldout').map(t => t.id)
    if (heldout.length && state.best !== 'c0000') {
      for (const id of [state.best, 'c0000']) {
        const c = state.candidates[id]
        const wt = path.join(wtRoot, `heldout-${id}`)
        await checkout(state.root, wt, c.commit)
        try {
          say(`Held-out check: ${id} on ${heldout.join(', ')}.`)
          await evaluate(c, wt, heldout, { always: true })
        } finally { await gitTry(state.root, 'worktree', 'remove', '--force', wt) }
        recordOutcome(c)
      }
      await settle('heldout')
    }
    const hb = summarize(state.candidates[state.best], tasks, cfg, 'heldout')
    const h0 = summarize(state.candidates.c0000, tasks, cfg, 'heldout')
    const sb = summarize(state.candidates[state.best], tasks, cfg)
    const s0 = summarize(state.candidates.c0000, tasks, cfg)
    // A score win must hold on the held-out tasks; a cost win must also show there, with the held-out
    // tasks cheaper on the whole (geometric mean below 1) under the same per-task pairing.
    const bestC = state.candidates[state.best]
    // A score win also needs every disagreement behind it settled, so one lucky run never promotes.
    const base = state.candidates.c0000
    const scoreWin = sb && s0 && !openSearch.length && settledScore(bestC, tasks) > settledScore(base, tasks) + 1e-9
    const byTotal = reliablyCheaper(costRatios(bestC, base, tasks, cfg))
    const byStage = !byTotal && cheaperWhereClaimed(bestC, base, tasks, cfg)
    const byTarget = !byTotal && !byStage && targetedWin(bestC, base, tasks, cfg)
    const costWin = sb && s0 && !scoreWin && (byTotal || byStage || byTarget)
    const heldRatios = costRatios(bestC, base, tasks, cfg, 'heldout')
    const heldStage = stageRatios(bestC, base, tasks, cfg, 'heldout')
    const allRatios = [...costRatios(bestC, base, tasks, cfg), ...heldRatios]
    state.heldout = { best: hb, baseline: h0, costRatio: heldRatios.length ? geoMean(heldRatios) : null, ...(byStage ? { stageRatio: heldStage.length ? geoMean(heldStage) : null, allRatio: allRatios.length ? geoMean(allRatios) : null } : {}) }
    // A cost win shows held out as a lower whole-run cost; one won on named stages as cheaper stages held
    // out with the whole run cheaper over every task (stageWinHolds).
    state.promotable = Boolean(state.best !== 'c0000' && (scoreWin || costWin)
      && (!heldout.length || (hb?.complete && h0?.complete && settledScore(bestC, tasks, 'heldout') >= settledScore(base, tasks, 'heldout') - 1e-9
        && (!costWin || (byStage ? stageWinHolds(bestC, base, tasks, cfg)
          // A targeted fix names search tasks, so held out it need only not cost more beyond noise.
          : byTarget ? heldRatios.length > 0 && geoMean(heldRatios) <= 1.1
          : heldRatios.length && geoMean(heldRatios) < 1)))))
    state.status = 'finished'
    save()
    writeText(path.join(dir, 'INDEX.md'), indexMarkdown(state, tasks, cfg))
    writeText(path.join(dir, 'report.md'), reportMarkdown(state, tasks, cfg))
    say(reportMarkdown(state, tasks, cfg))
    if (state.promotable && cfg.promote) await promote(state.id, state.best, { say })
    return state
  } catch (err) {
    if (err instanceof Paused) {
      state.status = 'paused'
      state.paused = err.message
      save()
      say(`${err.message}\nResume with devcrew evolve resume ${state.id} once the limit resets.`)
      return state
    }
    state.status = 'failed'
    state.error = err.message
    save()
    throw err
  }
}

export function reportMarkdown(state, tasks, cfg) {
  const f = s => (s ? `score ${s.score.toFixed(2)}, pass ${(s.pass * 100).toFixed(0)}%, $${s.cost.toFixed(2)} per task` : 'not scored')
  const best = state.candidates[state.best]
  const lineage = []
  for (let p = state.best; p && p !== 'c0000'; p = state.candidates[p]?.parent) lineage.unshift(p)
  return [
    `# Evolve ${state.id}`,
    '',
    `Generations: ${state.gen}. Candidates: ${Object.keys(state.candidates).length}. Spent: $${state.spent.usd.toFixed(2)} estimated, ${state.spent.tokens} Codex tokens.`,
    '',
    `Starting harness: search ${f(summarize(state.candidates.c0000, tasks, cfg))}; held-out ${f(state.heldout?.baseline)}.`,
    `Best (${state.best}, ${cfg.mode} mode): search ${f(summarize(best, tasks, cfg))}; held-out ${f(state.heldout?.best)}.`,
    ...(state.heldout?.costRatio != null ? [`Held-out cost over the starting harness, geometric mean per task: ${state.heldout.costRatio.toFixed(2)}${state.heldout.stageRatio != null ? `; in the stages it named, ${state.heldout.stageRatio.toFixed(2)}` : ''}${state.heldout.allRatio != null ? `. Whole-run cost over every task, search and held out: ${state.heldout.allRatio.toFixed(2)}` : ''}.`] : []),
    ...(state.settled?.length ? [`Tasks where the two disagreed, passes over runs: ${state.settled.map(x => `${x.id} (${x.split}) ${state.best} ${x.best.join(' of ')}, start ${x.start.join(' of ')}${Math.min(x.best[1], x.start[1]) < CONFIRM_RUNS ? ', not settled, so it cannot count as a win' : ''}`).join('; ')}.`] : []),
    lineage.length ? `Lineage: ${lineage.map(id => `${id} (${state.candidates[id].intent?.kind}: ${String(state.candidates[id].intent?.hypothesis ?? '').slice(0, 140)})`).join(' -> ')}` : 'No candidate beat the starting harness.',
    '',
    state.promotable
      ? `Promotable: it beats the starting harness on search and holds up on held-out tasks. Apply it with devcrew evolve promote ${state.id}${state.promoted ? ` (done: ${state.promoted})` : ''}.`
      : 'Not promotable: no candidate both beat the starting harness on search and held up on held-out tasks.',
    '',
    `Full history: ${path.join(dirOf(state.id), 'INDEX.md')}`,
  ].join('\n')
}

// Files no benchmark run reads: the tests, the README, the improver's own strategy and this file.
const RUN_BLIND = ['test', 'README.md', 'harness/proposer.md', 'src/evolve.mjs']

// True when nothing a benchmark run can see differs between two commits: every changed line is in a
// file no run reads, or is a blank or // comment line in a module. Anything else, the benchmark included,
// means the runs could differ.
export async function sameForRuns(root, from, to) {
  if (from === to) return true
  const r = await gitTry(root, 'diff', '-U0', '--no-color', from, to, '--', '.', ...RUN_BLIND.map(p => `:(exclude)${p}`))
  if (r.code !== 0) return false
  let file = ''
  for (const line of r.stdout.split(/\r?\n/)) {
    if (line.startsWith('diff --git')) { file = line.split(' b/').pop(); continue }
    if (/^(\+\+\+|---) /.test(line)) continue
    if (/^Binary files/.test(line)) return false
    if (!/^[+-]/.test(line)) continue
    const text = line.slice(1).trim()
    if (/\.m?js$/.test(file) && (text === '' || text.startsWith('//'))) continue
    return false
  }
  return true
}

// A candidate an earlier campaign scored on every task, whose commit runs the same as `base`: its results
// can be the new campaign's starting scores, so the campaign spends its budget on new candidates. One run
// per task either way, and the same noise; the raw runs come along as evidence. `accounts` are the ids the
// new campaign's runs may use: a result that ran a node on any other account is not reused.
export async function reusableBaseline(root, base, tasksDir, tasks, { exclude, accounts = null } = {}) {
  let ids = []
  try { ids = fs.readdirSync(campaignsRoot()).filter(id => id.startsWith('evo-') && id !== exclude).sort().reverse() } catch { return null }
  const all = tasks.map(t => t.id)
  for (const id of ids) {
    const past = readJson(path.join(dirOf(id), 'state.json'), null)
    if (!past || past.status !== 'finished' || path.resolve(past.tasksDir ?? '') !== path.resolve(tasksDir)) continue
    const ready = Object.values(past.candidates ?? {}).filter(c => c.commit && c.status === 'evaluated'
      && all.every(t => c.results?.[t] && !c.results[t].infra && !hadFallback(c.results[t])
        && (!accounts || Object.values(c.results[t].accounts ?? {}).every(id => accounts.includes(id)))))
    for (const c of ready) if (await sameForRuns(root, c.commit, base)) return { campaign: id, candidate: c.id, results: c.results }
  }
  return null
}

export async function startCampaign(options = {}) {
  const opts = { ...DEFAULTS, ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)) }
  opts.root = path.resolve(opts.root ?? REPO_ROOT)
  if (!TIERS[opts.tier]) throw new Error(`Tier must be ${Object.keys(TIERS).join(' or ')}.`)
  if (!MODES[opts.mode]) throw new Error(`Mode must be ${Object.keys(MODES).join(', ')}.`)
  const tasksDir = path.resolve(opts.tasks ?? BENCH_DIR)
  const tasks = loadTasks(tasksDir)
  if (!tasks.some(t => t.split === 'search')) throw new Error('The benchmark has no search tasks.')
  const base = await git(opts.root, 'rev-parse', 'HEAD')
  if (!(await isClean(opts.root))) print('Note: the devcrew repository has uncommitted changes; the campaign starts from its last commit.')
  const state = newState(opts, base, tasksDir)
  let usable = null
  try { usable = evalRoster(loadRoster({}), opts.accounts).accounts.map(a => a.id) } catch {}
  const reuse = opts.freshBaseline ? null : await reusableBaseline(opts.root, base, tasksDir, tasks, { exclude: state.id, accounts: usable })
  if (reuse) {
    const root = state.candidates.c0000
    root.results = JSON.parse(JSON.stringify(reuse.results))
    root.reusedFrom = `${reuse.campaign}/${reuse.candidate}`
    copyDir(path.join(dirOf(reuse.campaign), 'candidates', reuse.candidate, 'tasks'), path.join(dirOf(state.id), 'candidates', 'c0000', 'tasks'))
  }
  writeJson(path.join(ensureDir(dirOf(state.id)), 'state.json'), state)
  print(`Evolve ${state.id}: ${opts.generations} generation(s), ${opts.tier} tier, budget $${opts.budgetUsd} and ${opts.codexTokens} Codex tokens.`)
  if (reuse) print(`The starting harness runs the same as ${reuse.campaign}/${reuse.candidate}, which was scored on every task, so its scores are reused.`)
  print(`History: ${dirOf(state.id)}`)
  return runCampaign(state, options.deps)
}

export function loadCampaign(id) {
  const state = readJson(path.join(dirOf(id), 'state.json'), null)
  if (!state) throw new Error(`No evolve campaign named ${id}. See devcrew evolve status.`)
  return state
}

export async function resumeCampaign(id, deps) {
  const state = loadCampaign(id)
  if (state.status === 'finished') throw new Error(`${id} is finished. Start a new campaign, or promote it.`)
  state.status = 'running'
  delete state.paused
  return runCampaign(state, deps)
}

// When the accounts a paused campaign runs on should have usage again: per account, the latest of its
// remembered limit and the reset of every window at or past the level that takes it out of a benchmark
// run (nearly out, or its own maxUsagePercent). null when nothing known holds them, a signed-out login
// for one, since waiting will not help.
export function usageReturnsAt({ usage, accounts, now = new Date() }) {
  let latest = null
  for (const a of accounts) {
    const u = usage?.[a.id] ?? {}
    const times = []
    if (u.limitedUntil && new Date(u.limitedUntil) > now) times.push(new Date(u.limitedUntil).getTime())
    const at = Math.min(NEARLY_OUT, Number.isFinite(a.maxUsagePercent) ? a.maxUsagePercent / 100 : 1)
    for (const [name, w] of Object.entries(u.windows ?? {})) {
      if (/overage/.test(name) || !Number.isFinite(w?.used) || !w.resetsAt) continue
      const r = new Date(w.resetsAt)
      if (r > now && w.used >= at) times.push(r.getTime())
    }
    if (times.length && (!latest || Math.max(...times) > latest)) latest = Math.max(...times)
  }
  return latest ? new Date(latest) : null
}

// --wait-hours: a campaign paused on a usage window sleeps until the window resets and goes on, so it
// can run unattended through the 5-hour windows. A pause nothing known will lift, or one that lifts
// later than the wait allows (a weekly window, say), stays a pause.
export async function waitAndResume(state, {
  waitHours, now = () => new Date(), sleep = ms => new Promise(r => setTimeout(r, ms)), resume = id => resumeCampaign(id),
  usage = loadUsage, accounts = () => evalRoster(loadRoster({}), state.opts?.accounts).accounts, say = print,
} = {}) {
  for (let round = 0; state?.status === 'paused' && round < 50; round++) {
    if (/signed out/i.test(state.paused ?? '')) { say('A login is signed out, so the campaign stays paused until you sign in again.'); return state }
    const at = usageReturnsAt({ usage: usage(), accounts: accounts(), now: now() })
    if (!at) { say('No known usage reset lifts this pause, so the campaign stays paused.'); return state }
    // A couple of minutes past the reset, so the provider has rolled the window over.
    const end = at.getTime() + 2 * 60000
    if (end - now().getTime() > waitHours * 36e5) { say(`Usage returns about ${at.toLocaleString()}, past the ${waitHours}-hour wait, so the campaign stays paused.`); return state }
    say(`Waiting until about ${new Date(end).toLocaleString()} for usage to reset, then resuming ${state.id}.`)
    // Steps against the wall clock, so time the machine spends asleep counts toward the wait.
    while (now().getTime() < end) await sleep(Math.min(60000, end - now().getTime()))
    state = await resume(state.id)
  }
  return state
}

export function campaigns() {
  const root = campaignsRoot()
  return fs.readdirSync(root).map(id => readJson(path.join(root, id, 'state.json'), null)).filter(Boolean)
    .sort((a, b) => String(b.started).localeCompare(String(a.started)))
}

// Applies a candidate's lineage to the devcrew repository: a fast-forward when the repository is still at
// the campaign's base, otherwise its commits cherry-picked on top.
export async function promote(id, candidateId, { say = print } = {}) {
  const state = loadCampaign(id)
  const cid = candidateId ?? state.best
  const c = state.candidates[cid]
  if (!c?.commit || cid === 'c0000') throw new Error(`${cid} has no change to promote.`)
  if (!(await isClean(state.root))) throw new Error('The devcrew repository has uncommitted changes. Commit or stash them first.')
  const head = await git(state.root, 'rev-parse', 'HEAD')
  if (head === state.base) {
    await git(state.root, 'merge', '--ff-only', '-q', c.commit)
  } else {
    const commits = (await git(state.root, 'rev-list', '--reverse', `${state.base}..${c.commit}`)).split(/\r?\n/).filter(Boolean)
    const r = await gitTry(state.root, 'cherry-pick', ...commits)
    if (r.code !== 0) {
      await gitTry(state.root, 'cherry-pick', '--abort')
      throw new Error(`${cid} does not apply on top of the current devcrew commit: ${r.stderr.slice(0, 300)}`)
    }
  }
  state.promoted = cid
  writeJson(path.join(dirOf(id), 'state.json'), state)
  say(`Promoted ${cid} into ${state.root}. Push it when you are ready.`)
  return state
}

// Removes a campaign's worktrees and branches; its history stays.
export async function dropCampaign(id) {
  const state = loadCampaign(id)
  const wt = path.join(dirOf(id), 'wt')
  for (const name of fs.existsSync(wt) ? fs.readdirSync(wt) : []) await gitTry(state.root, 'worktree', 'remove', '--force', path.join(wt, name))
  for (const c of Object.values(state.candidates)) if (c.branch) await gitTry(state.root, 'branch', '-D', c.branch)
  await gitTry(state.root, 'worktree', 'prune')
  state.status = state.status === 'finished' ? 'finished' : 'dropped'
  writeJson(path.join(dirOf(id), 'state.json'), state)
  print(`Dropped the branches and worktrees of ${id}. Its history stays in ${dirOf(id)}.`)
}
