import fs from 'node:fs'
import path from 'node:path'
import { runProcess } from './harness.mjs'
import { changedFiles } from './git.mjs'
import { matches } from './glob.mjs'
import { isWindows, tail, writeText } from './util.mjs'

let counter = 0

// A PowerShell check that reads $LASTEXITCODE or has an exit statement (not python's exit(3)).
export const DECIDES_ITSELF = /\$LASTEXITCODE|(?:^|[;{}])\s*exit\b(?!\s*\()/i

// Starting Windows PowerShell costs about half a second, and Windows starts only two or three a second
// however many run at once. Nine in ten checks of recorded plans are a node or python command with plain
// arguments, which PowerShell would pass on unchanged, so those start the program itself. Anything it
// could read differently goes through it: quotes, wildcards, variables, operators, a dash argument with a
// dot or colon in it (it splits those), or a tool that is not a plain .exe on PATH.
const PLAIN = /^(node|python|python3|py)((?: +(?!-[^ ]*[.:])[\w./\\:=-]+)+)$/
export function plainCommand(command, { env = process.env, windows = isWindows } = {}) {
  const m = windows ? String(command).trim().match(PLAIN) : null
  const file = m && onlyExe(m[1], env.PATH ?? env.Path ?? '')
  return file ? [file, ...m[2].trim().split(/ +/)] : null
}

// The first folder on PATH that has the tool decides, as in PowerShell. A script or batch shim there (a
// version manager, say) needs the shell.
const found = new Map()
function onlyExe(tool, pathList) {
  const key = `${tool}|${pathList}`
  if (!found.has(key)) {
    const has = (dir, ext) => { try { return fs.lstatSync(path.join(dir, tool + ext)) !== null } catch { return false } }
    const dir = pathList.split(';').map(d => d.trim().replace(/^"|"$/g, '')).filter(path.isAbsolute)
      .find(d => ['.exe', '.ps1', '.com', '.bat', '.cmd'].some(ext => has(d, ext)))
    found.set(key, dir && !['.ps1', '.com', '.bat', '.cmd'].some(ext => has(dir, ext)) ? path.join(dir, `${tool}.exe`) : null)
  }
  return found.get(key)
}

// Code node: a check is green only when its command exits 0. Nothing a model says counts here.
export async function runCheck(cwd, check, { scratchDir, timeoutMs }) {
  let cmd
  const plain = plainCommand(check.command)
  if (plain) {
    cmd = [[plain[0]], plain.slice(1)]
  } else if (isWindows) {
    const file = path.join(scratchDir, `check-${process.pid}-${++counter}.ps1`)
    // Like sh -c: a check that reads $LASTEXITCODE or calls exit decides its own result, so
    // "python x.py abc; if ($LASTEXITCODE -ne 2) { exit 1 }" passes when x.py exits 2.
    // Any other check fails on the last native command's nonzero exit code.
    const decidesItself = DECIDES_ITSELF.test(check.command)
    const script = [
      "$ErrorActionPreference = 'Continue'",
      '$global:LASTEXITCODE = 0',
      check.command,
      ...(decidesItself ? [] : ['$ok = $?', 'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }', 'if (-not $ok) { exit 1 }']),
      'exit 0',
    ].join('\r\n')
    writeText(file, `﻿${script}`)
    cmd = [['powershell.exe'], ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file]]
  } else {
    cmd = [['sh'], ['-c', check.command]]
  }
  const started = Date.now()
  const r = await runProcess(cmd[0], cmd[1], { cwd, timeoutMs })
  return {
    name: check.name || check.command,
    command: check.command,
    ok: r.code === 0 && !r.timedOut,
    code: r.timedOut ? 'timeout' : r.code,
    ms: Date.now() - started,
    output: tail(`${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}`, 2500),
  }
}

export async function runChecks(cwd, checks, opts) {
  const out = []
  for (const check of checks) out.push(await runCheck(cwd, check, opts))
  return out
}

// Code node: the diff may touch only files the plan gave this unit, never the checks themselves.
export async function scopeCheck(cwd, base, owns, protectedFiles = []) {
  const changed = await changedFiles(cwd, base)
  const violations = changed.filter(f => !matches(f, owns) || protectedFiles.some(p => matches(f, [p])))
  return { changed, violations }
}

// Code node: dedupe by normalized text. One correct answer, so no model.
export function dedupe(lines, existing = []) {
  const key = s => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  const seen = new Set(existing.map(key))
  const out = []
  for (const line of lines) {
    const k = key(line)
    if (k && !seen.has(k)) { seen.add(k); out.push(line) }
  }
  return out
}

export const TEST_FILE = /(^|[\\/])(tests?|__tests__|spec)[\\/]|(^|[\\/])test_[^\\/]*$|[._-](test|spec)\.[a-z0-9]+$/i
const SOURCE_PATH = /[\w.\-\\/:]*[\w-]+\.(?:py|js|mjs|cjs|ts|tsx|jsx|rb|go|rs|java|cs|php)\b/gi

// Code node: before any work, a check should fail because the feature is missing. A check that
// fails because the test itself is broken can never go green, so it goes back to the test writer.
export function classifyRed(check, { testFiles = [], owned = null } = {}) {
  if (check.ok) return { wrong: false, why: 'green' }
  const out = String(check.output ?? '')
  const isTest = p => TEST_FILE.test(p) || testFiles.some(t => normalizeSlash(p).toLowerCase().endsWith(normalizeSlash(t).toLowerCase()))
  const paths = out.match(SOURCE_PATH) ?? []

  if (/is not recognized as the name of a cmdlet|CommandNotFoundException|is not recognized as an internal or external command|command not found/i.test(out)) {
    return { wrong: true, why: 'the check command itself does not exist' }
  }
  if (/No module named '?(pytest|unittest|nose2?)'?|Cannot find (module|package) '(node:test|vitest|jest|mocha|chai)'/i.test(out)) {
    return { wrong: true, why: 'the test framework itself is not installed' }
  }
  // A module nobody in the plan will write is a dependency the environment lacks, not a missing feature.
  if (owned) {
    const py = out.match(/No module named '([\w.]+)'/)
    const js = out.match(/Cannot find (?:module|package) '([^'.\/][^']*)'/)
    const name = py?.[1] ?? js?.[1]
    // Node reports a missing absolute file the same way ("Cannot find module 'C:\...'"); that is a file, not a package.
    const isPath = /^([a-z]:)?[\\/]/i.test(name ?? '')
    if (name && !isPath && !ownsModule(owned, name)) return { wrong: true, why: `a test dependency is not installed (${name})` }
  }
  if (/collected 0 items|no tests ran|No tests found|Ran 0 tests|# tests 0\b/i.test(out) || check.code === 5) {
    return { wrong: true, why: 'the check runs no tests' }
  }
  if (/SyntaxError|IndentationError|TabError|Unexpected token|ParseError/i.test(out)) {
    if (!paths.length || paths.some(isTest)) return { wrong: true, why: 'the test has a syntax error' }
  }
  const missing = out.match(/(?:can't open file|No such file or directory:?|file or directory not found:?|ENOENT[^']*'|Cannot find module)\s*['"]?([^'"\r\n]+)/i)
  if (missing && isTest(missing[1])) return { wrong: true, why: `the test file is missing (${missing[1].trim()})` }
  if (check.code === 4 && /usage:|error: unrecognized arguments/i.test(out)) {
    return { wrong: true, why: 'the check command is malformed' }
  }
  return { wrong: false, why: 'fails because the feature is missing' }
}

// Could any owned path provide this module? foo.bar matches foo.py, src/foo/bar.py, lib/foo/**.
// A wildcard at or just under the top (**, *.py, src/**) might hold anything, so it counts.
export function ownsModule(owned, name) {
  const top = (String(name).split(/[./]/).filter(Boolean)[0] ?? '').toLowerCase().replace(/^@/, '')
  return owned.some(o => {
    const segs = normalizeSlash(o).toLowerCase().split('/').filter(Boolean)
    const wild = segs.findIndex(s => s.includes('*'))
    if (wild !== -1 && wild <= 1) return true
    return segs.map(s => s.replace(/\.(py|js|mjs|cjs|ts|tsx|jsx)$/, '')).includes(top)
  })
}

function normalizeSlash(p) {
  return String(p).replace(/\\/g, '/')
}

// Never allow these, even when a check command names them: they delete, fetch, commit, install
// or open another shell, which would let a worker do anything.
const RISKY = /^(rm|del|erase|rmdir|rd|remove-item|ri|format|git|curl|wget|pip|pip3|pipx|uvx|conda|mamba|bunx|winget|choco|scoop|brew|apt|apt-get|install-module|install-package|invoke-webrequest|iwr|invoke-restmethod|irm|sudo|powershell|pwsh|cmd|sh|bash|start-process|set-executionpolicy)$/i

// The tool a command runs, whatever its spelling: C:/Python312/python.exe and .venv\Scripts\python are python.
const toolName = word => word.replace(/^.*[\\/]/, '').toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '')

// Harness permissions: the allow rules a headless worker needs to run its own checks, and no more.
// Each segment of a chained command needs its own rule; a leading call operator needs its own form.
export function allowRules(checks) {
  const rules = new Set()
  for (const c of checks) {
    for (const segment of String(c.command).split(/;|&&|\|\|/)) {
      let text = segment.trim()
      if (!text) continue
      const callOp = text.startsWith('&')
      if (callOp) text = text.slice(1).trim()
      const first = (text.split(/\s+/)[0] ?? '').replace(/["']/g, '')
      if (!first || /[|$`<>(){}]/.test(first) || RISKY.test(toolName(first))) continue
      rules.add(`Bash(${first}:*)`)
      rules.add(`PowerShell(${first}:*)`)
      if (callOp) rules.add(`PowerShell(& ${first}:*)`)
    }
  }
  return [...rules]
}

// Allowing "python:*" would also allow "python -m pip install". A worker must never change the
// user's environment, so every allowed tool's install subcommands are denied (deny beats allow).
// Prefix rules cannot cover every spelling (python -c can still spawn pip), so this guards the
// common paths, backed by the worker prompt; it is not a sandbox.
const PY = ['-m pip', '-m ensurepip', '-m venv', '-I -m pip', '-E -m pip', '-s -m pip', '-u -m pip', '-3 -m pip']
const INSTALLS = {
  python: PY, python3: PY, py: PY,
  npm: ['install', 'i', 'in', 'ins', 'it', 'ci', 'add', 'install-test', 'uninstall', 'update', 'link', 'exec', 'x'],
  npx: ['--yes', '-y', '-p', '--package'], pnpm: ['add', 'install', 'i', 'remove', 'dlx'], yarn: ['add', 'install', 'remove', 'dlx'],
  bun: ['add', 'install', 'i', 'x'], uv: ['pip', 'add', 'sync', 'tool'], poetry: ['add', 'install', 'remove'],
  cargo: ['install'], go: ['install', 'get'], gem: ['install'], dotnet: ['add', 'tool'],
}

export function denyRules(allowed) {
  const rules = new Set()
  for (const rule of allowed) {
    const m = rule.match(/^(Bash|PowerShell)\((& )?([^:]+):\*\)$/)
    if (!m) continue
    for (const sub of INSTALLS[toolName(m[3])] ?? []) rules.add(`${m[1]}(${m[2] ?? ''}${m[3]} ${sub}:*)`)
  }
  return [...rules]
}

export function commitMessage(raw, fallbackTitle) {
  let msg = String(raw || '').split(/\r?\n/)[0].trim().replace(/\.$/, '')
  if (!msg) msg = `added ${String(fallbackTitle || 'project').toLowerCase()}`
  msg = msg.charAt(0).toLowerCase() + msg.slice(1)
  if (msg.length > 72) msg = msg.slice(0, 72).replace(/[ ,]+\S*$/, '')
  return msg
}
