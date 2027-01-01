import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { ensureDir, isWindows, readText, tail, writeText } from './util.mjs'
import { usageFromTrace } from './budget.mjs'
import { subagentTokens, sessionWindows } from './codexUsage.mjs'
import { claudeWindows, claudeOverage, untilText, USING_EXTRA } from './limits.mjs'
import { MODEL_UNAVAILABLE } from './models.mjs'
import { extractJson, validate } from './schemas.mjs'

const resolved = new Map()

// npm installs `.cmd` shims on Windows. Spawning the real target avoids cmd.exe argument mangling.
export function resolveCli(name) {
  if (resolved.has(name)) return resolved.get(name)
  let cmd = [name]
  if (isWindows) {
    try {
      const shim = execFileSync('where', [`${name}.cmd`], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/)[0].trim()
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

// Calls onTimeout once timeoutMs of awake time has passed. A tick that comes far later than it should means
// the machine slept, and that gap does not count, so a computer that sleeps overnight does not time out a
// call that was working when it went to sleep (it used to fire the moment the machine woke). Returns a stop
// function. The clock and interval functions can be replaced for testing.
export function awakeTimer(timeoutMs, onTimeout, { tickMs = 10000, now = Date.now, setInterval: every = setInterval, clearInterval: stop = clearInterval } = {}) {
  const interval = Math.max(10, Math.min(tickMs, timeoutMs))
  // Only a gap longer than a minute and six ticks is sleep; a busy event loop never stalls that long.
  const sleepGap = Math.max(interval * 6, 60000)
  let awake = 0
  let last = now()
  const id = every(() => {
    const t = now()
    const gap = t - last
    last = t
    awake += gap > sleepGap ? interval : Math.max(0, gap)
    if (awake >= timeoutMs) { stop(id); onTimeout() }
  }, interval)
  return () => stop(id)
}

// API keys that bill pay-as-you-go accounts. Claude Code prefers ANTHROPIC_API_KEY to its login and codex
// exec reads CODEX_API_KEY, so a key left in the shell would quietly move a run off the plans it is meant to
// use. Calls to logged-in CLIs drop them; checks and custom command agents keep the full environment.
export const BILLING_KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY']

export function childEnv(env = {}, unset = []) {
  const drop = new Set(unset.map(k => k.toUpperCase()))
  return Object.fromEntries(Object.entries({ ...process.env, ...env }).filter(([k, v]) => v !== undefined && !drop.has(k.toUpperCase())))
}

// watch(stdout) returning true stops the process at once; the result then has stopped: true.
export function runProcess([file, ...pre], args, { cwd, input, env, unset, timeoutMs, watch } = {}) {
  return new Promise(resolve => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let stopped = false
    let child
    try {
      child = spawn(file, [...pre, ...args], { cwd, env: childEnv(env, unset), windowsHide: true, detached: !isWindows })
    } catch (err) {
      resolve({ code: -1, stdout, stderr: String(err), timedOut })
      return
    }
    const stopTimer = timeoutMs ? awakeTimer(timeoutMs, () => { timedOut = true; killTree(child.pid) }) : null
    child.stdout.setEncoding('utf8').on('data', d => {
      stdout += d
      if (watch && !stopped && watch(stdout.slice(-(d.length + 4096)))) { stopped = true; killTree(child.pid) }
    })
    child.stderr.setEncoding('utf8').on('data', d => { stderr += d })
    child.on('error', err => { stderr += String(err) })
    child.on('close', code => {
      stopTimer?.()
      resolve({ code: code ?? -1, stdout, stderr, timedOut, stopped })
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

// How Devin and other CLIs that report no usage windows say they are out of usage. Devin's words are "Your
// daily usage quota has been exhausted", with errorKind resource_exhausted. Read as a crash or a refused
// tool call, it would count against the account.
export const OUT_OF_QUOTA = /out of credits|insufficient credits|quota (has been |is |was )?(exceeded|reached|exhausted|used up)|resource_exhausted/i
export const USAGE_LIMIT = /usage limit|rate[ _-]?limit|limit reached|hit your ([\w-]+ ){0,3}limit|out of (extra )?usage/i
// The CLI's login is gone or expired. Like a limit it says nothing about the work, and every retry fails
// the same way until you sign in again, so the account is out of the run instead of failing the node.
// It is only tested on the CLI's own error output, never on a reply the model wrote, since a task about
// login code can say "unauthorized" in an ordinary answer.
export const SIGNED_OUT = /failed to authenticate|oauth (session|token)[^.]{0,40}expired|session expired and could not be refreshed|not (logged|signed) in\b|please (run [`'"]?\S*\s*)?(log|sign) ?in\b|invalid (api|x-api)[ -]key|authentication_error|\b401\b[^\n]{0,30}unauthori[sz]ed|unauthori[sz]ed[^\n]{0,30}\b401\b|login (has )?expired/i
const signedOut = (who, node, why) => `${who} is signed out at ${node}, so it is out of this run until you sign in again: ${why}`

// `kind` says why a call failed without a limit: denied (a tool call was refused), invalid (no usable
// answer), timeout or exit. The crew moves any of these to the next account for the node.
export class AgentError extends Error {
  constructor(message, stage, { tokens = 0, claudeTokens = 0, costUsd = 0, limited = false, signedOut = false, kind = null, denials = [], windows = null, modelUnavailable = false, extraUsage = null } = {}) {
    super(`${message} See ${stage}`)
    this.stage = stage
    this.tokens = tokens
    this.claudeTokens = claudeTokens
    this.costUsd = costUsd
    this.limited = limited
    // The login is gone or expired: out of the run like a limit, but with no reset time to wait for.
    this.signedOut = signedOut
    this.kind = limited ? null : kind ?? 'exit'
    this.denials = denials
    // Usage windows the provider reported during the call, and whether it turned the model down.
    this.windows = windows
    this.modelUnavailable = modelUnavailable
    // { enabled, using } when the login reported paid extra usage.
    this.extraUsage = extraUsage
  }
}

const failKind = ({ timedOut, denials = [], answered = false }) => (timedOut ? 'timeout' : denials.length ? 'denied' : answered ? 'invalid' : 'exit')

// One trace per run: every node start, finish, attempt, verdict and cost lands here. Totals are
// rebuilt from the file, so a resumed run keeps counting where it stopped.
export class Trace {
  constructor(dir) {
    this.file = path.join(ensureDir(dir), 'trace.jsonl')
    const { costUsd, codexTokens, claudeTokens } = usageFromTrace(readText(this.file))
    this.costUsd = costUsd
    this.codexTokens = codexTokens
    this.claudeTokens = claudeTokens
  }

  // tokens are Codex tokens (as before); claudeTokens count every token a Claude call reports, cached input included.
  usage({ node, account, costUsd = 0, tokens = 0, claudeTokens = 0 }) {
    this.costUsd += costUsd
    this.codexTokens += tokens
    this.claudeTokens += claudeTokens
    this.log({ event: 'usage', node, ...(account ? { account } : {}), costUsd, tokens, ...(claudeTokens ? { claudeTokens } : {}) })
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

// The commands a Claude call ran, from its event stream, in the shape Codex's log gives: what it ran and
// how that exited. Undefined when the output holds no events to read (the plain json format), which is not
// the same as having run nothing.
export function claudeCommands(text) {
  const ran = new Map()
  let events = false
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    if (ev?.type === 'assistant') events = true
    if (!Array.isArray(ev?.message?.content)) continue
    for (const c of ev.message.content) {
      if (c?.type === 'tool_use' && /^(Bash|PowerShell)$/.test(c.name)) ran.set(c.id, { command: c.input?.command ?? '', exitCode: null })
      else if (c?.type === 'tool_result' && ran.has(c.tool_use_id)) ran.get(c.tool_use_id).exitCode = c.is_error ? 1 : 0
    }
  }
  return events ? [...ran.values()] : undefined
}

// What an agent that edits files is told about its time, and what the next attempt is told when one ran
// out. In run 20270101-004802-000c the test writer had its files done, kept rerunning slow suites until
// the 25 minute limit it did not know about, and the retry started over from the same prompt.
const inMinutes = ms => `${Math.max(1, Math.round(ms / 60000))} minutes`
export const timeNote = ms => `\n\nTime: this call is stopped after ${inMinutes(ms)}, and its answer is lost if it is not done by then. Run a slow command, such as a whole test suite, once near the end rather than after every edit.`
export const lateNote = ms => `\n\nAn earlier attempt at this was stopped after ${inMinutes(ms)}, before it answered. Anything it wrote is still in the working directory. Continue from there, do only what is left, and answer well inside the limit.`

export function makeAgents({ cfg, trace }) {
  const minutes = m => m * 60 * 1000

  async function codex({ node, stageDir, cwd, prompt, schema, sandbox = 'read-only', effort = 'medium', account = 'codex', home, model, timeoutMs }) {
    const schemaFile = path.join(stageDir, 'schema.json')
    const answerFile = path.join(stageDir, 'answer.json')
    // Codex still reads its global AGENTS.md, so devcrew's rules lead the prompt and take precedence.
    if (cfg.globalInstructions !== 'keep') prompt = `${nodeRules(cwd, { withProject: false })}\n\nThese rules take precedence over any AGENTS.md.\n\n${prompt}`
    writeText(path.join(stageDir, 'request.txt'), prompt)
    writeText(schemaFile, JSON.stringify(schema))
    const args = ['exec', '--cd', cwd, '--skip-git-repo-check', '--sandbox', sandbox, '--json',
      '--output-schema', schemaFile, '-o', answerFile, '-c', `model_reasoning_effort="${effort}"`]
    if (model ?? cfg.codex?.model) args.push('-m', model ?? cfg.codex.model)
    args.push('-')
    // A second Codex login lives in its own CODEX_HOME.
    const env = { ...OFFLINE_ENV, ...(home ? { CODEX_HOME: home } : {}) }
    timeoutMs ??= minutes(cfg.timeoutMinutes?.codex ?? 25)
    let used = 0
    let late = ''
    for (let attempt = 1; attempt <= 2; attempt++) {
      const started = Date.now()
      try { fs.rmSync(answerFile, { force: true }) } catch { /* fine */ }
      const r = await runProcess(resolveCli('codex'), args, { cwd, input: prompt + late, env, unset: BILLING_KEYS, timeoutMs })
      if (r.timedOut) late = lateNote(timeoutMs)
      writeText(path.join(stageDir, 'events.jsonl'), r.stdout)
      writeText(path.join(stageDir, 'stderr.log'), r.stderr)
      const parsed = parseCodexEvents(r.stdout)
      const { commands } = parsed
      // Subagents Codex spawns are billed too, but only their parent shows up in --json.
      const sessions = { since: started, ...(home ? { root: path.join(home, 'sessions') } : {}) }
      const spawned = subagentTokens(parsed.threadId, sessions)
      const windows = sessionWindows(parsed.threadId, sessions)
      const tokens = parsed.tokens + spawned
      used += tokens
      const ok = r.code === 0 && fs.existsSync(answerFile)
      trace.log({ node, agent: account, attempt, ok, ms: Date.now() - started, tokens, subagentTokens: spawned, effort, model: model ?? cfg.codex?.model ?? null, timedOut: r.timedOut, ...(windows ? { windows } : {}) })
      if (ok) {
        try {
          return { answer: JSON.parse(readText(answerFile)), commands, tokens: used, windows }
        } catch { /* malformed answer: retry */ }
      }
      const why = parsed.error || tail(r.stderr, 300)
      if (USAGE_LIMIT.test(why)) throw new AgentError(`${account} hit its usage limit at ${node}: ${why}`, stageDir, { tokens: used, limited: true, windows })
      if (SIGNED_OUT.test(why)) throw new AgentError(signedOut(account, node, why), stageDir, { tokens: used, limited: true, signedOut: true, windows })
      if (model && MODEL_UNAVAILABLE.test(why)) throw new AgentError(`${account} cannot use model ${model} at ${node}: ${why}`, stageDir, { tokens: used, kind: 'model', modelUnavailable: true, windows })
      if (attempt === 2) throw new AgentError(`${account} failed at ${node} (exit ${r.code}${r.timedOut ? ', timed out' : ''}): ${why}`, stageDir, { tokens: used, kind: failKind({ timedOut: r.timedOut, answered: ok }), windows })
    }
  }

  async function claude({ node, stageDir, account, cwd, prompt, schema, tools, allowedTools, disallowedTools, permissionMode, addDirs = [], resume, effort, configDir, model, timeoutMs }) {
    prompt += shellNote(allowedTools)
    writeText(path.join(stageDir, 'request.txt'), prompt)
    // stream-json ends with the same result object as json, and also reports the usage windows.
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config']
    if (effort) args.push('--effort', effort)
    if (schema) args.push('--json-schema', JSON.stringify(schema))
    if (tools !== undefined) args.push('--tools', tools)
    if (allowedTools?.length) args.push('--allowedTools', ...allowedTools)
    if (disallowedTools?.length) args.push('--disallowedTools', ...disallowedTools)
    if (permissionMode) args.push('--permission-mode', permissionMode)
    for (const dir of addDirs) args.push('--add-dir', dir)
    if (resume) args.push('--resume', resume)
    if (model) args.push('--model', model)
    // Each Claude login lives in its own config directory; the default one needs none.
    const env = { ...OFFLINE_ENV, ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}) }
    if (cfg.globalInstructions !== 'keep') {
      // Hides every CLAUDE.md, the project's too, so nodeRules passes the project's back in.
      env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = '1'
      // Personal skills and commands too: their listing is about 5k tokens of every session's opening,
      // and a node has no use for them.
      args.push('--disable-slash-commands')
      const rulesFile = path.join(stageDir, 'rules.md')
      writeText(rulesFile, nodeRules(cwd))
      args.push('--append-system-prompt-file', rulesFile)
    }
    timeoutMs ??= minutes(cfg.timeoutMinutes?.builder ?? 40)
    let spent = 0
    let spentTokens = 0
    let late = ''
    for (let attempt = 1; attempt <= 2; attempt++) {
      const started = Date.now()
      // Past its plan's window a login with extra usage turned on bills the card instead of stopping.
      // Unless the config allows that, the first sign of it ends the call.
      const watch = cfg.extraUsage === 'allow' ? undefined : text => USING_EXTRA.test(text)
      const r = await runProcess(resolveCli('claude'), args, { cwd, input: prompt + late, env, unset: BILLING_KEYS, timeoutMs, watch })
      if (r.timedOut) late = lateNote(timeoutMs)
      writeText(path.join(stageDir, 'result.json'), r.stdout)
      writeText(path.join(stageDir, 'stderr.log'), r.stderr)
      let result = null
      for (const line of r.stdout.trim().split(/\r?\n/).reverse()) {
        try {
          const ev = JSON.parse(line)
          if (ev && (ev.type === 'result' || ev.type === undefined)) { result = ev; break }
        } catch { /* keep looking */ }
      }
      const windows = claudeWindows(r.stdout)
      const extraUsage = claudeOverage(r.stdout)
      const answer = result && !result.is_error ? (schema ? result.structured_output : result.result) : null
      const cost = result?.total_cost_usd ?? 0
      const u = result?.usage ?? {}
      const toks = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0)
      const denials = (result?.permission_denials ?? []).map(d => `${d.tool_name}: ${JSON.stringify(d.tool_input ?? {}).slice(0, 200)}`)
      const ranOn = Object.keys(result?.modelUsage ?? {})[0] ?? model ?? null
      trace.log({ node, agent: account, attempt, ok: answer != null && !r.stopped, ms: Date.now() - started, costUsd: cost, claudeTokens: toks, turns: result?.num_turns, denials, model: ranOn, timedOut: r.timedOut, ...(windows ? { windows } : {}), ...(r.stopped ? { stoppedForExtraUsage: true } : {}) })
      if (r.stopped) {
        const when = extraUsage?.resetsAt ? ` ${untilText(extraUsage.resetsAt)}` : ''
        throw new AgentError(`${account} reached the end of its plan's usage and began billing paid extra usage at ${node}, so devcrew stopped the call. It takes no work until its window resets${when}. Set "extraUsage": "allow" in the config to let runs spend extra usage.`, stageDir, { costUsd: spent + cost, claudeTokens: spentTokens + toks, limited: true, windows, extraUsage })
      }
      if (answer != null) {
        writeText(path.join(stageDir, 'handoff.txt'), typeof answer === 'string' ? answer : JSON.stringify(answer, null, 2))
        return { answer, sessionId: result.session_id, costUsd: spent + cost, claudeTokens: spentTokens + toks, turns: result.num_turns ?? 0, denials, windows, model: ranOn, extraUsage, commands: claudeCommands(r.stdout) }
      }
      spent += cost
      spentTokens += toks
      const who = account
      const why = tail(`${result?.result ?? ''} ${result?.error ?? ''} ${r.stderr}`.trim(), 300)
      if (USAGE_LIMIT.test(why)) throw new AgentError(`${who} hit its usage limit at ${node}: ${why}`, stageDir, { costUsd: spent, claudeTokens: spentTokens, limited: true, windows })
      // An ordinary result's text is the model's reply; only an error result or stderr can be the login.
      const loginWhy = result && !result.is_error ? `${result.error ?? ''} ${r.stderr}` : why
      if (SIGNED_OUT.test(loginWhy)) throw new AgentError(signedOut(who, node, tail(loginWhy.trim(), 300)), stageDir, { costUsd: spent, claudeTokens: spentTokens, limited: true, signedOut: true, windows })
      // The login does not offer this model: the crew retries the account on its default model.
      if (model && (result?.api_error_status === 404 || MODEL_UNAVAILABLE.test(why))) {
        throw new AgentError(`${who} cannot use model ${model} at ${node}: ${why}`, stageDir, { costUsd: spent, claudeTokens: spentTokens, kind: 'model', modelUnavailable: true, windows })
      }
      if (attempt === 2) {
        throw new AgentError(`${who} failed at ${node} (exit ${r.code}${r.timedOut ? ', timed out' : ''}): ${why}.`, stageDir, { costUsd: spent, claudeTokens: spentTokens, denials, windows, kind: failKind({ timedOut: r.timedOut, denials, answered: r.code === 0 && result != null }) })
      }
    }
  }

  // CLIs without a JSON-schema flag answer in text. The prompt carries the schema, the harness pulls the
  // last JSON object out of the output and checks it against the schema, and one retry gets the problems.
  async function textAgent({ who, program, args, node, stageDir, cwd, prompt, schema, account, timeoutMs, promptFile, unset }) {
    if (cfg.globalInstructions !== 'keep') prompt = `${nodeRules(cwd)}\n\nThese rules take precedence over any AGENTS.md or personal rules file.\n\n${prompt}`
    const answerRule = schema
      ? `\n\nAnswer with only one JSON object, no prose and no code fences, matching this JSON schema:\n${JSON.stringify(schema)}`
      : ''
    timeoutMs ??= minutes(40)
    let request = `${prompt}${answerRule}`
    for (let attempt = 1; attempt <= 2; attempt++) {
      writeText(path.join(stageDir, 'request.txt'), request)
      writeText(promptFile, request)
      const started = Date.now()
      const r = await runProcess(program, args, { cwd, env: OFFLINE_ENV, unset, timeoutMs })
      writeText(path.join(stageDir, 'stdout.log'), r.stdout)
      writeText(path.join(stageDir, 'stderr.log'), r.stderr)
      const denials = (r.stderr.match(/rejected a tool call[^\r\n]*/gi) ?? []).map(d => `${who}: ${d}`)
      const answer = schema ? extractJson(r.stdout) : r.stdout.trim() || null
      const problems = schema && answer ? validate(schema, answer) : []
      const ok = r.code === 0 && answer != null && !problems.length
      trace.log({ node, agent: account, attempt, ok, ms: Date.now() - started, denials, timedOut: r.timedOut, problems: problems.slice(0, 5) })
      if (ok) {
        writeText(path.join(stageDir, 'handoff.txt'), typeof answer === 'string' ? answer : JSON.stringify(answer, null, 2))
        return { answer, costUsd: 0, tokens: 0, turns: 0, denials, commands: [] }
      }
      const why = tail(`${r.stderr}\n${r.stdout}`.trim(), 300)
      // Output from a run that exited cleanly is the model's reply, which may be about quotas or logins, so
      // then only stderr can be the CLI speaking for the account.
      const own = r.code === 0 ? tail(r.stderr.trim(), 300) : why
      if (USAGE_LIMIT.test(why) || OUT_OF_QUOTA.test(own)) {
        throw new AgentError(`${account} hit its usage limit at ${node}: ${why}`, stageDir, { limited: true })
      }
      if (SIGNED_OUT.test(own)) throw new AgentError(signedOut(account, node, own), stageDir, { limited: true, signedOut: true })
      // A refused tool call is refused again on retry, so it goes straight back to the crew.
      if (attempt === 2 || (denials.length && answer == null)) {
        const detail = denials.length && answer == null ? denials.slice(0, 3).join('; ') : problems.length ? problems.slice(0, 3).join('; ') : why
        throw new AgentError(`${account} failed at ${node} (exit ${r.code}${r.timedOut ? ', timed out' : ''}): ${detail}`, stageDir, { denials, kind: failKind({ timedOut: r.timedOut, denials: answer == null ? denials : [], answered: answer != null || r.code === 0 }) })
      }
      request = r.timedOut ? `${prompt}${lateNote(timeoutMs)}${answerRule}`
        : `${prompt}${answerRule}\n\nYour previous answer could not be used: ${problems.length ? problems.slice(0, 8).join('; ') : 'it held no JSON object'}. Do the task, then answer with only the JSON object.`
    }
  }

  // Devin: print mode with a prompt file. Writes run in "smart" mode (edits auto-approved, commands
  // cleared by Devin's own safety check); everything else in "auto" (read-only tools only).
  async function devin({ node, stageDir, cwd, prompt, schema, access = 'read', account = 'devin', model, timeoutMs }) {
    const promptFile = path.join(stageDir, 'prompt.txt')
    const args = ['-p', '--prompt-file', promptFile, '--permission-mode', access === 'write' ? 'smart' : 'auto', '--respect-workspace-trust', 'false']
    if (model) args.push('--model', model)
    return textAgent({ who: 'Devin', program: resolveCli('devin'), args, node, stageDir, cwd, prompt, schema, account, timeoutMs, promptFile, unset: BILLING_KEYS })
  }

  // Any other agent CLI: "command" is the program and its arguments, with {prompt_file}, {cwd} and
  // {model} filled in; "args" adds arguments per access level, for example { "write": ["--auto"] }.
  async function command({ node, stageDir, cwd, prompt, schema, access = 'read', account, model, timeoutMs, command: template, args: extra }) {
    const promptFile = path.join(stageDir, 'prompt.txt')
    const fill = s => String(s).replaceAll('{prompt_file}', promptFile).replaceAll('{cwd}', cwd).replaceAll('{model}', model ?? '')
    const [program, ...rest] = template.map(fill)
    const args = [...rest, ...(extra?.[access] ?? []).map(fill)]
    return textAgent({ who: account, program: /[\\/]/.test(program) ? [program] : resolveCli(program), args, node, stageDir, cwd, prompt, schema, account, timeoutMs, promptFile })
  }

  return { codex, claude, devin, command }
}
