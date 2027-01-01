import { runProcess } from './harness.mjs'

export async function gitTry(cwd, ...args) {
  return runProcess(['git'], args, { cwd })
}

export async function git(cwd, ...args) {
  const r = await gitTry(cwd, ...args)
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${r.stderr.trim() || r.stdout.trim()}`)
  return r.stdout.trim()
}

export async function isRepoRoot(dir) {
  const r = await gitTry(dir, 'rev-parse', '--show-toplevel')
  if (r.code !== 0) return false
  const top = r.stdout.trim().replace(/\//g, '\\').toLowerCase()
  return top === dir.replace(/\//g, '\\').replace(/\\$/, '').toLowerCase()
}

export async function isClean(dir) {
  return (await git(dir, 'status', '--porcelain')) === ''
}

export async function commitAll(dir, message) {
  await git(dir, 'add', '-A')
  const staged = await gitTry(dir, 'diff', '--cached', '--quiet')
  if (staged.code === 0) return false
  await git(dir, 'commit', '-q', '-m', message)
  return true
}

// A rename counts as both files: git would list only the new one, and a file someone may not touch could
// then be moved away unseen.
export async function changedFiles(dir, base, head = 'HEAD') {
  const out = await git(dir, 'diff', '--no-renames', '--name-only', base, head)
  return out ? out.split(/\r?\n/).filter(Boolean) : []
}

// Interpreter and tool caches are never source. Keep them out of every commit the harness
// makes, through the repository's local exclude file (shared by all worktrees, never committed).
export const ARTIFACTS = ['__pycache__/', '*.py[cod]', '.pytest_cache/', '.mypy_cache/', '.ruff_cache/', '.coverage', 'node_modules/', '.DS_Store']

export async function excludeArtifacts(dir) {
  const { default: fs } = await import('node:fs')
  const { default: path } = await import('node:path')
  let common = await git(dir, 'rev-parse', '--git-common-dir')
  if (!path.isAbsolute(common)) common = path.join(dir, common)
  const file = path.join(common, 'info', 'exclude')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const have = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  const lines = new Set(have.split(/\r?\n/).map(l => l.trim()))
  const missing = ARTIFACTS.filter(p => !lines.has(p))
  if (missing.length) fs.appendFileSync(file, `${have && !have.endsWith('\n') ? '\n' : ''}# devcrew: build artifacts\n${missing.join('\n')}\n`)
  return missing
}
