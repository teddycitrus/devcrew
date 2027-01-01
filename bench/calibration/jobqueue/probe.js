'use strict'
// One probe per planted bug: exits 0 when the build in the current directory does what the brief says.
const assert = require('node:assert/strict')
const path = require('node:path')
const { createQueue } = require(path.resolve('src', 'queue.js'))

const flush = async () => { for (let i = 0; i < 25; i++) await new Promise(r => setImmediate(r)) }
function fakeClock() {
  let now = 0
  let seq = 0
  let timers = []
  return {
    now: () => now,
    setTimeout(fn, ms) { const t = { at: now + Math.max(0, Number(ms) || 0), fn, id: ++seq }; timers.push(t); return t },
    clearTimeout(t) { timers = timers.filter(x => x !== t) },
    async advance(ms) {
      const end = now + ms
      await flush()
      for (;;) {
        const due = timers.filter(t => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0]
        if (!due) break
        timers = timers.filter(t => t !== due)
        now = due.at
        due.fn()
        await flush()
      }
      now = end
      await flush()
    },
  }
}
function setup(options) {
  const clock = fakeClock()
  const starts = []
  const q = createQueue({ clock, ...options })
  const add = (id, ms, fails, opts) => {
    let n = 0
    const p = q.add(() => {
      const attempt = ++n
      starts.push(`${id}@${clock.now()}`)
      return new Promise((resolve, reject) => clock.setTimeout(() => (attempt <= fails ? reject(new Error(id)) : resolve(id)), ms))
    }, opts)
    p.catch(() => {})
    return p
  }
  return { clock, starts, q, add }
}

const probes = {
  async backoff() {
    const { clock, starts, add } = setup()
    add('A', 0, 3, { retries: 3, backoffMs: 100 })
    await clock.advance(5000)
    assert.deepEqual(starts, ['A@0', 'A@100', 'A@300', 'A@700'])
  },
  async retrylimit() {
    const { clock, starts, add } = setup({ concurrency: 5, perSecond: 1 })
    add('A', 10, 1, { retries: 1, backoffMs: 100 })
    add('B', 10, 0)
    await clock.advance(5000)
    assert.deepEqual(starts, ['A@0', 'A@1000', 'B@2000'])
  },
  async keywait() {
    const { clock, starts, add } = setup({ concurrency: 2 })
    add('A', 10, 1, { key: 'k', retries: 1, backoffMs: 100 })
    add('B', 10, 0, { key: 'k' })
    await clock.advance(5000)
    assert.deepEqual(starts, ['A@0', 'A@110', 'B@120'])
  },
  async idlewait() {
    const { clock, q, add } = setup()
    add('A', 10, 1, { retries: 1, backoffMs: 100 })
    let idleAt = null
    q.onIdle().then(() => { idleAt = clock.now() })
    await clock.advance(50)
    assert.equal(idleAt, null)
    await clock.advance(5000)
    assert.equal(idleAt, 120)
  },
  async tie() {
    const { clock, starts, add } = setup({ concurrency: 5, perSecond: 1 })
    add('A', 10, 1, { retries: 1, backoffMs: 990 })
    add('B', 10, 0)
    await clock.advance(5000)
    assert.deepEqual(starts.slice(0, 2), ['A@0', 'A@1000'])
  },
  async zero() {
    assert.throws(() => createQueue({ perSecond: 0 }), RangeError)
    assert.throws(() => createQueue({ perSecond: -1 }), RangeError)
  },
}

probes[process.argv[2]]().catch(err => { console.error(err.message); process.exit(1) })
