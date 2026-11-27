import fs from 'node:fs'
import path from 'node:path'
import { gitTry } from './git.mjs'
import { dataRoot, ensureDir, projectKey, readText, writeText } from './util.mjs'
import { dedupe } from './checks.mjs'
import { normalize, overlaps } from './glob.mjs'

// Constraints live in the project so they travel with the code. History is machine-local.
export function constraintsFile(project) {
  return path.join(project, '.devcrew', 'constraints.md')
}

export function readConstraints(project) {
  return readText(constraintsFile(project))
    .split(/\r?\n/)
    .filter(line => line.startsWith('- '))
    .map(line => line.slice(2).trim())
}

const HEADER = '# DevCrew constraints\n\nRules derived from accepted work. The splitter reads them at the start of every run.\n\n'

export function addConstraints(dir, rules) {
  const file = constraintsFile(dir)
  const existing = readConstraints(dir)
  const fresh = dedupe(rules, existing)
  if (!fresh.length) return []
  const body = existing.length ? readText(file).replace(/\s*$/, '\n') : HEADER
  writeText(file, body + fresh.map(r => `- ${r}`).join('\n') + '\n')
  return fresh
}

function historyFile(project) {
  return path.join(ensureDir(path.join(dataRoot(), 'projects', projectKey(project))), 'history.jsonl')
}

export function readHistory(project) {
  return readText(historyFile(project))
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => { try { return JSON.parse(line) } catch { return null } })
    .filter(Boolean)
}

export function appendHistory(project, entry) {
  fs.appendFileSync(historyFile(project), `${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`)
}

// Rollback history per unit. A shipped unit counts as rolled back when its run's commit was
// reverted, or when every file it changed is back to the content it had before the ship.
export async function unitRollbacks(project, history = readHistory(project)) {
  const stats = []
  for (const h of history.filter(x => x.event === 'shipped' && x.sha)) {
    const revert = await gitTry(project, 'log', '--all', '--format=%H', `--grep=This reverts commit ${h.sha}`)
    const whole = revert.code === 0 && revert.stdout.trim() !== ''
    for (const u of h.units ?? []) {
      let undone = whole
      if (!undone && u.files?.length) {
        undone = true
        for (const f of u.files) {
          const before = await gitTry(project, 'rev-parse', `${h.sha}^:${f}`)
          const now = await gitTry(project, 'rev-parse', `HEAD:${f}`)
          const b = before.code === 0 ? before.stdout.trim() : 'missing'
          const n = now.code === 0 ? now.stdout.trim() : 'missing'
          if (b !== n) { undone = false; break }
        }
      }
      stats.push({ run: h.run, unit: u.id, lane: u.lane, owns: u.owns ?? [], rolledBack: undone })
    }
  }
  return stats
}

// The rollback rate a gate reads for one unit: similar past units (same lane, overlapping
// ownership or the same top-level folder), else the lane as a whole, else none.
export function rollbackRateFor(unit, stats) {
  const top = p => normalize(p).split('/')[0].toLowerCase()
  const sameLane = stats.filter(s => s.lane === unit.lane)
  const similar = sameLane.filter(s => overlaps(s.owns, unit.owns ?? []) || s.owns.some(o => (unit.owns ?? []).some(p => top(o) === top(p))))
  const pool = similar.length ? similar : sameLane
  if (!pool.length) return { rate: 0, samples: 0, basis: 'no history' }
  const rate = pool.filter(s => s.rolledBack).length / pool.length
  return { rate, samples: pool.length, basis: similar.length ? 'similar units' : `${unit.lane} lane` }
}
