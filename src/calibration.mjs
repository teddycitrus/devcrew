import path from 'node:path'
import { PROVIDERS, tierOf } from './accounts.mjs'
import { modelForNode } from './models.mjs'
import { dataRoot, readJson, writeJson } from './util.mjs'

// What devcrew calibrate measured, and how it changes the scores that rank accounts.
//
// The provider scores in accounts.mjs are guesses. Calibration gives every account the same work with
// known answers (src/calibrate.mjs), and this file turns the results into a score per account and role.
// The rates are compared with each other, never read as absolute: hard tasks lower everyone's rate, and an
// account nobody measured must not come out ahead for having skipped them. So the measured accounts share
// out the average of their own guesses in proportion to how they did, and a lone one keeps its guess.

export const CALIBRATED_ROLES = ['reviewer', 'tester', 'builder']
// The guess weighs as much as this many graded outcomes.
const GUESS_WEIGHT = 8

export const calibrationFile = () => path.join(dataRoot(), 'calibration.json')
export const loadResults = () => readJson(calibrationFile(), { results: {} })
// Saves one account's results in a role. `cases` names the whole case set they belong to, and `complete`
// says whether every job of that set is in.
export function saveResults({ account, role, model, cases, jobs, complete = false }) {
  const all = loadResults()
  ;((all.results ??= {})[account] ??= {})[role] = { model, cases, at: new Date().toISOString(), complete, jobs }
  writeJson(calibrationFile(), all)
}

// The node whose work each role is measured on.
const MEASURED_NODE = { reviewer: 'review', tester: 'tests', builder: 'unit' }
// The model an account's plan puts on that node, whatever its usage is today. Results belong to it: when the
// pick changes (a new Codex model, another plan), the account goes back to its guess until it is measured
// again.
export const planModel = (account, role, usage = {}, cfg = {}) => modelForNode(account, role, MEASURED_NODE[role], { tierOf, cfg, usage: { [account.id]: { unavailableModels: usage[account.id]?.unavailableModels } } }) ?? 'default'

// One account's rate in a role. A reviewer's is the mean of two shares, planted bugs caught and correct
// builds passed, so neither passing everything nor rejecting everything scores well.
export function rateOf(jobs, role) {
  const list = Object.values(jobs)
  const sum = part => part.reduce((t, r) => ({ ok: t.ok + r.ok, n: t.n + r.n }), { ok: 0, n: 0 })
  const all = sum(list)
  if (role !== 'reviewer') return { ...all, rate: all.n ? all.ok / all.n : 0 }
  const caught = sum(list.filter(r => !r.clean))
  const passed = sum(list.filter(r => r.clean))
  if (!caught.n || !passed.n) return { ...all, rate: all.n ? all.ok / all.n : 0 }
  return { ...all, rate: (caught.ok / caught.n + passed.ok / passed.n) / 2, caught, passed }
}

// Scores from finished measurements: { [account]: { [role]: { score, guess, rate, ok, n } } }. Only
// accounts that did the same jobs on the same cases are compared, the newest case set first.
export function calibratedScores(accounts, { results = loadResults().results ?? {}, usage = {}, cfg = {} } = {}) {
  const out = {}
  for (const role of CALIBRATED_ROLES) {
    const done = accounts
      .map(a => ({ a, r: results[a.id]?.[role] }))
      .filter(({ a, r }) => r?.complete && r.model === planModel(a, role, usage, cfg))
    const newest = done.map(({ r }) => r).sort((x, y) => String(y.at).localeCompare(String(x.at)))[0]?.cases
    const group = done.filter(({ r }) => r.cases === newest)
      .map(({ a, r }) => ({ a, guess: PROVIDERS[a.provider].scores[role] ?? 0, ...rateOf(r.jobs, role) }))
    const mean = key => group.reduce((t, g) => t + g[key], 0) / group.length
    for (const g of group) {
      const shown = mean('rate') > 0 ? mean('guess') * g.rate / mean('rate') : g.guess
      const score = Math.min(10, (GUESS_WEIGHT * g.guess + g.n * shown) / (GUESS_WEIGHT + g.n))
      const { a, ...rest } = g
      out[a.id] = { ...(out[a.id] ?? {}), [role]: { ...rest, score: Math.round(score * 100) / 100 } }
    }
  }
  return out
}
