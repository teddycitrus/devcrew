#!/usr/bin/env node
import path from 'node:path'
import readline from 'node:readline/promises'
import { newRun, ship, drop, runs } from './run.mjs'
import { say } from './util.mjs'

const HELP = `devcrew new [brief] [--folder <dir>]   Build from one brief, then ask you to ship it.
devcrew ship <run>                     Squash the run's merged work onto your branch.
devcrew drop <run>                     Discard the run's branches and worktrees.
devcrew runs                           List recent runs.`

function parse(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--folder' || a === '-Folder' || a === '-f') out.folder = argv[++i]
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

  if (command === 'new') {
    const project = path.resolve(args.folder ?? process.cwd())
    let brief = rest.join(' ').trim()
    if (!brief) brief = (await ask('What should we build? ')).trim()
    if (!brief) throw new Error('Enter a brief to start.')
    await newRun({ project, brief, ask })
  } else if (command === 'ship') {
    if (!rest[0]) throw new Error('Name the run: devcrew ship <run>.')
    await ship(rest[0])
  } else if (command === 'drop') {
    if (!rest[0]) throw new Error('Name the run: devcrew drop <run>.')
    await drop(rest[0])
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
