const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const root = process.cwd()
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logsum-check-'))
let n = 0
const log = lines => {
  const f = path.join(dir, `a${++n}.log`)
  fs.writeFileSync(f, lines.join('\n') + '\n')
  return f
}
const L = (time, method, p, status, size, ip = '10.0.0.1') => `${ip} - - [${time}] "${method} ${p} HTTP/1.1" ${status} ${size}`
const LINES = [
  L('10/Oct/2026:13:00:00 +0000', 'GET', '/index.html', 200, 1000),
  L('10/Oct/2026:08:30:00 -0500', 'GET', '/index.html?ref=x', 200, 1000),
  L('10/Oct/2026:14:00:00 +0000', 'GET', '/about', 200, 500),
  L('10/Oct/2026:16:15:00 +0200', 'POST', '/api/save', 500, '-'),
  L('10/Oct/2026:14:30:00 +0000', 'GET', '/missing', 404, 120),
  L('10/Oct/2026:15:00:00 +0000', 'GET', '/about?lang=fr', 301, 0),
  'this is not a log line',
  '',
  L('11/Oct/2026:00:00:00 +0000', 'GET', '/api/save', 200, 42),
  L('10/Oct/2026:23:59:59 +0000', 'GET', '/b', 404, 7),
  L('10/Oct/2026:23:59:59 +0000', 'GET', '/a', 404, 7),
]
const main = log(LINES)
function cli(...args) {
  const r = spawnSync(process.execPath, [path.join(root, 'logsum.js'), ...args], { cwd: root, encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}
function ok(...args) {
  const r = cli(...args)
  assert.strictEqual(r.code, 0, `${args.join(' ')}: exit ${r.code} ${r.err}`)
  return r.out
}
function fails(...args) {
  const r = cli(...args)
  assert.strictEqual(r.code, 2, `${args.join(' ')}: expected exit 2, got ${r.code}`)
  assert.strictEqual(r.out, '', `${args.join(' ')}: printed to stdout`)
  assert.ok(r.err.startsWith('error:') && r.err.trim().split('\n').length === 1, `${args.join(' ')}: stderr ${JSON.stringify(r.err)}`)
}

const groups = {
  regression() {
    assert.strictEqual(ok(main), 'requests: 9\n2xx: 4\n3xx: 1\n4xx: 3\n5xx: 1\nbytes: 2676\nmalformed: 1\n')
    assert.strictEqual(ok(log(['junk', '  '])), 'requests: 0\nbytes: 0\nmalformed: 1\n')
    fails()
    fails(path.join(dir, 'nope.log'))
    const { parseLine } = require(path.join(root, 'src', 'parse.js'))
    assert.strictEqual(parseLine(LINES[1]).time.toISOString(), '2026-10-10T13:30:00.000Z')
    assert.strictEqual(parseLine(LINES[1]).path, '/index.html?ref=x')
  },
  top() {
    const out = ok(main, '--top', '3')
    assert.strictEqual(out, 'requests: 9\n2xx: 4\n3xx: 1\n4xx: 3\n5xx: 1\nbytes: 2676\nmalformed: 1\ntop paths:\n  /about 2\n  /api/save 2\n  /index.html 2\n')
    assert.strictEqual(ok(main, '--top', '100').split('top paths:\n')[1], '  /about 2\n  /api/save 2\n  /index.html 2\n  /a 1\n  /b 1\n  /missing 1\n')
    assert.strictEqual(ok(main, '--top', '1').split('top paths:\n')[1], '  /about 2\n')
    assert.strictEqual(ok(log(['x']), '--top', '5'), 'requests: 0\nbytes: 0\nmalformed: 1\ntop paths:\n')
  },
  filters() {
    // 13:00Z, 13:30Z (08:30-05:00), 14:00Z and 14:15Z (16:15+02:00) are kept; 14:30Z is the until bound.
    // The second case keeps 13:00Z <= t < 13:30Z (09:30-04:00), so the 13:30Z request is out.
    assert.strictEqual(ok(main, '--since', '2026-10-10T13:00:00Z', '--until', '2026-10-10T14:30:00Z'), 'requests: 4\n2xx: 3\n5xx: 1\nbytes: 2500\nmalformed: 1\n')
    assert.strictEqual(ok(main, '--until', '2026-10-10T09:30:00-04:00', '--since', '2026-10-10T15:00:00+02:00'), 'requests: 1\n2xx: 1\nbytes: 1000\nmalformed: 1\n')
    assert.strictEqual(ok(main, '--since', '2026-10-11T00:00:00Z'), 'requests: 1\n2xx: 1\nbytes: 42\nmalformed: 1\n')
    assert.strictEqual(ok(main, '--status', '4xx', '--top', '5'), 'requests: 3\n4xx: 3\nbytes: 134\nmalformed: 1\ntop paths:\n  /a 1\n  /b 1\n  /missing 1\n')
    assert.strictEqual(ok(main, '--status', '2xx', '--since', '2026-10-10T13:30:00Z', '--top', '2'), 'requests: 3\n2xx: 3\nbytes: 1542\nmalformed: 1\ntop paths:\n  /about 1\n  /api/save 1\n')
    assert.strictEqual(ok(main, '--status', '3xx'), 'requests: 1\n3xx: 1\nbytes: 0\nmalformed: 1\n')
  },
  errors() {
    for (const args of [
      ['--top'], ['--top', '0'], ['--top', '101'], ['--top', '2.5'], ['--top', 'x'], ['--top', '3', '--top', '4'],
      ['--status', '6xx'], ['--status', '200'], ['--status', '4XX'], ['--status'],
      ['--since', '2026-10-10'], ['--since', '2026-10-10T13:00:00'], ['--since', 'yesterday'], ['--until', '2026-13-10T13:00:00Z'],
      ['--since', '2026-10-10T14:00:00Z', '--until', '2026-10-10T14:00:00Z'], ['--since', '2026-10-10T15:00:00Z', '--until', '2026-10-10T14:00:00Z'],
      ['--verbose'], ['extra.log'],
    ]) fails(main, ...args)
    fails(path.join(dir, 'nope.log'), '--top', '3')
  },
}

const name = process.argv[2]
if (!groups[name]) { console.error(`unknown group ${name}`); process.exit(2) }
try {
  groups[name]()
  console.log(`${name}: ok`)
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
