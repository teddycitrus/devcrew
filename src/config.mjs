import os from 'node:os'
import path from 'node:path'
import { readJson } from './util.mjs'

// Effort is set per node so one expensive global setting (xhigh) never applies to every call.
export const DEFAULTS = {
  codex: {
    model: null,
    effort: { spec: 'medium', split: 'medium', tests: 'medium', unitReview: 'medium', review: 'high' },
  },
  max: { model: null, effort: 'high' },
  pro: { model: null, effort: 'medium', configDir: path.join(os.homedir(), '.claude-2') },
  maxParallel: 2,
  unitAttempts: 3,
  replansPerUnit: 1,
  splitRetries: 2,
  integrationRounds: 2,
  timeoutMinutes: { codex: 25, max: 40, pro: 15, check: 10 },
}

function merge(base, over) {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return over === undefined ? base : over
  const out = { ...base }
  for (const [key, value] of Object.entries(over)) {
    out[key] = base && typeof base[key] === 'object' && !Array.isArray(base[key]) ? merge(base[key], value) : value
  }
  return out
}

export function loadConfig(project) {
  return merge(DEFAULTS, readJson(path.join(project, '.devcrew', 'config.json'), {}))
}
