import { spawn as nodeSpawn } from 'node:child_process'

// Keeps the computer from going to sleep on its own while a run, benchmark or campaign works. A laptop
// left alone drops into standby after a few idle minutes and cuts the network, and every call in flight
// then waits until someone opens the lid (run 20261201-195339-494b stood still for 49 minutes that way).
// A small helper process holds the operating system's keep-awake request and watches devcrew's process,
// so the request ends with devcrew even if it crashes. Closing the lid or pressing the power button still
// sleeps the machine. Set DEVCREW_ALLOW_SLEEP=1 to skip it.

// ES_CONTINUOUS | ES_SYSTEM_REQUIRED, plus ES_DISPLAY_REQUIRED where the system request alone does not hold
// off idle standby.
export const WINDOWS_FLAGS = { system: 0x80000001, display: 0x80000003 }

export function awakeCommand({ platform = process.platform, pid = process.pid, display = false } = {}) {
  if (platform === 'win32') {
    const flags = display ? WINDOWS_FLAGS.display : WINDOWS_FLAGS.system
    const script = [
      "Add-Type -Namespace DevCrew -Name Power -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);'",
      `[void][DevCrew.Power]::SetThreadExecutionState([uint32]${flags})`,
      `while (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 15 }`,
    ].join('; ')
    return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]]
  }
  if (platform === 'darwin') return ['caffeinate', ['-i', ...(display ? ['-d'] : []), '-w', String(pid)]]
  if (platform === 'linux') {
    return ['systemd-inhibit', ['--what=idle:sleep', '--who=devcrew', '--why=a devcrew run is working', '--mode=block',
      'sh', '-c', `while kill -0 ${pid} 2>/dev/null; do sleep 15; done`]]
  }
  return null
}

// Returns a function that ends the request. Never throws: without a helper the run goes on as before.
export function keepAwake({ env = process.env, spawn = nodeSpawn, ...opts } = {}) {
  if (env.DEVCREW_ALLOW_SLEEP === '1') return () => {}
  const cmd = awakeCommand({ ...opts, display: opts.display ?? env.DEVCREW_KEEP_DISPLAY === '1' })
  if (!cmd) return () => {}
  try {
    const child = spawn(cmd[0], cmd[1], { stdio: 'ignore', windowsHide: true })
    child.on('error', () => {})
    child.unref()
    return () => { try { child.kill() } catch { /* already gone */ } }
  } catch {
    return () => {}
  }
}
