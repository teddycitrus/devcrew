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

export async function changedFiles(dir, base, head = 'HEAD') {
  const out = await git(dir, 'diff', '--name-only', base, head)
  return out ? out.split(/\r?\n/).filter(Boolean) : []
}
