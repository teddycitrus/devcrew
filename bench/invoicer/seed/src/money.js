// Rounds to the nearest whole number.
function roundHalfAway(x) {
  return Math.round(x)
}

function formatCents(cents) {
  const whole = Math.trunc(cents / 100)
  const frac = String(Math.abs(cents % 100)).padStart(2, '0')
  return `${whole}.${frac}`
}

module.exports = { roundHalfAway, formatCents }
