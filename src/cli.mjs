#!/usr/bin/env node
import path from 'node:path'
import readline from 'node:readline/promises'
import { newRun, resume, ship, drop, runs, traceSummary } from './run.mjs'
import { execFileSync } from 'node:child_process'
import { loadConfig } from './config.mjs'
import { loadRoster, describeRoster, detectAccounts, mergeDetected, accountsFile, MAX_ACCOUNTS } from './accounts.mjs'
import { isWindows, readJson, say, writeJson } from './util.mjs'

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
                                       adds them to your accounts file.`

function parse(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--folder' || a === '-Folder' || a === '-f') out.folder = argv[++i]
    else if (a === '--budget-usd') out.budgetUsd = Number(argv[++i])
    else if (a === '--budget-codex-tokens') out.budgetTokens = Number(argv[++i])
    else if (a === '--force') out.force = true
    else if (a === '--write') out.write = true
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
    say(describeRoster(loadRoster(loadConfig(project))))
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
  say(describeRoster(loadRoster({})))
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
