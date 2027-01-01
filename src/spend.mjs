import fs from 'node:fs'
import path from 'node:path'
import { spendOf, CODEX_USD_PER_MTOK } from './budget.mjs'
import { describeWindows } from './limits.mjs'
import { readJson, readText, runsRoot } from './util.mjs'

// Spend across runs: what each account used over the last days, from the traces of every run (agent
// attempts name their account and carry Claude dollars and tokens, or Codex tokens), next to where each
// account's usage windows stand now. Benchmark runs are counted apart, so real work and evolve separate.

export function spendSince({ days = 7, root = runsRoot(), evolveRoot = path.join(path.dirname(root), 'evolve'), calibrationRoot = path.join(path.dirname(root), 'calibration'), now = new Date() } = {}) {
  const since = now.getTime() - days * 86400000
  const empty = () => ({ runs: new Set(), attempts: 0, costUsd: 0, codexTokens: 0, claudeTokens: 0 })
  const real = {}
  const bench = {}
  const list = dir => { try { return fs.readdirSync(dir) } catch { return [] } }
  // Each run's trace, then each evolve campaign's own trace (the improver's calls) and each account's trace
  // of each calibration, which count as benchmark spend.
  const traces = [
    ...list(root).filter(n => /^\d{8}-\d{6}-[0-9a-f]{4}$/.test(n)).map(n => ({ name: n, dir: path.join(root, n) })),
    ...list(evolveRoot).filter(n => n.startsWith('evo-')).map(n => ({ name: n, dir: path.join(evolveRoot, n), campaign: true })),
    ...list(calibrationRoot).flatMap(n => list(path.join(calibrationRoot, n)).map(a => ({ name: `calibration ${n}`, dir: path.join(calibrationRoot, n, a), campaign: true }))),
  ]
  for (const { name, dir, campaign } of traces) {
    const file = path.join(dir, 'trace.jsonl')
    let stat
    try { stat = fs.statSync(file) } catch { continue }
    if (stat.mtimeMs < since) continue
    const into = campaign || readJson(path.join(dir, 'state.json'), {})?.eval ? bench : real
    for (const line of readText(file).split(/\r?\n/)) {
      if (!line.includes('"agent"')) continue
      let ev
      try { ev = JSON.parse(line) } catch { continue }
      if (!ev.agent || ev.attempt == null || !(Date.parse(ev.t) >= since)) continue
      const a = (into[ev.agent] ??= empty())
      a.runs.add(name)
      a.attempts++
      a.costUsd += ev.costUsd ?? 0
      a.codexTokens += ev.tokens ?? 0
      a.claudeTokens += ev.claudeTokens ?? 0
    }
  }
  return { real, bench, days }
}

export function spendReport({ days = 7, usage = {}, roster = null, root, now = new Date(), codexUsdPerMTok = CODEX_USD_PER_MTOK } = {}) {
  const { real, bench } = spendSince({ days, root, now })
  const ids = [...new Set([...(roster?.accounts ?? []).map(a => a.id), ...Object.keys(real), ...Object.keys(bench)])]
  const row = (id, t) => {
    const s = spendOf(t, codexUsdPerMTok)
    return `| ${id} | ${t.runs.size} | ${t.attempts} | $${s.claudeUsd.toFixed(2)} | ${s.claudeTokens} | ${s.codexTokens} | $${s.usd.toFixed(2)} |`
  }
  const total = group => Object.values(group).reduce((acc, t) => {
    for (const r of t.runs) acc.runs.add(r)
    acc.attempts += t.attempts; acc.costUsd += t.costUsd; acc.codexTokens += t.codexTokens; acc.claudeTokens += t.claudeTokens
    return acc
  }, { runs: new Set(), attempts: 0, costUsd: 0, codexTokens: 0, claudeTokens: 0 })
  const head = ['| Account | Runs | Calls | Claude cost | Claude tokens | Codex tokens | Estimated in all |', '| --- | --- | --- | --- | --- | --- | --- |']
  const table = group => {
    const rows = ids.filter(id => group[id]).map(id => row(id, group[id]))
    return rows.length ? [...head, ...rows, row('all', total(group))] : ['(none)']
  }
  const windows = ids.map(id => {
    const w = describeWindows(usage[id]?.windows, now)
    const limited = usage[id]?.limitedUntil && new Date(usage[id].limitedUntil) > now ? `limited until about ${new Date(usage[id].limitedUntil).toLocaleString()}` : ''
    const at = usage[id]?.windowsAt ? ` (reported ${new Date(usage[id].windowsAt).toLocaleString()})` : ''
    return `  ${id.padEnd(Math.max(...ids.map(x => x.length)))}  ${[w ? `used ${w}${at}` : 'no usage windows reported', limited].filter(Boolean).join(', ')}`
  })
  return [
    `Spend in the last ${days} day(s). Codex tokens are priced at $${codexUsdPerMTok} per million in the last column; Claude tokens include cached input.`,
    '',
    'Real runs:',
    '',
    ...table(real),
    '',
    'Benchmark, evolve and calibration runs:',
    '',
    ...table(bench),
    '',
    'Usage windows now:',
    ...(windows.length ? windows : ['  (no accounts)']),
  ].join('\n')
}
