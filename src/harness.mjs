import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { ensureDir, isWindows, readText, tail, writeText } from './util.mjs'
import { usageFromTrace } from './budget.mjs'
import { subagentTokens } from './codexUsage.mjs'

const resolved = new Map()

// npm installs `.cmd` shims on Windows. Spawning the real target avoids cmd.exe argument mangling.
export function resolveCli(name) {
  if (resolved.has(name)) return resolved.get(name)
  let cmd = [name]
  if (isWindows) {
    try {
      const shim = execFileSync('where', [`${name}.cmd`], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0].trim()
      const found = [...readText(shim).matchAll(/"%dp0%\\([^"]+)"/g)].pop()
      if (found) {
        const target = path.join(path.dirname(shim), found[1])
        cmd = target.endsWith('.js') ? [process.execPath, target] : [target]
      }
    } catch {
      cmd = [name]
    }
  }
  resolved.set(name, cmd)
  return cmd
}

function killTree(pid) {
  try {
    if (isWindows) spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
    else process.kill(-pid, 'SIGKILL')
  } catch { /* already gone */ }
}

export function runProcess([file, ...pre], args, { cwd, input, env, timeoutMs } = {}) {
  return new Promise(resolve => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let child
    try {
      child = spawn(file, [...pre, ...args], { cwd, env: { ...process.env, ...env }, windowsHide: true, detached: !isWindows })
    } catch (err) {
      resolve({ code: -1, stdout, stderr: String(err), timedOut })
      return
    }
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; killTree(child.pid) }, timeoutMs) : null
    child.stdout.setEncoding('utf8').on('data', d => { stdout += d })
    child.stderr.setEncoding('utf8').on('data', d => { stderr += d })
    child.on('error', err => { stderr += String(err) })
    child.on('close', code => {
      if (timer) clearTimeout(timer)
      resolve({ code: code ?? -1, stdout, stderr, timedOut })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input ?? '')
  })
}

// Provider quota messages. A call that hits one cannot succeed on retry; the run pauses instead.
// Second layer behind the deny rules: package managers in every agent's environment work offline,
// so an install that slips past a prefix rule (python -c spawning pip) has no index to fetch from.
export const OFFLINE_ENV = {
  PIP_NO_INDEX: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1', UV_OFFLINE: '1', npm_config_offline: 'true',
  YARN_ENABLE_OFFLINE_MODE: '1', BUN_CONFIG_OFFLINE: '1', CARGO_NET_OFFLINE: 'true', GOPROXY: 'off',
}

// A headless Claude node may run only plain commands that match its allow rules. Saying so up front
// saves the turns a chained command would spend on a refusal.
export function shellNote(allowedTools = []) {
  const tools = [...new Set(allowedTools.map(r => r.match(/^(?:Bash|PowerShell)\((?:& )?([^:]+):\*\)$/)?.[1]).filter(Boolean))]
  if (!tools.length) return ''
  return `\n\nShell: you may run single commands that start with ${tools.join(', ')}. A command with ;, &&, ||, |, $, @( or a redirect is refused, so run one plain command per call, and put multi-step logic in a script file inside the working directory. You cannot write files outside the working directory.`
}

// Personal instruction files (the global CLAUDE.md or AGENTS.md) are written for interactive work and
// can add scope to a plan, such as README sections the brief never asked for. Every node gets
// devcrew's own rules instead, plus the project's own CLAUDE.md, so Max, Pro and Codex plan alike.
const RULES_FILE = new URL('../node-rules.md', import.meta.url)
export function nodeRules(cwd, { withProject = true } = {}) {
  const parts = [readText(RULES_FILE).trim()]
  if (withProject) {
    for (const rel of ['CLAUDE.md', path.join('.claude', 'CLAUDE.md')]) {
      const text = cwd ? readText(path.join(cwd, rel)).trim() : ''
      if (text) parts.push(`Project instructions, from the project's ${rel.split(path.sep).join('/')}:\n\n${text.slice(0, 20000)}`)
    }
  }
  return parts.join('\n\n')
}

export const USAGE_LIMIT = /usage limit|rate[ _-]?limit|limit reached|hit your ([\w-]+ ){0,3}limit|out of (extra )?usage/i

export class AgentError extends Error {
  constructor(message, stage, { tokens = 0, costUsd = 0, limited = false } = {}) {
    super(`${message} See ${stage}`)
    this.stage = stage
    this.tokens = tokens
    this.costUsd = costUsd
    this.limited = limited
  }
}

// One trace per run: every node start, finish, attempt, verdict and cost lands here. Totals are
// rebuilt from the file, so a resumed run keeps counting where it stopped.
export class Trace {
  constructor(dir) {
    this.file = path.join(ensureDir(dir), 'trace.jsonl')
    const { costUsd, codexTokens } = usageFromTrace(readText(this.file))
    this.costUsd = costUsd
    this.codexTokens = codexTokens
  }

  usage({ node, costUsd = 0, tokens = 0 }) {
    this.costUsd += costUsd
    this.codexTokens += tokens
    this.log({ event: 'usage', node, costUsd, tokens })
  }

  log(event) {
    fs.appendFileSync(this.file, `${JSON.stringify({ t: new Date().toISOString(), ...event })}\n`)
  }
}

function parseCodexEvents(text) {
  const commands = []
  let tokens = 0
  let threadId = null
  let error = ''
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    let ev
    try { ev = JSON.parse(line.replace(/^﻿/, '')) } catch { continue }
    if (ev.type === 'thread.started') threadId = ev.thread_id
    if (ev.type === 'error' && ev.message) error = ev.message
    if (ev.type === 'turn.failed' && ev.error?.message) error = ev.error.message
    if (ev.type === 'item.completed' && ev.item?.type === 'command_execution') {
      commands.push({ command: ev.item.command, exitCode: ev.item.exit_code })
    }
    if (ev.type === 'turn.completed' && ev.usage) {
      tokens += (ev.usage.input_tokens ?? 0) + (ev.usage.output_tokens ?? 0)
    }
  }
  return { commands, tokens, threadId, error }
}

export function makeAgents({ cfg, trace }) {
  const minutes = m => m * 60 * 1000

  async function codex({ node, stageDir, cwd, prompt, schema, sandbox = 'read-only', effort = 'medium' }) {
    const schemaFile = path.join(stageDir, 'schema.json')
    const answerFile = path.join(stageDir, 'answer.json')
    // Codex still reads its global AGENTS.md, so devcrew's rules lead the prompt and take precedence.
    if (cfg.globalInstructions !== 'keep') prompt = `${nodeRules(cwd, { withProject: false })}

These rules take precedence over any AGENTS.md.

${prompt}`
    writeText(path.join(stageDir, 'request.txt'), prompt)
    writeText(schemaFile, JSON.stringify(schema))
    const args = ['exec', '--cd', cwd, '--skip-git-repo-check', '--sandbox', sandbox, '--json',
      '--output-schema', schemaFile, '-o', answerFile, '-c', `model_reasoning_effort="${effort}"`]
    if (cfg.codex.model) args.push('-m', cfg.codex.model)
    args.push('-')
    let used = 0
    for (let attempt = 1; attempt <= 2; attempt++) {
      const started = Date.now()
      try { fs.rmSync(answerFile, { force: true }) } catch { /* fine */ }
      const r = await runProcess(resolveCli('codex'), args, { cwd, input: prompt, env: OFFLINE_ENV, timeoutMs: minutes(cfg.timeoutMinutes.codex) })
      writeText(path.join(stageDir, 'events.jsonl'), r.stdout)
      writeText(path.join(stageDir, 'stderr.log'), r.stderr)
      const parsed = parseCodexEvents(r.stdout)
      const { commands } = parsed
      // Subagents Codex spawns are billed too, but only their parent shows up in --json.
      const spawned = subagentTokens(parsed.threadId, { since: started })
      const tokens = parsed.tokens + spawned
      used += tokens
      const ok = r.code === 0 && fs.existsSync(answerFile)
      trace.log({ node, agent: 'codex', attempt, ok, ms: Date.now() - started, tokens, subagentTokens: spawned, effort, timedOut: r.timedOut })
      if (ok) {
        try {
          return { answer: JSON.parse(readText(answerFile)), commands, tokens: used }
        } catch { /* malformed answer: retry */ }
      }
      const why = parsed.error || tail(r.stderr, 300)
      if (USAGE_LIMIT.test(why)) throw new AgentError(`Codex hit its usage limit at ${node}: ${why}`, stageDir, { tokens: used, limited: true })
      if (attempt === 2) throw new AgentError(`Codex failed at ${node} (exit ${r.code}${r.timedOut ? ', timed out' : ''}): ${why}`, stageDir, { tokens: used })
    }
  }

  async function claude({ node, stageDir, account, cwd, prompt, schema, tools, allowedTools, disallowedTools, permissionMode, addDirs = [], resume, effort }) {
    prompt += shellNote(allowedTools)
    writeText(path.join(stageDir, 'request.txt'), prompt)
    const args = ['-p', '--output-format', 'json', '--strict-mcp-config']
    if (effort) args.push('--effort', effort)
    if (schema) args.push('--json-schema', JSON.stringify(schema))
    if (tools !== undefined) args.push('--tools', tools)
    if (allowedTools?.length) args.push('--allowedTools', ...allowedTools)
    if (disallowedTools?.length) args.push('--disallowedTools', ...disallowedTools)
    if (permissionMode) args.push('--permission-mode', permissionMode)
    for (const dir of addDirs) args.push('--add-dir', dir)
    if (resume) args.push('--resume', resume)
    const model = account === 'pro' ? cfg.pro.model : cfg.max.model
    if (model) args.push('--model', model)
    const env = { ...OFFLINE_ENV, ...(account === 'pro' ? { CLAUDE_CONFIG_DIR: cfg.pro.configDir } : {}) }
    if (cfg.globalInstructions !== 'keep') {
      // Hides every CLAUDE.md, the project's too, so nodeRules passes the project's back in.
      env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = '1'
      const rulesFile = path.join(stageDir, 'rules.md')
      writeText(rulesFile, nodeRules(cwd))
      args.push('--append-system-prompt-file', rulesFile)
    }
    const timeoutMs = minutes(account === 'pro' ? cfg.timeoutMinutes.pro : cfg.timeoutMinutes.max)
    let spent = 0
    for (let attempt = 1; attempt <= 2; attempt++) {
      const started = Date.now()
      const r = await runProcess(resolveCli('claude'), args, { cwd, input: prompt, env, timeoutMs })
      writeText(path.join(stageDir, 'result.json'), r.stdout)
      writeText(path.join(stageDir, 'stderr.log'), r.stderr)
      let result = null
      for (const line of r.stdout.trim().split(/\r?\n/).reverse()) {
        try { result = JSON.parse(line); break } catch { /* keep looking */ }
      }
      const answer = result && !result.is_error ? (schema ? result.structured_output : result.result) : null
      const cost = result?.total_cost_usd ?? 0
      const denials = (result?.permission_denials ?? []).map(d => `${d.tool_name}: ${JSON.stringify(d.tool_input ?? {}).slice(0, 200)}`)
      trace.log({ node, agent: account, attempt, ok: answer != null, ms: Date.now() - started, costUsd: cost, turns: result?.num_turns, denials, timedOut: r.timedOut })
      if (answer != null) {
        writeText(path.join(stageDir, 'handoff.txt'), typeof answer === 'string' ? answer : JSON.stringify(answer, null, 2))
        return { answer, sessionId: result.session_id, costUsd: spent + cost, turns: result.num_turns ?? 0, denials }
      }
      spent += cost
      const who = account === 'pro' ? 'Pro' : 'Max'
      const why = tail(`${result?.result ?? ''} ${r.stderr}`.trim(), 300)
      if (USAGE_LIMIT.test(why)) throw new AgentError(`${who} hit its usage limit at ${node}: ${why}`, stageDir, { costUsd: spent, limited: true })
      if (attempt === 2) {
        throw new AgentError(`${who} failed at ${node} (exit ${r.code}${r.timedOut ? ', timed out' : ''}): ${why}.`, stageDir, { costUsd: spent })
      }
    }
  }

  return { codex, claude }
}
