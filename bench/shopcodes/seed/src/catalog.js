const fs = require('fs')

// Reads a catalog file (a JSON array of { sku, name, priceCents, category }) into a Map by sku.
function loadCatalog(file) {
  const items = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!Array.isArray(items)) throw new Error('catalog must be a JSON array')
  const bySku = new Map()
  for (const p of items) bySku.set(p.sku, p)
  return bySku
}

module.exports = { loadCatalog }
