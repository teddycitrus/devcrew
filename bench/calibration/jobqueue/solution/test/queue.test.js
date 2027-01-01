'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { createQueue } = require('../src/queue')

const tick = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)) }

// A clock that moves only when a test advances it.
function fakeClock() {
  let now = 0
  let timers = []
  return {
    now: () => now,
    setTimeout(fn, ms) { const t = { at: now + ms, fn }; timers.push(t); return t },
    clearTimeout(t) { timers = timers.filter(x => x !== t) },
    async advance(ms) {
      const end = now + ms
      await tick()
      for (;;) {
        const due = timers.filter(t => t.at <= end).sort((a, b) => a.at - b.at)[0]
        if (!due) break
        timers = timers.filter(t => t !== due)
        now = due.at
        due.fn()
        await tick()
      }
      now = end
    },
  }
}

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
  assert.throws(() => createQueue({ perSecond: 1.5 }), RangeError)
  assert.throws(() => createQueue().add('nope'), TypeError)
})

test('a failed job tries again after its backoff', async () => {
  const clock = fakeClock()
  const q = createQueue({ clock })
  const at = []
  const p = q.add(() => { at.push(clock.now()); if (at.length < 3) throw new Error('not yet'); return 'ok' }, { retries: 2, backoffMs: 50 })
  await clock.advance(1000)
  assert.equal(await p, 'ok')
  assert.deepEqual(at, [0, 50, 150])
})

test('jobs with one key run one at a time', async () => {
  const q = createQueue({ concurrency: 3 })
  const started = []
  const gates = {}
  const job = id => () => new Promise(r => { started.push(id); gates[id] = r })
  q.add(job('a'), { key: 'k' }); q.add(job('b'), { key: 'k' }); q.add(job('c'))
  await tick()
  assert.deepEqual(started, ['a', 'c'])
  gates.a()
  await tick()
  assert.deepEqual(started, ['a', 'c', 'b'])
  gates.b(); gates.c()
  await q.onIdle()
  assert.equal(q.running, 0)
})

test('perSecond spreads starts out', async () => {
  const clock = fakeClock()
  const q = createQueue({ concurrency: 5, perSecond: 2, clock })
  const at = []
  for (let i = 0; i < 4; i++) q.add(() => at.push(clock.now()))
  await clock.advance(3000)
  assert.deepEqual(at, [0, 0, 1000, 1000])
})
