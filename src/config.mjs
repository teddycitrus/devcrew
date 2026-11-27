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
  // When Codex hits its usage limit, Max runs Codex's nodes for the rest of the run ('max'),
  // or the run pauses until the limit resets ('pause').
  codexFallback: 'max',
  // The same for Pro's nodes (acceptance, scenarios, walkthrough).
  proFallback: 'max',
  // 'skip' runs every node on devcrew's node-rules.md and the project's CLAUDE.md instead of your
  // global CLAUDE.md; 'keep' loads the global file as an interactive session would.
  globalInstructions: 'skip',
  maxParallel: 2,
  unitAttempts: 3,
  replansPerUnit: 1,
  splitRetries: 2,
  integrationRounds: 2,
  // A wide-lane diff larger than this is an unclean trajectory.
  maxDiffLines: 600,
  // Run budget. Once either cap is reached no new work starts; null means no cap.
  budget: { claudeUsd: 25, codexTokens: 4000000 },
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
