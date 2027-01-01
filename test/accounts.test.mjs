import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tmpDir } from './tmp.mjs'

const home = tmpDir('devcrew-acct')
process.env.DEVCREW_HOME = home
// Never read this machine's Codex sessions or model list.
process.env.CODEX_HOME = tmpDir('devcrew-codex-home')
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
  assert.throws(() => A.loadRoster({}), /names ghost, which is not an account/)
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

test('reset times with a month and day, as weekly limits give them', () => {
  const now = new Date(2026, 10, 27, 10, 0, 0)
  const parts = d => [d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()]
  assert.deepEqual(parts(A.resetTime("You've hit your weekly limit, resets Dec 3, 7pm (America/Toronto)", now)), [2026, 11, 3, 19, 0])
  assert.deepEqual(parts(A.resetTime('Weekly limit reached. resets Dec 3 at 7:30 PM', now)), [2026, 11, 3, 19, 30])
  assert.deepEqual(parts(A.resetTime('Usage limit reached. Try again on December 3 at 7pm.', now)), [2026, 11, 3, 19, 0])
  assert.deepEqual(parts(A.resetTime('resets Nov 2, 9am', now)), [2027, 10, 2, 9, 0], 'a date already past means next year')
  assert.deepEqual(parts(A.resetTime('resets Dec 3', now)), [2026, 11, 3, 0, 0], 'a date without a time starts that day')
  assert.deepEqual(parts(A.resetTime('resets Jan 5, 12am', now)), [2027, 0, 5, 0, 0], 'the year rolls over')
  assert.equal(A.resetTime('resets 12:20pm', now).getHours(), 12, 'time-only messages still work')
})

test('detect finds Codex, every Claude config folder and Devin, reading plans but no tokens', () => {
  const fake = tmpDir('devcrew-detect')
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

// A raw agent set that answers every provider and records which account took each call. Accounts in
// `failing` fail every call with that kind of AgentError; `crash` throws a plain Error.
function recorder({ limited = [], signedOut = [], failing = {}, crash = [], delayMs = 0 } = {}) {
  const calls = []
  const call = provider => async a => {
    calls.push({ provider, ...a })
    if (delayMs) await new Promise(r => setTimeout(r, delayMs))
    if (limited.includes(a.account)) throw new AgentError(`${a.account} hit its usage limit: resets 11:59pm`, a.stageDir, { limited: true })
    if (signedOut.includes(a.account)) throw new AgentError(`${a.account} is signed out at ${a.node}, so it is out of this run until you sign in again: Failed to authenticate`, a.stageDir, { limited: true, signedOut: true })
    if (crash.includes(a.account)) throw new Error('bug in devcrew')
    if (failing[a.account]) {
      const denials = failing[a.account] === 'denied' ? ['Devin: rejected a tool call that requires confirmation (Bash: npm test)'] : []
      throw new AgentError(`${a.account} failed at ${a.node} (exit 1): ${denials[0] ?? 'no JSON object'}`, a.stageDir, { kind: failing[a.account], denials })
    }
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
  assert.match(handed.prompt, /^full brief\n\nTime: /)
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
  const dir = tmpDir('devcrew-cmd')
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

  // Devin's own words, after a refused tool call: the quota is what ended it, not the refusal.
  fs.writeFileSync(script, `console.error('warning: rejected a tool call that requires confirmation.\\nError: Agent error: Your daily usage quota has been exhausted. Visit https://app.devin.ai/settings/usage to purchase on-demand usage or turn on auto-reload.: {\\n  "cognition.ai/errorKind": "resource_exhausted",\\n  "cognition.ai/retryable": true\\n}'); process.exit(1)`)
  await assert.rejects(agents.command({ node: 'unit:x', stageDir: dir, cwd: dir, prompt: 'p', schema: WORKER, account: 'local', command: [process.execPath, script] }), e => e.limited === true && !e.kind)

  // A reply about quotas from a run that exited cleanly is the model talking, so it gets the usual retry.
  fs.writeFileSync(script, `console.log('Done. The handler now maps RESOURCE_EXHAUSTED to 429, so a quota exceeded error is retried.')`)
  await assert.rejects(agents.command({ node: 'unit:x', stageDir: dir, cwd: dir, prompt: 'p', schema: WORKER, account: 'local', command: [process.execPath, script] }), e => e.limited === false && e.kind === 'invalid')

  // An expired login fails every retry the same way, so it takes the account out instead of failing the node.
  fs.writeFileSync(script, 'console.error("Failed to authenticate: OAuth session expired and could not be refreshed."); process.exit(1)')
  await assert.rejects(agents.command({ node: 'spec', stageDir: dir, cwd: dir, prompt: 'p', schema: WORKER, account: 'local', command: [process.execPath, script] }), e => e.limited === true && e.signedOut === true && /local is signed out at spec/.test(e.message))
  // A reply about login code that misses the schema is an ordinary failure, not a lost login.
  fs.writeFileSync(script, 'console.log("Done. Requests without a session now get 401 Unauthorized and the page says Not logged in.")')
  await assert.rejects(agents.command({ node: 'unit:auth', stageDir: dir, cwd: dir, prompt: 'p', schema: WORKER, account: 'local', command: [process.execPath, script] }), e => e.limited === false && !e.signedOut)
})

test('a call that runs out of time is told its limit, and the next attempt continues from what it left', async () => {
  const dir = tmpDir('devcrew-late')
  const script = path.join(dir, 'agent.mjs')
  // Writes half the work and hangs, unless told an earlier attempt already did that.
  fs.writeFileSync(script, [
    "import fs from 'node:fs'",
    'const prompt = fs.readFileSync(process.argv[2], "utf8")',
    'if (/stopped after 1 minutes, before it answered/.test(prompt) && fs.existsSync("half.txt")) console.log(JSON.stringify({ summary: "finished", handoff: "", check_dispute: "" }))',
    'else { fs.writeFileSync("half.txt", "half"); setTimeout(() => {}, 60000) }',
  ].join('\n'))
  const agents = makeAgents({ cfg: { globalInstructions: 'keep' }, trace: new Trace(dir) })
  const r = await agents.command({ node: 'tests', stageDir: dir, cwd: dir, prompt: 'write tests', schema: WORKER, access: 'write', account: 'local', timeoutMs: 3000, command: [process.execPath, script, '{prompt_file}'] })
  assert.equal(r.answer.summary, 'finished')

  const seen = []
  const raw = { claude: async req => { seen.push(req.prompt); if (req.account === 'a') throw new AgentError('too slow', dir, { kind: 'timeout' }); return { answer: {} } } }
  const crew = createCrew({ roster: { accounts: ['a', 'b'].map(id => A.normalize({ id, provider: 'claude', plan: 'max' })), roles: { tester: ['a', 'b'] } }, raw })
  await crew.ask({ node: 'tests', stageDir: dir, cwd: dir, prompt: 'write tests' })
  assert.match(seen[0], /this call is stopped after 25 minutes/)
  assert.doesNotMatch(seen[0], /earlier attempt/)
  assert.match(seen[1], /An earlier attempt at this was stopped after 25 minutes/, 'the account that takes over continues too')
  await crew.ask({ node: 'spec', stageDir: dir, cwd: dir, prompt: 'write a spec' })
  assert.doesNotMatch(seen.at(-1), /Time:/, 'a call that edits nothing is not told')
})

test('signed-out messages from the CLIs are told apart from ordinary failures', async () => {
  const { SIGNED_OUT } = await import('../src/harness.mjs')
  for (const m of ['Failed to authenticate: OAuth session expired and could not be refreshed.', 'Invalid API key · Please run /login', 'Not logged in. Please run devin auth login', 'error: 401 Unauthorized', 'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}}'])
    assert.ok(SIGNED_OUT.test(m), m)
  for (const m of ['no JSON object in the answer', 'npm test failed: 3 failing', 'timed out after 25 minutes', 'Cannot find module ./auth.js', 'tests for the login form fail', 'The handler now returns unauthorized for a bad token', 'Shows "please log into continue" when the user is not logged inside'])
    assert.ok(!SIGNED_OUT.test(m), m)
})

const events = () => {
  const log = []
  return { log, trace: { log: e => log.push(e), usage: () => {} } }
}

test('crew: an account that refuses a call hands it to the next one without being marked limited', async () => {
  const r = roster([
    { id: 'devin', provider: 'devin', plan: 'max', weight: 3 },
    { id: 'max', provider: 'claude', plan: 'max' },
    { id: 'codex', provider: 'codex', plan: 'pro' },
  ])
  const { calls, raw } = recorder({ failing: { devin: 'denied' } })
  const { log, trace } = events()
  const said = []
  const crew = createCrew({ roster: r, raw, trace, say: m => said.push(m) })
  const out = await crew.ask({ node: 'unit:a', stageDir: home, cwd: home, prompt: 'p', checks: [] })
  assert.deepEqual(calls.map(c => c.account), ['devin', 'max'])
  assert.equal(out.account, 'max')
  const fell = log.find(e => e.node === 'devin-fallback')
  assert.equal(fell.at, 'unit:a')
  assert.equal(fell.to, 'max')
  assert.equal(fell.kind, 'denied')
  assert.match(fell.reason, /rejected a tool call/)
  assert.match(said[0], /Devin.*failed its builder work at unit:a \(denied\), so .*takes it/)
  assert.equal(A.loadUsage().devin, undefined, 'a refusal is not a usage limit')
  assert.ok(!crew.isDown('devin'))
  assert.equal(crew.tallies().find(t => t.id === 'devin').limited, null)

  await crew.ask({ node: 'unit:b', stageDir: home, cwd: home, prompt: 'p', checks: [] })
  assert.equal(calls.at(-1).account, 'max', 'the account goes last for that node kind for the rest of the run')
  assert.equal(calls.filter(c => c.node === 'unit:b').length, 1)
  await crew.ask({ node: 'spec', stageDir: home, cwd: home, prompt: 'p', checks: [], role: 'builder' })
  assert.deepEqual(calls.filter(c => c.node === 'spec').map(c => c.account), ['devin', 'max'], 'other node kinds still try it first')
})

test('crew: a call that fails on every account stops after one pass, and devcrew errors do not fall through', async () => {
  const r = roster(TEN.slice(0, 3))
  const { calls, raw } = recorder({ failing: { codex: 'invalid', 'codex-2': 'exit', max: 'timeout' } })
  const { log, trace } = events()
  const crew = createCrew({ roster: r, raw, trace })
  await assert.rejects(crew.ask({ node: 'spec', stageDir: home, cwd: home, prompt: 'p' }), e => !e.limited && /failed at spec/.test(e.message))
  assert.deepEqual(calls.map(c => c.account).sort(), ['codex', 'codex-2', 'max'], 'each account once')
  assert.equal(log.filter(e => e.node.endsWith('-fallback')).length, 3)
  assert.equal(log.at(-1).to, null)
  assert.deepEqual(A.loadUsage(), {})

  const mixed = recorder({ limited: ['codex-2'], failing: { codex: 'denied', max: 'denied' } })
  const crew2 = createCrew({ roster: r, raw: mixed.raw })
  await assert.rejects(crew2.ask({ node: 'spec', stageDir: home, cwd: home, prompt: 'p' }), e => e.limited === true, 'a limit seen on the way pauses the run so a resume can retry it')

  fs.rmSync(path.join(home, 'usage.json'), { force: true })
  const bug = recorder({ crash: ['codex-2'] })
  const crew3 = createCrew({ roster: r, raw: bug.raw })
  await assert.rejects(crew3.ask({ node: 'spec', stageDir: home, cwd: home, prompt: 'p' }), /bug in devcrew/)
  assert.equal(bug.calls.length, 1)

  const paused = recorder({ failing: { 'codex-2': 'denied' } })
  const crew4 = createCrew({ roster: r, raw: paused.raw, cfg: { fallback: 'pause' } })
  await assert.rejects(crew4.ask({ node: 'spec', stageDir: home, cwd: home, prompt: 'p' }), /failed at spec/, 'fallback pause keeps the work on its account')
  assert.equal(paused.calls.length, 1)
})

test('crew: a roles list is the pool; avoid reorders only inside it, and others cover only a pool that is out', async () => {
  const r = roster([
    { id: 'codex', provider: 'codex', plan: 'plus' },
    { id: 'max', provider: 'claude', plan: 'max' },
    { id: 'devin', provider: 'devin', plan: 'max' },
  ])
  r.roles = { tester: ['codex', 'max'], reviewer: ['codex', 'max'], builder: ['max'] }
  assert.deepEqual(A.rolePool(r, 'tester').map(a => a.id), ['codex', 'max'])
  assert.deepEqual(A.rolePool(r, 'architect').map(a => a.id), A.rank(r, 'architect').map(a => a.id), 'no list: every ranked account')
  const ask = (crew, extra = {}) => crew.ask({ node: 'tests', stageDir: home, cwd: home, prompt: 'p', checks: [], avoid: ['max'], ...extra })

  const one = recorder({ limited: ['codex'] })
  const crew = createCrew({ roster: r, raw: one.raw })
  assert.equal((await ask(crew)).account, 'max', 'codex down: the next named account, not Devin')
  assert.deepEqual(one.calls.map(c => c.account), ['codex', 'max'])
  assert.equal(crew.label('reviewer', { avoid: ['max'] }), r.accounts.find(a => a.id === 'max').label)

  const both = recorder({ limited: ['codex', 'max'] })
  assert.equal((await ask(createCrew({ roster: r, raw: both.raw }))).account, 'devin', 'every named account down: the others cover')

  // Limits remembered from an earlier run count too: the others go first, the named accounts last.
  A.recordLimit('codex', 'resets 11:59pm')
  A.recordLimit('max', 'resets 11:59pm')
  const cooled = recorder()
  assert.equal((await ask(createCrew({ roster: r, raw: cooled.raw }))).account, 'devin')
  fs.rmSync(path.join(home, 'usage.json'), { force: true })

  const denied = recorder({ failing: { codex: 'denied', max: 'denied' } })
  await assert.rejects(ask(createCrew({ roster: r, raw: denied.raw })), /failed at tests/, 'failures do not open the pool to others')
  assert.ok(!denied.calls.some(c => c.account === 'devin'))
})

test('a text agent whose tool call is refused fails at once with the denial, for the crew to move on', async () => {
  const dir = tmpDir('devcrew-deny')
  const script = path.join(dir, 'agent.mjs')
  fs.writeFileSync(script, 'console.error("Devin: rejected a tool call that requires confirmation (npm test)"); console.log("I could not run the tests."); process.exit(1)')
  const agents = makeAgents({ cfg: { globalInstructions: 'keep' }, trace: new Trace(dir) })
  await assert.rejects(
    agents.command({ node: 'unit:x', stageDir: dir, cwd: dir, prompt: 'p', schema: WORKER, access: 'write', account: 'local', command: [process.execPath, script, '{prompt_file}'] }),
    e => e.kind === 'denied' && !e.limited && /rejected a tool call/.test(e.message) && e.denials.length === 1,
  )
  const trace = fs.readFileSync(path.join(dir, 'trace.jsonl'), 'utf8').trim().split('\n')
  assert.equal(trace.length, 1, 'no retry: the same mode refuses the same command again')

  fs.writeFileSync(script, 'console.log("no json"); process.exit(0)')
  await assert.rejects(agents.command({ node: 'spec', stageDir: dir, cwd: dir, prompt: 'p', schema: WORKER, account: 'local', command: [process.execPath, script] }), e => e.kind === 'exit' || e.kind === 'invalid')
})

test('accounts: turn some off, keep only some on, set who goes first, and use a few for one run', async () => {
  const { execFileSync } = await import('node:child_process')
  const file = path.join(home, 'accounts.json')
  const cli = (...args) => execFileSync(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'cli.mjs'), ...args], { env: { ...process.env, DEVCREW_HOME: home }, encoding: 'utf8', cwd: home })
  fs.writeFileSync(path.join(home, 'usage.json'), JSON.stringify({ codex: { windows: { seven_day: { used: 0.95, resetsAt: new Date(Date.now() + 864e5).toISOString() } }, windowsAt: new Date().toISOString() } }))

  // No accounts file yet: the default crew is saved first, then codex goes off.
  let out = cli('accounts', 'off', 'codex')
  const spec = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(spec.accounts.map(a => [a.id, a.enabled !== false]), [['codex', false], ['max', true], ['pro', true]])
  assert.match(out, /off {2}codex +usage: week 95% \(resets /)
  // Roles that named codex skip it instead of failing.
  const r = A.loadRoster({})
  assert.deepEqual(r.accounts.map(a => a.id), ['max', 'pro'])
  assert.deepEqual(r.roles.architect, ['max'])
  assert.deepEqual(r.off, ['codex'])

  out = cli('accounts', 'only', 'max')
  assert.deepEqual(A.loadRoster({}).accounts.map(a => a.id), ['max'])
  assert.equal(A.loadRoster({}).roles.outsider[0], 'max', 'pro is off, so outsider work falls to max')
  cli('accounts', 'on', 'codex,pro')
  assert.deepEqual(A.loadRoster({}).accounts.map(a => a.id), ['codex', 'max', 'pro'])

  cli('accounts', 'order', 'reviewer', 'max,codex')
  assert.deepEqual(A.loadRoster({}).roles.reviewer, ['max', 'codex'])
  cli('accounts', 'order', 'all', 'max,codex,pro')
  const all = A.loadRoster({}).roles
  assert.deepEqual(all.builder, ['max', 'codex', 'pro'])
  const limited = { accounts: [{ id: 'max', provider: 'claude' }, { id: 'pro', provider: 'claude', roles: ['outsider'] }], roles: {} }
  const both = A.setOrder(limited, 'all', ['pro', 'max'])
  assert.deepEqual(both.roles.builder, ['max'], 'an account limited to outsider work is left out of other roles')
  assert.deepEqual(both.roles.outsider, ['pro', 'max'])
  cli('accounts', 'order', 'all', 'auto')
  assert.deepEqual(A.loadRoster({}).roles, {})

  assert.throws(() => cli('accounts', 'only', 'nobody'), /No account named nobody/)
  assert.throws(() => A.setEnabled(JSON.parse(fs.readFileSync(file, 'utf8')), ['codex', 'max', 'pro'], false), /every account off/)
  assert.throws(() => A.setOrder(limited, 'builder', ['pro']), /None of pro may take builder work/)

  // One run can name its accounts, even ones turned off in the file.
  cli('accounts', 'off', 'codex')
  const used = A.loadRoster({}, { use: ['codex', 'max'] })
  assert.deepEqual(used.accounts.map(a => a.id), ['codex', 'max'])
  assert.deepEqual(used.off, ['pro'])
  assert.throws(() => A.loadRoster({}, { use: ['ghost'] }), /No account named ghost/)
})

test('crew: a signed-out account is out of the run with no reset time saved, and with no one left the run pauses', async () => {
  const r = roster(TEN)
  const { calls, raw } = recorder({ signedOut: ['codex-2'] })
  const said = []
  const crew = createCrew({ roster: r, raw, say: m => said.push(m) })
  const out = await crew.ask({ node: 'spec', stageDir: home, cwd: home, prompt: 'p', schema: {} })
  assert.deepEqual(calls.map(c => c.account), ['codex-2', 'max-2'])
  assert.equal(out.account, 'max-2')
  assert.match(said[0], /codex-2\) is signed out, so .*max-2.* takes its architect work.*Sign .*in again/i)
  assert.equal(A.loadUsage()['codex-2']?.limitedUntil, undefined, 'signing in again is enough; no reset time is waited for')

  // A benchmark-style roster with one account: nothing covers it, so the error is a pause, not a failed node.
  const solo = roster([{ id: 'max', provider: 'claude', plan: 'max' }])
  const lone = createCrew({ roster: solo, raw: recorder({ signedOut: ['max'] }).raw, say: () => {} })
  await assert.rejects(lone.ask({ node: 'spec', stageDir: home, cwd: home, prompt: 'p', schema: {} }), e => e.limited === true && /signed out/.test(e.message))
})

test('crew: a login that would bill paid extra usage is out of the run, never a fallback', async () => {
  const solo = roster([{ id: 'max', provider: 'claude', plan: 'max' }])
  const soon = new Date(Date.now() + 864e5).toISOString()
  const seed = entry => fs.writeFileSync(path.join(home, 'usage.json'), JSON.stringify({ max: entry }))
  const ask = crew => crew.ask({ node: 'spec', stageDir: home, cwd: home, prompt: 'p', schema: {} })

  // At the end of its plan with extra usage on: no call is made and the run pauses.
  seed({ extraUsage: true, windows: { seven_day: { used: 0.995, resetsAt: soon }, seven_day_overage_included: { used: 0.1, resetsAt: soon } } })
  let rec = recorder()
  const said = []
  await assert.rejects(ask(createCrew({ roster: solo, raw: rec.raw, say: m => said.push(m) })), e => e.limited === true && /extra usage/.test(e.message))
  assert.equal(rec.calls.length, 0)
  assert.match(said[0], /paid extra usage on/)

  // Without extra usage the same account is only nearly out, and is still used when nothing else can be.
  seed({ extraUsage: false, windows: { seven_day: { used: 0.995, resetsAt: soon } } })
  rec = recorder()
  await ask(createCrew({ roster: solo, raw: rec.raw }))
  assert.equal(rec.calls.length, 1)

  // A config that allows extra usage keeps it in.
  seed({ extraUsage: true, windows: { seven_day: { used: 0.995, resetsAt: soon } } })
  rec = recorder()
  await ask(createCrew({ roster: solo, raw: rec.raw, cfg: { extraUsage: 'allow' } }))
  assert.equal(rec.calls.length, 1)

  // A call that reports extra usage on and the plan spent takes the account out before the next call.
  fs.rmSync(path.join(home, 'usage.json'), { force: true })
  let n = 0
  const raw = { claude: async () => { n++; return { answer: { ok: true }, costUsd: 0.01, windows: { five_hour: { used: 0.992, resetsAt: soon } }, extraUsage: { enabled: true, using: false } } } }
  const crew = createCrew({ roster: solo, raw, say: () => {} })
  await ask(crew)
  await assert.rejects(ask(crew), e => e.limited === true)
  assert.equal(n, 1)
  assert.equal(A.loadUsage().max.extraUsage, true, 'remembered for the next run')

  // A call stopped for extra usage holds the account out until its window resets, in this run and the next.
  fs.rmSync(path.join(home, 'usage.json'), { force: true })
  const stopped = { claude: async a => { throw new AgentError(`max reached the end of its plan's usage and began billing paid extra usage at ${a.node}, so devcrew stopped the call. It takes no work until its window resets in 5 hours 0 minutes.`, a.stageDir, { limited: true, extraUsage: { enabled: true, using: true } }) } }
  await assert.rejects(ask(createCrew({ roster: solo, raw: stopped, say: () => {} })), e => e.limited === true)
  const until = new Date(A.loadUsage().max.limitedUntil) - Date.now()
  assert.ok(until > 4.9 * 36e5 && until < 5.1 * 36e5, 'reset read from the message')
  rec = recorder()
  await assert.rejects(ask(createCrew({ roster: solo, raw: rec.raw, say: () => {} })), e => e.limited === true)
  assert.equal(rec.calls.length, 0, 'not tried last like an ordinary remembered limit: not tried at all')
})
