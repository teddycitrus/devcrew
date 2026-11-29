#!/usr/bin/env node
const fs = require('fs')
const { loadCatalog } = require('./catalog')
const { priceCart, CartError } = require('./cart')
const { receipt } = require('./receipt')

function fail(code, message) {
  process.stderr.write(`error: ${message}\n`)
  process.exit(code)
}

function main(argv) {
  if (argv.length !== 2) fail(2, 'usage: node src/cli.js <catalog.json> <cart.json>')
  const [catalogFile, cartFile] = argv
  let catalog, cart
  try {
    catalog = loadCatalog(catalogFile)
    cart = JSON.parse(fs.readFileSync(cartFile, 'utf8'))
  } catch (err) {
    fail(2, err.message)
  }
  let priced
  try {
    priced = priceCart(cart, catalog)
  } catch (err) {
    if (err instanceof CartError) fail(3, err.message)
    throw err
  }
  process.stdout.write(receipt(priced))
}

main(process.argv.slice(2))
