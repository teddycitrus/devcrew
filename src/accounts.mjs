import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dataRoot, readJson, writeJson } from './util.mjs'
import { modelFor, usedShare } from './models.mjs'
import { latestWindows } from './codexUsage.mjs'

// Accounts are the coding-agent logins devcrew may use, up to MAX_ACCOUNTS. Each node of a run asks
// for a role; the roster ranks the accounts for that role by what the provider is good at, the plan
// behind the login, and whether it is out of usage, then the crew calls the best one available.

export const MAX_ACCOUNTS = 10
export const ROLES = ['architect', 'tester', 'reviewer', 'builder', 'outsider', 'learner', 'improver']

// The work each role does. Heavy roles want the strongest plan; light roles prefer a smaller plan,
// so premium usage goes to planning, building and review.
export const ROLE_WORK = {
  architect: 'writes the spec, cuts the work into units, replans a stuck unit',
  tester: 'writes the failing tests first and repairs or revises them',
  reviewer: 'reviews wide-lane diffs and tests the merged build',
  builder: 'builds units in their own worktrees, in parallel across accounts',
  outsider: 'writes acceptance criteria, QA scenarios and the walkthrough without seeing source',
  learner: 'turns accepted fixes into constraints for future runs',
  improver: 'changes the devcrew harness itself in devcrew evolve, from the traces of earlier candidates',
}
const LIGHT = new Set(['outsider', 'learner'])

// Each node's role and what it may touch: none (no tools), web, read, or write.
export const NODE_ROLES = {
  spec: ['architect', 'read'], split: ['architect', 'read'], replan: ['architect', 'read'],
  tests: ['tester', 'write'], 'tests-fix': ['tester', 'write'], 'tests-revise': ['tester', 'write'],
  'unit-review': ['reviewer', 'read'], review: ['reviewer', 'write'],
  unit: ['builder', 'write'], acceptance: ['outsider', 'web'], scenarios: ['outsider', 'none'],
  walkthrough: ['outsider', 'none'], learn: ['learner', 'none'], improve: ['improver', 'write'],
}

// What each provider is good at, 0 to 10, and what its CLI supports. Scores are guesses to start from:
// dc calibrate measures them (src/calibration.mjs), an account's `weight` scales them and `roles`
// restricts them.
export const PROVIDERS = {
  codex: { label: 'Codex', schema: true, resume: false, scores: { architect: 9, tester: 9, reviewer: 9, builder: 7, outsider: 6, learner: 6, improver: 8 } },
  claude: { label: 'Claude', schema: true, resume: true, scores: { architect: 8, tester: 7, reviewer: 8, builder: 9, outsider: 8, learner: 8, improver: 9 } },
  devin: { label: 'Devin', schema: false, resume: false, scores: { architect: 5, tester: 6, reviewer: 6, builder: 7, outsider: 5, learner: 5, improver: 5 } },
  command: { label: 'Command', schema: false, resume: false, scores: { architect: 4, tester: 4, reviewer: 4, builder: 4, outsider: 4, learner: 4, improver: 3 } },
}

// Plan strength, 0 to 1. Unknown plans count as 0.6.
const TIERS = {
  claude: { max20: 1, max: 0.9, max5: 0.9, team: 0.8, enterprise: 0.9, pro: 0.6, free: 0.3, api: 0.9 },
  codex: { pro: 1, enterprise: 0.9, business: 0.8, team: 0.8, edu: 0.8, plus: 0.6, free: 0.3, api: 0.9 },
  devin: { max: 0.9, enterprise: 0.9, teams: 0.8, team: 0.8, pro: 0.7, core: 0.5, free: 0.4 },
}
export function tierOf(account) {
  if (Number.isFinite(account.tier)) return Math.max(0, Math.min(1, account.tier))
  const plan = String(account.plan ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
  return TIERS[account.provider]?.[plan] ?? 0.6
}

const expand = p => (typeof p === 'string' && /^~(?=$|[\\/])/.test(p) ? path.join(os.homedir(), p.slice(1)) : p)

export function normalize(raw, i = 0) {
  const provider = String(raw.provider ?? '').toLowerCase()
  if (!PROVIDERS[provider]) throw new Error(`Account ${raw.id ?? i + 1}: provider must be one of ${Object.keys(PROVIDERS).join(', ')}.`)
  const id = String(raw.id ?? `${provider}${i ? `-${i + 1}` : ''}`).trim()
  if (!/^[\w.-]{1,40}$/.test(id)) throw new Error(`Account id "${id}" may use only letters, digits, dot, dash and underscore.`)
  const roles = raw.roles ? [].concat(raw.roles).map(String) : null
  for (const r of roles ?? []) if (!ROLES.includes(r)) throw new Error(`Account ${id}: unknown role ${r}. Roles: ${ROLES.join(', ')}.`)
  if (provider === 'command' && !(Array.isArray(raw.command) && raw.command.length)) {
    throw new Error(`Account ${id}: a command account needs "command": ["program", "arg", ...] with {prompt_file} where the prompt goes.`)
  }
  return {
    ...raw, id, provider, roles,
    label: raw.label ?? (id === provider ? PROVIDERS[provider].label : `${PROVIDERS[provider].label} (${id})`),
    configDir: expand(raw.configDir), home: expand(raw.home),
    weight: Number.isFinite(raw.weight) ? raw.weight : 1,
    concurrency: Number.isFinite(raw.concurrency) ? Math.max(1, raw.concurrency) : 2,
    // The highest share of any usage window this account may reach in a run, in percent (1 to 100).
    maxUsagePercent: Number.isFinite(raw.maxUsagePercent) ? Math.min(100, Math.max(1, raw.maxUsagePercent)) : null,
    enabled: raw.enabled !== false,
  }
}

// devcrew 2's fixed crew: Codex plans, tests and reviews; Max builds and learns; Pro sees only the
// brief. Used when no accounts file exists, so an existing setup keeps working unchanged.
export function legacyRoster(cfg = {}) {
  return {
    source: 'default',
    accounts: [
      normalize({ id: 'codex', provider: 'codex', label: 'Codex', model: cfg.codex?.model ?? null }),
      normalize({ id: 'max', provider: 'claude', label: 'Max', plan: 'max', model: cfg.max?.model ?? null }),
      normalize({ id: 'pro', provider: 'claude', label: 'Pro', plan: 'pro', model: cfg.pro?.model ?? null, configDir: cfg.pro?.configDir ?? path.join(os.homedir(), '.claude-2') }),
    ],
    roles: {
      architect: ['codex', 'max'], tester: ['codex', 'max'], reviewer: ['codex', 'max'],
      builder: ['max'], outsider: ['pro', 'max'], learner: ['max'], improver: ['max', 'codex'],
    },
  }
}

export const accountsFile = () => path.join(dataRoot(), 'accounts.json')

// The default crew as an accounts file, so turning accounts on and off works before you write one.
export function defaultSpec(cfg = {}) {
  const legacy = legacyRoster(cfg)
  return {
    accounts: legacy.accounts.map(a => ({ id: a.id, provider: a.provider, plan: a.plan ?? undefined, label: a.label, ...(a.configDir ? { configDir: a.configDir } : {}), ...(a.model ? { model: a.model } : {}) })),
    roles: legacy.roles,
  }
}

// Turn accounts on or off, keep only some on, or set who goes first for a role. Each returns a new
// accounts-file object; ids must name accounts in it, and at least one account stays on.
const known = (spec, ids) => {
  const unknown = ids.filter(id => !spec.accounts.some(a => a.id === id))
  if (unknown.length) throw new Error(`No account named ${unknown.join(', ')}. Accounts: ${spec.accounts.map(a => a.id).join(', ')}.`)
}
const atLeastOne = spec => {
  const on = spec.accounts.filter(a => a.enabled !== false)
  if (!on.length) throw new Error('That would turn every account off. Keep at least one on.')
  if (on.length > MAX_ACCOUNTS) throw new Error(`devcrew uses at most ${MAX_ACCOUNTS} accounts at once; that would turn on ${on.length}.`)
  return spec
}
export function setEnabled(spec, ids, on) {
  known(spec, ids)
  return atLeastOne({ ...spec, accounts: spec.accounts.map(a => (ids.includes(a.id) ? { ...a, enabled: on } : a)) })
}
export function keepOnly(spec, ids) {
  known(spec, ids)
  return atLeastOne({ ...spec, accounts: spec.accounts.map(a => ({ ...a, enabled: ids.includes(a.id) })) })
}
// order(spec, 'builder', ['devin', 'max']) puts devin first for building. 'all' sets every role, skipping
// accounts limited to other roles; ids ['auto'] removes the list so the crew ranks by strength.
export function setOrder(spec, role, ids) {
  if (role !== 'all' && !ROLES.includes(role)) throw new Error(`Unknown role ${role}. Roles: ${ROLES.join(', ')}, or all.`)
  const auto = ids.length === 1 && ids[0] === 'auto'
  if (!auto) known(spec, ids)
  const roles = { ...(spec.roles ?? {}) }
  for (const r of role === 'all' ? ROLES : [role]) {
    if (auto) { delete roles[r]; continue }
    const fit = ids.filter(id => { const a = spec.accounts.find(x => x.id === id); return !a.roles || a.roles.includes(r) })
    if (fit.length) roles[r] = fit
    else if (role !== 'all') throw new Error(`None of ${ids.join(', ')} may take ${r} work (see each account's "roles").`)
  }
  return { ...spec, roles }
}

// The roster comes from the project's config, then your accounts file, then the default crew. `use`
// narrows it to those account ids for one run (devcrew new --use), whatever the file has turned on.
export function loadRoster(cfg = {}, { use = null } = {}) {
  const fromProject = Array.isArray(cfg.accounts) ? { accounts: cfg.accounts, roles: cfg.roles } : null
  const file = fromProject ? null : readJson(accountsFile(), null)
  const spec = fromProject ?? file ?? (use ? { ...defaultSpec(cfg), roles: { ...defaultSpec(cfg).roles, ...(cfg.roles ?? {}) } } : null)
  if (!spec) {
    const legacy = legacyRoster(cfg)
    if (cfg.roles) legacy.roles = { ...legacy.roles, ...cfg.roles }
    return legacy
  }
  const every = (spec.accounts ?? []).map(normalize)
  if (use?.length) {
    const unknown = use.filter(id => !every.some(a => a.id === id))
    if (unknown.length) throw new Error(`No account named ${unknown.join(', ')}. Accounts: ${every.map(a => a.id).join(', ')}.`)
  }
  const accounts = every.filter(a => (use?.length ? use.includes(a.id) : a.enabled))
  if (!accounts.length) throw new Error('No account is turned on. Turn one on with devcrew accounts on <id>, or run devcrew accounts detect.')
  if (accounts.length > MAX_ACCOUNTS) throw new Error(`devcrew uses at most ${MAX_ACCOUNTS} accounts; ${accounts.length} are enabled. Disable some with "enabled": false.`)
  const ids = accounts.map(a => a.id)
  const dup = ids.find((x, i) => ids.indexOf(x) !== i)
  if (dup) throw new Error(`Two accounts share the id ${dup}.`)
  const named = { ...(spec.roles ?? {}), ...(fromProject ? {} : cfg.roles ?? {}) }
  // A role list skips accounts that are turned off; one left empty falls back to ranking by strength.
  const roles = {}
  for (const [role, list] of Object.entries(named)) {
    if (!ROLES.includes(role)) throw new Error(`Unknown role ${role} in roles. Roles: ${ROLES.join(', ')}.`)
    for (const id of list) if (!every.some(a => a.id === id)) throw new Error(`Role ${role} names ${id}, which is not an account.`)
    const on = list.filter(id => ids.includes(id))
    if (on.length) roles[role] = on
  }
  const off = every.filter(a => !accounts.includes(a)).map(a => a.id)
  return { source: fromProject ? 'project config' : file ? accountsFile() : 'default', accounts, roles, off }
}

// Usage memory across runs: when each account last hit its limit, when that limit resets, and since when
// its login has been signed out.
const usageFile = () => path.join(dataRoot(), 'usage.json')
export function loadUsage() { return readJson(usageFile(), {}) }

export function recordLimit(accountId, message, now = new Date()) {
  const usage = loadUsage()
  const prev = usage[accountId] ?? {}
  const hits = [...(prev.hits ?? []), now.toISOString()].filter(t => now - new Date(t) < 7 * 864e5).slice(-20)
  // Keep what else is known about the account (usage windows, refused models).
  usage[accountId] = { ...prev, limitedUntil: resetTime(message, now).toISOString(), hits, last: String(message).slice(0, 300) }
  writeJson(usageFile(), usage)
  return usage[accountId]
}

// The usage windows a provider reported during a call, so later picks know how close an account is.
export function recordWindows(accountId, windows, now = new Date()) {
  if (!windows || !Object.keys(windows).length) return
  const usage = loadUsage()
  usage[accountId] = { ...(usage[accountId] ?? {}), windows, windowsAt: now.toISOString() }
  writeJson(usageFile(), usage)
}

// Codex writes its usage windows into every session file, so the newest one says where each Codex
// login stands, even after interactive use. Updates usage.json when the file is newer than what it has.
export function refreshCodexWindows(roster, usage = loadUsage()) {
  for (const a of roster.accounts.filter(x => x.provider === 'codex')) {
    const root = path.join(a.home ?? (process.env.CODEX_HOME || path.join(os.homedir(), '.codex')), 'sessions')
    const found = latestWindows({ root })
    const known = usage[a.id]?.windowsAt
    if (!found || (known && new Date(known) >= new Date(found.at))) continue
    usage[a.id] = { ...(usage[a.id] ?? {}), windows: found.windows, windowsAt: found.at }
    recordWindows(a.id, found.windows, new Date(found.at))
  }
  return usage
}

// A model this login turned down; it is skipped from then on.
export function markModelUnavailable(accountId, model) {
  if (!model) return
  const usage = loadUsage()
  const entry = usage[accountId] ?? {}
  entry.unavailableModels = [...new Set([...(entry.unavailableModels ?? []), model])]
  usage[accountId] = entry
  writeJson(usageFile(), usage)
}

// Whether a login has paid extra usage turned on, as its last call reported.
export function recordExtraUsage(accountId, enabled) {
  const usage = loadUsage()
  if (usage[accountId]?.extraUsage === enabled) return
  usage[accountId] = { ...(usage[accountId] ?? {}), extraUsage: enabled }
  writeJson(usageFile(), usage)
}

// The plan's own windows only; extra usage windows say nothing about how much of the plan is left.
export function planShare(entry, now = new Date()) {
  const live = Object.entries(entry?.windows ?? {}).filter(([name, w]) => !/overage/.test(name) && Number.isFinite(w?.used) && (!w.resetsAt || new Date(w.resetsAt) > now))
  return live.length ? Math.max(...live.map(([, w]) => w.used)) : null
}

// A login with extra usage on bills real money for every call past its plan, so near the end of a window
// it is out, not just last in line. An earlier stop for extra usage holds until the window resets.
export const EXTRA_USAGE_AT = 0.99
export function billsExtra(entry, cfg = {}, now = new Date()) {
  if (cfg.extraUsage === 'allow' || !entry) return null
  if (entry.limitedUntil && new Date(entry.limitedUntil) > now && /paid extra usage/.test(entry.last ?? '')) {
    return `stopped earlier for billing paid extra usage, out until about ${new Date(entry.limitedUntil).toLocaleString()}`
  }
  const used = planShare(entry, now)
  if (entry.extraUsage && used != null && used >= EXTRA_USAGE_AT) {
    return `at ${Math.round(used * 100)} percent of its plan's usage with paid extra usage on, so a call now could bill the card`
  }
  return null
}

export function clearLimit(accountId) {
  const usage = loadUsage()
  if (usage[accountId]?.limitedUntil) { delete usage[accountId].limitedUntil; writeJson(usageFile(), usage) }
}

// A login that turned out to be signed out. This is not a usage limit: nothing that ranks or skips accounts
// reads signedOutAt. A login that is still signed out keeps its first time, so "since" stays true.
// Why it failed is in the run's trace.
export function recordSignedOut(accountId, now = new Date()) {
  const usage = loadUsage()
  const prev = usage[accountId] ?? {}
  if (prev.signedOutAt) return prev
  usage[accountId] = { ...prev, signedOutAt: now.toISOString() }
  writeJson(usageFile(), usage)
  return usage[accountId]
}

export function clearSignedOut(accountId) {
  const usage = loadUsage()
  if (usage[accountId]?.signedOutAt) { delete usage[accountId].signedOutAt; writeJson(usageFile(), usage) }
}

// The command that signs an account in again, in the form PowerShell or sh takes, or null for a command
// account. Single quotes keep the folder literal in both; PowerShell also ends a string at a curly quote.
export function signInCommand(account, platform = process.platform) {
  const [login, name, dir] = {
    claude: ['claude auth login', 'CLAUDE_CONFIG_DIR', account.configDir],
    codex: ['codex login', 'CODEX_HOME', account.home],
    devin: ['devin auth login'],
  }[account.provider] ?? [null]
  if (!login || !dir) return login
  if (platform === 'win32') return `$env:${name} = '${dir.replace(/['\u2018-\u201b]/g, '$&$&')}'; ${login}; Remove-Item Env:${name}`
  return `${name}='${dir.replace(/'/g, "'\\''")}' ${login}`
}

const signInAgain = (account, platform) => {
  const command = signInCommand(account, platform)
  return command ? `sign in again with: ${command}` : 'sign in again with its own CLI'
}

// What a run says at its start about accounts an earlier run found signed out.
export function signedOutLines(roster, { usage = loadUsage(), platform = process.platform } = {}) {
  return roster.accounts.filter(a => usage[a.id]?.signedOutAt)
    .map(a => `${a.label} was signed out last time and will still be tried. If you have not signed in since, ${signInAgain(a, platform)}`)
}

// When a usage limit resets, read from the provider's message: "resets 12:20pm", "try again at 3:05 PM",
// "in 2 hours 10 minutes", "resets Dec 3, 7pm", "try again on December 3 at 7pm". Without one, an hour.
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const hourOf = (h, ampm) => (ampm ? (Number(h) % 12) + (ampm.toLowerCase() === 'pm' ? 12 : 0) : Number(h))

export function resetTime(message, now = new Date()) {
  const text = String(message ?? '')
  const rel = text.match(/\bin\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m)\b[\s,and]*)+)/i)
  if (rel) {
    let ms = 0
    for (const [, n, unit] of rel[1].matchAll(/(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m)\b/gi)) {
      ms += Number(n) * (/^d/i.test(unit) ? 864e5 : /^h/i.test(unit) ? 36e5 : 6e4)
    }
    if (ms) return new Date(now.getTime() + ms)
  }
  // A date with an optional time; a date more than a day past means next year.
  const day = text.match(/\b(?:resets?|again)\s+(?:on\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s*(?:at\s+)?(?:(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b|(\d{1,2}):(\d{2})\b))?/i)
  if (day && Number(day[2]) >= 1 && Number(day[2]) <= 31) {
    const [h, m] = day[3] ? [hourOf(day[3], day[5]), day[4]] : day[6] ? [Number(day[6]), day[7]] : [0, 0]
    const t = new Date(now.getFullYear(), MONTHS.indexOf(day[1].toLowerCase()), Number(day[2]), h, Number(m ?? 0), 0, 0)
    if (now - t > 864e5) t.setFullYear(t.getFullYear() + 1)
    return t
  }
  const at = text.match(/\b(?:resets?|again)\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i)
  if (at) {
    const t = new Date(now)
    t.setHours(hourOf(at[1], at[3]), Number(at[2] ?? 0), 0, 0)
    if (t <= now) t.setDate(t.getDate() + 1)
    return t
  }
  return new Date(now.getTime() + 36e5)
}

// Past this share of any usage window an account goes to the back of the line, as if limited.
export const NEARLY_OUT = 0.97

// Headroom: full score up to 75 percent of the fullest live window, then down to 0.35 at 100 percent.
export function headroom(entry, now = new Date()) {
  const used = usedShare(entry, now)
  return used == null || used <= 0.75 ? 1 : Math.max(0.35, 1 - (used - 0.75) * 2.6)
}

// How well an account fits a role right now: strength (calibrated, or the guess) times plan, scaled by
// weight and by how it has done in your runs, lowered by recent limit hits and by how much usage it has left.
// Zero when the account is restricted to other roles.
export function score(account, role, opts = {}) {
  return scoreParts(account, role, opts).total
}

// The factors behind a score, for dc accounts why.
export function scoreParts(account, role, { usage = {}, now = new Date(), measured = {}, calibrated = {} } = {}) {
  const found = calibrated[account.id]?.[role]
  const guess = PROVIDERS[account.provider].scores[role] ?? 0
  const base = found?.score ?? guess
  const tier = tierOf(account)
  // A smaller plan lowers an account for heavy work without erasing what its provider is good at.
  const fit = LIGHT.has(role) ? 1.2 - tier * 0.6 : 0.5 + tier * 0.5
  const recent = (usage[account.id]?.hits ?? []).filter(t => now - new Date(t) < 864e5).length
  const shown = measured[account.id]?.[role]?.mult ?? 1
  const room = headroom(usage[account.id], now)
  const limits = 0.85 ** Math.min(recent, 3)
  const allowed = !account.roles || account.roles.includes(role)
  return { base, guess, calibrated: Boolean(found), fit, weight: account.weight, record: shown, room, limits, allowed, total: allowed ? base * fit * account.weight * shown * room * limits : 0 }
}

// Accounts for a role, best first. An explicit roles list leads; every other account that may take
// the role follows by score. The crew draws from rolePool and reaches the rest only when the pool is out.
export function rank(roster, role, opts = {}) {
  const pinned = (roster.roles?.[role] ?? []).map(id => roster.accounts.find(a => a.id === id)).filter(Boolean)
  // The default crew keeps v2's exact fallbacks: only the accounts its roles list names.
  if (roster.source === 'default') return pinned
  const rest = roster.accounts
    .filter(a => !pinned.includes(a) && score(a, role, opts) > 0)
    .sort((a, b) => score(b, role, opts) - score(a, role, opts))
  return [...pinned, ...rest]
}

// The accounts a role draws from: the ones its roles list names, in that order, or every ranked account.
export function rolePool(roster, role, opts = {}) {
  const named = new Set(roster.roles?.[role] ?? [])
  const ranked = rank(roster, role, opts)
  return named.size ? ranked.filter(a => named.has(a.id) && (!a.roles || a.roles.includes(role))) : ranked
}

// Builders work in parallel across accounts. A roles list for builder is the pool; without one, an
// account joins when it scores at least half of the best builder. The rest only cover limits.
export function builderPool(roster, opts = {}) {
  if (roster.roles?.builder?.length) return rolePool(roster, 'builder', opts)
  const ranked = rank(roster, 'builder', opts)
  const best = Math.max(0, ...ranked.map(a => score(a, 'builder', opts)))
  return ranked.filter(a => score(a, 'builder', opts) >= best / 2)
}

export function autoParallel(roster, opts = {}) {
  const pool = builderPool(roster, opts)
  return Math.max(2, Math.min(8, pool.reduce((n, a) => n + Math.min(a.concurrency, 2), 0)))
}

// What `devcrew accounts why <role>` prints: the order for a role and the arithmetic behind it.
export function explainRole(roster, role, { usage = loadUsage(), now = new Date(), measured = {}, calibrated = {} } = {}) {
  if (!ROLES.includes(role)) throw new Error(`Unknown role ${role}. Roles: ${ROLES.join(', ')}.`)
  const opts = { usage, now, measured, calibrated }
  const named = roster.roles?.[role] ?? []
  const width = Math.max(...roster.accounts.map(a => a.id.length))
  const list = role === 'builder' ? builderPool(roster, opts) : rank(roster, role, opts)
  const row = a => {
    const p = scoreParts(a, role, opts)
    if (!p.allowed) return `  ${a.id.padEnd(width)}  takes only ${a.roles.join('/')} work`
    const parts = [
      `${p.calibrated ? `calibrated ${p.base.toFixed(1)} (guess ${p.guess})` : `guess ${p.guess}`}`,
      `plan ${p.fit.toFixed(2)}`,
      ...(p.weight !== 1 ? [`weight ${p.weight}`] : []),
      `record ${p.record.toFixed(2)}`,
      `usage left ${p.room.toFixed(2)}`,
      ...(p.limits < 1 ? [`recent limits ${p.limits.toFixed(2)}`] : []),
    ]
    return `  ${a.id.padEnd(width)}  ${p.total.toFixed(2)} = ${parts.join(' x ')}`
  }
  const lines = [`${role}: ${ROLE_WORK[role]}`, '', ...list.map(row), ...roster.accounts.filter(a => !list.includes(a)).map(row), '']
  if (named.length && role === 'builder') lines.push(`Your accounts file names the builders (${named.join(', ')}). Each unit goes to the one with the highest score per unit it is already building.`)
  else if (named.length) lines.push(`Your accounts file sets the order (${named.join(', ')}), so the scores decide nothing here until every named account is out of usage. To rank by score: dc accounts order ${role} auto`)
  else if (role === 'builder') lines.push('Every account scoring at least half the best one builds. Each unit goes to the one with the highest score per unit it is already building.')
  else lines.push('The highest score goes first.')
  if (['tester', 'reviewer'].includes(role)) lines.push('An account on a different provider than the work it checks goes ahead of one on the same provider.')
  return lines.join('\n')
}

// What `devcrew accounts` prints: each account, then who takes each role, best first.
export function describeRoster(roster, { usage = loadUsage(), now = new Date(), measured = {}, calibrated = {}, platform = process.platform } = {}) {
  const opts = { usage, now, measured, calibrated }
  const signedOut = id => (usage[id]?.signedOutAt ? `signed out since ${new Date(usage[id].signedOutAt).toLocaleString()}` : '')
  const lines = [`Accounts (${roster.source === 'default' ? 'default crew; run devcrew accounts detect --write to set your own' : roster.source}):`]
  const width = Math.max(...roster.accounts.map(a => a.id.length), ...(roster.off ?? []).map(id => id.length))
  for (const a of roster.accounts) {
    const until = usage[a.id]?.limitedUntil
    const limit = until && new Date(until) > now ? `, limited until about ${new Date(until).toLocaleString()}` : ''
    const where = a.configDir ? `, config ${a.configDir}` : a.home ? `, home ${a.home}` : ''
    const refused = usage[a.id]?.unavailableModels?.length ? `, cannot use ${usage[a.id].unavailableModels.join('/')}` : ''
    lines.push(`  on   ${a.id.padEnd(width)}  ${a.provider.padEnd(7)}  plan ${a.plan ?? 'unknown'}${a.model ? `, model ${a.model}` : ''}${a.roles ? `, only ${a.roles.join('/')}` : ''}${a.maxUsagePercent ? `, budget ${a.maxUsagePercent}% of a window` : ''}${where}${refused}${limit}`)
    lines.push(`       ${' '.repeat(width)}  ${usageLine(usage[a.id], now)}`)
    if (signedOut(a.id)) lines.push(`       ${' '.repeat(width)}  ${signedOut(a.id)}; ${signInAgain(a, platform)}`)
  }
  for (const id of roster.off ?? []) {
    const until = usage[id]?.limitedUntil
    lines.push(`  off  ${id.padEnd(width)}  ${usageLine(usage[id], now)}${until && new Date(until) > now ? `, limited until about ${new Date(until).toLocaleString()}` : ''}${signedOut(id) ? `, ${signedOut(id)}` : ''}`)
  }
  lines.push('', 'Roles, best first (model in brackets):')
  const named = (a, role) => {
    const m = modelFor(a, role, { tierOf, usage, now })
    return m ? `${a.id} [${m}]` : a.id
  }
  for (const role of ROLES) {
    const list = role === 'builder' ? builderPool(roster, opts) : rank(roster, role, opts)
    const shown = list.slice(0, 4).map(a => named(a, role)).join(', ') + (list.length > 4 ? `, +${list.length - 4}` : '')
    lines.push(`  ${role.padEnd(9)}  ${shown || '(no account)'}${role === 'builder' ? `  (up to ${autoParallel(roster, opts)} units at once)` : ''}`)
  }
  const rows = []
  for (const a of roster.accounts) {
    for (const role of ROLES) {
      const m = measured[a.id]?.[role]
      if (m && m.n >= 3) rows.push(`  ${a.id.padEnd(width)}  ${role.padEnd(9)}  ${m.mult.toFixed(2)}x  (${m.ok} of ${m.n} good)`)
    }
  }
  if (rows.length) lines.push('', 'Measured in your recent runs (1.00x is the average for the role):', ...rows)
  return lines.join('\n')
}

// One account's usage windows with when each resets: "5h 85% (resets 6:00 p.m.), week 92% (resets Sun 5:00 p.m.)".
export function usageLine(entry, now = new Date()) {
  const short = { five_hour: '5h', seven_day: 'week', weekly: 'week', seven_day_opus: 'week opus', seven_day_sonnet: 'week sonnet' }
  const live = Object.entries(entry?.windows ?? {}).filter(([name, w]) => !/overage/.test(name) && typeof w?.used === 'number' && (!w.resetsAt || new Date(w.resetsAt) > now))
  if (!live.length) return 'usage: none reported yet'
  const when = t => {
    const d = new Date(t)
    const sameDay = d.toDateString() === now.toDateString()
    return sameDay ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : d.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  }
  const parts = live.map(([name, w]) => `${short[name] ?? name.replace(/_/g, ' ')} ${Math.round(w.used * 100)}%${w.resetsAt ? ` (resets ${when(w.resetsAt)})` : ''}`)
  const at = entry.windowsAt ? `, as of ${when(entry.windowsAt)}` : ''
  return `usage: ${parts.join(', ')}${at}`
}

// Detected logins merged into an accounts file: fields you set by hand (roles, weight, model, plan) win.
export function mergeDetected(existing, found) {
  const accounts = [...(existing?.accounts ?? [])]
  for (const f of found) {
    const same = accounts.find(a => a.id === f.id || (a.provider === f.provider && (a.configDir ?? null) === (f.configDir ?? null) && (a.home ?? null) === (f.home ?? null)))
    if (same) for (const [k, v] of Object.entries(f)) { if (same[k] == null) same[k] = v }
    else accounts.push(f)
  }
  return { ...(existing ?? {}), accounts }
}

// Finds logins on this machine. Reads only which plan a login has, never its tokens.
export function detectAccounts({ home = os.homedir(), appData = process.env.APPDATA, which = () => true } = {}) {
  const found = []
  const codexHome = process.env.CODEX_HOME || path.join(home, '.codex')
  const codexAuth = readJson(path.join(codexHome, 'auth.json'), null)
  if (codexAuth && which('codex')) {
    let plan = codexAuth.auth_mode === 'apikey' || (codexAuth.OPENAI_API_KEY && !codexAuth.tokens) ? 'api' : null
    try {
      const claims = JSON.parse(Buffer.from(codexAuth.tokens.id_token.split('.')[1], 'base64url'))
      plan = claims['https://api.openai.com/auth']?.chatgpt_plan_type ?? plan
    } catch { /* plan stays unknown */ }
    found.push({ id: 'codex', provider: 'codex', plan, ...(process.env.CODEX_HOME ? { home: codexHome } : {}) })
  }
  if (which('claude')) {
    const dirs = fs.existsSync(home) ? fs.readdirSync(home).filter(n => /^\.claude(-[\w.-]+)?$/.test(n)).sort() : []
    for (const d of dirs) {
      const oauth = readJson(path.join(home, d, '.credentials.json'), null)?.claudeAiOauth
      if (!oauth) continue
      const sub = String(oauth.subscriptionType ?? '').toLowerCase()
      const x20 = /20x/.test(oauth.rateLimitTier ?? '')
      const plan = sub === 'max' ? (x20 ? 'max20' : 'max') : sub || null
      const base = plan?.startsWith('max') ? 'max' : plan || 'claude'
      let id = base
      for (let n = 2; found.some(a => a.id === id); n++) id = `${base}-${n}`
      found.push({ id, provider: 'claude', plan, ...(d === '.claude' ? {} : { configDir: path.join('~', d) }) })
    }
  }
  if (appData && which('devin') && fs.existsSync(path.join(appData, 'devin', 'credentials.toml'))) {
    found.push({ id: 'devin', provider: 'devin', plan: null, model: 'swe-2-1' })
  }
  return found
}
