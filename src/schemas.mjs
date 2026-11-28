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

// The last complete JSON object in a CLI's text output, ignoring prose and code fences around it.
export function extractJson(text) {
  const s = String(text ?? '').slice(-400000)
  for (let start = s.lastIndexOf('{'); start !== -1; start = s.lastIndexOf('{', start - 1)) {
    let depth = 0, inString = false, escaped = false
    for (let i = start; i < s.length; i++) {
      const c = s[i]
      if (inString) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === '"') inString = false; continue }
      if (c === '"') inString = true
      else if (c === '{') depth++
      else if (c === '}' && --depth === 0) {
        try {
          const v = JSON.parse(s.slice(start, i + 1))
          // An object nested inside a larger one is not the answer; keep looking further left.
          if (v && typeof v === 'object' && !Array.isArray(v) && !/[{,]\s*"[^"]*"\s*:\s*$/.test(s.slice(0, start))) return v
        } catch { /* not JSON from here */ }
        break
      }
    }
  }
  return null
}

export const IMPROVE = obj({
  kind: { type: 'string', enum: ['capability', 'steering'] },
  hypothesis: str,
  evidence: strs,
  change: str,
  expected_fixes: strs,
  risk: str,
})
