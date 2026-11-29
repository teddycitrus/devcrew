// Counts requests, status classes and bytes over parsed entries.
function summarize(entries) {
  const byClass = {}
  let bytes = 0
  for (const e of entries) {
    const cls = `${Math.floor(e.status / 100)}xx`
    byClass[cls] = (byClass[cls] ?? 0) + 1
    bytes += e.bytes
  }
  return { total: entries.length, byClass, bytes }
}

// The printed report.
function format(summary, malformed) {
  const out = [`requests: ${summary.total}`]
  for (const cls of Object.keys(summary.byClass).sort()) out.push(`${cls}: ${summary.byClass[cls]}`)
  out.push(`bytes: ${summary.bytes}`)
  out.push(`malformed: ${malformed}`)
  return out.join('\n') + '\n'
}

module.exports = { summarize, format }
