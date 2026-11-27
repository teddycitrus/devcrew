// Run budget: a cap on estimated Claude spend and on Codex tokens. Once reached, no new unit
// starts, in-flight units finish, and the report lists what was skipped.

export function budgetStatus({ costUsd = 0, codexTokens = 0 }, budget = {}) {
  const reasons = []
  if (budget.claudeUsd != null && costUsd >= budget.claudeUsd) {
    reasons.push(`estimated Claude spend $${costUsd.toFixed(2)} reached the $${budget.claudeUsd} cap`)
  }
  if (budget.codexTokens != null && codexTokens >= budget.codexTokens) {
    reasons.push(`Codex used ${codexTokens} tokens, reaching the ${budget.codexTokens} cap`)
  }
  return { over: reasons.length > 0, reasons }
}

// Totals recovered from a trace, so a resumed run keeps counting from where it stopped.
export function usageFromTrace(text) {
  let costUsd = 0
  let codexTokens = 0
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.includes('"usage"')) continue
    try {
      const ev = JSON.parse(line)
      if (ev.event !== 'usage') continue
      costUsd += ev.costUsd ?? 0
      codexTokens += ev.tokens ?? 0
    } catch { /* partial line from a crash */ }
  }
  return { costUsd, codexTokens }
}
