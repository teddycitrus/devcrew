'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

function ledger() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-')), 'ledger.json')
  return (...args) => {
    const r = spawnSync(process.execPath, [path.join(__dirname, 'ledger.js'), ...args], { env: { ...process.env, LEDGER_FILE: file }, encoding: 'utf8' })
    return [r.status, r.stdout]
  }
}

test('accounts, deposits, withdrawals and transfers', () => {
  const run = ledger()
  assert.deepEqual(run('open', 'bob'), [0, ''])
  assert.deepEqual(run('open', 'alice'), [0, ''])
  assert.deepEqual(run('deposit', 'alice', '12.30'), [0, ''])
  assert.deepEqual(run('transfer', 'alice', 'bob', '2.25'), [0, ''])
  assert.deepEqual(run('withdraw', 'bob', '0.25'), [0, ''])
  assert.deepEqual(run('balance', 'alice'), [0, '10.05\n'])
  assert.deepEqual(run('list'), [0, 'alice 10.05\nbob 2.00\n'])
})

test('error codes', () => {
  const run = ledger()
  run('open', 'a')
  assert.equal(run()[0], 2)
  assert.equal(run('deposit', 'a', '1.234')[0], 2)
  assert.equal(run('deposit', 'zed', '1')[0], 3)
  assert.equal(run('open', 'a')[0], 4)
  assert.equal(run('withdraw', 'a', '5')[0], 5)
})
