const test = require('node:test')
const assert = require('node:assert/strict')
const { computeInvoice, InvoiceError } = require('../src/invoice')
const { formatCents } = require('../src/money')
const { summarize } = require('../src/report')
const { toCsv } = require('../src/csv')

const invoice = (lines, extra = {}) => ({ number: 'INV-1', customer: 'Acme', date: '2026-03-01', lines, ...extra })

test('adds up a plain invoice', () => {
  const inv = computeInvoice(invoice([{ desc: 'Widget', qty: 2, unitCents: 1000, taxPercent: '10' }]))
  assert.equal(inv.subtotalCents, 2000)
  assert.equal(inv.taxCents, 200)
  assert.equal(inv.totalCents, 2200)
})

test('formats money', () => {
  assert.equal(formatCents(1234), '12.34')
  assert.equal(formatCents(5), '0.05')
  assert.equal(formatCents(0), '0.00')
})

test('rejects a bad line', () => {
  assert.throws(() => computeInvoice(invoice([{ desc: 'Widget', qty: 0, unitCents: 100, taxPercent: '0' }])), InvoiceError)
})

test('reports customers by total', () => {
  const rows = summarize([
    invoice([{ desc: 'a', qty: 1, unitCents: 500, taxPercent: '0' }], { customer: 'Bolt' }),
    invoice([{ desc: 'b', qty: 1, unitCents: 900, taxPercent: '0' }]),
  ])
  assert.deepEqual(rows.map(r => r.customer), ['Acme', 'Bolt'])
})

test('writes CSV', () => {
  assert.equal(toCsv([['a', 'b'], ['x, y', 'z']]), 'a,b\n"x, y",z\n')
})
