import crypto from 'node:crypto'

// Measuring the path, not only the answer. Every number here comes from git, exit codes or the
// CLI's own usage report, never from a model's opinion of itself.

// A stable fingerprint of what failed, so the same failure twice is recognizable.
export function failureSignature(checks) {
  const red = checks.filter(c => !c.ok)
  if (!red.length) return ''
  const text = red.map(c => {
    const lines = String(c.output ?? '')
      .replace(/\d+(\.\d+)?\s*(ms|s|seconds?)\b/gi, '#t')
      .replace(/0x[0-9a-f]+/gi, '#h')
      .replace(/[A-Za-z]:\\[^\s:'"]+|\/tmp\/[^\s:'"]+/g, '#p')
      .split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(-6)
    return `${c.command}::${c.code}::${lines.join('|')}`
  }).join('\n')
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 12)
}

// `git diff --numstat` output to total changed lines. Binary files count as one line.
export function diffLines(numstat) {
  let total = 0
  for (const line of String(numstat).split(/\r?\n/)) {
    const [add, del] = line.split('\t')
    if (add === undefined || del === undefined) continue
    total += add === '-' ? 1 : Number(add) + Number(del)
  }
  return total
}

// Summarize a unit's attempts into the trajectory the gate reads.
export function summarize(attempts, { maxDiffLines = 600 } = {}) {
  let repeatedFailures = 0
  for (let i = 1; i < attempts.length; i++) {
    if (attempts[i].signature && attempts[i].signature === attempts[i - 1].signature) repeatedFailures++
  }
  const last = attempts.at(-1) ?? {}
  return {
    attempts: attempts.length,
    scopeViolations: attempts.filter(a => a.outside > 0).length,
    repeatedFailures,
    diffLines: last.diffLines ?? 0,
    maxDiffLines,
    turns: attempts.reduce((s, a) => s + (a.turns ?? 0), 0),
    costUsd: attempts.reduce((s, a) => s + (a.costUsd ?? 0), 0),
  }
}

// What makes a trajectory unclean. Empty means clean.
export function trajectoryProblems(t) {
  const problems = []
  if ((t.attempts ?? 1) >= 3) problems.push(`${t.attempts} attempts`)
  if ((t.scopeViolations ?? 0) > 1) problems.push(`${t.scopeViolations} attempts edited files outside the unit`)
  if ((t.repeatedFailures ?? 0) > 0) problems.push('the same failure repeated')
  if (t.maxDiffLines && (t.diffLines ?? 0) > t.maxDiffLines) problems.push(`a ${t.diffLines}-line diff, over the ${t.maxDiffLines}-line limit`)
  return problems
}

// The loop's own routing: the same failure twice in a row means another attempt will not help.
export function stuck(attempts) {
  const [a, b] = attempts.slice(-2)
  return Boolean(a && b && a.signature && a.signature === b.signature)
}
