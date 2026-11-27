// The gate opens on blast radius, not on confidence. It reads evidence in a fixed order:
// deterministic checks, then this run's trajectory, then past rollbacks, then the model last.

export const WIDE_ROLLBACK_LIMIT = 0.25

export function gate({ lane, checks = [], scope = { changed: [], violations: [] }, trajectory = {}, rollbackRate = 0, review = null }) {
  if (lane === 'hard') {
    return { decision: 'hold', reason: 'Hard-to-reverse lane. It does not open automatically.' }
  }

  const red = checks.filter(c => !c.ok)
  if (red.length) {
    return {
      decision: 'return',
      reason: `${red.map(c => c.command).join(', ')} failed`,
      evidence: red.map(c => `${c.command} exited ${c.code}: ${c.output.trim().split('\n').slice(-6).join(' | ')}`).join('\n'),
    }
  }
  if (scope.violations.length) {
    return {
      decision: 'return',
      reason: 'The diff changed files this unit does not own.',
      evidence: scope.violations.join(', '),
      scope: 'Revert changes to the listed files. Change only owned files.',
    }
  }

  if (lane === 'contained') {
    return { decision: 'merge', reason: 'Contained lane: checks green and diff in scope.' }
  }

  const attempts = trajectory.attempts ?? 1
  const violations = trajectory.scopeViolations ?? 0
  if (attempts >= 3 || violations > 1) {
    return { decision: 'hold', reason: `Wide lane with an unclean trajectory (${attempts} attempts, ${violations} scope violations).` }
  }
  if (rollbackRate > WIDE_ROLLBACK_LIMIT) {
    return { decision: 'hold', reason: `Wide-lane work in this project was rolled back ${Math.round(rollbackRate * 100)}% of the time.` }
  }
  if (!review) return { decision: 'review' }
  if (review.verdict === 'pass') {
    return { decision: 'merge', reason: 'Wide lane: checks green, clean trajectory, review found no defect.' }
  }
  return { decision: 'return', reason: review.reason, evidence: review.evidence, scope: review.scope }
}

// What travels with a return: one unit, a verdict, the reason, the evidence, and a scope fence.
export function envelope({ unit, verdict = 'red', reason, evidence, scope }) {
  return [
    `UNIT      ${unit}`,
    `VERDICT   ${verdict}`,
    `REASON    ${reason || 'unspecified'}`,
    `EVIDENCE  ${String(evidence || 'none').replace(/\n/g, '\n          ')}`,
    `SCOPE     ${scope || 'Fix this unit only. Do not touch files outside it.'}`,
  ].join('\n')
}
