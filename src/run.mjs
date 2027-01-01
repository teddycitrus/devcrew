import fs from 'node:fs'
import path from 'node:path'
import * as P from './prompts.mjs'
import * as S from './schemas.mjs'
import { loadConfig } from './config.mjs'
import { validatePlan, schedule, foreignReferences } from './graph.mjs'
import { matches } from './glob.mjs'
import { gate, envelope } from './gate.mjs'
import { runCheck, scopeCheck, commitMessage, classifyRed, TEST_FILE } from './checks.mjs'
import { git, gitTry, isRepoRoot, isClean, commitAll, changedFiles, excludeArtifacts, ARTIFACTS } from './git.mjs'
import { readConstraints, addConstraints, appendHistory, unitRollbacks, rollbackRateFor } from './memory.mjs'
import { Trace, makeAgents, runProcess, resolveCli, BILLING_KEYS } from './harness.mjs'
import { loadRoster, autoParallel, builderPool, signedOutLines, ROLES } from './accounts.mjs'
import { createCrew } from './crew.mjs'
import { overlay, steeringFor } from './overlay.mjs'
import { budgetStatus, spendOf } from './budget.mjs'
import { describeWindows } from './limits.mjs'
import { failureSignature, diffLines, summarize, stuck } from './trajectory.mjs'
import { summarizeTrace, formatTraceSummary } from './report.mjs'
import { ensureDir, list, newRunId, readJson, readText, runsRoot, say, tail, writeJson, writeText } from './util.mjs'

async function pool(items, limit, fn) {
  const out = []
  let next = 0
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  })
  await Promise.all(lanes)
  return out
}

// Interpreter and tool caches, by the same list that keeps untracked ones out of every commit.
const ARTIFACT_DIRS = ARTIFACTS.filter(p => p.endsWith('/')).map(p => p.slice(0, -1))
const ARTIFACT_FILES = ARTIFACTS.filter(p => !p.endsWith('/'))
  .map(p => new RegExp('^' + p.replace(/[.+^$(){}|\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i'))
export function isArtifact(file) {
  const parts = String(file).replace(/\\/g, '/').split('/')
  return parts.slice(0, -1).some(d => ARTIFACT_DIRS.includes(d)) || ARTIFACT_FILES.some(re => re.test(parts.at(-1)))
}

// A project can have such caches committed (a tracked __pycache__). Running the checks rewrites them, and
// committing that is nobody's work: from the test writer it makes a cache file a protected check, and from
// a unit it is a scope violation no worker can avoid, because the checks it must run rewrite the file. So
// tracked artifacts go back to their committed bytes before the harness commits, unless `owns` covers
// them (a unit may be asked to remove them).
export async function commitWork(dir, message, owns = []) {
  const dirty = (await gitTry(dir, '-c', 'core.quotepath=off', 'diff', '--name-only', '--diff-filter=MDT', 'HEAD')).stdout
    .split(/\r?\n/).map(f => f.trim()).filter(f => f && isArtifact(f) && !matches(f, owns ?? []))
  if (dirty.length) await gitTry(dir, 'checkout', 'HEAD', '--', ...dirty)
  return commitAll(dir, message)
}

// Splits a review's findings by what they rest on. A finding with basis "beyond" (inputs and limits the
// request never mentions) is not sent back; it joins optional_polish. A fix with nothing left is a pass,
// which the caller still checks for evidence. Answers without a basis keep every finding.
export function scopeFindings(review) {
  const kept = []
  const demoted = []
  for (const f of review.findings ?? []) (f.basis === 'beyond' ? demoted : kept).push(f)
  const polish = [...(review.optional_polish ?? []), ...demoted.map(f => `${f.reason} (beyond the request)`)]
  const verdict = review.verdict === 'fix' && demoted.length && !kept.length ? 'pass' : review.verdict
  return { review: { ...review, verdict, findings: kept, optional_polish: polish }, demoted }
}

// The same rule for the review of one wide unit: a return with basis "beyond" is a pass with a note. Run
// 20261130-145123-74cf returned finished work over an id of more than 4300 digits, which left the unit
// held and cost a fix unit and two more review rounds.
export function scopeUnitReview(review) {
  if (review.verdict !== 'return' || review.basis !== 'beyond') return { review, polish: null }
  return { review: { ...review, verdict: 'pass' }, polish: `${review.reason} (beyond the request)` }
}

export async function prepareProject(project) {
  ensureDir(project)
  if (!(await isRepoRoot(project))) {
    const entries = fs.readdirSync(project).filter(name => name !== '.git')
    if (entries.length) {
      throw new Error(`${project} is not the root of a git repository. Run git init and commit your files first, so DevCrew can build on branches without touching them.`)
    }
    await git(project, 'init', '-q')
  }
  if ((await gitTry(project, 'rev-parse', '--verify', 'HEAD')).code !== 0) {
    if (!(await isClean(project))) throw new Error('The repository has no commits yet. Commit your files first.')
    await git(project, 'commit', '-q', '--allow-empty', '-m', 'initial commit')
  }
  if (!(await isClean(project))) {
    throw new Error('The project has uncommitted changes. Commit or stash them first; DevCrew builds on branches from your last commit.')
  }
  return git(project, 'rev-parse', '--abbrev-ref', 'HEAD')
}

// Two Claude accounts on the same login share one usage pool, so splitting work between them buys nothing.
async function warnSharedLogin(roster) {
  const claudes = roster.accounts.filter(a => a.provider === 'claude')
  if (claudes.length < 2) return
  const who = async a => {
    try {
      const r = await runProcess(resolveCli('claude'), ['auth', 'status', '--json'], { env: a.configDir ? { CLAUDE_CONFIG_DIR: a.configDir } : {}, unset: BILLING_KEYS, timeoutMs: 20000 })
      return JSON.parse(r.stdout)
    } catch { return null }
  }
  const logins = await Promise.all(claudes.map(who))
  const seen = new Map()
  claudes.forEach((a, i) => {
    const l = logins[i]
    if (!l?.email) return
    const key = `${l.email}|${l.orgId}`
    if (seen.has(key)) say(`Warning: ${seen.get(key)} and ${a.label} share a login, so they share one usage pool. Log ${a.label} in to its own account (CLAUDE_CONFIG_DIR=${a.configDir ?? '~/.claude'} claude auth login).`)
    else seen.set(key, a.label)
  })
}

function printPlan(units) {
  const width = Math.max(...units.map(u => u.id.length))
  for (const u of units) {
    const waits = u.depends_on.length ? `waits on ${u.depends_on.map(d => `${d.unit} (${d.consumes})`).join(', ')}` : 'starts immediately'
    say(`  ${u.id.padEnd(width)}  ${u.lane.padEnd(9)}  ${u.lens}; ${waits}`)
  }
}

function runDirOf(runId) {
  return path.join(runsRoot(), runId)
}

function loadState(runId) {
  const state = readJson(path.join(runDirOf(runId), 'state.json'))
  if (!state) throw new Error(`No run named ${runId}. See devcrew runs.`)
  return state
}

export async function newRun({ project, brief, agents, interactive = process.stdin.isTTY, ask, budget, use }) {
  const root = path.resolve(project)
  const base = await prepareProject(root)
  const runId = newRunId()
  const runDir = ensureDir(runDirOf(runId))
  const state = {
    version: 2, runId, project: root, ...(process.env.DEVCREW_EVAL === '1' ? { eval: true } : {}), base, branch: `devcrew/${runId}`, status: 'running', brief,
    started: new Date().toISOString(), budget: budget ?? null, ...(use?.length ? { use } : {}), nodes: {}, units: {}, unitStates: {},
    handoffs: {}, replanCount: {}, learn: { corrections: [], replans: [], findings: [] }, skipped: [],
    pid: process.pid,
  }
  writeText(path.join(runDir, 'brief.txt'), brief)
  writeJson(path.join(runDir, 'state.json'), state)
  say(`Run ${runId}`)
  say(`Project: ${root} (base branch ${base})`)
  say(`Trace and handoffs: ${runDir}`)
  return execute({ state, agents, interactive, ask })
}

// Continue a failed or interrupted run. Finished nodes come back from their saved outputs;
// units keep their worktrees, sessions, returns and attempt history.
// A larger budget reopens work the old budget skipped, even on a run that already finished.
export async function resume(runId, { agents, interactive = process.stdin.isTTY, ask, force = false, budget, use } = {}) {
  const state = loadState(runId)
  if (state.status === 'shipped' || state.status === 'dropped') throw new Error(`Run ${runId} is ${state.status}; there is nothing to resume.`)
  if (use?.length) {
    state.use = use
    say(`${runId} now uses only ${use.join(', ')}.`)
  }
  if (budget) {
    state.budget = { ...(state.budget ?? {}), ...budget }
    say(`Budget for ${runId} is now ${JSON.stringify(state.budget)}.`)
  }
  // Work stopped by the budget, a usage limit or a crashed review step was never judged, so it reopens.
  const unjudged = u => ['skipped', 'blocked', 'paused'].includes(u.status) ||
    ((u.status === 'held' || u.status === 'failed') && (u.infra || /^The review step failed/.test(u.reason ?? '')))
  const reopen = Object.entries(state.units ?? {}).filter(([, u]) => unjudged(u)).map(([id]) => id)
  if (state.status === 'awaiting-approval' && !(budget && (reopen.length || state.skipped?.length))) {
    say(readText(path.join(runDirOf(runId), 'report.md')))
    say(`Run ${runId} already finished. Ship it with devcrew ship ${runId}.`)
    return state
  }
  for (const id of reopen) delete state.units[id]
  if (reopen.length) {
    say(`Reopening ${reopen.join(', ')}.`)
    // The final touches described the old set of merged units.
    delete state.nodes['06-walkthrough']
    delete state.nodes['06-learn']
  }
  state.skipped = []
  delete state.paused
  if (!force && state.status === 'running' && state.pid !== process.pid && isAlive(state.pid)) {
    throw new Error(`Run ${runId} is still running in process ${state.pid}. Wait for it, or pass --force if that process is something else.`)
  }
  state.status = 'running'
  state.pid = process.pid
  state.resumes = (state.resumes ?? 0) + 1
  say(`Resuming ${runId} (resume ${state.resumes}).`)
  return execute({ state, agents, interactive, ask })
}

async function execute({ state, agents: injected, interactive, ask }) {
  const { runId, project, base, brief } = state
  const runDir = runDirOf(runId)
  const cfg = loadConfig(project)
  if (state.budget) cfg.budget = { ...cfg.budget, ...state.budget }
  const trace = new Trace(runDir)
  const raw = injected ?? makeAgents({ cfg, trace })
  // Harness: every call goes through the crew, which picks the account for its role, meters it in one
  // place (so faked and real agents count the same way), and moves work on when an account hits its limit.
  // The accounts turned on in your accounts file, or only those named for this run (--use).
  const roster = loadRoster(cfg, { use: state.use ?? null })
  if (state.use) say(`This run uses only ${state.use.join(', ')}.`)
  const crew = createCrew({ roster, raw, cfg, trace, say, startWindows: state.windowsAtStart ?? null })
  // Where every account's usage windows stood when the run began, so its rise is measured from there.
  if (!state.windowsAtStart) state.windowsAtStart = crew.windowsAtStart()
  if (cfg.maxParallel === 'auto') cfg.maxParallel = autoParallel(roster, crew.scoring())
  const builders = builderPool(roster, crew.scoring())
  // The architect cuts the plan knowing how much building capacity there is; tests and reviews come
  // from a different provider than the main builder where the roster allows it.
  const builderNote = `${builders.length} builder account(s) (${builders.map(a => a.label).join(', ')}) can run up to ${cfg.maxParallel} units at once.`
  const mainBuilders = () => builders.slice(0, 1).map(a => a.id)
  // Writing nodes on a Claude account get the allow and deny rules of every known check.
  let fallbackChecks = []
  // Every call carries the harness overlay's guidance for its node kind.
  const call = req => crew.ask({ checks: fallbackChecks, ...req, prompt: req.prompt + steeringFor(req.node), ...(req.freshPrompt ? { freshPrompt: req.freshPrompt + steeringFor(req.node) } : {}) })
  const who = role => crew.label(role)
  if (!state.crewShown) {
    say(`Crew (${roster.source === 'default' ? 'default' : roster.source}): ${ROLES.map(r => `${r} ${who(r)}`).join(', ')}.`)
    for (const [id, why] of crew.downList()) say(`  ${id} goes last: ${why}.`)
    for (const line of signedOutLines(roster)) say(`  ${line}`)
    for (const p of overlay().problems) say(`  Harness overlay: ${p}; ignored.`)
    state.crewShown = true
  }
  // A provider usage limit pauses the run: nothing new starts, and the run stops once in-flight work ends.
  const pause = err => {
    if (!state.paused) { state.paused = err.message; save(); say(`Paused: ${err.message}`) }
    return { status: 'paused', reason: err.message }
  }
  const stopIfPaused = () => {
    if (state.paused) throw new Error(`${state.paused}\nThe run is paused. Continue it with devcrew resume ${runId} once the limit resets.`)
  }
  const save = () => writeJson(path.join(runDir, 'state.json'), state)
  const stage = name => ensureDir(path.join(runDir, name))
  const checkOpts = { scratchDir: stage('checks'), timeoutMs: cfg.timeoutMinutes.check * 60000 }
  // A check that ran out of time before any work and again after it says the limit is too low for it, or
  // that it hangs, and no builder can fix either. It gets one run at three times the limit, and keeps that
  // limit for the rest of the run if it finishes. One that does not finish may be this attempt's own endless
  // loop, so the next attempt gets a longer run too, and after two in vain the check is taken to hang. Run 20270101-004802-000c used nearly all of its 10 minutes.
  const runAll = async (cwd, checks, { extend = true } = {}) => {
    const out = []
    for (const c of checks) {
      const limit = state.checkLimits?.[c.command] ?? checkOpts.timeoutMs
      let r = await runCheck(cwd, c, { ...checkOpts, timeoutMs: limit })
      if (extend && r.code === 'timeout' && state.slowBefore?.includes(c.command) && !state.checkLimits?.[c.command] && (state.longRunsInVain?.[c.command] ?? 0) < 2) {
        say(`  ${c.command} ran out of time before any work too, so it gets one run of ${Math.round(limit * 3 / 60000)} minutes.`)
        r = await runCheck(cwd, c, { ...checkOpts, timeoutMs: limit * 3 })
        if (r.code === 'timeout') state.longRunsInVain = { ...(state.longRunsInVain ?? {}), [c.command]: (state.longRunsInVain?.[c.command] ?? 0) + 1 }
        else state.checkLimits = { ...(state.checkLimits ?? {}), [c.command]: limit * 3 }
        trace.log({ node: 'check-limit', command: c.command, ms: r.ms, finished: r.code !== 'timeout' })
        save()
      }
      out.push(r)
    }
    return out
  }
  const budgetNow = () => budgetStatus(trace, cfg.budget, { codexUsdPerMTok: cfg.codexUsdPerMTok })
  const skip = what => {
    const reason = `Skipped ${what}: ${budgetNow().reasons.join('; ')}`
    if (!state.skipped.includes(reason)) state.skipped.push(reason)
    save()
    say(reason)
  }
  // A node runs once. Its output is saved, and a resumed run reads it back instead of paying again.
  const node = async (name, fn, { cache = true } = {}) => {
    const outFile = path.join(runDir, name, 'output.json')
    if (cache && state.nodes[name] === 'done') {
      const saved = readJson(outFile)
      if (saved !== null) { trace.log({ node: name, event: 'cached' }); return saved }
    }
    const started = Date.now()
    trace.log({ node: name, event: 'start' })
    try {
      const out = await fn(stage(name))
      trace.log({ node: name, event: 'end', ms: Date.now() - started })
      if (cache) { writeJson(outFile, out ?? null); state.nodes[name] = 'done'; save() }
      return out
    } catch (err) {
      trace.log({ node: name, event: 'error', error: err.message })
      throw err
    }
  }
  save()
  if (!injected) await warnSharedLogin(roster)

  try {
    // Intake, a code node: what earlier runs taught this project, and what is in it now.
    const constraints = readConstraints(project)
    const rollbackStats = await unitRollbacks(project)
    const files = (await git(project, 'ls-files')).split(/\r?\n/).filter(Boolean).slice(0, 300).join('\n')
    if (constraints.length) say(`Loaded ${constraints.length} constraint(s) from earlier runs.`)
    await excludeArtifacts(project)
    const wtRoot = ensureDir(path.join(runDir, 'wt'))
    const integ = path.join(wtRoot, '_integration')
    if (!fs.existsSync(integ)) {
      const exists = (await gitTry(project, 'rev-parse', '--verify', `refs/heads/${state.branch}`)).code === 0
      if (exists) await git(project, 'worktree', 'add', '-q', integ, state.branch)
      else await git(project, 'worktree', 'add', '-q', '-b', state.branch, integ, base)
    }
    await gitTry(integ, 'merge', '--abort')

    // Spec: the architect turns the request into a buildable, checkable spec.
    say(`${who('architect')} is writing the spec.`)
    const specOut = await node('01-spec', dir => call({
      node: 'spec', stageDir: dir, cwd: project, prompt: P.spec({ brief, constraints, files }),
      schema: S.SPEC, effort: cfg.effort.spec,
    }).then(r => r.answer))
    fallbackChecks = specOut.global_checks
    state.title = specOut.title
    state.commitMessage = commitMessage(specOut.commit_message, specOut.title)
    save()
    say(`Spec: ${specOut.title}`)
    say(list(specOut.definition_of_done))

    // Acceptance: the outsider reads the brief as a product reviewer. It never sees code.
    say(`${who('outsider')} is writing acceptance criteria and looking for gaps.`)
    let acc
    try {
      acc = await node('02-acceptance', dir => call({
        node: 'acceptance', stageDir: dir, cwd: dir, prompt: P.acceptance({ brief, specOut }),
        schema: S.ACCEPTANCE, effort: cfg.effort.outsider,
      }).then(r => r.answer))
    } catch (err) {
      if (err.limited) { pause(err); stopIfPaused() }
      say(`Acceptance criteria were unavailable, so the definition of done stands in for them. ${err.message}`)
      acc = { criteria: specOut.definition_of_done.map((text, i) => ({ id: `d${i + 1}`, text, kind: 'requirement' })), journey: '', tradeoff: '', gaps: [] }
    }
    // Gaps Pro found: asked once when someone is there to answer, otherwise recorded as assumptions.
    if (acc.gaps.length && state.gapAnswer === undefined) {
      let answer = ''
      if (interactive && ask) {
        say('The acceptance review found gaps in the spec:')
        say(list(acc.gaps))
        answer = (await ask('Answer them in one line, or press Enter to treat them as assumptions: ')).trim()
      }
      state.gapAnswer = answer
      state.assumptions = answer ? [] : acc.gaps
      save()
    }
    const criteria = [
      ...acc.criteria.map(c => `[${c.kind}] ${c.text}`),
      ...(acc.gaps.length ? (state.gapAnswer ? [`[answered by you] ${state.gapAnswer}`] : acc.gaps.map(g => `[assumption] ${g}: take the simplest reading that satisfies the request`)) : []),
    ]

    // Split, then validate in code. The validator sends the plan back until it holds.
    let plan
    let errors = []
    let previous = null
    for (let i = 0; i <= cfg.splitRetries; i++) {
      say(i ? `${who('architect')} is fixing ${errors.length} problem(s) in the plan.` : `${who('architect')} is splitting the work into units.`)
      const prevErrors = errors
      const prevPlan = previous
      plan = await node(`03-split-${i + 1}`, dir => call({
        node: 'split', stageDir: dir, cwd: project,
        prompt: P.split({ specOut, criteria, constraints, files, previousErrors: prevErrors, previousPlan: prevPlan, builders: builderNote }),
        schema: S.PLAN, effort: cfg.effort.split,
      }).then(r => r.answer))
      errors = validatePlan(plan.units, { protectedFiles: plan.test_files })
      trace.log({ node: 'validate-plan', attempt: i + 1, errors })
      if (!errors.length) break
      if (errors.length) errors.forEach(e => say(`  sent back: ${e}`))
      previous = plan
    }
    if (errors.length) throw new Error(`The plan still fails validation:\n${list(errors)}`)
    writeJson(path.join(runDir, 'plan.json'), plan)
    fallbackChecks = [...specOut.global_checks, ...plan.units.flatMap(u => u.checks)]
    say(`Plan: ${plan.units.length} unit(s). ${plan.rationale}`)
    printPlan(plan.units)

    // Fan out with no edge between them: the tester writes the checks, the outsider designs QA scenarios.
    say(`${who('tester')} is writing the checks first while ${who('outsider')} designs QA scenarios.`)
    if (!state.beforeTests) { state.beforeTests = await git(integ, 'rev-parse', 'HEAD'); save() }
    const [, scenarioList] = await Promise.all([
      node('04-tests', dir => call({
        node: 'tests', stageDir: dir, cwd: integ, prompt: P.tests({ specOut, criteria, plan }),
        schema: S.TESTS, effort: cfg.effort.tests, avoid: mainBuilders(),
      }).then(r => r.answer)),
      node('04-scenarios', dir => call({
        node: 'scenarios', stageDir: dir, cwd: dir, prompt: P.scenarios({ brief, specOut, criteria }),
        schema: S.SCENARIOS, effort: cfg.effort.outsider,
      }).then(r => r.answer.scenarios)).catch(err => { if (err.limited) { pause(err); return [] } say(`QA scenarios unavailable: ${err.message}`); return [] }),
    ])
    stopIfPaused()
    // Protected files come only from the test writer's own commits, never from merged unit work.
    const writerCommit = async msg => {
      const base = await git(integ, 'rev-parse', 'HEAD')
      await commitWork(integ, msg)
      const files = await changedFiles(integ, base)
      // A run interrupted between the first commit and this save still has only test commits so far.
      state.testWriterFiles ??= Object.keys(state.units).length ? (state.protectedFiles ?? []) : await changedFiles(integ, state.beforeTests)
      state.testWriterFiles = [...new Set([...state.testWriterFiles, ...files])]
      state.protectedFiles = [...new Set([...plan.test_files, ...state.testWriterFiles.filter(f => TEST_FILE.test(f))])]
      save()
      return state.protectedFiles
    }
    let protectedFiles = await writerCommit('added acceptance tests')

    // Code node: every check must fail now, and fail because the feature is missing.
    // Checks broken for another reason go back to the test writer (twice at most).
    for (let fix = 0; !state.testsChecked && !Object.keys(state.units).length; fix++) {
      const problems = []
      const redNow = new Set()
      const slow = new Set()
      for (const u of plan.units.filter(x => x.lane !== 'hard')) {
        for (const c of await runAll(integ, u.checks, { extend: false })) {
          if (c.ok) { say(`  Note: ${u.id}'s check "${c.command}" passes before any work, so it cannot fail it.`); continue }
          redNow.add(c.command)
          if (c.code === 'timeout') slow.add(c.command)
          const verdict = classifyRed(c, { testFiles: protectedFiles, owned: plan.units.flatMap(x => x.owns) })
          if (verdict.wrong) problems.push({ unit: u.id, command: c.command, why: verdict.why, output: tail(c.output, 600) })
        }
      }
      // A unit's test that needs a file only a later or parallel unit writes is red for the right
      // reason now and stays red after the unit's own work, so it would hold that unit.
      const inRepo = f => fs.existsSync(path.join(integ, f))
      const contents = Object.fromEntries(protectedFiles.filter(inRepo).map(f => [f, readText(path.join(integ, f))]))
      problems.push(...foreignReferences(plan.units, { testFiles: protectedFiles, contents, exists: inRepo }))
      trace.log({ node: `precheck-${fix + 1}`, problems: problems.map(p => `${p.command}: ${p.why}`) })
      state.testProblems = problems
      state.redBefore = [...redNow]
      state.slowBefore = [...slow]
      save()
      if (!problems.length) break
      problems.forEach(p => say(`  ${p.command} fails for the wrong reason: ${p.why}.`))
      // A missing package is the environment, not the test. Someone who is there can install it
      // (asked once); otherwise the test writer replaces it, and the report says so.
      const missing = [...new Set(problems.map(p => p.why.match(/not installed \((.+)\)$/)?.[1] ?? (/framework itself/.test(p.why) ? 'the test framework' : null)).filter(Boolean))]
      if (missing.length && state.depsAnswer === undefined) {
        state.depsAnswer = interactive && ask
          ? (await ask(`The checks need packages that are not installed: ${missing.join(', ')}. Install them and press Enter to recheck, or type replace to have the test writer avoid them: `)).trim().toLowerCase()
          : 'replace'
        if (state.depsAnswer === 'replace') (state.assumptions ??= []).push(`Not installed, so the checks avoid them: ${missing.join(', ')}.`)
        save()
        if (state.depsAnswer !== 'replace') { fix--; continue }
      }
      if (fix >= 2) { say('  The test writer could not fix these. Affected units will likely be held.'); break }
      if (budgetNow().over) { skip('test repair'); break }
      say('Returning the broken checks to the test writer.')
      await node(`04-tests-fix-${fix + 1}`, dir => call({
        node: 'tests-fix', stageDir: dir, cwd: integ, prompt: P.testsFix({ problems, plan }),
        schema: S.TESTS, effort: cfg.effort.tests, avoid: mainBuilders(),
      }).then(r => r.answer))
      protectedFiles = await writerCommit('fixed acceptance tests')
    }
    state.testsChecked = true
    save()

    // The test writer may change checks after work has started, and a check its own author can empty is no
    // gate. So every revision is checked in turn: on the tree as it was before any work, with the revised
    // tests in place, each check that was red then must still be red. Returns the ones that now pass there.
    const passWithoutWork = async () => {
      if (!state.redBefore?.length) return []
      const dir = path.join(wtRoot, '_before')
      await gitTry(project, 'worktree', 'remove', '--force', dir)
      await git(project, 'worktree', 'add', '-q', '--detach', dir, state.beforeTests)
      try {
        for (const f of new Set([...plan.test_files, ...state.testWriterFiles])) {
          const from = path.join(integ, f)
          if (!fs.existsSync(from)) { fs.rmSync(path.join(dir, f), { force: true }); continue }
          if (!fs.statSync(from).isFile()) continue
          ensureDir(path.dirname(path.join(dir, f)))
          fs.copyFileSync(from, path.join(dir, f))
        }
        const seen = new Set()
        const checks = plan.units.filter(u => u.lane !== 'hard').flatMap(u => u.checks)
          .filter(c => state.redBefore.includes(c.command) && !seen.has(c.command) && seen.add(c.command))
        return (await runAll(dir, checks, { extend: false })).filter(c => c.ok).map(c => c.command)
      } finally {
        await gitTry(project, 'worktree', 'remove', '--force', dir)
      }
    }
    // A file no worker may change, because it judges their work.
    const isCheck = f => protectedFiles.some(p => matches(f, [p])) || state.testWriterFiles.includes(f)
    // The work a dispute is about is held, so it is not on the integrated build. The test writer rules on a
    // scratch copy of that build with the held units merged in, where it can read the code and run the check.
    // In run 20270101-010455-fb70 it ruled without either and said it could not reproduce the failure.
    const rulingTree = async units => {
      const dir = path.join(wtRoot, '_ruling')
      await gitTry(project, 'worktree', 'remove', '--force', dir)
      await git(project, 'worktree', 'add', '-q', '--detach', dir, state.branch)
      const shown = []
      for (const u of units) {
        const branch = unitState[u.id]?.branch
        if (!branch) continue
        const before = await git(dir, 'rev-parse', 'HEAD')
        if ((await gitTry(dir, 'merge', '--no-ff', '-q', '-m', `unit ${u.id} for a ruling`, branch)).code !== 0) {
          await gitTry(dir, 'merge', '--abort')
          continue
        }
        // A held unit may have touched files it does not own, the checks among them. Those go back, or the
        // builder's edit to a check would come out of here as the test writer's.
        const strays = (await changedFiles(dir, before)).filter(f => !matches(f, u.owns) || isCheck(f))
        for (const f of strays) {
          if ((await gitTry(dir, 'checkout', before, '--', f)).code !== 0) fs.rmSync(path.join(dir, f), { force: true })
        }
        if (strays.length) await commitAll(dir, `files outside ${u.id} put back`)
        shown.push(u.id)
      }
      return { dir, shown, base: await git(dir, 'rev-parse', 'HEAD') }
    }
    // One revision of the checks by the test writer. It is undone when it leaves a check that passes with
    // none of the work done; one that stands is listed in the report and named to the integration reviewer.
    // `tree` runs it in another checkout (see rulingTree), whose test changes are then brought over.
    const reviseChecks = async ({ name, prompt, message, why, tree = null }) => {
      const before = await git(integ, 'rev-parse', 'HEAD')
      const prior = { testWriterFiles: state.testWriterFiles, protectedFiles: state.protectedFiles }
      const answer = await node(name, dir => call({
        node: 'tests-revise', stageDir: dir, cwd: tree?.dir ?? integ, prompt, schema: S.TESTS, effort: cfg.effort.tests, avoid: mainBuilders(),
      }).then(r => r.answer), { cache: false })
      if (tree) {
        await commitWork(tree.dir, message)
        for (const f of await changedFiles(tree.dir, tree.base)) {
          // A unit may own a whole folder with its tests in it, so a check counts as one wherever it is. So
          // does a test the writer adds there, but not one the unit wrote: that is the unit's own file.
          const added = TEST_FILE.test(f) && (await gitTry(tree.dir, 'cat-file', '-e', `${tree.base}:${f}`)).code !== 0
          if (!isCheck(f) && !added && known.some(u => matches(f, u.owns ?? []))) { say(`  The test writer changed ${f}, which is not a check, so that change is dropped.`); continue }
          const from = path.join(tree.dir, f)
          const to = path.join(integ, f)
          if (fs.existsSync(from)) { ensureDir(path.dirname(to)); fs.copyFileSync(from, to) } else fs.rmSync(to, { force: true })
        }
      }
      protectedFiles = await writerCommit(message)
      const notes = String(answer.notes ?? '').trim()
      if ((await git(integ, 'rev-parse', 'HEAD')) === before) return { changed: false, notes }
      const empty = await passWithoutWork()
      if (empty.length) {
        await git(integ, 'reset', '-q', '--hard', before)
        Object.assign(state, prior)
        protectedFiles = state.protectedFiles
        trace.log({ node: 'revision-undone', at: name, passes: empty })
        save()
        say(`  The revision is undone: ${empty.join(', ')} would pass with none of the work done.`)
        return { changed: false, undone: empty, notes }
      }
      ;(state.checkRevisions ??= []).push({ why, files: await changedFiles(integ, before), notes: notes.slice(0, 600) })
      save()
      return { changed: true, notes }
    }

    // The unit graph. Each unit loops inside its own node; the gate decides; merges are code.
    state.known ??= [...plan.units]
    const known = state.known
    // A file the test writer wrote is a check now. A unit that also owned it could never
    // change it (the scope check forbids it), so ownership goes to the test writer.
    for (const u of new Set([...known, ...plan.units, ...(state.graph ?? [])])) {
      const same = p => String(p).replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
      const lost = (u.owns ?? []).filter(p => protectedFiles.some(f => same(f) === same(p)))
      if (!lost.length) continue
      u.owns = u.owns.filter(p => !lost.includes(p))
      if (!known.includes(u)) continue
      trace.log({ node: `disown:${u.id}`, files: lost })
      say(`  ${u.id} no longer owns ${lost.join(', ')}: the test writer wrote it, so it is a check.`)
    }
    save()
    const unitState = state.unitStates
    const learnLog = state.learn
    // True while a disputed check can still be settled (until the unit graph and its disputes are done).
    let disputesOpen = true

    const record = (u, st, res) => {
      const prior = state.units[u.id] ?? {}
      state.units[u.id] = {
        status: res.status, reason: res.reason ?? '', infra: Boolean(res.infra), correction: res.correction ?? null, lane: u.lane, owns: u.owns,
        attempts: st?.history.length ?? 0, files: st?.files ?? prior.files ?? [],
        diffLines: st?.history.at(-1)?.diffLines ?? 0,
        turns: st?.history.reduce((s, a) => s + (a.turns ?? 0), 0) ?? 0,
        costUsd: st?.history.reduce((s, a) => s + (a.costUsd ?? 0), 0) ?? 0,
      }
      save()
    }

    const scopedUnitReview = (u, answer) => {
      const { review, polish } = scopeUnitReview(answer)
      if (polish) {
        state.unitPolish = [...new Set([...(state.unitPolish ?? []), `${u.id}: ${polish}`])]
        trace.log({ node: `unit-review-scope:${u.id}`, demoted: answer.reason })
        say(`  ${u.id}: the review's finding goes beyond the request and is listed as optional polish: ${answer.reason.slice(0, 200)}`)
      }
      return review
    }

    let mergeQueue = Promise.resolve()
    const mergeUnit = (u, st) => {
      const run = mergeQueue.then(async () => {
        const r = await gitTry(integ, 'merge', '--no-ff', '-q', '-m', `merged unit ${u.id}`, st.branch)
        if (r.code === 0) return { ok: true }
        await gitTry(integ, 'merge', '--abort')
        return { ok: false, reason: `Merge conflict: ${tail(r.stdout + r.stderr, 400)}` }
      })
      mergeQueue = run.catch(() => {})
      return run
    }

    const attemptLoop = async (u, st, firstPrompt) => {
      const loop = []
      let prompt = firstPrompt
      for (let n = 1; n <= cfg.unitAttempts; n++) {
        // Context compaction: after two returns, a fresh session with only what matters now.
        const compact = st.envelopes.length >= 2
        const label = `unit-${u.id}-${st.history.length + 1}`
        let out = st.pendingGate
        if (out) {
          // The worker finished this attempt before an interruption; only its checks and gate rerun.
          say(`  ${u.id}: judging attempt ${st.history.length + 1}, which finished before the interruption.`)
        } else {
          if (state.paused) return { status: 'paused', reason: state.paused }
          if (compact) trace.log({ node: `compact:${u.id}`, returns: st.envelopes.length })
          // A unit stays on the account that started it, so its session can resume. If that account is out
          // of usage, another builder takes over with a self-contained brief instead of a resume.
          const selfContained = st.envelopes.length ? P.compactBrief({ unit: u, protectedFiles, env: st.envelopes.at(-1) }) : firstPrompt
          try {
            out = await node(label, dir => call({
              node: `unit:${u.id}`, stageDir: dir, cwd: st.wt,
              prompt: compact ? selfContained : prompt, freshPrompt: selfContained,
              schema: S.WORKER, resume: compact ? undefined : st.session, pin: st.account,
              checks: u.checks, effort: cfg.effort.builder,
              onStart: acct => say(`  ${u.id}: ${acct.label} attempt ${n}${compact ? ' (fresh session, compact brief)' : ''}`),
            }), { cache: false })
          } catch (err) {
            if (err.limited) return pause(err)
            return { status: 'failed', infra: true, reason: err.message }
          }
          if (out.account !== st.account) st.session = undefined
          st.account = out.account
          st.session = out.sessionId
          await commitWork(st.wt, `unit ${u.id} attempt ${st.history.length + 1}`, u.owns)
          st.pendingGate = out
          unitState[u.id] = st
          save()
        }
        const checks = await runAll(st.wt, u.checks)
        // Gate on blast radius: only a hard-lane unit may touch a hard-lane unit's files, and it never runs
        // automatically. Fixes, corrections and replans included.
        const fenced = u.lane === 'hard' ? protectedFiles : [...protectedFiles, ...known.filter(k => k.lane === 'hard').flatMap(k => k.owns ?? [])]
        const scope = await scopeCheck(st.wt, st.base, u.owns, fenced)
        const lines = diffLines(await git(st.wt, 'diff', '--numstat', st.base, 'HEAD'))
        const metrics = {
          attempt: st.history.length + 1, signature: failureSignature(checks), outside: scope.violations.length,
          diffLines: lines, turns: out.turns ?? 0, costUsd: out.costUsd ?? 0, green: checks.every(c => c.ok),
        }
        st.history.push(metrics)
        loop.push(metrics)
        st.files = [...new Set([...(st.files ?? []), ...scope.changed.filter(f => !scope.violations.includes(f))])]
        const trajectory = summarize(loop, { maxDiffLines: cfg.maxDiffLines })
        const rollback = rollbackRateFor(u, rollbackStats)
        const evidence = { lane: u.lane, checks, scope, trajectory, rollbackRate: rollback.rate }
        let verdict = gate(evidence)
        if (verdict.decision === 'review') {
          const diff = tail(await git(st.wt, 'diff', st.base, 'HEAD'), 60000)
          try {
            const r = await node(`${label}-review`, dir => call({
              node: `unit-review:${u.id}`, stageDir: dir, cwd: st.wt, prompt: P.unitReview({ unit: u, diff, checks }),
              schema: S.UNIT_REVIEW, effort: cfg.effort.unitReview, avoid: [st.account].filter(Boolean),
            }), { cache: false })
            verdict = gate({ ...evidence, review: scopedUnitReview(u, r.answer) })
          } catch (err) {
            if (err.limited) { st.history.pop(); unitState[u.id] = st; save(); return pause(err) }
            verdict = { decision: 'hold', infra: true, reason: `The review step failed, so the gate stays shut. ${err.message}` }
          }
        }
        trace.log({
          node: `gate:${u.id}`, attempt: metrics.attempt, decision: verdict.decision, reason: verdict.reason,
          checks: checks.map(c => ({ command: c.command, ok: c.ok })), changed: scope.changed, trajectory,
          rollback,
        })
        delete st.pendingGate
        unitState[u.id] = st
        save()
        if (verdict.decision === 'merge') {
          const merged = await mergeUnit(u, st)
          if (!merged.ok) return { status: 'failed', reason: merged.reason }
          state.handoffs[u.id] = out.answer.handoff
          if (st.envelopes.length) learnLog.corrections.push(`${st.envelopes.at(-1)}\nACCEPTED  ${u.id} green on attempt ${metrics.attempt}: ${out.answer.summary}`)
          say(`  ${u.id}: merged. ${verdict.reason}`)
          return { status: 'merged', reason: verdict.reason, summary: out.answer.summary, dispute: out.answer.check_dispute }
        }
        if (verdict.decision === 'hold') {
          say(`  ${u.id}: held for you. ${verdict.reason}`)
          return { status: 'held', reason: verdict.reason, infra: Boolean(verdict.infra) }
        }
        // A disputed red check goes to a ruling on the first dispute: in all ten recorded cases up to
        // 2026-12-02 the second attempt came back with the same red check. Each unit gets one ruling, and
        // after it a dispute no longer stops the unit, so disputing is not a way out of the work.
        const red = checks.some(c => !c.ok)
        if (out.answer.check_dispute?.trim() && !st.ruled && (n >= 2 || (red && disputesOpen))) {
          return { status: 'held', reason: `${out.accountLabel ?? 'The builder'} disputes a check: ${out.answer.check_dispute}` }
        }
        const env = envelope({
          unit: u.id, reason: verdict.reason, evidence: verdict.evidence,
          scope: verdict.scope || `Change only ${u.owns.join(', ')}. Do not touch tests or other units' files.`,
        })
        st.envelopes.push(env)
        save()
        say(`  ${u.id}: returned. ${verdict.reason}`)
        // A verdict must change what runs next: the same failure twice means stop retrying.
        if (stuck(loop)) {
          say(`  ${u.id}: the same failure came back twice; another attempt will not help.`)
          return { status: 'exhausted', reason: 'repeated identical failure' }
        }
        prompt = P.retry(env)
      }
      return { status: 'exhausted', reason: `${cfg.unitAttempts} attempts` }
    }

    const openWorktree = async u => {
      const saved = unitState[u.id]
      if (saved && fs.existsSync(saved.wt)) {
        await gitTry(saved.wt, 'merge', '--abort')
        await commitWork(saved.wt, `unit ${u.id} interrupted attempt`, u.owns)
        say(`  ${u.id}: resuming in its worktree after ${saved.history.length} attempt(s).`)
        return saved
      }
      const st = { wt: path.join(wtRoot, u.id), branch: `${state.branch}-${u.id}`, session: null, envelopes: [], history: [], files: [] }
      const exists = (await gitTry(project, 'rev-parse', '--verify', `refs/heads/${st.branch}`)).code === 0
      if (exists) await git(project, 'worktree', 'add', '-q', st.wt, st.branch)
      else await git(project, 'worktree', 'add', '-q', '-b', st.branch, st.wt, state.branch)
      st.base = await git(st.wt, 'rev-parse', 'HEAD')
      unitState[u.id] = st
      save()
      return st
    }

    const runUnit = async u => {
      if (u.lane === 'hard') {
        const res = { status: 'held', reason: 'Hard-to-reverse lane. Left for you to do by hand.' }
        say(`  ${u.id}: held. ${res.reason}`)
        record(u, null, res)
        return res
      }
      const st = await openWorktree(u)
      const deps = u.depends_on.map(d => ({ ...d, handoff: state.handoffs[d.unit] ?? '(no handoff recorded)' }))
      const first = st.envelopes.length ? P.retry(st.envelopes.at(-1)) : P.worker({ unit: u, specOut, deps, protectedFiles })
      // A unit that exhausted its attempts before an interruption goes straight back to its replan.
      let res = st.exhausted ? { status: 'exhausted', reason: st.exhausted } : await attemptLoop(u, st, first)
      if (res.status === 'exhausted') {
        // Three failed corrections (or one repeated failure) put the plan under suspicion.
        const root = u.replanOf ?? u.id
        if (!st.exhausted) {
          st.exhausted = res.reason
          state.replanCount[root] = (state.replanCount[root] ?? 0) + 1
          unitState[u.id] = st
          save()
        }
        if (state.paused) {
          res = { status: 'paused', reason: state.paused }
        } else if (state.replanCount[root] > cfg.replansPerUnit) {
          res = { status: 'failed', reason: `Failed after ${res.reason} and a replan. The plan needs a person.` }
        } else if (budgetNow().over) {
          skip(`replanning ${u.id}`)
          res = { status: 'failed', reason: 'Failed, and the budget does not allow a replan.' }
        } else {
          say(`  ${u.id}: failed (${res.reason}). The plan is the likely fault; ${who('architect')} is replanning this unit.`)
          try {
            const r = await node(`replan-${u.id}`, dir => call({
              node: 'replan', stageDir: dir, cwd: integ,
              prompt: P.replan({ unit: u, envelopes: st.envelopes, specOut, constraints, existingIds: known.map(k => k.id) }),
              schema: S.PLAN, effort: cfg.effort.replan,
            }).then(x => x.answer))
            const reps = r.units.map(x => ({ ...x, replanOf: root }))
            const errs = validatePlan(reps, { protectedFiles, existing: known.filter(k => k.id !== u.id) })
            if (errs.length) {
              res = { status: 'failed', reason: `The replan failed validation: ${errs.join(' ')}` }
            } else {
              known.push(...reps)
              learnLog.replans.push(`${u.id} was replaced by ${reps.map(x => x.id).join(', ')}. ${r.rationale}\nLast return:\n${st.envelopes.at(-1)}`)
              res = { status: 'replaced', reason: `Replanned into ${reps.map(x => x.id).join(', ')}`, replacements: reps }
            }
          } catch (err) {
            res = err.limited ? pause(err) : { status: 'failed', infra: true, reason: err.message }
          }
        }
      }
      record(u, st, res)
      return res
    }

    say(`${builders.map(a => a.label).join(', ') || 'No account'} ${builders.length > 1 ? 'are' : 'is'} building. Units with no edge between them run in parallel.`)
    const runGraph = () => schedule(state.graph ?? plan.units, runUnit, {
      concurrency: cfg.maxParallel,
      initial: Object.fromEntries(Object.entries(state.units).map(([id, u]) => [id, u.status])),
      canStart: () => {
        if (state.paused) return 'paused by a usage limit'
        const b = budgetNow()
        return b.over ? `budget reached (${b.reasons.join('; ')})` : null
      },
      onGraph: g => { state.graph = g; save() },
      onEvent: e => {
        trace.log({ node: `graph:${e.unit}`, status: e.status, reason: e.reason })
        if (e.status === 'blocked' || e.status === 'skipped') {
          const u = known.find(k => k.id === e.unit)
          state.units[e.unit] = { status: e.status, reason: e.reason, attempts: 0, lane: u?.lane, owns: u?.owns ?? [], files: [] }
          if (e.status === 'skipped') state.skipped.push(`Unit ${e.unit} skipped: ${e.reason}`)
          save()
          say(`  ${e.unit}: ${e.status}. It ${e.status === 'blocked' ? e.reason : `was not started: ${e.reason}`}.`)
        }
      },
    })

    // A unit held because it disputes a check was often judged on work other units had not merged
    // yet (run 20261130-170050-8311 held a finished queue unit for the README unit's tests, then paid
    // a fix unit to rebuild it). Once the graph is done, its branch is tried on the integrated build:
    // it stays merged only if its diff is in scope, every one of its checks is green there, and the
    // lane's gate passes on that evidence (a wide unit is reviewed). Units it blocked then run.
    const recoverDisputed = async () => {
      const recovered = []
      const fenced = [...protectedFiles, ...known.filter(k => k.lane === 'hard').flatMap(k => k.owns ?? [])]
      for (const u of known) {
        const rec = state.units[u.id]
        const st = unitState[u.id]
        if (rec?.status !== 'held' || u.lane === 'hard' || rec.recheckedOnIntegration || !/disputes a check/.test(rec.reason ?? '')) continue
        if (!st?.branch || !st.wt || !fs.existsSync(st.wt) || state.paused || budgetNow().over) continue
        rec.recheckedOnIntegration = true
        save()
        const scope = await scopeCheck(st.wt, st.base, u.owns, fenced)
        if (scope.violations.length) continue
        const head = await git(integ, 'rev-parse', 'HEAD')
        if (!(await mergeUnit(u, st)).ok) continue
        const checks = await runAll(integ, u.checks)
        // Judged as one attempt on this evidence: the earlier attempts' failures were the disputed check.
        const lines = diffLines(await git(st.wt, 'diff', '--numstat', st.base, 'HEAD'))
        const trajectory = summarize([{ green: checks.every(c => c.ok), diffLines: lines, outside: 0 }], { maxDiffLines: cfg.maxDiffLines })
        const evidence = { lane: u.lane, checks, scope, trajectory, rollbackRate: rollbackRateFor(u, rollbackStats).rate }
        let verdict = gate(evidence)
        if (verdict.decision === 'review') {
          try {
            const diff = tail(await git(integ, 'diff', head, 'HEAD'), 60000)
            const r = await node(`recheck-${u.id}-review`, dir => call({
              node: `unit-review:${u.id}`, stageDir: dir, cwd: integ,
              prompt: P.unitReview({ unit: u, diff, checks }),
              schema: S.UNIT_REVIEW, effort: cfg.effort.unitReview, avoid: [st.account].filter(Boolean),
            }), { cache: false })
            verdict = gate({ ...evidence, review: scopedUnitReview(u, r.answer) })
          } catch (err) {
            if (err.limited) pause(err)
            verdict = { decision: 'hold', reason: err.message }
          }
        }
        trace.log({ node: `recheck:${u.id}`, decision: verdict.decision, checks: checks.map(c => ({ command: c.command, ok: c.ok })) })
        if (verdict.decision === 'merge') {
          Object.assign(rec, { status: 'merged', reason: `Held for a disputed check, then merged once the rest of the graph had: on the integrated build every check is green. ${verdict.reason}` })
          state.handoffs[u.id] ??= ''
          say(`  ${u.id}: merged on the integrated build. Its checks are green there.`)
          recovered.push(u.id)
        } else {
          await git(integ, 'reset', '-q', '--hard', head)
          rec.recheck = verdict.reason ?? 'not green'
          say(`  ${u.id}: still held. On the integrated build: ${verdict.reason ?? 'not green'}.`)
        }
        save()
      }
      return recovered
    }
    await runGraph()
    while (!state.paused && (await recoverDisputed()).length) await runGraph()

    // A dispute still open on the integrated build is about the check, not about the other units. It goes
    // to the test writer, who may change tests and judges it against the request. If a check changes, the
    // held unit's branch gets one more try on the new checks. Run 20261202-080819-f4d2 held its only unit
    // on a test that wanted a lone CR in the output and also asserted no output holds a CR, and failed.
    // A unit still held after the ruling goes back to its builder with it, and must now meet the checks.
    const findDisputes = () => known.filter(u => {
      const rec = state.units[u.id]
      return rec?.status === 'held' && u.lane !== 'hard' && rec.recheckedOnIntegration && !rec.disputeToWriter && !unitState[u.id]?.ruled && /disputes a check/.test(rec.reason ?? '')
    })
    const returnWithRuling = async (u, ruling) => {
      const st = unitState[u.id]
      if (!st?.wt || !fs.existsSync(st.wt)) return false
      await commitWork(st.wt, `unit ${u.id} before the ruling`, u.owns)
      if ((await gitTry(st.wt, 'merge', '-q', '--no-edit', state.branch)).code !== 0) {
        await gitTry(st.wt, 'merge', '--abort')
        return false
      }
      // The worktree now holds the merged build, so the unit's own work is its diff against that.
      st.base = await git(integ, 'rev-parse', 'HEAD')
      st.ruled = true
      delete st.exhausted
      st.envelopes.push(envelope({
        unit: u.id,
        reason: ruling.changed ? 'Your dispute was judged against the request and the checks were revised. Your work does not pass the revised checks yet.' : 'Your dispute was judged against the request and the checks stand as they are.',
        evidence: [ruling.notes || 'The test writer gave no notes.', state.units[u.id]?.recheck ? `On the merged build: ${state.units[u.id].recheck}` : ''].filter(Boolean).join('\n'),
        scope: `This ruling is final. Make the checks pass by changing only ${u.owns.join(', ')}.`,
      }))
      delete state.units[u.id]
      save()
      return true
    }
    for (let round = 1, openDisputes; (openDisputes = findDisputes()).length && !state.paused && !budgetNow().over; round++) {
      say(`Returning ${openDisputes.length} disputed check(s) to the test writer.`)
      for (const u of openDisputes) state.units[u.id].disputeToWriter = true
      save()
      const disputes = openDisputes.map(u => ({ unit: u.id, goal: u.goal, checks: u.checks.map(c => c.command), dispute: state.units[u.id].reason.replace(/^.*?disputes a check: /, '') }))
      let ruling = null
      let tree = null
      try {
        tree = await rulingTree(openDisputes)
        ruling = await reviseChecks({
          tree,
          name: round === 1 ? '05-tests-dispute' : `05-tests-ruling-${round}`, message: 'revised disputed acceptance tests',
          prompt: P.testsDispute({ disputes, brief, specOut, criteria, plan, protectedFiles, shown: tree.shown }),
          why: `${openDisputes.map(u => u.id).join(', ')} disputed a check: ${disputes.map(d => d.dispute).join(' | ').slice(0, 400)}`,
        })
      } catch (err) {
        if (err.limited) pause(err)
        else say(`  The test writer could not judge the disputes: ${err.message}`)
      } finally {
        if (tree) await gitTry(project, 'worktree', 'remove', '--force', tree.dir)
      }
      const changed = Boolean(ruling?.changed)
      trace.log({ node: 'tests-dispute', units: openDisputes.map(u => u.id), changed, kept: Boolean(ruling && !changed && !ruling.undone), ...(ruling?.undone ? { undone: ruling.undone } : {}) })
      if (changed) {
        for (const u of openDisputes) state.units[u.id].recheckedOnIntegration = false
        save()
        while (!state.paused && (await recoverDisputed()).length) await runGraph()
      } else if (ruling?.undone) {
        for (const u of openDisputes) state.units[u.id].reason += ` The test writer's revision was undone: ${ruling.undone.join(', ')} would have passed with none of the work done.`
        save()
      } else if (ruling) say('  The test writer kept the checks as they are.')
      if (!ruling || ruling.undone || state.paused) continue
      const back = []
      for (const u of openDisputes.filter(x => state.units[x.id]?.status === 'held')) if (await returnWithRuling(u, ruling)) back.push(u.id)
      if (!back.length) continue
      say(`Returning ${back.join(', ')} to the builder with the ruling.`)
      await runGraph()
      while (!state.paused && (await recoverDisputed()).length) await runGraph()
    }
    disputesOpen = false

    stopIfPaused()

    // Integration: deterministic checks first, then the reviewer tests and reviews the merged build.
    const merged = () => known.filter(u => state.units[u.id]?.status === 'merged')
    // A fix unit reopened by resume belongs to a review that runs again now; the fresh
    // review's findings decide what gets fixed, so the old one is dropped, not left unrun.
    for (let i = known.length - 1; i >= 0; i--) {
      if (known[i].lens === 'integration fix' && !state.units[known[i].id]) known.splice(i, 1)
    }
    const isTestFinding = f => f.files?.length > 0 && f.files.every(x => protectedFiles.includes(x) || TEST_FILE.test(x))
    let review = null
    for (let round = 1; round <= cfg.integrationRounds + 1; round++) {
      const seen = new Set()
      const allChecks = [...specOut.global_checks, ...merged().flatMap(u => u.checks)].filter(c => !seen.has(c.command) && seen.add(c.command))
      say(`Running ${allChecks.length} check(s) on the merged build.`)
      const results = await runAll(integ, allChecks)
      trace.log({ node: `integration-checks-${round}`, results: results.map(c => ({ command: c.command, ok: c.ok })) })
      state.integrationChecks = results.map(c => ({ command: c.command, ok: c.ok }))
      if (budgetNow().over) {
        skip(`the integration review (round ${round})`)
        state.review = results.every(c => c.ok) ? 'checks green, review skipped' : 'checks red, review skipped'
        save()
        break
      }
      const scratch = path.join(wtRoot, `_review-${round}`)
      await gitTry(project, 'worktree', 'remove', '--force', scratch)
      await git(project, 'worktree', 'add', '-q', '--detach', scratch, state.branch)
      // The reviewer comes from a different provider than the accounts that built the merged units, where possible.
      const builtBy = [...new Set(merged().map(u => unitState[u.id]?.account).filter(Boolean))]
      say(`${crew.label('reviewer', { avoid: builtBy })} is testing and reviewing the merged build (round ${round}).`)
      let commands = []
      let reviewer = 'The reviewer'
      let parsedCommands = false
      try {
        const r = await node(`05-review-${round}`, dir => call({
          node: 'review', stageDir: dir, cwd: scratch, effort: cfg.effort.review, avoid: builtBy,
          prompt: P.review({ brief, specOut, criteria, scenarioList, units: merged(), checkResults: results, round, revisions: state.checkRevisions ?? [] }),
          schema: S.REVIEW,
        }), { cache: false })
        review = r.answer
        commands = r.commands ?? []
        reviewer = r.accountLabel ?? reviewer
        parsedCommands = r.provider === 'codex' || (r.provider === 'claude' && Array.isArray(r.commands))
      } finally {
        await gitTry(project, 'worktree', 'remove', '--force', scratch)
      }
      for (const c of review.checks) say(`  ${c.command} -> ${c.outcome}`)
      // Findings that rest on nothing the request asks for become optional polish, so a review round
      // cannot reopen correct work over inputs nobody asked about.
      const scoped = scopeFindings(review)
      if (scoped.demoted.length) {
        say(`  ${scoped.demoted.length} finding(s) go beyond the request and are listed as optional polish: ${scoped.demoted.map(f => f.reason).join(' | ').slice(0, 400)}`)
        trace.log({ node: `review-scope-${round}`, demoted: scoped.demoted.map(f => f.reason), verdict: scoped.review.verdict })
      }
      review = scoped.review
      // A pass needs a command that succeeded. Codex's and Claude's own commands are read from their event
      // logs; other providers' are not, so their pass counts only on the harness's green checks.
      const evidenced = parsedCommands ? commands.some(c => c.exitCode === 0) : results.length > 0 && results.every(c => c.ok)
      if (review.verdict === 'pass' && !evidenced) {
        say(`  ${reviewer} said pass without a command that succeeded. That is not evidence, so it counts as blocked.`)
        review = { ...review, verdict: 'blocked' }
      }
      // Deterministic results outrank the model: a red check is a finding even if the reviewer passed.
      const findings = [...review.findings]
      for (const c of results.filter(x => !x.ok)) {
        const owner = merged().find(u => u.checks.some(k => k.command === c.command))
        findings.push({
          unit: owner?.id ?? 'new', reason: `${c.command} is red on the merged build`, evidence: tail(c.output, 800),
          scope: owner ? `Fix ${owner.id} only.` : '', files: owner?.owns ?? [],
        })
      }
      const red = results.some(x => !x.ok)
      state.review = review.verdict
      save()
      if (!red && review.verdict === 'pass') break
      if (!red && review.verdict === 'blocked') break
      if (round > cfg.integrationRounds || !findings.length) break

      // A finding that needs a hard-lane unit's files waits for you: no correction may do hard work.
      const hardOwner = f => known.find(h => h.lane === 'hard' && (f.files ?? []).some(x => matches(x, h.owns ?? [])))
      for (const f of findings.filter(hardOwner)) {
        const why = `${f.reason} (needs ${hardOwner(f).id}, a hard-lane unit only you can run)`
        say(`  Not sent to any unit: ${why}.`)
        state.hardWaits = [...new Set([...(state.hardWaits ?? []), why])]
      }
      const actionable = findings.filter(f => !hardOwner(f))

      // Correction edge: each finding goes back to the node that produced what it names.
      // Findings about the checks go to the test writer, since no worker may change tests.
      let progressed = false
      const reviseTests = async (list, name, why) => {
        if (budgetNow().over) { skip(`revising the checks (round ${round})`); return }
        say(`Returning ${list.length} finding(s) ${why} to the test writer.`)
        try {
          const revision = await reviseChecks({
            name, message: `revised acceptance tests (round ${round})`, prompt: P.testsRevise({ findings: list, plan, protectedFiles }),
            why: `review round ${round}: ${list.map(f => f.reason).join(' | ').slice(0, 400)}`,
          })
          if (revision.undone) return
          progressed = true
          learnLog.findings.push(`${list.map(f => f.reason).join('; ')}\nACCEPTED  the test writer revised the checks`)
        } catch (err) {
          if (err.limited) pause(err)
          else say(`  The test writer could not revise the checks: ${err.message}`)
        }
      }
      const testFindings = actionable.filter(isTestFinding)
      if (testFindings.length) await reviseTests(testFindings, `05-tests-revise-${round}`, 'about the checks')
      // A unit whose worker changes nothing for its finding is saying the fix conflicts with the checks
      // it may not edit. Those findings go to the test writer, which may change them, with its reason.
      const disputed = []
      stopIfPaused()
      // Everything else returns its unit with its own findings, never the batch.
      const byUnit = new Map()
      for (const f of actionable.filter(x => !isTestFinding(x))) {
        const key = merged().some(u => u.id === f.unit) ? f.unit : 'new'
        byUnit.set(key, [...(byUnit.get(key) ?? []), f])
      }
      if (byUnit.size) say(`Returning ${byUnit.size} unit(s) for correction.`)
      await pool([...byUnit.entries()], cfg.maxParallel, async ([id, group]) => {
        if (state.paused) return
        if (budgetNow().over) { skip(`correcting ${id}`); return }
        const env = envelope({
          unit: id, reason: group.map(f => f.reason).join('; '), evidence: group.map(f => f.evidence).join('\n'),
          scope: group.map(f => f.scope).filter(Boolean).join(' ') || 'Fix the findings only.',
        })
        if (id === 'new') {
          const owns = [...new Set(group.flatMap(f => f.files))].filter(f => !isTestFinding({ files: [f] }))
          const redChecks = allChecks.filter(c => results.some(r => r.command === c.command && !r.ok))
          const checks = redChecks.length ? redChecks : specOut.global_checks
          if (!owns.length || !checks.length) {
            say(progressed
              ? '  A finding names no unit files; the next round runs every check again on the revised tests.'
              : '  A finding names no owned files or checks, so it is left for you.')
            return
          }
          // Ids come from the units already known, so a resumed run never reuses an old fix's worktree.
          let n = 1
          while (known.some(k => k.id === `fix-${round}-${n}`) || unitState[`fix-${round}-${n}`]) n++
          const u = { id: `fix-${round}-${n}`, goal: group.map(f => f.reason).join('; '), lens: 'integration fix', lane: 'wide', owns, depends_on: [], checks, handoff: '' }
          known.push(u)
          const res = await runUnit(u)
          if (res.status === 'merged') { progressed = true; learnLog.findings.push(`${env}\nACCEPTED  fixed by ${u.id}`) }
          return
        }
        const u = known.find(k => k.id === id)
        const st = unitState[id]
        // The unit's earlier work is already on the integration branch, so a failed correction
        // leaves it merged and flags it for you instead of pretending it will not ship.
        const flag = why => record(u, st, { status: 'merged', reason: `Merged, but its integration correction failed: ${why}`, correction: 'failed' })
        await gitTry(st.wt, 'merge', '--abort')
        await commitWork(st.wt, `unit ${id} interrupted correction`, u.owns)
        const sync = await gitTry(st.wt, 'merge', '-q', '--no-edit', state.branch)
        if (sync.code !== 0) {
          await gitTry(st.wt, 'merge', '--abort')
          flag('it could not sync with the merged build.')
          return
        }
        st.base = await git(st.wt, 'rev-parse', 'HEAD')
        st.envelopes.push(env)
        say(`  ${id}: returned from integration.`)
        const before = st.base
        const res = await attemptLoop(u, st, st.session ? P.retry(env) : `${P.worker({ unit: u, specOut, deps: [], protectedFiles })}\n\n${env}`)
        if (res.status === 'merged' && !(await changedFiles(st.wt, before)).length) {
          const said = (res.dispute?.trim() || res.summary || '').slice(0, 1500)
          disputed.push(...group.map(f => ({ ...f, evidence: `${f.evidence}\nThe unit's worker made no change and said: ${said}` })))
          record(u, st, { ...res, reason: 'Merged. It changed nothing for its integration finding, which went to the test writer.' })
          say(`  ${id}: changed nothing for the finding, so it goes to the test writer.`)
          return
        }
        if (res.status === 'merged') record(u, st, res)
        else if (res.status === 'paused') record(u, st, { status: 'merged', reason: `Merged; its integration correction is paused: ${res.reason}`, correction: 'paused' })
        else flag(`${res.status} (${res.reason}).`)
        if (res.status === 'merged') { progressed = true; learnLog.findings.push(`${env}\nACCEPTED  ${id} fixed`) }
      })
      if (disputed.length && !state.paused) await reviseTests(disputed, `05-tests-dispute-${round}`, 'that a worker could not fix without changing the checks')
      save()
      stopIfPaused()
      if (!progressed) break
    }

    // Final touches, in parallel: the outsider writes the walkthrough, the learner derives constraints.
    const summary = review?.user_facing_summary || 'No verified summary is available.'
    const learnable = learnLog.corrections.length || learnLog.replans.length || learnLog.findings.length
    let walk = { walkthrough: '(skipped)', uncovered: [] }
    let learned = []
    if (budgetNow().over) {
      skip('the walkthrough and the learning step')
    } else {
      say(`${who('outsider')} is writing the walkthrough${learnable ? ` while ${who('learner')} derives constraints for future runs` : ''}.`)
      ;[walk, learned] = await Promise.all([
        node('06-walkthrough', dir => call({
          node: 'walkthrough', stageDir: dir, cwd: dir, prompt: P.walkthrough({ brief, specOut, criteria, summary, verification: review?.criteria ?? [] }),
          schema: S.WALKTHROUGH, effort: cfg.effort.outsider,
        }).then(r => r.answer)).catch(err => { if (err.limited) pause(err); return { walkthrough: `The walkthrough was unavailable: ${err.message}`, uncovered: [] } }),
        learnable
          ? node('06-learn', dir => call({
            node: 'learn', stageDir: dir, cwd: dir, effort: cfg.effort.learn,
            prompt: P.learn({ corrections: learnLog.corrections, replans: learnLog.replans, findings: learnLog.findings, constraints }), schema: S.LEARN,
          }).then(r => r.answer.constraints)).catch(err => { if (err.limited) pause(err); return [] })
          : Promise.resolve([]),
      ])
    }
    stopIfPaused()
    // Learning edge: the derived rules land where the splitter reads them on the next run.
    const added = addConstraints(integ, learned.map(c => c.rule))
    if (added.length) await commitWork(integ, 'updated devcrew constraints')

    // Report, then the one human step.
    const money = v => `$${(v ?? 0).toFixed(2)}`
    const cell = v => String(v ?? '').replace(/\|/g, '/').replace(/\r?\n/g, ' ')
    const unitsTable = known.map(u => {
      const s = state.units[u.id] ?? { status: 'not run', attempts: 0, reason: '' }
      const by = roster.accounts.find(a => a.id === unitState[u.id]?.account)?.label ?? ''
      return `| ${u.id} | ${u.lane} | ${s.status} | ${by} | ${s.attempts ?? 0} | ${s.diffLines ?? 0} | ${s.turns ?? 0} | ${money(s.costUsd)} | ${cell(s.reason)} |`
    })
    const crewTable = crew.tallies().filter(t => t.calls).map(t =>
      `| ${t.label} | ${t.provider} | ${cell((t.models ?? []).join(', '))} | ${t.calls} | ${money(t.costUsd)} | ${t.provider === 'codex' ? t.tokens : t.claudeTokens || t.tokens} | ${cell(t.limited ? (/budget/.test(t.limited) ? 'reached its usage budget' : /signed out/.test(t.limited) ? 'signed out; sign it in again' : 'hit its usage limit') : '')} |`)
    const spend = spendOf(trace, cfg.codexUsdPerMTok)
    const nowWin = crew.windowsNow()
    const rises = crew.windowRises()
    const risen = r => Object.entries(r ?? {}).filter(([, v]) => v > 0)
      .map(([k, v]) => describeWindows({ [k]: { used: v } }).replace(/%$/, ' points')).join(', ')
    const spendRows = roster.accounts
      .filter(a => crew.tallies().find(t => t.id === a.id)?.calls || Object.keys(nowWin[a.id] ?? {}).length)
      .map(a => `| ${a.label} | ${describeWindows(state.windowsAtStart?.[a.id]) || '-'} | ${describeWindows(nowWin[a.id]) || '-'} | ${risen(rises[a.id]) || '-'} |`)
    const capText = {
      claudeUsd: v => `Claude $${v}`, codexTokens: v => `${v} Codex tokens`, usd: v => `$${v} in all`, tokens: v => `${v} tokens in all`,
      usagePercent: v => `${v} percent of any usage window`, usagePoints: v => `${v} points of a usage window per account`,
    }
    const caps = Object.entries(cfg.budget ?? {}).filter(([, v]) => v != null).map(([k, v]) => (capText[k] ? capText[k](v) : `${k} ${v}`))
    const accountCaps = roster.accounts.filter(a => a.maxUsagePercent).map(a => `${a.label} ${a.maxUsagePercent} percent of a window`)
    const diffstat = await git(project, 'diff', '--stat', base, state.branch)
    const report = [
      `# ${specOut.title}`,
      '',
      `Run ${runId}. Branch \`${state.branch}\` from \`${base}\`.`,
      `Review verdict: **${state.review ?? 'none'}**. Estimated Claude spend: ${money(trace.costUsd)}. Codex tokens: ${trace.codexTokens}.`,
      `Estimated spend in all: ${money(spend.usd)} (Codex tokens at $${cfg.codexUsdPerMTok} per million). Tokens in all: ${spend.tokens} (${spend.claudeTokens} Claude, cached input included).`,
      '',
      '| Unit | Lane | Status | Built by | Attempts | Diff lines | Turns | Cost | Reason |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      ...unitsTable,
      '',
      '## Crew',
      '',
      ...(crewTable.length
        ? ['| Account | Provider | Models | Calls | Cost | Tokens | Note |', '| --- | --- | --- | --- | --- | --- | --- |', ...crewTable]
        : ['(no agent calls in this session)']),
      '',
      '## Spend',
      '',
      `Budget: ${caps.length ? caps.join(', ') : 'none'}${accountCaps.length ? `; per account: ${accountCaps.join(', ')}` : ''}.`,
      '',
      ...(spendRows.length
        ? ['Usage windows each account reported at the start of the run and now, and how far they rose in this run:', '',
          '| Account | At start | Now | Rose by |', '| --- | --- | --- | --- |', ...spendRows]
        : ['No account reported usage windows.']),
      '',
      '## Verified summary',
      '',
      summary,
      '',
      '## Walkthrough',
      '',
      walk.walkthrough,
      '',
      '## Verification by criterion',
      '',
      review?.criteria?.length
        ? ['| Status | Criterion | How |', '| --- | --- | --- |', ...review.criteria.map(v => `| ${v.status} | ${cell(v.criterion)} | ${cell(v.how)} |`)].join('\n')
        : '(not reported)',
      '',
      '## Acceptance criteria not covered',
      '',
      list(walk.uncovered),
      '',
      '## Assumptions',
      '',
      list(state.assumptions ?? []),
      '',
      '## Checks that fail for the wrong reason',
      '',
      list((state.testProblems ?? []).map(p => `${p.command}: ${p.why}`)),
      '',
      '## Checks changed after work started',
      '',
      list((state.checkRevisions ?? []).map(r => `${r.files.join(', ')} (${cell(r.why)})${r.notes ? `: ${cell(r.notes)}` : ''}`)),
      '',
      '## Skipped',
      '',
      list(state.skipped),
      '',
      '## Waiting on hard-lane work',
      '',
      list(state.hardWaits ?? []),
      '',
      '## Optional polish',
      '',
      list([...(review?.optional_polish ?? []), ...(state.unitPolish ?? [])]),
      '',
      '## New constraints',
      '',
      list(added),
      '',
      '## Diff',
      '',
      '```',
      diffstat || '(no changes)',
      '```',
    ].join('\n')
    writeText(path.join(runDir, 'report.md'), report)
    state.status = 'awaiting-approval'
    state.finished = new Date().toISOString()
    save()
    say('')
    say(report)
    say('')
    const needsYou = known.filter(u => ['held', 'failed', 'blocked', 'skipped', 'paused'].includes(state.units[u.id]?.status) || state.units[u.id]?.correction)
    if (needsYou.length) say(`Needs you: ${needsYou.map(u => `${u.id} (${state.units[u.id]?.correction ? `merged, correction ${state.units[u.id].correction}` : state.units[u.id].status})`).join(', ')}. Shipping takes only merged work.`)
    if (state.review !== 'pass') say(`Warning: the review verdict is ${state.review}. Read the report before shipping.`)
    if (redChecks(state).length) say(`Warning: red on the merged build: ${redChecks(state).join(', ')}. Read the report before shipping.`)

    if (interactive && ask) {
      const answer = (await ask(`Ship ${state.branch} into ${base} as "${state.commitMessage}"? [y/N] `)).trim().toLowerCase()
      // The answer comes after the warnings above, so it approves the run as it stands.
      if (answer === 'y' || answer === 'yes') return ship(runId, { force: true })
    }
    say(`To ship: devcrew ship ${runId}${shipRefusal(runId, state) ? ' --force (read the report first)' : ''}`)
    say(`To discard: devcrew drop ${runId}`)
    return state
  } catch (err) {
    state.status = 'failed'
    state.error = err.message
    save()
    say(`Run failed: ${err.message}`)
    say(`Everything so far is in ${runDir}. Continue with devcrew resume ${runId}, or clean up with devcrew drop ${runId}.`)
    throw err
  }
}

async function cleanup(state) {
  const wtRoot = path.join(runDirOf(state.runId), 'wt').replace(/\\/g, '/').toLowerCase()
  const listing = await git(state.project, 'worktree', 'list', '--porcelain')
  for (const line of listing.split(/\r?\n/)) {
    if (!line.startsWith('worktree ')) continue
    const wt = line.slice(9).trim()
    if (wt.replace(/\\/g, '/').toLowerCase().startsWith(wtRoot)) await gitTry(state.project, 'worktree', 'remove', '--force', wt)
  }
  await gitTry(state.project, 'worktree', 'prune')
  const branches = (await git(state.project, 'branch', '--list', `${state.branch}*`, '--format=%(refname:short)')).split(/\r?\n/).filter(Boolean)
  for (const b of branches) await gitTry(state.project, 'branch', '-D', b)
}

// Checks red on the merged build when it was last tested. The review verdict alone does not say so: a
// reviewer can pass a build whose red check nobody managed to fix.
const redChecks = state => (state.integrationChecks ?? []).filter(c => !c.ok).map(c => c.command)

// Why a run needs --force to ship, or null when its review passed, every check is green on the merged
// build and no integration correction failed.
function shipRefusal(runId, state) {
  const failed = Object.entries(state.units ?? {}).filter(([, u]) => u.correction === 'failed').map(([id]) => id)
  const red = redChecks(state)
  if (state.review === 'pass' && !failed.length && !red.length) return null
  return [
    `Run ${runId} was not shipped.`,
    `Review verdict: ${state.review || 'missing'}.`,
    ...(red.length ? [`Red on the merged build: ${red.join(', ')}.`] : []),
    ...(failed.length ? [`Failed integration corrections: ${failed.join(', ')}.`] : []),
    `Read the report first. To ship anyway: devcrew ship ${runId} --force`,
  ].join('\n')
}

// The single human approval: squash the merged build onto the base branch as one commit.
// force skips only the guard above.
export async function ship(runId, { force = false } = {}) {
  const state = loadState(runId)
  if (state.status === 'shipped') throw new Error(`Run ${runId} already shipped as ${state.sha}.`)
  if (state.status !== 'awaiting-approval') throw new Error(`Run ${runId} is ${state.status}. Finish it with devcrew resume ${runId} first.`)
  // This comes before any git call, because even git status can rewrite the index.
  const refusal = force ? null : shipRefusal(runId, state)
  if (refusal) throw new Error(refusal)
  const current = await git(state.project, 'rev-parse', '--abbrev-ref', 'HEAD')
  if (current !== state.base) throw new Error(`Check out ${state.base} first (you are on ${current}).`)
  if (!(await isClean(state.project))) throw new Error('The project has uncommitted changes. Commit or stash them first.')
  await git(state.project, 'merge', '--squash', state.branch)
  if (await isClean(state.project)) {
    say('Nothing to ship: the run made no changes.')
  } else {
    // The spec's message describes the whole plan. When units stayed out, it would claim work that
    // never shipped, so the message names what did.
    const out = Object.entries(state.units).filter(([, u]) => !['merged', 'replaced'].includes(u.status)).map(([id]) => id)
    const inn = Object.entries(state.units).filter(([, u]) => u.status === 'merged').map(([id]) => id)
    if (out.length) state.commitMessage = commitMessage(`added ${inn.join(', ')}, left ${out.join(', ')} unshipped`, state.title)
    await git(state.project, 'commit', '-q', '-m', state.commitMessage)
    state.sha = await git(state.project, 'rev-parse', 'HEAD')
    const units = Object.entries(state.units)
      .filter(([, u]) => u.status === 'merged')
      .map(([id, u]) => ({ id, lane: u.lane, owns: u.owns ?? [], files: u.files ?? [] }))
    appendHistory(state.project, { event: 'shipped', run: runId, sha: state.sha, units, lanes: [...new Set(units.map(u => u.lane))], review: state.review })
    say(`Shipped ${state.sha.slice(0, 8)}: ${state.commitMessage}`)
  }
  await cleanup(state)
  state.status = 'shipped'
  writeJson(path.join(runDirOf(runId), 'state.json'), state)
  return state
}

export async function drop(runId) {
  const state = loadState(runId)
  await cleanup(state)
  appendHistory(state.project, { event: 'dropped', run: runId })
  state.status = 'dropped'
  writeJson(path.join(runDirOf(runId), 'state.json'), state)
  say(`Dropped ${runId}. Its trace stays in ${runDirOf(runId)}.`)
  return state
}

export function traceSummary(runId) {
  loadState(runId)
  return formatTraceSummary(summarizeTrace(readText(path.join(runDirOf(runId), 'trace.jsonl'))))
}

function isAlive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch (err) { return err.code === 'EPERM' }
}

// A run whose process died without recording an outcome shows as interrupted.
export function runs(limit = 15) {
  const root = runsRoot()
  return fs.readdirSync(root)
    .map(id => readJson(path.join(root, id, 'state.json')))
    .filter(Boolean)
    .map(s => (s.status === 'running' && s.pid !== process.pid && !isAlive(s.pid) ? { ...s, status: 'interrupted' } : s))
    .sort((a, b) => String(b.started).localeCompare(String(a.started)))
    .slice(0, limit)
}
