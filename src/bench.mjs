import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runProcess } from './harness.mjs'
import { runCheck } from './checks.mjs'
import { usageFromTrace } from './budget.mjs'
import { git, gitTry } from './git.mjs'
import { ensureDir, readJson, readText, runsRoot, writeJson } from './util.mjs'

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

function copyTree(from, to, skip = () => false) {
  if (!fs.existsSync(from)) return
  fs.cpSync(from, to, { recursive: true, filter: src => !skip(src) })
}

// One devcrew run of a task with the harness checked out at harnessRoot, scored by the hidden checks.
// `out` receives the raw run (trace, report, every node's request and answer) for later proposers.
export async function runTask({ task, harnessRoot, out, budgetUsd = 3, timeoutMs = 45 * 60000, dropRun }) {
  const started = Date.now()
  const project = fs.mkdtempSync(path.join(os.tmpdir(), `devcrew-bench-${task.id}-`))
  const result = { taskId: task.id, success: false, fraction: 0, checks: [], costUsd: 0, tokens: 0, ms: 0, runId: null, status: null, review: null, infra: false }
  try {
    copyTree(path.join(task.dir, 'seed'), project)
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
    const usage = usageFromTrace(readText(path.join(runDir, 'trace.jsonl')))
    result.costUsd = usage.costUsd
    result.tokens = usage.codexTokens
    if (state.paused) {
      // A usage limit says nothing about the harness, so it is not scored.
      result.infra = true
      result.limited = true
      result.error = `Paused by a usage limit: ${state.paused}`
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
    const passed = result.checks.filter(c => c.ok).length
    result.fraction = task.checks.length ? passed / task.checks.length : 0
    result.success = passed === task.checks.length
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
