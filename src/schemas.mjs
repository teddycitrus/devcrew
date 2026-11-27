// Strict JSON schemas: every property required and no extras, which both CLIs enforce.

const str = { type: 'string' }
const strs = { type: 'array', items: str }
const obj = properties => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) })
const check = obj({ name: str, command: str })

export const SPEC = obj({
  title: str,
  main_prompt: str,
  max_goal: str,
  pro_goal: str,
  definition_of_done: strs,
  global_checks: { type: 'array', items: check },
  assumptions: strs,
  commit_message: str,
})

export const ACCEPTANCE = obj({
  criteria: { type: 'array', items: obj({ id: str, text: str, kind: { type: 'string', enum: ['requirement', 'suggestion'] } }) },
  journey: str,
  tradeoff: str,
  gaps: strs,
})

export const UNIT = obj({
  id: str,
  goal: str,
  lens: str,
  lane: { type: 'string', enum: ['contained', 'wide', 'hard'] },
  owns: strs,
  depends_on: { type: 'array', items: obj({ unit: str, consumes: str }) },
  checks: { type: 'array', items: check },
  handoff: str,
})

export const PLAN = obj({
  units: { type: 'array', items: UNIT },
  test_files: strs,
  rationale: str,
})

export const TESTS = obj({
  files: strs,
  results: { type: 'array', items: obj({ command: str, outcome: str }) },
  notes: str,
})

export const SCENARIOS = obj({
  scenarios: { type: 'array', items: obj({ name: str, kind: { type: 'string', enum: ['happy', 'edge', 'failure'] }, steps: str, expected: str }) },
})

export const WORKER = obj({
  summary: str,
  handoff: str,
  check_dispute: str,
})

export const UNIT_REVIEW = obj({
  verdict: { type: 'string', enum: ['pass', 'return'] },
  reason: str,
  evidence: str,
  scope: str,
})

export const REVIEW = obj({
  verdict: { type: 'string', enum: ['pass', 'fix', 'blocked'] },
  checks: { type: 'array', items: obj({ command: str, outcome: str }) },
  findings: { type: 'array', items: obj({ unit: str, reason: str, evidence: str, scope: str, files: strs }) },
  optional_polish: strs,
  user_facing_summary: str,
  criteria: { type: 'array', items: obj({ criterion: str, status: { type: 'string', enum: ['verified', 'failed', 'unverified'] }, how: str }) },
})

export const WALKTHROUGH = obj({
  walkthrough: str,
  uncovered: strs,
})

export const LEARN = obj({
  constraints: { type: 'array', items: obj({ rule: str, because: str }) },
})
