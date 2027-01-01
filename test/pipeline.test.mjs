import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { home, newRun, resume, ship, runs, traceSummary, unitRollbacks, gitIn, unit, fakeAgents, freshProject } from './pipeline.mjs'

// Whole runs end to end: see test/pipeline.mjs for what is real and what is faked.

test('full run: wrong-reason checks, a gap question, returns, compaction, gates, learning, ship and rollback', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const asked = []
  const agents = fakeAgents(calls, { brokenTest: true, doubleWrongTimes: 2, strayEdit: true, reviewFindsOnce: true, gaps: ['What should negative input do?'] })
  const ask = async q => { asked.push(q); return q.startsWith('Answer') ? 'negatives double too' : 'n' }
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents, interactive: true, ask })

  assert.equal(state.status, 'awaiting-approval', 'the run waits for the one human approval')
  assert.equal(state.review, 'pass')
  assert.equal(asked.length, 2, 'asked once about gaps and once about shipping')
  assert.equal(state.gapAnswer, 'negatives double too')
  assert.match(agents.prompts.split, /\[answered by you\] negatives double too/)
  // b: the broken check went back to the test writer before any worker started.
  assert.ok(calls.indexOf('codex:tests-fix') > calls.indexOf('codex:tests'))
  assert.ok(calls.indexOf('codex:tests-fix') < calls.indexOf('max:unit:double'))
  // Loop and compaction: two returns, then a fresh session with a compact brief.
  assert.equal(state.units.double.status, 'merged')
  assert.equal(state.units.double.attempts, 3)
  assert.deepEqual(calls.filter(c => c.startsWith('max:unit:double')), ['max:unit:double', 'max:unit:double:resume', 'max:unit:double'])
  // Scope, wide gate, correction edge to one unit.
  assert.equal(state.units.cli.status, 'merged')
  assert.ok(calls.includes('codex:unit-review:cli'))
  assert.equal(state.units.migrate.status, 'held', 'the hard lane never opens')
  assert.equal(calls.filter(c => c === 'codex:split').length, 2, 'the validator sent the first plan back')
  assert.ok(state.units.double.costUsd > 0 && state.units.double.turns > 0, 'turns and cost per unit are recorded')

  const summary = traceSummary(state.runId)
  assert.match(summary, /Context compactions: [1-9]/)
  assert.match(summary, /double #3: merge/)
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.match(trace, /diff changed files this unit does not own/)
  assert.match(trace, /"repeatedFailures"/)

  const shipped = await ship(state.runId)
  assert.equal(shipped.status, 'shipped')
  const git = gitIn(project)
  assert.equal(git('log', '-1', '--format=%s'), 'added double, cli, left migrate unshipped', 'the message names only what shipped')
  assert.match(fs.readFileSync(path.join(project, '.devcrew', 'constraints.md'), 'utf8'), /CLIs validate input/)
  assert.equal(execFileSync(process.execPath, ['src/cli.js', '21'], { cwd: project, encoding: 'utf8' }), '42\n')
  assert.ok(!fs.existsSync(path.join(project, 'README.md')), 'the out-of-scope edit never shipped')
  assert.equal(git('ls-files', '*.pyc'), '', 'interpreter caches are never committed')
  assert.equal(git('branch', '--list', 'devcrew/*'), '', 'ship cleans up branches')

  // d: rollback history per unit, from real git.
  let stats = await unitRollbacks(project)
  assert.deepEqual(stats.map(s => [s.unit, s.rolledBack]).sort(), [['cli', false], ['double', false]])
  git('rm', '-q', 'src/cli.js')
  git('commit', '-q', '-m', 'removed cli')
  stats = await unitRollbacks(project)
  assert.deepEqual(stats.map(s => [s.unit, s.rolledBack]).sort(), [['cli', true], ['double', false]], 'only the undone unit counts as rolled back')
})

test('a: a crashed run resumes from its last completed node', { timeout: 300000 }, async () => {
  const project = freshProject()
  const first = []
  await assert.rejects(newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents(first, { crashReview: true }), interactive: false }), /network down/)
  const crashed = runs().find(r => r.project === project)
  assert.equal(crashed.status, 'failed')
  assert.equal(crashed.units.double.status, 'merged')

  const second = []
  const state = await resume(crashed.runId, { agents: fakeAgents(second), interactive: false })
  assert.equal(state.status, 'awaiting-approval')
  assert.equal(state.review, 'pass')
  for (const paid of ['codex:spec', 'codex:split', 'codex:tests', 'pro:acceptance', 'pro:scenarios']) {
    assert.ok(!second.includes(paid), `${paid} came back from its saved output`)
  }
  assert.ok(!second.some(c => c.startsWith('max:unit:')), 'merged units are not rebuilt')
  assert.ok(second.includes('codex:review'))
  assert.match(traceSummary(state.runId), /reused from cache/)
})

test('a: a dead run shows as interrupted, and a live one cannot be resumed twice', async () => {
  const dir = path.join(home, 'runs')
  const put = (id, pid) => {
    fs.mkdirSync(path.join(dir, id), { recursive: true })
    fs.writeFileSync(path.join(dir, id, 'state.json'), JSON.stringify({ runId: id, status: 'running', pid, started: `9999-${id}`, project: 'x' }))
  }
  put('zz-dead', 2147483000)
  put('zz-live', process.ppid)
  const listed = Object.fromEntries(runs(50).map(r => [r.runId, r.status]))
  assert.equal(listed['zz-dead'], 'interrupted')
  assert.equal(listed['zz-live'], 'running')
  await assert.rejects(resume('zz-live', { agents: fakeAgents([]), interactive: false }), /still running in process/)
})

test('a unit that fails the same way twice is replanned, and its dependents wait on the replacement', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents(calls, { doubleAlwaysWrong: true }), interactive: false })
  assert.equal(calls.filter(c => c.startsWith('max:unit:double') && !c.includes('v2')).length, 2, 'stopped after the repeated failure, not after 3')
  assert.ok(calls.includes('codex:replan'))
  assert.equal(state.units.double.status, 'replaced')
  assert.equal(state.units['double-v2'].status, 'merged')
  assert.equal(state.units.cli.status, 'merged', 'cli was rewired to wait on double-v2')
  assert.ok(calls.indexOf('max:unit:double-v2') < calls.indexOf('max:unit:cli'))
  assert.ok(state.learn.replans.some(r => /double was replaced by double-v2/.test(r)), 'the replan feeds the learning edge')
})

test('a file the test writer wrote leaves the owning unit, so its brief never contradicts itself', { timeout: 300000 }, async () => {
  const project = freshProject()
  const agents = fakeAgents([], { ownsTestConfig: true })
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents, interactive: false })
  assert.equal(state.units.cli.status, 'merged')
  assert.deepEqual(state.known.find(k => k.id === 'cli').owns, ['src/cli.js'])
  assert.ok(state.protectedFiles.includes('requirements-test.txt'))
  const brief = Object.entries(agents.prompts).find(([k]) => k.startsWith('unit:cli#'))[1]
  assert.doesNotMatch(brief.split(/must not change/i)[0], /requirements-test\.txt/, 'not listed as a file it may change')
})

test('a missing package is asked about once, rechecked, then replaced and recorded as an assumption', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const asked = []
  const ask = async q => { asked.push(q); return '' }
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents(calls, { missingDep: true }), interactive: true, ask })
  assert.equal(asked.filter(q => /packages that are not installed: leftpad/.test(q)).length, 1, 'asked once')
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.ok(trace.split('\n').filter(l => l.includes('"node":"precheck-1"')).length >= 2, 'Enter rechecks without spending a test repair')
  assert.ok(calls.includes('codex:tests-fix'), 'still missing after the recheck, so the test writer replaced it')
  assert.equal(state.units.cli.status, 'merged')

  const quiet = await newRun({ project: freshProject(), brief: 'Build a doubling CLI', agents: fakeAgents([], { missingDep: true }), interactive: false })
  assert.ok(quiet.assumptions.some(a => /avoid them: leftpad/.test(a)))
})

test('a test fixture a unit wrote stays that unit\'s file after the test writer revises the checks', { timeout: 300000 }, async () => {
  const state = await newRun({ project: freshProject(), brief: 'Build a doubling CLI', agents: fakeAgents([], { reviewFindsTestGap: true, unitFixture: true }), interactive: false })
  assert.equal(state.review, 'pass')
  assert.ok(!state.protectedFiles.includes('test/fixtures/input.json'), 'only the test writer\'s commits are protected')
  assert.ok(state.known.find(k => k.id === 'cli').owns.includes('test/fixtures/input.json'))
  assert.deepEqual(state.testWriterFiles.sort(), ['test/cli.test.js', 'test/double.test.js'])
})
