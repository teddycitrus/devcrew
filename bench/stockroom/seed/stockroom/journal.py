import json
import os

from .timeutil import parse_ts
from .units import UNITS

KINDS = ("receive", "ship", "reserve", "release", "return", "count")


class JournalError(Exception):
    pass


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _check(m, n):
    if not isinstance(m, dict):
        raise JournalError(f"journal line {n}: not an object")
    for field in ("id", "ts", "kind"):
        if not isinstance(m.get(field), str) or not m[field]:
            raise JournalError(f"journal line {n}: missing {field}")
    try:
        parse_ts(m["ts"])
    except ValueError:
        raise JournalError(f"journal line {n}: bad ts")
    kind = m["kind"]
    if kind not in KINDS:
        raise JournalError(f"journal line {n}: unknown kind {kind}")
    if kind in ("release", "return"):
        if not isinstance(m.get("ref"), str):
            raise JournalError(f"journal line {n}: missing ref")
    elif not isinstance(m.get("sku"), str):
        raise JournalError(f"journal line {n}: missing sku")
    if kind != "release":
        qty = m.get("qty")
        lowest = 0 if kind == "count" else 1
        if not _is_int(qty) or qty < lowest:
            raise JournalError(f"journal line {n}: bad qty")
    if m.get("unit", "each") not in UNITS:
        raise JournalError(f"journal line {n}: bad unit")


def read_journal(path):
    """Read every movement, in the order they apply."""
    if not os.path.exists(path):
        return []
    movements = []
    seen = set()
    with open(path, encoding="utf-8") as f:
        for n, line in enumerate(f, 1):
            if not line.strip():
                continue
            try:
                m = json.loads(line)
            except json.JSONDecodeError:
                raise JournalError(f"journal line {n}: not JSON")
            _check(m, n)
            if m["id"] in seen:
                raise JournalError(f"journal line {n}: duplicate id {m['id']}")
            seen.add(m["id"])
            movements.append(m)
    # Movements apply in time order.
    movements.sort(key=lambda m: m["ts"])
    return movements


def next_id(movements):
    highest = 0
    for m in movements:
        rest = m["id"][1:]
        if m["id"].startswith("m") and rest.isdigit():
            highest = max(highest, int(rest))
    return f"m{highest + 1}"


def append(path, movement):
    prefix = ""
    if os.path.exists(path) and os.path.getsize(path) > 0:
        with open(path, "rb") as f:
            f.seek(-1, os.SEEK_END)
            if f.read(1) != b"\n":
                prefix = "\n"
    with open(path, "a", encoding="utf-8", newline="\n") as f:
        f.write(prefix + json.dumps(movement) + "\n")
