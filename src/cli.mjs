#!/usr/bin/env node
import path from 'node:path'
import readline from 'node:readline/promises'
import { newRun, resume, ship, drop, runs, traceSummary } from './run.mjs'
import { say } from './util.mjs'

const HELP = `devcrew new [brief] [--folder <dir>] [--budget-usd <n>] [--budget-codex-tokens <n>]
                                       Build from one brief, then ask you to ship it.
devcrew resume <run> [--force]         Continue a failed or interrupted run.
devcrew trace <run>                    Show the path a run took: nodes, attempts, gates, cost.
devcrew ship <run>                     Squash the run's merged work onto your branch.
devcrew drop <run>                     Discard the run's branches and worktrees.
devcrew runs                           List recent runs.`

function parse(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--folder' || a === '-Folder' || a === '-f') out.folder = argv[++i]
    else if (a === '--budget-usd') out.budgetUsd = Number(argv[++i])
    else if (a === '--budget-codex-tokens') out.budgetTokens = Number(argv[++i])
    else if (a === '--force') out.force = true
    else if (a === '-h' || a === '--help') out.help = true
    else out._.push(a)
  }
  return out
}

async function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try { return await rl.question(question) } finally { rl.close() }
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
    const budget = {}
    if (Number.isFinite(args.budgetUsd)) budget.claudeUsd = args.budgetUsd
    if (Number.isFinite(args.budgetTokens)) budget.codexTokens = args.budgetTokens
    await newRun({ project, brief, ask, budget: Object.keys(budget).length ? budget : undefined })
  } else if (command === 'resume') {
    await resume(needRun(), { ask, force: Boolean(args.force) })
  } else if (command === 'trace') {
    say(traceSummary(needRun()))
  } else if (command === 'ship') {
    await ship(needRun())
  } else if (command === 'drop') {
    await drop(needRun())
  } else if (command === 'runs') {
    for (const r of runs()) say(`${r.runId}  ${String(r.status).padEnd(17)}  ${r.title ?? ''}  ${r.project}`)
  } else {
    say(HELP)
    process.exitCode = 1
  }
}

main().catch(err => {
  process.stderr.write(`${err.message}\n`)
  process.exitCode = 1
})
