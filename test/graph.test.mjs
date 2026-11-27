import test from 'node:test'
import assert from 'node:assert/strict'
import { validatePlan, schedule, findCycle } from '../src/graph.mjs'
import { gate, envelope } from '../src/gate.mjs'
import { matches, overlaps } from '../src/glob.mjs'
import { commitMessage, dedupe, commandPrefixes } from '../src/checks.mjs'

const unit = (id, extra = {}) => ({
  id, goal: `do ${id}`, lens: 'x', lane: 'contained', owns: [`src/${id}.js`], depends_on: [],
  checks: [{ name: id, command: `node --test test/${id}.test.js` }], handoff: '', ...extra,
})

test('a valid plan passes', () => {
  assert.deepEqual(validatePlan([unit('a'), unit('b', { depends_on: [{ unit: 'a', consumes: 'parse()' }] })]), [])
})

test('an edge that names nothing it consumes is rejected', () => {
  const errors = validatePlan([unit('a'), unit('b', { depends_on: [{ unit: 'a', consumes: ' ' }] })])
  assert.match(errors.join('\n'), /names nothing it consumes/)
})

test('parallel units with overlapping ownership are rejected, ordered ones are not', () => {
  const shared = { owns: ['src/**'] }
  assert.match(validatePlan([unit('a', shared), unit('b', shared)]).join('\n'), /overlapping files/)
  assert.deepEqual(validatePlan([unit('a', shared), unit('b', { ...shared, depends_on: [{ unit: 'a', consumes: 'x' }] })]), [])
})

test('cycles, unknown deps, missing checks and owned tests are rejected', () => {
  const cyc = [unit('a', { depends_on: [{ unit: 'b', consumes: 'x' }] }), unit('b', { depends_on: [{ unit: 'a', consumes: 'y' }] })]
  assert.ok(findCycle(cyc))
  assert.match(validatePlan(cyc).join('\n'), /cycle/)
  assert.match(validatePlan([unit('a', { depends_on: [{ unit: 'zz', consumes: 'x' }] })]).join('\n'), /unknown unit/)
  assert.match(validatePlan([unit('a', { checks: [] })]).join('\n'), /check command/)
  assert.match(validatePlan([unit('a', { owns: ['test/**'] })], { protectedFiles: ['test/a.test.js'] }).join('\n'), /owns test files/)
})

test('automatic work may not wait on a hard-lane unit', () => {
  const errors = validatePlan([unit('m', { lane: 'hard' }), unit('a', { depends_on: [{ unit: 'm', consumes: 'schema' }] })])
  assert.match(errors.join('\n'), /hard-lane/)
})

test('globs', () => {
  assert.ok(matches('src/a/b.js', ['src/**']))
  assert.ok(matches('src\\a.js', ['src/*.js']))
  assert.ok(!matches('lib/a.js', ['src/**']))
  assert.ok(matches('src/api/x.py', ['src/api']))
  assert.ok(overlaps(['src/**'], ['src/a.js']))
  assert.ok(!overlaps(['src/a.js'], ['src/b.js']))
})

test('the scheduler runs independent units in parallel and blocks dependents of failures', async () => {
  const log = []
  let live = 0
  let peak = 0
  const units = [unit('a'), unit('b'), unit('c', { depends_on: [{ unit: 'a', consumes: 'x' }] }), unit('d', { depends_on: [{ unit: 'b', consumes: 'y' }] })]
  const { status } = await schedule(units, async u => {
    live++; peak = Math.max(peak, live)
    await new Promise(r => setTimeout(r, 20))
    live--; log.push(u.id)
    return { status: u.id === 'b' ? 'failed' : 'merged' }
  }, { concurrency: 3 })
  assert.equal(peak, 2)
  assert.equal(status.get('c'), 'merged')
  assert.equal(status.get('d'), 'blocked')
  assert.ok(log.indexOf('a') < log.indexOf('c'))
})

test('replacements take a unit\'s place and its dependents wait on them', async () => {
  const units = [unit('a'), unit('b', { depends_on: [{ unit: 'a', consumes: 'x' }] })]
  const order = []
  const { status } = await schedule(units, async u => {
    order.push(u.id)
    if (u.id === 'a') return { status: 'replaced', replacements: [unit('a1'), unit('a2', { depends_on: [{ unit: 'a1', consumes: 'z' }] })] }
    return { status: 'merged' }
  })
  assert.deepEqual(order, ['a', 'a1', 'a2', 'b'])
  assert.equal(status.get('a'), 'replaced')
  assert.equal(status.get('b'), 'merged')
})

const green = [{ command: 'x', ok: true, code: 0, output: '' }]
const clean = { changed: ['src/a.js'], violations: [] }

test('the gate: hard never opens, red returns, scope returns, contained merges', () => {
  assert.equal(gate({ lane: 'hard', checks: green, scope: clean }).decision, 'hold')
  assert.equal(gate({ lane: 'contained', checks: [{ command: 'x', ok: false, code: 1, output: 'boom' }], scope: clean }).decision, 'return')
  assert.equal(gate({ lane: 'contained', checks: green, scope: { changed: ['b'], violations: ['b'] } }).decision, 'return')
  assert.equal(gate({ lane: 'contained', checks: green, scope: clean }).decision, 'merge')
})

test('the gate: wide reads trajectory and history before the model', () => {
  assert.equal(gate({ lane: 'wide', checks: green, scope: clean, trajectory: { attempts: 3 } }).decision, 'hold')
  assert.equal(gate({ lane: 'wide', checks: green, scope: clean, rollbackRate: 0.5 }).decision, 'hold')
  assert.equal(gate({ lane: 'wide', checks: green, scope: clean }).decision, 'review')
  assert.equal(gate({ lane: 'wide', checks: green, scope: clean, review: { verdict: 'pass' } }).decision, 'merge')
  assert.equal(gate({ lane: 'wide', checks: green, scope: clean, review: { verdict: 'return', reason: 'r' } }).decision, 'return')
})

test('envelope carries unit, verdict, reason, evidence and scope', () => {
  const env = envelope({ unit: 'handlers', reason: 'test_auth_redirect failed', evidence: 'expected 302, got 200', scope: 'fix this file only' })
  for (const field of ['UNIT', 'VERDICT', 'REASON', 'EVIDENCE', 'SCOPE']) assert.match(env, new RegExp(`^${field} `, 'm'))
})

test('code nodes: commit messages, dedupe, command prefixes', () => {
  assert.equal(commitMessage('Added timer app.\nmore'), 'added timer app')
  assert.ok(commitMessage('added '.repeat(30)).length <= 72)
  assert.deepEqual(dedupe(['Keep kwargs!', 'keep kwargs', 'new rule'], ['old rule']), ['Keep kwargs!', 'new rule'])
  assert.deepEqual(commandPrefixes([{ command: 'python -m pytest -q' }, { command: 'node --test' }]), ['python', 'node'])
})
