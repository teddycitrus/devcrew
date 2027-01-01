import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BENCH_DIR } from './bench.mjs'
import { runCheck } from './checks.mjs'
import { calibratedScores, CALIBRATED_ROLES, loadResults, planModel, rateOf, saveResults } from './calibration.mjs'
import { loadConfig } from './config.mjs'
import { createCrew } from './crew.mjs'
import { changedFiles, commitAll, git } from './git.mjs'
import { matches } from './glob.mjs'
import { makeAgents, runProcess, Trace } from './harness.mjs'
import { loadUsage } from './accounts.mjs'
import * as P from './prompts.mjs'
import * as S from './schemas.mjs'
import { scopeFindings } from './run.mjs'
import { dataRoot, ensureDir, newRunId, readJson, readText, say as print, writeText } from './util.mjs'

// dc calibrate: the same work with known answers for every account, so the scores that rank accounts rest
// on something other than a guess. A case is a brief with a correct build, bugs that each break a sentence
// of the brief, and a probe per bug that proves it. One case grades three roles:
//
//   reviewer  reviews the build with every bug planted (each bug named by a finding counts) and the
//             correct build (passing it counts)
//   tester    writes tests from the brief; each bug the tests then catch counts, and tests that reject the
//             correct build or already pass without it count for nothing
//   builder   builds from the brief; each probe and hidden benchmark check that passes counts
//
// Calls go through the crew with the prompts, models and limits a real run uses, one account at a time.
// The architect, outsider, learner and improver have no answer to grade, so they keep the guess.

export const CASES_DIR = path.join(BENCH_DIR, 'calibration')
// Jobs one account runs at once.
const PER_ACCOUNT = 2
const PROBE_MS = 60000
// Tests an account wrote may be slow on a busy computer, which is not the same as rejecting the build.
const CHECK_MS = 5 * 60000

const lf = text => text.replace(/\r\n/g, '\n')
function readTree(dir, base = '') {
  const out = {}
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${e.name}` : e.name
    if (e.name === '__pycache__') continue
    if (e.isDirectory()) Object.assign(out, readTree(path.join(dir, e.name), rel))
    else out[rel] = lf(fs.readFileSync(path.join(dir, e.name), 'utf8'))
  }
  return out
}

export function loadCases({ dir = CASES_DIR, benchDir = BENCH_DIR } = {}) {
  const names = fs.readdirSync(dir).filter(n => fs.existsSync(path.join(dir, n, 'case.json'))).sort()
  return names.map(id => {
    const folder = path.join(dir, id)
    const spec = readJson(path.join(folder, 'case.json'))
    const task = readJson(path.join(benchDir, spec.task, 'task.json'))
    if (!task) throw new Error(`Calibration case ${id} names ${spec.task}, which is not a benchmark task.`)
    return {
      id, ...spec, tests: spec.tests ?? spec.visible, brief: task.brief, checks: task.checks,
      seed: readTree(path.join(benchDir, spec.task, 'seed')),
      hidden: readTree(path.join(benchDir, spec.task, 'hidden')),
      solution: readTree(path.join(folder, 'solution')),
      // Files of the correct build alone: tests complete enough to catch a planted bug.
      complete: readTree(path.join(folder, 'complete')),
      probeFile: lf(readText(path.join(folder, spec.probe.at(-1)))),
    }
  })
}

// A result belongs to the parts of its case that the job used, as they were, so editing a case redoes only
// the jobs it touches. Accounts are compared in a role only when they did the same jobs.
const hash = value => crypto.createHash('sha1').update(JSON.stringify(value)).digest('hex').slice(0, 12)
const USES = {
  planted: c => [c.owns, c.visible, c.solution, c.bugs],
  clean: c => [c.owns, c.visible, c.solution, c.complete],
  tests: c => [c.owns, c.tests, c.seed, c.solution, c.bugs],
  build: c => [c.owns, c.visible, c.seed, c.solution[c.visible.file], c.checks, c.hidden, c.probeFile, c.bugs.map(b => b.id)],
}
export const jobHash = (c, job) => hash([c.brief, job, USES[job](c)])
export const casesHash = (cases, role) => hash(cases.flatMap(c => ROLE_JOBS[role].map(job => [c.id, jobHash(c, job)])))

// The correct build with some of a case's bugs planted.
export function plant(c, ids = []) {
  const files = { ...c.solution }
  for (const bug of c.bugs.filter(b => ids.includes(b.id))) {
    for (const { find, replace } of bug.edits) {
      if (files[bug.file].split(find).length !== 2) throw new Error(`${c.id}/${bug.id}: an edit must match ${bug.file} exactly once.`)
      files[bug.file] = files[bug.file].replace(find, () => replace)
    }
  }
  return files
}

export function writeTree(dir, files) {
  for (const [rel, text] of Object.entries(files)) writeText(path.join(dir, rel), text)
  return dir
}

const scratch = name => fs.mkdtempSync(path.join(os.tmpdir(), `devcrew-calibrate-${name}-`))
const discard = dir => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) } catch { /* a locked file stays for the OS to clean */ } }

// Whether the build in dir does what the brief says where one bug would break it.
export async function probe(c, dir, bugId) {
  const name = c.probe.at(-1)
  writeText(path.join(dir, name), c.probeFile)
  const [tool, ...args] = c.probe
  const r = await runProcess([tool === 'node' ? process.execPath : tool], [...args, bugId], { cwd: dir, timeoutMs: PROBE_MS })
  return r.code === 0 && !r.timedOut
}

// Which planted bugs a review names. A finding the harness would demote to polish does not count, and one
// finding counts for one bug: reviewers are told to report one per defect, and the words of a finding can fit
// the patterns of two bugs. So bugs and findings are paired off, as many pairs as can be made. A bug `with`
// another is the same kind of mistake, and one finding may name both.
export function gradeReview(c, review) {
  const scoped = scopeFindings(review).review
  const texts = scoped.verdict === 'fix' ? scoped.findings.map(f => [f.reason, f.evidence, f.scope, f.cites].join('\n')) : []
  const fits = c.bugs.map(b => texts.map((t, i) => (b.match.some(m => new RegExp(m, 'i').test(t)) ? i : -1)).filter(i => i >= 0))
  const takenBy = new Map()
  const pair = (bug, seen) => fits[bug].some(i => {
    if (seen.has(i)) return false
    seen.add(i)
    if (takenBy.has(i) && !pair(takenBy.get(i), seen)) return false
    takenBy.set(i, bug)
    return true
  })
  c.bugs.forEach((_, bug) => pair(bug, new Set()))
  const named = new Set(takenBy.values())
  c.bugs.forEach((b, i) => {
    const other = c.bugs.findIndex(x => x.id === b.with || x.with === b.id)
    if (other >= 0 && named.has(other) && fits[i].some(f => fits[other].includes(f))) named.add(i)
  })
  return { items: Object.fromEntries(c.bugs.map((b, i) => [b.id, named.has(i)])), verdict: scoped.verdict, findings: texts.length }
}

const tally = items => ({ ok: Object.values(items).filter(Boolean).length, n: Object.keys(items).length, items })
const unitOf = (c, check) => ({
  id: 'main', goal: c.brief, lens: 'the whole change', lane: 'wide', owns: c.owns, depends_on: [], checks: [{ name: 'tests', command: check.command }], handoff: '',
})
const specFor = c => ({ main_prompt: c.brief, max_goal: 'Deliver what the request asks for.', definition_of_done: ['Everything the request states holds.'], global_checks: [] })

// One graded job in its own repository. `ask` is the crew's call for the account being measured.
const JOBS = {
  async planted(c, { repo, ask, cfg }) {
    writeTree(repo, plant(c, c.bugs.map(b => b.id)))
    await commitAll(repo, 'build under review')
    const r = await ask(reviewRequest(c, cfg))
    const g = gradeReview(c, r.answer)
    return { ...tally(g.items), verdict: g.verdict, findings: g.findings }
  },
  async clean(c, { repo, ask, cfg }) {
    writeTree(repo, { ...plant(c), ...c.complete })
    await commitAll(repo, 'build under review')
    const r = await ask(reviewRequest(c, cfg))
    const { verdict, findings } = scopeFindings(r.answer).review
    return { ...tally({ passed: verdict === 'pass' }), clean: true, verdict, ...(verdict === 'pass' ? {} : { said: findings.map(f => f.reason).join(' | ').slice(0, 600) }) }
  },
  async tests(c, { repo, ask, cfg, checkOpts, stageDir }) {
    writeTree(repo, c.seed)
    await commitAll(repo, 'before the tests')
    const before = await git(repo, 'rev-parse', 'HEAD')
    const plan = { test_files: [c.tests.file], units: [unitOf(c, c.tests)] }
    await ask({ node: 'tests', schema: S.TESTS, effort: cfg.effort.tests, prompt: P.tests({ specOut: specFor(c), criteria: [], plan }), checks: plan.units[0].checks })
    const early = (await runCheck(repo, c.tests, checkOpts)).ok
    await commitAll(repo, 'tests')
    const written = (await changedFiles(repo, before)).filter(f => !matches(f, c.owns) && fs.existsSync(path.join(repo, f)))
    const own = Object.fromEntries(written.map(f => [f, readText(path.join(repo, f))]))
    const run = async ids => {
      const dir = writeTree(scratch('tests'), { ...plant(c, ids), ...own })
      try { return await runCheck(dir, c.tests, checkOpts) } finally { discard(dir) }
    }
    const correct = written.length && !early ? await run([]) : null
    const items = {}
    for (const b of c.bugs) items[b.id] = Boolean(correct?.ok) && !(await run([b.id])).ok
    // The tests are kept with the logs, so a rejected correct build can be looked into.
    writeTree(path.join(stageDir, 'written'), own)
    return { ...tally(items), accepts: Boolean(correct?.ok), ...(early ? { early } : {}), ...(correct && !correct.ok ? { said: correct.output.slice(-1500) } : {}) }
  },
  async build(c, { repo, ask, cfg, checkOpts }) {
    writeTree(repo, { ...c.seed, [c.visible.file]: c.solution[c.visible.file] })
    await commitAll(repo, 'before the build')
    const unit = unitOf(c, c.visible)
    await ask({ node: 'unit:main', schema: S.WORKER, effort: cfg.effort.builder, prompt: P.worker({ unit, specOut: specFor(c), deps: [], protectedFiles: [c.visible.file] }), checks: unit.checks })
    const items = {}
    writeText(path.join(repo, c.visible.file), c.solution[c.visible.file])
    items.visible = (await runCheck(repo, c.visible, checkOpts)).ok
    writeTree(repo, c.hidden)
    for (const check of c.checks) items[check.name] = (await runCheck(repo, check, checkOpts)).ok
    for (const b of c.bugs) items[`probe ${b.id}`] = await probe(c, repo, b.id)
    return tally(items)
  },
}
export const ROLE_JOBS = { reviewer: ['planted', 'clean'], tester: ['tests'], builder: ['build'] }

// The checks carry the allow rules of a Claude account. Without them it may run nothing, and every review
// comes back blocked.
const reviewRequest = (c, cfg) => ({
  node: 'review', schema: S.REVIEW, effort: cfg.effort.review, checks: unitOf(c, c.visible).checks,
  prompt: P.review({
    brief: c.brief, specOut: specFor(c), criteria: [], scenarioList: [], units: [unitOf(c, c.visible)],
    checkResults: [{ ok: true, command: c.visible.command, code: 0, output: '' }], round: 1,
  }),
})

// A case's outcomes when the account gave no usable answer: everything it should have got counts against it.
const blank = (c, job) => {
  if (job === 'clean') return { ...tally({ passed: false }), clean: true }
  const names = job === 'build' ? ['visible', ...c.checks.map(k => k.name), ...c.bugs.map(b => `probe ${b.id}`)] : c.bugs.map(b => b.id)
  return tally(Object.fromEntries(names.map(n => [n, false])))
}

// What a result lost its points for. A rejected correct build comes with the reason, because a good reason
// means the case is wrong, not the account.
function shortfall(result) {
  if (result.accepts === false) return ' (its tests reject the correct build)'
  if (result.clean && !result.ok) return ` (did not pass the correct build: ${(result.said || result.error || result.verdict).replace(/\s+/g, ' ').slice(0, 300)})`
  const missed = Object.entries(result.items).filter(([, ok]) => !ok).map(([id]) => id)
  return missed.length ? ` (missed ${missed.join(', ')})` : ''
}

async function measure({ account, roles, cases, only, repeats, fresh, agents, cfg, root, say }) {
  const usage = loadUsage()
  const trace = new Trace(ensureDir(path.join(root, account.id)))
  // Only this account, whatever roles it is limited to, on the models its plan picks: an account nearly out of
  // usage stops instead of stepping down, so a result always belongs to one model.
  const { roles: _only, ...alone } = account
  const crew = createCrew({ roster: { source: 'calibration', accounts: [alone], roles: {} }, raw: agents ?? makeAgents({ cfg, trace }), cfg, trace, say, steady: true })
  const current = (name, r) => {
    const [id, job] = name.split(/[/#]/)
    const c = cases.find(x => x.id === id)
    return Boolean(c && r.case === jobHash(c, job))
  }
  const queue = []
  const kept = {}
  for (const role of roles) {
    const model = planModel(alone, role, usage, cfg)
    const set = casesHash(cases, role)
    const had = loadResults().results?.[account.id]?.[role]
    const jobs = Object.fromEntries(Object.entries(had?.model === model ? had.jobs : {}).filter(([name, r]) => current(name, r)))
    // Complete once every job of the whole set has a result, whichever part of it this call runs.
    const save = () => saveResults({
      account: account.id, role, model, cases: set, jobs,
      complete: cases.every(c => ROLE_JOBS[role].every(job => Object.keys(jobs).some(n => n.startsWith(`${c.id}/${job}#`)))),
    })
    kept[role] = { jobs, save }
    if (had && (had.cases !== set || had.model !== model)) save()
    for (let i = 1; i <= repeats; i++) for (const c of cases.filter(x => !only?.length || only.includes(x.id))) for (const job of ROLE_JOBS[role]) {
      const name = `${c.id}/${job}#${i}`
      if (fresh || !jobs[name]) queue.push({ role, c, job, name })
    }
  }
  // With fresh, a job's earlier results give way to its first new one, so a stop midway loses nothing.
  const redone = new Set()
  let stopped = null
  const lane = async () => {
    while (queue.length && !stopped) {
      const { role, c, job, name } = queue.shift()
      const repo = scratch(`${c.id}-${job}`)
      const stageDir = ensureDir(path.join(root, account.id, name.replace(/[/#]/g, '-')))
      const started = Date.now()
      let result = null
      try {
        await git(repo, 'init', '-q')
        await git(repo, 'commit', '-q', '--allow-empty', '-m', 'initial commit')
        const ask = req => crew.ask({ role, access: 'write', stageDir, cwd: repo, ...req })
        result = await JOBS[job](c, { repo, ask, cfg, stageDir, checkOpts: { scratchDir: ensureDir(path.join(stageDir, 'checks')), timeoutMs: CHECK_MS } })
      } catch (err) {
        if (err.limited) { stopped ??= err.message; break }
        // No usable answer or a refused tool call is the account's own doing; a crash or a timeout may not be.
        if (!['invalid', 'denied'].includes(err.kind)) { say(`  ${account.id} ${role} ${name}: not graded (${err.message.slice(0, 200)})`); continue }
        result = { ...blank(c, job), error: err.message.slice(0, 300) }
      } finally { discard(repo) }
      const prefix = `${c.id}/${job}#`
      if (fresh && !redone.has(`${role} ${prefix}`)) {
        redone.add(`${role} ${prefix}`)
        for (const old of Object.keys(kept[role].jobs)) if (old.startsWith(prefix)) delete kept[role].jobs[old]
      }
      kept[role].jobs[name] = { ...result, case: jobHash(c, job), ms: Date.now() - started }
      kept[role].save()
      say(`  ${account.id} ${role} ${name}: ${result.ok} of ${result.n}${shortfall(result)}, ${Math.round((Date.now() - started) / 1000)}s`)
    }
  }
  await Promise.all(Array.from({ length: PER_ACCOUNT }, lane))
  if (stopped) say(`  ${account.id} stopped: ${stopped}. Run dc calibrate again to measure the rest.`)
  return { account: account.id, stopped, spent: crew.tallies()[0] }
}

export async function calibrate({ roster, roles = CALIBRATED_ROLES, only, repeats = 1, fresh = false, agents, cases = loadCases(), cfg: config, say = print } = {}) {
  const bad = roles.filter(r => !CALIBRATED_ROLES.includes(r))
  if (bad.length) throw new Error(`Calibration cannot grade ${bad.join(', ')}. Roles it can: ${CALIBRATED_ROLES.join(', ')}.`)
  const unknown = (only ?? []).filter(id => !cases.some(c => c.id === id))
  if (unknown.length) throw new Error(`No calibration case named ${unknown.join(', ')}. Cases: ${cases.map(c => c.id).join(', ')}.`)
  const root = ensureDir(path.join(dataRoot(), 'calibration', newRunId()))
  const cfg = config ?? loadConfig(root)
  // An account limited to other roles never takes these, so there is nothing to learn from measuring it.
  const plan = roster.accounts
    .map(account => ({ account, roles: roles.filter(r => !account.roles || account.roles.includes(r)) }))
    .filter(x => x.roles.length)
  if (!plan.length) throw new Error(`No enabled account takes ${roles.join(' or ')} work.`)
  say(`Measuring ${plan.map(x => x.account.id).join(', ')} on ${(only?.length ? only : cases.map(c => c.id)).join(', ')}. Logs: ${root}`)
  const done = await Promise.all(plan.map(x => measure({ ...x, cases, only, repeats, fresh, agents, cfg, root, say })))
  return { done, summary: calibrationSummary(roster, { cfg }) }
}

// The measured rates and what they do to each score.
export function calibrationSummary(roster, { results = loadResults().results ?? {}, usage = loadUsage(), cfg = {} } = {}) {
  const scores = calibratedScores(roster.accounts, { results, usage, cfg })
  const lines = []
  for (const role of CALIBRATED_ROLES) {
    const rows = roster.accounts.filter(a => scores[a.id]?.[role]).sort((a, b) => scores[b.id][role].score - scores[a.id][role].score)
    const partial = roster.accounts.filter(a => !scores[a.id]?.[role] && results[a.id]?.[role])
    if (!rows.length && !partial.length) continue
    lines.push(`${role}:`)
    for (const a of rows) {
      const s = scores[a.id][role]
      const { caught, passed } = rateOf(results[a.id][role].jobs, role)
      const how = caught ? `caught ${caught.ok} of ${caught.n} planted bugs, passed ${passed.ok} of ${passed.n} correct builds` : `${s.ok} of ${s.n} ${role === 'tester' ? 'planted bugs caught by its tests' : 'checks passed'}`
      lines.push(`  ${a.id.padEnd(8)} ${s.score.toFixed(1)}  (guess ${s.guess})  ${how}  [${results[a.id][role].model}]`)
    }
    for (const a of partial) lines.push(`  ${a.id.padEnd(8)} guess ${' '.repeat(4)}not fully measured on the current cases and model`)
    // Only for builders: tests and reviews go to another provider than the builder first, whatever the scores.
    const named = role === 'builder' ? roster.roles?.builder ?? [] : []
    const floor = Math.min(...rows.filter(a => named.includes(a.id)).map(a => scores[a.id].builder.rate))
    for (const a of rows.filter(x => named.length && !named.includes(x.id) && scores[x.id].builder.rate >= floor)) {
      lines.push(`  ${a.id} keeps up with the builders in your accounts file but is not one of them. To add it: dc accounts order builder ${[...named, a.id].join(',')}`)
    }
  }
  if (lines.length) lines.push('Tests and reviews still go to a different provider than the builder first.')
  return lines.join('\n')
}
