from .timeutil import RESERVATION_LIFETIME, parse_ts

HEADER = "sku\ton_hand\treserved\tavailable"


def report_lines(stock, at):
    at_time = parse_ts(at)
    lines = [HEADER]
    for sku in sorted(stock.catalog):
        reserved = 0
        for r in stock.reservations.values():
            if r["sku"] != sku:
                continue
            if at_time - parse_ts(r["ts"]) > RESERVATION_LIFETIME:
                continue
            reserved += r["open"]
        on_hand = stock.on_hand[sku]
        lines.append(f"{sku}\t{on_hand}\t{reserved}\t{on_hand - reserved}")
    return lines


def history_lines(stock, sku):
    return [f"{m['ts']}\t{m['id']}\t{m['kind']}\t{on_hand}" for m, on_hand in stock.history[sku]]
