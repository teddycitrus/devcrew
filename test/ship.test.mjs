import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { projectKey } from '../src/util.mjs'
import { tmpDir } from './tmp.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const cli = path.join(root, 'src', 'cli.mjs')
const launcher = path.join(root, 'devcrew.ps1')
const windowsOnly = { skip: process.platform !== 'win32' }
const hasChanges = [
  { id: 'parse-input', file: 'input.txt', content: 'input\n' },
  { id: 'write-output', file: 'output.txt', content: 'output\n' },
]
const allCorrectionsFailed = hasChanges.map(unit => unit.id)

function fixture({ review, failed = [], red = [], status = 'awaiting-approval', empty = false } = {}) {
  const folder = tmpDir('devcrew-ship')
  const home = path.join(folder, 'home')
  const project = path.join(folder, 'project')
  const runId = '20261231-234501-a1b2'
  const branch = `devcrew/${runId}`
  const runDir = path.join(home, 'runs', runId)
  const integration = path.join(runDir, 'wt', '_integration')
  const unitWorktree = path.join(runDir, 'wt', hasChanges[0].id)
  const stateFile = path.join(runDir, 'state.json')
  const historyFile = path.join(home, 'projects', projectKey(project), 'history.jsonl')
  const commitMessage = 'added input parsing and output writing'
  const env = { ...process.env, DEVCREW_HOME: home }
  const git = (...args) => execFileSync('git', args, {
    cwd: project, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()

  fs.mkdirSync(project)
  git('init', '-q', '-b', 'main')
  const baselineFile = path.join(project, 'base.txt')
  fs.writeFileSync(baselineFile, 'baseline\n')
  git('add', 'base.txt')
  git('commit', '-qm', 'baseline')
  const baseHead = git('rev-parse', 'HEAD')
  fs.mkdirSync(path.dirname(integration), { recursive: true })
  git('worktree', 'add', '-q', '-b', branch, integration)
  for (const unit of empty ? [] : hasChanges) {
    fs.writeFileSync(path.join(integration, unit.file), unit.content)
    git('-C', integration, 'add', unit.file)
    git('-C', integration, 'commit', '-qm', `added ${unit.id}`)
  }
  git('worktree', 'add', '-q', '-b', `${branch}-${hasChanges[0].id}`, unitWorktree, branch)
  const units = Object.fromEntries((empty ? [] : hasChanges).map(({ id, file }) => [
    id,
    { status: 'merged', lane: 'contained', owns: [file], files: [file],
      correction: failed.includes(id) ? 'failed' : id === hasChanges[0].id ? 'paused' : null },
  ]))
  fs.writeFileSync(stateFile, JSON.stringify({
    runId, project, base: 'main', branch, status, commitMessage, units, review,
    integrationChecks: [{ command: 'node --test', ok: true }, ...red.map(command => ({ command, ok: false }))],
  }))
  fs.mkdirSync(path.dirname(historyFile), { recursive: true })
  const previousHistory = JSON.stringify({ event: 'dropped', run: '20261231-220500-acde' }) + '\n'
  fs.writeFileSync(historyFile, previousHistory)

  // Change tracked-file stat data without making the worktree dirty. An ordinary Git
  // status can now write the index, so a guard that runs after it can be detected.
  const oldTime = new Date('2021-01-01T00:00:00Z')
  fs.utimesSync(baselineFile, oldTime, oldTime)

  return {
    env, git, project, branch, runId, baseHead, review, empty, units, commitMessage,
    stateFile, historyFile, previousHistory, integration, unitWorktree,
    tree: git('rev-parse', `${branch}^{tree}`),
  }
}

function worktreeFiles(dir) {
  return Object.fromEntries(fs.readdirSync(dir).filter(name => name !== '.git').map(name => [
    name, fs.readFileSync(path.join(dir, name)),
  ]))
}

function snapshot(run) {
  return {
    head: run.git('rev-parse', 'HEAD'),
    refs: run.git('show-ref'),
    index: fs.readFileSync(path.join(run.project, '.git', 'index')),
    worktreeList: run.git('worktree', 'list', '--porcelain'),
    files: worktreeFiles(run.project),
    integrationFiles: worktreeFiles(run.integration),
    unitFiles: worktreeFiles(run.unitWorktree),
    state: fs.readFileSync(run.stateFile),
    history: fs.readFileSync(run.historyFile),
  }
}

function invoke(command, args, env = process.env) {
  const result = spawnSync(command, args, { env, cwd: root, encoding: 'utf8', timeout: 30000 })
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  return { code: result.status, output: result.stdout + result.stderr }
}

function ship(run, force = false) {
  return invoke(process.execPath, [cli, 'ship', run.runId, ...(force ? ['--force'] : [])], run.env)
}

function powershell(args, env) {
  return invoke('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', launcher, ...args,
  ], env)
}

function shipWithoutInput(run) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'ship', run.runId], { env: run.env, cwd: root })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { output += chunk })
    const deadline = setTimeout(() => child.kill(), 30000)
    child.on('error', reject)
    child.on('close', (code, signal) => {
      clearTimeout(deadline)
      if (signal) reject(new Error(`Standalone ship did not exit with stdin open: ${output}`))
      else resolve({ code, output })
    })
  })
}

function assertRefused({ code, output }, run, failed = []) {
  assert.ok(Number.isInteger(code) && code !== 0, output)
  assert.doesNotMatch(output, /\[y\/N\]/i)
  assert.match(output, /\breview\b|\bverdict\b/i)
  if (run.review === undefined) assert.match(output, /missing|absent|none|unset|unrecorded|unknown|no .*verdict|no .*review|not (?:recorded|set)/i)
  else assert.ok(output.split(/[^\w-]+/).includes(run.review), output)
  for (const id of failed) assert.ok(output.includes(id), output)
  if (failed.length) assert.match(output, /correction/i)
  assert.ok(output.includes(`devcrew ship ${run.runId} --force`), output)
}

function assertShipped({ code, output }, run) {
  assert.equal(code, 0, output)
  const state = JSON.parse(fs.readFileSync(run.stateFile, 'utf8'))
  const head = run.git('rev-parse', 'HEAD')
  assert.equal(state.status, 'shipped')
  assert.equal(run.git('rev-parse', 'HEAD^{tree}'), run.tree)
  assert.equal(run.git('status', '--porcelain'), '')
  assert.equal(run.git('for-each-ref', '--format=%(refname)', `refs/heads/${run.branch}*`), '')
  assert.equal(run.git('worktree', 'list', '--porcelain').split(/\r?\n/).filter(line => line.startsWith('worktree ')).length, 1)
  assert.ok(!fs.existsSync(run.integration) && !fs.existsSync(run.unitWorktree))
  const history = fs.readFileSync(run.historyFile, 'utf8')
  assert.ok(history.startsWith(run.previousHistory))
  if (run.empty) {
    assert.equal(head, run.baseHead)
    assert.equal(history, run.previousHistory)
    assert.match(output, /nothing to ship/i)
    return
  }
  assert.equal(run.git('log', '-1', '--format=%P'), run.baseHead)
  assert.equal(run.git('log', '-1', '--format=%B'), run.commitMessage)
  assert.equal(state.sha, head)
  assert.equal(history.trimEnd().split(/\r?\n/).length, 2)
  const { t: timestamp, ...entry } = JSON.parse(history.slice(run.previousHistory.length))
  assert.ok(Number.isFinite(Date.parse(timestamp)))
  assert.deepEqual(entry, {
    event: 'shipped', run: run.runId, sha: head,
    units: Object.entries(run.units).map(([id, { lane, owns, files }]) => ({ id, lane, owns, files })),
    lanes: ['contained'], ...(run.review === undefined ? {} : { review: run.review }),
  })
}

for (const [name, review, failed] of [
  ['non-passing review', 'fail', []],
  ['missing review', undefined, []],
  ['passing review with failed corrections', 'pass', allCorrectionsFailed],
  ['non-passing review and failed corrections', 'blocked', allCorrectionsFailed],
  ['differently cased verdict', 'PASS', []],
]) {
  test(`standalone ship refuses ${name} without touching the run, and force still ships it`, async () => {
    const run = fixture({ review, failed })
    const before = snapshot(run)
    const result = await shipWithoutInput(run)
    assertRefused(result, run, failed)
    assert.deepEqual(snapshot(run), before)
    assertShipped(ship(run, true), run)
  })
}

test('standalone ship refuses a passing review over a check that is red on the merged build', async () => {
  const run = fixture({ review: 'pass', red: ['python -m unittest tests.test_total'] })
  const before = snapshot(run)
  const result = await shipWithoutInput(run)
  assertRefused(result, run)
  assert.match(result.output, /Red on the merged build: python -m unittest tests\.test_total\./)
  assert.deepEqual(snapshot(run), before)
  assertShipped(ship(run, true), run)
})

test('the PowerShell launcher refuses a blocked run and forwards -Force', windowsOnly, () => {
  const run = fixture({ review: 'blocked' })
  const before = snapshot(run)
  assertRefused(powershell(['ship', run.runId], run.env), run)
  assert.deepEqual(snapshot(run), before)
  assertShipped(powershell(['ship', run.runId, '-Force'], run.env), run)
})

for (const [reason, status, prepare, diagnostic] of [
  ['unfinished run', 'failed', () => {}, /\bresume\b/i],
  ['wrong branch', undefined, run => {
    run.git('update-ref', 'refs/heads/other', run.baseHead)
    run.git('symbolic-ref', 'HEAD', 'refs/heads/other')
  }, /\bmain\b.*\bother\b|\bother\b.*\bmain\b/i],
  ['dirty tree', undefined, run => {
    fs.appendFileSync(path.join(run.project, 'base.txt'), 'uncommitted\n')
  }, /uncommitted|dirty/i],
]) {
  test(`force still refuses an eligible review override on a ${reason}`, () => {
    const run = fixture({ review: 'blocked', status })
    prepare(run)
    const before = snapshot(run)
    const result = ship(run, true)
    assert.ok(Number.isInteger(result.code) && result.code !== 0, result.output)
    assert.match(result.output, diagnostic)
    const after = snapshot(run)
    // The existing eligibility checks may refresh index stat data.
    delete before.index
    delete after.index
    assert.deepEqual(after, before)
  })
}

for (const force of [false, true]) {
  for (const empty of [false, true]) {
    test(`passing run preserves ${empty ? 'no-change cleanup' : 'squash and history'} ${force ? 'with' : 'without'} force`, () => {
      const run = fixture({ review: 'pass', empty })
      assertShipped(ship(run, force), run)
    })
  }
}

function assertForceHelp({ code, output }, flag) {
  assert.equal(code, 0, output)
  const shipHelp = output.split(/\r?\n/).findIndex(line => /\bship\s+<run>/i.test(line))
  assert.ok(shipHelp >= 0, output)
  const lines = output.split(/\r?\n/)
  const section = [lines[shipHelp]]
  for (const line of lines.slice(shipHelp + 1)) {
    if (/^\s*(?:dc|devcrew)\s+(?!ship\b)\w+/i.test(line)) break
    section.push(line)
  }
  const text = section.join(' ')
  assert.ok(text.includes(flag), text)
  assert.match(text, /review|verdict/i)
  assert.match(text, /correction/i)
  assert.match(text, /override|bypass|allow|despite|even|ignored?|skip/i)
}

test('CLI help explains the shipping override', () => {
  assertForceHelp(invoke(process.execPath, [cli, '--help']), '--force')
})

test('PowerShell help explains the shipping override', windowsOnly, () => {
  assertForceHelp(powershell(['-Help']), '-Force')
})
