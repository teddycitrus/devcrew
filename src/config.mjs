import path from 'node:path'
import { readJson } from './util.mjs'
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
  // Run budget. Once either cap is reached no new work starts; null means no cap.
  budget: { claudeUsd: 25, codexTokens: 4000000 },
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

// Defaults, then the harness overlay (what devcrew evolve tunes), then the project's own config.
export function loadConfig(project, { harness = overlay() } = {}) {
  return merge(merge(DEFAULTS, harness.config), upgrade(readJson(path.join(project, '.devcrew', 'config.json'), {})))
}
