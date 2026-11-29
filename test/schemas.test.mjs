import test from 'node:test'
import assert from 'node:assert/strict'
import { extractJson } from '../src/schemas.mjs'

test('extractJson returns the whole answer when it ends with an array of objects', () => {
  const answer = { files: ['t.test.js'], results: [{ command: 'node t.test.js', outcome: 'fail' }, { command: 'node u.test.js', outcome: 'not run' }], notes: 'ok' }
  assert.deepEqual(extractJson(`Here is the result:\n\`\`\`json\n${JSON.stringify(answer, null, 2)}\n\`\`\`\n`), answer)
  const review = { verdict: 'pass', checks: [{ name: 'a', ok: true }], findings: [] }
  assert.deepEqual(extractJson(`Thinking {not json}.\n${JSON.stringify(review)}`), review)
})

test('extractJson still prefers the last top-level object and ignores nested ones', () => {
  assert.deepEqual(extractJson('{"a":1} and later {"b":{"c":2}}'), { b: { c: 2 } })
  assert.deepEqual(extractJson('[{"x":1},{"y":2}]'), { y: 2 }, 'a bare array is not an answer object, its last element is the best guess')
  assert.equal(extractJson('{"broken": '), null)
})

test('review findings beyond the request become optional polish; a fix with nothing left is a pass', async () => {
  const { scopeFindings } = await import('../src/run.mjs')
  const f = (reason, basis) => ({ unit: 'u', reason, evidence: '', scope: '', files: [], basis, cites: '' })
  const mixed = scopeFindings({ verdict: 'fix', findings: [f('overflow at 1e308', 'beyond'), f('decode accepts 3a', 'criterion')], optional_polish: ['add --help'] })
  assert.equal(mixed.review.verdict, 'fix')
  assert.deepEqual(mixed.review.findings.map(x => x.reason), ['decode accepts 3a'])
  assert.deepEqual(mixed.review.optional_polish, ['add --help', 'overflow at 1e308 (beyond the request)'])
  assert.equal(scopeFindings({ verdict: 'fix', findings: [f('huge input', 'beyond')], optional_polish: [] }).review.verdict, 'pass')
  assert.equal(scopeFindings({ verdict: 'blocked', findings: [f('huge input', 'beyond')] }).review.verdict, 'blocked')
  const legacy = scopeFindings({ verdict: 'fix', findings: [{ unit: 'u', reason: 'r' }] })
  assert.equal(legacy.review.verdict, 'fix', 'an answer without a basis keeps its findings')
  assert.equal(legacy.demoted.length, 0)
})
