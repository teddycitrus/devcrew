const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const root = process.cwd()
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shopcodes-check-'))
let n = 0
function file(data) {
  const f = path.join(dir, `f${++n}.json`)
  fs.writeFileSync(f, typeof data === 'string' ? data : JSON.stringify(data))
  return f
}
const CATALOG = [
  { sku: 'apple', name: 'Apple', priceCents: 50, category: 'fruit' },
  { sku: 'pear', name: 'Pear', priceCents: 75, category: 'fruit' },
  { sku: 'bread', name: 'Bread', priceCents: 225, category: 'bakery' },
  { sku: 'cake', name: 'Cake', priceCents: 1999, category: 'bakery' },
  { sku: 'soap', name: 'Soap', priceCents: 333, category: 'home' },
]
const CODES = [
  { code: 'FRUIT10', type: 'percent', percent: 10, category: 'fruit' },
  { code: 'Bake15', type: 'percent', percent: 15, category: 'bakery' },
  { code: 'HOME50', type: 'percent', percent: 50, category: 'home' },
  { code: 'SAVE5', type: 'fixed', amountCents: 500, minSubtotalCents: 2000 },
  { code: 'BIG100', type: 'fixed', amountCents: 10000, minSubtotalCents: 100 },
  { code: 'BREADBOGO', type: 'bogo', sku: 'bread' },
]
const catalogFile = file(CATALOG)
const codesFile = file(CODES)
const cart = lines => file({ lines: lines.map(([sku, qty]) => ({ sku, qty })) })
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
  assert.ok(r.err.startsWith('error:'), `${args.join(' ')}: stderr should start with error:, got ${JSON.stringify(r.err)}`)
  assert.strictEqual(r.err.trim().split('\n').length, 1, `${args.join(' ')}: one stderr line`)
}
const lib = () => {
  const { priceCart } = require(path.join(root, 'src', 'cart.js'))
  const { loadCatalog } = require(path.join(root, 'src', 'catalog.js'))
  const d = require(path.join(root, 'src', 'discounts.js'))
  const catalog = loadCatalog(catalogFile)
  return { ...d, price: lines => priceCart({ lines: lines.map(([sku, qty]) => ({ sku, qty })) }, catalog) }
}

const groups = {
  regression() {
    const c = cart([['apple', 3], ['bread', 2]])
    assert.strictEqual(ok(catalogFile, c), '3 x Apple @ 0.50 = 1.50\n2 x Bread @ 2.25 = 4.50\nSubtotal: 6.00\nTotal: 6.00\n')
    assert.strictEqual(ok(catalogFile, cart([['cake', 1]])), '1 x Cake @ 19.99 = 19.99\nSubtotal: 19.99\nTotal: 19.99\n')
    assert.strictEqual(ok(catalogFile, file({ lines: [] })), 'Subtotal: 0.00\nTotal: 0.00\n')
    fails(2, catalogFile)
    fails(2)
    fails(2, catalogFile, file('{not json'))
    fails(2, path.join(dir, 'missing.json'), c)
    fails(3, catalogFile, cart([['plum', 1]]))
    fails(3, catalogFile, cart([['apple', 0]]))
    fails(3, catalogFile, file({ items: [] }))
    const { priceCart, CartError } = require(path.join(root, 'src', 'cart.js'))
    const { formatCents } = require(path.join(root, 'src', 'money.js'))
    const { loadCatalog } = require(path.join(root, 'src', 'catalog.js'))
    const p = priceCart({ lines: [{ sku: 'pear', qty: 2 }] }, loadCatalog(catalogFile))
    assert.deepStrictEqual(p, { lines: [{ sku: 'pear', name: 'Pear', category: 'fruit', qty: 2, unitCents: 75, totalCents: 150 }], subtotalCents: 150 })
    assert.throws(() => priceCart({ lines: [{ sku: 'x', qty: 1 }] }, loadCatalog(catalogFile)), CartError)
    assert.strictEqual(formatCents(5), '0.05')
    assert.strictEqual(formatCents(-150), '-1.50')
  },
  percent() {
    const { applyDiscount, price } = lib()
    // 10% of 150 is 15; 10% of 75 is 7.5, which rounds up to 8.
    assert.deepStrictEqual(applyDiscount(price([['apple', 3], ['pear', 1], ['bread', 1]]), CODES, 'FRUIT10'), { code: 'FRUIT10', discountCents: 23, totalCents: 427 })
    // 15% of 450 is 67.5 -> 68; 15% of 1999 is 299.85 -> 300.
    assert.deepStrictEqual(applyDiscount(price([['bread', 2], ['cake', 1]]), CODES, 'bake15'), { code: 'Bake15', discountCents: 368, totalCents: 2081 })
    // 50% of 333 is 166.5 -> 167, per line: two lines of one soap each.
    assert.deepStrictEqual(applyDiscount(price([['soap', 1], ['soap', 1]]), CODES, '  home50 '), { code: 'HOME50', discountCents: 334, totalCents: 332 })
    const out = ok(catalogFile, cart([['apple', 3], ['bread', 2]]), '--codes', codesFile, '--code', 'fruit10')
    assert.strictEqual(out, '3 x Apple @ 0.50 = 1.50\n2 x Bread @ 2.25 = 4.50\nSubtotal: 6.00\nDiscount (FRUIT10): -0.15\nTotal: 5.85\n')
    const swapped = ok(catalogFile, cart([['apple', 3], ['bread', 2]]), '--code', 'FRUIT10', '--codes', codesFile)
    assert.strictEqual(swapped, out, 'flags in either order')
  },
  fixedbogo() {
    const { applyDiscount, price } = lib()
    assert.deepStrictEqual(applyDiscount(price([['cake', 1], ['apple', 1]]), CODES, 'SAVE5'), { code: 'SAVE5', discountCents: 500, totalCents: 1549 })
    assert.deepStrictEqual(applyDiscount(price([['bread', 9], ['apple', 1], ['apple', 1], ['pear', 1]]), CODES, 'save5'), { code: 'SAVE5', discountCents: 500, totalCents: 1700 })
    assert.deepStrictEqual(applyDiscount(price([['bread', 1]]), CODES, 'BIG100'), { code: 'BIG100', discountCents: 225, totalCents: 0 }, 'never more than the subtotal')
    assert.deepStrictEqual(applyDiscount(price([['bread', 3], ['apple', 1]]), CODES, 'BREADBOGO'), { code: 'BREADBOGO', discountCents: 225, totalCents: 500 })
    assert.deepStrictEqual(applyDiscount(price([['bread', 1], ['apple', 2], ['bread', 4]]), CODES, 'breadbogo'), { code: 'BREADBOGO', discountCents: 450, totalCents: 775 }, 'quantity counts across lines')
    const out = ok(catalogFile, cart([['bread', 1]]), '--codes', codesFile, '--code', 'big100')
    assert.strictEqual(out, '1 x Bread @ 2.25 = 2.25\nSubtotal: 2.25\nDiscount (BIG100): -2.25\nTotal: 0.00\n')
  },
  errors() {
    const { applyDiscount, DiscountError, price } = lib()
    assert.strictEqual(typeof DiscountError, 'function')
    assert.throws(() => applyDiscount(price([['apple', 1]]), CODES, 'NOPE'), DiscountError)
    assert.throws(() => applyDiscount(price([['soap', 1]]), CODES, 'FRUIT10'), DiscountError, 'no line in the category')
    assert.throws(() => applyDiscount(price([['cake', 1]]), CODES, 'SAVE5'), DiscountError, 'below the minimum subtotal')
    assert.throws(() => applyDiscount(price([['bread', 1], ['apple', 4]]), CODES, 'BREADBOGO'), DiscountError, 'fewer than 2 units')
    const c = cart([['apple', 2]])
    fails(4, catalogFile, c, '--codes', codesFile, '--code', 'NOPE')
    fails(4, catalogFile, c, '--codes', codesFile, '--code', 'SAVE5')
    fails(2, catalogFile, c, '--codes', codesFile)
    fails(2, catalogFile, c, '--code', 'FRUIT10')
    fails(2, catalogFile, c, '--codes', codesFile, '--code')
    fails(2, catalogFile, c, '--codes', codesFile, '--code', 'FRUIT10', '--code', 'FRUIT10')
    fails(2, catalogFile, c, '--codes', codesFile, '--code', 'FRUIT10', '--verbose')
    fails(2, catalogFile, c, '--codes', file('{"code":"X"}'), '--code', 'X')
    fails(2, catalogFile, c, '--codes', path.join(dir, 'missing.json'), '--code', 'FRUIT10')
    fails(3, catalogFile, cart([['plum', 1]]), '--codes', codesFile, '--code', 'NOPE')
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
