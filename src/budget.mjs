// Run budget. Caps on estimated Claude spend, Codex tokens, all estimated spend (Codex tokens priced in),
// and all tokens. Once one is reached no new unit starts, in-flight units finish, and the report lists
// what was skipped. Caps on usage windows (usagePercent, usagePoints) act per account in the crew.

// Codex reports tokens, not dollars; this prices them for the all-in figure. Config: codexUsdPerMTok.
export const CODEX_USD_PER_MTOK = 1.5

// The spend figures every report and cap uses, from trace totals.
export function spendOf({ costUsd = 0, codexTokens = 0, claudeTokens = 0 } = {}, codexUsdPerMTok = CODEX_USD_PER_MTOK) {
  return {
    claudeUsd: costUsd,
    codexTokens,
    claudeTokens,
    tokens: codexTokens + claudeTokens,
    usd: costUsd + (codexTokens / 1e6) * codexUsdPerMTok,
  }
}

export function budgetStatus(totals, budget = {}, { codexUsdPerMTok = CODEX_USD_PER_MTOK } = {}) {
  const s = spendOf(totals, codexUsdPerMTok)
  const reasons = []
  if (budget.claudeUsd != null && s.claudeUsd >= budget.claudeUsd) {
    reasons.push(`estimated Claude spend $${s.claudeUsd.toFixed(2)} reached the $${budget.claudeUsd} cap`)
  }
  if (budget.codexTokens != null && s.codexTokens >= budget.codexTokens) {
    reasons.push(`Codex used ${s.codexTokens} tokens, reaching the ${budget.codexTokens} cap`)
  }
  if (budget.usd != null && s.usd >= budget.usd) {
    reasons.push(`estimated spend $${s.usd.toFixed(2)} (Codex tokens at $${codexUsdPerMTok} per million) reached the $${budget.usd} cap`)
  }
  if (budget.tokens != null && s.tokens >= budget.tokens) {
    reasons.push(`the run used ${s.tokens} tokens across providers, reaching the ${budget.tokens} cap`)
  }
  return { over: reasons.length > 0, reasons, spend: s }
}

// Totals recovered from a trace, so a resumed run keeps counting from where it stopped. byAccount comes
// from the agent attempts, which name their account (older traces too).
export function usageFromTrace(text) {
  let costUsd = 0
  let codexTokens = 0
  let claudeTokens = 0
  const byAccount = {}
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.includes('"usage"') && !line.includes('"agent"')) continue
    let ev
    try { ev = JSON.parse(line) } catch { continue /* partial line from a crash */ }
    if (ev.event === 'usage') {
      costUsd += ev.costUsd ?? 0
      codexTokens += ev.tokens ?? 0
      claudeTokens += ev.claudeTokens ?? 0
    } else if (ev.agent && ev.node && ev.attempt != null) {
      const a = (byAccount[ev.agent] ??= { attempts: 0, costUsd: 0, codexTokens: 0, claudeTokens: 0 })
      a.attempts++
      a.costUsd += ev.costUsd ?? 0
      a.codexTokens += ev.tokens ?? 0
      a.claudeTokens += ev.claudeTokens ?? 0
    }
  }
  return { costUsd, codexTokens, claudeTokens, byAccount }
}

// How far each usage window rose between two snapshots ({ name: { used, resetsAt } }). A window that
// reset in between (its reset time moved on by more than a few minutes, or its share fell) counts from
// zero, since what it shows now was all used after the reset.
export function windowRise(start = {}, now = {}) {
  const out = {}
  for (const [name, w] of Object.entries(now ?? {})) {
    if (!w || typeof w.used !== 'number') continue
    const s = start?.[name]
    if (!s || typeof s.used !== 'number') { out[name] = 0; continue }
    const moved = s.resetsAt && w.resetsAt ? Date.parse(w.resetsAt) - Date.parse(s.resetsAt) > 10 * 60000 : false
    out[name] = moved || w.used < s.used ? w.used : w.used - s.used
  }
  return out
}
