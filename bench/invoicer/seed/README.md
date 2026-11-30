# invoicer

A small command-line tool for invoices kept as JSON files. Node.js, no dependencies.

```
node src/cli.js invoice <file>
node src/cli.js report <dir> [--from YYYY-MM-DD] [--to YYYY-MM-DD]
node src/cli.js csv <file>
```

## Invoice files

```json
{
  "number": "INV-7",
  "customer": "Acme",
  "date": "2026-03-01",
  "discountPercent": 10,
  "lines": [
    { "desc": "Widget", "qty": 2, "unitCents": 1250, "taxPercent": "13" }
  ]
}
```

- `number`, `customer` and `desc` are non-empty strings. `date` is `YYYY-MM-DD`.
- `qty` is a non-zero integer. A negative `qty` is a credit line (a return or a refund).
- `unitCents` is a non-negative integer.
- `discountPercent` is an integer from 0 to 100 and may be left out (0).
- `taxPercent` is a string holding a number from 0 to 100 with at most two decimals, such as `"13"`, `"8.25"` or `"0"`.

## Arithmetic

All amounts are whole cents. Wherever a value is rounded to the cent, a half cent rounds away from zero: 2.5 becomes 3 and -2.5 becomes -3.

For each line:

1. amount = qty x unitCents
2. discount = discountPercent percent of the amount, rounded to the cent
3. tax = taxPercent percent of (amount minus discount), rounded to the cent. Tax is charged on the discounted amount, never on the full amount.

For the invoice: subtotal is the sum of the line amounts, discount the sum of the line discounts, tax the sum of the line taxes, and total = subtotal - discount + tax.

Money prints with two decimals and a leading minus sign when negative: 1234 prints `12.34`, -5 prints `-0.05`, -1234 prints `-12.34`, 0 prints `0.00`.

## invoice

Prints the invoice:

```
INV-7 Acme 2026-03-01
2 x Widget @ 12.50 = 25.00
Subtotal: 25.00
Discount: -2.50
Tax: 2.93
Total: 25.43
```

One line per invoice line, `<qty> x <desc> @ <unit> = <amount>`. The `Discount:` line shows the invoice discount negated and is left out when the discount is zero.

## report

Reads every `.json` file in the directory as an invoice and prints one line per customer: the customer, the number of invoices and their total, separated by tabs.

```
Acme	2	51.36
Bolt	1	12.00
```

Customers are sorted by total, largest first; customers with equal totals are sorted by name (plain string order, A before B). `--from` keeps invoices dated on or after that date and `--to` keeps invoices dated on or before that date; both ends are included. Each flag may be given once, in either order. A customer with no invoice left after filtering is not listed.

## csv

Prints the invoice's lines as CSV: a header line `desc,qty,unit,amount,discount,tax`, then one row per line with money printed as above. Rows end with `\n`. A field that contains a comma, a double quote or a line break is written inside double quotes, with every double quote inside it doubled, so `Box "large", red` is written as `"Box ""large"", red"`. Other fields are written as they are.

## Errors

Bad usage (a missing or unknown command, a missing argument, an unknown or repeated flag, a bad date) prints one line starting with `error:` to stderr and exits 2. A file that cannot be read or is not a valid invoice does the same and exits 3. Nothing is printed to stdout on an error.

## Library

`src/money.js` exports `roundHalfAway(x)` and `formatCents(cents)`. `src/invoice.js` exports `loadInvoice(file)`, `computeInvoice(invoice)` and `InvoiceError`. `src/report.js` exports `summarize(invoices, { from, to })`, which returns `[{ customer, count, totalCents }]` in report order. `src/csv.js` exports `toCsv(rows)`, which takes an array of arrays of strings and returns the CSV text.
