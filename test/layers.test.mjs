import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyRed, allowRules, denyRules, TEST_FILE } from '../src/checks.mjs'
import { failureSignature, diffLines, summarize, trajectoryProblems, stuck } from '../src/trajectory.mjs'
import { budgetStatus, usageFromTrace } from '../src/budget.mjs'
import { assessCut, validatePlan, schedule } from '../src/graph.mjs'
import { rollbackRateFor } from '../src/memory.mjs'
import { gate } from '../src/gate.mjs'
import { summarizeTrace, formatTraceSummary } from '../src/report.mjs'
import * as P from '../src/prompts.mjs'
import { tmpDir } from './tmp.mjs'

const red = (output, extra = {}) => ({ command: 'python -m pytest tests/test_x.py', ok: false, code: 1, output, ...extra })
const unit = (id, extra = {}) => ({ id, goal: `do ${id}`, lens: `${id} lens`, lane: 'contained', owns: [`src/${id}.py`], depends_on: [], checks: [{ name: id, command: `python tests/test_${id}.py` }], handoff: '', ...extra })

test('b: checks failing for the wrong reason are told apart from a missing feature', () => {
  const tf = { testFiles: ['tests/test_x.py'] }
  assert.equal(classifyRed(red('  File "tests/test_x.py", line 3\n    assert x ==\nSyntaxError: invalid syntax'), tf).wrong, true)
  assert.equal(classifyRed(red("python: can't open file 'C:\\\\r\\\\tests\\\\test_x.py': [Errno 2] No such file or directory"), tf).wrong, true)
  assert.equal(classifyRed(red("ModuleNotFoundError: No module named 'pytest'"), tf).wrong, true)
  assert.equal(classifyRed(red('collected 0 items', { code: 5 }), tf).wrong, true)
  assert.equal(classifyRed(red("pyth0n : The term 'pyth0n' is not recognized as the name of a cmdlet"), tf).wrong, true)
  // Right reasons: the feature under test does not exist yet.
  assert.equal(classifyRed(red("ModuleNotFoundError: No module named 'double'"), tf).wrong, false)
  assert.equal(classifyRed(red("Error: Cannot find module '../src/double.js'"), tf).wrong, false)
  assert.equal(classifyRed(red('AssertionError: assert 18 == 12'), tf).wrong, false)
  assert.equal(classifyRed({ ok: true }, tf).wrong, false)
  // A module no unit will write is a missing dependency, not a missing feature.
  const plan = { testFiles: ['tests/test_x.py'], owned: ['double.py', 'src/conv/**', 'lib/cli.js'] }
  assert.match(classifyRed(red("ModuleNotFoundError: No module named 'hypothesis'"), plan).why, /dependency is not installed \(hypothesis\)/)
  assert.equal(classifyRed(red("ModuleNotFoundError: No module named 'double'"), plan).wrong, false)
  assert.equal(classifyRed(red("ModuleNotFoundError: No module named 'conv.units'"), plan).wrong, false, 'src/** may hold it')
  assert.equal(classifyRed(red("Error: Cannot find module 'lodash'"), plan).wrong, true)
  assert.equal(classifyRed(red("Error: Cannot find module '../lib/cli.js'"), plan).wrong, false)
  // Node names a missing absolute file like a package; the owned feature file is a right reason.
  assert.equal(classifyRed(red("Error: Cannot find module 'C:\\wt\\_integration\\lib\\cli.js'"), plan).wrong, false)
  assert.equal(classifyRed(red("Error: Cannot find module '/tmp/wt/lib/cli.js'"), plan).wrong, false)
  assert.equal(classifyRed(red("Error: Cannot find module 'C:\\wt\\tests\\test_x.py'"), plan).wrong, true, 'a missing test file is still wrong')
})

test('test file recognition', () => {
  for (const f of ['tests/a.py', 'test_x.py', 'src/x.test.js', 'pkg/a_test.go', 'test\\cli.test.js']) assert.ok(TEST_FILE.test(f), f)
  for (const f of ['src/double.js', 'latest.js', 'contest.py']) assert.ok(!TEST_FILE.test(f), f)
})

test('c: trajectory measures diff size, repeated failures, turns and cost', () => {
  const a = [{ command: 'x', ok: false, code: 1, output: 'AssertionError: 18 != 12\n(0.12s)' }]
  const b = [{ command: 'x', ok: false, code: 1, output: 'AssertionError: 18 != 12\n(0.98s)' }]
  assert.equal(failureSignature(a), failureSignature(b), 'timings do not change the signature')
  assert.notEqual(failureSignature(a), failureSignature([{ ...a[0], output: 'AssertionError: 24 != 12' }]))
  assert.equal(failureSignature([{ ok: true }]), '')
  assert.equal(diffLines('3\t1\tsrc/a.py\n-\t-\timg.png\n'), 5)
  const t = summarize([
    { signature: 's1', outside: 0, diffLines: 10, turns: 4, costUsd: 0.1 },
    { signature: 's1', outside: 1, diffLines: 700, turns: 6, costUsd: 0.2 },
  ], { maxDiffLines: 600 })
  assert.deepEqual([t.attempts, t.repeatedFailures, t.scopeViolations, t.diffLines, t.turns], [2, 1, 1, 700, 10])
  assert.ok(Math.abs(t.costUsd - 0.3) < 1e-9)
  const problems = trajectoryProblems(t)
  assert.ok(problems.some(p => p.includes('same failure')) && problems.some(p => p.includes('700-line')))
  assert.ok(stuck([{ signature: 'q' }, { signature: 'q' }]))
  assert.ok(!stuck([{ signature: 'q' }, { signature: '' }]))
})

test('c: the wide gate holds on an unclean trajectory, the contained gate does not care', () => {
  const ok = [{ command: 'x', ok: true }]
  const scope = { changed: ['src/a.py'], violations: [] }
  const dirty = { attempts: 2, repeatedFailures: 1, diffLines: 10, maxDiffLines: 600 }
  assert.equal(gate({ lane: 'wide', checks: ok, scope, trajectory: dirty }).decision, 'hold')
  assert.equal(gate({ lane: 'wide', checks: ok, scope, trajectory: { attempts: 1, diffLines: 900, maxDiffLines: 600 } }).decision, 'hold')
  assert.equal(gate({ lane: 'contained', checks: ok, scope, trajectory: dirty }).decision, 'merge')
})

test('d: rollback rate per unit prefers similar units, then the lane', () => {
  const stats = [
    { lane: 'wide', owns: ['src/api/a.py'], rolledBack: true },
    { lane: 'wide', owns: ['src/api/b.py'], rolledBack: false },
    { lane: 'wide', owns: ['docs/x.md'], rolledBack: false },
    { lane: 'contained', owns: ['lib/z.py'], rolledBack: true },
  ]
  const similar = rollbackRateFor({ lane: 'wide', owns: ['src/api/c.py'] }, stats)
  assert.equal(similar.basis, 'similar units')
  assert.equal(similar.rate, 0.5)
  assert.equal(rollbackRateFor({ lane: 'wide', owns: ['web/q.ts'] }, stats).rate, 1 / 3)
  assert.equal(rollbackRateFor({ lane: 'contained', owns: ['x'] }, []).samples, 0)
  // Contained work with a bad rollback record earns a review instead of merging blind.
  const ok = [{ command: 'x', ok: true }]
  assert.equal(gate({ lane: 'contained', checks: ok, scope: { changed: ['a'], violations: [] }, rollbackRate: 1 }).decision, 'review')
})

test('e: budget caps Claude spend and Codex tokens, and survives a restart', () => {
  assert.equal(budgetStatus({ costUsd: 1, codexTokens: 10 }, { claudeUsd: 2, codexTokens: 100 }).over, false)
  assert.equal(budgetStatus({ costUsd: 2, codexTokens: 10 }, { claudeUsd: 2 }).over, true)
  assert.match(budgetStatus({ costUsd: 0, codexTokens: 500 }, { codexTokens: 100 }).reasons[0], /Codex used 500/)
  assert.equal(budgetStatus({ costUsd: 99 }, { claudeUsd: null }).over, false)
  const text = ['{"event":"usage","costUsd":0.25,"tokens":0}', '{"event":"usage","costUsd":0,"tokens":1200}', '{"event":"usa'].join('\n')
  assert.deepEqual(usageFromTrace(text), { costUsd: 0.25, codexTokens: 1200, claudeTokens: 0, byAccount: {} })
})

test('e: the scheduler stops starting work once the budget is reached and skips the rest', async () => {
  let spent = 0
  const started = []
  const units = [unit('a'), unit('b', { depends_on: [{ unit: 'a', consumes: 'x' }] }), unit('c')]
  const { status } = await schedule(units, async u => { started.push(u.id); spent++; return { status: 'merged' } }, {
    concurrency: 1, canStart: () => (spent >= 1 ? 'budget reached' : null),
  })
  assert.deepEqual(started, ['a'])
  assert.equal(status.get('b'), 'skipped')
  assert.equal(status.get('c'), 'skipped')
})

test('a: the scheduler resumes from saved statuses', async () => {
  const started = []
  const units = [unit('a'), unit('b', { depends_on: [{ unit: 'a', consumes: 'x' }] }), unit('c', { lane: 'hard' })]
  const { status } = await schedule(units, async u => { started.push(u.id); return { status: 'merged' } }, {
    initial: { a: 'merged', b: 'running', c: 'held' },
  })
  assert.deepEqual(started, ['b'], 'merged and held units are not run again; an interrupted one is')
  assert.equal(status.get('c'), 'held')
})

test('f: the compact brief carries the unit, its files and only the latest return', () => {
  const u = unit('cli', { owns: ['src/cli.py'] })
  const brief = P.compactBrief({ unit: u, protectedFiles: ['tests/test_cli.py'], env: 'UNIT      cli\nREASON    latest' })
  assert.match(brief, /src\/cli\.py/)
  assert.match(brief, /REASON {4}latest/)
  assert.match(brief, /tests\/test_cli\.py/)
})

test('g: plans cut by folder or with duplicate lenses go back to the splitter', () => {
  const folders = [unit('a', { owns: ['src/**'] }), unit('b', { owns: ['lib/**'] })]
  assert.match(assessCut(folders).join('\n'), /cut by folder/)
  const oneFolder = [unit('a', { owns: ['src/a.py'] }), unit('b', { owns: ['src/b.py'] }), unit('c', { owns: ['src/c.py'] })]
  assert.match(assessCut(oneFolder).join('\n'), /one top-level folder/)
  const sameLens = [unit('a', { lens: 'security' }), unit('b', { lens: 'Security', owns: ['lib/b.py'] })]
  assert.match(assessCut(sameLens).join('\n'), /same lens/)
  const ordered = [unit('a', { lens: 'x' }), unit('b', { lens: 'x', owns: ['lib/b.py'], depends_on: [{ unit: 'a', consumes: 'y' }] })]
  assert.deepEqual(assessCut(ordered), [], 'a lens may repeat along an edge')
  assert.match(validatePlan([unit('a', { lens: '' })]).join('\n'), /no lens/)
  assert.deepEqual(assessCut([unit('a'), unit('b', { owns: ['lib/b.py'] })]), [])
})

test('h: learned constraints reach the spec and splitter, never the worker', () => {
  const specOut = { main_prompt: 'm', max_goal: 'g', definition_of_done: ['d'] }
  const rule = 'adapters preserve keyword arguments exactly'
  assert.match(P.spec({ brief: 'b', constraints: [rule], files: '' }), new RegExp(rule))
  assert.match(P.split({ specOut, criteria: [], constraints: [rule], files: '' }), new RegExp(rule))
  const w = P.worker({ unit: unit('a'), specOut, deps: [], protectedFiles: [], constraints: [rule] })
  assert.doesNotMatch(w, new RegExp(rule))
  assert.doesNotMatch(w, /Constraints learned/)
})

test('j: allow rules let a worker run its own checks and nothing risky', () => {
  assert.deepEqual(allowRules([{ command: 'python -m pytest -q' }]), ['Bash(python:*)', 'PowerShell(python:*)'])
  assert.deepEqual(allowRules([{ command: '& python check.py' }]), ['Bash(python:*)', 'PowerShell(python:*)', 'PowerShell(& python:*)'])
  assert.deepEqual(allowRules([{ command: 'npm run build; node --test' }]).sort(), ['Bash(node:*)', 'Bash(npm:*)', 'PowerShell(node:*)', 'PowerShell(npm:*)'])
  assert.deepEqual(allowRules([{ command: 'rm -rf x && git commit -am y' }]), [])
  assert.ok(!allowRules([{ command: '& foo' }]).includes('PowerShell(&:*)'))
  assert.match(P.worker({ unit: unit('a'), specOut: { main_prompt: '', max_goal: '' }, deps: [], protectedFiles: [] }), /on its own/)
})

test('j: a worker allowed to run python or npm still cannot install packages', () => {
  const py = denyRules(allowRules([{ command: 'python -m pytest -q' }]))
  for (const r of ['Bash(python -m pip:*)', 'PowerShell(python -m pip:*)', 'Bash(python -m venv:*)']) assert.ok(py.includes(r), r)
  const npm = denyRules(allowRules([{ command: 'npm test' }]))
  for (const r of ['Bash(npm install:*)', 'Bash(npm i:*)', 'PowerShell(npm ci:*)']) assert.ok(npm.includes(r), r)
  assert.deepEqual(denyRules(allowRules([{ command: 'node --test' }])), [])
  assert.deepEqual(allowRules([{ command: 'pip install hypothesis' }, { command: 'winget install x' }]), [], 'installers are never allowed')
  // Any spelling of a risky tool is still that tool.
  assert.deepEqual(allowRules([{ command: 'powershell.exe -File t.ps1' }, { command: 'cmd.exe /c t.bat' }, { command: 'C:\\Py\\Scripts\\pip.exe install x' }]), [])
  // The call-operator form and interpreter paths get their deny rules too.
  assert.ok(denyRules(allowRules([{ command: '& python -m pytest' }])).includes('PowerShell(& python -m pip:*)'))
  assert.ok(denyRules(allowRules([{ command: '.venv\\Scripts\\python -m pytest' }])).includes('Bash(.venv\\Scripts\\python -m pip:*)'))
  assert.ok(denyRules(allowRules([{ command: 'py -3 -m pytest' }])).includes('Bash(py -3 -m pip:*)'))
  // A worker can still run its own npx check; only fetching a package is denied.
  const npx = denyRules(allowRules([{ command: 'npx vitest run' }]))
  assert.ok(!npx.includes('Bash(npx:*)') && npx.includes('Bash(npx --yes:*)'))
  assert.match(P.worker({ unit: unit('a'), specOut: { main_prompt: '', max_goal: '' }, deps: [], protectedFiles: [] }), /Never install packages/)
})

test('measure the path: trace summary counts nodes, attempts, gates and cost', () => {
  const lines = [
    { node: '01-spec', event: 'end', ms: 1200 },
    { node: '01-spec', event: 'cached' },
    { event: 'usage', node: 'spec', tokens: 900 },
    { event: 'usage', node: 'unit:a', costUsd: 0.4 },
    { node: 'compact:a', returns: 2 },
    { node: 'gate:a', decision: 'return', reason: 'red' },
    { node: 'gate:a', decision: 'merge', reason: 'green' },
  ].map(x => JSON.stringify(x)).join('\n')
  const s = summarizeTrace(lines)
  assert.deepEqual([s.nodes.length, s.cached, s.codexTokens, s.compactions, s.attempts.a], [1, 1, 900, 1, 2])
  assert.equal(s.gates[1].decision, 'merge')
  assert.match(formatTraceSummary(s), /a #2: merge/)
})

test('e: Codex subagent tokens are metered from its session files', async () => {
  const { descendantTokens, subagentTokens } = await import('../src/codexUsage.mjs')
  const metas = [
    { id: 'root', parent: null, tokens: 100 },
    { id: 'a', parent: 'root', tokens: 10 },
    { id: 'b', parent: 'a', tokens: 5 },
    { id: 'other', parent: 'elsewhere', tokens: 999 },
  ]
  assert.equal(descendantTokens(metas, 'root'), 15, 'children and grandchildren, not the root, not strangers')
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const root = tmpDir('codex-sessions')
  const day = path.join(root, '2026', '11', '27')
  fs.mkdirSync(day, { recursive: true })
  const meta = (id, parent) => JSON.stringify({ type: 'session_meta', payload: { id, source: parent ? { subagent: { thread_spawn: { parent_thread_id: parent } } } : 'exec' } })
  const usage = n => JSON.stringify({ type: 'event_msg', payload: { info: { total_token_usage: { input_tokens: n - 1, total_tokens: n } } } })
  fs.writeFileSync(path.join(day, 'rollout-root.jsonl'), [meta('t1'), usage(500)].join('\n'))
  fs.writeFileSync(path.join(day, 'rollout-kid.jsonl'), [meta('t2', 't1'), usage(20), usage(26)].join('\n'))
  fs.writeFileSync(path.join(day, 'broken.jsonl'), '{not json')
  assert.equal(subagentTokens('t1', { root }), 26, 'the last running total of each child')
  assert.equal(subagentTokens(null, { root }), 0)
  assert.equal(subagentTokens('t1', { root: path.join(root, 'missing') }), 0)
})

test('a PowerShell check that reads $LASTEXITCODE decides its own result, like sh -c', { skip: process.platform !== 'win32' }, async () => {
  const { runCheck, DECIDES_ITSELF } = await import('../src/checks.mjs')
  const { default: fs } = await import('node:fs')
  const { default: os } = await import('node:os')
  const { default: path } = await import('node:path')
  const cwd = tmpDir('devcrew-check')
  const run = command => runCheck(cwd, { command }, { scratchDir: cwd, timeoutMs: 60000 })
  assert.equal((await run('node -e "process.exit(2)" 2>$null; if ($LASTEXITCODE -ne 2) { exit 1 }')).ok, true, 'exits 2 as the check expects')
  assert.equal((await run('node -e "process.exit(0)"; if ($LASTEXITCODE -ne 2) { exit 1 }')).ok, false)
  assert.equal((await run('node -e "process.exit(3)"')).code, 3, 'a plain check keeps its exit code')
  assert.equal((await run('node -e "process.exit(0)"; node -e "process.exit(1)"')).ok, false, 'a plain check fails on the last nonzero exit')
  assert.ok(!DECIDES_ITSELF.test('python -c "exit(3)"') && DECIDES_ITSELF.test('x; exit $LASTEXITCODE'))
})

test('a plain node or python check skips PowerShell and comes out the same as through it', { skip: process.platform !== 'win32' }, async () => {
  const { runCheck, plainCommand } = await import('../src/checks.mjs')
  const { default: fs } = await import('node:fs')
  const { default: path } = await import('node:path')
  const cwd = tmpDir('devcrew-plain')
  fs.writeFileSync(path.join(cwd, 'args.js'), 'console.log(JSON.stringify(process.argv.slice(2))); process.exit(Number(process.env.NOPE ?? process.argv.length - 2))')
  const run = command => runCheck(cwd, { command }, { scratchDir: cwd, timeoutMs: 60000 })
  const shells = () => fs.readdirSync(cwd).filter(f => f.endsWith('.ps1')).length
  for (const args of ['a', '-3 --flag=x', 'C:/x/y.js .\\x\\y ../z', '-- -v 0x10 1kb 1.50', 'True null a=b tests.test_x --test-name=abc']) {
    const command = `node args.js ${args}`
    assert.ok(plainCommand(command), command)
    const before = shells()
    const direct = await run(command)
    assert.equal(shells(), before, 'no PowerShell script was written')
    // A trailing semicolon changes nothing for PowerShell but is not plain.
    const shell = await run(`${command};`)
    assert.equal(shells(), before + 1)
    assert.deepEqual([direct.ok, direct.code, direct.output.trim()], [shell.ok, shell.code, shell.output.trim()], command)
  }
  // Anything PowerShell reads its own way goes through it.
  for (const c of ['node a.js "b c"', "node a.js 'b'", 'node a.js *.js', 'node a.js $x', 'node a.js a,b', 'node a.js > x', 'node a.js; exit 1', 'node a.js -x.y', 'node a.js -x:y', 'npm test', 'node', 'node a.js @x', 'node a.js (1)', 'node a.js #x', 'node a.js {x}', 'node a.js `n', '& node a.js']) assert.equal(plainCommand(c), null, c)
  // A version manager's shim comes first on PATH, so the shell must run it.
  const shim = tmpDir('devcrew-shim')
  fs.writeFileSync(path.join(shim, 'node.cmd'), '')
  assert.equal(plainCommand('node a.js', { env: { PATH: `${shim};${process.env.PATH ?? process.env.Path}` } }), null)
  assert.equal(plainCommand('node a.js', { env: { PATH: shim.slice(0, -1) } }), null, 'not on PATH')
  assert.equal(plainCommand('node a.js', { windows: false }), null)
  const gone = await run('node missing.js')
  assert.deepEqual([gone.ok, gone.code, /Cannot find module/.test(gone.output)], [false, 1, true])
})

test('a file moved out of where it belongs is out of scope, though the new place is the unit\'s own', async () => {
  const { scopeCheck } = await import('../src/checks.mjs')
  const { default: fs } = await import('node:fs')
  const { default: path } = await import('node:path')
  const { execFileSync } = await import('node:child_process')
  const cwd = tmpDir('devcrew-move')
  const git = (...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
  git('init', '-q')
  fs.mkdirSync(path.join(cwd, 'test')); fs.mkdirSync(path.join(cwd, 'src'))
  fs.writeFileSync(path.join(cwd, 'test', 'a.test.js'), 'check one\ncheck two\ncheck three\n')
  git('add', '-A'); git('commit', '-q', '-m', 'base')
  const base = git('rev-parse', 'HEAD')
  git('mv', 'test/a.test.js', 'src/a.js'); git('commit', '-q', '-m', 'moved')
  assert.deepEqual((await scopeCheck(cwd, base, ['src/**'], ['test/a.test.js'])).violations, ['test/a.test.js'])
})

test('the cut validator rejects unit checks a headless worker could not run', async () => {
  const { validatePlan } = await import('../src/graph.mjs')
  const unit = command => ({ id: 'cli', lane: 'contained', goal: 'g', owns: ['double.py'], checks: [{ command }], depends_on: [] })
  for (const bad of ['python double.py abc 2>$null; if ($LASTEXITCODE -ne 2) { exit 1 }', 'python a.py | findstr 42', 'python a.py && python b.py', '$o = @(python a.py)']) {
    assert.ok(validatePlan([unit(bad)]).some(e => /not a single plain command/.test(e)), bad)
  }
  assert.ok(!validatePlan([unit('python -m unittest tests.test_double')]).some(e => /plain command/.test(e)))
})

test('headless nodes are told their shell rules and run with package managers offline', async () => {
  const { shellNote, OFFLINE_ENV } = await import('../src/harness.mjs')
  const note = shellNote(['Bash(python:*)', 'PowerShell(python:*)', 'PowerShell(& node:*)'])
  assert.match(note, /start with python, node\./)
  assert.match(note, /one plain command per call/)
  assert.equal(shellNote([]), '', 'a node with no shell gets no note')
  assert.equal(OFFLINE_ENV.PIP_NO_INDEX, '1')
  assert.equal(OFFLINE_ENV.npm_config_offline, 'true')
})

test('nodes run on devcrew\'s own rules and the project\'s CLAUDE.md, not the global one', async () => {
  const { nodeRules } = await import('../src/harness.mjs')
  const { DEFAULTS } = await import('../src/config.mjs')
  const { default: fs } = await import('node:fs')
  const { default: os } = await import('node:os')
  const { default: path } = await import('node:path')
  const dir = tmpDir('devcrew-rules')
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'Indent with tabs.')
  const claude = nodeRules(dir)
  assert.match(claude, /Requirements come only from the brief/)
  assert.match(claude, /devcrew owns git/)
  assert.match(claude, /from the project's CLAUDE\.md:\s+Indent with tabs\./, 'the project\'s own rules come back in')
  assert.ok(!nodeRules(dir, { withProject: false }).includes('Indent with tabs'), 'Codex reads project files itself')
  assert.ok(nodeRules(path.join(dir, 'missing')).length > 0, 'a project with no CLAUDE.md still gets the rules')
  assert.equal(DEFAULTS.globalInstructions, 'skip')
})

test('a process timeout counts only awake time, so a machine that slept does not kill a working call', async () => {
  const { awakeTimer, runProcess } = await import('../src/harness.mjs')
  // A fake clock and interval: each tick advances the clock by what the test says.
  let t = 0
  let tick = null
  let fired = 0
  const fake = { now: () => t, setInterval: fn => { tick = fn; return 1 }, clearInterval: () => { tick = null } }
  awakeTimer(45 * 60000, () => fired++, { tickMs: 10000, ...fake })
  const step = ms => { t += ms; tick?.() }
  for (let i = 0; i < 6 * 20; i++) step(10000) // 20 minutes awake
  step(7 * 3600000) // the machine sleeps for seven hours
  assert.equal(fired, 0, 'the sleep did not count')
  for (let i = 0; i < 6 * 24; i++) step(10000) // 24 more minutes awake: 44 in all, plus one tick for the sleep
  assert.equal(fired, 0)
  for (let i = 0; i < 6; i++) step(10000)
  assert.equal(fired, 1, 'it fires once 45 awake minutes have passed')
  assert.equal(tick, null, 'and stops ticking')

  // A short real timeout still kills a stuck process.
  const r = await runProcess([process.execPath], ['-e', 'setTimeout(() => {}, 60000)'], { timeoutMs: 300 })
  assert.equal(r.timedOut, true)
})

test('a tracked cache the checks rewrite goes back to its committed bytes before the harness commits', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { execFileSync } = await import('node:child_process')
  const { tmpDir } = await import('./tmp.mjs')
  const { commitWork, isArtifact } = await import('../src/run.mjs')
  const dir = tmpDir('devcrew-artifacts')
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim()
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't'); g('config', 'core.autocrlf', 'false')
  fs.mkdirSync(path.join(dir, '__pycache__'))
  fs.writeFileSync(path.join(dir, '__pycache__', 'store.cpython-314.pyc'), 'old bytes')
  fs.writeFileSync(path.join(dir, 'store.py'), 'x = 1\n')
  g('add', '-A'); g('commit', '-q', '-m', 'seed with a tracked cache')
  assert.ok(isArtifact('__pycache__/store.cpython-314.pyc'))
  assert.ok(isArtifact('tests\__pycache__\t.cpython-314.pyc'))
  assert.ok(!isArtifact('store.py'))

  // The checks rewrote the cache; the unit changed its own file.
  fs.writeFileSync(path.join(dir, '__pycache__', 'store.cpython-314.pyc'), 'new bytes')
  fs.writeFileSync(path.join(dir, 'store.py'), 'x = 2\n')
  await commitWork(dir, 'unit work', ['store.py'])
  assert.equal(g('show', '--name-only', '--format=', 'HEAD'), 'store.py', 'only the real change is committed')
  assert.equal(fs.readFileSync(path.join(dir, '__pycache__', 'store.cpython-314.pyc'), 'utf8'), 'old bytes')

  // A unit that owns the cache (asked to remove it, say) keeps its change.
  fs.rmSync(path.join(dir, '__pycache__'), { recursive: true })
  await commitWork(dir, 'drop the cache', ['__pycache__/**'])
  assert.equal(g('ls-files', '__pycache__'), '', 'the owned removal is committed')
})
