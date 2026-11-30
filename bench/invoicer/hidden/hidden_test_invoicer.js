const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const root = process.cwd()
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoicer-check-'))
let n = 0
function file(data, where = dir) {
  const f = path.join(where, `f${++n}.json`)
  fs.writeFileSync(f, typeof data === 'string' ? data : JSON.stringify(data))
  return f
}
const invoice = (lines, extra = {}) => ({ number: 'INV-1', customer: 'Acme', date: '2026-03-01', lines, ...extra })
const line = (desc, qty, unitCents, taxPercent = '0') => ({ desc, qty, unitCents, taxPercent })
function cli(...args) {
  const r = spawnSync(process.execPath, [path.join(root, 'src', 'cli.js'), ...args], { cwd: root, encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}
function ok(...args) {
  const r = cli(...args)
  assert.strictEqual(r.code, 0, `${args.join(' ')}: exit ${r.code} ${r.err}`)
  return r.out
}
function fails(code, ...args) {
  const r = cli(...args)
  assert.strictEqual(r.code, code, `${args.join(' ')}: expected exit ${code}, got ${r.code} (${r.err.trim()})`)
  assert.strictEqual(r.out, '', `${args.join(' ')}: printed to stdout`)
  assert.ok(r.err.startsWith('error:'), `${args.join(' ')}: stderr should start with error:`)
}
const lib = name => require(path.join(root, 'src', `${name}.js`))
function reportDir(invoices) {
  const d = fs.mkdtempSync(path.join(dir, 'r-'))
  for (const inv of invoices) file(inv, d)
  return d
}

const groups = {
  basics() {
    const f = file(invoice([line('Widget', 2, 1000, '10'), line('Bolt', 3, 199, '0')]))
    assert.strictEqual(ok('invoice', f), 'INV-1 Acme 2026-03-01\n2 x Widget @ 10.00 = 20.00\n3 x Bolt @ 1.99 = 5.97\nSubtotal: 25.97\nTax: 2.00\nTotal: 27.97\n')
    assert.strictEqual(ok('csv', f), 'desc,qty,unit,amount,discount,tax\nWidget,2,10.00,20.00,0.00,2.00\nBolt,3,1.99,5.97,0.00,0.00\n')
    const { formatCents } = lib('money')
    assert.strictEqual(formatCents(1234), '12.34')
    assert.strictEqual(formatCents(0), '0.00')
    assert.strictEqual(formatCents(-1234), '-12.34')
    fails(2)
    fails(2, 'print', f)
    fails(2, 'invoice')
    fails(3, 'invoice', path.join(dir, 'missing.json'))
    fails(3, 'invoice', file(invoice([line('Widget', 0, 100)])))
    const d = reportDir([invoice([line('a', 1, 500)], { customer: 'Bolt' }), invoice([line('b', 1, 900)])])
    assert.strictEqual(ok('report', d), 'Acme\t1\t9.00\nBolt\t1\t5.00\n')
    fails(2, 'report', d, '--since', '2026-01-01')
    fails(2, 'report', d, '--from', '2026-01-01', '--from', '2026-02-01')
    fails(2, 'report', d, '--to', '01/02/2026')
  },

  arithmetic() {
    // The README's own example: tax on the discounted amount (22.50 x 13% = 2.925, rounds to 2.93).
    const readme = file(invoice([line('Widget', 2, 1250, '13')], { number: 'INV-7', discountPercent: 10 }))
    assert.strictEqual(ok('invoice', readme), 'INV-7 Acme 2026-03-01\n2 x Widget @ 12.50 = 25.00\nSubtotal: 25.00\nDiscount: -2.50\nTax: 2.93\nTotal: 25.43\n')
    const { computeInvoice } = lib('invoice')
    const { roundHalfAway, formatCents } = lib('money')
    // Halves round away from zero, negative ones too.
    assert.strictEqual(roundHalfAway(2.5), 3)
    assert.strictEqual(roundHalfAway(-2.5), -3)
    assert.strictEqual(roundHalfAway(-2.4), -2)
    assert.strictEqual(roundHalfAway(-0.5), -1)
    // A credit line: -1 x 0.25 with 10% off is a discount of -2.5 cents, so -3; tax 10% of -22 is -2.2, so -2.
    const credit = computeInvoice(invoice([line('Return', -1, 25, '10')], { discountPercent: 10 }))
    assert.strictEqual(credit.lines[0].discountCents, -3)
    assert.strictEqual(credit.lines[0].taxCents, -2)
    assert.strictEqual(credit.totalCents, -24)
    // 15% off then 8.25% tax: 1,000 less 150 is 850, tax 70.125, so 70; 3,880 less 582 is 3,298, tax 272.085, so 272.
    const mixed = computeInvoice(invoice([line('A', 4, 250, '8.25'), line('B', 2, 1940, '8.25')], { discountPercent: 15 }))
    assert.deepStrictEqual(mixed.lines.map(l => [l.discountCents, l.taxCents]), [[150, 70], [582, 272]])
    assert.strictEqual(mixed.totalCents, 1000 + 3880 - 732 + 342)
    // Small negative amounts keep their sign.
    assert.strictEqual(formatCents(-5), '-0.05')
    assert.strictEqual(formatCents(-99), '-0.99')
    assert.strictEqual(formatCents(-100), '-1.00')
    const refund = file(invoice([line('Refund', -1, 5)]))
    assert.strictEqual(ok('invoice', refund), 'INV-1 Acme 2026-03-01\n-1 x Refund @ 0.05 = -0.05\nSubtotal: -0.05\nTax: 0.00\nTotal: -0.05\n')
    // A credit invoice's discount is negative, so its Discount line shows a positive amount.
    const back = file(invoice([line('Return', -2, 1000)], { discountPercent: 10 }))
    assert.strictEqual(ok('invoice', back), 'INV-1 Acme 2026-03-01\n-2 x Return @ 10.00 = -20.00\nSubtotal: -20.00\nDiscount: 2.00\nTax: 0.00\nTotal: -18.00\n')
  },

  report() {
    const inv = (customer, date, cents) => invoice([line('x', 1, cents)], { customer, date, number: `${customer}-${date}` })
    const d = reportDir([
      inv('Cora', '2026-03-01', 700), inv('Bolt', '2026-03-05', 1000), inv('Acme', '2026-03-10', 400),
      inv('Acme', '2026-03-31', 600), inv('Dune', '2026-04-01', 1000), inv('Ezra', '2026-02-28', 50),
    ])
    // Equal totals (Acme, Bolt and Dune at 10.00) sort by name.
    assert.strictEqual(ok('report', d), 'Acme\t2\t10.00\nBolt\t1\t10.00\nDune\t1\t10.00\nCora\t1\t7.00\nEzra\t1\t0.50\n')
    // Both ends are included.
    assert.strictEqual(ok('report', d, '--from', '2026-03-01', '--to', '2026-03-31'), 'Acme\t2\t10.00\nBolt\t1\t10.00\nCora\t1\t7.00\n')
    assert.strictEqual(ok('report', d, '--to', '2026-03-10', '--from', '2026-03-10'), 'Acme\t1\t4.00\n')
    assert.strictEqual(ok('report', d, '--to', '2026-02-28'), 'Ezra\t1\t0.50\n')
    const { summarize } = lib('report')
    const rows = summarize([inv('Zed', '2026-01-01', 300), inv('Amy', '2026-01-01', 300), inv('Max', '2026-01-02', 300)], { to: '2026-01-02' })
    assert.deepStrictEqual(rows.map(r => r.customer), ['Amy', 'Max', 'Zed'])
  },

  csv() {
    const { toCsv } = lib('csv')
    assert.strictEqual(toCsv([['Box "large", red', 'plain']]), '"Box ""large"", red",plain\n')
    assert.strictEqual(toCsv([['say "hi"']]), '"say ""hi"""\n')
    assert.strictEqual(toCsv([['two\nlines', 'x']]), '"two\nlines",x\n')
    assert.strictEqual(toCsv([['', 'a,b']]), ',"a,b"\n')
    const f = file(invoice([line('Box "large", red', 1, 1500, '10'), line('Note\nsecond line', 2, 100)]))
    assert.strictEqual(ok('csv', f), 'desc,qty,unit,amount,discount,tax\n"Box ""large"", red",1,15.00,15.00,0.00,1.50\n"Note\nsecond line",2,1.00,2.00,0.00,0.00\n')
  },
}

const name = process.argv[2]
if (!groups[name]) { console.error(`unknown group ${name}`); process.exit(2) }
groups[name]()
console.log(`${name}: ok`)
