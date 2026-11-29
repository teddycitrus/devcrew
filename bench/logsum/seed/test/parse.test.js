const test = require('node:test')
const assert = require('node:assert/strict')
const { parseLine } = require('../src/parse')
const { summarize, format } = require('../src/summary')

test('parses a line and converts its time to UTC', () => {
  const e = parseLine('10.0.0.1 - - [10/Oct/2026:13:55:36 -0700] "GET /a.html HTTP/1.1" 200 2326')
  assert.equal(e.time.toISOString(), '2026-10-10T20:55:36.000Z')
  assert.deepEqual([e.ip, e.method, e.path, e.status, e.bytes], ['10.0.0.1', 'GET', '/a.html', 200, 2326])
  assert.equal(parseLine('garbage'), null)
})

test('summarizes by status class', () => {
  const s = summarize([{ status: 200, bytes: 5 }, { status: 404, bytes: 0 }, { status: 201, bytes: 1 }])
  assert.equal(format(s, 1), 'requests: 3\n2xx: 2\n4xx: 1\nbytes: 6\nmalformed: 1\n')
})
