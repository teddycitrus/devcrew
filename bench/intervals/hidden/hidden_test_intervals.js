const assert = require('assert')
const path = require('path')
const { merge } = require(path.resolve('intervals.js'))

const groups = {
  merge() {
    assert.deepStrictEqual(merge([[1, 3], [2, 6], [8, 10], [15, 18]]), [[1, 6], [8, 10], [15, 18]])
    assert.deepStrictEqual(merge([[5, 7], [1, 3], [3, 4]]), [[1, 4], [5, 7]])
    assert.deepStrictEqual(merge([[1, 10], [2, 3], [4, 5]]), [[1, 10]])
    assert.deepStrictEqual(merge([[2, 2]]), [[2, 2]])
    assert.deepStrictEqual(merge([]), [])
  },
  purity() {
    const input = [[4, 6], [1, 5]]
    const copy = JSON.parse(JSON.stringify(input))
    const out = merge(input)
    assert.deepStrictEqual(input, copy)
    assert.notStrictEqual(out, input)
    out[0][0] = 99
    assert.deepStrictEqual(input, copy)
  },
  errors() {
    assert.throws(() => merge([[3, 1]]), RangeError)
    assert.throws(() => merge([[1.5, 2]]), RangeError)
    assert.throws(() => merge([[1]]), RangeError)
    assert.throws(() => merge([['a', 'b']]), RangeError)
  },
}

groups[process.argv[2]]()
