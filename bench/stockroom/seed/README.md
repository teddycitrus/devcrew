# stockroom

Keeps stock for a small warehouse. Every stock movement is recorded in an append-only journal, and the tool answers how much of each product is on hand, reserved and available at any moment.

## Data

A data folder holds two files.

`catalog.json` maps each SKU to its name and pack size, the number of single items (eaches) in one pack:

```json
{"BOLT-M6": {"name": "M6 bolt", "pack": 50}, "DRILL": {"name": "Cordless drill"}}
```

`pack` defaults to 1 and must be a positive integer.

`journal.jsonl` holds one movement per line as a JSON object. Blank lines are ignored. A missing journal is an empty one. Fields:

| Field | Meaning |
|---|---|
| `id` | Unique in the journal |
| `ts` | ISO 8601 time, for example `2026-03-01T09:30:00Z` or `2026-03-01T04:30:00-05:00`. A time with no offset is UTC |
| `kind` | `receive`, `ship`, `reserve`, `release`, `return` or `count` |
| `sku` | The product; every kind except `release` and `return` has one |
| `qty` | Whole number, at least 1 (at least 0 for `count`); `release` has none |
| `unit` | `each` or `pack`, default `each` |
| `ref` | `release`: the reservation it releases. `ship`: optionally the reservation it fills. `return`: the shipment it returns from |

## Rules

Quantities are kept in eaches: `qty` packs is `qty` times the SKU's pack size.

1. Movements apply in the order of the moment they happened, comparing times across offsets (`2026-03-01T10:00:00-05:00` is the same moment as `2026-03-01T15:00:00Z`). Movements at the same moment apply in the order they appear in the journal.
2. `receive` adds `qty` to on hand.
3. `ship` takes `qty` from on hand. With `ref`, the reservation's open quantity goes down by `qty`, but not below 0.
4. `reserve` opens a reservation of `qty` for the SKU. Its open quantity counts as reserved.
5. `release` closes the reservation `ref`: its open quantity drops to 0.
6. `return` puts `qty` back on hand for the SKU of shipment `ref`. Its `unit` is the return's own, whatever unit the shipment used.
7. `count` records a stocktake: on hand becomes `qty`, whatever it was.
8. A reservation expires 48 hours after its `ts`. From that moment on, its open quantity no longer counts as reserved.

Available is on hand minus reserved, and can be negative after a count.

The state at a time `T` applies every movement at or before `T` and counts a reservation as reserved only if it has not expired by `T`. Every command takes `--at T` in the same format as `ts`; the default is now.

## Commands

```
python stock.py DIR report [--at T]
python stock.py DIR available SKU [--at T]
python stock.py DIR history SKU [--at T]
python stock.py DIR ship SKU QTY [--unit each|pack] [--ref RESERVATION] [--at T] [--id ID]
python stock.py DIR reserve SKU QTY [--unit each|pack] [--at T] [--id ID]
python stock.py DIR release RESERVATION [--at T] [--id ID]
python stock.py DIR return SHIPMENT QTY [--unit each|pack] [--at T] [--id ID]
python stock.py DIR count SKU QTY [--unit each|pack] [--at T] [--id ID]
```

`report` prints a header line `sku<TAB>on_hand<TAB>reserved<TAB>available`, then one line per catalog SKU in SKU order with those numbers in eaches.

`available` prints the SKU's available eaches.

`history` prints one line per movement that touched the SKU, in the order they apply: `ts<TAB>id<TAB>kind<TAB>on hand after it`, with `ts` as written in the journal. A `release` or `return` touches the SKU of its reservation or shipment.

The other commands append one movement with `ts` set to `--at` as given (or now, written `YYYY-MM-DDTHH:MM:SSZ`), `id` set to `--id` or `m` followed by one more than the highest `m<number>` id in the journal, and print its id. They judge the stock as of that time and refuse when:

- `ship`: the quantity is more than available, plus the open quantity of reservation `--ref` if that reservation still counts as reserved. The reservation must exist and be for the same SKU.
- `reserve`: the quantity is more than available.
- `release`: the reservation does not exist.
- `return`: the shipment does not exist, or the eaches returned from it would add up to more than it shipped.

## Exit codes

| Code | When |
|---|---|
| 0 | Success |
| 1 | A refused command, an unknown SKU or an id already in the journal; prints `error: <reason>` to stderr |
| 2 | Bad usage, including an unknown option, a repeated option, a bad quantity, unit or time; prints the usage line to stderr |
| 3 | A catalog or journal that cannot be read or does not follow this format; prints `error: <reason>` to stderr |

Refusals print, for example, `error: insufficient stock for BOLT-M6: available 40` and `error: return exceeds shipment m12`.

## Tests

```
python -m unittest discover tests
```
