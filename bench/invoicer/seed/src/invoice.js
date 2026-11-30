const fs = require('fs')
const { roundHalfAway } = require('./money')

class InvoiceError extends Error {}

const DATE = /^\d{4}-\d{2}-\d{2}$/
const PERCENT = /^\d{1,3}(\.\d{1,2})?$/

function check(invoice) {
  const bad = why => { throw new InvoiceError(why) }
  if (!invoice || typeof invoice !== 'object' || Array.isArray(invoice)) bad('an invoice must be an object')
  for (const key of ['number', 'customer']) {
    if (typeof invoice[key] !== 'string' || !invoice[key]) bad(`${key} must be a non-empty string`)
  }
  if (typeof invoice.date !== 'string' || !DATE.test(invoice.date)) bad('date must be YYYY-MM-DD')
  const d = invoice.discountPercent ?? 0
  if (!Number.isInteger(d) || d < 0 || d > 100) bad('discountPercent must be an integer from 0 to 100')
  if (!Array.isArray(invoice.lines)) bad('lines must be a list')
  for (const line of invoice.lines) {
    if (!line || typeof line.desc !== 'string' || !line.desc) bad('every line needs a desc')
    if (!Number.isInteger(line.qty) || line.qty === 0) bad(`${line.desc}: qty must be a non-zero integer`)
    if (!Number.isInteger(line.unitCents) || line.unitCents < 0) bad(`${line.desc}: unitCents must be a non-negative integer`)
    if (typeof line.taxPercent !== 'string' || !PERCENT.test(line.taxPercent) || Number(line.taxPercent) > 100) bad(`${line.desc}: taxPercent must be a number from 0 to 100`)
  }
  return invoice
}

function loadInvoice(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch { throw new InvoiceError(`cannot read ${file}`) }
  let data
  try { data = JSON.parse(text) } catch { throw new InvoiceError(`${file} is not JSON`) }
  return check(data)
}

// Hundredths of a percent, as an integer: "8.25" is 825.
function basisPoints(percent) {
  const [whole, frac = ''] = percent.split('.')
  return Number(whole) * 100 + Number(frac.padEnd(2, '0'))
}

function computeInvoice(invoice) {
  check(invoice)
  const discountPercent = invoice.discountPercent ?? 0
  const lines = invoice.lines.map(line => {
    const amountCents = line.qty * line.unitCents
    const discountCents = roundHalfAway(amountCents * discountPercent / 100)
    const taxCents = roundHalfAway(amountCents * basisPoints(line.taxPercent) / 10000)
    return { ...line, amountCents, discountCents, taxCents }
  })
  const sum = key => lines.reduce((s, l) => s + l[key], 0)
  const subtotalCents = sum('amountCents')
  const discountCents = sum('discountCents')
  const taxCents = sum('taxCents')
  return { ...invoice, lines, subtotalCents, discountCents, taxCents, totalCents: subtotalCents - discountCents + taxCents }
}

module.exports = { loadInvoice, computeInvoice, InvoiceError }
