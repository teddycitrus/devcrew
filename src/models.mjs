import os from 'node:os'
import path from 'node:path'
import { readJson, readText } from './util.mjs'

// Which model an account runs for a role. An account's own `model` always wins, then a per-role or
// per-weight entry in its `models`. Otherwise the plan decides: a top plan puts its most capable model
// on the judgment-heavy roles (spec, cut, review, improve) and its main model on the bulk work
// (building, tests), a mid plan runs its main model on heavy roles, and light roles (outsider,
// learner) get the cheaper everyday model, so premium usage goes where it matters. An account close
// to its usage limit steps down one rung; a model the login turned down is skipped. modelForNode moves a
// Claude account's integration review, split and replan from the top model to the main one.

const JUDGMENT = new Set(['architect', 'reviewer', 'improver'])
const LIGHT = new Set(['outsider', 'learner'])
export const STEP_DOWN_AT = 0.8

// Codex lists the models a login may use in models_cache.json, with a description per model.
// Visible, current models only; "most capable" marks the top one, "fast and affordable" the cheap one.
export function codexModels(home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')) {
  const cache = readJson(path.join(home, 'models_cache.json'), null)
  const listed = (Array.isArray(cache?.models) ? cache.models : [])
    .filter(m => m?.slug && m.visibility !== 'hide' && !m.upgrade && !/legacy|previous generation|retires/i.test(m.description ?? ''))
    .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
  if (!listed.length) return null
  const capable = listed.find(m => /most capable/i.test(m.description ?? '')) ?? listed[0]
  const everyday = listed.find(m => m !== capable && !/fast and affordable|easier tasks|visual|computer use/i.test(m.description ?? '')) ?? capable
  const cheap = listed.find(m => /fast and affordable|easier tasks/i.test(m.description ?? '')) ?? everyday
  // A model set at the top of config.toml is the owner's choice for this login's main work.
  const toml = readText(path.join(home, 'config.toml'))
  const configured = toml.split(/^\s*\[/m)[0].match(/^\s*model\s*=\s*"([^"]+)"/m)?.[1] ?? null
  return { capable: capable.slug, everyday: everyday.slug, cheap: cheap.slug, configured }
}

// The highest share of any usage window that has not reset yet, 0 to 1, or null when unknown.
export function usedShare(entry, now = new Date()) {
  const live = Object.values(entry?.windows ?? {}).filter(w => Number.isFinite(w?.used) && (!w.resetsAt || new Date(w.resetsAt) > now))
  return live.length ? Math.max(...live.map(w => w.used)) : null
}

// A ladder names four models: top (most capable), main (the bulk work), fallback (the strong everyday
// model heavy roles step down to) and light (documents and notes). Heavy roles never go below fallback.
function rungsFor(role, tier, { top, main, fallback, light }) {
  if (LIGHT.has(role)) return [light]
  if (tier >= 0.85) return JUDGMENT.has(role) ? [top, main, fallback] : [main, fallback]
  if (tier >= 0.5) return [main, fallback]
  return [fallback]
}

export function ladderFor(account, { codex = codexModels } = {}) {
  if (account.provider === 'claude') return { top: 'fable', main: 'opus', fallback: 'sonnet', light: 'sonnet' }
  if (account.provider !== 'codex') return null
  const found = codex(account.home ?? undefined)
  if (!found) return null
  // A model set in config.toml is the owner's pick for the main work; it steps down to the everyday model.
  if (found.configured) {
    const fallback = found.everyday !== found.configured ? found.everyday : found.capable !== found.configured ? found.capable : found.cheap
    return { top: found.configured, main: found.configured, fallback, light: found.cheap }
  }
  return { top: found.capable, main: found.everyday, fallback: found.everyday, light: found.cheap }
}

export function modelFor(account, role, { tierOf, usage = {}, now = new Date(), codex = codexModels } = {}) {
  if (account.model) return account.model
  const pinned = account.models?.[role] ?? account.models?.[LIGHT.has(role) ? 'light' : 'heavy']
  if (pinned) return pinned
  if (account.models === false) return undefined
  const ladder = ladderFor(account, { codex })
  if (!ladder) return undefined
  const tier = tierOf ? tierOf(account) : 0.6
  const entry = usage[account.id] ?? {}
  const refused = new Set(entry.unavailableModels ?? [])
  let rungs = [...new Set(rungsFor(role, tier, ladder))].filter(m => !refused.has(m))
  // Close to the limit: drop the top rung so the remaining usage stretches further.
  const used = usedShare(entry, now)
  if (used != null && used >= STEP_DOWN_AT && rungs.length > 1) rungs = rungs.slice(1)
  // Nothing left the login accepts: let the CLI pick its default.
  return rungs[0]
}

// The integration review runs only after every deterministic check is green and judges by running commands,
// so on a Claude account it takes the main model where the plan would give it the top one. Split and replan
// take it too: they cut an already written spec into units whose ownership the gate checks, so the top
// model's rate buys little there. The spec keeps the top model. A model pinned on the account or for the
// role still wins, and the devcrew 2 key codex.model pins every Codex account that sets none of its own.
const MAIN_KINDS = new Set(['review', 'split', 'replan'])
export function modelForNode(account, role, node, { cfg = {}, ...opts } = {}) {
  if (account.provider === 'codex' && !account.model && cfg.codex?.model) return cfg.codex.model
  const m = modelFor(account, role, opts)
  if (account.provider !== 'claude' || !MAIN_KINDS.has(String(node).split(':')[0]) || account.model || account.models?.[role] || account.models?.heavy) return m
  const ladder = ladderFor(account, opts)
  const refused = new Set(opts.usage?.[account.id]?.unavailableModels ?? [])
  return ladder && m === ladder.top && !refused.has(ladder.main) ? ladder.main : m
}

// A model the provider turned down for this login (not found, not on this plan).
export const MODEL_UNAVAILABLE = /model_not_found|issue with the selected model|model[^\n]{0,60}(is not (supported|available)|not found|does not exist|unknown|not allowed)|unknown model|unsupported model/i
