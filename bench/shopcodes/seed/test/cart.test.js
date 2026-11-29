const test = require('node:test')
const assert = require('node:assert/strict')
const { priceCart, CartError } = require('../src/cart')
const { formatCents } = require('../src/money')

const catalog = new Map([
  ['apple', { sku: 'apple', name: 'Apple', priceCents: 50, category: 'fruit' }],
  ['bread', { sku: 'bread', name: 'Bread', priceCents: 225, category: 'bakery' }],
])

test('prices lines and the subtotal', () => {
  const p = priceCart({ lines: [{ sku: 'apple', qty: 2 }, { sku: 'bread', qty: 1 }] }, catalog)
  assert.deepEqual(p.lines.map(l => l.totalCents), [100, 225])
  assert.equal(p.subtotalCents, 325)
})

test('rejects unknown skus and bad quantities', () => {
  assert.throws(() => priceCart({ lines: [{ sku: 'pear', qty: 1 }] }, catalog), CartError)
  assert.throws(() => priceCart({ lines: [{ sku: 'apple', qty: 0 }] }, catalog), CartError)
  assert.throws(() => priceCart({ lines: [{ sku: 'apple', qty: 1.5 }] }, catalog), CartError)
})

test('formats cents', () => {
  assert.equal(formatCents(1230), '12.30')
  assert.equal(formatCents(5), '0.05')
  assert.equal(formatCents(-150), '-1.50')
})
