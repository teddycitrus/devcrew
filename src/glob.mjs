// Minimal glob matching for ownership checks: `**`, `*` and `?` over forward-slash paths.

export function normalize(file) {
  return String(file).replace(/\\/g, '/').replace(/^\.\//, '')
}

export function globToRegex(pattern) {
  const p = normalize(pattern)
  let out = ''
  for (let i = 0; i < p.length; i++) {
    const c = p[i]
    if (c === '*' && p[i + 1] === '*') {
      if (p[i + 2] === '/') { out += '(?:.*/)?'; i += 2 } else { out += '.*'; i += 1 }
    } else if (c === '*') {
      out += '[^/]*'
    } else if (c === '?') {
      out += '[^/]'
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  // A bare directory owns everything below it.
  if (!/[*?]/.test(p) && !/\.[^/]+$/.test(p)) out += '(?:/.*)?'
  return new RegExp(`^${out}$`, 'i')
}

export function matches(file, patterns) {
  const f = normalize(file)
  return patterns.some(p => globToRegex(p).test(f))
}

// Two ownership lists overlap when either side's pattern matches the other's literal text,
// or when both name the same directory prefix.
export function overlaps(a, b) {
  for (const p of a) {
    for (const q of b) {
      const np = normalize(p)
      const nq = normalize(q)
      if (np.toLowerCase() === nq.toLowerCase()) return true
      if (globToRegex(np).test(nq.replace(/\*\*?|\?/g, 'x')) || globToRegex(nq).test(np.replace(/\*\*?|\?/g, 'x'))) return true
      const sp = np.split(/[*?]/)[0]
      const sq = nq.split(/[*?]/)[0]
      if (sp && sq && (sp.startsWith(sq) || sq.startsWith(sp)) && (/[*?]/.test(np) && /[*?]/.test(nq))) return true
    }
  }
  return false
}
