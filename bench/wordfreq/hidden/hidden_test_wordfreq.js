const assert = require('assert')
const { execFileSync } = require('child_process')
const path = require('path')
const { topWords } = require(path.resolve('wordfreq.js'))

const groups = {
  ranking() {
    assert.deepStrictEqual(topWords('the cat and the hat and the bat', 2), [['the', 3], ['and', 2]])
    assert.deepStrictEqual(topWords('b a c b a c', 3), [['a', 2], ['b', 2], ['c', 2]])
    assert.deepStrictEqual(topWords('Dog dog DOG cat', 1), [['dog', 3]])
  },
  edges() {
    assert.deepStrictEqual(topWords("it's 42 o'clock", 10), [['clock', 1], ['it', 1], ['o', 1], ['s', 1]])
    assert.deepStrictEqual(topWords('one two', 0), [])
    assert.deepStrictEqual(topWords('', 3), [])
    assert.throws(() => topWords('a', -1), RangeError)
    assert.throws(() => topWords('a', 1.5), RangeError)
  },
  cli() {
    const out = execFileSync(process.execPath, ['wordfreq.js', '2'], { input: 'x y x z y x', encoding: 'utf8' })
    assert.deepStrictEqual(out.trim().split(/\r?\n/), ['x 3', 'y 2'])
  },
}

groups[process.argv[2]]()
