const { computeInvoice } = require('./invoice')

function summarize(invoices, { from, to } = {}) {
  const byCustomer = new Map()
  for (const invoice of invoices) {
    if (from && invoice.date < from) continue
    if (to && invoice.date >= to) continue
    const { totalCents } = computeInvoice(invoice)
    const row = byCustomer.get(invoice.customer) ?? { customer: invoice.customer, count: 0, totalCents: 0 }
    row.count++
    row.totalCents += totalCents
    byCustomer.set(invoice.customer, row)
  }
  return [...byCustomer.values()].sort((a, b) => b.totalCents - a.totalCents)
}

module.exports = { summarize }
