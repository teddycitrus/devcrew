import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { projectKey } from '../src/util.mjs'
import { tmpDir } from './tmp.mjs'

// End to end on real temporary git repositories. Only the model calls are faked; the graph,
// worktrees, checks, scope, gate, merges, resume, budget, learning edge and ship run for real.

const home = tmpDir('devcrew-home')
process.env.DEVCREW_HOME = home
// Never read this machine's Codex sessions or model list.
process.env.CODEX_HOME = tmpDir('devcrew-codex-home')
// Usage limits are remembered across runs; each test starts with none.
beforeEach(() => fs.rmSync(path.join(home, 'usage.json'), { force: true }))
const { newRun, resume, ship, runs, traceSummary } = await import('../src/run.mjs')
const { unitRollbacks } = await import('../src/memory.mjs')
const { AgentError, USAGE_LIMIT } = await import('../src/harness.mjs')

const write = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
  fs.writeFileSync(path.join(dir, file), text)
}
const gitIn = dir => (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim()
const unit = (id, extra) => ({ id, goal: `build ${id}`, lens: `${id} behavior`, lane: 'contained', owns: [`src/${id}.js`], depends_on: [], checks: [{ name: id, command: `node test/${id}.test.js` }], handoff: '', ...extra })

const DOUBLE_TEST = "const assert = require('assert')\nconst { double } = require('../src/double.js')\nassert.strictEqual(double(6), 12)\nassert.strictEqual(double(-7), -14)\n"
const CLI_TEST = "const assert = require('assert')\nconst { execFileSync } = require('child_process')\nassert.strictEqual(execFileSync(process.execPath, ['src/cli.js', '6'], { encoding: 'utf8' }), '12\\n')\n"
const CLI_PLAIN = "const { double } = require('./double.js')\nprocess.stdout.write(double(Number(process.argv[2])) + '\\n')\n"
const CLI_STRICT = "const { double } = require('./double.js')\nconst n = Number(process.argv[2])\nif (!Number.isInteger(n)) { process.stderr.write('usage: cli <int>\\n'); process.exit(2) }\nprocess.stdout.write(double(n) + '\\n')\n"

// opts: brokenTest, doubleWrongTimes, strayEdit, reviewFindsOnce, crashReview, cost, gaps, limitCli,
// limitUnitReview, cliBreaksOnCorrection, doubleAlwaysWrong, reviewFindsTestGap, reviewFindsNew, limitFix,
// ownsTestConfig, missingDep, unitFixture, codexLimitFrom, proLimitFrom, hardFinding, foreignTest, missingEdge,
// slowTest, contradictoryTest, writerEditsCode, wrongDispute, writerKeeps, writerGuts, unitReviewBeyond, claudeReviewRan
function fakeAgents(calls, opts = {}) {
  const count = {}
  const n = key => (count[key] = (count[key] ?? 0) + 1)
  const prompts = {}
  const codexOut = answer => ({ answer, commands: [{ command: 'node src/cli.js 6', exitCode: 0 }], tokens: 1000 })
  // opts.maxWeek(n) gives the weekly window Max reports on its nth call, when set.
  const weekEnds = new Date(Date.now() + 864e5).toISOString()
  const claudeOut = (answer, sessionId, account) => ({
    answer, sessionId, costUsd: opts.cost ?? 0.01, claudeTokens: 1000, turns: 3,
    ...(opts.maxWeek && account === 'max' ? { windows: { seven_day: { used: opts.maxWeek(n('maxCall')), resetsAt: weekEnds } } } : {}),
  })
  return {
    prompts,
    async codex({ node, cwd, prompt }) {
      calls.push(`codex:${node}`)
      if (opts.codexLimitFrom && (count.codexDown || node === opts.codexLimitFrom)) {
        count.codexDown = 1
        throw new AgentError(`Codex hit its usage limit at ${node}: You have hit your usage limit.`, cwd, { tokens: 5, limited: true })
      }
      return this.codexWork({ node, cwd, prompt })
    },
    async codexWork({ node, cwd, prompt }) {
      prompts[node] = prompt
      if (node === 'spec') {
        return codexOut({
          title: 'Doubling CLI', main_prompt: 'A CLI that doubles an integer.', max_goal: 'Build src/double.js and src/cli.js.',
          pro_goal: 'Check the CLI doubles numbers.', definition_of_done: ['node test/double.test.js exits 0', 'node test/cli.test.js exits 0'],
          global_checks: [{ name: 'cli', command: 'node test/cli.test.js' }], assumptions: [], commit_message: 'Added doubling cli',
        })
      }
      if (node === 'split') {
        const bad = n('split') === 1
        return codexOut({
          units: opts.missingEdge && !bad ? [
            // The splitter forgot that the cli needs double: they run in parallel, the cli first.
            unit('cli', { lane: 'wide', lens: 'command line contract' }),
            unit('double', { lens: 'arithmetic' }),
            unit('migrate', { lane: 'hard', lens: 'data', owns: ['db/schema.sql'], checks: [{ name: 'm', command: 'exit 1' }] }),
          ] : [
            unit('double', { lens: 'arithmetic' }),
            unit('cli', { lane: 'wide', lens: 'command line contract', ...(opts.ownsTestConfig ? { owns: ['src/cli.js', 'requirements-test.txt'] } : opts.unitFixture ? { owns: ['src/cli.js', 'test/fixtures/input.json'] } : {}), depends_on: [{ unit: 'double', consumes: bad ? '' : 'double(n) exported from src/double.js' }] }),
            unit('migrate', { lane: 'hard', lens: 'data', owns: ['db/schema.sql'], checks: [{ name: 'm', command: 'exit 1' }] }),
          ],
          test_files: ['test/double.test.js', 'test/cli.test.js'], rationale: 'Core function, then the CLI that reads it.',
        })
      }
      if (node === 'tests') {
        // foreignTest: the double unit's test also asserts on src/cli.js, which the cli unit writes after it.
        write(cwd, 'test/double.test.js', opts.foreignTest ? `${DOUBLE_TEST}require('fs').statSync(require('path').join(__dirname, '../src/cli.js'))
` : DOUBLE_TEST)
        if (opts.ownsTestConfig) write(cwd, 'requirements-test.txt', 'none\n')
        // contradictoryTest: the cli test wants '12\n' and then asserts the same output has no newline.
        // slowTest: the cli test sleeps that long first, so it takes the same time with and without the work.
        const sleep = opts.slowTest ? `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${opts.slowTest})\n` : ''
        const contradiction = "assert.ok(!execFileSync(process.execPath, ['src/cli.js', '6'], { encoding: 'utf8' }).includes('\\n'), 'output has a newline')\n"
        write(cwd, 'test/cli.test.js', opts.brokenTest ? "const assert = require('assert'\nassert.ok(\n" : opts.missingDep ? `require('leftpad')\n${CLI_TEST}` : opts.contradictoryTest ? `${CLI_TEST}${contradiction}` : sleep + CLI_TEST)
        return codexOut({ files: ['test/double.test.js', 'test/cli.test.js'], results: [], notes: '' })
      }
      if (node === 'tests-revise') {
        prompts.revisedOn = fs.existsSync(path.join(cwd, 'src/cli.js')) ? fs.readFileSync(path.join(cwd, 'src/cli.js'), 'utf8') : null
        if (opts.writerEditsCode) write(cwd, 'src/cli.js', "process.stdout.write('12')\n")
        if (opts.writerKeeps) return codexOut({ files: [], results: [], notes: 'The request asks for 12 on 6, so the check stands.' })
        if (opts.writerGuts) {
          write(cwd, 'test/cli.test.js', "require('assert').ok(true)\n")
          return codexOut({ files: ['test/cli.test.js'], results: [], notes: 'simplified the test' })
        }
        write(cwd, 'test/cli.test.js', `${CLI_TEST}assert.throws(() => execFileSync(process.execPath, ['src/cli.js', 'abc'], { stdio: 'pipe' }), e => e.status === 2)\n`)
        return codexOut({ files: ['test/cli.test.js'], results: [], notes: 'covered bad input' })
      }
      if (node === 'tests-fix') {
        write(cwd, 'test/cli.test.js', CLI_TEST)
        write(cwd, 'test/double.test.js', DOUBLE_TEST)
        return codexOut({ files: ['test/cli.test.js'], results: [], notes: 'fixed syntax' })
      }
      if (node.startsWith('unit-review:')) {
        if (opts.limitUnitReview && n('limitReview') === 1) throw new AgentError('Codex hit its usage limit at unit-review: You have hit your usage limit.', cwd, { tokens: 10, limited: true })
        if (opts.unitReviewBeyond) return codexOut({ verdict: 'return', reason: 'an argument of 5000 digits loses precision', evidence: 'src/cli.js:2', scope: 'src/cli.js', basis: 'beyond' })
        return codexOut({ verdict: 'pass', reason: '', evidence: '', scope: '', basis: 'none' })
      }
      if (node === 'review') {
        if (opts.crashReview && n('crash') === 1) throw new Error('network down')
        if (opts.reviewFindsTestGap && n('testGap') === 1) {
          return codexOut({
            verdict: 'fix', checks: [{ command: 'node src/cli.js abc', outcome: 'exited 2, but no test covers it' }],
            findings: [{ unit: 'cli', reason: 'no check covers bad input', evidence: 'test/cli.test.js never runs node src/cli.js abc', scope: '', files: ['test/cli.test.js'] }],
            optional_polish: [], user_facing_summary: '',
          })
        }
        if (opts.cliRefusesFix && n('refuse') === 1) {
          return codexOut({
            verdict: 'fix', checks: [{ command: 'node src/cli.js abc', outcome: 'usage line is not lowercase' }],
            findings: [{ unit: 'cli', reason: 'the usage line must start with lowercase usage:', evidence: 'stderr was Usage: cli <int>', scope: 'src/cli.js', files: ['src/cli.js'] }],
            optional_polish: [], user_facing_summary: '',
          })
        }
        if (opts.hardFinding && n('hardFinding') === 1) {
          return codexOut({
            verdict: 'fix', checks: [{ command: 'sqlite3 db check', outcome: 'schema not migrated' }],
            findings: [{ unit: 'new', reason: 'the schema migration was never applied', evidence: 'db/schema.sql is unchanged', scope: 'db/schema.sql', files: ['db/schema.sql'] }],
            optional_polish: [], user_facing_summary: '',
          })
        }
        if (opts.reviewFindsNew && n('reviewNew') === 1) {
          return codexOut({
            verdict: 'fix', checks: [{ command: 'node src/cli.js', outcome: 'printed NaN' }],
            findings: [{ unit: 'new', reason: 'no argument prints NaN', evidence: 'node src/cli.js printed NaN', scope: 'src/args.js only', files: ['src/args.js'] }],
            optional_polish: [], user_facing_summary: '',
          })
        }
        if (opts.reviewBeyond) {
          n('beyond')
          return codexOut({
            verdict: 'fix', checks: [{ command: 'node src/cli.js 6', outcome: 'printed 12' }],
            findings: [{ unit: 'double', reason: `double loses precision past 2^53 (round ${count.beyond})`, evidence: 'double(2**53+1) printed 18014398509481984', scope: 'src/double.js', files: ['src/double.js'], basis: 'beyond', cites: '' }],
            optional_polish: [], user_facing_summary: 'Run node src/cli.js 6 to print 12.',
            criteria: [{ criterion: 'cli 6 prints 12', status: 'verified', how: 'node src/cli.js 6 printed 12' }],
          })
        }
        if (opts.reviewFindsOnce && n('review') === 1) {
          const findings = [{ unit: 'cli', reason: 'non-numeric input prints NaN', evidence: 'node src/cli.js abc printed NaN, expected exit 2', scope: 'src/cli.js only', files: ['src/cli.js'] }]
          if (opts.correctDoubleAlongsideCli) {
            findings.push({ unit: 'double', reason: 'name the exported function for stack traces', evidence: 'src/double.js exports an anonymous arrow', scope: 'src/double.js only', files: ['src/double.js'] })
          }
          return codexOut({
            verdict: 'fix', checks: [{ command: 'node src/cli.js abc', outcome: 'printed NaN' }],
            findings,
            optional_polish: [], user_facing_summary: '',
          })
        }
        if (opts.blockReview) {
          return codexOut({
            verdict: 'blocked', checks: [], findings: [],
            optional_polish: [], user_facing_summary: 'Review could not finish.',
          })
        }
        return codexOut({
          verdict: 'pass', checks: [{ command: 'node src/cli.js 6', outcome: 'printed 12' }], findings: [],
          optional_polish: ['add --help'], user_facing_summary: 'Run node src/cli.js 6 to print 12. Invalid input exits 2.',
          criteria: [{ criterion: 'cli 6 prints 12', status: 'verified', how: 'node src/cli.js 6 printed 12' }],
        })
      }
      if (node === 'replan') {
        return codexOut({
          units: [unit('double-v2', { lens: 'arithmetic, cut smaller', owns: ['src/double.js'], checks: [{ name: 'double', command: 'node test/double.test.js' }] })],
          test_files: [], rationale: 'The unit kept failing the same way; a smaller cut.',
        })
      }
      throw new Error(`unexpected codex node ${node}`)
    },
    async claude({ node, account, cwd, resume: session, prompt, tools, allowedTools, disallowedTools }) {
      calls.push(`${account}:${node}${session ? ':resume' : ''}`)
      if (opts.maxWeek) return this.claudeWork({ node, account, cwd, resume: session, prompt, tools, allowedTools, disallowedTools }).then(r => ({ ...r, ...claudeOut(r.answer, r.sessionId, account) }))
      return this.claudeWork({ node, account, cwd, resume: session, prompt, tools, allowedTools, disallowedTools })
    },
    async claudeWork({ node, account, cwd, resume: session, prompt, tools, allowedTools, disallowedTools }) {
      if (opts.proLimitFrom && account === 'pro' && (count.proDown || node === opts.proLimitFrom)) {
        count.proDown = 1
        throw new AgentError(`Pro failed at ${node} (exit 1): You've hit your 5-hour limit · resets 12:20pm (America/Toronto)`, cwd, { costUsd: 0, limited: true })
      }
      if (account === 'max' && /^(spec|split|tests|tests-fix|tests-revise|review|replan|unit-review:)/.test(node)) {
        prompts[`max-for-codex:${node}`] = { tools, allowedTools, disallowedTools }
        const r = await this.codexWork({ node, cwd, prompt })
        return { ...claudeOut(r.answer), ...(opts.claudeReviewRan && node === 'review' ? { commands: opts.claudeReviewRan } : {}) }
      }
      prompts[`${node}#${calls.length}`] = prompt
      if (node === 'acceptance') return claudeOut({ criteria: [{ id: 'a1', text: 'cli 6 prints 12', kind: 'requirement' }], journey: 'run it', tradeoff: 'none', gaps: opts.gaps ?? [] })
      if (node === 'scenarios') return claudeOut({ scenarios: [{ name: 'six', kind: 'happy', steps: 'node src/cli.js 6', expected: '12' }] })
      if (node === 'unit:double-v2') {
        write(cwd, 'src/double.js', 'exports.double = n => n * 2\n')
        return claudeOut({ summary: 'double v2', handoff: 'double(n) in src/double.js', check_dispute: '' }, 'sess-v2')
      }
      if (node === 'unit:double') {
        const k = n('double')
        const factor = opts.doubleAlwaysWrong ? 3 : k <= (opts.doubleWrongTimes ?? 0) ? 2 + k : 2
        const source = opts.correctDoubleAlongsideCli && k > 1
          ? `exports.double = function double(n) { return n * ${factor} }\n`
          : `exports.double = n => n * ${factor}\n`
        write(cwd, 'src/double.js', source)
        write(cwd, 'test/__pycache__/double.cpython-314.pyc', 'cache')
        return claudeOut({ summary: 'double', handoff: 'double(n) in src/double.js', check_dispute: '' }, `sess-double-${k}`)
      }
      if (node === 'unit:cli') {
        if (opts.limitCli) throw new AgentError('Max hit its usage limit at unit:cli: You have hit your usage limit.', cwd, { costUsd: 0.02, limited: true })
        const k = n('cli')
        if (opts.cliRefusesFix && k > 1) {
          return claudeOut({ summary: 'I made no changes: the fix would break test/cli.test.js, which I may not edit.', handoff: 'src/cli.js', check_dispute: 'test/cli.test.js pins the current usage line' }, `sess-cli-${k}`)
        }
        if (opts.wrongDispute && k === 1) {
          write(cwd, 'src/cli.js', "process.stdout.write('twelve\\n')\n")
          return claudeOut({ summary: 'cli', handoff: 'src/cli.js', check_dispute: 'the test should accept the word twelve' }, 'sess-cli-1')
        }
        if (opts.unitFixture) write(cwd, 'test/fixtures/input.json', '[6]\n')
        if (opts.strayEdit && k === 1) write(cwd, 'README.md', 'stray edit outside scope\n')
        if (opts.strayEdit && k === 2) fs.rmSync(path.join(cwd, 'README.md'), { force: true })
        write(cwd, 'src/cli.js', opts.cliBreaksOnCorrection && k > 1 ? 'syntax error here(\n' : opts.reviewFindsOnce && k < 3 ? CLI_PLAIN : CLI_STRICT)
        const dispute = opts.missingEdge ? 'test/cli.test.js fails because src/double.js is missing here; the double unit writes it'
          : opts.contradictoryTest ? 'test/cli.test.js wants the output 12 and a newline, then asserts the same output has no newline' : ''
        return claudeOut({ summary: 'cli', handoff: 'src/cli.js', check_dispute: dispute }, `sess-cli-${k}`)
      }
      if (node.startsWith('unit:fix-')) {
        if (opts.limitFix) throw new AgentError('Max hit its usage limit: You have hit your usage limit.', cwd, { costUsd: 0.02, limited: true })
        write(cwd, 'src/args.js', 'module.exports = a => a\n')
        return claudeOut({ summary: 'fix', handoff: '', check_dispute: '' }, 'sess-fix')
      }
      if (node === 'walkthrough') return claudeOut({ walkthrough: 'node src/cli.js 6', uncovered: [] })
      if (node === 'learn') return claudeOut({ constraints: [{ rule: 'CLIs validate input before computing', because: 'NaN finding' }] })
      throw new Error(`unexpected claude node ${node}`)
    },
  }
}

// The same scripted answers served by any provider and any account, for crews other than the default.
// Each call is recorded as { provider, account, node }; accounts in `limited` hit their limit on every call,
// and accounts in `denied` refuse a tool call on every unit, as Devin's smart mode does headless.
function anyAgents(calls, { limited = [], denied = [], ...opts } = {}) {
  const inner = fakeAgents([], opts)
  const codexLike = /^(spec|split|tests|tests-fix|tests-revise|review|replan|unit-review:)/
  const serve = provider => async a => {
    calls.push({ provider, account: a.account, node: a.node })
    if (limited.includes(a.account)) throw new AgentError(`${a.account} hit its usage limit at ${a.node}: You have hit your usage limit.`, a.cwd, { limited: true })
    if (denied.includes(a.account) && a.node.startsWith('unit:')) {
      const denials = ['Devin: rejected a tool call that requires confirmation (Bash: node test/double.test.js)']
      throw new AgentError(`${a.account} failed at ${a.node} (exit 1): ${denials[0]}`, a.cwd, { kind: 'denied', denials })
    }
    const r = codexLike.test(a.node) ? await inner.codexWork(a) : await inner.claude({ ...a, account: 'any' })
    return provider === 'codex' ? { ...r, tokens: 100 } : { answer: r.answer, sessionId: r.sessionId, costUsd: 0.01, turns: 2 }
  }
  return { prompts: inner.prompts, codex: serve('codex'), claude: serve('claude'), devin: serve('devin'), command: serve('command') }
}

const freshProject = () => tmpDir('devcrew-proj')
// A project whose config carries its own accounts and roles.
const crewProject = (accounts, roles) => {
  const project = freshProject()
  write(project, '.devcrew/config.json', JSON.stringify({ accounts, roles }))
  for (const a of [['init', '-q'], ['add', '-A'], ['commit', '-q', '-m', 'config']]) execFileSync('git', a, { cwd: project })
  return project
}
// A project whose config pauses on a Codex limit instead of falling back to Max.
const pausingProject = () => {
  const project = freshProject()
  write(project, '.devcrew/config.json', JSON.stringify({ codexFallback: 'pause' }))
  for (const a of [['init', '-q'], ['add', '-A'], ['commit', '-q', '-m', 'config']]) execFileSync('git', a, { cwd: project })
  return project
}

test('a unit held for a check that needed a parallel unit\'s work merges once that unit has', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const agents = fakeAgents(calls, { missingEdge: true })
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents })
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.match(trace, /"node":"graph:cli","status":"held","reason":"[^"]*disputes a check/)
  assert.match(trace, /"node":"recheck:cli","decision":"merge"/)
  assert.equal(state.units.double.status, 'merged')
  assert.equal(state.units.cli.status, 'merged')
  assert.match(state.units.cli.reason, /Held for a disputed check, then merged/)
  assert.equal(calls.filter(c => /unit:cli/.test(c)).length, 1, 'a disputed red check costs one attempt, not two')
  assert.ok(calls.includes('codex:unit-review:cli'), 'the wide cli unit is reviewed before it stays merged')
  assert.ok(!calls.some(c => /unit:fix-/.test(c)), 'no fix unit rebuilds the held work')
  assert.equal(state.review, 'pass')
  assert.match(gitIn(project)('show', `${state.branch}:src/cli.js`), /usage: cli <int>/)
})

test('a check that contradicts itself goes from the disputing builder to the test writer, and the held work then merges', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const agents = fakeAgents(calls, { contradictoryTest: true, writerEditsCode: true })
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents })
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.match(trace, /"node":"graph:cli","status":"held","reason":"[^"]*disputes a check/)
  assert.match(trace, /"node":"tests-dispute","units":\["cli"\],"changed":true/)
  assert.match(agents.prompts['tests-revise'], /unit cli \(build cli\)[\s\S]*dispute: test\/cli\.test\.js wants the output 12 and a newline/)
  assert.match(agents.prompts['tests-revise'], /Never weaken a check the request supports/)
  assert.match(agents.prompts.revisedOn, /usage: cli <int>/, 'the test writer rules with the disputed code in front of it')
  assert.match(agents.prompts['tests-revise'], /with the work of cli merged in/)
  assert.match(gitIn(project)('show', `${state.branch}:src/cli.js`), /usage: cli <int>/, 'its edit to the code is dropped')
  assert.ok(!fs.existsSync(path.join(home, 'runs', state.runId, 'wt', '_ruling')))
  assert.equal(state.units.cli.status, 'merged')
  assert.match(state.units.cli.reason, /Held for a disputed check, then merged/)
  assert.ok(!calls.some(c => /unit:fix-/.test(c)), 'no fix unit rebuilds the held work')
  assert.equal(state.review, 'pass')
  assert.doesNotMatch(gitIn(project)('show', `${state.branch}:test/cli.test.js`), /output has a newline/)
  assert.equal(calls.filter(c => /unit:cli/.test(c)).length, 1, 'the builder is not asked to try a broken check twice')
  assert.match(agents.prompts.review, /Test files changed after work started[\s\S]*test\/cli\.test\.js/, 'the reviewer is told which checks moved')
  assert.match(fs.readFileSync(path.join(home, 'runs', state.runId, 'report.md'), 'utf8'), /## Checks changed after work started\s+- test\/cli\.test\.js \(cli disputed a check/)
})

test('a dispute the test writer rejects goes back to the builder with the ruling, and the unit must then pass', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const agents = fakeAgents(calls, { wrongDispute: true, writerKeeps: true })
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents })
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.match(trace, /"node":"tests-dispute","units":\["cli"\],"changed":false,"kept":true/)
  const second = Object.entries(agents.prompts).filter(([k]) => k.startsWith('unit:cli#')).at(-1)[1]
  assert.match(second, /the checks stand as they are/)
  assert.match(second, /The request asks for 12 on 6, so the check stands/)
  assert.equal(state.units.cli.status, 'merged')
  assert.equal(state.units.cli.attempts, 2)
  assert.match(agents.prompts.revisedOn, /twelve/)
  assert.equal(state.checkRevisions, undefined, 'no check changed')
  assert.equal(state.review, 'pass')
})

test('a revision that leaves a check passing with none of the work done is undone, and the unit waits for a person', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const agents = fakeAgents(calls, { contradictoryTest: true, writerGuts: true })
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents })
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.match(trace, /"node":"revision-undone","at":"05-tests-dispute","passes":\["node test\/cli\.test\.js"\]/)
  assert.equal(state.units.cli.status, 'held')
  assert.match(state.units.cli.reason, /revision was undone: node test\/cli\.test\.js would have passed with none of the work done/)
  assert.match(gitIn(project)('show', `${state.branch}:test/cli.test.js`), /execFileSync/, 'the original check is back')
  assert.equal(state.checkRevisions, undefined)
})

test('a check that is slow with and without the work gets one longer run, and the builder is not blamed for the limit', { timeout: 300000 }, async () => {
  const project = freshProject()
  // 6 seconds per check, and a cli test that takes 9.
  write(project, '.devcrew/config.json', JSON.stringify({ timeoutMinutes: { check: 0.1 } }))
  for (const a of [['init', '-q'], ['add', '-A'], ['commit', '-q', '-m', 'config']]) execFileSync('git', a, { cwd: project })
  const calls = []
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents(calls, { slowTest: 9000 }) })
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.match(trace, /"node":"check-limit","command":"node test\/cli\.test\.js","ms":\d+,"finished":true/)
  assert.equal(trace.match(/"node":"check-limit"/g).length, 1, 'the longer limit is kept, not found again each time')
  assert.equal(state.units.cli.status, 'merged')
  assert.equal(state.units.cli.attempts, 1)
  assert.equal(state.review, 'pass')
})

test('a unit review that returns work over input nobody asked about is a pass with a note', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents(calls, { unitReviewBeyond: true }) })
  assert.equal(state.units.cli.status, 'merged')
  assert.equal(state.units.cli.attempts, 1)
  assert.match(fs.readFileSync(path.join(home, 'runs', state.runId, 'report.md'), 'utf8'), /## Optional polish[\s\S]*cli: an argument of 5000 digits loses precision \(beyond the request\)/)
})

test('a Claude reviewer that passes the build without running a command is not evidence', { timeout: 300000 }, async () => {
  const roster = [[{ id: 'max', provider: 'claude', plan: 'max' }], { architect: ['max'], tester: ['max'], reviewer: ['max'], builder: ['max'], outsider: ['max'], learner: ['max'] }]
  const ran = async commands => (await newRun({ project: crewProject(...roster), brief: 'Build a doubling CLI', agents: fakeAgents([], { claudeReviewRan: commands }) })).review
  assert.deepEqual(await Promise.all([ran([]), ran([{ command: 'node src/cli.js 6', exitCode: 0 }])]), ['blocked', 'pass'])
})

test('a unit test that needs a file a later unit writes goes back to the test writer before work starts', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const agents = fakeAgents(calls, { foreignTest: true })
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents })
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.match(trace, /test\/double\.test\.js, which unit double's check runs, needs src\/cli\.js/)
  assert.match(agents.prompts['tests-fix'], /needs src\/cli\.js, a file that does not exist yet and that unit cli writes/)
  assert.ok(calls.indexOf('codex:tests-fix') > calls.indexOf('codex:tests'))
  assert.ok(calls.indexOf('codex:tests-fix') < calls.indexOf('max:unit:double'))
  assert.equal(state.units.double.status, 'merged')
  assert.equal(state.units.double.attempts, 1, 'no attempt was spent on a check the unit could not pass')
  assert.equal(state.units.cli.status, 'merged')
})

test('full run: wrong-reason checks, a gap question, returns, compaction, gates, learning, ship and rollback', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const asked = []
  const agents = fakeAgents(calls, { brokenTest: true, doubleWrongTimes: 2, strayEdit: true, reviewFindsOnce: true, gaps: ['What should negative input do?'] })
  const ask = async q => { asked.push(q); return q.startsWith('Answer') ? 'negatives double too' : 'n' }
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents, interactive: true, ask })

  assert.equal(state.status, 'awaiting-approval', 'the run waits for the one human approval')
  assert.equal(state.review, 'pass')
  assert.equal(asked.length, 2, 'asked once about gaps and once about shipping')
  assert.equal(state.gapAnswer, 'negatives double too')
  assert.match(agents.prompts.split, /\[answered by you\] negatives double too/)
  // b: the broken check went back to the test writer before any worker started.
  assert.ok(calls.indexOf('codex:tests-fix') > calls.indexOf('codex:tests'))
  assert.ok(calls.indexOf('codex:tests-fix') < calls.indexOf('max:unit:double'))
  // Loop and compaction: two returns, then a fresh session with a compact brief.
  assert.equal(state.units.double.status, 'merged')
  assert.equal(state.units.double.attempts, 3)
  assert.deepEqual(calls.filter(c => c.startsWith('max:unit:double')), ['max:unit:double', 'max:unit:double:resume', 'max:unit:double'])
  // Scope, wide gate, correction edge to one unit.
  assert.equal(state.units.cli.status, 'merged')
  assert.ok(calls.includes('codex:unit-review:cli'))
  assert.equal(state.units.migrate.status, 'held', 'the hard lane never opens')
  assert.equal(calls.filter(c => c === 'codex:split').length, 2, 'the validator sent the first plan back')
  assert.ok(state.units.double.costUsd > 0 && state.units.double.turns > 0, 'turns and cost per unit are recorded')

  const summary = traceSummary(state.runId)
  assert.match(summary, /Context compactions: [1-9]/)
  assert.match(summary, /double #3: merge/)
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.match(trace, /diff changed files this unit does not own/)
  assert.match(trace, /"repeatedFailures"/)

  const shipped = await ship(state.runId)
  assert.equal(shipped.status, 'shipped')
  const git = gitIn(project)
  assert.equal(git('log', '-1', '--format=%s'), 'added double, cli, left migrate unshipped', 'the message names only what shipped')
  assert.match(fs.readFileSync(path.join(project, '.devcrew', 'constraints.md'), 'utf8'), /CLIs validate input/)
  assert.equal(execFileSync(process.execPath, ['src/cli.js', '21'], { cwd: project, encoding: 'utf8' }), '42\n')
  assert.ok(!fs.existsSync(path.join(project, 'README.md')), 'the out-of-scope edit never shipped')
  assert.equal(git('ls-files', '*.pyc'), '', 'interpreter caches are never committed')
  assert.equal(git('branch', '--list', 'devcrew/*'), '', 'ship cleans up branches')

  // d: rollback history per unit, from real git.
  let stats = await unitRollbacks(project)
  assert.deepEqual(stats.map(s => [s.unit, s.rolledBack]).sort(), [['cli', false], ['double', false]])
  git('rm', '-q', 'src/cli.js')
  git('commit', '-q', '-m', 'removed cli')
  stats = await unitRollbacks(project)
  assert.deepEqual(stats.map(s => [s.unit, s.rolledBack]).sort(), [['cli', true], ['double', false]], 'only the undone unit counts as rolled back')
})

test('a: a crashed run resumes from its last completed node', { timeout: 300000 }, async () => {
  const project = freshProject()
  const first = []
  await assert.rejects(newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents(first, { crashReview: true }), interactive: false }), /network down/)
  const crashed = runs().find(r => r.project === project)
  assert.equal(crashed.status, 'failed')
  assert.equal(crashed.units.double.status, 'merged')

  const second = []
  const state = await resume(crashed.runId, { agents: fakeAgents(second), interactive: false })
  assert.equal(state.status, 'awaiting-approval')
  assert.equal(state.review, 'pass')
  for (const paid of ['codex:spec', 'codex:split', 'codex:tests', 'pro:acceptance', 'pro:scenarios']) {
    assert.ok(!second.includes(paid), `${paid} came back from its saved output`)
  }
  assert.ok(!second.some(c => c.startsWith('max:unit:')), 'merged units are not rebuilt')
  assert.ok(second.includes('codex:review'))
  assert.match(traceSummary(state.runId), /reused from cache/)
})

test('e: the run budget stops new work and reports what was skipped', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents(calls, { cost: 0.03 }), interactive: false, budget: { claudeUsd: 0.05 } })
  assert.equal(state.status, 'awaiting-approval')
  assert.equal(state.units.double.status, 'skipped')
  assert.equal(state.units.cli.status, 'blocked', 'its dependency never started')
  assert.ok(!calls.some(c => c.startsWith('max:unit:')), 'no unit started after the cap')
  assert.ok(!calls.includes('codex:review'), 'the integration review was skipped')
  assert.ok(state.skipped.some(s => /budget reached/.test(s)))
  const report = fs.readFileSync(path.join(home, 'runs', state.runId, 'report.md'), 'utf8')
  assert.match(report, /## Skipped[\s\S]*cap/)

  // A larger budget reopens what the old one skipped, reusing every finished node.
  const later = []
  const done = await resume(state.runId, { agents: fakeAgents(later, { cost: 0.03 }), interactive: false, budget: { claudeUsd: 5 } })
  assert.equal(done.status, 'awaiting-approval')
  assert.equal(done.units.double.status, 'merged')
  assert.equal(done.units.cli.status, 'merged')
  assert.equal(done.review, 'pass')
  assert.deepEqual(done.skipped, [])
  for (const paid of ['codex:spec', 'codex:split', 'codex:tests']) assert.ok(!later.includes(paid), `${paid} came from cache`)
})

test('a usage budget takes an account out of the run once it crosses the line, and the report shows spend and window rise', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  // Max reports 62 percent of its week after its first call and rises 12 points a call.
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents(calls, { maxWeek: k => 0.5 + 0.12 * k }), interactive: false, budget: { usagePoints: 10 } })
  const maxCalls = calls.filter(c => c.startsWith('max:'))
  assert.deepEqual(maxCalls, ['max:unit:double', 'max:unit:cli'], 'both units ran; the second took Max 12 points past its start')
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.match(trace, /"node":"max-budget".*over the 10-point budget/)
  assert.match(trace, /"event":"usage","node":"[^"]+","account":"max","costUsd":0.01,"tokens":0,"claudeTokens":1000/)
  assert.equal(state.windowsAtStart.max.seven_day.used, 0.62, 'the first report is the baseline when nothing earlier is known')
  const report = fs.readFileSync(path.join(home, 'runs', state.runId, 'report.md'), 'utf8')
  assert.match(report, /Estimated spend in all: \$[\d.]+ \(Codex tokens at \$1\.5 per million\)\. Tokens in all: \d+ \(\d+ Claude, cached input included\)\./)
  assert.match(report, /## Spend\n\nBudget: Claude \$25, 4000000 Codex tokens, 10 points of a usage window per account\./)
  assert.match(report, /\| Max \| week 62% \| week 74% \| week 12 points \|/)
  assert.match(report, /\| Max \| claude \|[^\n]*reached its usage budget \|/)
})

test('a: a dead run shows as interrupted, and a live one cannot be resumed twice', async () => {
  const dir = path.join(home, 'runs')
  const put = (id, pid) => {
    fs.mkdirSync(path.join(dir, id), { recursive: true })
    fs.writeFileSync(path.join(dir, id, 'state.json'), JSON.stringify({ runId: id, status: 'running', pid, started: `9999-${id}`, project: 'x' }))
  }
  put('zz-dead', 2147483000)
  put('zz-live', process.ppid)
  const listed = Object.fromEntries(runs(50).map(r => [r.runId, r.status]))
  assert.equal(listed['zz-dead'], 'interrupted')
  assert.equal(listed['zz-live'], 'running')
  await assert.rejects(resume('zz-live', { agents: fakeAgents([]), interactive: false }), /still running in process/)
})

test('a usage limit pauses the run, and resume finishes it', { timeout: 300000 }, async () => {
  for (const msg of [
    "You've hit your usage limit. Upgrade to Pro or try again at 6:01 AM.",
    'Claude AI usage limit reached|1764240000',
    'Rate limit exceeded',
    "You've hit your 5-hour limit · resets 12:20pm (America/Toronto)",
    "You've hit your weekly Opus limit",
  ]) assert.match(msg, USAGE_LIMIT, msg)
  assert.doesNotMatch('AssertionError: expected 12, got 18', USAGE_LIMIT)

  const project = freshProject()
  const first = []
  await assert.rejects(newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents(first, { limitCli: true }), interactive: false }), /paused/)
  const paused = runs().find(r => r.project === project)
  assert.equal(paused.status, 'failed')
  assert.equal(paused.units.double.status, 'merged')
  assert.equal(paused.units.cli.status, 'paused', 'paused, not failed or held')
  assert.ok(!first.includes('codex:review'), 'nothing new started after the limit')

  const second = []
  const done = await resume(paused.runId, { agents: fakeAgents(second), interactive: false })
  assert.equal(done.status, 'awaiting-approval')
  assert.equal(done.units.cli.status, 'merged')
  assert.ok(!second.some(c => c.startsWith('max:unit:double')), 'merged work is kept')
})

test('a limit during a unit review resumes by judging the finished attempt, not by calling Max again', { timeout: 300000 }, async () => {
  const project = pausingProject()
  await assert.rejects(newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents([], { limitUnitReview: true }), interactive: false }), /paused/)
  const paused = runs().find(r => r.project === project)
  assert.equal(paused.units.cli.status, 'paused')
  assert.ok(paused.unitStates.cli.pendingGate, 'the finished attempt is saved')
  const second = []
  const done = await resume(paused.runId, { agents: fakeAgents(second), interactive: false })
  assert.equal(done.units.cli.status, 'merged')
  assert.ok(!second.some(c => c.startsWith('max:unit:cli')), 'Max was not paid again for finished work')
  assert.ok(second.includes('codex:unit-review:cli'), 'only the review reran')
})

test('a failed integration correction leaves the unit merged and flagged, since its code ships', { timeout: 300000 }, async () => {
  const project = freshProject()
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents([], { reviewFindsOnce: true, cliBreaksOnCorrection: true }), interactive: false })
  assert.equal(state.units.cli.status, 'merged')
  assert.equal(state.units.cli.correction, 'failed')
  assert.match(state.units.cli.reason, /integration correction failed/)
})

for (const [answer, verdict, correctionFailed] of [
  ['y', 'fix', true],
  ['yes', 'blocked', false],
  ['y', 'pass', true],
  ['n', 'fix', true],
]) {
  test(`interactive ship on ${answer} with ${verdict} review and ${correctionFailed ? 'failed' : 'no failed'} correction`, { timeout: 300000 }, async t => {
    const project = freshProject()
    const git = gitIn(project)
    const historyFile = path.join(home, 'projects', projectKey(project), 'history.jsonl')
    const history = () => fs.existsSync(historyFile) ? fs.readFileSync(historyFile, 'utf8') : undefined
    const agents = fakeAgents([], {
      blockReview: verdict === 'blocked',
      reviewFindsOnce: correctionFailed,
      cliBreaksOnCorrection: correctionFailed,
      // The successful correction starts a second review while the failed one remains flagged.
      correctDoubleAlongsideCli: verdict === 'pass',
    })
    let output = ''
    let atPrompt
    const writeStdout = process.stdout.write.bind(process.stdout)
    const stdout = t.mock.method(process.stdout, 'write', (chunk, ...args) => {
      if (typeof chunk === 'string') output += chunk
      return writeStdout(chunk, ...args)
    })
    const ask = async question => {
      assert.match(question, /^Ship .*\[y\/N\]/i)
      assert.equal(atPrompt, undefined)
      const pending = runs().find(run => run.project === project && run.status === 'awaiting-approval')
      assert.ok(pending, 'the run is saved before asking for approval')
      const stateFile = path.join(home, 'runs', pending.runId, 'state.json')
      atPrompt = {
        output, head: git('rev-parse', 'HEAD'), refs: git('show-ref'),
        worktrees: git('worktree', 'list', '--porcelain'), saved: fs.readFileSync(stateFile, 'utf8'),
        history: history(),
      }
      return answer
    }
    let state
    try {
      state = await newRun({ project, brief: 'Build a doubling CLI', agents, interactive: true, ask })
    } finally {
      stdout.mock.restore()
    }

    assert.ok(atPrompt, 'the run asked for shipping approval')
    assert.equal(state.review, verdict)
    if (verdict !== 'pass') assert.match(atPrompt.output, new RegExp(`Warning:[^\\r\\n]*\\b${verdict}\\b`, 'i'))
    if (correctionFailed) {
      assert.equal(state.units.cli.correction, 'failed')
      assert.match(atPrompt.output, /Needs you:[^\r\n]*\bcli\b[^\r\n]*correction failed/i)
    }
    if (answer !== 'n') {
      assert.equal(state.status, 'shipped')
      assert.equal(git('rev-parse', 'HEAD^'), atPrompt.head)
      assert.ok(fs.existsSync(path.join(project, 'src', 'cli.js')))
      return
    }

    const stateFile = path.join(home, 'runs', state.runId, 'state.json')
    const saved = fs.readFileSync(stateFile, 'utf8')
    assert.equal(state.status, 'awaiting-approval')
    assert.equal(saved, atPrompt.saved)
    assert.equal(history(), atPrompt.history)
    assert.equal(git('rev-parse', 'HEAD'), atPrompt.head)
    assert.equal(git('show-ref'), atPrompt.refs)
    assert.equal(git('worktree', 'list', '--porcelain'), atPrompt.worktrees)
    assert.equal(git('status', '--porcelain'), '')
    const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
    const retry = spawnSync(process.execPath, [cli, 'ship', state.runId], { cwd: project, encoding: 'utf8', timeout: 30000 })
    assert.ifError(retry.error)
    const refusal = retry.stdout + retry.stderr
    assert.ok(Number.isInteger(retry.status) && retry.status !== 0, refusal)
    assert.ok(refusal.split(/[^\w-]+/).includes(state.review), refusal)
    assert.match(refusal, /\bcli\b/)
    assert.ok(refusal.includes(`devcrew ship ${state.runId} --force`), refusal)
    assert.equal(fs.readFileSync(stateFile, 'utf8'), saved)
    assert.equal(git('rev-parse', 'HEAD'), atPrompt.head)
    assert.equal(git('show-ref'), atPrompt.refs)
  })
}

test('a unit that fails the same way twice is replanned, and its dependents wait on the replacement', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents(calls, { doubleAlwaysWrong: true }), interactive: false })
  assert.equal(calls.filter(c => c.startsWith('max:unit:double') && !c.includes('v2')).length, 2, 'stopped after the repeated failure, not after 3')
  assert.ok(calls.includes('codex:replan'))
  assert.equal(state.units.double.status, 'replaced')
  assert.equal(state.units['double-v2'].status, 'merged')
  assert.equal(state.units.cli.status, 'merged', 'cli was rewired to wait on double-v2')
  assert.ok(calls.indexOf('max:unit:double-v2') < calls.indexOf('max:unit:cli'))
  assert.ok(state.learn.replans.some(r => /double was replaced by double-v2/.test(r)), 'the replan feeds the learning edge')
})

test('a finding about the checks goes back to the test writer, not to a worker that may not change tests', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const agents = fakeAgents(calls, { reviewFindsTestGap: true })
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents, interactive: false })
  assert.equal(state.review, 'pass')
  assert.ok(calls.includes('codex:tests-revise'))
  assert.ok(!calls.some(c => /max:unit:(fix-|cli:resume)/.test(c)), 'no worker was asked to change a protected test')
  assert.ok(!state.known.some(k => k.id.startsWith('fix-')))
  const test = execFileSync('git', ['show', `${state.branch}:test/cli.test.js`], { cwd: project, encoding: 'utf8' })
  assert.match(test, /'abc'/, 'the revised check is on the integration branch')
  const report = fs.readFileSync(path.join(home, 'runs', state.runId, 'report.md'), 'utf8')
  assert.match(report, /\| verified \| cli 6 prints 12 \| node src\/cli\.js 6 printed 12 \|/)
  const walk = Object.entries(agents.prompts).find(([k]) => k.startsWith('walkthrough#'))[1]
  assert.match(walk, /\[verified\] cli 6 prints 12: node src\/cli\.js 6 printed 12/, 'Pro judges coverage against per-criterion evidence')
})

test('a review finding beyond the request becomes optional polish, so no fix round reopens correct work', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents(calls, { reviewBeyond: true }), interactive: false })
  assert.equal(state.review, 'pass')
  assert.equal(calls.filter(c => c === 'codex:review').length, 1, 'one review round')
  assert.ok(!calls.some(c => /:unit:(fix-|double:resume|cli:resume)/.test(c)), 'nothing was sent back')
  const report = fs.readFileSync(path.join(home, 'runs', state.runId, 'report.md'), 'utf8')
  assert.match(report, /## Optional polish[\s\S]*double loses precision past 2\^53 \(round 1\) \(beyond the request\)/)
  assert.match(fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8'), /"node":"review-scope-1"/)
})

test('a fix unit reopened by resume is dropped when the integration review runs again', { timeout: 300000 }, async () => {
  const project = freshProject()
  await assert.rejects(newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents([], { reviewFindsNew: true, limitFix: true }), interactive: false }), /paused/)
  const paused = runs().find(r => r.project === project)
  assert.equal(paused.units['fix-1-1'].status, 'paused')
  const done = await resume(paused.runId, { agents: fakeAgents([]), interactive: false })
  assert.equal(done.review, 'pass')
  assert.ok(!done.known.some(k => k.id === 'fix-1-1'), 'the stale fix unit is gone')
  const report = fs.readFileSync(path.join(home, 'runs', done.runId, 'report.md'), 'utf8')
  assert.doesNotMatch(report, /fix-1-1/)
})

test('a file the test writer wrote leaves the owning unit, so its brief never contradicts itself', { timeout: 300000 }, async () => {
  const project = freshProject()
  const agents = fakeAgents([], { ownsTestConfig: true })
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents, interactive: false })
  assert.equal(state.units.cli.status, 'merged')
  assert.deepEqual(state.known.find(k => k.id === 'cli').owns, ['src/cli.js'])
  assert.ok(state.protectedFiles.includes('requirements-test.txt'))
  const brief = Object.entries(agents.prompts).find(([k]) => k.startsWith('unit:cli#'))[1]
  assert.doesNotMatch(brief.split(/must not change/i)[0], /requirements-test\.txt/, 'not listed as a file it may change')
})

test('a missing package is asked about once, rechecked, then replaced and recorded as an assumption', { timeout: 300000 }, async () => {
  const project = freshProject()
  const calls = []
  const asked = []
  const ask = async q => { asked.push(q); return '' }
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents(calls, { missingDep: true }), interactive: true, ask })
  assert.equal(asked.filter(q => /packages that are not installed: leftpad/.test(q)).length, 1, 'asked once')
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.ok(trace.split('\n').filter(l => l.includes('"node":"precheck-1"')).length >= 2, 'Enter rechecks without spending a test repair')
  assert.ok(calls.includes('codex:tests-fix'), 'still missing after the recheck, so the test writer replaced it')
  assert.equal(state.units.cli.status, 'merged')

  const quiet = await newRun({ project: freshProject(), brief: 'Build a doubling CLI', agents: fakeAgents([], { missingDep: true }), interactive: false })
  assert.ok(quiet.assumptions.some(a => /avoid them: leftpad/.test(a)))
})

test('a test fixture a unit wrote stays that unit\'s file after the test writer revises the checks', { timeout: 300000 }, async () => {
  const state = await newRun({ project: freshProject(), brief: 'Build a doubling CLI', agents: fakeAgents([], { reviewFindsTestGap: true, unitFixture: true }), interactive: false })
  assert.equal(state.review, 'pass')
  assert.ok(!state.protectedFiles.includes('test/fixtures/input.json'), 'only the test writer\'s commits are protected')
  assert.ok(state.known.find(k => k.id === 'cli').owns.includes('test/fixtures/input.json'))
  assert.deepEqual(state.testWriterFiles.sort(), ['test/cli.test.js', 'test/double.test.js'])
})

test('when Codex hits its limit, Max runs the rest of Codex\'s nodes and the run still finishes', { timeout: 300000 }, async () => {
  const calls = []
  const agents = fakeAgents(calls, { codexLimitFrom: 'tests' })
  const state = await newRun({ project: freshProject(), brief: 'Build a doubling CLI', agents, interactive: false })
  assert.equal(state.status, 'awaiting-approval')
  assert.equal(state.review, 'pass', 'Max\'s pass counts because the harness checks are green')
  assert.equal(state.units.cli.status, 'merged')
  const afterLimit = calls.slice(calls.indexOf('codex:tests') + 1)
  assert.ok(!afterLimit.some(c => c.startsWith('codex:')), 'Codex is not called again once it is down')
  for (const n of ['max:tests', 'max:unit-review:cli', 'max:review']) assert.ok(calls.includes(n), n)
  assert.equal(agents.prompts['max-for-codex:split'], undefined, 'split ran on Codex before the limit')
  assert.ok(agents.prompts['max-for-codex:tests'].allowedTools.includes('Bash(node:*)'), 'writing nodes get the checks\' allow rules')
  assert.match(fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8'), /"node":"codex-fallback"/)

  // With codexFallback "pause", the same limit pauses the run instead.
  const project = pausingProject()
  await assert.rejects(newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents([], { codexLimitFrom: 'tests' }), interactive: false }), /paused|usage limit/)
})

test('when Pro hits its limit, Max runs Pro\'s nodes and the walkthrough is still written', { timeout: 300000 }, async () => {
  const calls = []
  const state = await newRun({ project: freshProject(), brief: 'Build a doubling CLI', agents: fakeAgents(calls, { proLimitFrom: 'scenarios' }), interactive: false })
  assert.equal(state.status, 'awaiting-approval')
  assert.ok(calls.includes('pro:acceptance') && calls.includes('max:scenarios') && calls.includes('max:walkthrough'))
  assert.ok(!calls.includes('pro:walkthrough'), 'Pro is not called again once it is down')
  const report = fs.readFileSync(path.join(home, 'runs', state.runId, 'report.md'), 'utf8')
  assert.doesNotMatch(report, /Pro was unavailable/)
})

test('a finding that needs a hard-lane unit\'s files is never turned into a fix unit', { timeout: 300000 }, async () => {
  const calls = []
  const state = await newRun({ project: freshProject(), brief: 'Build a doubling CLI', agents: fakeAgents(calls, { hardFinding: true }), interactive: false })
  assert.equal(state.units.migrate.status, 'held')
  assert.ok(!state.known.some(k => k.id.startsWith('fix-')), 'no correction may do hard-lane work')
  assert.ok(!calls.some(c => c.startsWith('max:unit:fix-')))
  assert.ok(state.hardWaits.some(w => /needs migrate, a hard-lane unit only you can run/.test(w)))
  const report = fs.readFileSync(path.join(home, 'runs', state.runId, 'report.md'), 'utf8')
  assert.match(report, /## Waiting on hard-lane work\s+- the schema migration was never applied/)
})

test('a correction the worker refuses because a test pins the old behavior goes to the test writer', { timeout: 300000 }, async () => {
  const calls = []
  const agents = fakeAgents(calls, { cliRefusesFix: true })
  const state = await newRun({ project: freshProject(), brief: 'Build a doubling CLI', agents, interactive: false })
  const cliCalls = calls.map((c, i) => [c, i]).filter(([c]) => c.startsWith('max:unit:cli'))
  assert.equal(cliCalls.length, 2, 'the unit is returned once, not again after it changed nothing')
  const revise = calls.indexOf('codex:tests-revise')
  assert.ok(revise > cliCalls[1][1], 'the finding went to the test writer after the worker refused')
  assert.match(agents.prompts['tests-revise'], /made no change and said: test\/cli\.test\.js pins the current usage line/)
  assert.match(state.units.cli.reason, /changed nothing for its integration finding, which went to the test writer/)
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.match(trace, /05-tests-dispute-1/)
})

test('ten accounts of four providers share one run: roles by strength and plan, limits fall through, reviews stay independent', { timeout: 300000 }, async () => {
  const project = freshProject()
  const accounts = [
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
  write(project, '.devcrew/config.json', JSON.stringify({ accounts }))
  for (const a of [['init', '-q'], ['add', '-A'], ['commit', '-q', '-m', 'config']]) execFileSync('git', a, { cwd: project })
  const calls = []
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: anyAgents(calls, { limited: ['codex-2'], reviewFindsOnce: true }), interactive: false })
  assert.equal(state.status, 'awaiting-approval')
  assert.equal(state.review, 'pass')
  const by = node => calls.filter(c => c.node === node).map(c => c.account)
  assert.deepEqual(by('spec'), ['codex-2', 'max-2'], 'the strongest architect hit its limit; the next one took over')
  assert.ok(!calls.slice(1).some(c => c.account === 'codex-2'), 'a down account is not called again')
  assert.equal(by('acceptance')[0], 'free', 'outsider work goes to the smallest plan')
  assert.deepEqual([...new Set([...by('tests'), ...by('review')])], ['codex'], 'tests and review go to the Codex account still up, away from the Claude builders')
  const builders = new Set(Object.values(state.unitStates).map(s => s.account).filter(Boolean))
  assert.ok([...builders].every(id => accounts.find(a => a.id === id).provider !== 'command'), 'weak builders stay out of the pool')
  const builtWith = new Set([...builders].map(id => accounts.find(a => a.id === id).provider))
  for (const c of calls.filter(x => x.node === 'review' || x.node.startsWith('unit-review:'))) {
    assert.ok(!builtWith.has(c.provider), `review on ${c.account} is independent of the builders`)
  }
  assert.ok(calls.filter(c => c.node === 'unit:cli').length >= 2, 'the correction went back to the unit')
  const cliAccounts = new Set(calls.filter(c => c.node === 'unit:cli').map(c => c.account))
  assert.equal(cliAccounts.size, 1, 'a unit stays on the account that started it')
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8')
  assert.match(trace, /"node":"codex-2-fallback"/)
  const report = fs.readFileSync(path.join(home, 'runs', state.runId, 'report.md'), 'utf8')
  assert.match(report, /\| Unit \| Lane \| Status \| Built by \|/)
  assert.match(report, /## Crew[\s\S]*\| Codex \(codex-2\) \| codex \| [^|]*\| 1 \|[^\n]*hit its usage limit/)
  assert.match(report, /\| Claude \(max-2\) \| claude \| fable, opus \|/, 'a top Claude plan runs its most capable model on judgment work and its main model on building')
  assert.match(report, /\| Claude \(free\) \| claude \| sonnet \|/, 'light work runs on the everyday model')
})

test('a builder that refuses a tool call hands the unit to the next builder, and the run finishes', { timeout: 300000 }, async () => {
  const accounts = [
    { id: 'codex', provider: 'codex', plan: 'plus' },
    { id: 'max', provider: 'claude', plan: 'max' },
    { id: 'devin', provider: 'devin', plan: 'max', weight: 3 },
  ]
  const project = crewProject(accounts, { builder: ['devin', 'max'] })
  const calls = []
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: anyAgents(calls, { denied: ['devin'] }), interactive: false })
  assert.equal(state.status, 'awaiting-approval')
  assert.equal(state.units.double.status, 'merged')
  assert.equal(state.units.cli.status, 'merged')
  const by = node => calls.filter(c => c.node === node).map(c => c.account)
  assert.deepEqual(by('unit:double'), ['devin', 'max'], 'the refusal moved the unit to the next builder')
  assert.equal(by('unit:cli')[0], 'max', 'Devin goes last for units for the rest of the run')
  assert.equal(state.unitStates.double.account, 'max')
  const trace = fs.readFileSync(path.join(home, 'runs', state.runId, 'trace.jsonl'), 'utf8').trim().split(/\r?\n/).map(l => JSON.parse(l))
  const fell = trace.find(e => e.node === 'devin-fallback')
  assert.equal(fell.at, 'unit:double')
  assert.equal(fell.to, 'max')
  assert.match(fell.reason, /rejected a tool call that requires confirmation/)
  const usageFile = path.join(home, 'usage.json')
  const usage = fs.existsSync(usageFile) ? JSON.parse(fs.readFileSync(usageFile, 'utf8')) : {}
  assert.equal(usage.devin, undefined, 'a refusal is not remembered as a limit')
})

test('tester and reviewer lists are whitelists: with Codex down, Max tests and reviews, never Devin', { timeout: 300000 }, async () => {
  const accounts = [
    { id: 'codex', provider: 'codex', plan: 'plus' },
    { id: 'max', provider: 'claude', plan: 'max' },
    { id: 'devin', provider: 'devin', plan: 'max' },
  ]
  const project = crewProject(accounts, { tester: ['codex', 'max'], reviewer: ['codex', 'max'], builder: ['max'] })
  const calls = []
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: anyAgents(calls, { limited: ['codex'] }), interactive: false })
  assert.equal(state.status, 'awaiting-approval')
  const judged = calls.filter(c => /^(tests|review|unit-review:)/.test(c.node))
  assert.ok(judged.length, 'tests and reviews ran')
  assert.ok(!judged.some(c => c.account === 'devin'), `no test or review on Devin: ${judged.map(c => `${c.node}@${c.account}`)}`)
  assert.deepEqual(calls.filter(c => c.node === 'tests').map(c => c.account), ['codex', 'max'])
})

test('a run started with --use max calls only Max, and saves the choice for resume', { timeout: 300000 }, async () => {
  const calls = []
  const state = await newRun({ project: freshProject(), brief: 'Build a doubling CLI', agents: fakeAgents(calls), interactive: false, use: ['max'] })
  assert.equal(state.status, 'awaiting-approval')
  assert.deepEqual(state.use, ['max'])
  assert.ok(calls.length && calls.every(c => c.startsWith('max:')), `only Max was called: ${calls.filter(c => !c.startsWith('max:')).join(', ')}`)
  assert.match(fs.readFileSync(path.join(home, 'runs', state.runId, 'state.json'), 'utf8'), /"use": \[\s*"max"\s*\]/)
})
