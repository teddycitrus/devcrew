import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpDir } from './tmp.mjs'

const home = tmpDir('devcrew-calibrate')
process.env.DEVCREW_HOME = home
process.env.CODEX_HOME = tmpDir('devcrew-codex-home')
beforeEach(() => { for (const f of ['calibration.json', 'usage.json']) fs.rmSync(path.join(home, f), { force: true }) })

const A = await import('../src/accounts.mjs')
const C = await import('../src/calibrate.mjs')
const R = await import('../src/calibration.mjs')
const { createCrew } = await import('../src/crew.mjs')
const { AgentError, runProcess } = await import('../src/harness.mjs')

const cases = C.loadCases()
const byId = Object.fromEntries(cases.map(c => [c.id, c]))
const roster = (...accounts) => ({ source: 'test', accounts: accounts.map(A.normalize), roles: {} })
const max = { id: 'max', provider: 'claude', plan: 'max' }
const devin = { id: 'devin', provider: 'devin', plan: 'max' }
const tree = (c, ids) => C.writeTree(tmpDir('devcrew-case'), C.plant(c, ids))

test('cases: every planted bug breaks its own probe and no other, and the correct build passes them all', async () => {
  await Promise.all(cases.flatMap(c => {
    const all = c.bugs.map(b => b.id)
    return [[], ...all.map(id => [id]), all].map(async planted => {
      const dir = tree(c, planted)
      for (const id of all) assert.equal(await C.probe(c, dir, id), !planted.includes(id), `${c.id}: ${id} with ${planted.join(', ') || 'nothing'} planted`)
    })
  }))
})

test('cases: the correct build passes the tests that ship with it', async () => {
  await Promise.all(cases.map(async c => {
    const dir = C.writeTree(tree(c), c.complete)
    const [tool, ...args] = c.visible.command.split(' ')
    const r = await runProcess([tool === 'node' ? process.execPath : tool], args, { cwd: dir, env: { NODE_TEST_CONTEXT: '' } })
    assert.equal(r.code, 0, `${c.id}: ${r.stdout}${r.stderr}`)
  }))
})

test('cases: an edit that no longer matches its file fails loudly', () => {
  const c = structuredClone(byId.calc)
  c.solution['calc.py'] = c.solution['calc.py'].replace('except (ValueError, ZeroDivisionError)', 'except (ZeroDivisionError, ValueError)')
  assert.throws(() => C.plant(c, ['crash']), /calc\/crash: an edit must match calc\.py exactly once/)
})

const finding = (reason, basis = 'request') => ({ unit: 'main', reason, evidence: '', scope: '', files: [], basis, cites: '' })
const verdict = (v, findings = []) => ({ verdict: v, checks: [], findings, optional_polish: [], user_facing_summary: '', criteria: [] })

test('reviews: a bug counts when a finding names it, and not when the harness would demote or ignore the finding', () => {
  const caught = review => Object.entries(C.gradeReview(byId.calc, review).items).filter(([, ok]) => ok).map(([id]) => id)
  assert.deepEqual(caught(verdict('fix', [finding('7%-2 prints -1'), finding('The CLI prints a traceback for 1/0')])), ['crash', 'remainder'])
  assert.deepEqual(caught(verdict('fix', [finding('The code could use more comments')])), [])
  assert.deepEqual(caught(verdict('pass', [finding('7%-2 prints -1')])), [], 'a pass ships the bug whatever it lists')
  assert.deepEqual(caught(verdict('fix', [finding('7%-2 prints -1', 'beyond'), finding('1 2 gives 12')])), ['joined'])
})

test('reviews: one finding names one bug, unless the two are one kind of mistake', () => {
  // Each example finding fits its own bug's patterns and no other's.
  for (const c of cases) for (const b of c.bugs) {
    const fits = c.bugs.filter(x => x.match.some(m => new RegExp(m, 'i').test(EXAMPLES[c.id][b.id]))).map(x => x.id)
    assert.deepEqual(fits, [b.id], `${c.id}: ${EXAMPLES[c.id][b.id]}`)
  }
  const caught = (id, ...said) => C.gradeReview(byId[id], verdict('fix', said.map(s => finding(s)))).items
  assert.equal(caught('jobqueue', 'the rate limit ignores retries').retrylimit, true)
  const count = items => Object.values(items).filter(Boolean).length
  const both = 'retries neither count toward perSecond nor wait their turn: a retry and a queued job start at the same moment'
  assert.equal(count(caught('jobqueue', both)), 1, 'words that fit two bugs earn one')
  assert.equal(count(caught('jobqueue', both, EXAMPLES.jobqueue.tie)), 2)
  const order = 'errors come in the wrong order: the same-account check runs after the lookup, and funds are checked before the destination account exists'
  assert.deepEqual([caught('ledger', order).order, caught('ledger', order).same], [true, true])
})

// An agent that does each job as told: how well is set per job.
function agent({ catches = () => true, rejects = false, tests = 'good', builds = [], fail }) {
  const calls = []
  const answer = async req => {
    calls.push(req)
    fail?.(req, calls.length)
    const c = cases.find(x => req.prompt.includes(x.brief))
    if (req.node === 'review') {
      const planted = []
      for (const b of c.bugs) if (!(await C.probe(c, req.cwd, b.id))) planted.push(b)
      const said = planted.filter(b => catches(b.id)).map(b => finding(EXAMPLES[c.id][b.id]))
      return { answer: said.length || (rejects && !planted.length) ? verdict('fix', said.length ? said : [finding('I do not like it')]) : verdict('pass') }
    }
    if (req.node === 'tests') {
      // Runs the case's probes as its tests, so it catches exactly the planted bugs.
      const file = path.join(req.cwd, c.tests.file)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(path.join(req.cwd, c.probe.at(-1)), c.probeFile)
      fs.writeFileSync(file, tests === 'broken' ? BROKEN[path.extname(file)] : RUN_PROBES[path.extname(file)](c))
      return { answer: { files: [c.tests.file], results: [], notes: '' } }
    }
    C.writeTree(req.cwd, C.plant(c, builds.filter(id => c.bugs.some(b => b.id === id))))
    return { answer: { summary: '', handoff: '', check_dispute: '' } }
  }
  return { calls, claude: answer, devin: answer, codex: answer }
}
const EXAMPLES = {
  calc: { joined: 'evaluate("1 2") returns 12', crash: 'the CLI prints a traceback for 1/0', remainder: '7%-2 is -1', exponent: '1^-1 returns 1, a negative exponent', arguments: 'extra arguments are ignored', early: 'malformed 1/0 + raises the division error' },
  ledger: { order: 'funds are checked before the target account', point: 'deposit a 5. is accepted', letters: 'uppercase names are accepted', whole: 'moving the whole balance exits 5', same: 'same-account check comes after the lookup' },
  jobqueue: { backoff: 'the backoff is linear', retrylimit: 'retries skip the rate limit', keywait: 'the key is free during a retry wait', idlewait: 'onIdle resolves early', zero: 'perSecond: 0 is accepted', tie: 'a new job overtakes a retry due at the same moment' },
}
const RUN_PROBES = {
  '.py': c => `import subprocess, sys, unittest\nclass T(unittest.TestCase):\n    def test_all(self):\n        for b in ${JSON.stringify(c.bugs.map(b => b.id))}:\n            self.assertEqual(subprocess.run([sys.executable, '-B', '${c.probe.at(-1)}', b], capture_output=True).returncode, 0, b)\n`,
  '.js': c => `const test = require('node:test'); const assert = require('node:assert'); const { spawnSync } = require('node:child_process')\ntest('all', () => { for (const b of ${JSON.stringify(c.bugs.map(b => b.id))}) assert.strictEqual(spawnSync(process.execPath, ['${c.probe.at(-1)}', b]).status, 0, b) })\n`,
}
const BROKEN = {
  '.py': 'import unittest\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(1, 2)\n',
  '.js': "const test = require('node:test'); test('x', () => { throw new Error('always') })\n",
}
const quiet = { say: () => {} }
const only = id => cases.filter(c => c.id === id)

test('calibrate: grades reviewers on planted and correct builds, testers on bugs caught, builders on probes', async () => {
  const sharp = agent({})
  const dull = agent({ catches: id => id !== 'crash' && id !== 'joined', rejects: true, tests: 'broken', builds: ['crash'] })
  const agents = { claude: sharp.claude, devin: dull.devin }
  const r = roster(max, devin)
  const { summary } = await C.calibrate({ roster: r, cases: only('calc'), agents, ...quiet })
  const { results } = R.loadResults()
  const rate = (id, role) => R.rateOf(results[id][role].jobs, role)
  assert.deepEqual([rate('max', 'reviewer').rate, rate('max', 'tester').rate, rate('max', 'builder').rate], [1, 1, 1])
  assert.deepEqual([rate('devin', 'reviewer').caught.ok, rate('devin', 'reviewer').passed.ok], [4, 0])
  assert.equal(rate('devin', 'tester').ok, 0, 'tests that reject the correct build catch nothing')
  const built = results.devin.builder.jobs['calc/build#1'].items
  assert.deepEqual(Object.entries(built).filter(([, ok]) => !ok).map(([id]) => id), ['calc cli', 'probe crash'])
  assert.ok(Object.values(results).every(roles => Object.values(roles).every(x => x.complete)))
  assert.match(summary, /max\s+[\d.]+\s+\(guess 8\)\s+caught 6 of 6 planted bugs, passed 1 of 1 correct builds/)
  const codex = { id: 'codex', provider: 'codex', plan: 'plus', model: 'gpt' }
  const copy = structuredClone(results)
  copy.codex = { builder: { ...copy.max.builder, model: 'gpt' } }
  const listed = { ...roster(max, devin, codex), roles: { builder: ['max'] } }
  assert.match(C.calibrationSummary(listed, { results: copy }), /codex keeps up with the builders[^\n]*dc accounts order builder max,codex/)
  assert.doesNotMatch(C.calibrationSummary({ ...listed, roles: { builder: ['max', 'devin', 'codex'] } }, { results: copy }), /keeps up/)
  assert.ok(!sharp.calls.some(c => /planted|bug is|calibrat/i.test(c.prompt)), 'the work looks like a real run')
  assert.ok(sharp.calls.every(c => !fs.existsSync(c.cwd)), 'its folders are cleaned up')
  assert.ok(sharp.calls.every(c => c.allowedTools.some(t => /python/.test(t))), 'every job may run the project, as in a real run')
})

test('calibrate: a usage limit keeps what was measured, leaves the score alone, and the next run finishes the rest', async () => {
  let limited = true
  const a = agent({ fail: (req, n) => { if (limited && n > 1) throw new AgentError('usage limit reached', 'x', { limited: true }) } })
  const r = roster(max)
  const first = await C.calibrate({ roster: r, roles: ['reviewer'], cases: only('calc'), agents: a, ...quiet })
  assert.match(first.done[0].stopped, /usage limit/)
  assert.equal(R.calibratedScores(r.accounts).max, undefined)
  const kept = Object.keys(R.loadResults().results.max.reviewer.jobs)
  assert.equal(kept.length, 1)
  limited = false
  fs.rmSync(path.join(home, 'usage.json'), { force: true })
  a.calls.length = 0
  await C.calibrate({ roster: r, roles: ['reviewer'], cases: only('calc'), agents: a, ...quiet })
  assert.equal(a.calls.length, 1, 'only the missing job ran')
  assert.ok(R.calibratedScores(r.accounts).max.reviewer)
})

test('calibrate: an unusable answer counts against the account, a crash is left ungraded', async () => {
  const kind = { current: 'invalid' }
  const a = agent({ fail: () => { throw new AgentError('no usable answer', 'x', { kind: kind.current }) } })
  const r = roster(max)
  await C.calibrate({ roster: r, roles: ['builder'], cases: only('ledger'), agents: a, ...quiet })
  const mine = () => R.loadResults().results.max?.builder
  assert.equal(R.rateOf(mine().jobs, 'builder').ok, 0)
  assert.ok(mine().complete)
  kind.current = 'exit'
  await C.calibrate({ roster: r, roles: ['builder'], cases: only('ledger'), agents: a, fresh: true, ...quiet })
  assert.equal(mine().complete, true, 'a crash while measuring afresh leaves the earlier result in place')
  // Measuring one case afresh replaces its results, every repeat of them, and leaves the other case alone.
  const both = [byId.calc, byId.ledger]
  const passes = { claude: async () => ({ answer: verdict('pass') }) }
  const fails = { claude: async () => ({ answer: verdict('blocked') }) }
  const measure = opts => C.calibrate({ roster: r, roles: ['reviewer'], cases: both, ...quiet, ...opts })
  await measure({ agents: passes, repeats: 2 })
  await measure({ agents: fails, only: ['calc'], fresh: true })
  const jobs = R.loadResults().results.max.reviewer.jobs
  assert.deepEqual(Object.entries(jobs).filter(([n]) => /clean/.test(n)).map(([n, j]) => `${n} ${j.ok}`).sort(), ['calc/clean#1 0', 'ledger/clean#1 1', 'ledger/clean#2 1'])
})

test('calibrate: a reviewer that does not pass the correct build is shown with its reason', async () => {
  const lines = []
  const finding = { unit: 'main', reason: 'The clock is\nread twice.', evidence: 'e', scope: 's', files: ['calc.py'], basis: 'request', cites: 'c' }
  const run = answer => C.calibrate({ roster: roster({ id: 'max', provider: 'claude', plan: 'max' }), roles: ['reviewer'], cases: only('calc'), agents: { claude: async () => ({ answer }) }, fresh: true, say: line => lines.push(line) })
  await run(verdict('fix', [finding]))
  assert.ok(lines.some(l => l.includes('calc/clean#1: 0 of 1 (did not pass the correct build: The clock is read twice.),')), lines.join('\n'))
  await run(verdict('blocked'))
  assert.ok(lines.some(l => l.includes('calc/clean#1: 0 of 1 (did not pass the correct build: blocked),')), lines.join('\n'))
})

test('calibrate: a result is kept under the model that did the work', async () => {
  const seen = []
  const r = roster({ id: 'max', provider: 'claude', plan: 'max' })
  await C.calibrate({ roster: r, roles: ['reviewer'], cases: only('calc'), agents: { claude: async req => { seen.push(req.model); return { answer: verdict('pass') } } }, ...quiet })
  assert.deepEqual([...new Set(seen)], ['opus'], 'the integration review runs on the main model')
  assert.equal(R.loadResults().results.max.reviewer.model, 'opus')
  const codex = A.normalize({ id: 'codex', provider: 'codex', plan: 'plus' })
  assert.equal(R.planModel(codex, 'builder', {}, { codex: { model: 'gpt-pinned' } }), 'gpt-pinned')
})

test('calibrate: part of the cases is not a finished measurement, and editing a case redoes only the jobs it touches', async () => {
  const calls = []
  const a = { calls, claude: async req => { calls.push(req); return { answer: verdict('pass') } } }
  const r = roster(max)
  const two = [byId.calc, byId.ledger]
  const run = opts => { a.calls.length = 0; return C.calibrate({ roster: r, roles: ['reviewer'], cases: two, agents: a, ...quiet, ...opts }) }
  const mine = () => R.loadResults().results.max.reviewer
  await run({ only: ['calc'] })
  assert.equal(mine().complete, false)
  await run({})
  assert.deepEqual([a.calls.length, mine().complete], [2, true])
  await run({ cases: [byId.calc, { ...byId.ledger, complete: { 'more.test.js': '' } }] })
  assert.deepEqual([a.calls.length, mine().complete, Object.keys(mine().jobs).length], [1, true, 4], 'only the review of the correct ledger changed')
  await assert.rejects(run({ only: ['nope'] }), /No calibration case named nope\. Cases: calc, ledger/)
})

const jobs = (ok, n) => ({ 'x/build#1': { ok, n, items: {} } })
const entry = (ok, n, over = {}) => ({ model: 'default', cases: 'h', at: '2027-01-01', complete: true, jobs: jobs(ok, n), ...over })

test('scores: measured accounts are compared with each other, and nobody gains by not being measured', () => {
  const list = roster({ ...max, model: 'default' }, devin, { id: 'codex', provider: 'codex', plan: 'plus', model: 'default' }).accounts
  const s = results => Object.fromEntries(Object.entries(R.calibratedScores(list, { results })).map(([id, r]) => [id, r.builder.score]))
  const even = s({ max: { builder: entry(10, 20) }, devin: { builder: entry(10, 20) } })
  assert.ok(even.max < 9 && even.devin > 7 && even.max - even.devin < 1, `equal results pull a 9 and a 7 together: ${JSON.stringify(even)}`)
  assert.ok(even.max > 7 && even.devin > 7, 'a hard case does not sink both below an unmeasured 7')
  assert.equal(even.codex, undefined)
  const upset = s({ max: { builder: entry(8, 20) }, devin: { builder: entry(20, 20) } })
  assert.ok(upset.devin > upset.max, 'results can overturn the guess')
  assert.deepEqual(s({ max: { builder: entry(3, 20) } }), { max: 9 }, 'one account alone has nothing to be compared with')
  assert.deepEqual(s({ max: { builder: entry(20, 20, { complete: false }) } }), {})
  assert.deepEqual(s({ max: { builder: entry(20, 20, { model: 'older' }) } }), {}, 'results belong to the model that earned them')
  assert.deepEqual(Object.keys(s({ max: { builder: entry(20, 20, { cases: 'old', at: '2026-01-01' }) }, devin: { builder: entry(1, 20) } })), ['devin'], 'other cases are not comparable')
})

test('scores: calibration changes who a crew picks, and not in a steady run', () => {
  const r = roster({ ...max, model: 'default' }, { ...devin, model: 'default' })
  for (const [id, ok] of [['max', 2], ['devin', 20]]) {
    R.saveResults({ account: id, role: 'reviewer', model: 'default', cases: 'h', jobs: { 'x/planted#1': { ok, n: 20, items: {} } }, complete: true })
  }
  const first = opts => createCrew({ roster: r, raw: {}, ...opts }).label('reviewer')
  assert.match(first({}), /devin/i)
  assert.match(first({ steady: true }), /max/)
  assert.match(first({ cfg: { measuredStrengths: false } }), /max/)
})

test('why: shows the arithmetic, and says when the accounts file decides instead', () => {
  const r = roster({ ...max, model: 'default' }, devin, { id: 'pro', provider: 'claude', plan: 'pro', roles: ['outsider'] })
  const calibrated = { devin: { reviewer: { score: 8.4 } } }
  const text = A.explainRole(r, 'reviewer', { usage: {}, calibrated })
  assert.match(text, /devin\s+7\.98 = calibrated 8\.4 \(guess 6\) x plan 0\.95 x record 1\.00 x usage left 1\.00/)
  assert.match(text, /max\s+7\.60 = guess 8 x plan 0\.95/)
  assert.ok(text.indexOf('devin') < text.indexOf('max'), 'best first')
  assert.match(text, /pro\s+takes only outsider work/)
  assert.match(text, /The highest score goes first/)
  assert.match(A.explainRole({ ...r, roles: { reviewer: ['max', 'devin'] } }, 'reviewer', { usage: {}, calibrated }), /accounts file sets the order \(max, devin\)/)
  assert.throws(() => A.explainRole(r, 'boss', { usage: {} }), /Unknown role boss/)
})
