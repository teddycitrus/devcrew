import { PROVIDERS, NODE_ROLES, rank, rolePool, builderPool, score, loadUsage, refreshCodexWindows, recordLimit, clearLimit, recordSignedOut, clearSignedOut, recordWindows, recordExtraUsage, billsExtra, markModelUnavailable, tierOf, NEARLY_OUT } from './accounts.mjs'
import { modelFor, ladderFor, usedShare } from './models.mjs'
import { measuredStrengths } from './measure.mjs'
import { calibratedScores } from './calibration.mjs'
import { windowRise } from './budget.mjs'
import { allowRules, denyRules } from './checks.mjs'
import { isWindows } from './util.mjs'
import { lateNote, timeNote } from './harness.mjs'

export { NODE_ROLES }

// The built-in tools a writing run node gets (tests and their repairs, units, the integration review).
// The CLI's full default set also loads the subagent, skill, scheduling, workflow and web tools with
// their listings, which node-rules.md rules out and no run node calls. That is about 20,000 tokens in
// every such session: it opens at about 37,000 tokens with the default set and about 17,000 with this
// list, and the opening is written to the cache again whenever the session's prefix is not warm, which
// is every session of a run started more than an hour after the last. The improver keeps the default set.
const WRITE_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', ...(isWindows ? ['PowerShell'] : [])].join(',')
const RUN_WRITERS = new Set(['tests', 'tests-fix', 'tests-revise', 'unit', 'review'])

// The crew turns a role request into a call on one account. It picks the best account for the role
// that still has usage, spreads builders across accounts, keeps a unit on the account that started
// it, keeps the reviewer off the builder's account, and moves work to the next account when one hits
// its usage limit or fails the call for a reason of its own. Run code asks for roles; only this file
// knows which provider answers.

export const roleOf = node => NODE_ROLES[kindOf(node)] ?? ['architect', 'read']
const kindOf = node => String(node).split(':')[0]

export function createCrew({ roster, raw, cfg = {}, trace, say = () => {}, now = () => new Date(), startWindows = null, steady = process.env.DEVCREW_EVAL === '1' }) {
  const usage = refreshCodexWindows(roster, loadUsage())
  // Limits hit in this run exclude the account. Limits remembered from earlier runs only send it to the
  // back of the line: the reset time is often a guess, and a resume should still try it if nothing else can.
  const down = new Map()
  const cooling = new Map()
  const inflight = new Map()
  // Accounts that failed a node kind in this run, for reasons other than a limit, go last for that kind.
  const failedAt = new Map()
  const tally = new Map(roster.accounts.map(a => [a.id, { calls: 0, costUsd: 0, tokens: 0, claudeTokens: 0, limited: null, models: new Set() }]))
  // steady: benchmark and calibration runs keep models and ranking fixed, so they compare harnesses or
  // accounts, not usage levels.
  // How each account has done each role in your recent runs; cfg.measuredStrengths: false turns it off.
  const measured = steady || cfg.measuredStrengths === false ? {} : measuredStrengths()
  // What dc calibrate measured adjusts the built-in guess for that account and role.
  const calibrated = steady || cfg.measuredStrengths === false ? {} : calibratedScores(roster.accounts, { usage })
  const modelUsage = () => (steady
    ? Object.fromEntries(Object.entries(usage).map(([id, u]) => [id, { unavailableModels: u.unavailableModels }]))
    : usage)
  const nearlyOut = id => {
    const used = usedShare(usage[id], now())
    return used != null && used >= NEARLY_OUT ? `nearly out of usage (${Math.round(used * 100)} percent of a window used)` : null
  }
  // Usage budgets. usagePercent (the run's budget, or an account's maxUsagePercent, whichever is lower)
  // is a ceiling on any live window; usagePoints caps how many percentage points of a window this run may
  // use. An account past either takes no more work in this run, and a role left with no account pauses
  // the run until you raise the budget or the window resets.
  const live = windows => Object.fromEntries(Object.entries(windows ?? {}).filter(([, w]) => w && typeof w.used === 'number' && (!w.resetsAt || new Date(w.resetsAt) > now())))
  const start = { ...(startWindows ?? {}) }
  for (const a of roster.accounts) if (!start[a.id] && usage[a.id]?.windows) start[a.id] = live(usage[a.id].windows)
  const capsOf = a => {
    const pct = [a.maxUsagePercent, cfg.budget?.usagePercent].filter(Number.isFinite)
    return { ceiling: pct.length ? Math.min(...pct) : null, points: Number.isFinite(cfg.budget?.usagePoints) ? cfg.budget.usagePoints : null }
  }
  const riseOf = id => windowRise(start[id], live(usage[id]?.windows))
  const overBudget = a => {
    const { ceiling, points } = capsOf(a)
    const used = usedShare(usage[a.id], now())
    if (ceiling != null && used != null && used * 100 >= ceiling) return `at ${Math.round(used * 100)} percent of a usage window, over its ${ceiling} percent budget`
    const top = Math.max(0, ...Object.values(riseOf(a.id)))
    if (points != null && top * 100 >= points) return `used ${Math.round(top * 100)} points of a usage window in this run, over the ${points}-point budget`
    return null
  }
  const checkBudget = a => {
    const why = overBudget(a)
    if (!why || down.has(a.id)) return
    down.set(a.id, why)
    tally.get(a.id).limited = why
    trace?.log({ node: `${a.id}-budget`, account: a.id, reason: why })
    say(`${a.label} is ${why}, so it takes no more work in this run.`)
  }
  // A benchmark run must run on the accounts it was given, in their order, or it measures the account
  // instead of the harness. So there an account nearly out of usage is out, and a role left with no
  // account pauses the run (evolve then pauses the campaign) rather than moving the work elsewhere.
  const outOfRun = (a, why) => {
    down.set(a.id, why)
    tally.get(a.id).limited = why
    trace?.log({ node: `${a.id}-out`, account: a.id, reason: why })
  }
  // Spending real money is never a fallback: an account that would bill extra usage is out of the run.
  const checkExtra = a => {
    const why = billsExtra(usage[a.id], cfg, now())
    if (!why || down.has(a.id)) return false
    down.set(a.id, why)
    tally.get(a.id).limited = why
    trace?.log({ node: `${a.id}-extra-usage`, account: a.id, reason: why })
    say(`${a.label} is ${why}, so it takes no more work in this run.`)
    return true
  }
  for (const a of roster.accounts) {
    if (checkExtra(a)) continue
    const until = usage[a.id]?.limitedUntil
    if (until && new Date(until) > now()) cooling.set(a.id, `limited in an earlier run until about ${new Date(until).toLocaleString()}`)
    else if (nearlyOut(a.id)) (steady ? outOfRun(a, nearlyOut(a.id)) : cooling.set(a.id, nearlyOut(a.id)))
    checkBudget(a)
  }
  const opts = () => ({ usage: steady ? modelUsage() : usage, now: now(), measured, calibrated })
  // Keep the in-memory view and usage.json in step with what the providers report.
  const noteWindows = (acct, windows, extra) => {
    if (extra && usage[acct.id]?.extraUsage !== extra.enabled) {
      usage[acct.id] = { ...(usage[acct.id] ?? {}), extraUsage: extra.enabled }
      recordExtraUsage(acct.id, extra.enabled)
    }
    if (!windows) return
    usage[acct.id] = { ...(usage[acct.id] ?? {}), windows }
    recordWindows(acct.id, windows, now())
    if (checkExtra(acct)) return
    // The first report from an account with no earlier snapshot is its baseline for this run.
    if (!start[acct.id] || !Object.keys(start[acct.id]).length) start[acct.id] = live(windows)
    checkBudget(acct)
    const why = nearlyOut(acct.id)
    if (why && steady && !down.has(acct.id)) {
      outOfRun(acct, why)
      say(`${acct.label} is ${why}, so this benchmark run takes no more work from it.`)
    } else if (why && !steady && !cooling.has(acct.id)) {
      cooling.set(acct.id, why)
      say(`${acct.label} is ${why}, so other accounts go first.`)
    }
  }
  const allowFallback = (acct, role) => !(cfg.fallback === 'pause'
    || (acct.provider === 'codex' && cfg.codexFallback === 'pause')
    || (role === 'outsider' && cfg.proFallback === 'pause'))

  // Independence: a reviewer or test writer on a different provider than the work it judges.
  const independent = (list, req) => {
    const avoid = new Set(req.avoid ?? [])
    if (!avoid.size) return list
    const avoidProviders = new Set([...avoid].map(id => roster.accounts.find(a => a.id === id)?.provider).filter(Boolean))
    const other = list.filter(a => !avoidProviders.has(a.provider))
    const sameProvider = list.filter(a => avoidProviders.has(a.provider) && !avoid.has(a.id))
    return [...other, ...sameProvider, ...list.filter(a => avoid.has(a.id))]
  }

  // Builders spread: free accounts first, by score per unit they are already building.
  const spread = (list, role) => {
    const load = a => (inflight.get(a.id) ?? 0)
    const byLoad = (a, b) => score(b, role, opts()) / (1 + load(b)) - score(a, role, opts()) / (1 + load(a))
    return [...list.filter(a => load(a) < a.concurrency).sort(byLoad), ...list.filter(a => load(a) >= a.concurrency).sort(byLoad)]
  }

  const candidates = (role, req) => {
    const up = a => !down.has(a.id)
    // An account set to pause on its limit keeps its place: nothing else may take its work.
    const limited = a => cooling.has(a.id) && allowFallback(a, role)
    const failed = a => Boolean(failedAt.get(kindOf(req.node))?.has(a.id)) && allowFallback(a, role)
    // A roles list (or the builder pool) is the whole pool. Accounts outside it cover only a pool whose
    // every account is down or limited, and avoid and spread reorder only within each part. A pool
    // without a roles list (builders by score) also opens once its accounts failed this node kind.
    const named = Boolean(roster.roles?.[role]?.length)
    const pool = (role === 'builder' ? builderPool(roster, opts()) : rolePool(roster, role, opts())).filter(up)
    const out = a => limited(a) || (!named && failed(a))
    const outside = steady || pool.some(a => !out(a)) ? [] : rank(roster, role, opts()).filter(a => up(a) && !pool.includes(a))
    const order = part => (role === 'builder' ? spread(independent(part, req), role) : independent(part, req))
    let list = [...order(pool), ...order(outside)]
    const pinned = role === 'builder' && list.find(a => a.id === req.pin)
    if (pinned) list = [pinned, ...list.filter(a => a !== pinned)]
    const ok = a => !limited(a) && !failed(a)
    return [...list.filter(ok), ...list.filter(a => limited(a) && !failed(a)), ...list.filter(failed)]
  }

  // The integration review runs only after every deterministic check is green and judges by running
  // commands, so on a Claude account it takes the main model where the plan would give it the top one.
  // A model pinned on the account or for the reviewer still wins; other providers are unchanged.
  // Split and replan also take the main model: they cut an already written spec into units whose
  // ownership the gate checks, so the top model's rate buys little there. The spec keeps the top model.
  const MAIN_KINDS = new Set(['review', 'split', 'replan'])
  const pickModel = (acct, role, req) => {
    const m = modelFor(acct, role, { tierOf, usage: modelUsage(), now: now() })
    if (acct.provider !== 'claude' || !MAIN_KINDS.has(kindOf(req.node)) || acct.model || acct.models?.[role] || acct.models?.heavy) return m
    const ladder = ladderFor(acct)
    const refused = new Set(modelUsage()[acct.id]?.unavailableModels ?? [])
    return ladder && m === ladder.top && !refused.has(ladder.main) ? ladder.main : m
  }

  // Provider-specific arguments for one request.
  const translate = (acct, role, access, req, late) => {
    // The devcrew 2 key codex.model still pins every Codex account that sets no model of its own.
    const model = (acct.provider === 'codex' && !acct.model && cfg.codex?.model) || pickModel(acct, role, req)
    const base = { node: req.node, stageDir: req.stageDir, cwd: req.cwd, prompt: req.prompt, schema: req.schema, effort: req.effort, account: acct.id, model: model ?? undefined, timeoutMs: req.timeoutMs ?? (cfg.timeoutMinutes?.[role] ?? 25) * 60000 }
    const resumable = req.resume && req.pin === acct.id && PROVIDERS[acct.provider].resume
    if (req.resume && !resumable) base.prompt = req.freshPrompt ?? req.prompt
    if (access === 'write') base.prompt += timeNote(base.timeoutMs)
    // Another account ran out of time on this node, in the same working directory.
    if (late) base.prompt += lateNote(base.timeoutMs)
    if (acct.provider === 'codex') return { ...base, home: acct.home, sandbox: access === 'write' ? 'workspace-write' : 'read-only' }
    if (acct.provider === 'claude') {
      const allowed = access === 'write' ? allowRules(req.checks ?? []) : []
      return {
        ...base, configDir: acct.configDir, resume: resumable ? req.resume : undefined,
        tools: { none: '', web: 'WebSearch,WebFetch', read: 'Read,Glob,Grep', write: RUN_WRITERS.has(kindOf(req.node)) ? WRITE_TOOLS : undefined }[access],
        permissionMode: access === 'write' ? 'acceptEdits' : undefined,
        allowedTools: allowed, disallowedTools: denyRules(allowed),
      }
    }
    return { ...base, access, command: acct.command, args: acct.args }
  }

  async function ask(req) {
    const [role, access] = req.role ? [req.role, req.access ?? roleOf(req.node)[1]] : roleOf(req.node)
    const tried = []
    let limitErr = null
    let late = false
    for (;;) {
      const list = candidates(role, req).filter(a => !tried.includes(a.id))
      const acct = list[0]
      if (!acct) {
        const why = tried.length ? `every account for ${role} work is at its usage limit or budget` : `no account can take ${role} work`
        const err = new Error(`${why} (${[...down.entries()].map(([id, r]) => `${id}: ${r}`).join('; ') || 'none enabled'})`)
        err.limited = true
        throw err
      }
      tried.push(acct.id)
      req.onStart?.(acct)
      inflight.set(acct.id, (inflight.get(acct.id) ?? 0) + 1)
      const t = tally.get(acct.id)
      t.calls++
      const args = translate(acct, role, access, req, late)
      try {
        const r = await raw[acct.provider](args)
        if (cooling.delete(acct.id)) clearLimit(acct.id)
        // The login works. usage.json is checked every time, since another run may have marked it.
        clearSignedOut(acct.id)
        delete usage[acct.id]?.signedOutAt
        failedAt.get(kindOf(req.node))?.delete(acct.id)
        noteWindows(acct, r.windows, r.extraUsage)
        if (r.model ?? args.model) t.models.add(r.model ?? args.model)
        t.costUsd += r.costUsd ?? 0
        t.tokens += r.tokens ?? 0
        t.claudeTokens += r.claudeTokens ?? 0
        trace?.usage({ node: req.node, account: acct.id, costUsd: r.costUsd ?? 0, tokens: r.tokens ?? 0, claudeTokens: r.claudeTokens ?? 0 })
        return { ...r, account: acct.id, accountLabel: acct.label, provider: acct.provider, viaMax: acct.provider !== 'codex' }
      } catch (err) {
        t.costUsd += err.costUsd ?? 0
        t.tokens += err.tokens ?? 0
        t.claudeTokens += err.claudeTokens ?? 0
        trace?.usage({ node: req.node, account: acct.id, costUsd: err.costUsd ?? 0, tokens: err.tokens ?? 0, claudeTokens: err.claudeTokens ?? 0 })
        noteWindows(acct, err.windows, err.extraUsage)
        // The login turned the model down: remember it and try the same account on its next model.
        if (err.modelUnavailable && args.model) {
          markModelUnavailable(acct.id, args.model)
          usage[acct.id] = { ...(usage[acct.id] ?? {}), unavailableModels: [...new Set([...(usage[acct.id]?.unavailableModels ?? []), args.model])] }
          trace?.log({ node: `${acct.id}-model`, at: req.node, account: acct.id, model: args.model, reason: err.message })
          say(`${acct.label} cannot use ${args.model}, so it retries on ${pickModel(acct, role, req) ?? 'its default model'}.`)
          tried.pop()
          continue
        }
        // A failure of the account's own (a refused tool call, no usable answer, a crash or timeout) moves
        // the node to the next candidate. Each account is tried once per call, so a task that fails
        // everywhere stops after one pass. Errors without a kind come from devcrew itself and stop here.
        if (!err.limited) {
          if (!err.kind) throw err
          late ||= err.kind === 'timeout'
          if (!failedAt.has(kindOf(req.node))) failedAt.set(kindOf(req.node), new Set())
          failedAt.get(kindOf(req.node)).add(acct.id)
          const next = allowFallback(acct, role) ? candidates(role, req).filter(a => !tried.includes(a.id))[0] : null
          trace?.log({ node: `${acct.id}-fallback`, at: req.node, account: acct.id, to: next?.id ?? null, kind: err.kind, reason: err.message })
          // With no account left, a limit hit earlier in this call pauses the run, since a resume can retry it.
          if (!next) throw limitErr ?? err
          say(`${acct.label} failed its ${role} work at ${req.node} (${err.kind}), so ${next.label} takes it.`)
          continue
        }
        limitErr = err
        down.set(acct.id, err.message)
        t.limited = err.message
        // A signed-out login has no reset time to remember, only since when; the next run tries it again.
        if (err.signedOut) usage[acct.id] = { ...(usage[acct.id] ?? {}), signedOutAt: recordSignedOut(acct.id, now()).signedOutAt }
        else recordLimit(acct.id, err.message, now())
        const next = allowFallback(acct, role) ? candidates(role, req).filter(a => !tried.includes(a.id))[0] : null
        trace?.log({ node: `${acct.id}-fallback`, at: req.node, account: acct.id, to: next?.id ?? null, reason: err.message, ...(err.signedOut ? { signedOut: true } : {}) })
        if (!next) throw err
        say(err.signedOut
          ? `${acct.label} is signed out, so ${next.label} takes its ${role} work for the rest of this run. Sign ${acct.label} in again before the next run.`
          : `${acct.label} hit its usage limit, so ${next.label} takes its ${role} work for the rest of this run.`)
      } finally {
        inflight.set(acct.id, (inflight.get(acct.id) ?? 1) - 1)
      }
    }
  }

  return {
    ask,
    // Who would take a role right now, for progress messages.
    label: (role, req = {}) => candidates(role, req)[0]?.label ?? 'No account',
    isDown: id => down.has(id),
    downList: () => [...down.entries(), ...cooling.entries()],
    tallies: () => roster.accounts.map(a => ({ id: a.id, label: a.label, provider: a.provider, ...tally.get(a.id), models: [...tally.get(a.id).models] })),
    // Usage windows at the start of the run (saved with the run, so a resume measures from the same
    // point), where each account stands now, and how far each window rose in between.
    windowsAtStart: () => start,
    windowsNow: () => Object.fromEntries(roster.accounts.map(a => [a.id, live(usage[a.id]?.windows)])),
    windowRises: () => Object.fromEntries(roster.accounts.map(a => [a.id, riseOf(a.id)])),
    measured,
    // What this crew ranks accounts by, for code that ranks them outside it.
    scoring: opts,
    roster,
  }
}
