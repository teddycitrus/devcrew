'use strict'
const assert = require('node:assert/strict')
const path = require('node:path')
const { createQueue } = require(path.join(process.cwd(), 'src', 'queue.js'))

const flush = async () => { for (let i = 0; i < 25; i++) await new Promise(r => setImmediate(r)) }

// A clock that only moves when the test advances it, firing due timers in time order.
function fakeClock() {
  let now = 0
  let seq = 0
  const timers = new Map()
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = ++seq
      timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn, id })
      return id
    },
    clearTimeout(id) { timers.delete(id) },
    async advance(ms) {
      const end = now + ms
      await flush()
      for (;;) {
        let first = null
        for (const t of timers.values()) if (t.at <= end && (!first || t.at < first.at || (t.at === first.at && t.id < first.id))) first = t
        if (!first) break
        timers.delete(first.id)
        now = first.at
        first.fn()
        await flush()
      }
      now = end
      await flush()
    },
  }
}

// A job that records when each attempt starts, takes `ms` on the clock, and fails its first `fails` attempts.
function recorder(clock) {
  const starts = []
  const job = (id, ms, fails = 0, value = id) => {
    let attempt = 0
    return () => {
      attempt++
      const n = attempt
      starts.push(`${id}@${clock.now()}`)
      return new Promise((resolve, reject) => clock.setTimeout(() => (n <= fails ? reject(new Error(`${id} attempt ${n} failed`)) : resolve(value)), ms))
    }
  }
  return { starts, job }
}

const quiet = p => { p.catch(() => {}); return p }

async function basics() {
  const clock = fakeClock()
  const { starts, job } = recorder(clock)
  const q = createQueue({ concurrency: 2, clock })
  const a = q.add(job('A', 30))
  assert.deepEqual(starts, [], 'a job never starts inside add')
  const b = q.add(job('B', 10))
  const c = q.add(job('C', 10))
  await clock.advance(0)
  assert.deepEqual(starts, ['A@0', 'B@0'])
  assert.equal(q.running, 2)
  assert.equal(q.size, 1)
  await clock.advance(10)
  assert.deepEqual(starts, ['A@0', 'B@0', 'C@10'])
  await clock.advance(30)
  assert.deepEqual(await Promise.all([a, b, c]), ['A', 'B', 'C'])
  assert.equal(q.running, 0)
  assert.equal(q.size, 0)
  const bad = quiet(q.add(() => { throw new Error('boom') }))
  await assert.rejects(bad, /boom/)
  assert.equal(await q.add(() => 7), 7)
  assert.throws(() => createQueue({ concurrency: 0 }), RangeError)
  assert.throws(() => createQueue({ concurrency: 1.5 }), RangeError)
  assert.throws(() => q.add(null), TypeError)
}

async function retries() {
  {
    const clock = fakeClock()
    const { starts, job } = recorder(clock)
    const q = createQueue({ clock })
    const p = q.add(job('A', 10, 2, 'done'), { retries: 2, backoffMs: 100 })
    await clock.advance(1000)
    assert.equal(await p, 'done')
    assert.deepEqual(starts, ['A@0', 'A@110', 'A@320'], 'retry n waits backoffMs * 2^(n-1) after the failure')
  }
  {
    const clock = fakeClock()
    const { starts, job } = recorder(clock)
    const q = createQueue({ clock })
    const p = quiet(q.add(job('A', 10, 9), { retries: 1 }))
    await clock.advance(1000)
    await assert.rejects(p, /A attempt 2 failed/, 'the promise rejects with the last attempt\'s error')
    assert.deepEqual(starts, ['A@0', 'A@110'], 'backoffMs defaults to 100')
    const once = quiet(q.add(job('B', 10, 1)))
    await clock.advance(1000)
    await assert.rejects(once, /B attempt 1 failed/, 'retries default to 0')
  }
  {
    const clock = fakeClock()
    const { starts, job } = recorder(clock)
    const q = createQueue({ concurrency: 1, clock })
    const all = [q.add(job('A', 10, 1), { retries: 1, backoffMs: 100 }), q.add(job('B', 50)), q.add(job('C', 50)), q.add(job('D', 50))]
    await clock.advance(10)
    assert.equal(q.running, 1, 'a job waiting to retry does not hold its slot')
    await clock.advance(1000)
    await Promise.all(all)
    assert.deepEqual(starts, ['A@0', 'B@10', 'C@60', 'A@110', 'D@120'], 'a retry whose wait is over starts ahead of jobs that have not started')
  }
}

async function keys() {
  {
    const clock = fakeClock()
    const { starts, job } = recorder(clock)
    const q = createQueue({ concurrency: 3, clock })
    const all = [q.add(job('A', 30), { key: 'k' }), q.add(job('B', 10), { key: 'k' }), q.add(job('C', 10)), q.add(job('D', 10), { key: 'j' })]
    await clock.advance(100)
    await Promise.all(all)
    assert.deepEqual(starts, ['A@0', 'C@0', 'D@0', 'B@30'])
  }
  {
    const clock = fakeClock()
    const { starts, job } = recorder(clock)
    const q = createQueue({ concurrency: 2, clock })
    const all = [q.add(job('A', 50), { key: 'k' }), q.add(job('B', 10), { key: 'k' }), q.add(job('C', 10)), q.add(job('D', 10))]
    await clock.advance(100)
    await Promise.all(all)
    assert.deepEqual(starts, ['A@0', 'C@0', 'D@10', 'B@50'], 'a job held back by its key does not hold back later jobs')
  }
  {
    const clock = fakeClock()
    const { starts, job } = recorder(clock)
    const q = createQueue({ concurrency: 2, clock })
    const all = [q.add(job('A', 10, 1), { key: 'k', retries: 1, backoffMs: 100 }), q.add(job('B', 10), { key: 'k' })]
    await clock.advance(500)
    await Promise.all(all)
    assert.deepEqual(starts, ['A@0', 'A@110', 'B@120'], 'a key stays taken while its job waits to retry')
  }
  {
    const clock = fakeClock()
    const { starts, job } = recorder(clock)
    const q = createQueue({ concurrency: 2, clock })
    const a = quiet(q.add(job('A', 10, 5), { key: 'k' }))
    const b = q.add(job('B', 10), { key: 'k' })
    await clock.advance(100)
    await assert.rejects(a)
    assert.equal(await b, 'B')
    assert.deepEqual(starts, ['A@0', 'B@10'], 'a job that failed for good releases its key')
  }
}

async function rate() {
  {
    const clock = fakeClock()
    const { starts, job } = recorder(clock)
    const q = createQueue({ concurrency: 10, perSecond: 2, clock })
    const all = ['A', 'B', 'C', 'D', 'E'].map(id => q.add(job(id, 10)))
    await clock.advance(5000)
    await Promise.all(all)
    assert.deepEqual(starts, ['A@0', 'B@0', 'C@1000', 'D@1000', 'E@2000'], 'at most perSecond starts in any 1000 ms, each as early as the limit allows')
  }
  {
    const clock = fakeClock()
    const { starts, job } = recorder(clock)
    const q = createQueue({ concurrency: 5, perSecond: 1, clock })
    const all = [q.add(job('A', 10, 1), { retries: 1, backoffMs: 100 }), q.add(job('B', 10))]
    await clock.advance(5000)
    await Promise.all(all)
    assert.deepEqual(starts, ['A@0', 'A@1000', 'B@2000'], 'retries count toward the limit and still go first')
  }
  {
    const clock = fakeClock()
    const { starts, job } = recorder(clock)
    const q = createQueue({ concurrency: 1, perSecond: 3, clock })
    const all = ['A', 'B', 'C', 'D'].map(id => q.add(job(id, 400)))
    await clock.advance(5000)
    await Promise.all(all)
    assert.deepEqual(starts, ['A@0', 'B@400', 'C@800', 'D@1200'], 'a limit that is not reached changes nothing')
  }
  assert.throws(() => createQueue({ perSecond: 0 }), RangeError)
  assert.throws(() => createQueue({ perSecond: 2.5 }), RangeError)
}

async function idle() {
  {
    const clock = fakeClock()
    const q = createQueue({ clock })
    let done = false
    q.onIdle().then(() => { done = true })
    await clock.advance(0)
    assert.ok(done, 'an idle queue resolves onIdle at once')
  }
  {
    const clock = fakeClock()
    const { job } = recorder(clock)
    const q = createQueue({ concurrency: 2, clock })
    quiet(q.add(job('A', 10, 1), { retries: 1, backoffMs: 100 }))
    quiet(q.add(job('B', 10), { key: 'k' }))
    quiet(q.add(job('C', 20), { key: 'k' }))
    quiet(q.add(job('D', 10, 9)))
    const times = []
    q.onIdle().then(() => times.push(clock.now()))
    q.onIdle().then(() => times.push(clock.now()))
    await clock.advance(50)
    assert.deepEqual(times, [], 'not idle while a job waits to retry')
    await clock.advance(1000)
    assert.deepEqual(times, [120, 120], 'idle once the last retry settles, failures included')
    assert.equal(q.size, 0)
    assert.equal(q.running, 0)
  }
}

const GROUPS = { basics, retries, keys, rate, idle }
const group = process.argv[2]
GROUPS[group]().then(() => console.log(`${group}: ok`), e => { console.error(e && e.stack || e); process.exit(1) })
