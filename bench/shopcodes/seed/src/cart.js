class CartError extends Error {}

// Prices a cart ({ lines: [{ sku, qty }] }) against a catalog Map. Returns the priced lines in cart
// order and the subtotal, all in integer cents.
function priceCart(cart, catalog) {
  if (!cart || !Array.isArray(cart.lines)) throw new CartError('cart must have a lines array')
  const lines = []
  for (const { sku, qty } of cart.lines) {
    const p = catalog.get(sku)
    if (!p) throw new CartError(`unknown sku ${sku}`)
    if (!Number.isInteger(qty) || qty < 1) throw new CartError(`bad quantity for ${sku}`)
    lines.push({ sku, name: p.name, category: p.category, qty, unitCents: p.priceCents, totalCents: p.priceCents * qty })
  }
  return { lines, subtotalCents: lines.reduce((s, l) => s + l.totalCents, 0) }
}

module.exports = { priceCart, CartError }
