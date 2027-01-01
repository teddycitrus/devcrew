import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { tmpDir } from './tmp.mjs'

const home = tmpDir('devcrew-signedout')
process.env.DEVCREW_HOME = home
// Never read this machine's Codex sessions or model list.
process.env.CODEX_HOME = tmpDir('devcrew-codex-home')
// An eval run keeps usage out of the ranking; these tests are about ordinary runs.
delete process.env.DEVCREW_EVAL

const usagePath = path.join(home, 'usage.json')
beforeEach(() => {
  for (const f of ['usage.json', 'accounts.json']) fs.rmSync(path.join(home, f), { force: true })
})

// A namespace import, so a missing export fails only the tests that call it.
const A = await import('../src/accounts.mjs')
const { createCrew } = await import('../src/crew.mjs')
const { AgentError } = await import('../src/harness.mjs')
const { newRun } = await import('../src/run.mjs')

const seed = usage => fs.writeFileSync(usagePath, JSON.stringify(usage))
const roster = (list, extra = {}) => ({ source: 'test', accounts: list.map(A.normalize), roles: {}, ...extra })
const claude = (extra = {}) => A.normalize({ id: 'max', provider: 'claude', plan: 'max', ...extra })
const codex = (extra = {}) => A.normalize({ id: 'codex', provider: 'codex', plan: 'plus', ...extra })
const devin = () => A.normalize({ id: 'devin', provider: 'devin', plan: 'max' })
const local = () => A.normalize({ id: 'local', provider: 'command', command: ['agent', '{prompt_file}'] })

const AT = '2026-12-30T15:04:05.000Z'
const LATER = '2026-12-31T08:09:10.000Z'
const since = iso => `signed out since ${new Date(iso).toLocaleString()}`
const count = (text, part) => text.split(part).length - 1
const windows = () => ({ seven_day: { used: 0.4, resetsAt: new Date(Date.now() + 3 * 864e5).toISOString() } })

// The lines of dc accounts that belong to one account.
function entryOf(text, id) {
  const lines = text.slice(0, text.indexOf('Roles, best first')).split('\n')
  const head = /^\s+(on|off)\s+(\S+)/
  const from = lines.findIndex(l => head.exec(l)?.[2] === id)
  assert.ok(from >= 0, `${id} is listed`)
  const rest = lines.slice(from + 1)
  const end = rest.findIndex(l => head.test(l))
  return [lines[from], ...(end < 0 ? rest : rest.slice(0, end))].join('\n')
}

// Agents that record each call. Accounts in signedOut, limited or broken fail that way; the rest succeed.
function recorder({ signedOut = [], limited = [], broken = [] } = {}) {
  const calls = []
  const call = async a => {
    calls.push(a.account)
    if (signedOut.includes(a.account)) throw new AgentError(`${a.account} is signed out at ${a.node}: Failed to authenticate`, a.stageDir, { limited: true, signedOut: true })
    if (limited.includes(a.account)) throw new AgentError(`${a.account} hit its usage limit: try again in 2 hours`, a.stageDir, { limited: true })
    if (broken.includes(a.account)) throw new AgentError(`${a.account} failed (exit 1)`, a.stageDir, { kind: 'exit' })
    return { answer: { ok: true }, costUsd: 0.01, tokens: 1 }
  }
  return { calls, raw: { codex: call, claude: call, devin: call, command: call } }
}
const ask = (crew, node = 'spec') => crew.ask({ node, stageDir: home, cwd: home, prompt: 'p', schema: {} })
const PAIR = [
  { id: 'max', provider: 'claude', plan: 'max' },
  { id: 'max-2', provider: 'claude', plan: 'max20', configDir: '/home/me/.claude-3' },
]

test('recordSignedOut saves only the time, on a new entry and on one with a limit history', () => {
  const t = new Date(AT)
  A.recordSignedOut('max', t)
  const fresh = A.loadUsage().max
  assert.equal(fresh.signedOutAt, AT)
  for (const k of ['limitedUntil', 'hits', 'last']) assert.equal(fresh[k], undefined, k)

  const before = { limitedUntil: LATER, hits: [AT], last: 'resets 9am', windows: windows(), windowsAt: AT, unavailableModels: ['opus'] }
  seed({ max: before, pro: { windowsAt: LATER } })
  A.recordSignedOut('max', t)
  const { signedOutAt, ...kept } = A.loadUsage().max
  assert.equal(signedOutAt, AT)
  for (const [k, v] of Object.entries(before)) assert.deepEqual(kept[k], v, `${k} is unchanged`)
  assert.deepEqual(A.loadUsage().pro, { windowsAt: LATER }, 'other accounts are untouched')
})

test('clearSignedOut removes only the mark, and accepts an account with no entry', () => {
  const w = windows()
  seed({ max: { signedOutAt: AT, windows: w, unavailableModels: ['opus'] } })
  A.clearSignedOut('max')
  const entry = A.loadUsage().max
  assert.ok(!('signedOutAt' in entry))
  assert.deepEqual(entry.windows, w)
  assert.deepEqual(entry.unavailableModels, ['opus'])
  assert.doesNotThrow(() => A.clearSignedOut('nobody'))
})

test('signInCommand is the bare login for an account in its default folder, and null for a command account', () => {
  for (const platform of ['win32', 'linux']) {
    assert.equal(A.signInCommand(claude(), platform), 'claude auth login')
    assert.equal(A.signInCommand(codex(), platform), 'codex login')
    assert.equal(A.signInCommand(devin(), platform), 'devin auth login')
    assert.equal(A.signInCommand(local(), platform), null)
  }
})

test('signInCommand sets the folder of an account that has its own, in the form of each shell', () => {
  const cases = [
    [dir => claude({ configDir: dir }), 'CLAUDE_CONFIG_DIR', 'claude auth login'],
    [dir => codex({ home: dir }), 'CODEX_HOME', 'codex login'],
  ]
  for (const [make, name, login] of cases) {
    for (const dir of ['C:\\Users\\me\\my folder', '/home/me/.other']) {
      const win = A.signInCommand(make(dir), 'win32')
      assert.ok(win.includes(`$env:${name}`), win)
      assert.ok(win.includes(dir), win)
      assert.ok(win.indexOf(login) > win.indexOf(dir), `the login follows the assignment: ${win}`)
    }
    const expanded = path.join(os.homedir(), '.other')
    assert.ok(A.signInCommand(make('~/.other'), 'win32').includes(expanded), 'the folder is shown expanded')

    const dir = '/home/me/my folder'
    const sh = A.signInCommand(make(dir), 'linux')
    assert.ok(sh.startsWith(`${name}=`), sh)
    assert.ok(sh.includes(dir), sh)
    assert.ok(sh.endsWith(login), sh)
    assert.ok(!sh.includes('$env:'), sh)
  }
})

test('the shown command runs as it is in this platform\'s shell and signs in to the literal folder', { timeout: 120000 }, () => {
  const win = process.platform === 'win32'
  const bin = tmpDir('devcrew-bin')
  const seen = path.join(bin, 'seen.json')
  // Stand-ins for the CLIs that write down how they were called.
  fs.writeFileSync(path.join(bin, 'stub.mjs'), [
    "import fs from 'node:fs'",
    'const [out, name, ...args] = process.argv.slice(2)',
    'fs.writeFileSync(out, JSON.stringify({ name, args, claude: process.env.CLAUDE_CONFIG_DIR ?? null, codex: process.env.CODEX_HOME ?? null }))',
  ].join('\n'))
  for (const name of ['claude', 'codex']) {
    const stub = path.join(bin, 'stub.mjs')
    if (win) fs.writeFileSync(path.join(bin, `${name}.cmd`), `@"${process.execPath}" "${stub}" "${seen}" ${name} %*\r\n`)
    else fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${stub}" "${seen}" ${name} "$@"\n`, { mode: 0o755 })
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PATH'].includes(k.toUpperCase())))
  env.PATH = bin + path.delimiter + process.env.PATH
  const run = command => {
    fs.rmSync(seen, { force: true })
    const r = win
      ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], { env, encoding: 'utf8' })
      : spawnSync('sh', ['-c', command], { env, encoding: 'utf8' })
    assert.ok(fs.existsSync(seen), `${command} ran the CLI: ${r.error ?? r.stderr}`)
    return JSON.parse(fs.readFileSync(seen, 'utf8'))
  }
  for (const name of ['my claude folder', 'cost $HOME `n folder']) {
    const dir = path.join(home, name)
    assert.deepEqual(run(A.signInCommand(claude({ configDir: dir }))), { name: 'claude', args: ['auth', 'login'], claude: dir, codex: null })
    assert.deepEqual(run(A.signInCommand(codex({ home: dir }))), { name: 'codex', args: ['login'], claude: null, codex: dir })
  }
})

test('dc accounts shows a signed-out login once, on its own entry, with the command for the platform', () => {
  const r = roster(PAIR)
  const now = new Date()
  for (const platform of ['win32', 'linux']) {
    const text = A.describeRoster(r, { usage: { 'max-2': { signedOutAt: AT } }, now, platform })
    assert.equal(count(text, 'signed out since'), 1)
    const entry = entryOf(text, 'max-2')
    assert.ok(entry.includes(since(AT)), entry)
    assert.ok(entry.includes(A.signInCommand(r.accounts[1], platform)), entry)
    assert.doesNotMatch(entryOf(text, 'max'), /signed out/)
    assert.doesNotMatch(text, /limited until/, 'a sign-out is not a limit')
  }
  const both = A.describeRoster(r, { usage: { max: { signedOutAt: AT }, 'max-2': { signedOutAt: LATER } }, now, platform: 'linux' })
  assert.equal(count(both, 'signed out since'), 2)
  assert.ok(entryOf(both, 'max').includes(since(AT)))
  assert.ok(entryOf(both, 'max-2').includes(since(LATER)))

  // Who takes each role is the same with and without the mark.
  const roles = text => text.slice(text.indexOf('Roles, best first'))
  assert.equal(roles(both), roles(A.describeRoster(r, { usage: {}, now, platform: 'linux' })))
  assert.doesNotMatch(A.describeRoster(r, { usage: { ghost: { signedOutAt: AT } }, now }), /signed out/, 'an unknown id is ignored')
  assert.doesNotMatch(A.describeRoster(r, { usage: {}, now }), /signed out/)
})

test('dc accounts tells a marked command account to sign in again, and shows the time for one turned off', () => {
  const now = new Date()
  const text = A.describeRoster({ source: 'test', accounts: [local()], roles: {} }, { usage: { local: { signedOutAt: AT } }, now })
  assert.ok(text.includes(since(AT)), text)
  assert.match(text, /sign in again/i)
  assert.doesNotMatch(text, /auth login|codex login/)

  const off = A.describeRoster(roster(PAIR, { off: ['pro'] }), { usage: { pro: { signedOutAt: AT } }, now })
  assert.ok(entryOf(off, 'pro').includes(since(AT)), off)
  assert.equal(count(off, 'signed out since'), 1)
})

test('signedOutLines gives one line per marked account, in roster order', () => {
  const r = { source: 'test', roles: {}, accounts: [codex(), claude({ configDir: '/home/me/my folder' }), local(), devin()] }
  const usage = { ghost: { signedOutAt: AT }, local: { signedOutAt: AT }, max: { signedOutAt: LATER }, codex: { windowsAt: AT } }
  for (const platform of ['win32', 'linux']) {
    const lines = A.signedOutLines(r, { usage, platform })
    assert.equal(lines.length, 2)
    for (const [i, a] of [r.accounts[1], r.accounts[2]].entries()) {
      assert.ok(lines[i].includes(a.id) || lines[i].includes(a.label), lines[i])
      assert.match(lines[i], /signed out/)
    }
    assert.ok(lines[0].includes(A.signInCommand(r.accounts[1], platform)), lines[0])
    assert.match(lines[1], /sign in again/i)
  }
  assert.deepEqual(A.signedOutLines(r, { usage: { ghost: { signedOutAt: AT } } }), [])

  // By default it reads usage.json, which may be missing or unreadable.
  assert.deepEqual(A.signedOutLines(r), [])
  fs.writeFileSync(usagePath, 'not json')
  assert.deepEqual(A.signedOutLines(r), [])
  seed({ max: { signedOutAt: AT } })
  assert.equal(A.signedOutLines(r).length, 1)
})

test('crew: a signed-out call marks the account without a limit, and the work moves on', async () => {
  const w = windows()
  seed({ 'max-2': { windows: w, unavailableModels: ['some-model'] } })
  const said = []
  const { calls, raw } = recorder({ signedOut: ['max-2'] })
  const crew = createCrew({ roster: roster(PAIR), raw, say: m => said.push(m) })
  const started = Date.now()
  const out = await ask(crew)
  assert.deepEqual(calls, ['max-2', 'max'])
  assert.equal(out.account, 'max')
  assert.ok(said.some(m => /is signed out, so .* takes its architect work/.test(m)), said.join('\n'))

  const { signedOutAt, ...rest } = A.loadUsage()['max-2']
  assert.ok(signedOutAt, 'marked')
  assert.equal(new Date(signedOutAt).toISOString(), signedOutAt)
  assert.ok(new Date(signedOutAt) >= started - 1000 && new Date(signedOutAt) <= Date.now() + 1000)
  assert.deepEqual(rest, { windows: w, unavailableModels: ['some-model'] }, 'no limit, and what was known is kept')
  assert.ok(crew.scoring().usage['max-2'].signedOutAt, 'the crew sees the mark too')
  assert.equal(A.loadUsage().max?.signedOutAt, undefined)
})

test('crew: the mark is saved even when no account is left to take the work', async () => {
  const crew = createCrew({ roster: roster([PAIR[0]]), raw: recorder({ signedOut: ['max'] }).raw })
  await assert.rejects(ask(crew), e => e.limited === true && e.signedOut === true)
  const entry = A.loadUsage().max
  assert.ok(entry?.signedOutAt, 'marked')
  assert.equal(entry.limitedUntil, undefined)
  assert.equal(entry.hits, undefined)
})

test('crew: a marked account keeps its place, and its first successful call clears the mark', async () => {
  const r = roster(PAIR)
  const plain = recorder()
  await ask(createCrew({ roster: r, raw: plain.raw }))
  assert.equal(plain.calls[0], 'max-2')

  const w = windows()
  seed({ 'max-2': { signedOutAt: AT, windows: w } })
  const { calls, raw } = recorder()
  const crew = createCrew({ roster: r, raw })
  assert.ok(!crew.downList().some(([id]) => id === 'max-2'), 'neither down nor last')
  assert.equal(crew.isDown('max-2'), false)
  await ask(crew)
  assert.deepEqual(calls, ['max-2'])
  const entry = A.loadUsage()['max-2']
  assert.ok(!('signedOutAt' in entry), 'cleared')
  assert.deepEqual(entry.windows, w)
  assert.equal(crew.scoring().usage['max-2'].signedOutAt, undefined, 'the crew sees what usage.json says')
  assert.deepEqual(A.signedOutLines(r), [])
})

test('crew: a marked account that is still signed out stays marked, and a failed call does not clear the mark', async () => {
  for (const how of ['signedOut', 'broken']) {
    seed({ 'max-2': { signedOutAt: AT } })
    const { calls, raw } = recorder({ [how]: ['max-2'] })
    await ask(createCrew({ roster: roster(PAIR), raw }))
    assert.deepEqual(calls, ['max-2', 'max'], how)
    assert.ok(A.loadUsage()['max-2'].signedOutAt, how)
    assert.equal(A.signedOutLines(roster(PAIR)).length, 1, how)
  }
})

test('crew: a usage limit is recorded as before and is not a sign-out', async () => {
  await ask(createCrew({ roster: roster(PAIR), raw: recorder({ limited: ['max-2'] }).raw }))
  const entry = A.loadUsage()['max-2']
  assert.ok(new Date(entry.limitedUntil) > new Date())
  assert.equal(entry.hits.length, 1)
  assert.equal(entry.signedOutAt, undefined)
  assert.deepEqual(A.signedOutLines(roster(PAIR)), [])
})

// Starts a run whose agents never get past the spec, and returns what it printed before the spec began.
async function startOf(agents) {
  const project = tmpDir('devcrew-project')
  const printed = []
  const write = process.stdout.write
  process.stdout.write = function (chunk, ...rest) {
    if (typeof chunk === 'string') printed.push(chunk)
    return write.call(process.stdout, chunk, ...rest)
  }
  try {
    await assert.rejects(newRun({ project, brief: 'Build a thing', agents, interactive: false }), /failed \(exit 1\)|signed out/)
  } finally {
    process.stdout.write = write
  }
  const text = printed.join('')
  const from = text.indexOf('Crew (')
  const to = text.indexOf('is writing the spec.')
  assert.ok(from >= 0 && to > from, text)
  return text.slice(from, to)
}

test('a run names the accounts marked signed out at its start, and still tries them in their place', { timeout: 120000 }, async () => {
  const accounts = [...PAIR, { id: 'local', provider: 'command', command: ['agent', '{prompt_file}'] }]
  fs.writeFileSync(path.join(home, 'accounts.json'), JSON.stringify({ accounts, roles: { architect: ['max-2', 'max'] } }))
  seed({ 'max-2': { signedOutAt: AT }, local: { signedOutAt: AT }, ghost: { signedOutAt: AT } })
  const r = A.loadRoster({})
  const { calls, raw } = recorder({ signedOut: ['max-2'], broken: ['max', 'local'] })
  const start = await startOf(raw)
  const lines = A.signedOutLines(r)
  assert.equal(lines.length, 2)
  for (const l of lines) assert.ok(start.includes(l), `${l}\nis in\n${start}`)
  assert.ok(start.includes(A.signInCommand(r.accounts[1])), start)
  assert.match(start, /sign in again/i)
  assert.match(start, /\btr(y|ied|ies)\b/i, 'it says the account will still be tried')
  assert.doesNotMatch(start, /goes last|ghost/)
  assert.deepEqual(calls.slice(0, 2), ['max-2', 'max'], 'tried first, then the work moves on')
  assert.ok(A.loadUsage()['max-2'].signedOutAt, 'the mark remains')

  // With nothing marked, the start says nothing about sign-outs.
  fs.rmSync(usagePath, { force: true })
  assert.doesNotMatch(await startOf(recorder({ broken: ['max', 'max-2', 'local'] }).raw), /signed out|sign in again/i)
})

test('the README describes the saved sign-out', () => {
  const readme = fs.readFileSync(path.join(import.meta.dirname, '..', 'README.md'), 'utf8')
  const rows = readme.split(/\r?\n/)
  assert.ok(readme.includes('signed out since'))
  assert.ok(!readme.includes('nothing is saved against the account'))
  const files = rows.find(l => l.startsWith('| `<data root>\\usage.json`'))
  assert.ok(files?.includes('signedOutAt'), 'the usage.json row lists signedOutAt')
  const trouble = rows.find(l => l.startsWith('|') && l.includes('is signed out, so'))
  assert.ok(trouble, 'the troubleshooting row is still there')
  assert.match(trouble, /\btr(y|ied|ies)\b/i, 'it says the account is still tried')
})

test('the changed files have no em dashes or emojis', () => {
  const root = path.join(import.meta.dirname, '..')
  for (const f of ['README.md', 'src/accounts.mjs', 'src/crew.mjs', 'src/run.mjs', 'test/signedout.test.mjs']) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, f), 'utf8'), /[\u2014\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u, f)
  }
})
