import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tmpDir } from './tmp.mjs'

process.env.DEVCREW_HOME ??= tmpDir('devcrew-bench-home')
process.env.CODEX_HOME ??= tmpDir('devcrew-codex-home')
const B = await import('../src/bench.mjs')
const { provenanceFromTrace } = B
const { readText } = await import('../src/util.mjs')

test('bench: provenance comes from the trace, and a missing or broken trace gives none', () => {
  const dir = tmpDir('devcrew-trace')
  const file = path.join(dir, 'trace.jsonl')
  const lines = [
    { node: 'spec', agent: 'claude-max', attempt: 1, ok: true, ms: 10, costUsd: 0.2 },
    { event: 'usage', node: 'spec', costUsd: 0.2, tokens: 0 },
    { node: 'unit:core', agent: 'codex', attempt: 1, ok: false, ms: 5, tokens: 10 },
    { node: 'codex-fallback', at: 'unit:core', account: 'codex', to: 'claude-max', reason: 'codex hit its usage limit' },
    { node: 'unit:core', agent: 'claude-max', attempt: 1, ok: true, ms: 8, costUsd: 0.1 },
    { node: 'codex-fallback', at: 'unit:core', account: 'codex', to: null, reason: 'again' },
  ]
  fs.writeFileSync(file, `${lines.map(l => JSON.stringify(l)).join('\n')}\n{"node": "review", "agent": "co\n`)
  assert.deepEqual(provenanceFromTrace(readText(file)), {
    accounts: { spec: 'claude-max', 'unit:core': 'claude-max' },
    fallbacks: { count: 2, nodes: ['unit:core'] },
  })
  const empty = { accounts: {}, fallbacks: { count: 0, nodes: [] } }
  assert.deepEqual(provenanceFromTrace(readText(path.join(dir, 'missing.jsonl'))), empty)
  assert.deepEqual(provenanceFromTrace('not json\n[1,2]\nnull\n'), empty)
  assert.deepEqual(provenanceFromTrace(undefined), empty)
})

test('bench: success needs every hidden check and a finished run; a failed run keeps half credit', () => {
  const { scoreRun } = B
  const green = [{ name: 'a', ok: true }, { name: 'b', ok: true }]
  const half = [{ name: 'a', ok: true }, { name: 'b', ok: false }]
  assert.deepEqual(scoreRun({ checks: green, total: 2, state: { status: 'awaiting-approval' } }), { fraction: 1, success: true })
  assert.deepEqual(scoreRun({ checks: green, total: 2, state: { status: 'shipped' } }), { fraction: 1, success: true })
  const trace = [
    { node: '02-acceptance', event: 'error', error: 'acceptance flaked' },
    { node: '05-review-1', event: 'error', error: 'codex failed at review (exit 1)' },
  ].map(l => JSON.stringify(l)).join('\n')
  const died = scoreRun({ checks: green, total: 2, state: { status: 'failed', error: 'codex failed at review (exit 1)' }, traceText: trace })
  assert.deepEqual(died, { fraction: 0.5, success: false, runFailed: true, failedNode: '05-review-1' })
  assert.equal(scoreRun({ checks: half, total: 2, state: { status: 'failed', error: 'plan invalid' }, traceText: trace }).failedNode, null, 'an error from outside a node names none')
  assert.equal(scoreRun({ checks: half, total: 2, state: { status: 'running' } }).fraction, 0.25, 'a killed run never finished')
  assert.equal(scoreRun({ checks: green, total: 2, state: { status: 'failed', paused: 'limit' } }).runFailed, undefined, 'a paused run is infra, not a harness failure')
})

test('benchmark runs use only the builder pool, with the first builder on every other role', async () => {
  const { evalRoster } = await import('../src/bench.mjs')
  const roster = {
    accounts: [{ id: 'codex', provider: 'codex' }, { id: 'max', provider: 'claude', roles: null }, { id: 'pro', provider: 'claude', roles: ['outsider'] }, { id: 'devin', provider: 'devin' }],
    roles: { builder: ['max', 'devin'], tester: ['codex', 'max'] },
  }
  const r = evalRoster(roster)
  assert.deepEqual(r.accounts.map(a => a.id), ['max', 'devin'])
  assert.deepEqual(r.roles.builder, ['max', 'devin'])
  assert.deepEqual(r.roles.tester, ['max'])
  assert.deepEqual(r.roles.reviewer, ['max'])
  assert.deepEqual(evalRoster(roster, ['pro']).accounts, [{ id: 'pro', provider: 'claude' }], 'a named list wins, and per-account role limits are dropped')
  assert.throws(() => evalRoster(roster, ['nobody']), /None of the benchmark accounts/)
})

test('bench: a task id leaks only as a whole word, a hidden line anywhere', () => {
  const { leakIn } = B
  const terms = ['wrap', 'calc', 'assert merge([[1, 3]]) == x', 'hidden_test']
  const ids = ['wrap', 'calc']
  assert.equal(leakIn('Text that is wrapped by a wrapper, calculated twice.', terms, ids), undefined)
  assert.equal(leakIn('Special-case the WRAP task.', terms, ids), 'wrap')
  assert.equal(leakIn('run calc.py first', terms, ids), 'calc')
  assert.equal(leakIn('wrap', terms, ids), 'wrap')
  assert.equal(leakIn('  + ASSERT merge([[1, 3]]) == x;', terms, ids), 'assert merge([[1, 3]]) == x')
  assert.equal(leakIn('read hidden_test_calc.py', ['hidden_test'], ids), 'hidden_test')
  assert.equal(leakIn('a wrapper', ['wrap']), 'wrap', 'without ids every term counts anywhere')
})

test('bench: a run\'s cost is split by stage, with review rounds, build attempts and returns counted', async () => {
  const { stagesFromTrace } = await import('../src/bench.mjs')
  const l = o => JSON.stringify(o)
  const text = [
    l({ event: 'usage', node: 'spec', costUsd: 0.1, tokens: 0 }),
    l({ event: 'usage', node: 'tests', costUsd: 0, tokens: 2000 }),
    l({ node: 'unit:a', agent: 'max', ok: true }), l({ event: 'usage', node: 'unit:a', costUsd: 0.5, tokens: 0 }),
    l({ node: 'gate:a', decision: 'return' }),
    l({ node: 'unit:a', agent: 'max', ok: true }), l({ event: 'usage', node: 'unit:a', costUsd: 0.4, tokens: 0 }),
    l({ event: 'usage', node: 'unit-review:a', costUsd: 0, tokens: 500 }),
    l({ node: 'review', agent: 'codex', ok: true }), l({ event: 'usage', node: 'review', costUsd: 0, tokens: 9000 }),
    l({ node: 'review', agent: 'codex', ok: true }), l({ event: 'usage', node: 'review', costUsd: 0, tokens: 1000 }),
    l({ event: 'usage', node: 'walkthrough#2', costUsd: 0.05, tokens: 0 }),
    'garbage',
  ].join('\n')
  const s = stagesFromTrace(text)
  assert.deepEqual(s.cost, { plan: 0.1, tests: 0, build: 0.9, unitReview: 0, review: 0, docs: 0.05 })
  assert.deepEqual(s.tokens, { plan: 0, tests: 2000, build: 0, unitReview: 500, review: 10000, docs: 0 })
  assert.deepEqual([s.reviewRounds, s.buildAttempts, s.returns], [2, 2, 1])
})

test('bench: a run whose login had expired is read from its trace, so it is never scored as the harness failing', () => {
  const line = o => JSON.stringify(o)
  const expired = [
    line({ node: 'max-fallback', at: 'spec', account: 'max', to: null, kind: 'exit', reason: 'max failed at spec (exit 1): Failed to authenticate: OAuth session expired and could not be refreshed.' }),
    line({ node: '01-spec', event: 'error', error: 'max failed at spec (exit 1): Failed to authenticate: OAuth session expired and could not be refreshed.' }),
  ].join('\n')
  assert.match(B.signedOutIn(expired), /^max is signed out: .*OAuth session expired/)
  const ordinary = [line({ node: 'max-fallback', at: 'unit:core', account: 'max', kind: 'exit', reason: 'no JSON object' }), line({ node: 'unit:core', event: 'error', error: 'tests for the login form fail' }),
    line({ node: 'max-fallback', at: 'unit:auth', account: 'max', kind: 'exit', reason: 'max failed at unit:auth (exit 0): Done. Requests now get 401 Unauthorized; failed to authenticate users are sent to /login.' }), 'not json'].join('\n')
  assert.equal(B.signedOutIn(ordinary), null)
  assert.equal(B.signedOutIn(''), null)
})
