#!/usr/bin/env node
import path from 'node:path'
import readline from 'node:readline/promises'
import { newRun, resume, ship, drop, runs, traceSummary } from './run.mjs'
import { execFileSync } from 'node:child_process'
import { loadConfig, userConfigFile } from './config.mjs'
import { spendReport } from './spend.mjs'
import { loadRoster, describeRoster, explainRole, refreshCodexWindows, loadUsage, detectAccounts, mergeDetected, accountsFile, MAX_ACCOUNTS, defaultSpec, setEnabled, keepOnly, setOrder } from './accounts.mjs'
import { measuredStrengths } from './measure.mjs'
import { calibratedScores } from './calibration.mjs'
import { calibrate, calibrationSummary } from './calibrate.mjs'
import { isWindows, readJson, say, writeJson } from './util.mjs'
import { startCampaign, resumeCampaign, waitAndResume, campaigns, loadCampaign, promote, dropCampaign, reportMarkdown, DEFAULTS as EVOLVE, REPO_ROOT } from './evolve.mjs'
import { loadTasks, runTask } from './bench.mjs'
import { keepAwake } from './awake.mjs'

const HELP = `devcrew new [brief] [--folder <dir>] [budget flags]
                                       Build from one brief, then ask you to ship it. Budget flags,
                                       each for this run only: --budget-usd <n> (Claude dollars),
                                       --budget-codex-tokens <n>, --budget-total-usd <n> (all spend,
                                       Codex tokens priced in), --budget-tokens <n> (all providers),
                                       --budget-usage-percent <n> (ceiling on any usage window),
                                       --budget-usage-points <n> (window points one run may use).
devcrew resume <run> [--force] [budget flags]
                                       Continue a failed or interrupted run. A larger budget
                                       also reopens units and steps the old one skipped.
devcrew trace <run>                    Show the path a run took: nodes, attempts, gates, cost.
devcrew ship <run> [--force]           Squash the run's merged work onto your branch. Refuses unless
                                       the review verdict is pass, every check is green on the
                                       merged build and no integration correction failed; --force
                                       ships even then.
devcrew drop <run>                     Discard the run's branches and worktrees.
devcrew runs                           List recent runs.
devcrew accounts [--folder <dir>]      Show the accounts a run would use and who takes each role.
devcrew accounts detect [--write]      Find the coding-agent logins on this machine; --write
                                       adds them to your accounts file.
devcrew accounts off <id,id>           Turn accounts off (on turns them back on); runs skip them.
devcrew accounts only <id,id>          Turn on just these accounts, and the rest off.
devcrew accounts order <role|all> <id,id>
                                       Who goes first for a role, or for every role; auto goes back
                                       to ranking by plan and strengths.
devcrew accounts why <role>            Show the order for a role and the arithmetic behind each score.
devcrew calibrate [--accounts <id,id>] [--roles <role,role>] [--cases <id,id>] [--repeats <n>] [--fresh]
                                       Measure reviewer, tester and builder on work with known
                                       answers, and rank accounts on the results. Picks up where a
                                       usage limit stopped it; --fresh does every job again and
                                       replaces each result as the new one comes in.
devcrew calibrate show                 Show the last results.
devcrew new --use <id,id> [brief]      Use only these accounts for this run, kept on resume.
devcrew usage [--days <n>]             Spend per account over the last days (default 7), real runs
                                       and benchmark runs apart, and each account's usage windows.
devcrew budget [--folder <dir>]        Show the budget a run would use and where each value is set.
devcrew budget set <key> <value|none> [--folder <dir>]
devcrew budget clear <key> [--folder <dir>]
                                       Set or clear a budget key in your settings for every
                                       project, or with --folder in that project's config. Keys:
                                       claudeUsd, codexTokens, usd, tokens, usagePercent, usagePoints.
devcrew evolve [--generations <n>] [--budget-usd <n>] [--tier overlay|code] [--mode lite|balanced|heavy]
               [--minibatch <n>] [--repeats <n>] [--tasks <dir>] [--accounts <id,id>] [--promote]
               [--wait-hours <n>]
                                       Improve devcrew's own harness against the benchmark. With
                                       --wait-hours, a pause for a usage window that resets within
                                       that many hours waits for the reset and goes on.
devcrew evolve resume <campaign> [--wait-hours <n>]
                                       Continue a paused or interrupted campaign.
devcrew evolve status [<campaign>]     List campaigns, or show one campaign's report.
devcrew evolve promote <campaign> [<candidate>]
                                       Apply the best (or a named) candidate to devcrew.
devcrew evolve drop <campaign>         Remove a campaign's branches and worktrees.
devcrew bench [--split search|heldout] [--task <id>] [--tasks <dir>] [--accounts <id,id>]
                                       Score the current harness on the benchmark.`

function parse(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--folder' || a === '-Folder' || a === '-f') out.folder = argv[++i]
    else if (a === '--budget-usd') out.budgetUsd = Number(argv[++i])
    else if (a === '--budget-codex-tokens') out.budgetTokens = Number(argv[++i])
    else if (a === '--budget-total-usd') out.budgetTotalUsd = Number(argv[++i])
    else if (a === '--budget-tokens') out.budgetAllTokens = Number(argv[++i])
    else if (a === '--budget-usage-percent') out.budgetUsagePercent = Number(argv[++i])
    else if (a === '--budget-usage-points') out.budgetUsagePoints = Number(argv[++i])
    else if (a === '--days') out.days = Number(argv[++i])
    else if (a === '--use') out.use = String(argv[++i] ?? '').split(/[\s,]+/).filter(Boolean)
    else if (a === '--force') out.force = true
    else if (a === '--write') out.write = true
    else if (a === '--promote') out.promote = true
    else if (a === '--accounts') out.accounts = String(argv[++i]).split(/[\s,]+/).filter(Boolean)
    else if (a === '--roles') out.roles = String(argv[++i]).split(/[\s,]+/).filter(Boolean)
    else if (a === '--cases') out.cases = String(argv[++i]).split(/[\s,]+/).filter(Boolean)
    else if (a === '--fresh') out.fresh = true
    else if (a === '--generations') out.generations = Number(argv[++i])
    else if (a === '--tier') out.tier = argv[++i]
    else if (a === '--mode') out.mode = argv[++i]
    else if (a === '--minibatch') out.minibatch = Number(argv[++i])
    else if (a === '--repeats') out.repeats = Number(argv[++i])
    else if (a === '--tasks') out.tasks = argv[++i]
    else if (a === '--split') out.split = argv[++i]
    else if (a === '--task') out.task = argv[++i]
    else if (a === '--seed') out.seed = Number(argv[++i])
    else if (a === '--wait-hours') out.waitHours = Number(argv[++i])
    else if (a === '-h' || a === '--help') out.help = true
    else out._.push(a)
  }
  return out
}

// Budget keys, what each caps, and the range a value must fall in.
const BUDGET_KEYS = {
  claudeUsd: ['estimated Claude dollars per run', 0, Infinity],
  codexTokens: ['Codex tokens per run', 0, Infinity],
  usd: ['estimated dollars per run in all, Codex tokens priced in', 0, Infinity],
  tokens: ['tokens per run across providers', 0, Infinity],
  usagePercent: ['the highest share of any usage window an account may reach, in percent', 1, 100],
  usagePoints: ['percentage points of a usage window one run may use per account', 1, 100],
}
function checkBudgetValue(key, value) {
  const spec = BUDGET_KEYS[key]
  if (!spec) throw new Error(`Unknown budget key ${key}. Keys: ${Object.keys(BUDGET_KEYS).join(', ')}.`)
  if (value === null) return
  if (!Number.isFinite(value) || value < spec[1] || value > spec[2]) throw new Error(`budget ${key} must be a number from ${spec[1]}${spec[2] === Infinity ? ' up' : ` to ${spec[2]}`}.`)
}

// dc budget: show the budget a run here would use and where each value comes from; set or clear one key
// in your settings for every project, or in this project's config with --folder.
function budgetCommand(rest, args) {
  const [verb, key, raw] = rest
  const project = path.resolve(args.folder ?? process.cwd())
  const file = args.folder ? path.join(project, '.devcrew', 'config.json') : userConfigFile()
  if (verb === 'set' || verb === 'clear') {
    if (!key) throw new Error(`Name a budget key: devcrew budget ${verb} <key>${verb === 'set' ? ' <value>' : ''}. Keys: ${Object.keys(BUDGET_KEYS).join(', ')}.`)
    const value = verb === 'clear' ? undefined : raw === 'none' ? null : Number(raw)
    if (verb === 'set') checkBudgetValue(key, value)
    else if (!BUDGET_KEYS[key]) checkBudgetValue(key, 0)
    const conf = readJson(file, {})
    conf.budget = { ...(conf.budget ?? {}) }
    if (value === undefined) delete conf.budget[key]
    else conf.budget[key] = value
    if (!Object.keys(conf.budget).length) delete conf.budget
    writeJson(file, conf)
    say(verb === 'set' ? `Set budget ${key} to ${value === null ? 'no cap' : value} in ${file}.` : `Cleared budget ${key} in ${file}.`)
  } else if (verb) {
    throw new Error('Use devcrew budget, devcrew budget set <key> <value|none>, or devcrew budget clear <key>.')
  }
  const cfg = loadConfig(project)
  const user = readJson(userConfigFile(), {}).budget ?? {}
  const own = readJson(path.join(project, '.devcrew', 'config.json'), {}).budget ?? {}
  say(`Budget for a run in ${project}:`)
  for (const [k, [what]] of Object.entries(BUDGET_KEYS)) {
    const v = cfg.budget?.[k]
    const from = k in own ? 'this project' : k in user ? 'your settings' : 'default'
    say(`  ${k.padEnd(13)} ${String(v ?? 'no cap').padEnd(10)} ${what} (${from})`)
  }
  const roster = loadRoster(cfg)
  const capped = roster.accounts.filter(a => a.maxUsagePercent)
  if (capped.length) say(`Per account (maxUsagePercent in the accounts file): ${capped.map(a => `${a.id} ${a.maxUsagePercent}%`).join(', ')}.`)
  say(`Codex tokens are priced at $${cfg.codexUsdPerMTok} per million (codexUsdPerMTok). One run overrides any key with --budget-usd, --budget-codex-tokens, --budget-total-usd, --budget-tokens, --budget-usage-percent or --budget-usage-points.`)
}

function budgetOf(args) {
  const budget = {}
  if (Number.isFinite(args.budgetUsd)) budget.claudeUsd = args.budgetUsd
  if (Number.isFinite(args.budgetTokens)) budget.codexTokens = args.budgetTokens
  if (Number.isFinite(args.budgetTotalUsd)) budget.usd = args.budgetTotalUsd
  if (Number.isFinite(args.budgetAllTokens)) budget.tokens = args.budgetAllTokens
  if (Number.isFinite(args.budgetUsagePercent)) budget.usagePercent = args.budgetUsagePercent
  if (Number.isFinite(args.budgetUsagePoints)) budget.usagePoints = args.budgetUsagePoints
  for (const [k, v] of Object.entries(budget)) checkBudgetValue(k, v)
  return Object.keys(budget).length ? budget : undefined
}

async function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try { return await rl.question(question) } finally { rl.close() }
}

// Whether a CLI is on PATH, without running it.
function onPath(name) {
  try {
    execFileSync(isWindows ? 'where' : 'which', [name], { stdio: 'ignore', windowsHide: true })
    return true
  } catch { return false }
}

async function accounts(sub, args, rest = []) {
  if (['on', 'off', 'only', 'order'].includes(sub)) {
    // PowerShell hands an unquoted max,devin over as "max devin", so commas and spaces both separate ids.
    const ids = list => list.flatMap(x => String(x).split(/[\s,]+/)).filter(Boolean)
    const file = accountsFile()
    const spec = readJson(file, null) ?? defaultSpec(loadConfig(process.cwd()))
    let next
    if (sub === 'order') {
      const [role, ...who] = rest
      if (!role || !who.length) throw new Error('Use devcrew accounts order <role|all> <id,id,...>, or devcrew accounts order <role|all> auto.')
      next = setOrder(spec, role, ids(who))
    } else {
      if (!rest.length) throw new Error(`Name the accounts: devcrew accounts ${sub} <id,id,...>.`)
      next = sub === 'only' ? keepOnly(spec, ids(rest)) : setEnabled(spec, ids(rest), sub === 'on')
    }
    writeJson(file, next)
    say(`Saved ${file}.`)
    const project = path.resolve(args.folder ?? process.cwd())
    if (Array.isArray(loadConfig(project).accounts)) say(`Note: ${project} lists its own accounts in .devcrew/config.json, so runs there ignore this file.`)
    say('')
    sub = 'list'
  }
  if (!sub || sub === 'list') {
    const project = path.resolve(args.folder ?? process.cwd())
    const cfg = loadConfig(project)
    const roster = loadRoster(cfg)
    say(describeRoster(roster, scoringFor(roster, cfg)))
    return
  }
  if (sub === 'why') {
    if (!rest[0]) throw new Error('Name a role: devcrew accounts why <role>.')
    const cfg = loadConfig(path.resolve(args.folder ?? process.cwd()))
    const roster = loadRoster(cfg)
    say(explainRole(roster, rest[0], scoringFor(roster, cfg)))
    return
  }
  if (sub !== 'detect') throw new Error('Use devcrew accounts, devcrew accounts on|off|only <id,id>, devcrew accounts order <role|all> <id,id>, devcrew accounts why <role>, or devcrew accounts detect [--write].')
  const found = detectAccounts({ which: onPath })
  if (!found.length) { say('No logged-in Codex, Claude or Devin CLI found.'); return }
  say('Found:')
  for (const a of found) say(`  ${a.id.padEnd(10)} ${a.provider.padEnd(7)} plan ${a.plan ?? 'unknown'}${a.configDir ? `, config ${a.configDir}` : ''}${a.home ? `, home ${a.home}` : ''}`)
  if (found.some(a => !a.plan)) say('A plan marked unknown cannot be read from its login. Set "plan" for it in the accounts file so it is ranked right.')
  for (const name of ['opencode', 'cursor-agent', 'gemini', 'aider']) {
    if (onPath(name)) say(`  ${name} is installed. Add it as a "command" account to use it (see the README).`)
  }
  const file = accountsFile()
  if (!args.write) { say(`
Run devcrew accounts detect --write to save these to ${file}.`); return }
  const merged = mergeDetected(readJson(file, null), found)
  if (merged.accounts.filter(a => a.enabled !== false).length > MAX_ACCOUNTS) say(`More than ${MAX_ACCOUNTS} accounts are enabled. Set "enabled": false on some before the next run.`)
  writeJson(file, merged)
  say(`
Saved ${merged.accounts.length} account(s) to ${file}.
`)
  const roster = loadRoster({})
  say(describeRoster(roster, scoringFor(roster, {})))
}

// What a run here would rank accounts by.
function scoringFor(roster, cfg) {
  const usage = refreshCodexWindows(roster, loadUsage())
  const off = cfg.measuredStrengths === false
  return { usage, measured: off ? {} : measuredStrengths(), calibrated: off ? {} : calibratedScores(roster.accounts, { usage, cfg }) }
}

async function calibrateCommand([sub], args) {
  const cfg = loadConfig(process.cwd())
  const roster = loadRoster(cfg, { use: args.accounts ?? null })
  if (sub && sub !== 'show') throw new Error('Use devcrew calibrate [flags], or devcrew calibrate show.')
  if (sub === 'show') { say(calibrationSummary(roster, { cfg }) || 'Nothing measured yet. Run devcrew calibrate.'); return }
  const repeats = args.repeats ?? 1
  if (!Number.isInteger(repeats) || repeats < 1) throw new Error('--repeats must be a whole number of at least 1.')
  const { done, summary } = await calibrate({ roster, cfg, roles: args.roles, only: args.cases, repeats, fresh: Boolean(args.fresh) })
  say(`\n${summary || 'Nothing was measured.'}`)
  if (done.some(d => d.stopped)) process.exitCode = 1
}

async function evolve([sub, id, candidate], args) {
  const waiting = state => (args.waitHours > 0 ? waitAndResume(state, { waitHours: args.waitHours }) : state)
  if (sub === 'resume') return waiting(await resumeCampaign(id ?? needId()))
  if (sub === 'promote') return promote(id ?? needId(), candidate)
  if (sub === 'drop') return dropCampaign(id ?? needId())
  if (sub === 'status') {
    if (id) {
      const st = loadCampaign(id)
      say(st.status === 'finished' ? reportMarkdown(st, loadTasks(st.tasksDir), { ...EVOLVE, ...st.opts }) : `${st.id}: ${st.status}, generation ${st.gen} of ${st.opts.generations}${st.paused ? `. ${st.paused}` : ''}`)
      return
    }
    for (const c of campaigns()) say(`${c.id}  ${String(c.status).padEnd(9)}  gen ${c.gen}/${c.opts.generations}  best ${c.best ?? '-'}${c.promoted ? `  promoted ${c.promoted}` : ''}`)
    return
  }
  if (sub) throw new Error(`Unknown evolve command ${sub}. See devcrew -h.`)
  function needId() { throw new Error('Name the campaign. See devcrew evolve status.') }
  return waiting(await startCampaign({
    generations: args.generations, budgetUsd: args.budgetUsd, codexTokens: args.budgetTokens, tier: args.tier, mode: args.mode,
    minibatch: args.minibatch, repeats: args.repeats, tasks: args.tasks, promote: args.promote, seed: args.seed, accounts: args.accounts,
  }))
}

async function bench(args) {
  const { drop } = await import('./run.mjs')
  const root = REPO_ROOT
  const tasks = loadTasks(args.tasks ? path.resolve(args.tasks) : undefined)
    .filter(t => (!args.split || t.split === args.split) && (!args.task || t.id === args.task))
  if (!tasks.length) throw new Error('No benchmark task matches.')
  let pass = 0, score = 0, cost = 0
  for (const task of tasks) {
    say(`${task.id} (${task.split})...`)
    // An explicit -BudgetUsd caps every task, even one with its own budgetUsd.
    const capped = Number.isFinite(args.budgetUsd) ? { ...task, budgetUsd: args.budgetUsd } : task
    const r = await runTask({ task: capped, harnessRoot: root, budgetUsd: 3, accounts: args.accounts, dropRun: id => drop(id) })
    say(`  ${r.infra ? `infra failure: ${r.error}` : r.success ? 'pass' : 'fail'}: ${r.checks.filter(c => c.ok).length}/${task.checks.length} hidden checks, $${r.costUsd.toFixed(2)}, ${r.tokens} Codex tokens, ${Math.round(r.ms / 1000)}s, run ${r.runId ?? '-'}`)
    const failed = r.checks.filter(c => !c.ok).map(c => c.name)
    if (failed.length) say(`  failed: ${failed.join(', ')}`)
    if (r.stages) {
      const spent = Object.entries(r.stages.cost).filter(([, v]) => v > 0).map(([k, v]) => `${k} $${v.toFixed(2)}`)
      const toks = Object.entries(r.stages.tokens).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${v}`)
      say(`  stages: ${[...spent, ...toks.map(t => `${t} tokens`)].join(', ') || 'none'}; ${r.stages.reviewRounds} review round(s), ${r.stages.buildAttempts} build attempt(s), ${r.stages.returns} return(s)`)
    }
    pass += r.success ? 1 : 0
    score += r.fraction
    cost += r.costUsd
  }
  say(`${pass}/${tasks.length} tasks pass, mean score ${(score / tasks.length).toFixed(2)}, $${cost.toFixed(2)} estimated.`)
}

async function main() {
  const args = parse(process.argv.slice(2))
  const [command, ...rest] = args._
  if (args.help || !command) { say(HELP); return }
  const needRun = () => {
    if (!rest[0]) throw new Error(`Name the run: devcrew ${command} <run>. See devcrew runs.`)
    return rest[0]
  }

  if (command === 'new') {
    const project = path.resolve(args.folder ?? process.cwd())
    let brief = rest.join(' ').trim()
    if (!brief) brief = (await ask('What should we build? ')).trim()
    if (!brief) throw new Error('Enter a brief to start.')
    await newRun({ project, brief, ask, budget: budgetOf(args), use: args.use })
  } else if (command === 'resume') {
    await resume(needRun(), { ask, force: Boolean(args.force), budget: budgetOf(args), use: args.use })
  } else if (command === 'trace') {
    say(traceSummary(needRun()))
  } else if (command === 'ship') {
    await ship(needRun(), { force: Boolean(args.force) })
  } else if (command === 'drop') {
    await drop(needRun())
  } else if (command === 'runs') {
    for (const r of runs()) say(`${r.runId}  ${String(r.status).padEnd(17)}  ${r.title ?? ''}  ${r.project}`)
  } else if (command === 'evolve') {
    await evolve(rest, args)
  } else if (command === 'bench') {
    await bench(args)
  } else if (command === 'calibrate') {
    await calibrateCommand(rest, args)
  } else if (command === 'accounts') {
    await accounts(rest[0], args, rest.slice(1))
  } else if (command === 'usage') {
    const roster = loadRoster(loadConfig(process.cwd()))
    say(spendReport({ days: Number.isFinite(args.days) && args.days > 0 ? args.days : 7, usage: refreshCodexWindows(roster, loadUsage()), roster, codexUsdPerMTok: loadConfig(process.cwd()).codexUsdPerMTok }))
  } else if (command === 'budget') {
    budgetCommand(rest, args)
  } else {
    say(HELP)
    process.exitCode = 1
  }
}

// Commands that run models for minutes or hours keep the computer from idling into sleep while they work.
const release = ['new', 'resume', 'bench', 'evolve', 'calibrate'].includes(process.argv[2]) ? keepAwake() : () => {}
main().catch(err => {
  process.stderr.write(`${err.message}\n`)
  process.exitCode = 1
}).finally(release)
