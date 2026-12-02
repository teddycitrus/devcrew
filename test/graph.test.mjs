import test from 'node:test'
import assert from 'node:assert/strict'
import { validatePlan, schedule, findCycle, testFilesRun, foreignReferences } from '../src/graph.mjs'
import { gate, envelope } from '../src/gate.mjs'
import { matches, overlaps } from '../src/glob.mjs'
import { commitMessage, dedupe, allowRules } from '../src/checks.mjs'

const unit = (id, extra = {}) => ({
  id, goal: `do ${id}`, lens: `${id} lens`, lane: 'contained', owns: [`src/${id}.js`], depends_on: [],
  checks: [{ name: id, command: `node --test test/${id}.test.js` }], handoff: '', ...extra,
})

test('a valid plan passes', () => {
  assert.deepEqual(validatePlan([unit('a'), unit('b', { depends_on: [{ unit: 'a', consumes: 'parse()' }] })]), [])
})

test('an edge that names nothing it consumes is rejected', () => {
  const errors = validatePlan([unit('a'), unit('b', { depends_on: [{ unit: 'a', consumes: ' ' }] })])
  assert.match(errors.join('\n'), /names nothing it consumes/)
})

test('parallel units with overlapping ownership are rejected, ordered ones are not', () => {
  const shared = { owns: ['src/shared.js'] }
  assert.match(validatePlan([unit('a', shared), unit('b', shared)]).join('\n'), /overlapping files/)
  assert.deepEqual(validatePlan([unit('a', shared), unit('b', { ...shared, depends_on: [{ unit: 'a', consumes: 'x' }] })]), [])
})

test('cycles, unknown deps, missing checks and owned tests are rejected', () => {
  const cyc = [unit('a', { depends_on: [{ unit: 'b', consumes: 'x' }] }), unit('b', { depends_on: [{ unit: 'a', consumes: 'y' }] })]
  assert.ok(findCycle(cyc))
  assert.match(validatePlan(cyc).join('\n'), /cycle/)
  assert.match(validatePlan([unit('a', { depends_on: [{ unit: 'zz', consumes: 'x' }] })]).join('\n'), /unknown unit/)
  assert.match(validatePlan([unit('a', { checks: [] })]).join('\n'), /check command/)
  assert.match(validatePlan([unit('a', { owns: ['test/**'] })], { protectedFiles: ['test/a.test.js'] }).join('\n'), /owns test files/)
})

test('automatic work may not wait on a hard-lane unit', () => {
  const errors = validatePlan([unit('m', { lane: 'hard' }), unit('a', { depends_on: [{ unit: 'm', consumes: 'schema' }] })])
  assert.match(errors.join('\n'), /hard-lane/)
})

test('globs', () => {
  assert.ok(matches('src/a/b.js', ['src/**']))
  assert.ok(matches('src\\a.js', ['src/*.js']))
  assert.ok(!matches('lib/a.js', ['src/**']))
  assert.ok(matches('src/api/x.py', ['src/api']))
  assert.ok(overlaps(['src/**'], ['src/a.js']))
  assert.ok(!overlaps(['src/a.js'], ['src/b.js']))
})

test('the scheduler runs independent units in parallel and blocks dependents of failures', async () => {
  const log = []
  let live = 0
  let peak = 0
  const units = [unit('a'), unit('b'), unit('c', { depends_on: [{ unit: 'a', consumes: 'x' }] }), unit('d', { depends_on: [{ unit: 'b', consumes: 'y' }] })]
  const { status } = await schedule(units, async u => {
    live++; peak = Math.max(peak, live)
    await new Promise(r => setTimeout(r, 20))
    live--; log.push(u.id)
    return { status: u.id === 'b' ? 'failed' : 'merged' }
  }, { concurrency: 3 })
  assert.equal(peak, 2)
  assert.equal(status.get('c'), 'merged')
  assert.equal(status.get('d'), 'blocked')
  assert.ok(log.indexOf('a') < log.indexOf('c'))
})

test('replacements take a unit\'s place and its dependents wait on them', async () => {
  const units = [unit('a'), unit('b', { depends_on: [{ unit: 'a', consumes: 'x' }] })]
  const order = []
  const { status } = await schedule(units, async u => {
    order.push(u.id)
    if (u.id === 'a') return { status: 'replaced', replacements: [unit('a1'), unit('a2', { depends_on: [{ unit: 'a1', consumes: 'z' }] })] }
    return { status: 'merged' }
  })
  assert.deepEqual(order, ['a', 'a1', 'a2', 'b'])
  assert.equal(status.get('a'), 'replaced')
  assert.equal(status.get('b'), 'merged')
})

const green = [{ command: 'x', ok: true, code: 0, output: '' }]
const clean = { changed: ['src/a.js'], violations: [] }

test('the gate: hard never opens, red returns, scope returns, contained merges', () => {
  assert.equal(gate({ lane: 'hard', checks: green, scope: clean }).decision, 'hold')
  assert.equal(gate({ lane: 'contained', checks: [{ command: 'x', ok: false, code: 1, output: 'boom' }], scope: clean }).decision, 'return')
  assert.equal(gate({ lane: 'contained', checks: green, scope: { changed: ['b'], violations: ['b'] } }).decision, 'return')
  assert.equal(gate({ lane: 'contained', checks: green, scope: clean }).decision, 'merge')
})

test('the gate: wide reads trajectory and history before the model', () => {
  assert.equal(gate({ lane: 'wide', checks: green, scope: clean, trajectory: { attempts: 3 } }).decision, 'hold')
  assert.equal(gate({ lane: 'wide', checks: green, scope: clean, rollbackRate: 0.5 }).decision, 'hold')
  assert.equal(gate({ lane: 'wide', checks: green, scope: clean }).decision, 'review')
  assert.equal(gate({ lane: 'wide', checks: green, scope: clean, review: { verdict: 'pass' } }).decision, 'merge')
  assert.equal(gate({ lane: 'wide', checks: green, scope: clean, review: { verdict: 'return', reason: 'r' } }).decision, 'return')
})

test('envelope carries unit, verdict, reason, evidence and scope', () => {
  const env = envelope({ unit: 'handlers', reason: 'test_auth_redirect failed', evidence: 'expected 302, got 200', scope: 'fix this file only' })
  for (const field of ['UNIT', 'VERDICT', 'REASON', 'EVIDENCE', 'SCOPE']) assert.match(env, new RegExp(`^${field} `, 'm'))
})

test('code nodes: commit messages, dedupe, command prefixes', () => {
  assert.equal(commitMessage('Added timer app.\nmore'), 'added timer app')
  assert.ok(commitMessage('added '.repeat(30)).length <= 72)
  assert.deepEqual(dedupe(['Keep kwargs!', 'keep kwargs', 'new rule'], ['old rule']), ['Keep kwargs!', 'new rule'])
})

// The plan of run 20261130-170050-8311: npm test in queue-core also ran the README unit's tests.
const queuePlan = (extra = {}) => [
  unit('queue-core', { lane: 'wide', owns: ['src/queue.js'], checks: [
    { name: 'retries', command: 'node --test test/retries.test.js' }, { name: 'all', command: 'npm test' }], ...extra }),
  unit('readme-docs', { owns: ['README.md'], checks: [{ name: 'readme', command: 'node --test test/readme.test.js' }] }),
]
const queueTests = ['test/retries.test.js', 'test/readme.test.js']

test('a whole-suite check that runs a parallel unit\'s tests is rejected', () => {
  const errors = validatePlan(queuePlan(), { protectedFiles: queueTests })
  assert.match(errors.join('\n'), /queue-core: check "npm test" runs the whole test suite, which includes test\/readme\.test\.js, the check of unit readme-docs/)
  assert.equal(errors.length, 1)
  assert.deepEqual(validatePlan(queuePlan({ depends_on: [{ unit: 'readme-docs', consumes: 'README.md' }] }), { protectedFiles: queueTests }), [])
})

test('which test files a check runs', () => {
  const files = ['tests/test_csvparse.py', 'tests/test_csvsel.py', 'test/a.test.js']
  assert.deepEqual(testFilesRun('python -m unittest discover -s tests -p test_csvparse.py', files), { whole: false, files: ['tests/test_csvparse.py'] })
  assert.equal(testFilesRun('python -m unittest discover -s tests', files).whole, true)
  assert.equal(testFilesRun('npm test', files).whole, true)
  assert.equal(testFilesRun('node --test', files).whole, true)
  assert.equal(testFilesRun('pytest -q tests/', files).whole, true)
  assert.equal(testFilesRun('node --test test/cart.test.js', files).whole, false)
  assert.equal(testFilesRun('python -m unittest tests.test_other', files).whole, false)
  assert.equal(testFilesRun('npm test -- --test-name-pattern=cart', files).whole, false)
  assert.equal(testFilesRun('python tests/run_checks.py', files).whole, false)
  assert.deepEqual(testFilesRun('python -m unittest tests.test_csvsel', files).files, ['tests/test_csvsel.py'])
})

// The plan of run 20261129-040504-2b87: test_csvparse.py, run by csvparse, asserted on csvsel.py.
const csvPlan = () => [
  unit('csvparse', { owns: ['csvparse.py'], checks: [{ name: 'p', command: 'python -m unittest discover -s tests -p test_csvparse.py' }] }),
  unit('csvsel', { owns: ['csvsel.py'], depends_on: [{ unit: 'csvparse', consumes: 'parse()' }], checks: [
    { name: 's', command: 'python -m unittest discover -s tests -p test_csvsel.py' }, { name: 'all', command: 'python -m unittest discover -s tests' }] }),
]
const csvTests = ['tests/test_csvparse.py', 'tests/test_csvsel.py']

test('the csv plan itself is valid: the later unit may run the earlier one\'s tests', () => {
  assert.deepEqual(validatePlan(csvPlan(), { protectedFiles: csvTests }), [])
})

test('a test that needs a file a later unit writes goes back to the test writer', () => {
  const contents = {
    'tests/test_csvparse.py': 'import csvparse\nclass TestImports(unittest.TestCase):\n    def test_files_exist_at_root(self):\n        self.assertTrue(os.path.exists(os.path.join(ROOT, "csvsel.py")))\n',
    'tests/test_csvsel.py': 'import subprocess\nimport csvparse\nRUN = [sys.executable, "csvsel.py"]\n',
  }
  const problems = foreignReferences(csvPlan(), { testFiles: csvTests, contents, exists: () => false })
  assert.equal(problems.length, 1)
  assert.equal(problems[0].unit, 'csvparse')
  assert.match(problems[0].why, /tests\/test_csvparse\.py, which unit csvparse's check runs, needs csvsel\.py, a file that does not exist yet and that unit csvsel writes/)
  // Once csvsel.py is in the repository (a seed that already has it), the test can pass.
  assert.deepEqual(foreignReferences(csvPlan(), { testFiles: csvTests, contents, exists: f => f === 'csvsel.py' }), [])
  // Importing the earlier unit's module from the later unit's tests is the normal order.
  assert.deepEqual(foreignReferences(csvPlan(), { testFiles: csvTests, contents: { 'tests/test_csvsel.py': contents['tests/test_csvsel.py'] }, exists: () => false }), [])
})

test('module imports count as references, mentions inside longer names do not', () => {
  const plan = [
    unit('core', { owns: ['src/core.js'], checks: [{ name: 'c', command: 'node --test test/core.test.js' }] }),
    unit('cli', { owns: ['src/cli.js', 'src/format.js'], checks: [{ name: 'l', command: 'node --test test/cli.test.js' }] }),
  ]
  const files = ['test/core.test.js', 'test/cli.test.js']
  const run = text => foreignReferences(plan, { testFiles: files, contents: { 'test/core.test.js': text }, exists: () => false })
  assert.equal(run("const { format } = require('../src/format')\n").length, 1)
  assert.equal(run("import { main } from '../src/cli.js'\n").length, 1)
  assert.deepEqual(run("const core = require('../src/core')\n// the cli prints what format() returns\nconst clix = require('./clix')\n"), [])
  assert.deepEqual(run("const s = 'mycli.js and src/reformat.js'\n"), [])
})
