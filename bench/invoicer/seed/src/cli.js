#!/usr/bin/env node
const fs = require('fs')
const path = require('path')
const { formatCents } = require('./money')
const { loadInvoice, computeInvoice, InvoiceError } = require('./invoice')
const { summarize } = require('./report')
const { toCsv } = require('./csv')

class UsageError extends Error {}

const DATE = /^\d{4}-\d{2}-\d{2}$/

function invoiceText(file) {
  const inv = computeInvoice(loadInvoice(file))
  const out = [`${inv.number} ${inv.customer} ${inv.date}`]
  for (const l of inv.lines) out.push(`${l.qty} x ${l.desc} @ ${formatCents(l.unitCents)} = ${formatCents(l.amountCents)}`)
  out.push(`Subtotal: ${formatCents(inv.subtotalCents)}`)
  if (inv.discountCents !== 0) out.push(`Discount: ${formatCents(-inv.discountCents)}`)
  out.push(`Tax: ${formatCents(inv.taxCents)}`)
  out.push(`Total: ${formatCents(inv.totalCents)}`)
  return out.join('\n') + '\n'
}

function reportText(dir, flags) {
  const opts = {}
  for (let i = 0; i < flags.length; i += 2) {
    const flag = flags[i]
    const value = flags[i + 1]
    if (flag !== '--from' && flag !== '--to') throw new UsageError(`unknown flag ${flag}`)
    const key = flag.slice(2)
    if (key in opts) throw new UsageError(`${flag} given twice`)
    if (value === undefined || !DATE.test(value)) throw new UsageError(`${flag} needs a date written YYYY-MM-DD`)
    opts[key] = value
  }
  let names
  try { names = fs.readdirSync(dir).filter(n => n.endsWith('.json')).sort() } catch { throw new InvoiceError(`cannot read ${dir}`) }
  const rows = summarize(names.map(n => loadInvoice(path.join(dir, n))), opts)
  return rows.map(r => `${r.customer}\t${r.count}\t${formatCents(r.totalCents)}\n`).join('')
}

function csvText(file) {
  const inv = computeInvoice(loadInvoice(file))
  const rows = [['desc', 'qty', 'unit', 'amount', 'discount', 'tax']]
  for (const l of inv.lines) rows.push([l.desc, String(l.qty), formatCents(l.unitCents), formatCents(l.amountCents), formatCents(l.discountCents), formatCents(l.taxCents)])
  return toCsv(rows)
}

function main(argv) {
  const [command, target, ...rest] = argv
  if (!command) throw new UsageError('usage: cli.js invoice|report|csv <file or dir>')
  if (!['invoice', 'report', 'csv'].includes(command)) throw new UsageError(`unknown command ${command}`)
  if (!target) throw new UsageError(`${command} needs a ${command === 'report' ? 'directory' : 'file'}`)
  if (command !== 'report' && rest.length) throw new UsageError(`unexpected argument ${rest[0]}`)
  if (command === 'invoice') return invoiceText(target)
  if (command === 'csv') return csvText(target)
  return reportText(target, rest)
}

try {
  process.stdout.write(main(process.argv.slice(2)))
} catch (err) {
  if (err instanceof UsageError) { process.stderr.write(`error: ${err.message}\n`); process.exit(2) }
  if (err instanceof InvoiceError) { process.stderr.write(`error: ${err.message}\n`); process.exit(3) }
  throw err
}
