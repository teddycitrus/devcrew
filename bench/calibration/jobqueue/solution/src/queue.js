'use strict'

// The real clock. Tests pass their own with the same three methods.
const realClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: id => clearTimeout(id),
}

const WINDOW_MS = 1000

function createQueue({ concurrency = 1, clock = realClock, perSecond } = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new RangeError('concurrency must be a positive integer')
  if (perSecond !== undefined && (!Number.isInteger(perSecond) || perSecond < 1)) throw new RangeError('perSecond must be a positive integer')
  // Jobs that have not started, in the order they were added; waits of failed jobs, as { job, until }; and
  // retries whose wait is over.
  const waiting = []
  const delayed = []
  const retries = []
  // For each key, its jobs that have not settled, oldest first. Only the oldest may start.
  const keys = new Map()
  // When the latest perSecond attempts started.
  const starts = []
  let running = 0
  let unsettled = 0
  let scheduled = false
  let limitTimer = null
  let idle = []

  const mayStart = job => job.key === undefined || keys.get(job.key)[0] === job
  const isIdle = () => unsettled === 0

  // Jobs start from a microtask, never inside add.
  function schedule() {
    if (scheduled) return
    scheduled = true
    Promise.resolve().then(() => { scheduled = false; pump() })
  }

  function pump() {
    startJobs()
    checkIdle()
  }

  function checkIdle() {
    if (!isIdle()) return
    const callers = idle
    idle = []
    for (const resolve of callers) resolve()
  }

  function startJobs() {
    while (running < concurrency) {
      // One reading of the clock picks the job, checks the limit and dates the start. With more, a retry could
      // come due in between and be overtaken.
      const now = clock.now()
      const found = candidate(now)
      if (!found) return
      const wait = limitWait(now)
      if (wait > 0) {
        if (limitTimer === null) limitTimer = clock.setTimeout(() => { limitTimer = null; pump() }, wait)
        return
      }
      attempt(found.list.splice(found.index, 1)[0], now)
    }
  }

  // The next job to start: a retry whose wait is over, or the oldest job its key does not hold back.
  function candidate(now) {
    takeDue(now)
    if (retries.length) return { list: retries, index: 0 }
    const index = waiting.findIndex(mayStart)
    return index === -1 ? null : { list: waiting, index }
  }

  // Moves retries whose wait is over to the ready list. Another timer due at the same moment may fire
  // first, and the retry still goes ahead of jobs that have not started.
  function takeDue(now = clock.now()) {
    for (let i = 0; i < delayed.length;) {
      if (delayed[i].until <= now) retries.push(delayed.splice(i, 1)[0].job)
      else i++
    }
  }

  // Milliseconds until the rate limit lets another attempt start.
  function limitWait(now) {
    if (perSecond === undefined || starts.length < perSecond) return 0
    return Math.max(0, starts[0] + WINDOW_MS - now)
  }

  function attempt(job, now) {
    running++
    if (perSecond !== undefined) {
      starts.push(now)
      if (starts.length > perSecond) starts.shift()
    }
    let result
    try {
      result = job.fn()
    } catch (error) {
      failed(job, error)
      return
    }
    Promise.resolve(result).then(value => finish(job, () => job.resolve(value)), error => failed(job, error))
  }

  function failed(job, error) {
    if (job.retried >= job.retries) {
      finish(job, () => job.reject(error))
      return
    }
    job.retried++
    running--
    const until = clock.now() + job.backoffMs * 2 ** (job.retried - 1)
    delayed.push({ job, until })
    wake(until)
    schedule()
  }

  // Looks for due retries at a time on the clock. A real timer can fire a moment early, so it checks.
  function wake(at) {
    clock.setTimeout(() => {
      if (clock.now() < at) return wake(at)
      takeDue()
      pump()
    }, at - clock.now())
  }

  function finish(job, settle) {
    running--
    unsettled--
    release(job)
    settle()
    // At once: a caller that awaited this job may add another before the next pump.
    checkIdle()
    schedule()
  }

  function release(job) {
    if (job.key === undefined) return
    const list = keys.get(job.key)
    list.splice(list.indexOf(job), 1)
    if (!list.length) keys.delete(job.key)
  }

  return {
    add(fn, { retries: allowed = 0, backoffMs = 100, key } = {}) {
      if (typeof fn !== 'function') throw new TypeError('add needs a function')
      return new Promise((resolve, reject) => {
        const job = { fn, resolve, reject, retries: allowed, retried: 0, backoffMs, key }
        unsettled++
        if (key !== undefined) {
          if (!keys.has(key)) keys.set(key, [])
          keys.get(key).push(job)
        }
        waiting.push(job)
        schedule()
      })
    },
    onIdle() {
      if (isIdle()) return Promise.resolve()
      return new Promise(resolve => idle.push(resolve))
    },
    get size() { takeDue(); return waiting.length + retries.length },
    get running() { return running },
    clock,
  }
}

module.exports = { createQueue, realClock }
