import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpDir } from './tmp.mjs'

const home = tmpDir('devcrew-models')
process.env.DEVCREW_HOME = home
process.env.CODEX_HOME = tmpDir('devcrew-codex-home')
beforeEach(() => {
  for (const f of ['usage.json']) fs.rmSync(path.join(home, f), { force: true })
  fs.rmSync(path.join(home, 'runs'), { recursive: true, force: true })
})

const A = await import('../src/accounts.mjs')
const M = await import('../src/models.mjs')
const L = await import('../src/limits.mjs')
const S = await import('../src/measure.mjs')
const U = await import('../src/codexUsage.mjs')
const { createCrew } = await import('../src/crew.mjs')
const { AgentError } = await import('../src/harness.mjs')

const acct = raw => A.normalize(raw)
const pick = (raw, role, opts = {}) => M.modelFor(acct(raw), role, { tierOf: A.tierOf, ...opts })
const soon = new Date(Date.now() + 36e5).toISOString()
const past = new Date(Date.now() - 36e5).toISOString()
const at = used => ({ windows: { seven_day: { used, resetsAt: soon } } })

// A Codex home with a model list like the one the CLI caches, and optionally a config.toml model.
function codexHome({ configured } = {}) {
  const dir = tmpDir('devcrew-codex')
  fs.writeFileSync(path.join(dir, 'models_cache.json'), JSON.stringify({ models: [
    { slug: 'sol-2', description: 'Fast, go-to model for coding and everyday work.', visibility: 'list', priority: 1 },
    { slug: 'astra-2', description: 'Our most capable model for complex coding and professional work.', visibility: 'list', priority: 2 },
    { slug: 'terra-1', description: 'Efficient model that excels at visual understanding and computer use.', visibility: 'list', priority: 3 },
    { slug: 'hidden', description: 'Internal.', visibility: 'hide', priority: 4 },
    { slug: 'luna-1', description: 'Fast and affordable model for easier tasks.', visibility: 'list', priority: 5 },
    { slug: 'sol-1', description: 'Legacy model for coding.', visibility: 'list', priority: 6, upgrade: { model: 'sol-2' } },
  ] }))
  if (configured) fs.writeFileSync(path.join(dir, 'config.toml'), `model = "${configured}"\nmodel_reasoning_effort = "xhigh"\n\n[profiles.x]\nmodel = "other"\n`)
  return dir
}

test('models: a top Claude plan puts its most capable model on judgment, its main model on bulk work, the everyday model on light work', () => {
  const max = { id: 'max', provider: 'claude', plan: 'max' }
  assert.equal(pick(max, 'architect'), 'fable')
  assert.equal(pick(max, 'reviewer'), 'fable')
  assert.equal(pick(max, 'improver'), 'fable')
  assert.equal(pick(max, 'builder'), 'opus')
  assert.equal(pick(max, 'tester'), 'opus')
  assert.equal(pick(max, 'outsider'), 'sonnet')
  assert.equal(pick(max, 'learner'), 'sonnet')
  assert.equal(pick({ id: 'pro', provider: 'claude', plan: 'pro' }, 'architect'), 'opus', 'a mid plan runs its main model on heavy work')
  assert.equal(pick({ id: 'free', provider: 'claude', plan: 'free' }, 'builder'), 'sonnet')
  assert.equal(pick({ id: 'd', provider: 'devin', plan: 'max' }, 'builder'), undefined, 'providers without a ladder use their CLI default')
})

test('models: an account model, a per-role or heavy/light entry, or models false override the plan', () => {
  assert.equal(pick({ id: 'm', provider: 'claude', plan: 'max', model: 'claude-opus-5-5' }, 'architect'), 'claude-opus-5-5')
  assert.equal(pick({ id: 'm', provider: 'claude', plan: 'max', models: { builder: 'sonnet' } }, 'builder'), 'sonnet')
  assert.equal(pick({ id: 'm', provider: 'claude', plan: 'max', models: { heavy: 'opus', light: 'haiku' } }, 'reviewer'), 'opus')
  assert.equal(pick({ id: 'm', provider: 'claude', plan: 'max', models: { heavy: 'opus', light: 'haiku' } }, 'learner'), 'haiku')
  assert.equal(pick({ id: 'm', provider: 'claude', plan: 'max', models: false }, 'architect'), undefined)
})

test('models: near its limit an account steps down one rung, never below the everyday model for heavy work', () => {
  const max = { id: 'max', provider: 'claude', plan: 'max' }
  assert.equal(pick(max, 'architect', { usage: { max: at(0.85) } }), 'opus')
  assert.equal(pick(max, 'builder', { usage: { max: at(0.85) } }), 'sonnet')
  assert.equal(pick(max, 'architect', { usage: { max: at(0.5) } }), 'fable')
  const pro = { id: 'pro', provider: 'claude', plan: 'pro' }
  assert.equal(pick(pro, 'architect', { usage: { pro: at(0.99) } }), 'sonnet')
  assert.equal(pick({ id: 'f', provider: 'claude', plan: 'free' }, 'architect', { usage: { f: at(0.99) } }), 'sonnet', 'one rung left: it stays')
  const reset = { windows: { five_hour: { used: 0.99, resetsAt: past } } }
  assert.equal(pick(max, 'architect', { usage: { max: reset } }), 'fable', 'a window that has reset does not count')
})

test('models: a model the login turned down is skipped, and none left means the CLI default', () => {
  const max = { id: 'max', provider: 'claude', plan: 'max' }
  assert.equal(pick(max, 'architect', { usage: { max: { unavailableModels: ['fable'] } } }), 'opus')
  assert.equal(pick(max, 'outsider', { usage: { max: { unavailableModels: ['sonnet'] } } }), undefined)
})

test('models: Codex reads the login\'s model list; a config.toml model is the main pick and steps down to the everyday model', () => {
  const plain = codexHome()
  assert.deepEqual(M.codexModels(plain), { capable: 'astra-2', everyday: 'sol-2', cheap: 'luna-1', configured: null })
  const pro = { id: 'c', provider: 'codex', plan: 'pro', home: plain }
  assert.equal(pick(pro, 'architect'), 'astra-2', 'a top plan: most capable on judgment')
  assert.equal(pick(pro, 'builder'), 'sol-2')
  assert.equal(pick(pro, 'learner'), 'luna-1')
  const plus = { id: 'c', provider: 'codex', plan: 'plus', home: codexHome({ configured: 'astra-2' }) }
  assert.equal(pick(plus, 'reviewer'), 'astra-2', 'the owner\'s configured model, ignoring profile sections')
  assert.equal(pick(plus, 'reviewer', { usage: { c: at(0.81) } }), 'sol-2', 'near the limit: the everyday model, not the cheap one')
  assert.equal(pick(plus, 'learner'), 'luna-1')
  assert.equal(pick({ id: 'c', provider: 'codex', plan: 'pro', home: tmpDir('devcrew-empty') }, 'architect'), undefined, 'no model list: CLI default')
})

test('limits: usage windows are read from Claude stream lines and Codex rate limits', () => {
  const stream = [
    '{"type":"system"}',
    JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.1, resetsAt: 1795920600 }, seven_day: { utilization: 0.7, resetsAt: 1795971600 } } } }),
    JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.2, resetsAt: 1795920600 }, seven_day: { utilization: 0.71, resetsAt: 1795971600 } } } }),
    'not json',
    '{"type":"result","result":"ok"}',
  ].join('\n')
  assert.deepEqual(L.claudeWindows(stream), {
    five_hour: { used: 0.2, resetsAt: new Date(1795920600e3).toISOString() },
    seven_day: { used: 0.71, resetsAt: new Date(1795971600e3).toISOString() },
  })
  assert.equal(L.claudeWindows('{"type":"result"}'), null)
  const rl = { primary: { used_percent: 34, window_minutes: 300, resets_at: 1795777320 }, secondary: { used_percent: 81, window_minutes: 10080, resets_at: 1796266849 }, credits: { balance: '0' } }
  assert.deepEqual(L.codexWindows(rl), {
    five_hour: { used: 0.34, resetsAt: new Date(1795777320e3).toISOString() },
    weekly: { used: 0.81, resetsAt: new Date(1796266849e3).toISOString() },
  })
  const text = `{"a":1}\n{"payload":{"rate_limits":{"primary":{"used_percent":1,"window_minutes":300,"resets_at":1}}}}\n{"payload":{"rate_limits":${JSON.stringify(rl)}}}\n`
  assert.deepEqual(L.lastCodexRateLimits(text), rl, 'the last rate_limits object, nested braces included')
  const now = new Date(1795700000e3)
  assert.equal(L.describeWindows({ ...L.codexWindows(rl), seven_day_overage_included: { used: 0, resetsAt: null } }, now), '5h 34%, week 81%')
})

test('limits: the newest Codex session file sets where a Codex login stands', () => {
  const codex = tmpDir('devcrew-codex-sessions')
  const day = path.join(codex, 'sessions', '2026', '11', '28')
  fs.mkdirSync(day, { recursive: true })
  const write = (name, used, mtime) => {
    const f = path.join(day, name)
    fs.writeFileSync(f, `{"payload":{"id":"${name}"}}\n{"payload":{"info":{"rate_limits":{"primary":{"used_percent":${used},"window_minutes":10080,"resets_at":${Math.round(Date.now() / 1000) + 3600}}}}}}\n`)
    fs.utimesSync(f, mtime, mtime)
  }
  write('old.jsonl', 10, new Date(Date.now() - 6e5))
  write('new.jsonl', 55, new Date())
  assert.equal(U.latestWindows({ root: path.join(codex, 'sessions') }).windows.weekly.used, 0.55)
  assert.equal(U.sessionWindows('old.jsonl', { root: path.join(codex, 'sessions') }).weekly.used, 0.1)
  const r = { source: 'test', roles: {}, accounts: [acct({ id: 'cx', provider: 'codex', plan: 'plus', home: codex })] }
  const usage = A.refreshCodexWindows(r, {})
  assert.equal(usage.cx.windows.weekly.used, 0.55)
  assert.equal(A.loadUsage().cx.windows.weekly.used, 0.55, 'saved for later runs')
})

test('ranking: less usage left lowers an account, and one nearly out goes to the back of the line', async () => {
  const max = acct({ id: 'max', provider: 'claude', plan: 'max' })
  assert.equal(A.headroom(at(0.5)), 1)
  assert.ok(A.headroom(at(0.9)) < A.headroom(at(0.7)))
  assert.ok(A.score(max, 'builder', { usage: { max: at(0.9) } }) < A.score(max, 'builder', { usage: { max: at(0.2) } }))
  const r = { source: 'test', roles: {}, accounts: [max, acct({ id: 'max-2', provider: 'claude', plan: 'max', configDir: '~/.claude-3' })] }
  fs.writeFileSync(path.join(home, 'usage.json'), JSON.stringify({ max: at(0.98) }))
  const calls = []
  const raw = { claude: async req => { calls.push(req.account); return { answer: {}, costUsd: 0 } } }
  const said = []
  const crew = createCrew({ roster: r, raw, say: m => said.push(m) })
  assert.ok(crew.downList().some(([id, why]) => id === 'max' && /nearly out of usage/.test(why)))
  await crew.ask({ node: 'unit:a', stageDir: home, cwd: home, prompt: 'p' })
  assert.deepEqual(calls, ['max-2'])
})

test('crew: the model comes from the plan, usage windows a call reports are saved, and crossing the line moves work on', async () => {
  const r = { source: 'test', roles: {}, accounts: [acct({ id: 'max', provider: 'claude', plan: 'max' }), acct({ id: 'pro', provider: 'claude', plan: 'pro', configDir: '~/.claude-2' })] }
  const calls = []
  let used = 0.5
  const raw = { claude: async req => {
    calls.push({ account: req.account, model: req.model })
    return { answer: {}, costUsd: 0, windows: { seven_day: { used, resetsAt: soon } }, model: req.model }
  } }
  const said = []
  const crew = createCrew({ roster: r, raw, say: m => said.push(m) })
  await crew.ask({ node: 'spec', stageDir: home, cwd: home, prompt: 'p' })
  assert.deepEqual(calls[0], { account: 'max', model: 'fable' })
  assert.equal(A.loadUsage().max.windows.seven_day.used, 0.5)
  used = 0.98
  await crew.ask({ node: 'unit:a', stageDir: home, cwd: home, prompt: 'p' })
  assert.match(said.join('\n'), /Claude \(max\) is nearly out of usage/)
  await crew.ask({ node: 'unit:b', stageDir: home, cwd: home, prompt: 'p' })
  assert.equal(calls.at(-1).account, 'pro', 'the next unit goes to the account with room')
  assert.deepEqual(crew.tallies().find(t => t.id === 'max').models.sort(), ['fable', 'opus'])
})

test('crew: a model the login refuses is remembered, and the same account retries on its next model', async () => {
  const r = { source: 'test', roles: {}, accounts: [acct({ id: 'max', provider: 'claude', plan: 'max' }), acct({ id: 'pro', provider: 'claude', plan: 'pro', configDir: '~/.claude-2' })] }
  const calls = []
  const raw = { claude: async req => {
    calls.push(`${req.account}:${req.model}`)
    if (req.model === 'fable') throw new AgentError('max cannot use model fable at spec: model_not_found', home, { kind: 'model', modelUnavailable: true })
    return { answer: {}, costUsd: 0 }
  } }
  const said = []
  const crew = createCrew({ roster: r, raw, say: m => said.push(m) })
  const out = await crew.ask({ node: 'spec', stageDir: home, cwd: home, prompt: 'p' })
  assert.equal(out.account, 'max')
  assert.deepEqual(calls, ['max:fable', 'max:opus'])
  assert.match(said[0], /cannot use fable, so it retries on opus/)
  assert.deepEqual(A.loadUsage().max.unavailableModels, ['fable'])
  const next = createCrew({ roster: r, raw })
  await next.ask({ node: 'review', stageDir: home, cwd: home, prompt: 'p' })
  assert.equal(calls.at(-1), 'max:opus', 'a later run skips the refused model from the start')
})

const line = o => JSON.stringify(o)
const sampleTrace = [
  line({ node: 'split', agent: 'codex', attempt: 1, ok: true }),
  line({ node: 'validate-plan', attempt: 1, errors: ['unit a owns nothing'] }),
  line({ node: 'split', agent: 'codex', attempt: 1, ok: true }),
  line({ node: 'validate-plan', attempt: 2, errors: [] }),
  line({ node: 'tests', agent: 'codex', attempt: 1, ok: true }),
  line({ node: 'precheck-1', problems: ['test fails for the wrong reason'] }),
  line({ node: 'tests-fix', agent: 'max', attempt: 1, ok: true }),
  line({ node: 'precheck-2', problems: [] }),
  line({ node: 'unit:a', agent: 'max', attempt: 1, ok: true }),
  line({ node: 'gate:a', attempt: 1, decision: 'return' }),
  line({ node: 'unit:a', agent: 'max', attempt: 1, ok: true }),
  line({ node: 'gate:a', attempt: 2, decision: 'merge' }),
  line({ node: 'unit:b', agent: 'devin', attempt: 1, ok: true }),
  line({ node: 'gate:b', attempt: 1, decision: 'hold' }),
  line({ node: 'review', agent: 'codex', attempt: 1, ok: true }),
  line({ node: 'codex-fallback', at: 'review', account: 'codex', to: 'max', kind: 'invalid', reason: 'no answer' }),
  line({ node: 'codex-fallback', at: 'review', account: 'codex', to: 'max', reason: 'usage limit' }),
  line({ node: 'max-model', at: 'review', account: 'max', model: 'fable' }),
  '{"node": "review", "agent": "co',
].join('\n')

test('measure: outcomes come from gate decisions, plan validation, test prechecks and fallbacks, never from limits', () => {
  assert.deepEqual(S.outcomesFromTrace(sampleTrace), [
    { account: 'codex', role: 'architect', ok: false },
    { account: 'codex', role: 'architect', ok: true },
    { account: 'codex', role: 'tester', ok: false },
    { account: 'max', role: 'tester', ok: true },
    { account: 'max', role: 'builder', ok: false },
    { account: 'max', role: 'builder', ok: true },
    { account: 'codex', role: 'reviewer', ok: true },
    { account: 'codex', role: 'reviewer', ok: false },
  ])
})

test('measure: a disputed check is settled before anyone is blamed for it', () => {
  const red = [{ command: 'node --test', ok: false }]
  const trace = (...after) => [
    line({ node: 'tests', agent: 'codex', attempt: 1, ok: true }),
    line({ node: 'unit:a', agent: 'max', attempt: 1, ok: true }),
    line({ node: 'gate:a', attempt: 1, decision: 'return', checks: red }),
    line({ node: 'graph:a', status: 'held', reason: 'Max disputes a check: it contradicts itself' }),
    ...after.map(line),
  ].join('\n')
  const ruling = o => [{ node: 'tests-revise', agent: 'max', attempt: 1, ok: true }, { node: 'tests-dispute', units: ['a'], ...o }]
  assert.deepEqual(S.outcomesFromTrace(trace()), [], 'nobody ruled, so it counts against no one')
  assert.deepEqual(S.outcomesFromTrace(trace({ node: 'recheck:a', decision: 'merge' })), [])
  assert.deepEqual(S.outcomesFromTrace(trace(...ruling({ changed: true, kept: false }))), [{ account: 'codex', role: 'tester', ok: false }], 'the writer of the broken check, not the one who fixed it')
  assert.deepEqual(S.outcomesFromTrace(trace(...ruling({ changed: false, kept: true }))), [{ account: 'max', role: 'builder', ok: false }])
  assert.deepEqual(S.outcomesFromTrace(trace(...ruling({ changed: false, kept: false, undone: ['node --test'] }))), [])
})

test('measure: an account that does better than the others in a role ranks higher, within bounds', () => {
  const outcomes = []
  for (let i = 0; i < 30; i++) outcomes.push({ account: 'good', role: 'builder', ok: true }, { account: 'bad', role: 'builder', ok: i % 2 === 0 })
  const s = S.strengthsFrom(outcomes)
  assert.ok(s.good.builder.mult > 1 && s.bad.builder.mult < 1)
  assert.deepEqual([s.good.builder.ok, s.good.builder.n, s.bad.builder.ok], [30, 30, 15])
  const lopsided = S.strengthsFrom([...Array(200)].map((_, i) => ({ account: i < 100 ? 'a' : 'b', role: 'tester', ok: i < 100 })))
  assert.equal(lopsided.a.tester.mult, 1.3)
  assert.equal(lopsided.b.tester.mult, 0.7)
  assert.equal(S.strengthsFrom([{ account: 'solo', role: 'learner', ok: false }]).solo.learner.mult, 1, 'one account alone is the average')

  const good = acct({ id: 'good', provider: 'claude', plan: 'max' })
  const bad = acct({ id: 'bad', provider: 'claude', plan: 'max', configDir: '~/.claude-3' })
  assert.equal(A.rank({ source: 'test', roles: {}, accounts: [bad, good] }, 'builder', { measured: s })[0].id, 'good')
})

test('measure: only real runs count; benchmark runs and unreadable folders are skipped', () => {
  const runs = path.join(home, 'runs')
  const put = (id, state, trace) => {
    fs.mkdirSync(path.join(runs, id), { recursive: true })
    if (state) fs.writeFileSync(path.join(runs, id, 'state.json'), JSON.stringify(state))
    fs.writeFileSync(path.join(runs, id, 'trace.jsonl'), trace)
  }
  put('20261128-100000-aaaa', { status: 'shipped' }, sampleTrace)
  put('20261128-110000-bbbb', { status: 'dropped', eval: true }, [line({ node: 'unit:x', agent: 'max', ok: true }), line({ node: 'gate:x', decision: 'return' })].join('\n'))
  put('20261128-120000-cccc', null, sampleTrace)
  put('not-a-run', { status: 'shipped' }, sampleTrace)
  const s = S.measuredStrengths({ root: runs })
  assert.deepEqual(s.max.builder, { ok: 1, n: 2, mult: 1 }, 'the only builder is the average')
  assert.equal(s.codex.architect.n, 2)
  assert.deepEqual(S.measuredStrengths({ root: path.join(home, 'missing') }), {})
})

test('accounts: the roster shows usage, the model per role and measured strengths', () => {
  const r = { source: 'test', roles: {}, accounts: [acct({ id: 'max', provider: 'claude', plan: 'max' }), acct({ id: 'pro', provider: 'claude', plan: 'pro', configDir: '~/.claude-2' })] }
  const usage = { max: { windows: { five_hour: { used: 0.02, resetsAt: soon }, seven_day: { used: 0.7, resetsAt: soon } }, unavailableModels: ['haiku'] } }
  const measured = { max: { builder: { ok: 26, n: 34, mult: 0.99 } }, pro: { outsider: { ok: 1, n: 1, mult: 1 } } }
  const out = A.describeRoster(r, { usage, measured })
  assert.match(out, /on {3}max  claude   plan max, cannot use haiku\n {12}usage: 5h 2% \(resets [^)]+\), week 70% \(resets [^)]+\)\n/)
  assert.match(out, /architect {2}max \[fable\], pro \[opus\]/)
  assert.match(out, /outsider {3}pro \[sonnet\], max \[sonnet\]/)
  assert.match(out, /max {2}builder {4}0\.99x {2}\(26 of 34 good\)/)
  assert.doesNotMatch(out, /pro {2}outsider {3}1\.00x/, 'fewer than three outcomes are not shown')
})

test('crew: benchmark runs pick models by plan alone, so usage levels do not change what evolve compares', async () => {
  const r = { source: 'test', roles: {}, accounts: [acct({ id: 'max', provider: 'claude', plan: 'max' })] }
  fs.writeFileSync(path.join(home, 'usage.json'), JSON.stringify({ max: { ...at(0.85), unavailableModels: ['opus'] } }))
  const models = []
  const raw = { claude: async req => { models.push(req.model); return { answer: {}, costUsd: 0 } } }
  const saved = process.env.DEVCREW_EVAL
  process.env.DEVCREW_EVAL = '1'
  try {
    const crew = createCrew({ roster: r, raw })
    await crew.ask({ node: 'spec', stageDir: home, cwd: home, prompt: 'p' })
    await crew.ask({ node: 'unit:a', stageDir: home, cwd: home, prompt: 'p' })
  } finally {
    if (saved === undefined) delete process.env.DEVCREW_EVAL
    else process.env.DEVCREW_EVAL = saved
  }
  assert.deepEqual(models, ['fable', 'sonnet'], 'no step-down at 85 percent, but a refused model is still skipped')
  const crew = createCrew({ roster: r, raw })
  await crew.ask({ node: 'spec', stageDir: home, cwd: home, prompt: 'p' })
  assert.equal(models.at(-1), 'sonnet', 'a real run steps down: fable is the top rung, opus is refused')
})

test('a limit hit keeps the usage windows and refused models already known for the account', () => {
  A.recordWindows('pro', { seven_day: { used: 1, resetsAt: soon } })
  A.markModelUnavailable('pro', 'fable')
  A.recordLimit('pro', "You've hit your weekly limit · resets Dec 3, 7pm")
  const u = A.loadUsage().pro
  assert.equal(u.windows.seven_day.used, 1)
  assert.deepEqual(u.unavailableModels, ['fable'])
  assert.ok(u.limitedUntil && u.hits.length === 1)
})

test('a Claude account runs the integration review on its main model, unless a model is pinned for it', async () => {
  fs.rmSync(path.join(home, 'usage.json'), { force: true })
  const models = {}
  const raw = { claude: async req => { models[`${req.account}:${req.node}`] = req.model; return { answer: {}, costUsd: 0 } } }
  const ladder = M.ladderFor(A.normalize({ id: 'x', provider: 'claude', plan: 'max' }))
  const r = { source: 'test', roles: { architect: ['max'], reviewer: ['max'] }, accounts: [A.normalize({ id: 'max', provider: 'claude', plan: 'max' })] }
  const crew = createCrew({ roster: r, raw })
  for (const node of ['spec', 'review', 'unit-review:a']) await crew.ask({ node, stageDir: home, cwd: home, prompt: 'p' })
  assert.equal(models['max:spec'], ladder.top)
  assert.equal(models['max:review'], ladder.main, 'the integration review moves down to the main model')
  assert.equal(models['max:unit-review:a'], ladder.top, 'unit reviews keep the top model')
  const pinned = { ...r, accounts: [A.normalize({ id: 'max', provider: 'claude', plan: 'max', models: { reviewer: ladder.top } })] }
  await createCrew({ roster: pinned, raw }).ask({ node: 'review', stageDir: home, cwd: home, prompt: 'p' })
  assert.equal(models['max:review'], ladder.top, 'a model pinned for the reviewer wins')

  // Split and replan cut a written spec into units, so they take the main model too; the spec does not.
  for (const node of ['split', 'replan']) await crew.ask({ node, stageDir: home, cwd: home, prompt: 'p' })
  assert.equal(models['max:split'], ladder.main)
  assert.equal(models['max:replan'], ladder.main)
  const architectPinned = { ...r, accounts: [A.normalize({ id: 'max', provider: 'claude', plan: 'max', models: { architect: ladder.top } })] }
  await createCrew({ roster: architectPinned, raw }).ask({ node: 'split', stageDir: home, cwd: home, prompt: 'p' })
  assert.equal(models['max:split'], ladder.top, 'a model pinned for the architect wins')
})
