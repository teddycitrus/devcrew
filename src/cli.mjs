#!/usr/bin/env node
import path from 'node:path'
import readline from 'node:readline/promises'
import { newRun, resume, ship, drop, runs, traceSummary } from './run.mjs'
import { execFileSync } from 'node:child_process'
import { loadConfig } from './config.mjs'
import { loadRoster, describeRoster, refreshCodexWindows, loadUsage, detectAccounts, mergeDetected, accountsFile, MAX_ACCOUNTS } from './accounts.mjs'
import { measuredStrengths } from './measure.mjs'
import { isWindows, readJson, say, writeJson } from './util.mjs'
import { startCampaign, resumeCampaign, campaigns, loadCampaign, promote, dropCampaign, reportMarkdown, DEFAULTS as EVOLVE, REPO_ROOT } from './evolve.mjs'
import { loadTasks, runTask } from './bench.mjs'

const HELP = `devcrew new [brief] [--folder <dir>] [--budget-usd <n>] [--budget-codex-tokens <n>]
                                       Build from one brief, then ask you to ship it.
devcrew resume <run> [--force] [--budget-usd <n>] [--budget-codex-tokens <n>]
                                       Continue a failed or interrupted run. A larger budget
                                       also reopens units and steps the old one skipped.
devcrew trace <run>                    Show the path a run took: nodes, attempts, gates, cost.
devcrew ship <run>                     Squash the run's merged work onto your branch.
devcrew drop <run>                     Discard the run's branches and worktrees.
devcrew runs                           List recent runs.
devcrew accounts [--folder <dir>]      Show the accounts a run would use and who takes each role.
devcrew accounts detect [--write]      Find the coding-agent logins on this machine; --write
                                       adds them to your accounts file.
devcrew evolve [--generations <n>] [--budget-usd <n>] [--tier overlay|code] [--mode lite|balanced|heavy]
               [--minibatch <n>] [--repeats <n>] [--tasks <dir>] [--accounts <id,id>] [--promote]
                                       Improve devcrew's own harness against the benchmark.
devcrew evolve resume <campaign>       Continue a paused or interrupted campaign.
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
    else if (a === '--force') out.force = true
    else if (a === '--write') out.write = true
    else if (a === '--promote') out.promote = true
    else if (a === '--accounts') out.accounts = String(argv[++i]).split(',').map(x => x.trim()).filter(Boolean)
    else if (a === '--generations') out.generations = Number(argv[++i])
    else if (a === '--tier') out.tier = argv[++i]
    else if (a === '--mode') out.mode = argv[++i]
    else if (a === '--minibatch') out.minibatch = Number(argv[++i])
    else if (a === '--repeats') out.repeats = Number(argv[++i])
    else if (a === '--tasks') out.tasks = argv[++i]
    else if (a === '--split') out.split = argv[++i]
    else if (a === '--task') out.task = argv[++i]
    else if (a === '--seed') out.seed = Number(argv[++i])
    else if (a === '-h' || a === '--help') out.help = true
    else out._.push(a)
  }
  return out
}

function budgetOf(args) {
  const budget = {}
  if (Number.isFinite(args.budgetUsd)) budget.claudeUsd = args.budgetUsd
  if (Number.isFinite(args.budgetTokens)) budget.codexTokens = args.budgetTokens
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

async function accounts(sub, args) {
  if (!sub || sub === 'list') {
    const project = path.resolve(args.folder ?? process.cwd())
    const cfg = loadConfig(project)
    const roster = loadRoster(cfg)
    say(describeRoster(roster, { usage: refreshCodexWindows(roster, loadUsage()), measured: cfg.measuredStrengths === false ? {} : measuredStrengths() }))
    return
  }
  if (sub !== 'detect') throw new Error('Use devcrew accounts, or devcrew accounts detect [--write].')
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
  say(describeRoster(loadRoster({}), { measured: measuredStrengths() }))
}

async function evolve([sub, id, candidate], args) {
  if (sub === 'resume') return resumeCampaign(id ?? needId())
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
  return startCampaign({
    generations: args.generations, budgetUsd: args.budgetUsd, codexTokens: args.budgetTokens, tier: args.tier, mode: args.mode,
    minibatch: args.minibatch, repeats: args.repeats, tasks: args.tasks, promote: args.promote, seed: args.seed, accounts: args.accounts,
  })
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
    await newRun({ project, brief, ask, budget: budgetOf(args) })
  } else if (command === 'resume') {
    await resume(needRun(), { ask, force: Boolean(args.force), budget: budgetOf(args) })
  } else if (command === 'trace') {
    say(traceSummary(needRun()))
  } else if (command === 'ship') {
    await ship(needRun())
  } else if (command === 'drop') {
    await drop(needRun())
  } else if (command === 'runs') {
    for (const r of runs()) say(`${r.runId}  ${String(r.status).padEnd(17)}  ${r.title ?? ''}  ${r.project}`)
  } else if (command === 'evolve') {
    await evolve(rest, args)
  } else if (command === 'bench') {
    await bench(args)
  } else if (command === 'accounts') {
    await accounts(rest[0], args)
  } else {
    say(HELP)
    process.exitCode = 1
  }
}

main().catch(err => {
  process.stderr.write(`${err.message}\n`)
  process.exitCode = 1
})
