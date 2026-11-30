import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runProcess, SIGNED_OUT } from './harness.mjs'
import { runCheck } from './checks.mjs'
import { usageFromTrace } from './budget.mjs'
import { git, gitTry } from './git.mjs'
import { ensureDir, readJson, readText, runsRoot, writeJson } from './util.mjs'
import { loadRoster, ROLES } from './accounts.mjs'
import { roleOf } from './crew.mjs'

// The benchmark devcrew evolve scores candidates on. A task is a folder holding task.json (id, group,
// split, brief, checks), an optional seed/ copied into a fresh repository before the run, and hidden/,
// copied in only after the run ends, so no agent ever sees the checks that score it. This file and the
// tasks are outside what evolve may change.

export const BENCH_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bench')

export function loadTasks(dir = BENCH_DIR) {
  if (!fs.existsSync(dir)) throw new Error(`No benchmark at ${dir}.`)
  const tasks = []
  for (const name of fs.readdirSync(dir).sort()) {
    const folder = path.join(dir, name)
    const spec = readJson(path.join(folder, 'task.json'), null)
    if (!spec) continue
    for (const key of ['id', 'brief', 'checks']) if (!spec[key]) throw new Error(`${folder}/task.json needs ${key}.`)
    if (!['search', 'heldout'].includes(spec.split)) throw new Error(`${folder}/task.json: split must be search or heldout.`)
    tasks.push({ group: spec.id, ...spec, dir: folder })
  }
  // Held-out tasks must not share a group with search tasks, or the held-out score is not independent.
  const searchGroups = new Set(tasks.filter(t => t.split === 'search').map(t => t.group))
  const shared = tasks.filter(t => t.split === 'heldout' && searchGroups.has(t.group))
  if (shared.length) throw new Error(`Held-out tasks share a group with search tasks: ${shared.map(t => t.id).join(', ')}.`)
  return tasks
}

// Every string an agent must never see: task ids and the meaningful lines of hidden files.
export function leakTerms(tasks) {
  const terms = new Set()
  for (const t of tasks) {
    terms.add(t.id)
    const hidden = path.join(t.dir, 'hidden')
    if (!fs.existsSync(hidden)) continue
    for (const file of fs.readdirSync(hidden, { recursive: true })) {
      const full = path.join(hidden, String(file))
      if (!fs.statSync(full).isFile()) continue
      for (const line of readText(full).split(/\r?\n/)) {
        const s = line.trim()
        if (s.length >= 16 && !/^(import|from|const|let|def|class|assert\.|#|\/\/|if __name__)/.test(s)) terms.add(s)
      }
    }
  }
  return [...terms]
}

// The first leak term the text contains, or undefined, ignoring case. A term listed in words
// (the task ids, which can be ordinary words such as wrap) counts only as a whole word, so prose
// like "wrapped" is not a leak; every other term, such as a hidden check line, counts anywhere.
export function leakIn(text, terms, words = []) {
  const lower = String(text).toLowerCase()
  const whole = new Set(words.map(w => String(w).toLowerCase()))
  return terms.find(t => {
    const term = String(t).toLowerCase()
    if (!whole.has(term)) return lower.includes(term)
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(^|[^a-z0-9_])${escaped}($|[^a-z0-9_])`).test(lower)
  })
}

function copyTree(from, to, skip = () => false) {
  if (!fs.existsSync(from)) return
  fs.cpSync(from, to, { recursive: true, filter: src => !skip(src) })
}

// Which account answered each node, and where work fell through to another account after a usage
// limit. Agent attempts log { node, agent, ok }; the crew logs { node: '<account>-fallback', at }.
// A missing or malformed trace gives empty provenance.
export function provenanceFromTrace(text) {
  const accounts = {}
  const nodes = []
  let count = 0
  for (const line of String(text ?? '').split(/\r?\n/)) {
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    if (!ev || typeof ev !== 'object' || typeof ev.node !== 'string') continue
    if (ev.node.endsWith('-fallback') && 'at' in ev) {
      count++
      const at = String(ev.at ?? '')
      if (at && !nodes.includes(at)) nodes.push(at)
    } else if (ev.ok === true && typeof ev.agent === 'string') accounts[ev.node] = ev.agent
  }
  return { accounts, fallbacks: { count, nodes } }
}

// Run states that reached the report (src/run.mjs); failed, running (killed) and dropped did not.
export const FINISHED = ['awaiting-approval', 'shipped']

// The node whose error ended a failed run: the last node error in the trace carrying the run's error.
export function failedNodeFromTrace(text, error) {
  let node = null
  for (const line of String(text ?? '').split(/\r?\n/)) {
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    if (ev?.event === 'error' && typeof ev.node === 'string' && (!error || ev.error === error)) node = ev.node
  }
  return node
}

// Where a run's cost went, by stage, plus how many review rounds and build attempts it took, so an
// improver can aim a cost hypothesis at the stage that spends the money.
export const STAGES = {
  plan: ['spec', 'acceptance', 'split', 'replan', 'scenarios'],
  tests: ['tests', 'tests-fix', 'tests-revise'],
  build: ['unit'],
  unitReview: ['unit-review'],
  review: ['review'],
  docs: ['walkthrough', 'learn'],
}
const stageOf = node => {
  const kind = String(node).split(/[:#]/)[0]
  return Object.keys(STAGES).find(s => STAGES[s].includes(kind)) ?? 'other'
}
export function stagesFromTrace(text) {
  const cost = {}
  const tokens = {}
  let reviewRounds = 0
  let buildAttempts = 0
  let returns = 0
  for (const line of String(text ?? '').split(/\r?\n/)) {
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    if (!ev || typeof ev !== 'object') continue
    if (ev.event === 'usage') {
      const s = stageOf(ev.node)
      cost[s] = (cost[s] ?? 0) + (ev.costUsd ?? 0)
      tokens[s] = (tokens[s] ?? 0) + (ev.tokens ?? 0)
    } else if (ev.agent && ev.ok && ev.node === 'review') reviewRounds++
    else if (ev.agent && ev.ok && String(ev.node).startsWith('unit:')) buildAttempts++
    else if (String(ev.node).startsWith('gate:') && ev.decision === 'return') returns++
  }
  return { cost, tokens, reviewRounds, buildAttempts, returns }
}

// Success needs every hidden check green and a run that reached its report. A run that died keeps
// partial credit for its checks, halved, so it never ties a finished run.
export function scoreRun({ checks, total, state, traceText = '' }) {
  const runFailed = !state.paused && !FINISHED.includes(state.status)
  const passed = checks.filter(c => c.ok).length
  const out = { fraction: (total ? passed / total : 0) * (runFailed ? 0.5 : 1), success: passed === total && !runFailed }
  if (runFailed) Object.assign(out, { runFailed: true, failedNode: failedNodeFromTrace(traceText, state.error) })
  return out
}

// Nodes that answered on an account other than the first one their role names in the benchmark roster.
// Builders may use the whole pool, so only other roles count.
export function reroutedNodes(accounts, er) {
  return Object.entries(accounts ?? {}).filter(([node, acct]) => {
    const [role] = roleOf(node)
    return role !== 'builder' && er.roles[role]?.[0] && acct !== er.roles[role][0]
  }).map(([node]) => node)
}

// Benchmark runs are many and alike, so they use only the accounts named (default: your builder pool) for
// every role, instead of spending review and test accounts on each run. Builders get the whole list; every
// other role gets its first account, so tests and reviews do not detour through an overflow builder.
export function evalRoster(roster, ids) {
  const want = ids?.length ? ids : roster.roles?.builder?.length ? roster.roles.builder : roster.accounts.map(a => a.id)
  const accounts = want.map(id => roster.accounts.find(a => a.id === id)).filter(Boolean).map(({ roles, label, ...a }) => a)
  if (!accounts.length) throw new Error(`None of the benchmark accounts (${want.join(', ')}) is an enabled account.`)
  const ids2 = accounts.map(a => a.id)
  return { accounts, roles: Object.fromEntries(ROLES.map(r => [r, r === 'builder' ? ids2 : ids2.slice(0, 1)])) }
}

// Why a run's login failed, from its trace, or null. It reads the trace, not the error's kind, so it holds
// whatever the candidate's own harness made of the error.
export function signedOutIn(traceText) {
  for (const line of String(traceText ?? '').split(/\r?\n/)) {
    let e
    try { e = JSON.parse(line) } catch { continue }
    const text = `${e?.error ?? ''} ${e?.reason ?? ''}`
    if (!(e?.event === 'error' || /-(fallback|out)$/.test(e?.node ?? ''))) continue
    // The harness said so, or a CLI exited with an error that reads like a lost login. A failure with a
    // clean exit carries the model's own reply, which may talk about logins without being about one.
    if (e.signedOut || /is signed out at/.test(text) || (/\(exit [1-9]/.test(text) && SIGNED_OUT.test(text))) return `${e.account ?? 'an account'} is signed out: ${text.trim().slice(0, 200)}`
  }
  return null
}

// One devcrew run of a task with the harness checked out at harnessRoot, scored by the hidden checks.
// `out` receives the raw run (trace, report, every node's request and answer) for later proposers.
export async function runTask({ task, harnessRoot, out, budgetUsd = 3, timeoutMs = 45 * 60000, dropRun, accounts, roster }) {
  const started = Date.now()
  const project = fs.mkdtempSync(path.join(os.tmpdir(), `devcrew-bench-${task.id}-`))
  const result = { taskId: task.id, success: false, fraction: 0, checks: [], costUsd: 0, tokens: 0, ms: 0, runId: null, status: null, review: null, infra: false, accounts: {}, fallbacks: { count: 0, nodes: [] } }
  try {
    copyTree(path.join(task.dir, 'seed'), project)
    if (roster !== false) writeJson(path.join(ensureDir(path.join(project, '.devcrew')), 'config.json'), evalRoster(roster ?? loadRoster({}), accounts))
    await git(project, 'init', '-q')
    await git(project, 'add', '-A')
    await git(project, 'commit', '-q', '--allow-empty', '-m', 'initial commit')
    const cli = path.join(harnessRoot, 'src', 'cli.mjs')
    const r = await runProcess([process.execPath], [cli, 'new', '--folder', project, '--budget-usd', String(task.budgetUsd ?? budgetUsd), task.brief], {
      cwd: project, input: '', env: { DEVCREW_EVAL: '1' }, timeoutMs,
    })
    if (out) {
      ensureDir(out)
      fs.writeFileSync(path.join(out, 'stdout.log'), r.stdout)
      fs.writeFileSync(path.join(out, 'stderr.log'), r.stderr)
    }
    result.runId = r.stdout.match(/^Run (\S+)/m)?.[1] ?? null
    const runDir = result.runId ? path.join(runsRoot(), result.runId) : null
    const state = runDir ? readJson(path.join(runDir, 'state.json'), null) : null
    if (!state) {
      result.infra = true
      result.error = `The run did not start (exit ${r.code}${r.timedOut ? ', timed out' : ''}): ${(r.stderr || r.stdout).slice(-400)}`
      return result
    }
    result.status = state.status
    result.review = state.review ?? null
    const traceText = readText(path.join(runDir, 'trace.jsonl'))
    const usage = usageFromTrace(traceText)
    Object.assign(result, provenanceFromTrace(traceText))
    // Any node outside the builder pool must run on its role's first account. One that ran elsewhere,
    // for whatever reason, was rerouted, which confounds the run the way a limit fallback does.
    if (roster !== false) {
      for (const node of reroutedNodes(result.accounts, evalRoster(roster ?? loadRoster({}), accounts))) {
        result.fallbacks.count++
        if (!result.fallbacks.nodes.includes(node)) result.fallbacks.nodes.push(node)
      }
    }
    result.costUsd = usage.costUsd
    result.tokens = usage.codexTokens
    result.stages = stagesFromTrace(traceText)
    // A login that was gone or expired says nothing about the harness either.
    const signedOut = signedOutIn(traceText)
    if (signedOut && !state.paused) state.paused = signedOut
    if (state.paused) {
      // A usage limit or a signed-out login says nothing about the harness, so it is not scored.
      result.infra = true
      result.limited = true
      result.error = `The run paused: ${state.paused}`
    }
    if (out) copyTree(runDir, path.join(out, 'run'), src => path.basename(src) === 'wt' || /[\\/]wt[\\/]/.test(src))
    // Score what the run built: its integration branch, even unshipped.
    if ((await gitTry(project, 'rev-parse', '--verify', `refs/heads/${state.branch}`)).code === 0) {
      await git(project, 'checkout', '-q', '--detach', state.branch)
    }
    copyTree(path.join(task.dir, 'hidden'), project)
    const scratchDir = ensureDir(path.join(os.tmpdir(), 'devcrew-bench-checks'))
    for (const check of task.checks) {
      const c = await runCheck(project, check, { scratchDir, timeoutMs: 5 * 60000 })
      result.checks.push({ name: check.name, ok: c.ok })
    }
    Object.assign(result, scoreRun({ checks: result.checks, total: task.checks.length, state, traceText }))
    if (dropRun) await dropRun(result.runId).catch(() => {})
    return result
  } catch (err) {
    result.infra = true
    result.error = err.message
    return result
  } finally {
    result.ms = Date.now() - started
    if (out) writeJson(path.join(out, 'result.json'), { ...result, checks: result.checks })
    try { fs.rmSync(project, { recursive: true, force: true }) } catch { /* a locked file stays for the OS to clean */ }
  }
}
