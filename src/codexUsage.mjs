// Harness metering for Codex subagents. `codex exec --json` reports only the parent thread's
// usage; threads Codex spawns on its own are recorded in its session files with a parent id.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function sessionsRoot() {
  return path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions')
}

// Pure: tokens used by every thread below rootId. metas are { id, parent, tokens }.
export function descendantTokens(metas, rootId) {
  const children = new Map()
  for (const m of metas) {
    if (!m.parent) continue
    children.set(m.parent, [...(children.get(m.parent) ?? []), m])
  }
  let total = 0
  const seen = new Set([rootId])
  const queue = [rootId]
  while (queue.length) {
    for (const child of children.get(queue.shift()) ?? []) {
      if (seen.has(child.id)) continue
      seen.add(child.id)
      total += child.tokens
      queue.push(child.id)
    }
  }
  return total
}

export function readSessionMeta(file) {
  const text = fs.readFileSync(file, 'utf8')
  const first = text.slice(0, text.indexOf('\n') === -1 ? undefined : text.indexOf('\n'))
  let meta
  try { meta = JSON.parse(first).payload ?? {} } catch { return null }
  const parent = meta.parent_thread_id ?? meta.source?.subagent?.thread_spawn?.parent_thread_id ?? null
  const totals = [...text.matchAll(/"total_token_usage":\{[^}]*"total_tokens":(\d+)/g)]
  return { id: meta.id, parent, tokens: totals.length ? Number(totals.at(-1)[1]) : 0 }
}

// Session files written since `since` (ms). Never throws: missing or unreadable files count as 0.
export function subagentTokens(threadId, { since, root = sessionsRoot() } = {}) {
  if (!threadId) return 0
  const metas = []
  const walk = (dir, depth) => {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = path.join(dir, e.name)
      if (e.isDirectory() && depth < 3) walk(p, depth + 1)
      else if (e.isFile() && e.name.endsWith('.jsonl')) {
        try {
          if (since && fs.statSync(p).mtimeMs < since) continue
          const m = readSessionMeta(p)
          if (m?.id) metas.push(m)
        } catch { /* unreadable: skip */ }
      }
    }
  }
  walk(root, 0)
  return descendantTokens(metas, threadId)
}
