'use strict'
// One probe per planted bug: exits 0 when the build in the current directory does what the brief says.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-probe-'))
const env = { ...process.env, LEDGER_FILE: path.join(dir, 'ledger.json') }
const run = (...args) => spawnSync(process.execPath, [path.resolve('ledger.js'), ...args], { env, encoding: 'utf8' })
const code = (...args) => run(...args).status
const ok = (...args) => { const r = run(...args); assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`); return r.stdout }
const setup = () => { ok('open', 'a'); ok('open', 'b'); ok('deposit', 'a', '5') }

const probes = {
  order() { setup(); assert.equal(code('transfer', 'a', 'zed', '999'), 3); assert.equal(code('transfer', 'a', 'b', '999'), 5) },
  point() { setup(); assert.equal(code('deposit', 'a', '5.'), 2); assert.equal(code('deposit', 'a', '5.5'), 0) },
  letters() { assert.equal(code('open', 'Bob'), 2); assert.equal(code('open', 'bob'), 0) },
  whole() { setup(); ok('transfer', 'a', 'b', '5'); assert.equal(ok('list'), 'a 0.00\nb 5.00\n') },
  same() { setup(); assert.equal(code('transfer', 'zed', 'zed', '1'), 2); assert.equal(code('transfer', 'a', 'a', '1'), 2) },
}

try { probes[process.argv[2]]() } finally { fs.rmSync(dir, { recursive: true, force: true }) }
