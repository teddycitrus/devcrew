'use strict'

// The real clock. Tests pass their own with the same three methods.
const realClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: id => clearTimeout(id),
}

function createQueue({ concurrency = 1, clock = realClock } = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new RangeError('concurrency must be a positive integer')
  const waiting = []
  let running = 0

  function next() {
    while (running < concurrency && waiting.length) {
      const job = waiting.shift()
      running++
      Promise.resolve()
        .then(() => job.fn())
        .then(job.resolve, job.reject)
        .finally(() => {
          running--
          next()
        })
    }
  }

  return {
    add(fn) {
      if (typeof fn !== 'function') throw new TypeError('add needs a function')
      return new Promise((resolve, reject) => {
        waiting.push({ fn, resolve, reject })
        next()
      })
    },
    get size() { return waiting.length },
    get running() { return running },
    clock,
  }
}

module.exports = { createQueue, realClock }
