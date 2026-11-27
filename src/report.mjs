// Code node: reduce a run's trace to the path it took. Nodes, attempts, gate decisions, cost.

export function summarizeTrace(text) {
  const nodes = []
  const gates = []
  const attempts = {}
  const denials = []
  let costUsd = 0
  let codexTokens = 0
  let compactions = 0
  let cached = 0
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    if (ev.event === 'end') nodes.push({ node: ev.node, ms: ev.ms })
    if (ev.event === 'error') nodes.push({ node: ev.node, ms: null, error: ev.error })
    if (ev.event === 'cached') cached++
    if (ev.event === 'usage') { costUsd += ev.costUsd ?? 0; codexTokens += ev.tokens ?? 0 }
    if (ev.node?.startsWith('compact:')) compactions++
    if (ev.denials?.length) denials.push(...ev.denials.map(d => `${ev.node}: ${d}`))
    if (ev.node?.startsWith('gate:')) {
      const unit = ev.node.slice(5)
      attempts[unit] = (attempts[unit] ?? 0) + 1
      gates.push({ unit, attempt: attempts[unit], decision: ev.decision, reason: ev.reason, trajectory: ev.trajectory })
    }
  }
  return { nodes, gates, attempts, costUsd, codexTokens, compactions, cached, denials }
}

export function formatTraceSummary(s) {
  const secs = ms => (ms == null ? 'failed' : `${(ms / 1000).toFixed(1)}s`)
  const lines = [
    `Nodes (${s.nodes.length} run, ${s.cached} reused from cache):`,
    ...s.nodes.map(n => `  ${n.node.padEnd(28)} ${secs(n.ms)}${n.error ? `  ${n.error}` : ''}`),
    'Gate decisions:',
    ...(s.gates.length ? s.gates.map(g => `  ${g.unit} #${g.attempt}: ${g.decision}. ${g.reason ?? ''}`) : ['  (none)']),
    `Attempts per unit: ${Object.entries(s.attempts).map(([u, n]) => `${u} ${n}`).join(', ') || '(none)'}`,
    `Context compactions: ${s.compactions}`,
    `Permission denials: ${s.denials.length ? s.denials.join('; ') : 'none'}`,
    `Estimated Claude spend: $${s.costUsd.toFixed(4)}. Codex tokens: ${s.codexTokens}.`,
  ]
  return lines.join('\n')
}
