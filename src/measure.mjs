import fs from 'node:fs'
import path from 'node:path'
import { NODE_ROLES } from './accounts.mjs'
import { readJson, readText, runsRoot } from './util.mjs'

// How well each account has actually done each role, read from the traces of your recent runs.
// Benchmark runs (DEVCREW_EVAL) are left out, since evolve candidates change the prompts on purpose.
//
// Outcomes per role:
//   builder    a unit attempt the gate merged (success) or returned (failure)
//   architect  a plan the validator accepted or sent back
//   tester     tests that passed or failed the "fails for the right reason" precheck
//   every role a call that failed for the account's own reason (crash, refusal, no usable answer,
//              timeout) and moved to another account counts as a failure; for roles without a
//              quality signal (reviewer, outsider, learner, improver) an answered call is a success
//
// The result is a multiplier per account and role, the account's smoothed success rate over the
// rate of every account in that role, so it says who does better than the others, clamped to
// 0.7 to 1.3. Usage limits never count against an account.

// Each account's rate starts as PRIOR outcomes at the role's average, so a few runs move it little.
const PRIOR = 8
const CLAMP = [0.7, 1.3]
const QUALITY = new Set(['builder', 'architect', 'tester'])
const roleOfNode = node => NODE_ROLES[String(node).split(':')[0]]?.[0] ?? null

// Outcomes in one trace's text: [{ account, role, ok }].
export function outcomesFromTrace(text) {
  const out = []
  const last = new Map()
  let lastTester = null
  for (const line of String(text ?? '').split(/\r?\n/)) {
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    if (!ev || typeof ev !== 'object') continue
    if (ev.agent && ev.node) {
      if (ev.ok) {
        last.set(ev.node, ev.agent)
        const role = roleOfNode(ev.node)
        if (role === 'tester') lastTester = ev.agent
        if (role && !QUALITY.has(role)) out.push({ account: ev.agent, role, ok: true })
      }
      continue
    }
    const node = String(ev.node ?? '')
    if (node.startsWith('gate:') && (ev.decision === 'merge' || ev.decision === 'return')) {
      const account = last.get(`unit:${node.slice(5)}`)
      if (account) out.push({ account, role: 'builder', ok: ev.decision === 'merge' })
    } else if (node === 'validate-plan' && Array.isArray(ev.errors)) {
      const account = last.get('split')
      if (account) out.push({ account, role: 'architect', ok: !ev.errors.length })
    } else if (/^precheck-\d+$/.test(node) && Array.isArray(ev.problems)) {
      if (lastTester) out.push({ account: lastTester, role: 'tester', ok: !ev.problems.length })
    } else if (node.endsWith('-fallback') && ev.kind && ev.account && ev.kind !== 'model') {
      const role = roleOfNode(ev.at)
      if (role) out.push({ account: ev.account, role, ok: false })
    }
  }
  return out
}

// Multipliers from a list of outcomes: { [account]: { [role]: { ok, n, mult } } }.
export function strengthsFrom(outcomes) {
  const byRole = new Map()
  for (const o of outcomes) {
    if (!byRole.has(o.role)) byRole.set(o.role, new Map())
    const accts = byRole.get(o.role)
    const t = accts.get(o.account) ?? { ok: 0, n: 0 }
    t.n++
    if (o.ok) t.ok++
    accts.set(o.account, t)
  }
  const result = {}
  for (const [role, accts] of byRole) {
    let ok = 0, n = 0
    for (const t of accts.values()) { ok += t.ok; n += t.n }
    const pool = ok / n
    for (const [account, t] of accts) {
      const rate = (t.ok + PRIOR * pool) / (t.n + PRIOR)
      const mult = pool > 0 ? Math.max(CLAMP[0], Math.min(CLAMP[1], rate / pool)) : 1
      result[account] ??= {}
      result[account][role] = { ok: t.ok, n: t.n, mult: Math.round(mult * 1000) / 1000 }
    }
  }
  return result
}

// Strengths from the newest `limit` real runs in the data root. Never throws.
export function measuredStrengths({ root = runsRoot(), limit = 60 } = {}) {
  let names = []
  try { names = fs.readdirSync(root).filter(n => /^\d{8}-\d{6}-[0-9a-f]{4}$/.test(n)).sort().reverse() } catch { return {} }
  const outcomes = []
  let used = 0
  for (const name of names) {
    if (used >= limit) break
    const state = readJson(path.join(root, name, 'state.json'), null)
    if (!state || state.eval) continue
    used++
    outcomes.push(...outcomesFromTrace(readText(path.join(root, name, 'trace.jsonl'))))
  }
  return strengthsFrom(outcomes)
}
