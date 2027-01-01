import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { home, newRun, resume, runs, write, gitIn, fakeAgents, freshProject } from './pipeline.mjs'

// Whole runs in which the checks themselves are the problem: disputes, revisions, slow and broken tests.

test('a unit held for a check that needed a parallel unit\'s work merges once that unit has', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const agents = fakeAgents(calls, { missingEdge: true })
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents })
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.match(trace, /"node":"graph:cli","status":"held","reason":"[^"]*disputes a check/)
  assert.match(trace, /"node":"recheck:cli","decision":"merge"/)
  assert.equal(state.units.double.status, 'merged')
  assert.equal(state.units.cli.status, 'merged')
  assert.match(state.units.cli.reason, /Held for a disputed check, then merged/)
  assert.equal(calls.filter(c => /unit:cli/.test(c)).length, 1, 'a disputed red check costs one attempt, not two')
  assert.ok(calls.includes('codex:unit-review:cli'), 'the wide cli unit is reviewed before it stays merged')
  assert.ok(!calls.some(c => /unit:fix-/.test(c)), 'no fix unit rebuilds the held work')
  assert.equal(state.review, 'pass')
  assert.match(gitIn(project)('show', `${state.branch}:src/cli.js`), /usage: cli <int>/)
})

test('a check that contradicts itself goes from the disputing builder to the test writer, and the held work then merges', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const agents = fakeAgents(calls, { contradictoryTest: true, writerEditsCode: true, writerAddsTest: true })
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents })
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.match(trace, /"node":"graph:cli","status":"held","reason":"[^"]*disputes a check/)
  assert.match(trace, /"node":"tests-dispute","units":\["cli"\],"changed":true/)
  assert.match(agents.prompts['tests-revise'], /unit cli \(build cli\)[\s\S]*dispute: test\/cli\.test\.js wants the output 12 and a newline/)
  assert.match(agents.prompts['tests-revise'], /Never weaken a check the request supports/)
  assert.match(agents.prompts.revisedOn, /usage: cli <int>/, 'the test writer rules with the disputed code in front of it')
  assert.match(agents.prompts['tests-revise'], /with the work of cli merged in/)
  assert.match(gitIn(project)('show', `${state.branch}:src/cli.js`), /usage: cli <int>/, 'its edit to the code is dropped')
  assert.ok(!fs.existsSync(path.join(home, 'runs', state.runId, 'wt', '_ruling')))
  assert.match(gitIn(project)('show', `${state.branch}:src/cli/edge.test.js`), /a case of its own/, 'a new test in a folder the unit owns is kept')
  assert.match(gitIn(project)('show', `${state.branch}:src/cli/own.test.js`), /the unit's own test/, 'a test the unit wrote stays as the unit wrote it')
  assert.equal(state.units.cli.status, 'merged')
  assert.match(state.units.cli.reason, /Held for a disputed check, then merged/)
  assert.ok(!calls.some(c => /unit:fix-/.test(c)), 'no fix unit rebuilds the held work')
  assert.equal(state.review, 'pass')
  assert.doesNotMatch(gitIn(project)('show', `${state.branch}:test/cli.test.js`), /output has a newline/)
  assert.equal(calls.filter(c => /unit:cli/.test(c)).length, 1, 'the builder is not asked to try a broken check twice')
  assert.match(agents.prompts.review, /Test files changed after work started[\s\S]*test\/cli\.test\.js/, 'the reviewer is told which checks moved')
  assert.match(fs.readFileSync(path.join(home, 'runs', state.runId, 'report.md'), 'utf8'), /## Checks changed after work started\s+- src\/cli\/edge\.test\.js, test\/cli\.test\.js \(cli disputed a check/)
})

test('a dispute the test writer rejects goes back to the builder with the ruling, and the unit must then pass', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const agents = fakeAgents(calls, { wrongDispute: true, writerKeeps: true })
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents })
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.match(trace, /"node":"tests-dispute","units":\["cli"\],"changed":false,"kept":true/)
  const second = Object.entries(agents.prompts).filter(([k]) => k.startsWith('unit:cli#')).at(-1)[1]
  assert.match(second, /the checks stand as they are/)
  assert.match(second, /The request asks for 12 on 6, so the check stands/)
  assert.equal(state.units.cli.status, 'merged')
  assert.equal(state.units.cli.attempts, 2)
  assert.match(agents.prompts.revisedOn, /twelve/)
  assert.equal(state.checkRevisions, undefined, 'no check changed')
  assert.equal(state.review, 'pass')
})

test('a revision that leaves a check passing with none of the work done is undone, and the unit waits for a person', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const agents = fakeAgents(calls, { contradictoryTest: true, writerGuts: true })
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents })
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.match(trace, /"node":"revision-undone","at":"05-tests-dispute","passes":\["node test\/cli\.test\.js"\]/)
  assert.equal(state.units.cli.status, 'held')
  assert.match(state.units.cli.reason, /revision was undone: node test\/cli\.test\.js would have passed with none of the work done/)
  assert.match(gitIn(project)('show', `${state.branch}:test/cli.test.js`), /execFileSync/, 'the original check is back')
  assert.equal(state.checkRevisions, undefined)
})

test('a builder that edits the check it disputes does not get its edit in through the ruling', { timeout: 300000 }, async () => {
  const project = freshProject()
  const agents = fakeAgents([], { contradictoryTest: true, builderEditsTest: true })
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents })
  assert.match(agents.prompts.testSeen, /execFileSync/)
  assert.doesNotMatch(agents.prompts.testSeen, /edited by the builder/, 'the test writer sees its own test')
  assert.doesNotMatch(gitIn(project)('show', `${state.branch}:test/cli.test.js`), /edited by the builder/)
  assert.equal(state.units.cli.status, 'held')
})

test('an endless loop in one attempt does not cost a slow check its longer limit in the next', { timeout: 300000 }, async () => {
  const project = freshProject()
  write(project, '.devcrew/config.json', JSON.stringify({ timeoutMinutes: { check: 0.1 } }))
  for (const a of [['init', '-q'], ['add', '-A'], ['commit', '-q', '-m', 'config']]) execFileSync('git', a, { cwd: project })
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents([], { slowTest: 9000, cliHangsOnce: true }) })
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.deepEqual([...trace.matchAll(/"node":"check-limit"[^}]*"finished":(\w+)/g)].map(m => m[1]), ['false', 'true'])
  assert.deepEqual([state.units.cli.status, state.units.cli.attempts], ['merged', 2])
})

test('a check that is slow with and without the work gets one longer run, and the builder is not blamed for the limit', { timeout: 300000 }, async () => {
  const project = freshProject()
  // 6 seconds per check, and a cli test that takes 9.
  write(project, '.devcrew/config.json', JSON.stringify({ timeoutMinutes: { check: 0.1 } }))
  for (const a of [['init', '-q'], ['add', '-A'], ['commit', '-q', '-m', 'config']]) execFileSync('git', a, { cwd: project })
  const calls = []
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents(calls, { slowTest: 9000 }) })
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.match(trace, /"node":"check-limit","command":"node test\/cli\.test\.js","ms":\d+,"finished":true/)
  assert.equal(trace.match(/"node":"check-limit"/g).length, 1, 'the longer limit is kept, not found again each time')
  assert.equal(state.units.cli.status, 'merged')
  assert.equal(state.units.cli.attempts, 1)
  assert.equal(state.review, 'pass')
})

test('a unit test that needs a file a later unit writes goes back to the test writer before work starts', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const agents = fakeAgents(calls, { foreignTest: true })
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents })
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.match(trace, /test\/double\.test\.js, which unit double's check runs, needs src\/cli\.js/)
  assert.match(agents.prompts['tests-fix'], /needs src\/cli\.js, a file that does not exist yet and that unit cli writes/)
  assert.ok(calls.indexOf('codex:tests-fix') > calls.indexOf('codex:tests'))
  assert.ok(calls.indexOf('codex:tests-fix') < calls.indexOf('max:unit:double'))
  assert.equal(state.units.double.status, 'merged')
  assert.equal(state.units.double.attempts, 1, 'no attempt was spent on a check the unit could not pass')
  assert.equal(state.units.cli.status, 'merged')
})

test('a finding about the checks goes back to the test writer, not to a worker that may not change tests', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const agents = fakeAgents(calls, { reviewFindsTestGap: true })
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents, interactive: false })
  assert.equal(state.review, 'pass')
  assert.ok(calls.includes('codex:tests-revise'))
  assert.ok(!calls.some(c => /max:unit:(fix-|cli:resume)/.test(c)), 'no worker was asked to change a protected test')
  assert.ok(!state.known.some(k => k.id.startsWith('fix-')))
  const test = execFileSync('git', ['show', `${state.branch}:test/cli.test.js`], { cwd: project, encoding: 'utf8' })
  assert.match(test, /'abc'/, 'the revised check is on the integration branch')
  const report = fs.readFileSync(path.join(home, 'runs', state.runId, 'report.md'), 'utf8')
  assert.match(report, /\| verified \| cli 6 prints 12 \| node src\/cli\.js 6 printed 12 \|/)
  const walk = Object.entries(agents.prompts).find(([k]) => k.startsWith('walkthrough#'))[1]
  assert.match(walk, /\[verified\] cli 6 prints 12: node src\/cli\.js 6 printed 12/, 'Pro judges coverage against per-criterion evidence')
})

test('a correction the worker refuses because a test pins the old behavior goes to the test writer', { timeout: 300000 }, async () => {
  const calls = []
  const agents = fakeAgents(calls, { cliRefusesFix: true })
  const state = await newRun({ project: freshProject(), brief: 'Build a doubling CLI', agents, interactive: false })
  const cliCalls = calls.map((c, i) => [c, i]).filter(([c]) => c.startsWith('max:unit:cli'))
  assert.equal(cliCalls.length, 2, 'the unit is returned once, not again after it changed nothing')
  const revise = calls.indexOf('codex:tests-revise')
  assert.ok(revise > cliCalls[1][1], 'the finding went to the test writer after the worker refused')
  assert.match(agents.prompts['tests-revise'], /made no change and said: test\/cli\.test\.js pins the current usage line/)
  assert.match(state.units.cli.reason, /changed nothing for its integration finding, which went to the test writer/)
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.match(trace, /05-tests-dispute-1/)
})
