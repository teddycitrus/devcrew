function field(value) {
  const s = String(value)
  return s.includes(',') ? `"${s}"` : s
}

function toCsv(rows) {
  return rows.map(row => row.map(field).join(',') + '\n').join('')
}

module.exports = { toCsv }
