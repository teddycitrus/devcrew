import { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { tmpDir } from './tmp.mjs'

// End to end on real temporary git repositories. Only the model calls are faked; the graph,
// worktrees, checks, scope, gate, merges, resume, budget, learning edge and ship run for real.

export const home = tmpDir('devcrew-home')
process.env.DEVCREW_HOME = home
// Never read this machine's Codex sessions or model list.
process.env.CODEX_HOME = tmpDir('devcrew-codex-home')
// Usage limits are remembered across runs; each test starts with none.
beforeEach(() => fs.rmSync(path.join(home, 'usage.json'), { force: true }))
export const { newRun, resume, ship, runs, traceSummary } = await import('../src/run.mjs')
export const { unitRollbacks } = await import('../src/memory.mjs')
export const { AgentError, USAGE_LIMIT } = await import('../src/harness.mjs')

export const write = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
  fs.writeFileSync(path.join(dir, file), text)
}
export const gitIn = dir => (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim()
export const unit = (id, extra) => ({ id, goal: `build ${id}`, lens: `${id} behavior`, lane: 'contained', owns: [`src/${id}.js`], depends_on: [], checks: [{ name: id, command: `node test/${id}.test.js` }], handoff: '', ...extra })

export const DOUBLE_TEST = "const assert = require('assert')\nconst { double } = require('../src/double.js')\nassert.strictEqual(double(6), 12)\nassert.strictEqual(double(-7), -14)\n"
export const CLI_TEST = "const assert = require('assert')\nconst { execFileSync } = require('child_process')\nassert.strictEqual(execFileSync(process.execPath, ['src/cli.js', '6'], { encoding: 'utf8' }), '12\\n')\n"
export const CLI_PLAIN = "const { double } = require('./double.js')\nprocess.stdout.write(double(Number(process.argv[2])) + '\\n')\n"
export const CLI_STRICT = "const { double } = require('./double.js')\nconst n = Number(process.argv[2])\nif (!Number.isInteger(n)) { process.stderr.write('usage: cli <int>\\n'); process.exit(2) }\nprocess.stdout.write(double(n) + '\\n')\n"

// opts: brokenTest, doubleWrongTimes, strayEdit, reviewFindsOnce, crashReview, cost, gaps, limitCli,
// limitUnitReview, cliBreaksOnCorrection, doubleAlwaysWrong, reviewFindsTestGap, reviewFindsNew, limitFix,
// ownsTestConfig, missingDep, unitFixture, codexLimitFrom, proLimitFrom, hardFinding, foreignTest, missingEdge,
// slowTest, cliHangsOnce, contradictoryTest, builderEditsTest, writerEditsCode, writerAddsTest, wrongDispute, writerKeeps, writerGuts, unitReviewBeyond, claudeReviewRan
export function fakeAgents(calls, opts = {}) {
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
            unit('cli', { lane: 'wide', lens: 'command line contract', ...(opts.ownsTestConfig ? { owns: ['src/cli.js', 'requirements-test.txt'] } : opts.unitFixture ? { owns: ['src/cli.js', 'test/fixtures/input.json'] } : opts.writerAddsTest ? { owns: ['src/cli.js', 'src/cli/**'] } : {}), depends_on: [{ unit: 'double', consumes: bad ? '' : 'double(n) exported from src/double.js' }] }),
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
        prompts.testSeen = fs.readFileSync(path.join(cwd, 'test/cli.test.js'), 'utf8')
        if (opts.writerAddsTest) {
          write(cwd, 'src/cli/edge.test.js', '// a case of its own\n')
          write(cwd, 'src/cli/own.test.js', '// the writer changed the unit\'s own test\n')
        }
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
        if (opts.writerAddsTest) write(cwd, 'src/cli/own.test.js', '// the unit\'s own test\n')
        if (opts.builderEditsTest) write(cwd, 'test/cli.test.js', '// edited by the builder\n')
        if (opts.cliHangsOnce && k === 1) {
          write(cwd, 'src/cli.js', 'setInterval(() => {}, 1000)\n')
          return claudeOut({ summary: 'cli', handoff: 'src/cli.js', check_dispute: '' }, 'sess-cli-1')
        }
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
export function anyAgents(calls, { limited = [], denied = [], ...opts } = {}) {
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

export const freshProject = () => tmpDir('devcrew-proj')
// A project whose config carries its own accounts and roles.
export const crewProject = (accounts, roles) => {
  const project = freshProject()
  write(project, '.devcrew/config.json', JSON.stringify({ accounts, roles }))
  for (const a of [['init', '-q'], ['add', '-A'], ['commit', '-q', '-m', 'config']]) execFileSync('git', a, { cwd: project })
  return project
}
// A project whose config pauses on a Codex limit instead of falling back to Max.
export const pausingProject = () => {
  const project = freshProject()
  write(project, '.devcrew/config.json', JSON.stringify({ codexFallback: 'pause' }))
  for (const a of [['init', '-q'], ['add', '-A'], ['commit', '-q', '-m', 'config']]) execFileSync('git', a, { cwd: project })
  return project
}
