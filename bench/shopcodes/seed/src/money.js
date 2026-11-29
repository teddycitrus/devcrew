// Formats integer cents as dollars with two decimals: 1230 -> "12.30", -150 -> "-1.50".
function formatCents(cents) {
  const sign = cents < 0 ? '-' : ''
  const abs = Math.abs(cents)
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`
}

module.exports = { formatCents }
