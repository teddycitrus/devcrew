// How much of each usage window an account has used, as the providers report it during a call.
// A window is { used: 0 to 1, resetsAt: ISO time }, keyed by name (five_hour, seven_day, weekly).

const iso = seconds => (Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null)
const share = n => (Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : null)

// Claude Code's stream-json output carries rate_limit_event lines; the last one wins.
export function claudeWindows(streamText) {
  let windows = null
  for (const line of String(streamText ?? '').split(/\r?\n/)) {
    if (!line.includes('rate_limit_event')) continue
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    const info = ev?.rate_limit_info
    if (ev?.type !== 'rate_limit_event' || !info) continue
    const next = {}
    for (const [name, w] of Object.entries(info.unifiedWindows ?? {})) {
      const used = share(w?.utilization)
      if (used != null) next[name] = { used, resetsAt: iso(w.resetsAt) }
    }
    if (!Object.keys(next).length && info.rateLimitType && share(info.utilization) != null) {
      next[info.rateLimitType] = { used: share(info.utilization), resetsAt: iso(info.resetsAt) }
    }
    if (Object.keys(next).length) windows = next
  }
  return windows
}

// Codex records rate_limits in its session file: primary and secondary windows with used_percent.
const codexName = minutes => (minutes === 300 ? 'five_hour' : minutes === 10080 ? 'weekly' : `${minutes}_minutes`)
export function codexWindows(rateLimits) {
  if (!rateLimits || typeof rateLimits !== 'object') return null
  const out = {}
  for (const key of ['primary', 'secondary']) {
    const w = rateLimits[key]
    const used = share(Number(w?.used_percent) / 100)
    if (w && used != null && Number.isFinite(w.window_minutes)) out[codexName(w.window_minutes)] = { used, resetsAt: iso(w.resets_at) }
  }
  return Object.keys(out).length ? out : null
}

// Whether the Claude login has paid extra usage turned on, and whether this call is drawing on it.
// Past a plan's window, a login with extra usage keeps answering and bills the card on file instead of
// stopping, so devcrew watches for it: isUsingOverage, or an event about the overage limit itself. resetsAt
// is when the exhausted plan window resets; an overage event's own reset is the billing period's.
export const USING_EXTRA = /"isUsingOverage"\s*:\s*true|"rateLimitType"\s*:\s*"overage"/
export function claudeOverage(streamText) {
  let out = null
  for (const line of String(streamText ?? '').split(/\r?\n/)) {
    if (!line.includes('rate_limit_event')) continue
    let info
    try { info = JSON.parse(line)?.rate_limit_info } catch { continue }
    if (!info || (info.overageEnabled == null && info.isUsingOverage == null && info.rateLimitType !== 'overage')) continue
    const overageEvent = info.rateLimitType === 'overage'
    out = {
      enabled: Boolean(info.overageEnabled) || overageEvent || Boolean(out?.enabled),
      using: info.isUsingOverage === true || overageEvent || Boolean(out?.using),
      resetsAt: (overageEvent ? null : iso(info.resetsAt)) ?? out?.resetsAt ?? null,
    }
  }
  return out
}

// "in 3 hours 20 minutes", which resetTime reads back as the time a limit lifts.
export function untilText(resetsAt, now = new Date()) {
  const mins = Math.max(1, Math.round((new Date(resetsAt) - now) / 6e4))
  return `in ${Math.floor(mins / 60)} hours ${mins % 60} minutes`
}

// The last rate_limits object in a Codex session file's text.
export function lastCodexRateLimits(text) {
  const at = String(text ?? '').lastIndexOf('"rate_limits":{')
  if (at === -1) return null
  // Walk the braces from the object start to find its end.
  const start = text.indexOf('{', at)
  let depth = 0
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}' && --depth === 0) {
      try { return JSON.parse(text.slice(start, i + 1)) } catch { return null }
    }
  }
  return null
}

// One line for `devcrew accounts`: "5h 34%, week 70%".
export function describeWindows(windows, now = new Date()) {
  const short = { five_hour: '5h', seven_day: 'week', weekly: 'week', seven_day_opus: 'week opus', seven_day_sonnet: 'week sonnet' }
  return Object.entries(windows ?? {})
    .filter(([name, w]) => !/overage/.test(name) && (!w.resetsAt || new Date(w.resetsAt) > now))
    .map(([name, w]) => `${short[name] ?? name.replace(/_/g, ' ')} ${Math.round(w.used * 100)}%`)
    .join(', ')
}
