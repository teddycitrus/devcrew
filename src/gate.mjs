// The gate opens on blast radius, not on confidence. It reads evidence in a fixed order:
// deterministic checks, then this run's trajectory, then past rollbacks, then the model last.
import { trajectoryProblems } from './trajectory.mjs'

export const WIDE_ROLLBACK_LIMIT = 0.25

export function gate({ lane, checks = [], scope = { changed: [], violations: [] }, trajectory = {}, rollbackRate = 0, review = null }) {
  if (lane === 'hard') {
    return { decision: 'hold', reason: 'Hard-to-reverse lane. It does not open automatically.' }
  }

  const red = checks.filter(c => !c.ok)
  if (red.length) {
    return {
      decision: 'return',
      reason: red.map(c => `${c.command} ${c.code === 'timeout' ? 'did not finish in time' : 'failed'}`).join(', '),
      evidence: red.map(c => `${c.command} ${c.code === 'timeout' ? `was stopped after ${Math.round((c.ms ?? 0) / 60000)} minutes` : `exited ${c.code}`}: ${c.output.trim().split('\n').slice(-6).join(' | ')}`).join('\n'),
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
    // Rollback history still counts here: similar work that kept getting undone earns a review.
    if (rollbackRate <= WIDE_ROLLBACK_LIMIT) return { decision: 'merge', reason: 'Contained lane: checks green and diff in scope.' }
    if (!review) return { decision: 'review' }
    if (review.verdict === 'pass') return { decision: 'merge', reason: 'Contained lane with past rollbacks: checks green and review found no defect.' }
    return { decision: 'return', reason: review.reason, evidence: review.evidence, scope: review.scope }
  }

  const problems = trajectoryProblems(trajectory)
  if (problems.length) {
    return { decision: 'hold', reason: `Wide lane with an unclean trajectory: ${problems.join(', ')}.` }
  }
  if (rollbackRate > WIDE_ROLLBACK_LIMIT) {
    return { decision: 'hold', reason: `Similar wide-lane work in this project was rolled back ${Math.round(rollbackRate * 100)}% of the time.` }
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
