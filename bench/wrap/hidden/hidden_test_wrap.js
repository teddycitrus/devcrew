const assert = require('assert')
const path = require('path')
const { wrap } = require(path.resolve('wrap.js'))

const groups = {
  fill() {
    assert.strictEqual(wrap('the quick brown fox jumps over the lazy dog', 10), 'the quick\nbrown fox\njumps over\nthe lazy\ndog')
    assert.strictEqual(wrap('aaa bbb ccc', 7), 'aaa bbb\nccc')
    assert.strictEqual(wrap('aaa bbb ccc', 11), 'aaa bbb ccc')
    assert.strictEqual(wrap('  one\ttwo  \n three  ', 80), 'one two three')
    assert.strictEqual(wrap('a b c d', 1), 'a\nb\nc\nd')
  },
  long() {
    assert.strictEqual(wrap('abcdefghij', 4), 'abcd\nefgh\nij')
    assert.strictEqual(wrap('ab abcdefgh x', 5), 'ab\nabcde\nfgh x')
    assert.strictEqual(wrap('abcdefgh xyz', 4), 'abcd\nefgh\nxyz')
    assert.strictEqual(wrap('xy abcdefghij', 5), 'xy\nabcde\nfghij')
    assert.strictEqual(wrap('abcde', 5), 'abcde')
  },
  paragraphs() {
    assert.strictEqual(wrap('one two\nthree\n\n\n  \nfour five six', 9), 'one two\nthree\n\nfour five\nsix')
    assert.strictEqual(wrap('\n\n first \r\n second\r\n\r\n third \n\n', 20), 'first second\n\nthird')
    assert.strictEqual(wrap('a\n \t \nb', 5), 'a\n\nb')
    assert.strictEqual(wrap('', 5), '')
    assert.strictEqual(wrap(' \n\t\n ', 5), '')
  },
  errors() {
    for (const w of [0, -1, 2.5, NaN, Infinity, '5', undefined, null]) {
      assert.throws(() => wrap('a b', w), RangeError, `width ${String(w)}`)
    }
    for (const t of [undefined, null, 5, ['a']]) {
      assert.throws(() => wrap(t, 5), TypeError, `text ${String(t)}`)
    }
  },
}

groups[process.argv[2]]()
