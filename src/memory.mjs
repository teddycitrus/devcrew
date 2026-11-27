import fs from 'node:fs'
import path from 'node:path'
import { gitTry } from './git.mjs'
import { dataRoot, ensureDir, projectKey, readText, writeText } from './util.mjs'
import { dedupe } from './checks.mjs'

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

// Rollback rate per lane: shipped runs containing that lane whose commit was later reverted.
export async function rollbackRates(project, history = readHistory(project)) {
  const shipped = history.filter(h => h.event === 'shipped' && h.sha)
  const rates = {}
  for (const lane of ['contained', 'wide']) {
    const runs = shipped.filter(h => h.lanes?.includes(lane))
    if (!runs.length) { rates[lane] = 0; continue }
    let reverted = 0
    for (const h of runs) {
      const r = await gitTry(project, 'log', '--all', '--format=%H', `--grep=This reverts commit ${h.sha}`)
      if (r.code === 0 && r.stdout.trim()) reverted++
    }
    rates[lane] = reverted / runs.length
  }
  return rates
}
