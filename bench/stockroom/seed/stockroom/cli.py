import os
import sys

from .catalog import CatalogError, load_catalog
from .journal import JournalError, append, next_id, read_journal
from .ledger import LedgerError, build
from .report import history_lines, report_lines
from .timeutil import now_ts, parse_ts
from .units import UNITS, to_each

USAGE = "usage: stock.py DIR report|available|history|ship|reserve|release|return|count ..."

# command: (positional names, allowed options)
COMMANDS = {
    "report": ((), ("--at",)),
    "available": (("sku",), ("--at",)),
    "history": (("sku",), ("--at",)),
    "ship": (("sku", "qty"), ("--at", "--unit", "--ref", "--id")),
    "reserve": (("sku", "qty"), ("--at", "--unit", "--id")),
    "release": (("ref",), ("--at", "--id")),
    "return": (("ref", "qty"), ("--at", "--unit", "--id")),
    "count": (("sku", "qty"), ("--at", "--unit", "--id")),
}


class Usage(Exception):
    pass


class Refused(Exception):
    pass


def parse_args(argv):
    if len(argv) < 2 or argv[1] not in COMMANDS:
        raise Usage()
    folder, command, rest = argv[0], argv[1], argv[2:]
    names, allowed = COMMANDS[command]
    positional, options = [], {}
    i = 0
    while i < len(rest):
        arg = rest[i]
        if arg.startswith("--"):
            if arg not in allowed or arg in options or i + 1 >= len(rest):
                raise Usage()
            options[arg] = rest[i + 1]
            i += 2
        else:
            positional.append(arg)
            i += 1
    if len(positional) != len(names):
        raise Usage()
    args = dict(zip(names, positional))
    if "qty" in args:
        if not args["qty"].isdigit():
            raise Usage()
        args["qty"] = int(args["qty"])
        if args["qty"] < 1 and command != "count":
            raise Usage()
    if "--at" in options:
        try:
            parse_ts(options["--at"])
        except ValueError:
            raise Usage()
    if options.get("--unit", "each") not in UNITS:
        raise Usage()
    return folder, command, args, options


def need_sku(stock, sku):
    if sku not in stock.catalog:
        raise Refused(f"unknown sku {sku}")


def run(argv, out):
    folder, command, args, options = parse_args(argv)
    catalog = load_catalog(os.path.join(folder, "catalog.json"))
    journal_path = os.path.join(folder, "journal.jsonl")
    movements = read_journal(journal_path)
    at = options.get("--at") or now_ts()
    stock = build(catalog, movements, at)

    if command == "report":
        out.extend(report_lines(stock, at))
        return
    if command == "available":
        need_sku(stock, args["sku"])
        out.append(str(stock.available(args["sku"])))
        return
    if command == "history":
        need_sku(stock, args["sku"])
        out.extend(history_lines(stock, args["sku"]))
        return

    movement_id = options.get("--id") or next_id(movements)
    if any(m["id"] == movement_id for m in movements):
        raise Refused(f"id {movement_id} already used")
    movement = {"id": movement_id, "ts": at, "kind": command}
    unit = options.get("--unit", "each")

    if command in ("ship", "reserve", "count"):
        sku = args["sku"]
        need_sku(stock, sku)
        qty = to_each(args["qty"], unit, stock.pack(sku))
        movement.update({"sku": sku, "qty": args["qty"], "unit": unit})
        if command == "ship":
            limit = stock.available(sku)
            ref = options.get("--ref")
            if ref is not None:
                r = stock.reservations.get(ref)
                if r is None:
                    raise Refused(f"no reservation {ref}")
                if r["sku"] != sku:
                    raise Refused(f"reservation {ref} is for {r['sku']}")
                limit += r["open"]
                movement["ref"] = ref
            if qty > limit:
                raise Refused(f"insufficient stock for {sku}: available {stock.available(sku)}")
        elif command == "reserve":
            if qty > stock.available(sku):
                raise Refused(f"insufficient stock for {sku}: available {stock.available(sku)}")
    elif command == "release":
        if args["ref"] not in stock.reservations:
            raise Refused(f"no reservation {args['ref']}")
        movement["ref"] = args["ref"]
    elif command == "return":
        s = stock.shipments.get(args["ref"])
        if s is None:
            raise Refused(f"no shipment {args['ref']}")
        qty = to_each(args["qty"], s["unit"], stock.pack(s["sku"]))
        if s["returned"] + qty > s["qty"]:
            raise Refused(f"return exceeds shipment {args['ref']}")
        movement.update({"ref": args["ref"], "qty": args["qty"], "unit": unit})

    append(journal_path, movement)
    out.append(movement_id)


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    out = []
    try:
        run(argv, out)
    except Usage:
        print(USAGE, file=sys.stderr)
        return 2
    except Refused as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    except (CatalogError, JournalError, LedgerError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 3
    for line in out:
        print(line)
    return 0
