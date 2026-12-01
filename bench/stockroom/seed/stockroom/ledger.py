from .units import to_each


class LedgerError(Exception):
    pass


class Stock:
    """Stock levels after replaying the journal."""

    def __init__(self, catalog):
        self.catalog = catalog
        self.on_hand = {sku: 0 for sku in catalog}
        self.reservations = {}
        self.shipments = {}
        self.history = {sku: [] for sku in catalog}

    def pack(self, sku):
        return self.catalog[sku]["pack"]

    def reserved(self, sku):
        return sum(r["open"] for r in self.reservations.values() if r["sku"] == sku)

    def available(self, sku):
        return self.on_hand[sku] - self.reserved(sku)

    def _sku(self, m):
        sku = m["sku"]
        if sku not in self.catalog:
            raise LedgerError(f"{m['id']}: unknown sku {sku}")
        return sku

    def _log(self, sku, m):
        self.history[sku].append((m, self.on_hand[sku]))

    def apply(self, m):
        kind = m["kind"]
        if kind == "release":
            r = self.reservations.get(m["ref"])
            if r is None:
                raise LedgerError(f"{m['id']}: no reservation {m['ref']}")
            r["open"] = 0
            self._log(r["sku"], m)
            return
        if kind == "return":
            s = self.shipments.get(m["ref"])
            if s is None:
                raise LedgerError(f"{m['id']}: no shipment {m['ref']}")
            qty = to_each(m["qty"], s["unit"], self.pack(s["sku"]))
            self.on_hand[s["sku"]] += qty
            s["returned"] += qty
            self._log(s["sku"], m)
            return
        sku = self._sku(m)
        unit = m.get("unit", "each")
        qty = to_each(m["qty"], unit, self.pack(sku))
        if kind == "receive":
            self.on_hand[sku] += qty
        elif kind == "count":
            self.on_hand[sku] = qty
        elif kind == "reserve":
            self.reservations[m["id"]] = {"sku": sku, "open": qty, "ts": m["ts"]}
        elif kind == "ship":
            self.on_hand[sku] -= qty
            self.shipments[m["id"]] = {"sku": sku, "qty": qty, "unit": unit, "returned": 0}
            ref = m.get("ref")
            if ref is not None:
                r = self.reservations.get(ref)
                if r is None:
                    raise LedgerError(f"{m['id']}: no reservation {ref}")
                r["open"] -= min(qty, r["open"])
        self._log(sku, m)


def build(catalog, movements, at=None):
    """Replay the movements up to and including time `at` (all of them when None)."""
    stock = Stock(catalog)
    for m in movements:
        if at is not None and m["ts"] > at:
            break
        stock.apply(m)
    return stock
