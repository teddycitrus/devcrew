import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

// End to end on a real temporary git repository. Only the model calls are faked; the graph,
// worktrees, checks, scope, gate, merges, learning edge and ship all run for real.

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'devcrew-home-'))
process.env.DEVCREW_HOME = home
const { newRun, ship, runs } = await import('../src/run.mjs')

const write = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
  fs.writeFileSync(path.join(dir, file), text)
}

const unit = (id, extra) => ({ id, goal: `build ${id}`, lens: id, lane: 'contained', owns: [`src/${id}.js`], depends_on: [], checks: [{ name: id, command: `node test/${id}.test.js` }], handoff: '', ...extra })

function fakeAgents(calls) {
  const count = {}
  const n = key => (count[key] = (count[key] ?? 0) + 1)
  return {
    async codex({ node, cwd }) {
      calls.push(`codex:${node}`)
      if (node === 'spec') {
        return { answer: {
          title: 'Doubling CLI', main_prompt: 'A CLI that doubles an integer.', max_goal: 'Build src/double.js and src/cli.js.',
          pro_goal: 'Check the CLI doubles numbers.', definition_of_done: ['node test/double.test.js exits 0', 'node test/cli.test.js exits 0'],
          global_checks: [{ name: 'cli', command: 'node test/cli.test.js' }], assumptions: [], commit_message: 'Added doubling cli',
        }, commands: [] }
      }
      if (node === 'split') {
        const bad = n('split') === 1
        return { answer: {
          units: [
            unit('double'),
            unit('cli', { lane: 'wide', depends_on: [{ unit: 'double', consumes: bad ? '' : 'double(n) exported from src/double.js' }] }),
            unit('migrate', { lane: 'hard', owns: ['db/**'], checks: [{ name: 'm', command: 'exit 1' }] }),
          ],
          test_files: ['test/double.test.js', 'test/cli.test.js'], rationale: 'Core function, then the CLI that reads it.',
        }, commands: [] }
      }
      if (node === 'tests') {
        write(cwd, 'test/double.test.js', "const assert = require('assert')\nconst { double } = require('../src/double.js')\nassert.strictEqual(double(6), 12)\nassert.strictEqual(double(-7), -14)\n")
        write(cwd, 'test/cli.test.js', "const assert = require('assert')\nconst { execFileSync } = require('child_process')\nassert.strictEqual(execFileSync(process.execPath, ['src/cli.js', '6'], { encoding: 'utf8' }), '12\\n')\n")
        return { answer: { files: ['test/double.test.js', 'test/cli.test.js'], results: [], notes: '' }, commands: [] }
      }
      if (node.startsWith('unit-review:')) return { answer: { verdict: 'pass', reason: '', evidence: '', scope: '' }, commands: [] }
      if (node === 'review') {
        const round = n('review')
        if (round === 1) {
          return { answer: {
            verdict: 'fix', checks: [{ command: 'node src/cli.js abc', outcome: 'printed NaN' }],
            findings: [{ unit: 'cli', reason: 'non-numeric input prints NaN', evidence: 'node src/cli.js abc printed NaN, expected exit 2', scope: 'src/cli.js only', files: ['src/cli.js'] }],
            optional_polish: [], user_facing_summary: '',
          }, commands: [{ command: 'node src/cli.js abc', exitCode: 0 }] }
        }
        return { answer: {
          verdict: 'pass', checks: [{ command: 'node src/cli.js 6', outcome: 'printed 12' }], findings: [],
          optional_polish: ['add --help'], user_facing_summary: 'Run node src/cli.js 6 to print 12. Invalid input exits 2.',
        }, commands: [{ command: 'node src/cli.js 6', exitCode: 0 }] }
      }
      throw new Error(`unexpected codex node ${node}`)
    },
    async claude({ node, account, cwd, resume }) {
      calls.push(`${account}:${node}${resume ? ':resume' : ''}`)
      if (node === 'acceptance') return { answer: { criteria: [{ id: 'a1', text: 'cli 6 prints 12', kind: 'requirement' }], journey: 'run it', tradeoff: 'none', gaps: [] } }
      if (node === 'scenarios') return { answer: { scenarios: [{ name: 'six', kind: 'happy', steps: 'node src/cli.js 6', expected: '12' }] } }
      if (node === 'unit:double') {
        write(cwd, 'src/double.js', n('double') === 1 ? 'exports.double = n => n * 3\n' : 'exports.double = n => n * 2\n')
        return { answer: { summary: 'double', handoff: 'double(n) in src/double.js', check_dispute: '' }, sessionId: 'sess-double' }
      }
      if (node === 'unit:cli') {
        const k = n('cli')
        if (k === 1) write(cwd, 'README.md', 'stray edit outside scope\n')
        if (k === 2) { fs.rmSync(path.join(cwd, 'README.md'), { force: true }) }
        write(cwd, 'src/cli.js', k < 3
          ? "const { double } = require('./double.js')\nprocess.stdout.write(double(Number(process.argv[2])) + '\\n')\n"
          : "const { double } = require('./double.js')\nconst n = Number(process.argv[2])\nif (!Number.isInteger(n)) { process.stderr.write('usage: cli <int>\\n'); process.exit(2) }\nprocess.stdout.write(double(n) + '\\n')\n")
        return { answer: { summary: 'cli', handoff: 'src/cli.js', check_dispute: '' }, sessionId: 'sess-cli' }
      }
      if (node === 'walkthrough') return { answer: { walkthrough: 'node src/cli.js 6', uncovered: [] } }
      if (node === 'learn') return { answer: { constraints: [{ rule: 'CLIs validate input before computing', because: 'NaN finding' }] } }
      throw new Error(`unexpected claude node ${node}`)
    },
  }
}

test('a full run builds, corrects, gates, learns and ships', { timeout: 240000 }, async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'devcrew-proj-'))
  const calls = []
  const state = await newRun({ project, brief: 'Build a doubling CLI', agents: fakeAgents(calls), interactive: false })

  assert.equal(state.status, 'awaiting-approval')
  assert.equal(state.review, 'pass')
  assert.equal(state.units.double.status, 'merged')
  assert.equal(state.units.double.attempts, 2, 'double was returned once with red checks, then accepted')
  assert.equal(state.units.cli.status, 'merged')
  assert.equal(state.units.migrate.status, 'held', 'the hard lane never opens')
  assert.ok(calls.filter(c => c === 'codex:split').length === 2, 'the validator sent the first plan back')
  assert.ok(calls.includes('max:unit:double:resume'), 'returns resume the same worker context')
  assert.ok(calls.includes('codex:unit-review:cli'), 'the wide lane asked for a review after deterministic evidence')
  assert.ok(calls.indexOf('codex:tests') < calls.indexOf('max:unit:double'), 'checks are written before work starts')

  const runDir = path.join(home, 'runs', state.runId)
  const trace = fs.readFileSync(path.join(runDir, 'trace.jsonl'), 'utf8')
  assert.match(trace, /"decision":"return"/)
  assert.match(trace, /diff changed files this unit does not own/)

  const shipped = await ship(state.runId)
  assert.equal(shipped.status, 'shipped')
  const git = (...a) => execFileSync('git', a, { cwd: project, encoding: 'utf8' }).trim()
  assert.equal(git('log', '-1', '--format=%s'), 'added doubling cli')
  assert.match(fs.readFileSync(path.join(project, '.devcrew', 'constraints.md'), 'utf8'), /CLIs validate input/)
  assert.equal(execFileSync(process.execPath, ['src/cli.js', '21'], { cwd: project, encoding: 'utf8' }), '42\n')
  assert.ok(!fs.existsSync(path.join(project, 'README.md')), 'the out-of-scope edit never shipped')
  assert.equal(git('branch', '--list', 'devcrew/*'), '', 'ship cleans up branches')
  assert.equal(runs()[0].status, 'shipped')
})
