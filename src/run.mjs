import fs from 'node:fs'
import path from 'node:path'
import * as P from './prompts.mjs'
import * as S from './schemas.mjs'
import { loadConfig } from './config.mjs'
import { validatePlan, schedule } from './graph.mjs'
import { gate, envelope } from './gate.mjs'
import { runChecks, scopeCheck, commandPrefixes, commitMessage } from './checks.mjs'
import { git, gitTry, isRepoRoot, isClean, commitAll, changedFiles } from './git.mjs'
import { readConstraints, addConstraints, appendHistory, rollbackRates } from './memory.mjs'
import { Trace, makeAgents, runProcess, resolveCli } from './harness.mjs'
import { ensureDir, list, newRunId, readJson, runsRoot, say, tail, writeJson, writeText } from './util.mjs'

const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.[a-z0-9]+$/i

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

async function warnSharedLogin(cfg) {
  const who = async env => {
    try {
      const r = await runProcess(resolveCli('claude'), ['auth', 'status', '--json'], { env, timeoutMs: 20000 })
      return JSON.parse(r.stdout)
    } catch { return null }
  }
  const [max, pro] = await Promise.all([who({}), who({ CLAUDE_CONFIG_DIR: cfg.pro.configDir })])
  if (max?.email && pro?.email && max.email === pro.email && max.orgId === pro.orgId) {
    say('Warning: claude and claude2 share a login, so Pro work bills to Max. Run claude2 auth login --claudeai with your student account.')
  }
}

function printPlan(units) {
  const width = Math.max(...units.map(u => u.id.length))
  for (const u of units) {
    const waits = u.depends_on.length ? `waits on ${u.depends_on.map(d => `${d.unit} (${d.consumes})`).join(', ')}` : 'starts immediately'
    say(`  ${u.id.padEnd(width)}  ${u.lane.padEnd(9)}  ${waits}`)
  }
}

export async function newRun({ project, brief, agents: injected, interactive = process.stdin.isTTY, ask }) {
  const base = await prepareProject(project)
  const cfg = loadConfig(project)
  const runId = newRunId()
  const runDir = ensureDir(path.join(runsRoot(), runId))
  const trace = new Trace(runDir)
  const agents = injected ?? makeAgents({ cfg, trace })
  const state = { runId, project, base, branch: `devcrew/${runId}`, status: 'running', brief, units: {}, started: new Date().toISOString() }
  const save = () => writeJson(path.join(runDir, 'state.json'), state)
  const stage = name => ensureDir(path.join(runDir, name))
  const checkOpts = { scratchDir: stage('checks'), timeoutMs: cfg.timeoutMinutes.check * 60000 }
  const node = async (name, fn) => {
    const started = Date.now()
    trace.log({ node: name, event: 'start' })
    try {
      const out = await fn(stage(name))
      trace.log({ node: name, event: 'end', ms: Date.now() - started })
      return out
    } catch (err) {
      trace.log({ node: name, event: 'error', error: err.message })
      throw err
    }
  }
  writeText(path.join(runDir, 'brief.txt'), brief)
  save()
  say(`Run ${runId}`)
  say(`Project: ${project} (base branch ${base})`)
  say(`Trace and handoffs: ${runDir}`)
  if (!injected) await warnSharedLogin(cfg)

  try {
    // Intake, a code node: what earlier runs taught this project, and what is in it now.
    const constraints = readConstraints(project)
    const rates = await rollbackRates(project)
    const files = (await git(project, 'ls-files')).split(/\r?\n/).filter(Boolean).slice(0, 300).join('\n')
    if (constraints.length) say(`Loaded ${constraints.length} constraint(s) from earlier runs.`)
    const wtRoot = ensureDir(path.join(runDir, 'wt'))
    const integ = path.join(wtRoot, '_integration')
    await git(project, 'worktree', 'add', '-q', '-b', state.branch, integ, base)

    // Spec: Codex turns the request into a buildable, checkable spec.
    say('Codex is writing the spec.')
    const { answer: specOut } = await node('01-spec', dir => agents.codex({
      node: 'spec', stageDir: dir, cwd: project, prompt: P.spec({ brief, constraints, files }),
      schema: S.SPEC, effort: cfg.codex.effort.spec,
    }))
    state.title = specOut.title
    state.commitMessage = commitMessage(specOut.commit_message, specOut.title)
    save()
    say(`Spec: ${specOut.title}`)
    say(list(specOut.definition_of_done))

    // Acceptance: Pro reads the brief as a product reviewer. It never sees code.
    say('Pro is writing acceptance criteria and looking for gaps.')
    let acc
    try {
      acc = (await node('02-acceptance', dir => agents.claude({
        node: 'acceptance', stageDir: dir, account: 'pro', cwd: dir, prompt: P.acceptance({ brief, specOut }),
        schema: S.ACCEPTANCE, tools: 'WebSearch,WebFetch', effort: cfg.pro.effort,
      }))).answer
    } catch (err) {
      say(`Pro was unavailable, so the definition of done stands in for acceptance criteria. ${err.message}`)
      acc = { criteria: specOut.definition_of_done.map((text, i) => ({ id: `d${i + 1}`, text, kind: 'requirement' })), journey: '', tradeoff: '', gaps: [] }
    }
    const criteria = [...acc.criteria.map(c => `[${c.kind}] ${c.text}`), ...acc.gaps.map(g => `[gap raised by reviewer] ${g}`)]

    // Split, then validate in code. The validator sends the plan back until it holds.
    let plan
    let errors = []
    let previous = null
    for (let i = 0; i <= cfg.splitRetries; i++) {
      say(i ? `Codex is fixing ${errors.length} problem(s) in the plan.` : 'Codex is splitting the work into units.')
      plan = (await node(`03-split-${i + 1}`, dir => agents.codex({
        node: 'split', stageDir: dir, cwd: project,
        prompt: P.split({ specOut, criteria, constraints, files, previousErrors: errors, previousPlan: previous }),
        schema: S.PLAN, effort: cfg.codex.effort.split,
      }))).answer
      errors = validatePlan(plan.units, { protectedFiles: plan.test_files })
      trace.log({ node: 'validate-plan', attempt: i + 1, errors })
      if (!errors.length) break
      previous = plan
    }
    if (errors.length) throw new Error(`The plan still fails validation:\n${list(errors)}`)
    writeJson(path.join(runDir, 'plan.json'), plan)
    say(`Plan: ${plan.units.length} unit(s). ${plan.rationale}`)
    printPlan(plan.units)

    // Fan out with no edge between them: Codex writes the checks, Pro designs QA scenarios.
    say('Codex is writing the checks first while Pro designs QA scenarios.')
    const beforeTests = await git(integ, 'rev-parse', 'HEAD')
    const [, scenarioList] = await Promise.all([
      node('04-tests', dir => agents.codex({
        node: 'tests', stageDir: dir, cwd: integ, prompt: P.tests({ specOut, criteria, plan }),
        schema: S.TESTS, sandbox: 'workspace-write', effort: cfg.codex.effort.tests,
      })),
      node('04-scenarios', dir => agents.claude({
        node: 'scenarios', stageDir: dir, account: 'pro', cwd: dir, prompt: P.scenarios({ brief, specOut, criteria }),
        schema: S.SCENARIOS, tools: '', effort: cfg.pro.effort,
      })).then(r => r.answer.scenarios, err => { say(`Pro scenarios unavailable: ${err.message}`); return [] }),
    ])
    await commitAll(integ, 'added acceptance tests')
    const written = await changedFiles(integ, beforeTests)
    const protectedFiles = [...new Set([...plan.test_files, ...written.filter(f => TEST_FILE.test(f))])]
    state.protectedFiles = protectedFiles
    save()
    for (const u of plan.units.filter(x => x.lane !== 'hard')) {
      const pre = await runChecks(integ, u.checks, checkOpts)
      const already = pre.filter(c => c.ok)
      trace.log({ node: `precheck:${u.id}`, green: already.map(c => c.command) })
      if (already.length) say(`  Note: ${u.id} has ${already.length} check(s) that pass before any work, so they cannot fail it.`)
    }

    // The unit graph. Each unit loops inside its own node; the gate decides; merges are code.
    const known = [...plan.units]
    const unitState = {}
    const handoffs = {}
    const replanCount = {}
    const corrections = []
    const replanNotes = []
    const fixedFindings = []
    const allowFor = u => commandPrefixes(u.checks).flatMap(p => [`Bash(${p}:*)`, `PowerShell(${p}:*)`])

    const record = (u, st, res) => {
      state.units[u.id] = { status: res.status, reason: res.reason ?? '', attempts: st?.attempts ?? 0, lane: u.lane }
      save()
    }

    const mergeUnit = async (u, st) => {
      const r = await gitTry(integ, 'merge', '--no-ff', '-q', '-m', `merged unit ${u.id}`, st.branch)
      if (r.code === 0) return { ok: true }
      await gitTry(integ, 'merge', '--abort')
      return { ok: false, reason: `Merge conflict: ${tail(r.stdout + r.stderr, 400)}` }
    }

    const attemptLoop = async (u, st, firstPrompt) => {
      let prompt = firstPrompt
      for (let n = 1; n <= cfg.unitAttempts; n++) {
        st.attempts++
        const label = `unit-${u.id}-${st.attempts}`
        say(`  ${u.id}: Max attempt ${n}`)
        let out
        try {
          out = await node(label, dir => agents.claude({
            node: `unit:${u.id}`, stageDir: dir, account: 'max', cwd: st.wt, prompt, schema: S.WORKER,
            resume: st.session, permissionMode: 'acceptEdits', allowedTools: allowFor(u), effort: cfg.max.effort,
          }))
        } catch (err) {
          return { status: 'failed', reason: err.message }
        }
        st.session = out.sessionId
        await commitAll(st.wt, `unit ${u.id} attempt ${st.attempts}`)
        const checks = await runChecks(st.wt, u.checks, checkOpts)
        const scope = await scopeCheck(st.wt, st.base, u.owns, protectedFiles)
        if (scope.violations.length) st.scopeViolations++
        const evidence = { lane: u.lane, checks, scope, trajectory: { attempts: n, scopeViolations: st.scopeViolations }, rollbackRate: rates[u.lane] ?? 0 }
        let verdict = gate(evidence)
        if (verdict.decision === 'review') {
          const diff = tail(await git(st.wt, 'diff', st.base, 'HEAD'), 60000)
          try {
            const r = await node(`${label}-review`, dir => agents.codex({
              node: `unit-review:${u.id}`, stageDir: dir, cwd: st.wt, prompt: P.unitReview({ unit: u, diff, checks }),
              schema: S.UNIT_REVIEW, effort: cfg.codex.effort.unitReview,
            }))
            verdict = gate({ ...evidence, review: r.answer })
          } catch (err) {
            verdict = { decision: 'hold', reason: `The review step failed, so the wide-lane gate stays shut. ${err.message}` }
          }
        }
        trace.log({ node: `gate:${u.id}`, attempt: n, decision: verdict.decision, reason: verdict.reason, checks: checks.map(c => ({ command: c.command, ok: c.ok })), changed: scope.changed })
        if (verdict.decision === 'merge') {
          const merged = await mergeUnit(u, st)
          if (!merged.ok) return { status: 'failed', reason: merged.reason }
          handoffs[u.id] = out.answer.handoff
          if (st.envelopes.length) corrections.push(`${st.envelopes.join('\n\n')}\nACCEPTED  ${u.id} green on attempt ${n}: ${out.answer.summary}`)
          say(`  ${u.id}: merged. ${verdict.reason}`)
          return { status: 'merged', reason: verdict.reason }
        }
        if (verdict.decision === 'hold') {
          say(`  ${u.id}: held for you. ${verdict.reason}`)
          return { status: 'held', reason: verdict.reason }
        }
        if (out.answer.check_dispute?.trim() && n >= 2) {
          return { status: 'held', reason: `Max disputes a check: ${out.answer.check_dispute}` }
        }
        const env = envelope({
          unit: u.id, reason: verdict.reason, evidence: verdict.evidence,
          scope: verdict.scope || `Change only ${u.owns.join(', ')}. Do not touch tests or other units' files.`,
        })
        st.envelopes.push(env)
        say(`  ${u.id}: returned. ${verdict.reason}`)
        prompt = P.retry(env)
      }
      return { status: 'exhausted' }
    }

    const runUnit = async u => {
      if (u.lane === 'hard') {
        const res = { status: 'held', reason: 'Hard-to-reverse lane. Left for you to do by hand.' }
        say(`  ${u.id}: held. ${res.reason}`)
        record(u, null, res)
        return res
      }
      const st = { wt: path.join(wtRoot, u.id), branch: `${state.branch}-${u.id}`, session: null, envelopes: [], scopeViolations: 0, attempts: 0 }
      await git(project, 'worktree', 'add', '-q', '-b', st.branch, st.wt, state.branch)
      st.base = await git(st.wt, 'rev-parse', 'HEAD')
      unitState[u.id] = st
      const deps = u.depends_on.map(d => ({ ...d, handoff: handoffs[d.unit] ?? '(no handoff recorded)' }))
      let res = await attemptLoop(u, st, P.worker({ unit: u, specOut, constraints, deps, protectedFiles }))
      if (res.status === 'exhausted') {
        const root = u.replanOf ?? u.id
        replanCount[root] = (replanCount[root] ?? 0) + 1
        if (replanCount[root] > cfg.replansPerUnit) {
          res = { status: 'failed', reason: `Failed ${cfg.unitAttempts} corrections after a replan. The plan needs a person.` }
        } else {
          say(`  ${u.id}: failed ${cfg.unitAttempts} corrections. The plan is the likely fault; Codex is replanning this unit.`)
          try {
            const r = await node(`replan-${u.id}`, dir => agents.codex({
              node: 'replan', stageDir: dir, cwd: integ,
              prompt: P.replan({ unit: u, envelopes: st.envelopes, specOut, constraints, existingIds: known.map(k => k.id) }),
              schema: S.PLAN, effort: cfg.codex.effort.split,
            }))
            const reps = r.answer.units.map(x => ({ ...x, replanOf: root }))
            const errs = validatePlan(reps, { protectedFiles, existing: known.filter(k => k.id !== u.id) })
            if (errs.length) {
              res = { status: 'failed', reason: `The replan failed validation: ${errs.join(' ')}` }
            } else {
              known.push(...reps)
              replanNotes.push(`${u.id} was replaced by ${reps.map(x => x.id).join(', ')}. ${r.answer.rationale}\nLast return:\n${st.envelopes.at(-1)}`)
              res = { status: 'replaced', reason: `Replanned into ${reps.map(x => x.id).join(', ')}`, replacements: reps }
            }
          } catch (err) {
            res = { status: 'failed', reason: err.message }
          }
        }
      }
      record(u, st, res)
      return res
    }

    say('Max is building. Units with no edge between them run in parallel.')
    await schedule(plan.units, runUnit, {
      concurrency: cfg.maxParallel,
      onEvent: e => {
        trace.log({ node: `graph:${e.unit}`, status: e.status, reason: e.reason })
        if (e.status === 'blocked') {
          state.units[e.unit] = { status: 'blocked', reason: e.reason, attempts: 0, lane: known.find(k => k.id === e.unit)?.lane }
          say(`  ${e.unit}: blocked. It ${e.reason}.`)
        }
      },
    })

    // Integration: deterministic checks first, then Codex tests and reviews the merged build.
    const merged = () => known.filter(u => state.units[u.id]?.status === 'merged')
    let review = null
    let fixCounter = 0
    for (let round = 1; round <= cfg.integrationRounds + 1; round++) {
      const seen = new Set()
      const allChecks = [...specOut.global_checks, ...merged().flatMap(u => u.checks)].filter(c => !seen.has(c.command) && seen.add(c.command))
      say(`Running ${allChecks.length} check(s) on the merged build.`)
      const results = await runChecks(integ, allChecks, checkOpts)
      trace.log({ node: `integration-checks-${round}`, results: results.map(c => ({ command: c.command, ok: c.ok })) })
      const scratch = path.join(wtRoot, `_review-${round}`)
      await git(project, 'worktree', 'add', '-q', '--detach', scratch, state.branch)
      say(`Codex is testing and reviewing the merged build (round ${round}).`)
      let commands = []
      try {
        const r = await node(`05-review-${round}`, dir => agents.codex({
          node: 'review', stageDir: dir, cwd: scratch, sandbox: 'workspace-write', effort: cfg.codex.effort.review,
          prompt: P.review({ brief, specOut, criteria, scenarioList, units: merged(), checkResults: results, round }),
          schema: S.REVIEW,
        }))
        review = r.answer
        commands = r.commands
      } finally {
        await gitTry(project, 'worktree', 'remove', '--force', scratch)
      }
      for (const c of review.checks) say(`  ${c.command} -> ${c.outcome}`)
      if (review.verdict === 'pass' && !commands.some(c => c.exitCode === 0)) {
        say('  Codex said pass without a command that succeeded. That is not evidence, so it counts as blocked.')
        review = { ...review, verdict: 'blocked' }
      }
      // Deterministic results outrank the model: a red check is a finding even if Codex passed.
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

      // Correction edge: return each unit with its own findings, never the batch.
      const byUnit = new Map()
      for (const f of findings) {
        const key = merged().some(u => u.id === f.unit) ? f.unit : 'new'
        byUnit.set(key, [...(byUnit.get(key) ?? []), f])
      }
      say(`Returning ${byUnit.size} unit(s) for correction.`)
      let progressed = false
      await pool([...byUnit.entries()], cfg.maxParallel, async ([id, group]) => {
        const env = envelope({
          unit: id, reason: group.map(f => f.reason).join('; '), evidence: group.map(f => f.evidence).join('\n'),
          scope: group.map(f => f.scope).filter(Boolean).join(' ') || 'Fix the findings only.',
        })
        if (id === 'new') {
          const owns = [...new Set(group.flatMap(f => f.files))]
          const redChecks = allChecks.filter(c => results.some(r => r.command === c.command && !r.ok))
          const checks = redChecks.length ? redChecks : specOut.global_checks
          if (!owns.length || !checks.length) {
            say('  A finding names no owned files or checks, so it is left for you.')
            return
          }
          const u = { id: `fix-${round}-${++fixCounter}`, goal: group.map(f => f.reason).join('; '), lens: 'integration fix', lane: 'wide', owns, depends_on: [], checks, handoff: '' }
          known.push(u)
          const res = await runUnit(u)
          if (res.status === 'merged') { progressed = true; fixedFindings.push(`${env}\nACCEPTED  fixed by ${u.id}`) }
          return
        }
        const u = known.find(k => k.id === id)
        const st = unitState[id]
        const sync = await gitTry(st.wt, 'merge', '-q', '--no-edit', state.branch)
        if (sync.code !== 0) {
          await gitTry(st.wt, 'merge', '--abort')
          record(u, st, { status: 'failed', reason: 'Could not sync the unit with the merged build.' })
          return
        }
        st.base = await git(st.wt, 'rev-parse', 'HEAD')
        st.envelopes.push(env)
        say(`  ${id}: returned from integration.`)
        const res = await attemptLoop(u, st, st.session ? P.retry(env) : `${P.worker({ unit: u, specOut, constraints, deps: [], protectedFiles })}\n\n${env}`)
        record(u, st, res.status === 'exhausted' ? { status: 'failed', reason: 'Integration correction failed.' } : res)
        if (res.status === 'merged') { progressed = true; fixedFindings.push(`${env}\nACCEPTED  ${id} fixed`) }
      })
      if (!progressed) break
    }

    // Final touches, in parallel: Pro writes the walkthrough, Max derives constraints.
    say('Pro is writing the walkthrough while Max derives constraints for future runs.')
    const summary = review?.user_facing_summary || 'No verified summary is available.'
    const [walk, learned] = await Promise.all([
      node('06-walkthrough', dir => agents.claude({
        node: 'walkthrough', stageDir: dir, account: 'pro', cwd: dir, prompt: P.walkthrough({ brief, specOut, criteria, summary }),
        schema: S.WALKTHROUGH, tools: '', effort: cfg.pro.effort,
      })).then(r => r.answer, err => ({ walkthrough: `Pro was unavailable: ${err.message}`, uncovered: [] })),
      corrections.length || replanNotes.length || fixedFindings.length
        ? node('06-learn', dir => agents.claude({
          node: 'learn', stageDir: dir, account: 'max', cwd: dir, tools: '', effort: 'medium',
          prompt: P.learn({ corrections, replans: replanNotes, findings: fixedFindings, constraints }), schema: S.LEARN,
        })).then(r => r.answer.constraints, () => [])
        : Promise.resolve([]),
    ])
    const added = addConstraints(integ, learned.map(c => c.rule))
    if (added.length) await commitAll(integ, 'updated devcrew constraints')

    // Report, then the one human step.
    const unitsTable = known.map(u => {
      const s = state.units[u.id] ?? { status: 'not run', attempts: 0, reason: '' }
      return `| ${u.id} | ${u.lane} | ${s.status} | ${s.attempts} | ${String(s.reason).replace(/\|/g, '/').replace(/\n/g, ' ')} |`
    })
    const diffstat = await git(project, 'diff', '--stat', base, state.branch)
    const report = [
      `# ${specOut.title}`,
      '',
      `Run ${runId}. Branch \`${state.branch}\` from \`${base}\`.`,
      `Review verdict: **${state.review ?? 'none'}**. Estimated Claude spend: $${trace.costUsd.toFixed(2)}. Codex tokens: ${trace.codexTokens}.`,
      '',
      '| Unit | Lane | Status | Attempts | Reason |',
      '| --- | --- | --- | --- | --- |',
      ...unitsTable,
      '',
      '## Verified summary',
      '',
      summary,
      '',
      '## Walkthrough',
      '',
      walk.walkthrough,
      '',
      '## Acceptance criteria not covered',
      '',
      list(walk.uncovered),
      '',
      '## Optional polish',
      '',
      list(review?.optional_polish ?? []),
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
    const needsYou = known.filter(u => ['held', 'failed', 'blocked'].includes(state.units[u.id]?.status))
    if (needsYou.length) say(`Needs you: ${needsYou.map(u => `${u.id} (${state.units[u.id].status})`).join(', ')}. Shipping takes only merged work.`)
    if (state.review !== 'pass') say(`Warning: the review verdict is ${state.review}. Read the report before shipping.`)

    if (interactive && ask) {
      const answer = (await ask(`Ship ${state.branch} into ${base} as "${state.commitMessage}"? [y/N] `)).trim().toLowerCase()
      if (answer === 'y' || answer === 'yes') return ship(runId)
    }
    say(`To ship: devcrew ship ${runId}`)
    say(`To discard: devcrew drop ${runId}`)
    return state
  } catch (err) {
    state.status = 'failed'
    state.error = err.message
    save()
    say(`Run failed: ${err.message}`)
    say(`Everything so far is in ${runDir}. Clean up with: devcrew drop ${runId}`)
    throw err
  }
}

function loadState(runId) {
  const state = readJson(path.join(runsRoot(), runId, 'state.json'))
  if (!state) throw new Error(`No run named ${runId}. See devcrew runs.`)
  return state
}

async function cleanup(state) {
  const wtRoot = path.join(runsRoot(), state.runId, 'wt').replace(/\\/g, '/').toLowerCase()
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

// The single human approval: squash the merged build onto the base branch as one commit.
export async function ship(runId) {
  const state = loadState(runId)
  if (state.status === 'shipped') throw new Error(`Run ${runId} already shipped as ${state.sha}.`)
  const current = await git(state.project, 'rev-parse', '--abbrev-ref', 'HEAD')
  if (current !== state.base) throw new Error(`Check out ${state.base} first (you are on ${current}).`)
  if (!(await isClean(state.project))) throw new Error('The project has uncommitted changes. Commit or stash them first.')
  await git(state.project, 'merge', '--squash', state.branch)
  if (await isClean(state.project)) {
    say('Nothing to ship: the run made no changes.')
  } else {
    await git(state.project, 'commit', '-q', '-m', state.commitMessage)
    state.sha = await git(state.project, 'rev-parse', 'HEAD')
    const lanes = [...new Set(Object.values(state.units).filter(u => u.status === 'merged').map(u => u.lane))]
    appendHistory(state.project, { event: 'shipped', run: runId, sha: state.sha, lanes, review: state.review })
    say(`Shipped ${state.sha.slice(0, 8)}: ${state.commitMessage}`)
  }
  await cleanup(state)
  state.status = 'shipped'
  writeJson(path.join(runsRoot(), runId, 'state.json'), state)
  return state
}

export async function drop(runId) {
  const state = loadState(runId)
  await cleanup(state)
  appendHistory(state.project, { event: 'dropped', run: runId })
  state.status = 'dropped'
  writeJson(path.join(runsRoot(), runId, 'state.json'), state)
  say(`Dropped ${runId}. Its trace stays in ${path.join(runsRoot(), runId)}.`)
  return state
}

export function runs(limit = 15) {
  const root = runsRoot()
  return fs.readdirSync(root)
    .map(id => readJson(path.join(root, id, 'state.json')))
    .filter(Boolean)
    .sort((a, b) => String(b.started).localeCompare(String(a.started)))
    .slice(0, limit)
}
