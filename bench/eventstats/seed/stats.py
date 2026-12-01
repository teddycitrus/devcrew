"""Event statistics for request logs exported as CSV."""
import sys

GAP_SECONDS = 1800


def parse(path):
    """Reads user,ts,ms,status rows. Returns (events, skipped)."""
    events = []
    skipped = 0
    with open(path, encoding="utf-8", newline="") as f:
        lines = f.read().splitlines()
    for i, line in enumerate(lines):
        if i == 0 or not line.strip():
            continue
        parts = line.split(",")
        if len(parts) != 4:
            skipped += 1
            continue
        user, ts, ms, status = (p.strip() for p in parts)
        if not user or not ts.isdigit() or not ms.isdigit():
            skipped += 1
            continue
        events.append((user, int(ts), int(ms), status or "ok"))
    return events, skipped


def percentile(values, p):
    s = sorted(values)
    k = -(-len(s) * p // 100)
    return s[max(k, 1) - 1]


def summary(events):
    users = []
    for e in events:
        if e[0] not in users:
            users.append(e[0])
    rows = []
    for u in users:
        mine = [e for e in events if e[0] == u]
        ms = [e[2] for e in mine]
        errors = len([e for e in mine if e[3] != "ok"])
        rows.append((u, len(mine), percentile(ms, 50), percentile(ms, 95), errors))
    rows.sort(key=lambda r: (-r[1], r[0]))
    out = []
    for u, n, p50, p95, errors in rows:
        rate = errors * 100 / n
        out.append(f"{u} {n} p50={p50} p95={p95} errors={rate:.1f}%")
    return out


def sessions(events):
    users = sorted(set(e[0] for e in events))
    out = []
    for u in users:
        ts = [e[1] for e in events if e[0] == u]
        ts.sort()
        count = 0
        longest = 0
        start = None
        prev = None
        for t in ts:
            if prev is None or t - prev > GAP_SECONDS:
                if start is not None:
                    longest = max(longest, prev - start)
                count += 1
                start = t
            prev = t
        longest = max(longest, prev - start)
        out.append(f"{u} sessions={count} longest={longest // 60}m{longest % 60:02d}s")
    return out


def main(argv):
    if len(argv) != 3 or argv[1] not in ("summary", "sessions"):
        print("usage: stats.py summary|sessions <file>", file=sys.stderr)
        return 2
    try:
        events, skipped = parse(argv[2])
    except OSError:
        print(f"error: cannot read {argv[2]}", file=sys.stderr)
        return 3
    lines = summary(events) if argv[1] == "summary" else sessions(events)
    for line in lines:
        print(line)
    if skipped:
        print(f"skipped {skipped} bad line(s)", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
