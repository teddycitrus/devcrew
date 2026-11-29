import path from 'node:path'
import { dataRoot, readJson } from './util.mjs'
import { overlay } from './overlay.mjs'

// Which accounts exist and which roles they take come from the roster (src/accounts.mjs). This file
// holds the run's own settings. Effort and timeouts are set per role or node, whichever account runs it,
// so one expensive setting never applies to every call.
export const DEFAULTS = {
  effort: {
    spec: 'medium', split: 'medium', replan: 'medium', tests: 'medium', unitReview: 'medium', review: 'high',
    builder: 'high', outsider: 'medium', learn: 'medium', improve: 'high',
  },
  // When an account hits its usage limit, the next account ranked for that role takes its work ('next'),
  // or the run pauses until the limit resets ('pause').
  fallback: 'next',
  // 'skip' runs every node on devcrew's node-rules.md and the project's CLAUDE.md instead of your
  // global CLAUDE.md; 'keep' loads the global file as an interactive session would.
  globalInstructions: 'skip',
  // 'auto' runs about two units per builder account, between 2 and 8.
  maxParallel: 'auto',
  unitAttempts: 3,
  replansPerUnit: 1,
  splitRetries: 2,
  integrationRounds: 2,
  // A wide-lane diff larger than this is an unclean trajectory.
  maxDiffLines: 600,
  // Run budget; null means no cap. claudeUsd, codexTokens, usd (all estimated spend, Codex tokens priced
  // at codexUsdPerMTok) and tokens (every provider) stop new work once reached. usagePercent (a ceiling on
  // any usage window) and usagePoints (points of a window one run may use) take an account out of the run.
  budget: { claudeUsd: 25, codexTokens: 4000000, usd: null, tokens: null, usagePercent: null, usagePoints: null },
  // Dollars per million Codex tokens, for the all-in spend figure and the usd cap.
  codexUsdPerMTok: 1.5,
  timeoutMinutes: { architect: 25, tester: 25, reviewer: 25, builder: 40, outsider: 15, learner: 15, improver: 45, check: 10 },
}

function merge(base, over) {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return over === undefined ? base : over
  const out = { ...base }
  for (const [key, value] of Object.entries(over)) {
    out[key] = base && typeof base[key] === 'object' && !Array.isArray(base[key]) ? merge(base[key], value) : value
  }
  return out
}

// devcrew 2 named settings after providers (codex.effort, max.effort, timeoutMinutes.pro). They still
// work and map onto the roles those providers used to fill.
export function upgrade(user) {
  const out = { ...user }
  const effort = { ...(user.codex?.effort ?? {}) }
  if (user.max?.effort) Object.assign(effort, { builder: user.max.effort, learn: user.max.effort })
  if (user.pro?.effort) effort.outsider = user.pro.effort
  out.effort = { ...effort, ...(user.effort ?? {}) }
  const t = user.timeoutMinutes ?? {}
  out.timeoutMinutes = {
    ...(t.codex ? { architect: t.codex, tester: t.codex, reviewer: t.codex } : {}),
    ...(t.max ? { builder: t.max, learner: t.max } : {}),
    ...(t.pro ? { outsider: t.pro } : {}),
    ...Object.fromEntries(Object.entries(t).filter(([k]) => !['codex', 'max', 'pro'].includes(k))),
  }
  return out
}

// Your settings for every project: config.json in the data root (dc budget set writes its budget).
export const userConfigFile = () => path.join(dataRoot(), 'config.json')

// Defaults, then the harness overlay (what devcrew evolve tunes), then your settings for every project,
// then the project's own config. Benchmark runs skip your settings, so every candidate runs the same.
export function loadConfig(project, { harness = overlay() } = {}) {
  const user = process.env.DEVCREW_EVAL === '1' ? {} : upgrade(readJson(userConfigFile(), {}))
  return merge(merge(merge(DEFAULTS, harness.config), user), upgrade(readJson(path.join(project, '.devcrew', 'config.json'), {})))
}
