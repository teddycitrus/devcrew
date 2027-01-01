import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { home, newRun, resume, runs, USAGE_LIMIT, write, fakeAgents, anyAgents, freshProject, crewProject, pausingProject } from './pipeline.mjs'

// Whole runs in which accounts run out, refuse or share the work: limits, budgets and large crews.

test('e: the run budget stops new work and reports what was skipped', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents(calls, { cost: 0.03 }), interactive: false, budget: { claudeUsd: 0.05 } })
  assert.equal(state.status, 'awaiting-approval')
  assert.equal(state.units.double.status, 'skipped')
  assert.equal(state.units.cli.status, 'blocked', 'its dependency never started')
  assert.ok(!calls.some(c => c.startsWith('max:unit:')), 'no unit started after the cap')
  assert.ok(!calls.includes('codex:review'), 'the integration review was skipped')
  assert.ok(state.skipped.some(s => /budget reached/.test(s)))
  const report = fs.readFileSync(path.join(home, 'runs', state.runId, 'report.md'), 'utf8')
  assert.match(report, /## Skipped[\s\S]*cap/)

  // A larger budget reopens what the old one skipped, reusing every finished node.
  const later = []
  const done = await resume(state.runId, { agents: fakeAgents(later, { cost: 0.03 }), interactive: false, budget: { claudeUsd: 5 } })
  assert.equal(done.status, 'awaiting-approval')
  assert.equal(done.units.double.status, 'merged')
  assert.equal(done.units.cli.status, 'merged')
  assert.equal(done.review, 'pass')
  assert.deepEqual(done.skipped, [])
  for (const paid of ['codex:spec', 'codex:split', 'codex:tests']) assert.ok(!later.includes(paid), `${paid} came from cache`)
})

test('a usage budget takes an account out of the run once it crosses the line, and the report shows spend and window rise', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  // Max reports 62 percent of its week after its first call and rises 12 points a call.
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents(calls, { maxWeek: k => 0.5 + 0.12 * k }), interactive: false, budget: { usagePoints: 10 } })
  const maxCalls = calls.filter(c => c.startsWith('max:'))
  assert.deepEqual(maxCalls, ['max:unit:double', 'max:unit:cli'], 'both units ran; the second took Max 12 points past its start')
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.match(trace, /"node":"max-budget".*over the 10-point budget/)
  assert.match(trace, /"event":"usage","node":"[^"]+","account":"max","costUsd":0.01,"tokens":0,"claudeTokens":1000/)
  assert.equal(state.windowsAtStart.max.seven_day.used, 0.62, 'the first report is the baseline when nothing earlier is known')
  const report = fs.readFileSync(path.join(home, 'runs', state.runId, 'report.md'), 'utf8')
  assert.match(report, /Estimated spend in all: \$[\d.]+ \(Codex tokens at \$1\.5 per million\)\. Tokens in all: \d+ \(\d+ Claude, cached input included\)\./)
  assert.match(report, /## Spend\n\nBudget: Claude \$25, 4000000 Codex tokens, 10 points of a usage window per account\./)
  assert.match(report, /\| Max \| week 62% \| week 74% \| week 12 points \|/)
  assert.match(report, /\| Max \| claude \|[^\n]*reached its usage budget \|/)
})

test('a usage limit pauses the run, and resume finishes it', { timeout: 300000 }, async () => {
  for (const msg of [
    "You've hit your usage limit. Upgrade to Pro or try again at 6:01 AM.",
    'Claude AI usage limit reached|1764240000',
    'Rate limit exceeded',
    "You've hit your 5-hour limit · resets 12:20pm (America/Toronto)",
    "You've hit your weekly Opus limit",
  ]) assert.match(msg, USAGE_LIMIT, msg)
  assert.doesNotMatch('AssertionError: expected 12, got 18', USAGE_LIMIT)

  const project = freshProject()
  const first = []
  await assert.rejects(newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents(first, { limitCli: true }), interactive: false }), /paused/)
  const paused = runs().find(r => r.project === project)
  assert.equal(paused.status, 'failed')
  assert.equal(paused.units.double.status, 'merged')
  assert.equal(paused.units.cli.status, 'paused', 'paused, not failed or held')
  assert.ok(!first.includes('codex:review'), 'nothing new started after the limit')

  const second = []
  const done = await resume(paused.runId, { agents: fakeAgents(second), interactive: false })
  assert.equal(done.status, 'awaiting-approval')
  assert.equal(done.units.cli.status, 'merged')
  assert.ok(!second.some(c => c.startsWith('max:unit:double')), 'merged work is kept')
})

test('a limit during a unit review resumes by judging the finished attempt, not by calling Max again', { timeout: 300000 }, async () => {
  const project = pausingProject()
  await assert.rejects(newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents([], { limitUnitReview: true }), interactive: false }), /paused/)
  const paused = runs().find(r => r.project === project)
  assert.equal(paused.units.cli.status, 'paused')
  assert.ok(paused.unitStates.cli.pendingGate, 'the finished attempt is saved')
  const second = []
  const done = await resume(paused.runId, { agents: fakeAgents(second), interactive: false })
  assert.equal(done.units.cli.status, 'merged')
  assert.ok(!second.some(c => c.startsWith('max:unit:cli')), 'Max was not paid again for finished work')
  assert.ok(second.includes('codex:unit-review:cli'), 'only the review reran')
})

test('when Codex hits its limit, Max runs the rest of Codex\'s nodes and the run still finishes', { timeout: 300000 }, async () => {
  const calls = []
  const agents = fakeAgents(calls, { codexLimitFrom: 'tests' })
  const state = await newRun({ project: freshProject(), brief: 'Build a doubling CLI', agents, interactive: false })
  assert.equal(state.status, 'awaiting-approval')
  assert.equal(state.review, 'pass', 'Max\'s pass counts because the harness checks are green')
  assert.equal(state.units.cli.status, 'merged')
  const afterLimit = calls.slice(calls.indexOf('codex:tests') + 1)
  assert.ok(!afterLimit.some(c => c.startsWith('codex:')), 'Codex is not called again once it is down')
  for (const n of ['max:tests', 'max:unit-review:cli', 'max:review']) assert.ok(calls.includes(n), n)
  assert.equal(agents.prompts['max-for-codex:split'], undefined, 'split ran on Codex before the limit')
  assert.ok(agents.prompts['max-for-codex:tests'].allowedTools.includes('Bash(node:*)'), 'writing nodes get the checks\' allow rules')
  assert.match(fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8'), /"node":"codex-fallback"/)

  // With codexFallback "pause", the same limit pauses the run instead.
  const project = pausingProject()
  await assert.rejects(newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents([], { codexLimitFrom: 'tests' }), interactive: false }), /paused|usage limit/)
})

test('when Pro hits its limit, Max runs Pro\'s nodes and the walkthrough is still written', { timeout: 300000 }, async () => {
  const calls = []
  const state = await newRun({ project: freshProject(), brief: 'Build a doubling CLI', agents: fakeAgents(calls, { proLimitFrom: 'scenarios' }), interactive: false })
  assert.equal(state.status, 'awaiting-approval')
  assert.ok(calls.includes('pro:acceptance') && calls.includes('max:scenarios') && calls.includes('max:walkthrough'))
  assert.ok(!calls.includes('pro:walkthrough'), 'Pro is not called again once it is down')
  const report = fs.readFileSync(path.join(home, 'runs', state.runId, 'report.md'), 'utf8')
  assert.doesNotMatch(report, /Pro was unavailable/)
})

test('ten accounts of four providers share one run: roles by strength and plan, limits fall through, reviews stay independent', { timeout: 300000 }, async () => {
  const project = freshProject()
  const accounts = [
    { id: 'codex', provider: 'codex', plan: 'plus' },
    { id: 'codex-2', provider: 'codex', plan: 'pro', home: '~/.codex-2' },
    { id: 'max', provider: 'claude', plan: 'max' },
    { id: 'max-2', provider: 'claude', plan: 'max20', configDir: '~/.claude-3' },
    { id: 'pro', provider: 'claude', plan: 'pro', configDir: '~/.claude-2' },
    { id: 'free', provider: 'claude', plan: 'free', configDir: '~/.claude-4' },
    { id: 'team', provider: 'claude', plan: 'team', configDir: '~/.claude-5' },
    { id: 'devin', provider: 'devin', plan: 'max' },
    { id: 'devin-2', provider: 'devin', plan: 'pro' },
    { id: 'local', provider: 'command', command: ['agent', '{prompt_file}'] },
  ]
  write(project, '.devcrew/config.json', JSON.stringify({ accounts }))
  for (const a of [['init', '-q'], ['add', '-A'], ['commit', '-q', '-m', 'config']]) execFileSync('git', a, { cwd: project })
  const calls = []
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: anyAgents(calls, { limited: ['codex-2'], reviewFindsOnce: true }), interactive: false })
  assert.equal(state.status, 'awaiting-approval')
  assert.equal(state.review, 'pass')
  const by = node => calls.filter(c => c.node === node).map(c => c.account)
  assert.deepEqual(by('spec'), ['codex-2', 'max-2'], 'the strongest architect hit its limit; the next one took over')
  assert.ok(!calls.slice(1).some(c => c.account === 'codex-2'), 'a down account is not called again')
  assert.equal(by('acceptance')[0], 'free', 'outsider work goes to the smallest plan')
  assert.deepEqual([...new Set([...by('tests'), ...by('review')])], ['codex'], 'tests and review go to the Codex account still up, away from the Claude builders')
  const builders = new Set(Object.values(state.unitStates).map(s => s.account).filter(Boolean))
  assert.ok([...builders].every(id => accounts.find(a => a.id === id).provider !== 'command'), 'weak builders stay out of the pool')
  const builtWith = new Set([...builders].map(id => accounts.find(a => a.id === id).provider))
  for (const c of calls.filter(x => x.node === 'review' || x.node.startsWith('unit-review:'))) {
    assert.ok(!builtWith.has(c.provider), `review on ${c.account} is independent of the builders`)
  }
  assert.ok(calls.filter(c => c.node === 'unit:cli').length >= 2, 'the correction went back to the unit')
  const cliAccounts = new Set(calls.filter(c => c.node === 'unit:cli').map(c => c.account))
  assert.equal(cliAccounts.size, 1, 'a unit stays on the account that started it')
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.match(trace, /"node":"codex-2-fallback"/)
  const report = fs.readFileSync(path.join(home, 'runs', state.runId, 'report.md'), 'utf8')
  assert.match(report, /\| Unit \| Lane \| Status \| Built by \|/)
  assert.match(report, /## Crew[\s\S]*\| Codex \(codex-2\) \| codex \| [^|]*\| 1 \|[^\n]*hit its usage limit/)
  assert.match(report, /\| Claude \(max-2\) \| claude \| fable, opus \|/, 'a top Claude plan runs its most capable model on judgment work and its main model on building')
  assert.match(report, /\| Claude \(free\) \| claude \| sonnet \|/, 'light work runs on the everyday model')
})

test('a builder that refuses a tool call hands the unit to the next builder, and the run finishes', { timeout: 300000 }, async () => {
  const accounts = [
    { id: 'codex', provider: 'codex', plan: 'plus' },
    { id: 'max', provider: 'claude', plan: 'max' },
    { id: 'devin', provider: 'devin', plan: 'max', weight: 3 },
  ]
  const project = crewProject(accounts, { builder: ['devin', 'max'] })
  const calls = []
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: anyAgents(calls, { denied: ['devin'] }), interactive: false })
  assert.equal(state.status, 'awaiting-approval')
  assert.equal(state.units.double.status, 'merged')
  assert.equal(state.units.cli.status, 'merged')
  const by = node => calls.filter(c => c.node === node).map(c => c.account)
  assert.deepEqual(by('unit:double'), ['devin', 'max'], 'the refusal moved the unit to the next builder')
  assert.equal(by('unit:cli')[0], 'max', 'Devin goes last for units for the rest of the run')
  assert.equal(state.unitStates.double.account, 'max')
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8').trim().split(/\r?\n/).map(l => JSON.parse(l))
  const fell = trace.find(e => e.node === 'devin-fallback')
  assert.equal(fell.at, 'unit:double')
  assert.equal(fell.to, 'max')
  assert.match(fell.reason, /rejected a tool call that requires confirmation/)
  const usageFile = path.join(home, 'usage.json')
  const usage = fs.existsSync(usageFile) ? JSON.parse(fs.readFileSync(usageFile, 'utf8')) : {}
  assert.equal(usage.devin, undefined, 'a refusal is not remembered as a limit')
})

test('tester and reviewer lists are whitelists: with Codex down, Max tests and reviews, never Devin', { timeout: 300000 }, async () => {
  const accounts = [
    { id: 'codex', provider: 'codex', plan: 'plus' },
    { id: 'max', provider: 'claude', plan: 'max' },
    { id: 'devin', provider: 'devin', plan: 'max' },
  ]
  const project = crewProject(accounts, { tester: ['codex', 'max'], reviewer: ['codex', 'max'], builder: ['max'] })
  const calls = []
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: anyAgents(calls, { limited: ['codex'] }), interactive: false })
  assert.equal(state.status, 'awaiting-approval')
  const judged = calls.filter(c => /^(tests|review|unit-review:)/.test(c.node))
  assert.ok(judged.length, 'tests and reviews ran')
  assert.ok(!judged.some(c => c.account === 'devin'), `no test or review on Devin: ${judged.map(c => `${c.node}@${c.account}`)}`)
  assert.deepEqual(calls.filter(c => c.node === 'tests').map(c => c.account), ['codex', 'max'])
})

test('a run started with --use max calls only Max, and saves the choice for resume', { timeout: 300000 }, async () => {
  const calls = []
  const state = await newRun({ project: freshProject(), brief: 'Build a doubling CLI', agents: fakeAgents(calls), interactive: false, use: ['max'] })
  assert.equal(state.status, 'awaiting-approval')
  assert.deepEqual(state.use, ['max'])
  assert.ok(calls.length && calls.every(c => c.startsWith('max:')), `only Max was called: ${calls.filter(c => !c.startsWith('max:')).join(', ')}`)
  assert.match(fs.readFileSync(path.join(home, 'runs', state.runId, 'state.json'), 'utf8'), /"use": \[\s*"max"\s*\]/)
})
