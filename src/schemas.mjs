// Strict JSON schemas: every property required and no extras, which both CLIs enforce.

const str = { type: 'string' }
const strs = { type: 'array', items: str }
const obj = properties => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) })
const check = obj({ name: str, command: str })

// What a review finding rests on. Only "beyond" findings are not sent back: they become optional polish.
export const FINDING_BASES = ['criterion', 'request', 'constraint', 'defect', 'beyond']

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
  basis: { type: 'string', enum: [...FINDING_BASES, 'none'] },
})

export const REVIEW = obj({
  verdict: { type: 'string', enum: ['pass', 'fix', 'blocked'] },
  checks: { type: 'array', items: obj({ command: str, outcome: str }) },
  findings: { type: 'array', items: obj({
    unit: str, reason: str, evidence: str, scope: str, files: strs,
    basis: { type: 'string', enum: FINDING_BASES }, cites: str,
  }) },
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

// Codex and Claude enforce these schemas themselves. Providers that cannot (Devin, a custom command)
// print JSON as text, so the harness checks it against the same schema. Returns a list of problems.
export function validate(schema, value, at = 'answer') {
  const types = [].concat(schema.type ?? [])
  const kind = v => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v)
  const fits = t => kind(value) === t || (t === 'number' && kind(value) === 'integer')
  if (types.length && !types.some(fits)) return [`${at} should be ${types.join(' or ')}, got ${kind(value)}`]
  if (schema.enum && !schema.enum.includes(value)) return [`${at} should be one of ${schema.enum.join(', ')}`]
  const problems = []
  if (kind(value) === 'object') {
    for (const key of schema.required ?? []) if (!(key in value)) problems.push(`${at}.${key} is missing`)
    for (const [key, v] of Object.entries(value)) {
      const sub = schema.properties?.[key]
      if (sub) problems.push(...validate(sub, v, `${at}.${key}`))
      else if (schema.additionalProperties === false) problems.push(`${at}.${key} is not allowed`)
    }
  }
  if (kind(value) === 'array' && schema.items) value.forEach((v, i) => problems.push(...validate(schema.items, v, `${at}[${i}]`)))
  return problems
}

// The last complete top-level JSON object in a CLI's text output, ignoring prose and code fences around
// it. Every brace that opens a parseable object is a candidate; one that sits inside another parseable
// object (a property value, an array element) is not the answer.
export function extractJson(text) {
  const s = String(text ?? '').slice(-400000)
  const spans = []
  let tries = 0
  for (let start = s.lastIndexOf('{'); start !== -1 && tries < 4000; start = s.lastIndexOf('{', start - 1), tries++) {
    let depth = 0, inString = false, escaped = false
    for (let i = start; i < s.length; i++) {
      const c = s[i]
      if (inString) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === '"') inString = false; continue }
      if (c === '"') inString = true
      else if (c === '{') depth++
      else if (c === '}' && --depth === 0) {
        try {
          const v = JSON.parse(s.slice(start, i + 1))
          if (v && typeof v === 'object' && !Array.isArray(v)) spans.push({ start, end: i, v })
        } catch { /* not JSON from here */ }
        break
      }
    }
  }
  const top = spans.filter(a => !spans.some(b => b !== a && b.start < a.start && b.end >= a.end))
  return top.sort((a, b) => b.end - a.end)[0]?.v ?? null
}

export const IMPROVE = obj({
  kind: { type: 'string', enum: ['capability', 'steering'] },
  hypothesis: str,
  evidence: strs,
  change: str,
  expected_fixes: strs,
  // The cost stages (src/bench.mjs STAGES) the change is meant to make cheaper; empty for a score change.
  target_stages: { type: 'array', items: { type: 'string', enum: ['plan', 'tests', 'build', 'unitReview', 'review', 'docs'] } },
  // Search tasks where the change should show, for one that fixes something only some tasks hit; empty
  // when it should show everywhere. Screening runs on them.
  target_tasks: strs,
  risk: str,
})
