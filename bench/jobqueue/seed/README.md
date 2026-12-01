# jobqueue

A small in-process queue for async jobs. Node 18 or later, no dependencies.

```js
const { createQueue } = require('./src/queue')

const q = createQueue({ concurrency: 2 })
const result = await q.add(async () => fetchSomething())
```

## createQueue(options)

| Option | Default | Meaning |
|---|---|---|
| `concurrency` | 1 | Most jobs running at once. A positive integer, or `createQueue` throws a `RangeError`. |
| `clock` | the real clock | An object with `now()`, `setTimeout(fn, ms)` and `clearTimeout(id)`. Tests pass a fake one; the queue must use it for every time it reads or waits on. |

## queue.add(fn)

Queues `fn`, a function that returns a value or a promise, and returns a promise for its result. A job that throws or rejects rejects the promise with that error. Jobs start in the order they were added, as soon as fewer than `concurrency` are running. A job never starts synchronously inside `add`. `add` throws a `TypeError` when `fn` is not a function.

## queue.size, queue.running

The number of jobs waiting to start and the number running.

Run the tests with `npm test`.
