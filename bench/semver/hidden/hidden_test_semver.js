const assert = require('assert')
const path = require('path')
const { compare } = require(path.resolve('semver.js'))

const groups = {
  order() {
    const sorted = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.9.0', '1.10.0', '2.0.0']
    for (let i = 0; i < sorted.length - 1; i++) {
      assert.strictEqual(compare(sorted[i], sorted[i + 1]), -1, `${sorted[i]} < ${sorted[i + 1]}`)
      assert.strictEqual(compare(sorted[i + 1], sorted[i]), 1, `${sorted[i + 1]} > ${sorted[i]}`)
    }
    assert.strictEqual(compare('3.4.5', '3.4.5'), 0)
    assert.strictEqual(compare('1.0.0-rc.1', '1.0.0-rc.1'), 0)
  },
  invalid() {
    for (const bad of ['1.0', '1.0.0.0', '01.0.0', '1.02.0', 'a.b.c', '', '1.0.0-', '1.0.0-01']) {
      assert.throws(() => compare(bad, '1.0.0'), TypeError, bad)
    }
  },
}

groups[process.argv[2]]()
