import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'devcrew-acct-'))
process.env.DEVCREW_HOME = home
beforeEach(() => {
  for (const f of ['usage.json', 'accounts.json']) fs.rmSync(path.join(home, f), { force: true })
})

const A = await import('../src/accounts.mjs')
const { createCrew, roleOf } = await import('../src/crew.mjs')
const { validate, extractJson, WORKER } = await import('../src/schemas.mjs')
const { makeAgents, Trace, AgentError } = await import('../src/harness.mjs')
const { loadConfig, upgrade } = await import('../src/config.mjs')

const roster = list => ({ source: 'test', accounts: list.map(A.normalize), roles: {} })
const TEN = [
  { id: 'codex', provider: 'codex', plan: 'plus' },
  { id: 'codex-2', provider: 'codex', plan: 'pro', home: '~/.codex-2' },
  { id: 'max', provider: 'claude', plan: 'max' },
  { id: 'max-2', provider: 'claude', plan: 'max20', configDir: '~/.claude-3' },
  { id: 'pro', provider: 'claude', plan: 'pro', configDir: '~/.claude-2' },
  { id: 'free', provider: 'claude', plan: 'free', configDir: '~/.claude-4' },
  { id: 'team', provider: 'claude', plan: 'team', configDir: '~/.claude-5' },
  { id: 'devin', provider: 'devin', plan: 'max' },
  { id: 'devin-2', provider: 'devin', plan: 'pro' },
  { id: 'local', provider: 'command', command: ['agent', '{prompt_file}'] },
]

test('each provider leads the roles it is strongest at, and premium plans are saved for heavy work', () => {
  const r = roster(TEN)
  assert.equal(A.rank(r, 'architect')[0].id, 'codex-2', 'Codex on the strongest plan plans')
  assert.equal(A.rank(r, 'builder')[0].id, 'max-2', 'Claude on the strongest plan builds')
  assert.equal(A.rank(r, 'outsider')[0].id, 'free', 'the smallest plan takes the work that needs no premium usage')
  assert.ok(A.score(A.normalize({ provider: 'claude', plan: 'max20' }), 'builder') > A.score(A.normalize({ provider: 'claude', plan: 'pro' }), 'builder'))
  assert.equal(A.rank(r, 'reviewer').length, 10, 'every account is a fallback for every role')
})

test('an account restricted to roles, weighted, or named in a roles list is ranked that way', () => {
  const r = roster([
    { id: 'codex', provider: 'codex', plan: 'pro', roles: ['reviewer'] },
    { id: 'max', provider: 'claude', plan: 'max' },
    { id: 'devin', provider: 'devin', plan: 'max', weight: 3 },
  ])
  assert.ok(!A.rank(r, 'architect').some(a => a.id === 'codex'), 'codex only reviews')
  assert.equal(A.rank(r, 'builder')[0].id, 'devin', 'weight 3 lifts Devin over Max')
  r.roles = { builder: ['max'] }
  assert.equal(A.rank(r, 'builder')[0].id, 'max', 'an explicit roles list leads')
  assert.equal(A.rank(r, 'builder')[1].id, 'devin', 'and the rest still follow as fallbacks')
})

test('recent limit hits lower an account; builders below half the best are left out of the pool', () => {
  const r = roster(TEN)
  const now = new Date()
  const usage = { 'max-2': { hits: [now.toISOString(), now.toISOString(), now.toISOString()] } }
  assert.notEqual(A.rank(r, 'builder', { usage, now })[0].id, 'max-2')
  const pool = A.builderPool(r).map(a => a.id)
  assert.ok(pool.includes('max-2') && pool.includes('codex-2'))
  assert.ok(!pool.includes('local'), 'weak builders stay out of the pool')
  assert.ok(A.autoParallel(r) >= 2 && A.autoParallel(r) <= 8)
})

test('the default crew keeps devcrew 2 roles and fallbacks exactly', () => {
  const r = A.loadRoster(loadConfig(home))
  assert.equal(r.source, 'default')
  assert.deepEqual(A.rank(r, 'architect').map(a => a.id), ['codex', 'max'])
  assert.deepEqual(A.rank(r, 'builder').map(a => a.id), ['max'])
  assert.deepEqual(A.rank(r, 'outsider').map(a => a.id), ['pro', 'max'])
  assert.match(r.accounts.find(a => a.id === 'pro').configDir, /\.claude-2$/)
})

test('the roster file is validated: at most ten accounts, unique ids, known roles', () => {
  const file = path.join(home, 'accounts.json')
  fs.writeFileSync(file, JSON.stringify({ accounts: TEN }))
  assert.equal(A.loadRoster({}).accounts.length, 10)
  fs.writeFileSync(file, JSON.stringify({ accounts: [...TEN, { id: 'eleven', provider: 'claude' }] }))
  assert.throws(() => A.loadRoster({}), /at most 10/)
  fs.writeFileSync(file, JSON.stringify({ accounts: [...TEN, { id: 'eleven', provider: 'claude', enabled: false }] }))
  assert.equal(A.loadRoster({}).accounts.length, 10, 'disabled accounts do not count')
  fs.writeFileSync(file, JSON.stringify({ accounts: [TEN[0], TEN[0]] }))
  assert.throws(() => A.loadRoster({}), /share the id/)
  fs.writeFileSync(file, JSON.stringify({ accounts: [TEN[0]], roles: { builder: ['ghost'] } }))
  assert.throws(() => A.loadRoster({}), /not an enabled account/)
  assert.throws(() => A.normalize({ provider: 'gemini' }), /provider must be/)
  assert.throws(() => A.normalize({ provider: 'command' }), /needs "command"/)
  assert.equal(A.loadRoster({ accounts: [TEN[2]] }).source, 'project config', 'a project list wins over the file')
})

test('reset times are read from provider messages', () => {
  const now = new Date(2026, 10, 27, 10, 0, 0)
  assert.equal(A.resetTime('You have hit your limit. Try again in 2 hours 30 minutes.', now).getTime() - now.getTime(), 2.5 * 36e5)
  const at = A.resetTime("You've hit your 5-hour limit · resets 12:20pm (America/Toronto)", now)
  assert.equal(at.getHours(), 12)
  assert.equal(at.getMinutes(), 20)
  assert.equal(A.resetTime('resets 9am', now).getDate(), 28, 'a time already past means tomorrow')
  assert.equal(A.resetTime('quota exceeded', now).getTime() - now.getTime(), 36e5, 'an hour when nothing says')
})

test('detect finds Codex, every Claude config folder and Devin, reading plans but no tokens', () => {
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'devcrew-detect-'))
  const appData = path.join(fake, 'AppData')
  const claims = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } })).toString('base64url')
  fs.mkdirSync(path.join(fake, '.codex'))
  fs.writeFileSync(path.join(fake, '.codex', 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: `x.${claims}.y` } }))
  for (const [dir, sub, tier] of [['.claude', 'max', 'default_claude_max_5x'], ['.claude-2', 'pro', 'default_claude_ai'], ['.claude-3', 'max', 'default_claude_max_20x']]) {
    fs.mkdirSync(path.join(fake, dir))
    fs.writeFileSync(path.join(fake, dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'secret', subscriptionType: sub, rateLimitTier: tier } }))
  }
  fs.mkdirSync(path.join(fake, '.claude-empty'))
  fs.mkdirSync(path.join(appData, 'devin'), { recursive: true })
  fs.writeFileSync(path.join(appData, 'devin', 'credentials.toml'), 'token = "secret"\n')
  const saved = process.env.CODEX_HOME
  delete process.env.CODEX_HOME
  try {
    const found = A.detectAccounts({ home: fake, appData })
    assert.deepEqual(found.map(a => [a.id, a.provider, a.plan]), [
      ['codex', 'codex', 'plus'], ['max', 'claude', 'max'], ['pro', 'claude', 'pro'], ['max-2', 'claude', 'max20'], ['devin', 'devin', null],
    ])
    assert.equal(found.find(a => a.id === 'pro').configDir, path.join('~', '.claude-2'))
    assert.doesNotMatch(JSON.stringify(found), /secret/)
    assert.deepEqual(A.detectAccounts({ home: fake, appData, which: () => false }), [], 'a login without its CLI is not usable')
  } finally {
    if (saved !== undefined) process.env.CODEX_HOME = saved
  }
})

test('devcrew 2 config keys map onto roles', () => {
  const u = upgrade({ codex: { effort: { review: 'xhigh' } }, max: { effort: 'low' }, pro: { effort: 'high' }, timeoutMinutes: { codex: 5, max: 6, pro: 7, check: 3 } })
  assert.equal(u.effort.review, 'xhigh')
  assert.equal(u.effort.builder, 'low')
  assert.equal(u.effort.outsider, 'high')
  assert.deepEqual(u.timeoutMinutes, { architect: 5, tester: 5, reviewer: 5, builder: 6, learner: 6, outsider: 7, check: 3 })
})

// A raw agent set that answers every provider and records which account took each call.
function recorder({ limited = [], delayMs = 0 } = {}) {
  const calls = []
  const call = provider => async a => {
    calls.push({ provider, ...a })
    if (delayMs) await new Promise(r => setTimeout(r, delayMs))
    if (limited.includes(a.account)) throw new AgentError(`${a.account} hit its usage limit: resets 11:59pm`, a.stageDir, { limited: true })
    return { answer: { ok: true }, costUsd: 0.01, tokens: provider === 'codex' ? 10 : 0, sessionId: `s-${a.account}` }
  }
  return { calls, raw: { codex: call('codex'), claude: call('claude'), devin: call('devin'), command: call('command') } }
}

test('crew: a limit moves the work to the next account, remembers it, and the next run tries that account last', async () => {
  const r = roster(TEN)
  const { calls, raw } = recorder({ limited: ['codex-2'] })
  const said = []
  const crew = createCrew({ roster: r, raw, say: m => said.push(m) })
  const out = await crew.ask({ node: 'spec', stageDir: home, cwd: home, prompt: 'p', schema: {} })
  assert.deepEqual(calls.map(c => c.account), ['codex-2', 'max-2'])
  assert.equal(out.account, 'max-2')
  assert.match(said[0], /codex-2.*hit its usage limit, so .*max-2.* takes its architect work/i)
  await crew.ask({ node: 'split', stageDir: home, cwd: home, prompt: 'p', schema: {} })
  assert.equal(calls.at(-1).account, 'max-2', 'a down account is not tried again in the same run')
  assert.ok(A.loadUsage()['codex-2'].limitedUntil)

  const next = recorder()
  const crew2 = createCrew({ roster: r, raw: next.raw })
  await crew2.ask({ node: 'spec', stageDir: home, cwd: home, prompt: 'p', schema: {} })
  assert.notEqual(next.calls[0].account, 'codex-2', 'remembered limit: tried last')
  assert.ok(crew2.downList().some(([id]) => id === 'codex-2'))
})

test('crew: every account at its limit pauses the run instead of failing it', async () => {
  const r = roster(TEN.slice(0, 2))
  const { raw } = recorder({ limited: ['codex', 'codex-2'] })
  const crew = createCrew({ roster: r, raw })
  await assert.rejects(crew.ask({ node: 'spec', stageDir: home, cwd: home, prompt: 'p' }), e => e.limited === true)
  const paused = createCrew({ roster: roster(TEN.slice(0, 3)), raw: recorder({ limited: ['codex-2'] }).raw, cfg: { fallback: 'pause' } })
  await assert.rejects(paused.ask({ node: 'spec', stageDir: home, cwd: home, prompt: 'p' }), e => e.limited === true, 'fallback pause stops at the first limit')
})

test('crew: builders spread across accounts, a unit stays on its account, reviewers avoid the builder', async () => {
  const r = roster(TEN)
  const { calls, raw } = recorder({ delayMs: 30 })
  const crew = createCrew({ roster: r, raw })
  const units = ['a', 'b', 'c', 'd', 'e', 'f']
  const outs = await Promise.all(units.map(u => crew.ask({ node: `unit:${u}`, stageDir: home, cwd: home, prompt: 'p', checks: [] })))
  assert.ok(new Set(outs.map(o => o.account)).size >= 3, `parallel units use several accounts: ${outs.map(o => o.account)}`)
  const again = await crew.ask({ node: 'unit:a', stageDir: home, cwd: home, prompt: 'p', resume: 'sess', pin: outs[0].account })
  assert.equal(again.account, outs[0].account)
  const review = await crew.ask({ node: 'unit-review:a', stageDir: home, cwd: home, prompt: 'p', avoid: [outs[0].account] })
  assert.notEqual(r.accounts.find(a => a.id === review.account).provider, r.accounts.find(a => a.id === outs[0].account).provider)
  const write = calls.find(c => c.node === 'unit:a' && c.provider === 'claude')
  if (write) assert.equal(write.permissionMode, 'acceptEdits')
  const devinCall = calls.find(c => c.provider === 'devin')
  if (devinCall) assert.equal(devinCall.access, 'write')
})

test('crew: a pinned account that is down hands the unit over with a self-contained brief, not a resume', async () => {
  const r = roster(TEN.slice(2, 5))
  const { calls, raw } = recorder({ limited: ['max-2'] })
  const crew = createCrew({ roster: r, raw })
  const out = await crew.ask({ node: 'unit:a', stageDir: home, cwd: home, prompt: 'continue', freshPrompt: 'full brief', resume: 'sess-1', pin: 'max-2' })
  assert.notEqual(out.account, 'max-2')
  const handed = calls.at(-1)
  assert.equal(handed.resume, undefined)
  assert.equal(handed.prompt, 'full brief')
})

test('node roles cover every node the run calls', () => {
  for (const [node, role] of [['spec', 'architect'], ['tests-revise', 'tester'], ['unit:x', 'builder'], ['unit-review:x', 'reviewer'], ['review', 'reviewer'], ['acceptance', 'outsider'], ['learn', 'learner']]) {
    assert.equal(roleOf(node)[0], role, node)
  }
  assert.equal(roleOf('unit-review:x')[1], 'read')
  assert.equal(roleOf('review')[1], 'write')
  assert.equal(roleOf('scenarios')[1], 'none')
})

test('text answers are pulled out of prose and checked against the schema', () => {
  assert.deepEqual(extractJson('Done.\n```json\n{"summary":"a {b}","x":{"y":1}}\n```\nbye'), { summary: 'a {b}', x: { y: 1 } })
  assert.deepEqual(extractJson('{"a":"q\\"x"} then {"b":2}'), { b: 2 }, 'the last object wins')
  assert.equal(extractJson('no json here'), null)
  assert.deepEqual(validate(WORKER, { summary: 's', handoff: 'h', check_dispute: '' }), [])
  const problems = validate(WORKER, { summary: 1, extra: true })
  assert.ok(problems.some(p => /summary should be string/.test(p)))
  assert.ok(problems.some(p => /handoff is missing/.test(p)))
  assert.ok(problems.some(p => /extra is not allowed/.test(p)))
})

test('a command account runs any CLI, and an answer that misses the schema is sent back once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcrew-cmd-'))
  const script = path.join(dir, 'agent.mjs')
  // A stand-in agent CLI: a wrong answer first, the right one once told what was wrong.
  fs.writeFileSync(script, [
    "import fs from 'node:fs'",
    'const prompt = fs.readFileSync(process.argv[2], "utf8")',
    'if (!prompt.includes("JSON schema")) process.exit(3)',
    'if (prompt.includes("could not be used")) console.log("All done.\\n" + JSON.stringify({ summary: "built", handoff: "x", check_dispute: "" }))',
    'else console.log("Here you go: " + JSON.stringify({ summary: "built" }))',
  ].join('\n'))
  const agents = makeAgents({ cfg: { globalInstructions: 'keep' }, trace: new Trace(dir) })
  const r = await agents.command({ node: 'unit:x', stageDir: dir, cwd: dir, prompt: 'build x', schema: WORKER, access: 'write', account: 'local', command: [process.execPath, script, '{prompt_file}'] })
  assert.deepEqual(r.answer, { summary: 'built', handoff: 'x', check_dispute: '' })
  const trace = fs.readFileSync(path.join(dir, 'trace.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(trace.map(t => t.ok), [false, true])
  assert.match(trace[0].problems.join(' '), /handoff is missing/)

  fs.writeFileSync(script, 'console.error("Error: quota exceeded for this account"); process.exit(1)')
  await assert.rejects(agents.command({ node: 'spec', stageDir: dir, cwd: dir, prompt: 'p', schema: WORKER, account: 'local', command: [process.execPath, script] }), e => e.limited === true)
})
