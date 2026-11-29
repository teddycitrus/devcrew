const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 }
const LINE = /^(\S+) \S+ \S+ \[(\d{2})\/(\w{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})\] "(\S+) (\S+) [^"]*" (\d{3}) (\d+|-)$/

// Parses one Common Log Format line. Returns { ip, time, method, path, status, bytes }, where time is
// a Date, or null when the line does not match.
function parseLine(line) {
  const m = LINE.exec(line)
  if (!m || !(m[3] in MONTHS)) return null
  const [, ip, dd, mon, yyyy, hh, mi, ss, sign, oh, om, method, path, status, size] = m
  const offset = (sign === '-' ? -1 : 1) * (Number(oh) * 60 + Number(om))
  const utc = Date.UTC(Number(yyyy), MONTHS[mon], Number(dd), Number(hh), Number(mi), Number(ss)) - offset * 60000
  return { ip, time: new Date(utc), method, path, status: Number(status), bytes: size === '-' ? 0 : Number(size) }
}

module.exports = { parseLine }
