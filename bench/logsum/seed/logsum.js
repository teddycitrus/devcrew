#!/usr/bin/env node
const fs = require('fs')
const { parseLine } = require('./src/parse')
const { summarize, format } = require('./src/summary')

function fail(code, message) {
  process.stderr.write(`error: ${message}\n`)
  process.exit(code)
}

const args = process.argv.slice(2)
if (args.length !== 1) fail(2, 'usage: node logsum.js <access.log>')
let text
try {
  text = fs.readFileSync(args[0], 'utf8')
} catch (err) {
  fail(2, `cannot read ${args[0]}`)
}
const entries = []
let malformed = 0
for (const line of text.split(/\r?\n/)) {
  if (!line.trim()) continue
  const e = parseLine(line)
  if (e) entries.push(e)
  else malformed++
}
process.stdout.write(format(summarize(entries), malformed))
