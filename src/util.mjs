import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

export const isWindows = process.platform === 'win32'

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function writeText(file, text) {
  ensureDir(path.dirname(file))
  fs.writeFileSync(file, text)
}

export function readText(file, fallback = '') {
  try { return fs.readFileSync(file, 'utf8') } catch { return fallback }
}

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')) } catch { return fallback }
}

export function writeJson(file, value) {
  writeText(file, JSON.stringify(value, null, 2))
}

export function dataRoot() {
  const base = process.env.DEVCREW_HOME
    || (isWindows ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'DevCrew')
      : path.join(os.homedir(), '.devcrew'))
  return ensureDir(base)
}

export function runsRoot() {
  return ensureDir(path.join(dataRoot(), 'runs'))
}

export function projectKey(project) {
  const normal = path.resolve(project).toLowerCase()
  return crypto.createHash('sha1').update(normal).digest('hex').slice(0, 12)
}

export function newRunId(now = new Date()) {
  const pad = n => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return `${stamp}-${crypto.randomBytes(2).toString('hex')}`
}

export function tail(text, max = 3000) {
  const s = String(text ?? '')
  return s.length > max ? `...${s.slice(-max)}` : s
}

export function say(line) {
  process.stdout.write(`${line}\n`)
}

export function list(items) {
  return items.length ? items.map(item => `- ${item}`).join('\n') : '(none)'
}
