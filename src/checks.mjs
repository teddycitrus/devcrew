import path from 'node:path'
import { runProcess } from './harness.mjs'
import { changedFiles } from './git.mjs'
import { matches } from './glob.mjs'
import { isWindows, tail, writeText } from './util.mjs'

let counter = 0

// Code node: a check is green only when its command exits 0. Nothing a model says counts here.
export async function runCheck(cwd, check, { scratchDir, timeoutMs }) {
  let cmd
  if (isWindows) {
    const file = path.join(scratchDir, `check-${process.pid}-${++counter}.ps1`)
    const script = [
      "$ErrorActionPreference = 'Continue'",
      '$global:LASTEXITCODE = 0',
      check.command,
      '$ok = $?',
      'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
      'if (-not $ok) { exit 1 }',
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

export function commandPrefixes(checks) {
  const prefixes = new Set()
  for (const c of checks) {
    const first = c.command.trim().split(/\s+/)[0]?.replace(/^[&.]\s*/, '').replace(/["']/g, '')
    if (first && !/[;|&$`]/.test(first)) prefixes.add(first)
  }
  return [...prefixes]
}

export function commitMessage(raw, fallbackTitle) {
  let msg = String(raw || '').split(/\r?\n/)[0].trim().replace(/\.$/, '')
  if (!msg) msg = `added ${String(fallbackTitle || 'project').toLowerCase()}`
  msg = msg.charAt(0).toLowerCase() + msg.slice(1)
  if (msg.length > 72) msg = msg.slice(0, 72).replace(/[ ,]+\S*$/, '')
  return msg
}
