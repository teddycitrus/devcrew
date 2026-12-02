import test from 'node:test'
import assert from 'node:assert/strict'
import { awakeCommand, keepAwake, WINDOWS_FLAGS } from '../src/awake.mjs'

test('each platform gets its own keep-awake helper bound to devcrew\'s process', () => {
  const [win, winArgs] = awakeCommand({ platform: 'win32', pid: 4242 })
  assert.equal(win, 'powershell.exe')
  const script = winArgs.at(-1)
  assert.match(script, /SetThreadExecutionState\(\[uint32\]2147483649\)/)
  assert.match(script, /Get-Process -Id 4242/)
  assert.match(awakeCommand({ platform: 'win32', pid: 1, display: true })[1].at(-1), new RegExp(`\\[uint32\\]${WINDOWS_FLAGS.display}\\)`))
  assert.deepEqual(awakeCommand({ platform: 'darwin', pid: 7 }), ['caffeinate', ['-i', '-w', '7']])
  assert.deepEqual(awakeCommand({ platform: 'darwin', pid: 7, display: true }), ['caffeinate', ['-i', '-d', '-w', '7']])
  const [linux, linuxArgs] = awakeCommand({ platform: 'linux', pid: 9 })
  assert.equal(linux, 'systemd-inhibit')
  assert.ok(linuxArgs.includes('--what=idle:sleep'))
  assert.match(linuxArgs.at(-1), /kill -0 9/)
  assert.equal(awakeCommand({ platform: 'aix', pid: 1 }), null)
})

test('keepAwake spawns the helper, ends it on release, and never throws', () => {
  const spawned = []
  const fake = (file, args) => {
    const child = { killed: false, on() {}, unref() {}, kill() { this.killed = true } }
    spawned.push({ file, args, child })
    return child
  }
  const release = keepAwake({ env: {}, spawn: fake, platform: 'darwin', pid: 5 })
  assert.equal(spawned.length, 1)
  assert.deepEqual(spawned[0].args, ['-i', '-w', '5'])
  release()
  assert.equal(spawned[0].child.killed, true)
  keepAwake({ env: { DEVCREW_KEEP_DISPLAY: '1' }, spawn: fake, platform: 'darwin', pid: 5 })
  assert.deepEqual(spawned[1].args, ['-i', '-d', '-w', '5'])
  keepAwake({ env: { DEVCREW_ALLOW_SLEEP: '1' }, spawn: fake, platform: 'darwin', pid: 5 })()
  assert.equal(spawned.length, 2, 'DEVCREW_ALLOW_SLEEP=1 starts no helper')
  const broken = keepAwake({ env: {}, spawn: () => { throw new Error('ENOENT') }, platform: 'linux', pid: 5 })
  assert.doesNotThrow(broken)
})
