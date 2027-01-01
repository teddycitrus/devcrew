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

// Records when each attempt starts. A job takes ms on the clock and fails its first `fails` attempts.
function recorder(options) {
  const clock = fakeClock()
  const q = createQueue({ clock, ...options })
  const starts = []
  const add = (id, ms, fails, opts) => {
    let n = 0
    const p = q.add(() => {
      const attempt = ++n
      starts.push(`${id}@${clock.now()}`)
      return new Promise((resolve, reject) => clock.setTimeout(() => (attempt <= fails ? reject(new Error(`${id} ${attempt}`)) : resolve(id)), ms))
    }, opts)
    p.catch(() => {})
    return p
  }
  return { clock, q, starts, add }
}

test('retry waits double, and the last error is the one reported', async () => {
  const { clock, starts, add } = recorder()
  const p = add('A', 0, 9, { retries: 3 })
  await clock.advance(5000)
  assert.deepEqual(starts, ['A@0', 'A@100', 'A@300', 'A@700'])
  await assert.rejects(p, /A 4/)
})

test('a waiting retry holds no slot, is not counted in size, and goes ahead of jobs that have not started', async () => {
  const { clock, q, starts, add } = recorder()
  add('A', 10, 1, { retries: 1, backoffMs: 100 }); add('B', 50, 0); add('C', 60, 0); add('D', 50, 0)
  await clock.advance(20)
  assert.deepEqual([q.running, q.size], [1, 2])
  await clock.advance(91)
  assert.deepEqual([q.running, q.size], [1, 2])
  await clock.advance(1000)
  assert.deepEqual(starts, ['A@0', 'B@10', 'C@60', 'A@120', 'D@130'])
})

test('a key stays taken through retries and their waits, and is free once its job fails for good', async () => {
  const { clock, starts, add } = recorder({ concurrency: 2 })
  add('A', 10, 9, { key: 'k', retries: 1 }); add('B', 10, 0, { key: 'k' }); add('C', 10, 0)
  await clock.advance(1000)
  assert.deepEqual(starts, ['A@0', 'C@0', 'A@110', 'B@120'])
})

test('retries count toward perSecond and still go first, even when both come due at once', async () => {
  const one = recorder({ concurrency: 5, perSecond: 1 })
  one.add('A', 10, 1, { retries: 1, backoffMs: 100 }); one.add('B', 10, 0)
  await one.clock.advance(5000)
  assert.deepEqual(one.starts, ['A@0', 'A@1000', 'B@2000'])
  const tie = recorder({ concurrency: 5, perSecond: 1 })
  tie.add('A', 10, 1, { retries: 1, backoffMs: 990 }); tie.add('B', 10, 0)
  await tie.clock.advance(5000)
  assert.deepEqual(tie.starts, ['A@0', 'A@1000', 'B@2000'])
  assert.throws(() => createQueue({ perSecond: 0 }), RangeError)
})

test('a timer that fires early neither loses a retry nor starts it early', async () => {
  let now = 0
  const clock = { now: () => now, setTimeout: (fn, ms) => { setImmediate(() => { now += Math.max(1, ms - 1); fn() }) }, clearTimeout() {} }
  const q = createQueue({ clock })
  const at = []
  assert.equal(await q.add(() => { at.push(now); if (at.length === 1) throw new Error('once'); return 'ok' }, { retries: 1 }), 'ok')
  assert.deepEqual(at, [0, 100])
})

test('a start is picked, checked against the limit and dated by one reading of the clock', async () => {
  for (const perSecond of [1, 2]) {
    const clock = fakeClock()
    // The clock moves on to 1000, when A's wait ends, at the second reading after B is added.
    let reads = -1
    let last = 0
    const now = () => (last = Math.max(clock.now(), reads >= 0 && ++reads > 1 ? 1000 : 0))
    const q = createQueue({ perSecond, clock: { ...clock, now } })
    const starts = []
    q.add(() => { starts.push('A'); if (starts.length === 1) throw new Error('once') }, { retries: 1, backoffMs: 1000 })
    await clock.advance(999)
    reads = 0
    q.add(() => starts.push(last < 1000 ? 'B before the wait ended' : 'B'))
    await tick()
    await clock.advance(5000)
    assert.deepEqual(starts, perSecond === 1 ? ['A', 'A', 'B'] : ['A', 'B before the wait ended', 'A'])
  }
})

test('the limit counts when attempts really start, even if code blocks after add', async () => {
  const clock = fakeClock()
  let skip = 0
  const q = createQueue({ concurrency: 5, perSecond: 1, clock: { ...clock, now: () => clock.now() + skip } })
  const at = []
  q.add(() => at.push(clock.now() + skip))
  skip = 1000
  q.add(() => at.push(clock.now() + skip))
  await clock.advance(5000)
  assert.deepEqual(at, [1000, 2000])
})

test('the counters and the order follow what has really started', async () => {
  const clock = fakeClock()
  const q = createQueue({ concurrency: 2, clock })
  const seen = []
  q.add(() => seen.push([q.size, q.running])); q.add(() => seen.push([q.size, q.running]))
  assert.deepEqual([q.size, q.running], [2, 0])
  await clock.advance(0)
  assert.deepEqual(seen, [[1, 1], [0, 2]])
})

test('onIdle resolves between batches, even when the next is added as the last job settles', async () => {
  const q = createQueue()
  let idle = false
  const first = q.add(() => 1)
  q.onIdle().then(() => { idle = true })
  await first
  let open
  q.add(() => new Promise(r => { open = r }))
  await tick()
  assert.equal(idle, true)
  open()
})

test('each wait is its own, even when another job finishing ends one before its timer fires', async () => {
  const { clock, starts, add } = recorder({ concurrency: 2 })
  add('B', 100, 0); add('A', 0, 9, { retries: 2, backoffMs: 100 })
  await clock.advance(1000)
  assert.deepEqual(starts.filter(s => s[0] === 'A'), ['A@0', 'A@100', 'A@300'])
})

test('onIdle waits for retries, failures included, and resolves at once when idle', async () => {
  const { clock, q, add } = recorder()
  await q.onIdle()
  add('A', 10, 9, { retries: 1, backoffMs: 100 })
  let at = null
  q.onIdle().then(() => { at = clock.now() })
  await clock.advance(50)
  assert.equal(at, null)
  await clock.advance(1000)
  assert.equal(at, 120)
})
