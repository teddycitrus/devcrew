'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { createQueue } = require('../src/queue')

const tick = () => new Promise(r => setImmediate(r))

test('runs at most concurrency jobs, in the order they were added', async () => {
  const q = createQueue({ concurrency: 2 })
  const started = []
  const gates = []
  const job = id => () => new Promise(r => { started.push(id); gates.push(r) })
  const done = [1, 2, 3].map(id => q.add(job(id)))
  await tick()
  assert.deepEqual(started, [1, 2])
  assert.equal(q.running, 2)
  assert.equal(q.size, 1)
  gates[0]('a')
  await tick()
  assert.deepEqual(started, [1, 2, 3])
  gates[1]('b'); gates[2]('c')
  assert.deepEqual(await Promise.all(done), ['a', 'b', 'c'])
})

test('a failing job rejects its promise and the queue goes on', async () => {
  const q = createQueue()
  const bad = q.add(() => { throw new Error('boom') })
  const good = q.add(async () => 42)
  await assert.rejects(bad, /boom/)
  assert.equal(await good, 42)
})

test('bad arguments throw', () => {
  assert.throws(() => createQueue({ concurrency: 0 }), RangeError)
  assert.throws(() => createQueue().add('nope'), TypeError)
})
