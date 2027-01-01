'use strict'
const fs = require('fs')

const FILE = process.env.LEDGER_FILE ?? 'ledger.json'
const NAME = /^[a-z0-9_]{1,32}$/
const AMOUNT = /^[0-9]+(\.[0-9]{1,2})?$/

class LedgerError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}
const usage = message => new LedgerError(2, message)

// Balances are BigInt cents, exact at any size. The file holds them as numbers, or as digits in a string once
// a number would round them.
function load() {
  let text
  try {
    text = fs.readFileSync(FILE, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return new Map()
    throw err
  }
  return new Map(Object.entries(JSON.parse(text)).map(([name, cents]) => [name, BigInt(cents)]))
}

const stored = cents => (cents <= Number.MAX_SAFE_INTEGER ? Number(cents) : String(cents))

function save(accounts) {
  const temp = `${FILE}.${process.pid}.tmp`
  fs.writeFileSync(temp, JSON.stringify(Object.fromEntries([...accounts].map(([name, cents]) => [name, stored(cents)])), null, 2))
  fs.renameSync(temp, FILE)
}

function checkName(name) {
  if (!NAME.test(name)) throw usage(`invalid account name: ${JSON.stringify(name)}`)
}

// "12.3" to 1230 cents, without going through floating point.
function parseAmount(text) {
  if (!AMOUNT.test(text)) throw usage(`invalid amount: ${JSON.stringify(text)}`)
  const [whole, fraction = ''] = text.split('.')
  const cents = BigInt(whole + fraction.padEnd(2, '0'))
  if (cents === 0n) throw usage('the amount must be greater than zero')
  return cents
}

function format(cents) {
  return `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`
}

function need(accounts, name) {
  if (!accounts.has(name)) throw new LedgerError(3, `no account named ${name}`)
}

const COMMANDS = {
  open: {
    args: 1,
    run(name) {
      checkName(name)
      const accounts = load()
      if (accounts.has(name)) throw new LedgerError(4, `account ${name} already exists`)
      accounts.set(name, 0n)
      save(accounts)
    },
  },
  deposit: {
    args: 2,
    run(name, amount) {
      checkName(name)
      const cents = parseAmount(amount)
      const accounts = load()
      need(accounts, name)
      accounts.set(name, accounts.get(name) + cents)
      save(accounts)
    },
  },
  withdraw: {
    args: 2,
    run(name, amount) {
      checkName(name)
      const cents = parseAmount(amount)
      const accounts = load()
      need(accounts, name)
      if (cents > accounts.get(name)) throw new LedgerError(5, `${name} does not have ${format(cents)}`)
      accounts.set(name, accounts.get(name) - cents)
      save(accounts)
    },
  },
  transfer: {
    args: 3,
    run(from, to, amount) {
      checkName(from)
      checkName(to)
      const cents = parseAmount(amount)
      if (from === to) throw usage('cannot transfer to the same account')
      const accounts = load()
      need(accounts, from)
      need(accounts, to)
      if (cents > accounts.get(from)) throw new LedgerError(5, `${from} does not have ${format(cents)}`)
      accounts.set(from, accounts.get(from) - cents)
      accounts.set(to, accounts.get(to) + cents)
      save(accounts)
    },
  },
  balance: {
    args: 1,
    run(name) {
      checkName(name)
      const accounts = load()
      need(accounts, name)
      process.stdout.write(`${format(accounts.get(name))}\n`)
    },
  },
  list: {
    args: 0,
    run() {
      const names = [...load()].sort(([a], [b]) => (a < b ? -1 : 1))
      for (const [name, cents] of names) process.stdout.write(`${name} ${format(cents)}\n`)
    },
  },
}

function main([command, ...args]) {
  try {
    if (!Object.hasOwn(COMMANDS, command ?? '')) throw usage(command ? `unknown command: ${JSON.stringify(command)}` : 'no command given')
    const { args: count, run } = COMMANDS[command]
    if (args.length !== count) throw usage(`${command} takes ${count} argument(s), got ${args.length}`)
    run(...args)
    return 0
  } catch (err) {
    process.stderr.write(`${err.message.replace(/[\r\n\u2028\u2029]+/g, ' ')}\n`)
    return err instanceof LedgerError ? err.code : 1
  }
}

process.exitCode = main(process.argv.slice(2))
