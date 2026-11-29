const { formatCents } = require('./money')

// The printed receipt: one line per cart line, then the subtotal and the total.
function receipt(priced) {
  const out = priced.lines.map(l => `${l.qty} x ${l.name} @ ${formatCents(l.unitCents)} = ${formatCents(l.totalCents)}`)
  out.push(`Subtotal: ${formatCents(priced.subtotalCents)}`)
  out.push(`Total: ${formatCents(priced.subtotalCents)}`)
  return out.join('\n') + '\n'
}

module.exports = { receipt }
