import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { projectKey } from '../src/util.mjs'
import { home, newRun, resume, runs, gitIn, fakeAgents, freshProject, crewProject } from './pipeline.mjs'

// Whole runs in which the review decides: findings, corrections, polish, and shipping at the end.

test('a unit review that returns work over input nobody asked about is a pass with a note', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents(calls, { unitReviewBeyond: true }) })
  assert.equal(state.units.cli.status, 'merged')
  assert.equal(state.units.cli.attempts, 1)
  assert.match(fs.readFileSync(path.join(home, 'runs', state.runId, 'report.md'), 'utf8'), /## Optional polish[\s\S]*cli: an argument of 5000 digits loses precision \(beyond the request\)/)
})

test('a Claude reviewer that passes the build without running a command is not evidence', { timeout: 300000 }, async () => {
  const roster = [[{ id: 'max', provider: 'claude', plan: 'max' }], { architect: ['max'], tester: ['max'], reviewer: ['max'], builder: ['max'], outsider: ['max'], learner: ['max'] }]
  const ran = async commands => (await newRun({ project: crewProject(...roster), brief: 'Build a doubling CLI', agents: fakeAgents([], { claudeReviewRan: commands }) })).review
  assert.deepEqual(await Promise.all([ran([]), ran([{ command: 'node src/cli.js 6', exitCode: 0 }])]), ['blocked', 'pass'])
})

test('a failed integration correction leaves the unit merged and flagged, since its code ships', { timeout: 300000 }, async () => {
  const project = freshProject()
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents([], { reviewFindsOnce: true, cliBreaksOnCorrection: true }), interactive: false })
  assert.equal(state.units.cli.status, 'merged')
  assert.equal(state.units.cli.correction, 'failed')
  assert.match(state.units.cli.reason, /integration correction failed/)
})

for (const [answer, verdict, correctionFailed] of [
  ['y', 'fix', true],
  ['yes', 'blocked', false],
  ['y', 'pass', true],
  ['n', 'fix', true],
]) {
  test(`interactive ship on ${answer} with ${verdict} review and ${correctionFailed ? 'failed' : 'no failed'} correction`, { timeout: 300000 }, async t => {
    const project = freshProject()
    const git = gitIn(project)
    const historyFile = path.join(home, 'projects', projectKey(project), 'history.jsonl')
    const history = () => fs.existsSync(historyFile) ? fs.readFileSync(historyFile, 'utf8') : undefined
    const agents = fakeAgents([], {
      blockReview: verdict === 'blocked',
      reviewFindsOnce: correctionFailed,
      cliBreaksOnCorrection: correctionFailed,
      // The successful correction starts a second review while the failed one remains flagged.
      correctDoubleAlongsideCli: verdict === 'pass',
    })
    let output = ''
    let atPrompt
    const writeStdout = process.stdout.write.bind(process.stdout)
    const stdout = t.mock.method(process.stdout, 'write', (chunk, ...args) => {
      if (typeof chunk === 'string') output += chunk
      return writeStdout(chunk, ...args)
    })
    const ask = async question => {
      assert.match(question, /^Ship .*\[y\/N\]/i)
      assert.equal(atPrompt, undefined)
      const pending = runs().find(run => run.project === project && run.status === 'awaiting-approval')
      assert.ok(pending, 'the run is saved before asking for approval')
      const stateFile = path.join(home, 'runs', pending.runId, 'state.json')
      atPrompt = {
        output, head: git('rev-parse', 'HEAD'), refs: git('show-ref'),
        worktrees: git('worktree', 'list', '--porcelain'), saved: fs.readFileSync(stateFile, 'utf8'),
        history: history(),
      }
      return answer
    }
    let state
    try {
      state = await newRun({ project, brief: 'Build a doubling CLI', agents, interactive: true, ask })
    } finally {
      stdout.mock.restore()
    }

    assert.ok(atPrompt, 'the run asked for shipping approval')
    assert.equal(state.review, verdict)
    if (verdict !== 'pass') assert.match(atPrompt.output, new RegExp(`Warning:[^\\r\\n]*\\b${verdict}\\b`, 'i'))
    if (correctionFailed) {
      assert.equal(state.units.cli.correction, 'failed')
      assert.match(atPrompt.output, /Needs you:[^\r\n]*\bcli\b[^\r\n]*correction failed/i)
    }
    if (answer !== 'n') {
      assert.equal(state.status, 'shipped')
      assert.equal(git('rev-parse', 'HEAD^'), atPrompt.head)
      assert.ok(fs.existsSync(path.join(project, 'src', 'cli.js')))
      return
    }

    const stateFile = path.join(home, 'runs', state.runId, 'state.json')
    const saved = fs.readFileSync(stateFile, 'utf8')
    assert.equal(state.status, 'awaiting-approval')
    assert.equal(saved, atPrompt.saved)
    assert.equal(history(), atPrompt.history)
    assert.equal(git('rev-parse', 'HEAD'), atPrompt.head)
    assert.equal(git('show-ref'), atPrompt.refs)
    assert.equal(git('worktree', 'list', '--porcelain'), atPrompt.worktrees)
    assert.equal(git('status', '--porcelain'), '')
    const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
    const retry = spawnSync(process.execPath, [cli, 'ship', state.runId], { cwd: project, encoding: 'utf8', timeout: 30000 })
    assert.ifError(retry.error)
    const refusal = retry.stdout + retry.stderr
    assert.ok(Number.isInteger(retry.status) && retry.status !== 0, refusal)
    assert.ok(refusal.split(/[^\w-]+/).includes(state.review), refusal)
    assert.match(refusal, /\bcli\b/)
    assert.ok(refusal.includes(`devcrew ship ${state.runId} --force`), refusal)
    assert.equal(fs.readFileSync(stateFile, 'utf8'), saved)
    assert.equal(git('rev-parse', 'HEAD'), atPrompt.head)
    assert.equal(git('show-ref'), atPrompt.refs)
  })
}

test('a review finding beyond the request becomes optional polish, so no fix round reopens correct work', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents(calls, { reviewBeyond: true }), interactive: false })
  assert.equal(state.review, 'pass')
  assert.equal(calls.filter(c => c === 'codex:review').length, 1, 'one review round')
  assert.ok(!calls.some(c => /:unit:(fix-|double:resume|cli:resume)/.test(c)), 'nothing was sent back')
  const report = fs.readFileSync(path.join(home, 'runs', state.runId, 'report.md'), 'utf8')
  assert.match(report, /## Optional polish[\s\S]*double loses precision past 2\^53 \(round 1\) \(beyond the request\)/)
  assert.match(fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8'), /"node":"review-scope-1"/)
})

test('a fix unit reopened by resume is dropped when the integration review runs again', { timeout: 300000 }, async () => {
  const project = freshProject()
  await assert.rejects(newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents([], { reviewFindsNew: true, limitFix: true }), interactive: false }), /paused/)
  const paused = runs().find(r => r.project === project)
  assert.equal(paused.units['fix-1-1'].status, 'paused')
  const done = await resume(paused.runId, { agents: fakeAgents([]), interactive: false })
  assert.equal(done.review, 'pass')
  assert.ok(!done.known.some(k => k.id === 'fix-1-1'), 'the stale fix unit is gone')
  const report = fs.readFileSync(path.join(home, 'runs', done.runId, 'report.md'), 'utf8')
  assert.doesNotMatch(report, /fix-1-1/)
})

test('a finding that needs a hard-lane unit\'s files is never turned into a fix unit', { timeout: 300000 }, async () => {
  const calls = []
  const state = await newRun({ project: freshProject(), brief: 'Build a doubling CLI', agents: fakeAgents(calls, { hardFinding: true }), interactive: false })
  assert.equal(state.units.migrate.status, 'held')
  assert.ok(!state.known.some(k => k.id.startsWith('fix-')), 'no correction may do hard-lane work')
  assert.ok(!calls.some(c => c.startsWith('max:unit:fix-')))
  assert.ok(state.hardWaits.some(w => /needs migrate, a hard-lane unit only you can run/.test(w)))
  const report = fs.readFileSync(path.join(home, 'runs', state.runId, 'report.md'), 'utf8')
  assert.match(report, /## Waiting on hard-lane work\s+- the schema migration was never applied/)
})
