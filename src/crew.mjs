import { PROVIDERS, rank, builderPool, score, loadUsage, recordLimit, clearLimit } from './accounts.mjs'
import { allowRules, denyRules } from './checks.mjs'

// The crew turns a role request into a call on one account. It picks the best account for the role
// that still has usage, spreads builders across accounts, keeps a unit on the account that started
// it, keeps the reviewer off the builder's account, and moves work to the next account when one hits
// its usage limit. Run code asks for roles; only this file knows which provider answers.

// Each node's role and what it may touch: none (no tools), web, read, or write.
export const NODE_ROLES = {
  spec: ['architect', 'read'], split: ['architect', 'read'], replan: ['architect', 'read'],
  tests: ['tester', 'write'], 'tests-fix': ['tester', 'write'], 'tests-revise': ['tester', 'write'],
  'unit-review': ['reviewer', 'read'], review: ['reviewer', 'write'],
  unit: ['builder', 'write'], acceptance: ['outsider', 'web'], scenarios: ['outsider', 'none'],
  walkthrough: ['outsider', 'none'], learn: ['learner', 'none'], improve: ['improver', 'write'],
}
export const roleOf = node => NODE_ROLES[String(node).split(':')[0]] ?? ['architect', 'read']

export function createCrew({ roster, raw, cfg = {}, trace, say = () => {}, now = () => new Date() }) {
  const usage = loadUsage()
  // Limits hit in this run exclude the account. Limits remembered from earlier runs only send it to the
  // back of the line: the reset time is often a guess, and a resume should still try it if nothing else can.
  const down = new Map()
  const cooling = new Map()
  const inflight = new Map()
  const tally = new Map(roster.accounts.map(a => [a.id, { calls: 0, costUsd: 0, tokens: 0, limited: null }]))
  for (const a of roster.accounts) {
    const until = usage[a.id]?.limitedUntil
    if (until && new Date(until) > now()) cooling.set(a.id, `limited in an earlier run until about ${new Date(until).toLocaleString()}`)
  }
  const opts = () => ({ usage, now: now() })
  const allowFallback = (acct, role) => !(cfg.fallback === 'pause'
    || (acct.provider === 'codex' && cfg.codexFallback === 'pause')
    || (role === 'outsider' && cfg.proFallback === 'pause'))

  const candidates = (role, req) => {
    const up = a => !down.has(a.id)
    let list = role === 'builder' ? builderPool(roster, opts()).filter(up) : rank(roster, role, opts()).filter(up)
    // Builders outside the pool cover only for a pool that is entirely out of usage.
    if (role === 'builder' && !list.length) list = rank(roster, role, opts()).filter(up)
    // Independence: a reviewer or test writer on a different provider than the work it judges.
    const avoid = new Set(req.avoid ?? [])
    const avoidProviders = new Set((req.avoid ?? []).map(id => roster.accounts.find(a => a.id === id)?.provider).filter(Boolean))
    if (avoid.size) {
      const other = list.filter(a => !avoidProviders.has(a.provider))
      const sameProvider = list.filter(a => avoidProviders.has(a.provider) && !avoid.has(a.id))
      list = [...other, ...sameProvider, ...list.filter(a => avoid.has(a.id))]
    }
    if (role === 'builder') {
      const pinned = list.find(a => a.id === req.pin)
      const load = a => (inflight.get(a.id) ?? 0)
      const free = list.filter(a => load(a) < a.concurrency)
      const pool = (free.length ? free : list).slice().sort((a, b) => score(b, role, opts()) / (1 + load(b)) - score(a, role, opts()) / (1 + load(a)))
      list = pinned ? [pinned, ...pool.filter(a => a !== pinned)] : pool
    }
    // An account set to pause on its limit keeps its place: nothing else may take its work.
    const demoted = a => cooling.has(a.id) && allowFallback(a, role)
    return [...list.filter(a => !demoted(a)), ...list.filter(demoted)]
  }

  // Provider-specific arguments for one request.
  const translate = (acct, role, access, req) => {
    const base = { node: req.node, stageDir: req.stageDir, cwd: req.cwd, prompt: req.prompt, schema: req.schema, effort: req.effort, account: acct.id, model: acct.model ?? undefined, timeoutMs: req.timeoutMs ?? (cfg.timeoutMinutes?.[role] ?? 25) * 60000 }
    const resumable = req.resume && req.pin === acct.id && PROVIDERS[acct.provider].resume
    if (req.resume && !resumable) base.prompt = req.freshPrompt ?? req.prompt
    if (acct.provider === 'codex') return { ...base, home: acct.home, sandbox: access === 'write' ? 'workspace-write' : 'read-only' }
    if (acct.provider === 'claude') {
      const allowed = access === 'write' ? allowRules(req.checks ?? []) : []
      return {
        ...base, configDir: acct.configDir, resume: resumable ? req.resume : undefined,
        tools: { none: '', web: 'WebSearch,WebFetch', read: 'Read,Glob,Grep', write: undefined }[access],
        permissionMode: access === 'write' ? 'acceptEdits' : undefined,
        allowedTools: allowed, disallowedTools: denyRules(allowed),
      }
    }
    return { ...base, access, command: acct.command, args: acct.args }
  }

  async function ask(req) {
    const [role, access] = req.role ? [req.role, req.access ?? roleOf(req.node)[1]] : roleOf(req.node)
    const tried = []
    for (;;) {
      const list = candidates(role, req).filter(a => !tried.includes(a.id))
      const acct = list[0]
      if (!acct) {
        const why = tried.length ? `every account for ${role} work is at its usage limit` : `no account can take ${role} work`
        const err = new Error(`${why} (${[...down.entries()].map(([id, r]) => `${id}: ${r}`).join('; ') || 'none enabled'})`)
        err.limited = true
        throw err
      }
      tried.push(acct.id)
      req.onStart?.(acct)
      inflight.set(acct.id, (inflight.get(acct.id) ?? 0) + 1)
      const t = tally.get(acct.id)
      t.calls++
      try {
        const r = await raw[acct.provider](translate(acct, role, access, req))
        if (cooling.delete(acct.id)) clearLimit(acct.id)
        t.costUsd += r.costUsd ?? 0
        t.tokens += r.tokens ?? 0
        trace?.usage({ node: req.node, costUsd: r.costUsd ?? 0, tokens: r.tokens ?? 0 })
        return { ...r, account: acct.id, accountLabel: acct.label, provider: acct.provider, viaMax: acct.provider !== 'codex' }
      } catch (err) {
        t.costUsd += err.costUsd ?? 0
        t.tokens += err.tokens ?? 0
        trace?.usage({ node: req.node, costUsd: err.costUsd ?? 0, tokens: err.tokens ?? 0 })
        if (!err.limited) throw err
        down.set(acct.id, err.message)
        t.limited = err.message
        recordLimit(acct.id, err.message, now())
        const next = allowFallback(acct, role) ? candidates(role, req).filter(a => !tried.includes(a.id))[0] : null
        trace?.log({ node: `${acct.id}-fallback`, at: req.node, account: acct.id, to: next?.id ?? null, reason: err.message })
        if (!next) throw err
        say(`${acct.label} hit its usage limit, so ${next.label} takes its ${role} work for the rest of this run.`)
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
    tallies: () => roster.accounts.map(a => ({ id: a.id, label: a.label, provider: a.provider, ...tally.get(a.id) })),
    roster,
  }
}
