import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// The harness overlay: the part of devcrew that `devcrew evolve` may change. It lives in harness/ next
// to src/, so a candidate checked out in its own worktree runs with its own overlay. Everything here is
// data, read with strict bounds: an overlay can steer prompts and tune the loop, never the budget, the
// gate, the checks or the evaluator.

export const HARNESS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'harness')

const EFFORTS = ['low', 'medium', 'high', 'xhigh']
const INT = (lo, hi) => v => Number.isInteger(v) && v >= lo && v <= hi
// The run settings an overlay may set, and the values each accepts.
export const TUNABLE = {
  unitAttempts: INT(1, 5),
  replansPerUnit: INT(0, 2),
  splitRetries: INT(0, 3),
  integrationRounds: INT(0, 3),
  maxDiffLines: INT(100, 3000),
  maxParallel: v => v === 'auto' || INT(1, 8)(v),
  effort: v => v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(e => EFFORTS.includes(e)),
}

// Prompt guidance per node kind. The key is the node name before any colon: spec, split, replan, tests,
// tests-fix, tests-revise, unit, unit-review, review, acceptance, scenarios, walkthrough, learn.
export const STEERABLE = ['spec', 'split', 'replan', 'tests', 'tests-fix', 'tests-revise', 'unit', 'unit-review', 'review', 'acceptance', 'scenarios', 'walkthrough', 'learn']

function readJsonStrict(file, fallback) {
  if (!fs.existsSync(file)) return fallback
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

// Reads and checks the overlay. Returns { config, steering, problems }; a problem drops only that entry.
export function loadOverlay(dir = HARNESS_DIR) {
  const problems = []
  let raw = {}
  let steeringRaw = {}
  try { raw = readJsonStrict(path.join(dir, 'config.json'), {}) } catch (err) { problems.push(`harness/config.json is not valid JSON: ${err.message}`) }
  try { steeringRaw = readJsonStrict(path.join(dir, 'steering.json'), {}) } catch (err) { problems.push(`harness/steering.json is not valid JSON: ${err.message}`) }
  const config = {}
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (key.startsWith('_')) continue
    if (!TUNABLE[key]) problems.push(`harness/config.json: ${key} cannot be set by the overlay`)
    else if (!TUNABLE[key](value)) problems.push(`harness/config.json: ${key} has an out-of-range value ${JSON.stringify(value)}`)
    else config[key] = value
  }
  const steering = {}
  for (const [key, value] of Object.entries(steeringRaw ?? {})) {
    if (key.startsWith('_')) continue
    const text = Array.isArray(value) ? value.join('\n') : value
    if (!STEERABLE.includes(key)) problems.push(`harness/steering.json: ${key} is not a node kind (${STEERABLE.join(', ')})`)
    else if (typeof text !== 'string') problems.push(`harness/steering.json: ${key} must be text or a list of lines`)
    else if (text.length > 4000) problems.push(`harness/steering.json: ${key} is longer than 4000 characters`)
    else if (text.trim()) steering[key] = text.trim()
  }
  return { config, steering, problems }
}

let cached = null
export function overlay() {
  cached ??= loadOverlay()
  return cached
}

// The guidance for one node, ready to append to its prompt, or ''.
export function steeringFor(node, ov = overlay()) {
  const text = ov.steering[String(node).split(':')[0]]
  return text ? `\n\nHarness guidance for this step:\n${text}` : ''
}
