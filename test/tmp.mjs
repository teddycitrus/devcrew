import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Temp folders made by a test file, removed when its process exits.
// Set DEVCREW_KEEP_TMP=1 to keep them for debugging.
const made = []

export function tmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`))
  made.push(dir)
  return dir
}

process.on('exit', () => {
  if (process.env.DEVCREW_KEEP_TMP === '1') return
  for (const dir of made.reverse()) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* a locked file stays for the OS to clean */ }
  }
})
