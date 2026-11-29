# shop

Prices a cart against a product catalog and prints a receipt.

    node src/cli.js <catalog.json> <cart.json>

A catalog is a JSON array of products: `{ "sku": "apple", "name": "Apple", "priceCents": 50, "category": "fruit" }`.
A cart is `{ "lines": [{ "sku": "apple", "qty": 2 }] }`.

Exit codes: 0 success, 2 bad usage or unreadable JSON, 3 a cart error (unknown sku, bad quantity).

Run the tests with `npm test`.
