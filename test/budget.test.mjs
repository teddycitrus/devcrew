import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpDir } from './tmp.mjs'

const home = tmpDir('devcrew-budget')
process.env.DEVCREW_HOME = home
process.env.CODEX_HOME = tmpDir('devcrew-codex-home')
beforeEach(() => {
  for (const f of ['usage.json', 'config.json']) fs.rmSync(path.join(home, f), { force: true })
})

const B = await import('../src/budget.mjs')
const A = await import('../src/accounts.mjs')
const { createCrew } = await import('../src/crew.mjs')
const { spendSince, spendReport } = await import('../src/spend.mjs')
const { loadConfig } = await import('../src/config.mjs')
const { Trace } = await import('../src/harness.mjs')

const soon = new Date(Date.now() + 36e5).toISOString()
const later = new Date(Date.now() + 72e5).toISOString()
const week = used => ({ seven_day: { used, resetsAt: soon } })
const roster = (...accts) => ({ source: 'test', roles: {}, accounts: accts.map((a, i) => A.normalize({ provider: 'claude', plan: 'max', configDir: `~/.claude-${i}`, ...a })) })

test('budget: all-in dollars price Codex tokens, all-in tokens add Claude\'s, and each cap says why', () => {
  const t = { costUsd: 1, codexTokens: 2e6, claudeTokens: 5e5 }
  assert.deepEqual(B.spendOf(t), { claudeUsd: 1, codexTokens: 2e6, claudeTokens: 5e5, tokens: 2.5e6, usd: 4 })
  assert.equal(B.spendOf(t, 0.5).usd, 2)
  assert.equal(B.budgetStatus(t, { usd: 5 }).over, false)
  assert.match(B.budgetStatus(t, { usd: 4 }).reasons[0], /estimated spend \$4\.00 \(Codex tokens at \$1\.5 per million\) reached the \$4 cap/)
  assert.match(B.budgetStatus(t, { tokens: 2e6 }).reasons[0], /2500000 tokens across providers/)
  assert.equal(B.budgetStatus(t, { usd: 3 }, { codexUsdPerMTok: 0.5 }).over, false, 'the price comes from config')
  assert.equal(B.budgetStatus(t, { usd: null, tokens: null, usagePercent: 10 }).over, false, 'usage caps act in the crew, not here')
})

test('budget: a trace gives totals per account, Claude tokens included', () => {
  const l = o => JSON.stringify(o)
  const text = [
    l({ node: 'spec', agent: 'codex', attempt: 1, ok: true, tokens: 1000 }), l({ event: 'usage', node: 'spec', account: 'codex', costUsd: 0, tokens: 1000 }),
    l({ node: 'unit:a', agent: 'max', attempt: 1, ok: false, costUsd: 0.2, claudeTokens: 300 }),
    l({ node: 'unit:a', agent: 'max', attempt: 2, ok: true, costUsd: 0.3, claudeTokens: 700 }), l({ event: 'usage', node: 'unit:a', account: 'max', costUsd: 0.5, tokens: 0, claudeTokens: 1000 }),
    l({ node: 'unit:a', event: 'start' }),
  ].join('\n')
  assert.deepEqual(B.usageFromTrace(text), {
    costUsd: 0.5, codexTokens: 1000, claudeTokens: 1000,
    byAccount: { codex: { attempts: 1, costUsd: 0, codexTokens: 1000, claudeTokens: 0 }, max: { attempts: 2, costUsd: 0.5, codexTokens: 0, claudeTokens: 1000 } },
  })
  const tr = new Trace(tmpDir('devcrew-trace'))
  tr.usage({ node: 'x', account: 'max', costUsd: 0.1, claudeTokens: 50 })
  const again = new Trace(path.dirname(tr.file))
  assert.deepEqual([again.costUsd, again.claudeTokens], [0.1, 50], 'a resumed run keeps counting Claude tokens')
})

test('budget: a window\'s rise counts from the start of the run, and from zero after it resets', () => {
  assert.deepEqual(B.windowRise({ five_hour: { used: 0.2, resetsAt: soon }, seven_day: { used: 0.7, resetsAt: soon } },
    { five_hour: { used: 0.05, resetsAt: later }, seven_day: { used: 0.74, resetsAt: soon } }), { five_hour: 0.05, seven_day: 0.74 - 0.7 })
  assert.deepEqual(B.windowRise({}, { seven_day: { used: 0.5, resetsAt: soon } }), { seven_day: 0 }, 'no snapshot: nothing known to have risen')
  const jitter = new Date(Date.parse(soon) + 2000).toISOString()
  assert.equal(Math.round(B.windowRise({ seven_day: { used: 0.5, resetsAt: soon } }, { seven_day: { used: 0.6, resetsAt: jitter } }).seven_day * 100), 10, 'a reset time a few seconds off is the same window')
  assert.equal(B.windowRise({ five_hour: { used: 0.5 } }, { five_hour: { used: 0.1 } }).five_hour, 0.1, 'a share that fell means the window reset')
})

test('crew: an account past the usage ceiling takes no work; per-account caps are lower, and a role with nothing left pauses', async () => {
  fs.writeFileSync(path.join(home, 'usage.json'), JSON.stringify({ max: { windows: week(0.92) }, max2: { windows: week(0.5) } }))
  const calls = []
  const raw = { claude: async req => { calls.push(req.account); return { answer: {}, costUsd: 0 } } }
  const said = []
  const r = roster({ id: 'max' }, { id: 'max2' })
  const crew = createCrew({ roster: r, raw, cfg: { budget: { usagePercent: 90 } }, say: m => said.push(m) })
  await crew.ask({ node: 'unit:a', stageDir: home, cwd: home, prompt: 'p' })
  assert.deepEqual(calls, ['max2'])
  assert.match(said.join('\n'), /at 92 percent of a usage window, over its 90 percent budget, so it takes no more work/)
  assert.equal(crew.tallies().find(t => t.id === 'max').limited.includes('budget'), true)

  const own = roster({ id: 'max', maxUsagePercent: 95 }, { id: 'max2', maxUsagePercent: 40 })
  assert.equal(own.accounts[1].maxUsagePercent, 40)
  assert.equal(A.normalize({ id: 'x', provider: 'claude', maxUsagePercent: 400 }).maxUsagePercent, 100)
  fs.writeFileSync(path.join(home, 'usage.json'), JSON.stringify({ max: { windows: week(0.96) }, max2: { windows: week(0.5) } }))
  const both = createCrew({ roster: own, raw, cfg: { budget: { usagePercent: 99 } } })
  await assert.rejects(both.ask({ node: 'unit:b', stageDir: home, cwd: home, prompt: 'p' }), err => err.limited && /no account can take builder work.*max2: at 50 percent.*40 percent budget/.test(err.message))
})

test('crew: usagePoints stops an account once this run has used that much of a window', async () => {
  fs.writeFileSync(path.join(home, 'usage.json'), JSON.stringify({ max: { windows: week(0.6) }, max2: { windows: week(0.1) } }))
  let used = 0.6
  const calls = []
  const raw = { claude: async req => {
    calls.push(req.account)
    if (req.account === 'max') used += 0.03
    return { answer: {}, costUsd: 0.1, claudeTokens: 1234, windows: req.account === 'max' ? week(used) : week(0.1) }
  } }
  const said = []
  const crew = createCrew({ roster: roster({ id: 'max' }, { id: 'max2' }), raw, cfg: { budget: { usagePoints: 5 } }, say: m => said.push(m) })
  for (const n of ['a', 'b', 'c']) await crew.ask({ node: `unit:${n}`, stageDir: home, cwd: home, prompt: 'p', pin: 'max' })
  assert.deepEqual(calls, ['max', 'max', 'max2'], 'the second call took max 6 points past its start')
  assert.match(said.join('\n'), /used 6 points of a usage window in this run, over the 5-point budget/)
  assert.equal(Math.round(crew.windowRises().max.seven_day * 100), 6)
  assert.equal(crew.windowsAtStart().max.seven_day.used, 0.6)
  assert.equal(crew.tallies().find(t => t.id === 'max').claudeTokens, 2468)

  // A resume measures from the run's saved snapshot, not from where the account stands now.
  const again = createCrew({ roster: roster({ id: 'max' }, { id: 'max2' }), raw, cfg: { budget: { usagePoints: 5 } }, startWindows: { max: week(0.6) } })
  assert.ok(again.downList().some(([id, why]) => id === 'max' && /6 points/.test(why)))
})

test('spend: totals per account over the last days, real and benchmark runs apart, next to usage windows', () => {
  const root = path.join(home, 'runs')
  const put = (id, state, events, mtime = new Date()) => {
    fs.mkdirSync(path.join(root, id), { recursive: true })
    fs.writeFileSync(path.join(root, id, 'state.json'), JSON.stringify(state))
    const f = path.join(root, id, 'trace.jsonl')
    fs.writeFileSync(f, events.map(e => JSON.stringify({ t: mtime.toISOString(), ...e })).join('\n'))
    fs.utimesSync(f, mtime, mtime)
  }
  put('20261129-100000-aaaa', { status: 'shipped' }, [{ node: 'spec', agent: 'codex', attempt: 1, tokens: 2e6 }, { node: 'unit:a', agent: 'max', attempt: 1, costUsd: 1.5, claudeTokens: 9000 }])
  put('20261129-110000-bbbb', { status: 'dropped', eval: true }, [{ node: 'unit:a', agent: 'max', attempt: 1, costUsd: 2 }])
  put('20261101-110000-cccc', { status: 'shipped' }, [{ node: 'unit:a', agent: 'max', attempt: 1, costUsd: 50 }], new Date(Date.now() - 20 * 86400e3))
  fs.mkdirSync(path.join(home, 'evolve', 'evo-1'), { recursive: true })
  fs.writeFileSync(path.join(home, 'evolve', 'evo-1', 'trace.jsonl'), JSON.stringify({ t: new Date().toISOString(), node: 'improve', agent: 'max', attempt: 1, costUsd: 0.7 }))
  fs.mkdirSync(path.join(home, 'calibration', '20261129-120000-dddd', 'max'), { recursive: true })
  fs.writeFileSync(path.join(home, 'calibration', '20261129-120000-dddd', 'max', 'trace.jsonl'), JSON.stringify({ t: new Date().toISOString(), node: 'review', agent: 'max', attempt: 1, costUsd: 0.3 }))
  const s = spendSince({ days: 7, root })
  assert.equal(s.real.max.costUsd, 1.5)
  assert.equal(s.real.codex.codexTokens, 2e6)
  assert.equal(s.bench.max.costUsd, 3, 'benchmark runs, the improver and calibrations count apart')
  const out = spendReport({ days: 7, root, roster: roster({ id: 'max' }), usage: { max: { windows: week(0.73), windowsAt: new Date().toISOString() } } })
  assert.match(out, /Real runs:[\s\S]*\| max \| 1 \| 1 \| \$1\.50 \| 9000 \| 0 \| \$1\.50 \|[\s\S]*\| codex \| 1 \| 1 \| \$0\.00 \| 0 \| 2000000 \| \$3\.00 \|[\s\S]*\| all \| 1 \| 2 \| \$1\.50 \| 9000 \| 2000000 \| \$4\.50 \|/)
  assert.match(out, /Benchmark, evolve and calibration runs:[\s\S]*\| max \| 3 \| 3 \| \$3\.00 \|/)
  assert.match(out, /max +used week 73%/)
  assert.doesNotMatch(out, /\$50/, 'older runs are outside the window')
})

test('config: your settings apply to every project under the project\'s own, and benchmark runs skip them', () => {
  const project = tmpDir('devcrew-project')
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ budget: { usagePercent: 90, usd: 12 } }))
  fs.mkdirSync(path.join(project, '.devcrew'))
  fs.writeFileSync(path.join(project, '.devcrew', 'config.json'), JSON.stringify({ budget: { usd: 5 } }))
  const saved = process.env.DEVCREW_EVAL
  delete process.env.DEVCREW_EVAL
  try {
    const cfg = loadConfig(project)
    assert.deepEqual([cfg.budget.usagePercent, cfg.budget.usd, cfg.budget.claudeUsd], [90, 5, 25])
    process.env.DEVCREW_EVAL = '1'
    assert.equal(loadConfig(project).budget.usagePercent, null)
  } finally {
    if (saved === undefined) delete process.env.DEVCREW_EVAL
    else process.env.DEVCREW_EVAL = saved
  }
})

test('benchmark runs: an account nearly out is out, nothing covers its roles, and a node on another account counts as rerouted', async () => {
  const { evalRoster, reroutedNodes } = await import('../src/bench.mjs')
  const full = roster({ id: 'max' }, { id: 'max2' })
  full.roles = { builder: ['max', 'max2'] }
  const er = evalRoster(full)
  const evalRun = { ...er, accounts: er.accounts.map(a => A.normalize(a)) }
  const calls = []
  const raw = { claude: async req => { calls.push(`${req.account}:${req.node ?? ''}`); return { answer: {}, costUsd: 0.1, windows: req.account === 'max' ? week(0.98) : week(0.2) } } }
  const saved = process.env.DEVCREW_EVAL
  process.env.DEVCREW_EVAL = '1'
  try {
    // Max starts fine, then reports 98 percent: the next spec call has nobody and pauses the run.
    fs.writeFileSync(path.join(home, 'usage.json'), JSON.stringify({ max: { windows: week(0.5) } }))
    const crew = createCrew({ roster: evalRun, raw })
    await crew.ask({ node: 'spec', stageDir: home, cwd: home, prompt: 'p' })
    await assert.rejects(crew.ask({ node: 'review', stageDir: home, cwd: home, prompt: 'p' }), err => err.limited === true && /max: nearly out of usage \(98 percent/.test(err.message))
    await crew.ask({ node: 'unit:a', stageDir: home, cwd: home, prompt: 'p' })
    assert.equal(calls.length, 2)
    assert.match(calls[1], /^max2/, 'the builder pool still builds')

    // Nearly out before the run starts: out from the first call.
    fs.writeFileSync(path.join(home, 'usage.json'), JSON.stringify({ max: { windows: week(0.98) } }))
    const late = createCrew({ roster: evalRun, raw })
    await assert.rejects(late.ask({ node: 'spec', stageDir: home, cwd: home, prompt: 'p' }), err => err.limited === true)
  } finally {
    if (saved === undefined) delete process.env.DEVCREW_EVAL
    else process.env.DEVCREW_EVAL = saved
  }
  // A real run still moves the work to the next account.
  fs.writeFileSync(path.join(home, 'usage.json'), JSON.stringify({ max: { windows: week(0.98) } }))
  const real = createCrew({ roster: { ...full, roles: { ...full.roles, architect: ['max'] } }, raw })
  const r = await real.ask({ node: 'spec', stageDir: home, cwd: home, prompt: 'p' })
  assert.equal(r.account, 'max2')

  assert.deepEqual(reroutedNodes({ spec: 'max', 'unit:a': 'max2', review: 'max2', 'unit-review:a': 'max' }, er), ['review'])
})
