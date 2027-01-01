import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Fake claude and codex CLIs come first on PATH, so the harness's real calls run them and they report the
// environment they were given. Each test file runs in its own process, so the PATH change stays here.
const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'devcrew-bin-'))
const seen = path.join(bin, 'seen')
const fake = `const fs = require('fs'), path = require('path')
const name = path.basename(process.argv[1]).replace(/\\.js$/, '')
const keys = Object.keys(process.env).filter(k => /KEY|TOKEN|SHELL_NOTE/i.test(k)).map(k => k.toUpperCase()).sort()
fs.writeFileSync(path.join(${JSON.stringify(seen)}, name + '.json'), JSON.stringify(keys))
fs.writeFileSync(path.join(${JSON.stringify(seen)}, name + '-args.json'), JSON.stringify(process.argv.slice(2)))
if (process.env.FAKE_EXTRA_USAGE === '1') {
  const info = (using, utilization) => ({ status: 'allowed', resetsAt: Math.floor(Date.now() / 1000) + 7200, rateLimitType: 'seven_day', utilization, overageStatus: 'allowed', isUsingOverage: using, overageEnabled: true })
  console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: info(false, 0.99) }))
  setTimeout(() => console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: info(true, 1) })), 200)
  setTimeout(() => console.log(JSON.stringify({ type: 'result', is_error: false, result: 'billed', session_id: 's', total_cost_usd: 9, usage: {}, num_turns: 50 })), 60000)
  return
}
const o = process.argv.indexOf('-o')
if (o > 0) fs.writeFileSync(process.argv[o + 1], '{"ok":true}')
else console.log(JSON.stringify({ type: 'result', is_error: false, result: 'done', session_id: 's', total_cost_usd: 0, usage: {}, num_turns: 1 }))
process.stdin.resume(); process.stdin.on('end', () => {})
`
fs.mkdirSync(seen)
for (const name of ['claude', 'codex']) {
  fs.writeFileSync(path.join(bin, `${name}.js`), fake)
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, `${name}.cmd`), `@"%dp0%\\${name}.js" %*\r\n`)
  else fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, `${name}.js`)}" "$@"\n`, { mode: 0o755 })
}
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`
process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
process.env.openai_api_key = 'sk-test'
process.env.CODEX_API_KEY = 'sk-codex'
process.env.DEVCREW_SHELL_NOTE = 'kept'

test('calls to logged-in agent CLIs never carry a pay-as-you-go API key', async () => {
  const { makeAgents, Trace, childEnv, BILLING_KEYS } = await import('../src/harness.mjs')
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'devcrew-work-'))
  const agents = makeAgents({ cfg: { globalInstructions: 'keep' }, trace: new Trace(work) })
  const stage = name => fs.mkdirSync(path.join(work, name), { recursive: true }) && path.join(work, name)
  const c = await agents.claude({ node: 'n1', stageDir: stage('c'), account: 'max', cwd: work, prompt: 'hi' })
  assert.equal(c.answer, 'done')
  const x = await agents.codex({ node: 'n2', stageDir: stage('x'), cwd: work, prompt: 'hi', schema: { type: 'object' } })
  assert.deepEqual(x.answer, { ok: true })
  for (const name of ['claude', 'codex']) {
    const keys = JSON.parse(fs.readFileSync(path.join(seen, `${name}.json`), 'utf8'))
    assert.ok(keys.includes('DEVCREW_SHELL_NOTE'), `${name} still gets the rest of the environment`)
    for (const k of BILLING_KEYS) assert.ok(!keys.includes(k), `${name} must not see ${k}`)
  }
  // Other processes, the project's own checks among them, keep the keys.
  assert.equal(childEnv({}, []).ANTHROPIC_API_KEY, 'sk-ant-test')
})

test('a Claude call that starts billing paid extra usage is stopped at once, and the account waits for its reset', async () => {
  const { makeAgents, Trace } = await import('../src/harness.mjs')
  const { resetTime } = await import('../src/accounts.mjs')
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'devcrew-work-'))
  fs.mkdirSync(path.join(work, 's'))
  const agents = makeAgents({ cfg: { globalInstructions: 'keep' }, trace: new Trace(work) })
  process.env.FAKE_EXTRA_USAGE = '1'
  const started = Date.now()
  try {
    await assert.rejects(agents.claude({ node: 'unit:a', stageDir: path.join(work, 's'), account: 'max', cwd: work, prompt: 'hi' }), e => {
      assert.equal(e.limited, true)
      assert.match(e.message, /began billing paid extra usage at unit:a/)
      assert.deepEqual({ enabled: e.extraUsage.enabled, using: e.extraUsage.using }, { enabled: true, using: true })
      const lifts = resetTime(e.message) - Date.now()
      assert.ok(lifts > 1.9 * 36e5 && lifts <= 2 * 36e5, 'the reset time in the message is the window reset')
      return true
    })
    assert.ok(Date.now() - started < 20000, 'stopped, not left to finish its 60 second call')
  } finally {
    delete process.env.FAKE_EXTRA_USAGE
  }
})

test('extra usage is read from isUsingOverage or an overage-limit event, with the plan window as the reset', async () => {
  const { claudeOverage, USING_EXTRA } = await import('../src/limits.mjs')
  const ev = info => JSON.stringify({ type: 'rate_limit_event', rate_limit_info: info })
  const plan = ev({ status: 'allowed_warning', resetsAt: 1796000000, rateLimitType: 'seven_day', utilization: 0.8, overageStatus: 'allowed', isUsingOverage: false, overageEnabled: true })
  assert.deepEqual(claudeOverage(plan), { enabled: true, using: false, resetsAt: new Date(1796000000e3).toISOString() })
  assert.equal(USING_EXTRA.test(plan), false, 'extra usage turned on but unused is not a stop')
  const typed = ev({ status: 'allowed', resetsAt: 1798000000, rateLimitType: 'overage', utilization: 0.01 })
  assert.equal(USING_EXTRA.test(typed), true)
  assert.deepEqual(claudeOverage(`${plan}\n${typed}`), { enabled: true, using: true, resetsAt: new Date(1796000000e3).toISOString() }, 'the billing period reset is not the plan window')
  assert.equal(claudeOverage('{"type":"result"}'), null)
})

test('Claude nodes run without personal skills and commands unless global instructions are kept', async () => {
  const { makeAgents, Trace } = await import('../src/harness.mjs')
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'devcrew-work-'))
  const argsOf = async cfg => {
    const stage = fs.mkdtempSync(path.join(work, 's-'))
    await makeAgents({ cfg, trace: new Trace(work) }).claude({ node: 'unit:a', stageDir: stage, account: 'max', cwd: work, prompt: 'hi' })
    return JSON.parse(fs.readFileSync(path.join(seen, 'claude-args.json'), 'utf8'))
  }
  assert.ok((await argsOf({})).includes('--disable-slash-commands'))
  assert.ok(!(await argsOf({ globalInstructions: 'keep' })).includes('--disable-slash-commands'))
})

test('the commands a Claude call ran are read from its event stream, and a stream without events says nothing', async () => {
  const { claudeCommands } = await import('../src/harness.mjs')
  const use = (id, name, input) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } })
  const done = (id, is_error) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error }] } })
  const stream = [use('a', 'Bash', { command: 'npm test' }), done('a', false), use('b', 'PowerShell', { command: 'node x.js' }), done('b', true), use('c', 'Read', { file_path: 'x.js' }), done('c', false), '{"type":"result"}'].join('\n')
  assert.deepEqual(claudeCommands(stream), [{ command: 'npm test', exitCode: 0 }, { command: 'node x.js', exitCode: 1 }])
  assert.deepEqual(claudeCommands(`${use('c', 'Read', { file_path: 'x.js' })}\n${done('c', false)}`), [], 'reading files is not running anything')
  assert.equal(claudeCommands('{"type":"result","result":"pass"}'), undefined)
})
