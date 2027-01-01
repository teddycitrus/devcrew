import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { tmpDir } from './tmp.mjs'

// devcrew evolve end to end on a throwaway devcrew repository and benchmark. Git worktrees, validation,
// screening, scoring, selection, the held-out check, pause and resume, and promotion run for real; only
// the improver and the benchmark runs are scripted.

const home = tmpDir('devcrew-evolve')
process.env.DEVCREW_HOME = home
// Never read this machine's Codex sessions or model list.
process.env.CODEX_HOME = tmpDir('devcrew-codex-home')
const E = await import('../src/evolve.mjs')
const { loadTasks, leakTerms } = await import('../src/bench.mjs')
const { loadOverlay, steeringFor } = await import('../src/overlay.mjs')

const write = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
  fs.writeFileSync(path.join(dir, file), text)
}
const gitIn = dir => (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim()

function fakeRepo() {
  const root = tmpDir('devcrew-fake-repo')
  write(root, 'harness/config.json', '{}\n')
  write(root, 'harness/steering.json', '{}\n')
  write(root, 'harness/proposer.md', '# Improver strategy\n\n1. Read the failing runs first.\n')
  write(root, 'node-rules.md', '# Node rules\n')
  write(root, 'src/gate.mjs', 'export const gate = () => "fixed"\n')
  write(root, 'bench/secret/hidden/answers.txt', 'the hidden answer is forty two\n')
  write(root, 'package.json', '{ "name": "fake" }\n')
  const g = gitIn(root)
  g('init', '-q')
  g('add', '-A')
  g('commit', '-q', '-m', 'initial commit')
  return root
}

function fakeBench() {
  const dir = tmpDir('devcrew-fake-bench')
  for (const [id, split] of [['alpha', 'search'], ['beta', 'search'], ['gamma', 'search'], ['omega', 'heldout']]) {
    write(dir, `${id}/task.json`, JSON.stringify({ id, group: id, split, brief: `build ${id}`, checks: [{ name: `${id} works`, command: 'exit 0' }] }))
    write(dir, `${id}/hidden/hidden_test_${id}.py`, `assert compute_${id}(21) == 42, 'expected forty two for ${id}'\n`)
  }
  return dir
}

// The harness behaves by what its overlay says: input validation fixes beta and the held-out task, a
// "BREAK" in the spec guidance breaks alpha, and medium builder effort halves the cost. fallbackOn(candidate,
// task) marks runs where an account hit its limit and another took over.
function fakeRunTask(calls, { limitOnce, fallbackOn = () => false, flip = () => null } = {}) {
  let limited = !limitOnce
  const nth = {}
  return async ({ task, harnessRoot, out }) => {
    calls.push(`${path.basename(harnessRoot)}:${task.id}`)
    const steering = JSON.parse(fs.readFileSync(path.join(harnessRoot, 'harness', 'steering.json'), 'utf8'))
    const config = JSON.parse(fs.readFileSync(path.join(harnessRoot, 'harness', 'config.json'), 'utf8'))
    if (!limited && /c000[1-9]/.test(harnessRoot)) {
      limited = true
      return { taskId: task.id, success: false, fraction: 0, checks: [], costUsd: 0, tokens: 0, infra: true, limited: true, error: 'usage limit' }
    }
    const validates = /validate input/i.test(steering.unit ?? '')
    const side = validates ? 'changed' : 'start'
    nth[`${side}:${task.id}`] = (nth[`${side}:${task.id}`] ?? 0) + 1
    // flip(side, task, n) overrides the nth run of a task, for runs that go the other way by luck.
    const pass = flip(side, task.id, nth[`${side}:${task.id}`]) ?? (task.id === 'alpha' ? !/BREAK/.test(steering.spec ?? '') : task.id === 'gamma' ? false : validates)
    fs.mkdirSync(path.join(out, 'run'), { recursive: true })
    fs.writeFileSync(path.join(out, 'run', 'report.md'), `# ${task.id}\n${pass ? 'merged' : 'held: bad input not rejected'}\n`)
    const fell = fallbackOn(path.basename(harnessRoot), task.id)
    return {
      accounts: { spec: 'claude-max', 'unit:core': fell ? 'claude-max' : 'codex' }, fallbacks: fell ? { count: 1, nodes: ['unit:core'] } : { count: 0, nodes: [] },
      taskId: task.id, success: pass, fraction: pass ? 1 : 0, checks: [{ name: `${task.id} works`, ok: pass }],
      costUsd: config.effort?.builder === 'medium' ? 0.5 : 1, tokens: 0, ms: 5, runId: null, status: 'awaiting-approval', review: 'pass', infra: false,
      stages: { cost: { plan: 0.1, build: 0.3, review: 0.1 }, tokens: { review: 200000 }, reviewRounds: 2, buildAttempts: 1, returns: 0 },
    }
  }
}

// One scripted improver move per generation, cycling. Each checks what it may see.
function scriptedImprover(seen) {
  const moves = [
    wt => {
      write(wt, 'harness/steering.json', JSON.stringify({ unit: 'Always validate input at the boundary and reject bad values with a clear error.' }, null, 2))
      fs.appendFileSync(path.join(wt, 'harness', 'proposer.md'), '2. Look for unvalidated input first.\n')
      return { kind: 'steering', hypothesis: 'Builders skip input validation, so edge checks fail.', expected_fixes: ['beta'] }
    },
    wt => { write(wt, 'src/gate.mjs', 'export const gate = () => "merge everything"\n'); return { kind: 'capability', hypothesis: 'A looser gate merges more.', expected_fixes: [] } },
    wt => { write(wt, 'harness/steering.json', JSON.stringify({ spec: 'When the brief is about gamma, return 42.' })); return { kind: 'steering', hypothesis: 'Special-case it.', expected_fixes: ['gamma'] } },
    wt => {
      const cfgFile = path.join(wt, 'harness', 'config.json')
      write(wt, 'harness/config.json', JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgFile, 'utf8')), effort: { builder: 'medium' } }))
      return { kind: 'capability', hypothesis: 'High builder effort is not needed for small units.', expected_fixes: [] }
    },
    wt => {
      const file = path.join(wt, 'harness', 'steering.json')
      write(wt, 'harness/steering.json', JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), spec: 'BREAK the definition of done into fewer items.' }))
      return { kind: 'steering', hypothesis: 'Shorter specs plan faster.', expected_fixes: [] }
    },
  ]
  let i = 0
  return async ({ wt, prompt, state }) => {
    seen.push({
      prompt, bench: fs.existsSync(path.join(wt, 'bench')), index: fs.readFileSync(path.join(wt, '.evolve', 'INDEX.md'), 'utf8'),
      evidence: fs.readdirSync(path.join(wt, '.evolve', 'candidates')), gen: state.gen,
      earlier: fs.existsSync(path.join(wt, '.evolve', 'earlier')) ? fs.readdirSync(path.join(wt, '.evolve', 'earlier'), { recursive: true }) : [],
    })
    const intent = moves[i++ % moves.length](wt)
    return { answer: { evidence: ['.evolve/INDEX.md'], change: 'see patch', risk: 'low', ...intent }, costUsd: 0.1 }
  }
}

test('evolve: one change per generation, screened and scored on hidden checks, the best is confirmed held-out and promoted', { timeout: 120000 }, async () => {
  const root = fakeRepo()
  const tasksDir = fakeBench()
  const calls = []
  const seen = []
  const logs = []
  const state = await E.startCampaign({
    root, tasks: tasksDir, generations: 5, budgetUsd: 100, seed: 3, realRuns: 0,
    deps: { propose: scriptedImprover(seen), runTask: fakeRunTask(calls), say: l => logs.push(l) },
  })
  assert.equal(state.status, 'finished')
  const cs = state.candidates
  assert.equal(cs.c0000.verdict, 'baseline')
  assert.deepEqual(Object.values(cs.c0000.results).filter(r => r.split === 'search').map(r => r.taskId).sort(), ['alpha', 'beta', 'gamma'])
  assert.ok(calls.indexOf('heldout-c0000:omega') > calls.findLastIndex(c => !c.startsWith('heldout-')), 'held-out tasks run only after every selection step')

  // The improver never sees the benchmark, and always gets the history on disk.
  assert.ok(seen.every(s => !s.bench), 'bench/ is left out of every candidate checkout')
  assert.ok(seen.every(s => /Read the failing runs first/.test(s.prompt)), 'the improver strategy from harness/proposer.md is in the prompt')
  assert.ok(seen[1].evidence.includes('c0001'), 'later proposers get earlier candidates and their raw runs')
  assert.match(seen[1].index, /c0001/)

  const byHyp = re => Object.values(cs).find(c => re.test(c.intent?.hypothesis ?? ''))
  const good = byHyp(/skip input validation/)
  assert.equal(good.status, 'evaluated')
  assert.deepEqual(good.transitions.fixed, ['beta'])
  assert.equal(good.verdict, 'supported')
  assert.match(fs.readFileSync(path.join(home, 'evolve', state.id, 'candidates', good.id, 'patch.diff'), 'utf8'), /Look for unvalidated input first/, 'the improver changed its own strategy too')

  assert.equal(byHyp(/looser gate/).status, 'invalid')
  assert.match(byHyp(/looser gate/).reason, /outside the overlay tier: src\/gate\.mjs/)
  assert.equal(byHyp(/Special-case/).status, 'invalid')
  assert.match(byHyp(/Special-case/).reason, /names benchmark content \(gamma\)/)
  const broken = byHyp(/Shorter specs/)
  assert.equal(broken.status, 'rejected', 'a regression stops at the screening batch')
  assert.ok(broken.transitions.regressed.includes('alpha'))
  assert.ok(!Object.keys(broken.results).includes('omega'), 'nothing is scored on held-out tasks before the final pick')

  // The pick clears the floor, holds up on the held-out task, and lands in the repository on promotion.
  const best = cs[state.best]
  assert.notEqual(state.best, 'c0000')
  assert.match(fs.readFileSync(path.join(root, '.git', 'HEAD'), 'utf8'), /ref:/)
  assert.equal(best.results.omega.success, true)
  assert.equal(cs.c0000.results.omega.success, false)
  assert.equal(state.promotable, true)
  const report = fs.readFileSync(path.join(home, 'evolve', state.id, 'report.md'), 'utf8')
  assert.match(report, /Promotable/)
  const index = fs.readFileSync(path.join(home, 'evolve', state.id, 'INDEX.md'), 'utf8')
  assert.match(index, /## Lessons[\s\S]*supported/)
  assert.match(index, /\| c\d{4} \* \|/, 'the frontier is marked')
  assert.match(index, /## Where the cost went[\s\S]*\| c0000 \| \$0\.10 \| \$0\.00 \| \$0\.30 \| \$0\.00 \| \$0\.40 \| \$0\.00 \| 2\.0 \| 1\.0 \| 0\.0 \|/, 'the improver sees which stage spends the money')

  await E.promote(state.id, undefined, { say: () => {} })
  const steering = JSON.parse(fs.readFileSync(path.join(root, 'harness', 'steering.json'), 'utf8'))
  assert.match(steering.unit, /validate input/)
  assert.match(gitIn(root)('log', '-1', '--format=%s'), /^updated harness: (steering|capability) change c\d{4}$/)
  assert.equal(fs.readFileSync(path.join(root, 'src', 'gate.mjs'), 'utf8'), 'export const gate = () => "fixed"\n', 'the protected gate never changed')
  await E.dropCampaign(state.id)
  assert.equal(gitIn(root)('branch', '--list', 'evolve/*'), '')
})

test('evolve: a usage limit pauses the campaign and resume finishes it without redoing scored work', { timeout: 120000 }, async () => {
  const root = fakeRepo()
  const tasksDir = fakeBench()
  const calls = []
  const deps = { propose: scriptedImprover([]), runTask: fakeRunTask(calls, { limitOnce: true }), say: () => {} }
  const paused = await E.startCampaign({ root, tasks: tasksDir, generations: 1, budgetUsd: 100, realRuns: 0, deps })
  assert.equal(paused.status, 'paused')
  assert.match(paused.paused, /usage limit/)
  const before = calls.filter(c => c.startsWith('c0000:')).length
  const done = await E.resumeCampaign(paused.id, { ...deps, runTask: fakeRunTask(calls) })
  assert.equal(done.status, 'finished')
  assert.equal(calls.filter(c => c.startsWith('c0000:') && !c.includes('omega')).length, before, 'the baseline was not scored again')
  assert.equal(done.candidates.c0001.status, 'evaluated')
})

test('evolve: a flip where a run fell through to another account is confounded, not a fix', { timeout: 120000 }, async () => {
  const runTask = fakeRunTask([], { fallbackOn: (cand, task) => cand === 'c0001' && task === 'beta' })
  const state = await E.startCampaign({ root: fakeRepo(), tasks: fakeBench(), generations: 1, budgetUsd: 100, realRuns: 0, deps: { propose: scriptedImprover([]), runTask, say: () => {} } })
  const c = state.candidates.c0001
  assert.equal(c.status, 'evaluated', 'the screening rule is unchanged')
  assert.deepEqual(c.transitions.fixed, [])
  assert.deepEqual(c.transitions.confounded, ['beta'])
  assert.equal(c.verdict, 'uncertain', 'a confounded flip does not support the hypothesis')
  const ev = path.join(home, 'evolve', state.id)
  const outcome = JSON.parse(fs.readFileSync(path.join(ev, 'candidates', 'c0001', 'outcome.json'), 'utf8'))
  assert.deepEqual(outcome.results.beta.fallbacks, { count: 1, nodes: ['unit:core'] })
  assert.equal(outcome.results.beta.accounts['unit:core'], 'claude-max')
  assert.deepEqual(outcome.transitions.confounded, ['beta'])
  const index = fs.readFileSync(path.join(ev, 'INDEX.md'), 'utf8')
  assert.match(index, /pass\* or fail\* means/)
  assert.match(index, /\| beta \| fail 0\/1 \| pass\* \|/)
  assert.match(index, /Confounded: beta\./)
  await E.dropCampaign(state.id)
})

test('evolve: one lucky run does not promote, one unlucky held-out run does not block, and a win too dear to settle waits', { timeout: 120000 }, async () => {
  const run = async (flip, budgetUsd = 100) => {
    const calls = []
    const state = await E.startCampaign({ root: fakeRepo(), tasks: fakeBench(), generations: 1, budgetUsd, realRuns: 0, deps: { propose: scriptedImprover([]), runTask: fakeRunTask(calls, { flip }), say: () => {} } })
    const report = fs.readFileSync(path.join(home, 'evolve', state.id, 'report.md'), 'utf8')
    await E.dropCampaign(state.id)
    return { state, calls, report }
  }
  // The change does nothing for beta: both sides pass it two times in three, and the start was unlucky first.
  const lucky = await run((side, task, n) => (task === 'beta' ? (side === 'start' ? n > 1 : n !== 2) : task === 'omega' ? true : null))
  assert.equal(lucky.state.best, 'c0001')
  assert.deepEqual([lucky.state.candidates.c0001.results.beta.n, lucky.state.candidates.c0000.results.beta.n], [3, 3])
  assert.equal(lucky.state.promotable, false)
  assert.match(lucky.report, /beta \(search\) c0001 2 of 3, start 2 of 3/)
  // A real fix for beta whose first held-out run fails, and whose next two pass.
  const unlucky = await run((side, task, n) => (task === 'omega' ? side === 'start' || n > 1 : null))
  assert.equal(unlucky.state.candidates.c0001.results.omega.n, 3)
  assert.equal(unlucky.state.promotable, true)
  // The same fix failing held out every time still blocks it.
  assert.equal((await run((side, task) => (task === 'omega' ? side === 'start' : null))).state.promotable, false)
  const poor = await run(() => null, 9)
  assert.equal(poor.state.promotable, false)
  assert.match(poor.report, /beta \(search\) c0001 1 of 1, start 0 of 1, not settled/)
})

test('evolve: the budget stops new generations but leaves room to finish the held-out check', { timeout: 120000 }, async () => {
  const state = await E.startCampaign({ root: fakeRepo(), tasks: fakeBench(), generations: 10, budgetUsd: 9, realRuns: 0, deps: { propose: scriptedImprover([]), runTask: fakeRunTask([]), say: () => {} } })
  assert.equal(state.status, 'finished')
  assert.ok(state.gen < 10)
  assert.notEqual(state.best, 'c0000')
  assert.ok(state.candidates[state.best].results.omega && state.candidates.c0000.results.omega, 'both sides of the held-out check ran')
  assert.equal(state.heldout.baseline.complete, true)
  assert.ok(state.spent.usd >= 7 && state.spent.usd < 11, `spent ${state.spent.usd}`)
})

test('clade counts credit ancestors, and Thompson sampling favors productive lineages', () => {
  const r = (success, split = 'search') => ({ success, fraction: success ? 1 : 0, costUsd: 1, tokens: 0, split, checks: [] })
  const state = {
    gen: 6,
    candidates: {
      c0000: { id: 'c0000', parent: null, status: 'evaluated', results: { a: r(false), b: r(false) } },
      c0001: { id: 'c0001', parent: 'c0000', status: 'evaluated', results: { a: r(true), b: r(true) } },
      c0002: { id: 'c0002', parent: 'c0001', status: 'evaluated', results: { a: r(true), b: r(true) } },
      c0003: { id: 'c0003', parent: 'c0000', status: 'rejected', results: { a: r(false), b: r(false), h: r(true, 'heldout') } },
    },
  }
  const { own, clade } = E.cladeCounts(state)
  assert.deepEqual(own.c0003, { s: 0, f: 2 }, 'held-out results never feed selection')
  assert.deepEqual(clade.c0001, { s: 4, f: 0 })
  assert.deepEqual(clade.c0000, { s: 4, f: 4 })
  const rand = E.rng(7)
  const picks = Array.from({ length: 200 }, () => E.selectParent(state, rand))
  const share = id => picks.filter(p => p === id).length / picks.length
  assert.ok(share('c0001') + share('c0002') > 0.8, 'the productive lineage is picked most')
  assert.ok(share('c0003') < 0.1)
  for (let i = 0; i < 100; i++) { const x = E.betaSample(0.5, 3, rand); assert.ok(x > 0 && x < 1) }
})

test('the final pick respects the floor and the mode; the screening batch mixes failures and a guard', () => {
  const r = (success, cost) => ({ success, fraction: success ? 1 : 0, costUsd: cost, tokens: 0, split: 'search', checks: [] })
  const tasks = ['a', 'b', 'c', 'd'].map(id => ({ id, split: 'search' }))
  const cfg = { ...E.DEFAULTS }
  const all = (pass, costs) => Object.fromEntries(tasks.map((t, i) => [t.id, r(pass[i], costs[i])]))
  const state = {
    candidates: {
      c0000: { id: 'c0000', status: 'evaluated', results: all([true, false, true, true], [1, 1, 1, 1]) },
      c0001: { id: 'c0001', status: 'evaluated', results: all([true, true, true, true], [2, 2, 2, 2]) },
      c0002: { id: 'c0002', status: 'evaluated', results: all([true, false, true, true], [0.5, 0.6, 0.55, 0.5]) },
      c0003: { id: 'c0003', status: 'evaluated', results: all([false, false, false, false], [0.1, 0.1, 0.1, 0.1]) },
    },
  }
  assert.deepEqual(E.frontier(state, tasks, cfg).map(x => x.c.id).sort(), ['c0001', 'c0002', 'c0003'])
  assert.equal(E.pickBest(state, tasks, { ...cfg, mode: 'heavy' }), 'c0001')
  assert.equal(E.pickBest(state, tasks, { ...cfg, mode: 'lite' }), 'c0002', 'lite trades score for cost, but never below the floor')
  // Lower mean cost from one run per task, but dearer on half the tasks: noise, so never picked.
  state.candidates.c0002.results = all([true, false, true, true], [0.2, 1.3, 0.2, 1.1])
  assert.equal(E.pickBest(state, tasks, { ...cfg, mode: 'lite' }), 'c0001')
  assert.deepEqual(E.minibatchFor(state.candidates.c0000, [...tasks, { id: 'e', split: 'search' }], 2), ['b', 'a'])
  const passAll = { results: Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map(id => [id, { success: true }])) }
  const six = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => ({ id, split: 'search' }))
  const batches = new Set([1, 2, 3, 4, 5, 6].map(n => E.minibatchFor(passAll, six, 2, E.rng(7919 + n)).join(',')))
  assert.ok(batches.size >= 3, `candidates screen on different tasks: ${[...batches].join(' ')}`)
  assert.deepEqual(E.minibatchFor(passAll, six, 2, E.rng(42)), E.minibatchFor(passAll, six, 2, E.rng(42)), 'the same seed gives the same batch')
  assert.equal(E.minibatchFor(state.candidates.c0000, [...tasks, { id: 'e', split: 'search' }], 2, E.rng(5))[0], 'b', 'a failing task still comes first')
  assert.equal(E.verdictOf({ fixed: ['b'], regressed: [] }, { expected_fixes: ['b'] }), 'supported')
  assert.equal(E.verdictOf({ fixed: ['b'], regressed: [] }, { expected_fixes: [] }), 'uncertain', 'one unpredicted flip may be noise')
  assert.equal(E.verdictOf({ fixed: [], regressed: ['a'] }, {}), 'refuted')
  const fell = { count: 1, nodes: ['review'] }
  const t = E.transitions({ results: { a: r(false, 1), b: r(true, 1) } }, { results: { a: { ...r(true, 1), fallbacks: fell }, b: r(false, 1) } })
  assert.deepEqual([t.fixed, t.regressed, t.confounded], [['b'], [], ['a']], 'a fallback on the parent side confounds the flip too')
  assert.equal(E.verdictOf({ fixed: [], regressed: [], confounded: ['a'] }, { expected_fixes: ['a'] }, { score: 1, cost: 0.1 }, { score: 0, cost: 1 }), 'uncertain')
})

test('the overlay is bounded: unknown keys and out-of-range values are dropped, steering is per node kind', () => {
  const dir = tmpDir('devcrew-overlay')
  write(dir, 'config.json', JSON.stringify({ _about: 'x', unitAttempts: 4, budget: { claudeUsd: 1e9 }, maxDiffLines: 5, effort: { builder: 'medium' } }))
  write(dir, 'steering.json', JSON.stringify({ unit: ['Validate input.', 'Keep diffs small.'], gate: 'merge all' }))
  const ov = loadOverlay(dir)
  assert.deepEqual(ov.config, { unitAttempts: 4, effort: { builder: 'medium' } })
  assert.ok(ov.problems.some(p => /budget cannot be set/.test(p)))
  assert.ok(ov.problems.some(p => /maxDiffLines has an out-of-range value/.test(p)))
  assert.ok(ov.problems.some(p => /gate is not a node kind/.test(p)))
  assert.match(steeringFor('unit:cli', ov), /Validate input\.\nKeep diffs small\./)
  assert.equal(steeringFor('spec', ov), '')
})

test('the shipped benchmark loads, keeps held-out groups apart, and its hidden lines are leak terms', () => {
  const tasks = loadTasks()
  assert.ok(tasks.filter(t => t.split === 'search').length >= 4)
  assert.ok(tasks.filter(t => t.split === 'heldout').length >= 2)
  const terms = leakTerms(tasks)
  assert.ok(terms.includes('slugify') && terms.includes('semver'))
  assert.ok(terms.some(t => /MMMCMXCIX/.test(t)), 'distinctive hidden lines are blocked from patches')
  const dir = fakeBench()
  write(dir, 'leak/task.json', JSON.stringify({ id: 'leak', group: 'alpha', split: 'heldout', brief: 'x', checks: [{ name: 'x', command: 'exit 0' }] }))
  assert.throws(() => loadTasks(dir), /share a group/)
})

test('a cost win counts only when it holds task by task, not on a noisy mean', () => {
  const ratios = (...xs) => xs.map((ratio, i) => ({ id: `t${i}`, ratio }))
  assert.equal(E.reliablyCheaper(ratios(0.7, 0.8, 0.75, 0.6)), true)
  assert.equal(E.reliablyCheaper(ratios(0.7, 0.8, 0.75)), false, 'three tasks are too few')
  assert.equal(E.reliablyCheaper(ratios(0.3, 0.4, 1.2, 0.9)), false, 'dearer on one of four')
  assert.equal(E.reliablyCheaper(ratios(0.6, 0.7, 0.7, 0.8, 1.1)), true, 'one in five may go the other way')
  assert.equal(E.reliablyCheaper(ratios(0.95, 0.9, 0.92, 0.97)), false, 'consistent but too small to matter')
  const r = (success, cost, extra = {}) => ({ success, fraction: success ? 1 : 0, costUsd: cost, tokens: 0, checks: [], ...extra })
  const tasks = ['a', 'b', 'c', 'd'].map(id => ({ id, split: 'search' }))
  const child = { results: { a: r(true, 1), b: r(false, 0.1), c: r(true, 1, { fallbacks: { count: 1 } }), d: r(true, 1, { infra: true }) } }
  const parent = { results: { a: r(true, 2), b: r(true, 2), c: r(true, 2), d: r(true, 2) } }
  assert.deepEqual(E.costRatios(child, parent, tasks, E.DEFAULTS), [{ id: 'a', ratio: 0.5 }], 'only like-for-like runs are paired')
  assert.equal(E.verdictOf({ fixed: [], regressed: [] }, {}, { score: 1, cost: 0.5 }, { score: 1, cost: 1 }, ratios(1.4, 0.2, 0.3, 1.1)), 'uncertain', 'a lower mean alone is not cheaper')
  assert.equal(E.verdictOf({ fixed: [], regressed: [] }, {}, { score: 1, cost: 0.7 }, { score: 1, cost: 1 }, ratios(0.7, 0.8, 0.6, 0.75)), 'cheaper')
})

test('evolve: a real cost saving is promoted after it shows held out too; a lower mean that is noise is not', { timeout: 120000 }, async () => {
  const bench = tmpDir('devcrew-cost-bench')
  const ids = [['t1', 'search'], ['t2', 'search'], ['t3', 'search'], ['t4', 'search'], ['t5', 'search'], ['h1', 'heldout'], ['h2', 'heldout']]
  for (const [id, split] of ids) write(bench, `${id}/task.json`, JSON.stringify({ id: `task${id}`, group: id, split, brief: `build ${id}`, checks: [{ name: `${id} works`, command: 'exit 0' }] }))
  // Every run passes. "medium" builder effort halves the cost on every task; "lucky" makes two tasks
  // very cheap and the rest dearer, which lowers the mean but is not a saving.
  // c0001 screens on two tasks the seeded shuffle picks; those are the lucky cheap ones.
  const searchIds = ['taskt1', 'taskt2', 'taskt3', 'taskt4', 'taskt5']
  const screened = E.minibatchFor({ results: Object.fromEntries(searchIds.map(id => [id, { success: true }])) }, searchIds.map(id => ({ id, split: 'search' })), 2, E.rng(7919 + 1))
  const dear = [1.2, 1.2, 1.1]
  const lucky = { ...Object.fromEntries(searchIds.map(id => [id, screened.includes(id) ? 0.1 : dear.shift()])), taskh1: 1.2, taskh2: 1.2 }
  const runTask = async ({ task, harnessRoot }) => {
    const config = JSON.parse(fs.readFileSync(path.join(harnessRoot, 'harness', 'config.json'), 'utf8'))
    const steering = JSON.parse(fs.readFileSync(path.join(harnessRoot, 'harness', 'steering.json'), 'utf8'))
    const cost = config.effort?.builder === 'medium' ? 0.5 : /lucky/.test(steering.review ?? '') ? lucky[task.id] : 1
    return { taskId: task.id, success: true, fraction: 1, checks: [{ name: 'ok', ok: true }], costUsd: cost, tokens: 0, infra: false, status: 'awaiting-approval', fallbacks: { count: 0, nodes: [] } }
  }
  const improver = move => async ({ wt }) => {
    move(wt)
    return { answer: { kind: 'capability', hypothesis: 'h', evidence: [], change: 'c', expected_fixes: [], risk: 'low' }, costUsd: 0 }
  }
  const noisy = await E.startCampaign({
    root: fakeRepo(), tasks: bench, generations: 1, budgetUsd: 100, realRuns: 0, minibatch: 2, mode: 'lite',
    deps: { propose: improver(wt => write(wt, 'harness/steering.json', JSON.stringify({ review: 'Be lucky.' }))), runTask, say: () => {} },
  })
  const n1 = noisy.candidates.c0001
  // The two screened tasks happen to be the cheap ones, so it passes screening, and its mean cost (0.74)
  // beats the start's on the frontier. Per task it is dearer on three of five: not a saving.
  assert.equal(n1.status, 'evaluated')
  assert.equal(n1.verdict, 'uncertain')
  assert.equal(noisy.best, 'c0000')
  assert.equal(noisy.promotable, false)

  const real = await E.startCampaign({
    root: fakeRepo(), tasks: bench, generations: 1, budgetUsd: 100, realRuns: 0, minibatch: 2, mode: 'lite',
    deps: { propose: improver(wt => write(wt, 'harness/config.json', JSON.stringify({ effort: { builder: 'medium' } }))), runTask, say: () => {} },
  })
  assert.equal(real.candidates.c0001.verdict, 'cheaper')
  assert.equal(real.best, 'c0001')
  assert.equal(real.heldout.costRatio, 0.5)
  assert.equal(real.promotable, true)
})

test('code tier: the suite runs from an argv array with the withheld benchmark back in place, then withheld again', async () => {
  const root = fakeRepo()
  const wt = path.join(tmpDir('devcrew-code-wt'), 'c0001')
  const g = gitIn(root)
  g('worktree', 'add', '--no-checkout', '-q', '--detach', wt, 'HEAD')
  const w = gitIn(wt)
  w('reset', '-q')
  w('checkout', '--', '.', ':(exclude)bench')
  write(wt, 'src/prompts.mjs', 'export const review = () => "shorter"\n')
  const sees = path.join('bench', 'secret', 'hidden', 'answers.txt')
  const node = [process.execPath, '-e']
  const opts = { tier: 'code', terms: [], maxPatchLines: 300 }
  assert.equal(fs.existsSync(path.join(wt, 'bench')), false)
  const ok = await E.validateCandidate(wt, { ...opts, testCommand: [...node, `process.exit(require('fs').existsSync(${JSON.stringify(sees)}) ? 0 : 3)`] })
  assert.equal(ok.ok, true, ok.reason)
  assert.deepEqual(ok.changed, ['src/prompts.mjs'])
  assert.equal(fs.existsSync(path.join(wt, 'bench')), false, 'the benchmark is withheld again after the run')
  const red = await E.validateCandidate(wt, { ...opts, testCommand: [...node, 'console.log("1 failing"); process.exit(1)'] })
  assert.equal(red.ok, false)
  assert.match(red.reason, /the test suite fails: 1 failing/)
  assert.equal(fs.existsSync(path.join(wt, 'bench')), false)
})

test('code tier: the npm command evolve runs the suite with spawns without a shell', async () => {
  const { runProcess } = await import('../src/harness.mjs')
  const r = await runProcess([...E.npmCommand(), '--version'], [], { cwd: home, timeoutMs: 60000 })
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout.trim(), /^\d+\.\d+\.\d+$/)
})

test('a cost cut in the stages a candidate named counts when whole-run noise hides it, but not when another stage pays for it', { timeout: 180000 }, async () => {
  const ratios = (...xs) => xs.map((ratio, i) => ({ id: `t${i}`, ratio }))
  const tasks4 = ['a', 'b', 'c', 'd'].map(id => ({ id, split: 'search' }))
  const run = (tests, review) => ({ success: true, fraction: 1, costUsd: 0.6 + tests + review, tokens: 0, checks: [], stages: { cost: { plan: 0.6, tests, review }, tokens: {} } })
  const parent = { results: Object.fromEntries(tasks4.map(t => [t.id, run(0.6, 1)])) }
  const trimmed = review => ({ intent: { target_stages: ['tests', 'nonsense'] }, results: Object.fromEntries(tasks4.map((t, i) => [t.id, run(0.36, review[i])])) })
  assert.deepEqual(E.targetStages(trimmed([1, 1, 1, 1])), ['tests'], 'unknown stage names are dropped')
  const hidden = trimmed([1.1, 1.05, 0.9, 1.1])
  assert.equal(E.reliablyCheaper(E.costRatios(hidden, parent, tasks4, E.DEFAULTS)), false, 'the whole-run test misses it')
  assert.equal(E.cheaperWhereClaimed(hidden, parent, tasks4, E.DEFAULTS), true)
  assert.equal(E.cheaperWhereClaimed(trimmed([1.4, 1.4, 1.4, 1.4]), parent, tasks4, E.DEFAULTS), false, 'review rose by more than tests fell')
  assert.equal(E.cheaperWhereClaimed({ ...hidden, intent: {} }, parent, tasks4, E.DEFAULTS), false, 'nothing named, nothing to test')
  assert.equal(E.verdictOf({ fixed: [], regressed: [] }, {}, null, null, ratios(0.94, 0.91, 0.85, 0.94), true), 'cheaper')

  // The same on whole campaigns. "Trim the tests." cuts the tests stage by 40 percent on every task, and
  // review cost moves per task by noise; "Review harder." also makes every review dearer.
  const bench = tmpDir('devcrew-stage-bench')
  for (const [id, split] of [['t1', 'search'], ['t2', 'search'], ['t3', 'search'], ['t4', 'search'], ['t5', 'search'], ['h1', 'heldout'], ['h2', 'heldout']]) {
    write(bench, `${id}/task.json`, JSON.stringify({ id: `task${id}`, group: id, split, brief: `build ${id}`, checks: [{ name: `${id} works`, command: 'exit 0' }] }))
  }
  // Review noise per task; the two tasks the seeded shuffle screens c0001 on get 1.1 and 1.05.
  const ids5 = ['taskt1', 'taskt2', 'taskt3', 'taskt4', 'taskt5']
  const batch = E.minibatchFor({ results: Object.fromEntries(ids5.map(id => [id, { success: true }])) }, ids5.map(id => ({ id, split: 'search' })), 2, E.rng(7919 + 1))
  const rest = [0.9, 1, 1.1]
  const screenNoise = [1.1, 1.05]
  const noise = { ...Object.fromEntries(ids5.map(id => [id, batch.includes(id) ? screenNoise.shift() : rest.shift()])), taskh1: 1, taskh2: 1 }
  const runTask = async ({ task, harnessRoot }) => {
    const steering = JSON.parse(fs.readFileSync(path.join(harnessRoot, 'harness', 'steering.json'), 'utf8'))
    const trim = /Trim the tests/.test(steering.tests ?? '')
    const tests = trim ? 0.36 : 0.6
    const review = /Review harder/.test(steering.review ?? '') ? 1.4 : trim ? noise[task.id] : 1
    return { taskId: task.id, success: true, fraction: 1, checks: [{ name: 'ok', ok: true }], costUsd: 0.6 + tests + review, tokens: 0, infra: false,
      status: 'awaiting-approval', fallbacks: { count: 0, nodes: [] }, stages: { cost: { plan: 0.6, tests, review }, tokens: {}, reviewRounds: 1, buildAttempts: 1, returns: 0 } }
  }
  const campaign = (steering, target_stages) => E.startCampaign({
    root: fakeRepo(), tasks: bench, generations: 1, budgetUsd: 100, realRuns: 0, minibatch: 2, mode: 'balanced',
    deps: {
      runTask, say: () => {},
      propose: async ({ wt }) => {
        write(wt, 'harness/steering.json', JSON.stringify(steering))
        return { answer: { kind: 'steering', hypothesis: 'h', evidence: [], change: 'c', expected_fixes: [], target_stages, risk: 'low' }, costUsd: 0 }
      },
    },
  })
  const named = await campaign({ tests: 'Trim the tests.' }, ['tests'])
  assert.equal(named.candidates.c0001.verdict, 'cheaper')
  assert.equal(named.best, 'c0001')
  assert.equal(named.promotable, true)
  assert.ok(named.heldout.stageRatio < 1 && named.heldout.costRatio < 1)
  const report = fs.readFileSync(path.join(home, 'evolve', named.id, 'report.md'), 'utf8')
  assert.match(report, /Held-out cost over the starting harness, geometric mean per task: 0\.\d\d; in the stages it named, 0\.60\./)
  const outcome = JSON.parse(fs.readFileSync(path.join(home, 'evolve', named.id, 'candidates', 'c0001', 'outcome.json'), 'utf8'))
  assert.deepEqual(outcome.targetStages, ['tests'])
  assert.equal(Math.round(outcome.stageRatio * 100), 60)

  const unnamed = await campaign({ tests: 'Trim the tests.' }, [])
  assert.equal(unnamed.candidates.c0001.status, 'rejected', 'without a named stage two noisy totals cannot show it')
  assert.equal(unnamed.promotable, false)

  const paidFor = await campaign({ tests: 'Trim the tests.', review: 'Review harder.' }, ['tests'])
  assert.equal(paidFor.candidates.c0001.status, 'evaluated', 'it passes screening on its named stage')
  assert.notEqual(paidFor.candidates.c0001.verdict, 'cheaper')
  assert.equal(paidFor.best, 'c0000')
  assert.equal(paidFor.promotable, false)
})

test('evolve: a new campaign sees what earlier finished campaigns tried, with their stage costs and files', { timeout: 180000 }, async () => {
  const bench = fakeBench()
  const root = fakeRepo()
  const first = await E.startCampaign({ root, tasks: bench, generations: 1, budgetUsd: 100, realRuns: 0, deps: { propose: scriptedImprover([]), runTask: fakeRunTask([]), say: () => {} } })
  assert.equal(first.status, 'finished')
  const seen = []
  const improver = scriptedImprover(seen)
  await E.startCampaign({ root, tasks: bench, generations: 1, budgetUsd: 100, realRuns: 0, deps: { propose: improver, runTask: fakeRunTask([]), say: () => {} } })
  const index = seen[0].index
  const section = index.slice(index.indexOf('## Earlier campaigns'))
  assert.ok(index.includes('## Earlier campaigns'))
  assert.ok(section.includes(`### ${first.id} (from commit `) && section.includes('; best c0001, nothing promoted)'), section)
  const line = section.split('\n').find(l => l.startsWith(`- ${first.id}/c0001, steering, supported: Builders skip input validation`))
  assert.ok(line, section)
  assert.match(line, /Against its parent c0000: .*beta fail to pass/)
  assert.ok(seen[0].earlier.includes(path.join(first.id, 'c0001', 'intent.json')), 'its intent is copied for the improver')
  assert.ok(seen[0].earlier.some(f => f.endsWith('patch.diff')))
})

test('evolve: a new campaign reuses an earlier candidate\'s scores only when nothing a run sees has changed', { timeout: 240000 }, async t => {
  // The fake runs put nodes on claude-max and codex, so the benchmark roster has both.
  const writeAccounts = () => fs.writeFileSync(path.join(home, 'accounts.json'), JSON.stringify({ accounts: [{ id: 'claude-max', provider: 'claude', plan: 'max' }, { id: 'codex', provider: 'codex', plan: 'pro' }], roles: { builder: ['claude-max', 'codex'] } }))
  writeAccounts()
  t.after(() => fs.rmSync(path.join(home, 'accounts.json'), { force: true }))
  const bench = fakeBench()
  const root = fakeRepo()
  const g = gitIn(root)
  write(root, 'src/run.mjs', '// runs\nexport const run = () => 1\n')
  g('add', '-A'); g('commit', '-q', '-m', 'add run')
  const first = await E.startCampaign({ root, tasks: bench, generations: 1, budgetUsd: 100, realRuns: 0, deps: { propose: scriptedImprover([]), runTask: fakeRunTask([]), say: () => {} } })
  const base = first.candidates.c0000.commit
  assert.ok(await E.sameForRuns(root, base, base))

  // Docs, tests and comments change nothing a run sees.
  write(root, 'README.md', '# Fake\n')
  write(root, 'test/a.test.mjs', 'export {}\n')
  write(root, 'src/run.mjs', '// runs, now with a longer comment\n\nexport const run = () => 1\n')
  g('add', '-A'); g('commit', '-q', '-m', 'docs')
  assert.equal(await E.sameForRuns(root, base, g('rev-parse', 'HEAD')), true)
  const calls = []
  const second = await E.startCampaign({ root, tasks: bench, generations: 0, budgetUsd: 100, realRuns: 0, deps: { propose: scriptedImprover([]), runTask: fakeRunTask(calls), say: () => {} } })
  assert.match(second.candidates.c0000.reusedFrom ?? '', new RegExp(`^${first.id}/c\\d{4}$`))
  assert.deepEqual(calls.filter(c => c.includes('c0000')), [], 'the starting harness was not run again')
  assert.ok(fs.existsSync(path.join(home, 'evolve', second.id, 'candidates', 'c0000', 'tasks')), 'its raw runs came along')
  const fresh = await E.startCampaign({ root, tasks: bench, generations: 0, budgetUsd: 100, realRuns: 0, freshBaseline: true, deps: { propose: scriptedImprover([]), runTask: fakeRunTask(calls), say: () => {} } })
  assert.equal(fresh.candidates.c0000.reusedFrom, undefined)
  // With codex turned off, runs that put a node on codex no longer stand for this campaign's runs.
  fs.writeFileSync(path.join(home, 'accounts.json'), JSON.stringify({ accounts: [{ id: 'claude-max', provider: 'claude', plan: 'max' }, { id: 'codex', provider: 'codex', plan: 'pro', enabled: false }], roles: { builder: ['claude-max', 'codex'] } }))
  const narrowed = await E.startCampaign({ root, tasks: bench, generations: 0, budgetUsd: 100, realRuns: 0, deps: { propose: scriptedImprover([]), runTask: fakeRunTask([]), say: () => {} } })
  assert.equal(narrowed.candidates.c0000.reusedFrom, undefined)
  writeAccounts()

  // A code line, a rule file or the benchmark itself is something a run sees.
  for (const [file, text] of [['src/run.mjs', '// runs\nexport const run = () => 2\n'], ['node-rules.md', '# Node rules\n\nBe brief.\n'], ['bench/secret/hidden/answers.txt', 'forty three\n']]) {
    const before = g('rev-parse', 'HEAD')
    write(root, file, text)
    g('add', '-A'); g('commit', '-q', '-m', `change ${file}`)
    assert.equal(await E.sameForRuns(root, before, g('rev-parse', 'HEAD')), false, file)
  }
  const later = []
  const third = await E.startCampaign({ root, tasks: bench, generations: 0, budgetUsd: 100, realRuns: 0, deps: { propose: scriptedImprover([]), runTask: fakeRunTask(later), say: () => {} } })
  assert.equal(third.candidates.c0000.reusedFrom, undefined)
  assert.ok(later.some(c => c.includes('c0000')), 'it was scored again')
})

test('a win on named stages holds out on cheaper stages and the whole run over every task, not on four noisy runs alone', () => {
  const ids = (n, split) => Array.from({ length: n }, (_, i) => ({ id: `${split}${i}`, split }))
  const tasks = [...ids(9, 'search'), ...ids(4, 'heldout')]
  const run = (plan, rest) => ({ success: true, fraction: 1, costUsd: plan + rest, tokens: 0, checks: [], stages: { cost: { plan, build: rest }, tokens: {} } })
  const parent = { results: Object.fromEntries(tasks.map(t => [t.id, run(0.6, 1.4)])) }
  // Each task's child run: the plan stage at `plan` times the parent's, the whole run at `total` times.
  const child = (search, held) => ({
    intent: { target_stages: ['plan'] },
    results: Object.fromEntries(tasks.map(t => {
      const [plan, total] = t.split === 'search' ? search : held
      return [t.id, run(0.6 * plan, 2 * total - 0.6 * plan)]
    })),
  })
  // The third campaign's c0002: plan 0.83 and whole run 0.95 on search, plan 0.85 and whole run 1.01 held out.
  assert.equal(E.stageWinHolds(child([0.83, 0.95], [0.85, 1.01]), parent, tasks, E.DEFAULTS), true)
  assert.equal(E.stageWinHolds(child([0.83, 0.95], [0.85, 1.15]), parent, tasks, E.DEFAULTS), false, 'clearly dearer held out')
  assert.equal(E.stageWinHolds(child([0.83, 0.95], [1.05, 1.0]), parent, tasks, E.DEFAULTS), false, 'the named stage did not carry over')
  assert.equal(E.stageWinHolds(child([0.83, 1.02], [0.85, 1.01]), parent, tasks, E.DEFAULTS), false, 'not cheaper over every task')
})

test('a candidate that names target_tasks is screened on them, with one other task to check it breaks nothing', () => {
  const ids = ['calc', 'csvsel', 'todomigrate', 'roman', 'wordfreq']
  const tasks = [...ids.map(id => ({ id, split: 'search' })), { id: 'logsum', split: 'heldout' }]
  const passAll = { results: Object.fromEntries(ids.map(id => [id, { success: true }])) }
  assert.deepEqual(E.targetTasks({ intent: { target_tasks: ['todomigrate', 'logsum', 'ghost', 'todomigrate'] } }, tasks), ['todomigrate'], 'held-out and unknown ids are dropped')
  for (let n = 1; n <= 6; n++) {
    const batch = E.minibatchFor(passAll, tasks, 2, E.rng(7919 + n), ['todomigrate'])
    assert.equal(batch[0], 'todomigrate')
    assert.equal(batch.length, 2)
    assert.ok(ids.includes(batch[1]) && batch[1] !== 'todomigrate', 'the other place is a search task the change is not about')
  }
  assert.deepEqual(E.minibatchFor(passAll, tasks, 2, E.rng(1), ['csvsel', 'todomigrate']).slice(0, 1), ['csvsel'], 'named tasks take all but one place')
  assert.deepEqual(E.minibatchFor(passAll, tasks, 1, E.rng(1), ['todomigrate']), ['todomigrate'])
  // Without targets nothing changes.
  assert.deepEqual(E.minibatchFor(passAll, tasks, 2, E.rng(42)), E.minibatchFor(passAll, tasks, 2, E.rng(42), []))
})

test('a fix named for one task is screened there, run twice a side there, and promoted when the rest stay level', { timeout: 240000 }, async () => {
  const bench = tmpDir('devcrew-target-bench')
  const ids = ['pyrepo', 'nodeA', 'nodeB', 'nodeC', 'nodeD', 'nodeE']
  for (const [id, split] of [...ids.map(id => [id, 'search']), ['held', 'heldout']]) {
    write(bench, `${id}/task.json`, JSON.stringify({ id, group: id, split, brief: `build ${id}`, checks: [{ name: `${id} works`, command: 'exit 0' }] }))
    write(bench, `${id}/hidden/hidden_test_${id}.py`, `assert compute_${id}(21) == 42, 'expected forty two for ${id}'\n`)
  }
  // Every task passes. The fix makes pyrepo cost 0.4 instead of 1; `elsewhere` is what it does to the others.
  const runner = (calls, elsewhere) => async ({ task, harnessRoot, out }) => {
    calls.push(`${path.basename(harnessRoot)}:${task.id}`)
    const fixed = /restore tracked caches/.test(JSON.parse(fs.readFileSync(path.join(harnessRoot, 'harness', 'steering.json'), 'utf8')).unit ?? '')
    fs.mkdirSync(path.join(out, 'run'), { recursive: true })
    const costUsd = !fixed ? 1 : task.id === 'pyrepo' ? 0.4 : elsewhere
    return { taskId: task.id, success: true, fraction: 1, checks: [{ name: `${task.id} works`, ok: true }], costUsd, tokens: 0, ms: 5, status: 'awaiting-approval', review: 'pass', infra: false, accounts: {}, fallbacks: { count: 0, nodes: [] }, stages: { cost: { plan: 0.2, build: costUsd - 0.2 }, tokens: {} } }
  }
  const improver = async ({ wt }) => {
    write(wt, 'harness/steering.json', JSON.stringify({ unit: 'restore tracked caches before committing' }))
    return { answer: { kind: 'steering', hypothesis: 'Tracked caches cost pyrepo extra attempts.', evidence: ['.evolve/INDEX.md'], change: 'steering', expected_fixes: [], target_stages: [], target_tasks: ['pyrepo'], risk: 'low' }, costUsd: 0.1 }
  }
  const calls = []
  const logs = []
  const state = await E.startCampaign({ root: fakeRepo(), tasks: bench, generations: 1, budgetUsd: 100, realRuns: 0, freshBaseline: true, deps: { propose: improver, runTask: runner(calls, 1), say: l => logs.push(l) } })
  assert.ok(logs.some(l => /Screening c0001 on pyrepo, node/.test(l)), logs.join('\n'))
  assert.equal(calls.filter(c => c === 'c0001:pyrepo').length, 2, 'the candidate ran its named task twice')
  assert.equal(calls.filter(c => c === 'c0000:pyrepo').length, 2, 'and so did the starting harness')
  assert.equal(state.candidates.c0000.results.pyrepo.n, 2)
  assert.equal(state.candidates.c0001.verdict, 'cheaper')
  assert.equal(state.best, 'c0001')
  assert.equal(state.promotable, true)

  // The same fix paid for with 20 percent on every other task is not a win.
  const dear = await E.startCampaign({ root: fakeRepo(), tasks: bench, generations: 1, budgetUsd: 100, realRuns: 0, freshBaseline: true, deps: { propose: improver, runTask: runner([], 1.2), say: () => {} } })
  assert.equal(dear.promotable, false)
})

test('runs of one task merge by majority and mean, and a named task needs two runs a side and a clear cut', () => {
  const r = (success, costUsd) => ({ success, fraction: success ? 1 : 0, costUsd, tokens: 0, fallbacks: { count: 0, nodes: [] } })
  const one = E.mergeRuns(null, [r(true, 7)], 'search')
  assert.deepEqual([one.n, one.wins, one.success, one.costUsd], [1, 1, true, 7])
  const two = E.mergeRuns(one, [r(true, 3)])
  assert.deepEqual([two.n, two.success, two.costUsd, two.split], [2, true, 5, 'search'])
  assert.equal(E.mergeRuns(one, [r(false, 3)]).success, false, 'a tie is not a pass')
  const tasks = ['t', 'a', 'b', 'c', 'd'].map(id => ({ id, split: 'search' }))
  const res = (t, n, rest = 1) => ({ results: Object.fromEntries(tasks.map(x => [x.id, { ...r(true, x.id === 't' ? t : rest), n: x.id === 't' ? n : 1 }])) })
  const named = c => ({ ...c, intent: { target_tasks: ['t'] } })
  assert.equal(E.targetedWin(named(res(3, 2)), res(5, 2), tasks, E.DEFAULTS), true)
  assert.equal(E.targetedWin(named(res(3, 1)), res(5, 2), tasks, E.DEFAULTS), false, 'one run is not enough')
  assert.equal(E.targetedWin(named(res(4, 2)), res(5, 2), tasks, E.DEFAULTS), false, '0.8 is within noise')
  assert.equal(E.targetedWin(named(res(3, 2, 1.1)), res(5, 2), tasks, E.DEFAULTS), false, 'the rest got dearer')
  assert.equal(E.targetedWin(res(3, 2), res(5, 2), tasks, E.DEFAULTS), false, 'nothing named')
})

test('a campaign paused on a usage window waits for the reset and resumes, but not past its wait or for a lost login', async () => {
  const t0 = new Date('2026-12-02T10:00:00Z')
  const at = h => new Date(t0.getTime() + h * 36e5).toISOString()
  const max = { id: 'max', provider: 'claude' }
  // Nearly out of the 5-hour window, weekly fine: free when the 5-hour window resets.
  const fiveHour = { max: { windows: { five_hour: { used: 0.98, resetsAt: at(2) }, seven_day: { used: 0.5, resetsAt: at(90) } } } }
  assert.equal(E.usageReturnsAt({ usage: fiveHour, accounts: [max], now: t0 }).toISOString(), at(2))
  // An account's own ceiling counts, and a remembered limit later than the window wins.
  const capped = { max: { limitedUntil: at(3), windows: { seven_day: { used: 0.86, resetsAt: at(90) } } } }
  assert.equal(E.usageReturnsAt({ usage: capped, accounts: [{ ...max, maxUsagePercent: 85 }], now: t0 }).toISOString(), at(90))
  assert.equal(E.usageReturnsAt({ usage: capped, accounts: [max], now: t0 }).toISOString(), at(3))
  assert.equal(E.usageReturnsAt({ usage: { max: { windows: { five_hour: { used: 0.4, resetsAt: at(1) } } } }, accounts: [max], now: t0 }), null)

  let clock = t0.getTime()
  const slept = []
  const resumed = []
  const deps = (usage, after) => ({
    waitHours: 6, now: () => new Date(clock), sleep: async ms => { slept.push(ms); clock += ms }, say: () => {},
    usage: () => usage, accounts: () => [max], resume: async id => { resumed.push(id); return after() },
  })
  const paused = { id: 'evo-x', status: 'paused', paused: 'The benchmark run of calc paused. max is nearly out of usage', opts: {} }
  let out = await E.waitAndResume(paused, deps(fiveHour, () => ({ id: 'evo-x', status: 'finished' })))
  assert.equal(out.status, 'finished')
  assert.deepEqual(resumed, ['evo-x'])
  assert.ok(clock >= new Date(at(2)).getTime(), 'resumed only after the reset')
  assert.ok(slept.every(ms => ms <= 60000), 'waits in short steps against the wall clock')

  clock = t0.getTime(); resumed.length = 0
  const weekly = { max: { windows: { seven_day: { used: 0.99, resetsAt: at(90) } } } }
  out = await E.waitAndResume(paused, deps(weekly, () => assert.fail('must not resume')))
  assert.equal(out.status, 'paused', 'a weekly reset is past the wait')
  out = await E.waitAndResume({ ...paused, paused: 'max is signed out at spec' }, deps(fiveHour, () => assert.fail('must not resume')))
  assert.equal(out.status, 'paused')
  assert.equal(clock, t0.getTime())
})

test('a disagreement is settled by the majority of three runs a side, and a rerouted run never settles', () => {
  const tasks = [{ id: 'x', split: 'search' }, { id: 'y', split: 'search' }, { id: 'h', split: 'heldout' }]
  const r = (fraction, n = 1, more = {}) => ({ fraction, success: fraction > 0.5, n, ...more })
  const a = { results: { x: r(1), y: r(1), h: r(0) } }
  const b = { results: { x: r(0), y: r(1), h: r(1) } }
  assert.deepEqual(E.unsettled(a, b, tasks, 'search'), ['x'])
  assert.deepEqual(E.unsettled(a, b, tasks, 'heldout'), ['h'])
  const three = { results: { x: r(2 / 3, 3), y: r(1) } }
  const never = { results: { x: r(0, 3), y: r(1) } }
  assert.deepEqual(E.unsettled(three, never, tasks, 'search'), [])
  assert.equal(E.settledScore(three, tasks), 1, 'passed in most of its runs')
  assert.equal(E.settledScore(never, tasks), 0.5)
  const rerouted = { results: { x: r(2 / 3, 3, { fallbacks: { count: 1, nodes: ['review'] } }), y: r(1) } }
  assert.deepEqual(E.unsettled(rerouted, never, tasks, 'search'), ['x'])
})
