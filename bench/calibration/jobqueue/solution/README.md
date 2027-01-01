# jobqueue

A small in-process queue for async jobs. Node 18 or later, no dependencies.

```js
const { createQueue } = require('./src/queue')

const q = createQueue({ concurrency: 2, perSecond: 10 })
const result = await q.add(async () => fetchSomething(), { retries: 3, backoffMs: 200, key: 'user-7' })
await q.onIdle()
```

## createQueue(options)

| Option | Default | Meaning |
|---|---|---|
| `concurrency` | 1 | Most jobs running at once. A positive integer, or `createQueue` throws a `RangeError`. |
| `perSecond` | no limit | Most attempts, retries included, that start in any 1000 ms of the clock. A positive integer when given, or `createQueue` throws a `RangeError`. |
| `clock` | the real clock | An object with `now()`, `setTimeout(fn, ms)` and `clearTimeout(id)`. Tests pass a fake one; the queue must use it for every time it reads or waits on. |

## queue.add(fn, options)

Queues `fn`, a function that returns a value or a promise, and returns a promise for its result. Whenever fewer than `concurrency` are running and `perSecond` allows another start, the next job is a retry whose wait is over or, with none, the earliest added job that its `key` does not hold back. A job never starts synchronously inside `add`. `add` throws a `TypeError` when `fn` is not a function.

| Option | Default | Meaning |
|---|---|---|
| `retries` | 0 | How many more times to try a job that throws or rejects. |
| `backoffMs` | 100 | Retry `n` waits `backoffMs * 2^(n-1)` ms after the failure. |
| `key` | none | Jobs with the same key never overlap, and each waits for the one added before it to settle for good, retries and their waits included. |

A job waiting to retry holds no concurrency slot. Once its wait is over it starts ahead of every job that has not started yet. The promise settles with the value of the first attempt that succeeds, or the error of the last one. A job held back by its key does not hold back later jobs.

## queue.onIdle()

A promise that resolves once no job is waiting to start, running or waiting to retry, or right away when the queue is already idle. A job that failed for good counts as settled.

## queue.size, queue.running

The number of jobs and retries waiting to start (not those still in a retry wait), and the number of attempts in progress.

Run the tests with `npm test`.
