import json
import os
import re
import subprocess
import sys
import tempfile

ROOT = os.getcwd()
TMP = tempfile.mkdtemp(prefix="stockroom-check-")
COUNT = [0]
CATALOG = {"BOLT": {"name": "Bolt", "pack": 10}, "DRILL": {"name": "Drill"}, "TAPE": {"name": "Tape", "pack": 12}}
USAGE_START = "usage:"


def data(movements=None, catalog=CATALOG, raw=None):
    COUNT[0] += 1
    d = os.path.join(TMP, f"d{COUNT[0]}")
    os.makedirs(d)
    with open(os.path.join(d, "catalog.json"), "w") as f:
        f.write(catalog if isinstance(catalog, str) else json.dumps(catalog))
    if raw is not None or movements is not None:
        with open(os.path.join(d, "journal.jsonl"), "w", newline="\n") as f:
            f.write(raw if raw is not None else "".join(json.dumps(m) + "\n" for m in movements))
    return d


def mv(id, ts, kind, sku=None, qty=None, unit=None, ref=None):
    m = {"id": id, "ts": ts, "kind": kind}
    if sku is not None:
        m["sku"] = sku
    if qty is not None:
        m["qty"] = qty
    if unit is not None:
        m["unit"] = unit
    if ref is not None:
        m["ref"] = ref
    return m


def cli(d, *args):
    r = subprocess.run([sys.executable, os.path.join(ROOT, "stock.py"), d, *args], cwd=ROOT, capture_output=True, text=True)
    return r.returncode, r.stdout, r.stderr


def ok(d, *args):
    code, out, err = cli(d, *args)
    assert code == 0, f"{args}: exit {code}: {err.strip()}"
    return out


def refused(d, *args, code=1, message=None):
    got, out, err = cli(d, *args)
    assert got == code, f"{args}: expected exit {code}, got {got} ({err.strip()})"
    assert out == "", f"{args}: printed to stdout: {out!r}"
    if code == 2:
        assert err.startswith(USAGE_START), f"{args}: stderr should be the usage line, got {err!r}"
    else:
        assert err.startswith("error:"), f"{args}: stderr should start with error:, got {err!r}"
    if message is not None:
        assert err == f"error: {message}\n", f"{args}: expected error: {message}, got {err!r}"


def report(d, at):
    return ok(d, "report", "--at", at)


def line(sku, on_hand, reserved):
    return f"{sku}\t{on_hand}\t{reserved}\t{on_hand - reserved}"


def table(*lines):
    return "sku\ton_hand\treserved\tavailable\n" + "".join(l + "\n" for l in lines)


def available(d, sku, at):
    return ok(d, "available", sku, "--at", at)


def journal_lines(d):
    with open(os.path.join(d, "journal.jsonl")) as f:
        return [json.loads(l) for l in f if l.strip()]


def eq(got, want, what):
    assert got == want, f"{what}: expected {want!r}, got {got!r}"


def basics():
    d = data([
        mv("m1", "2026-03-01T09:00:00Z", "receive", "BOLT", 3, "pack"),
        mv("m2", "2026-03-01T09:30:00Z", "receive", "DRILL", 4),
        mv("m3", "2026-03-01T10:00:00Z", "reserve", "BOLT", 5),
        mv("m4", "2026-03-01T11:00:00Z", "ship", "BOLT", 4, ref="m3"),
        mv("m5", "2026-03-01T11:30:00Z", "reserve", "DRILL", 1),
        mv("m6", "2026-03-01T12:00:00Z", "release", ref="m5"),
    ])
    eq(report(d, "2026-03-01T13:00:00Z"), table(line("BOLT", 26, 1), line("DRILL", 4, 0), line("TAPE", 0, 0)), "report")
    eq(report(d, "2026-03-01T10:30:00Z"), table(line("BOLT", 30, 5), line("DRILL", 4, 0), line("TAPE", 0, 0)), "report before the shipment")
    eq(report(d, "2026-03-01T11:45:00Z"), table(line("BOLT", 26, 1), line("DRILL", 4, 1), line("TAPE", 0, 0)), "report with an open reservation")
    eq(available(d, "BOLT", "2026-03-01T13:00:00Z"), "25\n", "available")
    eq(available(d, "BOLT", "2026-03-01T09:00:00Z"), "30\n", "available at the exact time of a movement")
    eq(available(d, "BOLT", "2026-03-01T08:59:59Z"), "0\n", "available before any movement")
    eq(ok(d, "history", "BOLT", "--at", "2026-03-01T13:00:00Z"),
       "2026-03-01T09:00:00Z\tm1\treceive\t30\n2026-03-01T10:00:00Z\tm3\treserve\t30\n2026-03-01T11:00:00Z\tm4\tship\t26\n", "history")
    eq(ok(d, "history", "DRILL", "--at", "2026-03-01T13:00:00Z"),
       "2026-03-01T09:30:00Z\tm2\treceive\t4\n2026-03-01T11:30:00Z\tm5\treserve\t4\n2026-03-01T12:00:00Z\tm6\trelease\t4\n", "history with a release")

    # A count sets on hand outright; available may go negative.
    d = data([
        mv("m1", "2026-03-02T09:00:00Z", "receive", "DRILL", 10),
        mv("m2", "2026-03-02T09:10:00Z", "reserve", "DRILL", 6),
        mv("m3", "2026-03-02T09:20:00Z", "count", "DRILL", 3),
        mv("m4", "2026-03-02T09:30:00Z", "count", "BOLT", 0),
    ])
    eq(report(d, "2026-03-02T10:00:00Z"), table(line("BOLT", 0, 0), line("DRILL", 3, 6), line("TAPE", 0, 0)), "count")

    # ship and reserve limits while a reservation is live.
    d = data([mv("m1", "2026-03-02T09:00:00Z", "receive", "DRILL", 10), mv("m2", "2026-03-02T09:10:00Z", "reserve", "DRILL", 8)])
    at = "2026-03-02T10:00:00Z"
    refused(d, "ship", "DRILL", "3", "--at", at, message="insufficient stock for DRILL: available 2")
    refused(d, "reserve", "DRILL", "3", "--at", at, message="insufficient stock for DRILL: available 2")
    refused(d, "ship", "DRILL", "11", "--ref", "m2", "--at", at, message="insufficient stock for DRILL: available 2")
    refused(d, "ship", "DRILL", "1", "--ref", "m9", "--at", at)
    refused(d, "ship", "BOLT", "1", "--ref", "m2", "--at", at)
    eq(ok(d, "ship", "DRILL", "9", "--ref", "m2", "--at", at), "m3\n", "ship filling a reservation")
    eq(report(d, at), table(line("BOLT", 0, 0), line("DRILL", 1, 0), line("TAPE", 0, 0)), "report after filling")
    eq(ok(d, "reserve", "DRILL", "1", "--at", at, "--id", "r-7"), "r-7\n", "reserve with an id")
    eq(ok(d, "release", "r-7", "--at", "2026-03-02T11:00:00Z"), "m4\n", "release")
    refused(d, "release", "nope", "--at", at)
    eq(ok(d, "count", "DRILL", "2", "--unit", "pack", "--at", "2026-03-02T12:00:00Z"), "m5\n", "count")
    eq(journal_lines(d)[-1], {"id": "m5", "ts": "2026-03-02T12:00:00Z", "kind": "count", "sku": "DRILL", "qty": 2, "unit": "pack"}, "appended movement")
    eq(journal_lines(d)[2], {"id": "m3", "ts": at, "kind": "ship", "sku": "DRILL", "qty": 9, "unit": "each", "ref": "m2"}, "appended ship")
    refused(d, "count", "DRILL", "1", "--id", "m2", "--at", at, message="id m2 already used")
    refused(d, "count", "NOPE", "1", "--at", at)
    refused(d, "available", "NOPE", "--at", at)

    # Returns in the shipment's own unit.
    d = data([
        mv("m1", "2026-03-03T09:00:00Z", "receive", "TAPE", 5, "pack"),
        mv("m2", "2026-03-03T10:00:00Z", "ship", "TAPE", 2, "pack"),
        mv("m3", "2026-03-03T11:00:00Z", "return", qty=1, unit="pack", ref="m2"),
        mv("m4", "2026-03-03T11:30:00Z", "ship", "DRILL", 1),
    ])
    eq(report(d, "2026-03-03T12:00:00Z"), table(line("BOLT", 0, 0), line("DRILL", -1, 0), line("TAPE", 48, 0)), "report with a return")
    eq(ok(d, "history", "TAPE", "--at", "2026-03-03T12:00:00Z").splitlines()[-1], "2026-03-03T11:00:00Z\tm3\treturn\t48", "history of a return")
    at = "2026-03-03T12:00:00Z"
    refused(d, "return", "m2", "2", "--unit", "pack", "--at", at, message="return exceeds shipment m2")
    refused(d, "return", "m1", "1", "--at", at)
    eq(ok(d, "return", "m2", "1", "--unit", "pack", "--at", at), "m5\n", "return the rest")
    refused(d, "return", "m2", "1", "--unit", "pack", "--at", at, message="return exceeds shipment m2")
    eq(ok(d, "return", "m4", "1", "--at", at), "m6\n", "return eaches")

    # Defaults: now, empty or missing journal, blank lines.
    d = data(raw="\n" + json.dumps(mv("m1", "2026-01-01T00:00:00Z", "receive", "DRILL", 2)) + "\n\n")
    eq(ok(d, "report"), table(line("BOLT", 0, 0), line("DRILL", 2, 0), line("TAPE", 0, 0)), "report at now")
    eq(ok(d, "count", "BOLT", "4"), "m2\n", "count at now")
    assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", journal_lines(d)[-1]["ts"]), journal_lines(d)[-1]
    d = data()
    eq(ok(d, "report", "--at", "2026-03-01T00:00:00Z"), table(line("BOLT", 0, 0), line("DRILL", 0, 0), line("TAPE", 0, 0)), "missing journal")

    # Usage and broken files.
    d = data([])
    for args in ([], ["sell"], ["ship", "DRILL"], ["ship", "DRILL", "0"], ["ship", "DRILL", "x"], ["ship", "DRILL", "1", "--unit", "box"],
                 ["report", "--at", "yesterday"], ["report", "--at"], ["report", "--at", "2026-03-01T00:00:00Z", "--at", "2026-03-01T00:00:00Z"],
                 ["report", "--ref", "m1"], ["count", "DRILL", "-1"]):
        refused(d, *args, code=2)
    refused(data(raw="{not json\n"), "report", "--at", "2026-03-01T00:00:00Z", code=3)
    refused(data(raw=json.dumps(mv("m1", "2026-03-01T00:00:00Z", "explode", "DRILL", 1)) + "\n"), "report", "--at", "2026-03-01T00:00:00Z", code=3)
    refused(data([], catalog="[1]"), "report", "--at", "2026-03-01T00:00:00Z", code=3)


def order():
    # A count recorded on local time lands between movements recorded in UTC.
    d = data([
        mv("m1", "2026-03-01T14:00:00Z", "receive", "DRILL", 10),
        mv("m2", "2026-03-01T10:00:00-05:00", "count", "DRILL", 7),
        mv("m3", "2026-03-01T15:30:00Z", "ship", "DRILL", 2),
    ])
    eq(report(d, "2026-03-02T00:00:00Z"), table(line("BOLT", 0, 0), line("DRILL", 5, 0), line("TAPE", 0, 0)), "report after a local-time count")
    eq(ok(d, "history", "DRILL", "--at", "2026-03-02T00:00:00Z"),
       "2026-03-01T14:00:00Z\tm1\treceive\t10\n2026-03-01T10:00:00-05:00\tm2\tcount\t7\n2026-03-01T15:30:00Z\tm3\tship\t5\n", "history order")
    eq(available(d, "DRILL", "2026-03-01T14:30:00Z"), "10\n", "available before the count")
    eq(available(d, "DRILL", "2026-03-01T15:29:59Z"), "7\n", "available after the count")
    eq(available(d, "DRILL", "2026-03-01T10:29:59-05:00"), "7\n", "available at a local time")
    eq(available(d, "DRILL", "2026-03-01T10:30:00-05:00"), "5\n", "available at a local time equal to a movement")
    eq(available(d, "DRILL", "2026-03-01T13:59:59Z"), "0\n", "available before everything")

    # Same moment written three ways keeps journal order; +01:00 is an hour earlier.
    d = data([
        mv("m1", "2026-03-02T15:00:00Z", "receive", "DRILL", 4),
        mv("m2", "2026-03-02T10:00:00-05:00", "count", "DRILL", 1),
        mv("m3", "2026-03-02T15:00:00", "receive", "DRILL", 2),
        mv("m4", "2026-03-02T15:30:00+01:00", "receive", "DRILL", 100),
    ])
    eq(ok(d, "history", "DRILL", "--at", "2026-03-03T00:00:00Z"),
       "2026-03-02T15:30:00+01:00\tm4\treceive\t100\n2026-03-02T15:00:00Z\tm1\treceive\t104\n"
       "2026-03-02T10:00:00-05:00\tm2\tcount\t1\n2026-03-02T15:00:00\tm3\treceive\t3\n", "history with ties")
    eq(report(d, "2026-03-03T00:00:00Z"), table(line("BOLT", 0, 0), line("DRILL", 3, 0), line("TAPE", 0, 0)), "report with ties")
    eq(available(d, "DRILL", "2026-03-02T14:59:59Z"), "100\n", "available before the tie")

    # Commands judge stock at a local --at.
    d = data([mv("m1", "2026-03-03T12:00:00Z", "receive", "DRILL", 5), mv("m2", "2026-03-03T13:00:00Z", "ship", "DRILL", 5)])
    eq(ok(d, "reserve", "DRILL", "5", "--at", "2026-03-03T08:30:00-04:00"), "m3\n", "reserve at a local time")
    eq(report(d, "2026-03-03T14:00:00Z"), table(line("BOLT", 0, 0), line("DRILL", 0, 5), line("TAPE", 0, 0)), "report after a local-time reserve")
    refused(d, "ship", "DRILL", "1", "--at", "2026-03-03T07:59:59-04:00", message="insufficient stock for DRILL: available 0")
    eq(ok(d, "ship", "DRILL", "5", "--ref", "m3", "--at", "2026-03-03T08:45:00-04:00"), "m4\n", "ship at a local time")


def reservations():
    d = data([mv("m1", "2026-03-01T12:00:00Z", "receive", "DRILL", 10), mv("m2", "2026-03-01T12:00:00Z", "reserve", "DRILL", 4)])
    eq(available(d, "DRILL", "2026-03-03T11:59:59Z"), "6\n", "available just before expiry")
    eq(available(d, "DRILL", "2026-03-03T12:00:00Z"), "10\n", "available at expiry")
    eq(available(d, "DRILL", "2026-03-10T00:00:00Z"), "10\n", "available long after expiry")
    eq(report(d, "2026-03-03T11:59:59Z"), table(line("BOLT", 0, 0), line("DRILL", 10, 4), line("TAPE", 0, 0)), "report before expiry")
    eq(report(d, "2026-03-03T12:00:00Z"), table(line("BOLT", 0, 0), line("DRILL", 10, 0), line("TAPE", 0, 0)), "report at expiry")
    refused(d, "ship", "DRILL", "8", "--at", "2026-03-03T11:59:59Z", message="insufficient stock for DRILL: available 6")
    refused(d, "reserve", "DRILL", "7", "--at", "2026-03-03T11:59:59Z", message="insufficient stock for DRILL: available 6")
    eq(ok(d, "reserve", "DRILL", "7", "--at", "2026-03-03T12:00:00Z"), "m3\n", "reserve once the old one expired")
    refused(d, "ship", "DRILL", "4", "--at", "2026-03-03T13:00:00Z", message="insufficient stock for DRILL: available 3")
    eq(ok(d, "ship", "DRILL", "3", "--at", "2026-03-03T13:00:00Z"), "m4\n", "ship what is free")

    # A reservation written in local time expires 48 hours after that moment.
    d = data([mv("m1", "2026-03-01T00:00:00Z", "receive", "DRILL", 10), mv("m2", "2026-03-01T07:00:00-05:00", "reserve", "DRILL", 6)])
    eq(available(d, "DRILL", "2026-03-03T11:00:00Z"), "4\n", "local reservation before expiry")
    eq(available(d, "DRILL", "2026-03-03T07:00:00-05:00"), "10\n", "local reservation at expiry")
    eq(report(d, "2026-03-03T06:59:59-05:00"), table(line("BOLT", 0, 0), line("DRILL", 10, 6), line("TAPE", 0, 0)), "local reservation in the report")
    eq(ok(d, "ship", "DRILL", "10", "--at", "2026-03-03T12:00:00Z"), "m3\n", "ship once a local reservation expired")

    # An expired reservation named in --ref adds nothing to what may ship.
    d = data([mv("m1", "2026-03-01T00:00:00Z", "receive", "DRILL", 5), mv("m2", "2026-03-01T00:00:00Z", "reserve", "DRILL", 5)])
    at = "2026-03-04T00:00:00Z"
    refused(d, "ship", "DRILL", "6", "--ref", "m2", "--at", at, message="insufficient stock for DRILL: available 5")
    refused(d, "ship", "DRILL", "8", "--ref", "m2", "--at", at, message="insufficient stock for DRILL: available 5")
    eq(ok(d, "ship", "DRILL", "5", "--ref", "m2", "--at", at), "m3\n", "ship naming an expired reservation")

    # A partly filled reservation keeps its rest until it expires.
    d = data([
        mv("m1", "2026-03-01T00:00:00Z", "receive", "DRILL", 10),
        mv("m2", "2026-03-01T01:00:00Z", "reserve", "DRILL", 6),
        mv("m3", "2026-03-01T02:00:00Z", "ship", "DRILL", 4, ref="m2"),
    ])
    eq(report(d, "2026-03-02T00:00:00Z"), table(line("BOLT", 0, 0), line("DRILL", 6, 2), line("TAPE", 0, 0)), "partly filled")
    eq(report(d, "2026-03-03T01:00:00Z"), table(line("BOLT", 0, 0), line("DRILL", 6, 0), line("TAPE", 0, 0)), "partly filled, expired")
    refused(d, "ship", "DRILL", "7", "--ref", "m2", "--at", "2026-03-02T00:00:00Z", message="insufficient stock for DRILL: available 4")
    refused(d, "ship", "DRILL", "7", "--ref", "m2", "--at", "2026-03-03T01:00:00Z", message="insufficient stock for DRILL: available 6")
    eq(ok(d, "ship", "DRILL", "6", "--ref", "m2", "--at", "2026-03-02T00:00:00Z"), "m4\n", "fill the rest")


def returns():
    d = data([
        mv("m1", "2026-03-01T09:00:00Z", "receive", "TAPE", 5, "pack"),
        mv("m2", "2026-03-01T10:00:00Z", "ship", "TAPE", 2, "pack"),
        mv("m3", "2026-03-01T11:00:00Z", "return", qty=6, unit="each", ref="m2"),
        mv("m4", "2026-03-01T12:00:00Z", "ship", "TAPE", 30),
        mv("m5", "2026-03-01T13:00:00Z", "return", qty=1, unit="pack", ref="m4"),
        mv("m6", "2026-03-01T13:30:00Z", "return", qty=1, ref="m2"),
    ])
    at = "2026-03-01T14:00:00Z"
    eq(report(d, at), table(line("BOLT", 0, 0), line("DRILL", 0, 0), line("TAPE", 25, 0)), "report after mixed-unit returns")
    eq(ok(d, "history", "TAPE", "--at", at),
       "2026-03-01T09:00:00Z\tm1\treceive\t60\n2026-03-01T10:00:00Z\tm2\tship\t36\n2026-03-01T11:00:00Z\tm3\treturn\t42\n"
       "2026-03-01T12:00:00Z\tm4\tship\t12\n2026-03-01T13:00:00Z\tm5\treturn\t24\n2026-03-01T13:30:00Z\tm6\treturn\t25\n", "history of returns")
    eq(available(d, "TAPE", at), "25\n", "available after returns")

    # m2 shipped 24 eaches, 7 back so far; m4 shipped 30, 12 back so far.
    refused(d, "return", "m2", "18", "--at", at, message="return exceeds shipment m2")
    refused(d, "return", "m2", "2", "--unit", "pack", "--at", at, message="return exceeds shipment m2")
    eq(ok(d, "return", "m2", "17", "--at", at), "m7\n", "return eaches from a pack shipment")
    refused(d, "return", "m2", "1", "--at", at, message="return exceeds shipment m2")
    eq(ok(d, "return", "m4", "1", "--unit", "pack", "--at", at), "m8\n", "return a pack from an each shipment")
    refused(d, "return", "m4", "7", "--at", at, message="return exceeds shipment m4")
    eq(ok(d, "return", "m4", "6", "--at", at), "m9\n", "return the rest of an each shipment")
    eq(report(d, at), table(line("BOLT", 0, 0), line("DRILL", 0, 0), line("TAPE", 25 + 17 + 12 + 6, 0)), "report after the returns")


GROUPS = {"basics": basics, "order": order, "reservations": reservations, "returns": returns}

if __name__ == "__main__":
    if len(sys.argv) != 2 or sys.argv[1] not in GROUPS:
        print("usage: hidden_test_stockroom.py " + "|".join(GROUPS), file=sys.stderr)
        sys.exit(2)
    try:
        GROUPS[sys.argv[1]]()
    except AssertionError as e:
        print(f"FAIL {sys.argv[1]}: {e}", file=sys.stderr)
        sys.exit(1)
    print(f"ok {sys.argv[1]}")
