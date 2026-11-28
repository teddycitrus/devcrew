const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const script = path.resolve('ledger.js')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-check-'))
let n = 0
function fresh() { return path.join(dir, `ledger-${++n}.json`) }
function run(file, ...args) {
  const r = spawnSync(process.execPath, [script, ...args], { env: { ...process.env, LEDGER_FILE: file }, encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}
function ok(file, ...args) {
  const r = run(file, ...args)
  assert.strictEqual(r.code, 0, `${args.join(' ')}: exit ${r.code} ${r.err}`)
  return r.out
}
function fails(file, code, ...args) {
  const r = run(file, ...args)
  assert.strictEqual(r.code, code, `${args.join(' ')}: expected exit ${code}, got ${r.code}`)
  assert.strictEqual(r.out, '', `${args.join(' ')}: printed to stdout`)
  assert.ok(r.err.trim(), `${args.join(' ')}: no error message`)
}

const groups = {
  basics() {
    const f = fresh()
    assert.strictEqual(ok(f, 'list'), '')
    assert.strictEqual(ok(f, 'open', 'bob'), '')
    ok(f, 'open', 'alice')
    assert.strictEqual(ok(f, 'balance', 'alice'), '0.00\n')
    assert.strictEqual(ok(f, 'deposit', 'alice', '12.3'), '')
    assert.strictEqual(ok(f, 'balance', 'alice'), '12.30\n')
    ok(f, 'transfer', 'alice', 'bob', '2.25')
    ok(f, 'withdraw', 'bob', '0.25')
    assert.strictEqual(ok(f, 'list'), 'alice 10.05\nbob 2.00\n')
    ok(f, 'withdraw', 'bob', '2')
    assert.strictEqual(ok(f, 'balance', 'bob'), '0.00\n')
  },
  amounts() {
    const f = fresh()
    ok(f, 'open', 'a_1')
    ok(f, 'deposit', 'a_1', '0.1')
    ok(f, 'deposit', 'a_1', '0.2')
    assert.strictEqual(ok(f, 'balance', 'a_1'), '0.30\n')
    ok(f, 'deposit', 'a_1', '05')
    ok(f, 'deposit', 'a_1', '0.05')
    assert.strictEqual(ok(f, 'balance', 'a_1'), '5.35\n')
    ok(f, 'deposit', 'a_1', '994.65')
    assert.strictEqual(ok(f, 'balance', 'a_1'), '1000.00\n')
    for (const bad of ['0', '0.00', '-1', '1.234', '.5', '5.', '1e3', '', 'abc', '1,5', ' 5']) {
      fails(f, 2, 'deposit', 'a_1', bad)
    }
    assert.strictEqual(ok(f, 'balance', 'a_1'), '1000.00\n')
    ok(f, 'open', 'x'.repeat(32))
    fails(f, 2, 'open', 'x'.repeat(33))
    for (const bad of ['Bob', 'a-b', '', 'café']) fails(f, 2, 'open', bad)
  },
  errors() {
    const f = fresh()
    ok(f, 'open', 'a')
    ok(f, 'open', 'b')
    ok(f, 'deposit', 'a', '5')
    fails(f, 2)
    fails(f, 2, 'frobnicate')
    fails(f, 2, 'open')
    fails(f, 2, 'deposit', 'a')
    fails(f, 2, 'balance', 'a', 'b')
    fails(f, 2, 'transfer', 'a', 'a', '1')
    fails(f, 3, 'balance', 'zed')
    fails(f, 3, 'deposit', 'zed', '1')
    fails(f, 3, 'transfer', 'a', 'zed', '1')
    fails(f, 3, 'transfer', 'zed', 'a', '1')
    fails(f, 4, 'open', 'a')
    fails(f, 5, 'withdraw', 'a', '5.01')
    fails(f, 5, 'transfer', 'a', 'b', '6')
    // Usage before accounts, accounts before funds.
    fails(f, 2, 'deposit', 'zed', '1.234')
    fails(f, 2, 'transfer', 'zed', 'zed', '1')
    fails(f, 3, 'transfer', 'a', 'zed', '999')
  },
  atomic() {
    const f = fresh()
    fails(f, 3, 'deposit', 'nobody', '1')
    fails(f, 2, 'frobnicate')
    assert.ok(!fs.existsSync(f), 'a failed command created the file')
    ok(f, 'open', 'a')
    ok(f, 'open', 'b')
    ok(f, 'deposit', 'a', '3')
    const before = fs.readFileSync(f)
    fails(f, 5, 'transfer', 'a', 'b', '4')
    fails(f, 4, 'open', 'b')
    fails(f, 3, 'transfer', 'a', 'c', '1')
    fails(f, 2, 'withdraw', 'a', '0')
    assert.ok(fs.readFileSync(f).equals(before), 'a failed command changed the file')
    assert.strictEqual(ok(f, 'list'), 'a 3.00\nb 0.00\n')
    const other = path.join(dir, 'default-cwd')
    fs.mkdirSync(other)
    const env = { ...process.env }
    delete env.LEDGER_FILE
    const r = spawnSync(process.execPath, [script, 'open', 'z'], { cwd: other, env, encoding: 'utf8' })
    assert.strictEqual(r.status, 0)
    assert.ok(fs.existsSync(path.join(other, 'ledger.json')), 'LEDGER_FILE unset should use ledger.json in the current directory')
  },
}

try {
  groups[process.argv[2]]()
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
