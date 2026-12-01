import os
import random
import subprocess
import sys
import tempfile
import time

ROOT = os.getcwd()
TMP = tempfile.mkdtemp(prefix="eventstats-check-")
COUNT = [0]


# The shipped version, kept as the oracle for every input it accepts.
def o_parse(text):
    events, skipped = [], 0
    for i, line in enumerate(text.splitlines()):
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


def o_pct(values, p):
    s = sorted(values)
    k = -(-len(s) * p // 100)
    return s[max(k, 1) - 1]


def o_summary(events):
    by = {}
    for e in events:
        by.setdefault(e[0], []).append(e)
    rows = []
    for u, mine in by.items():
        ms = [e[2] for e in mine]
        errors = len([e for e in mine if e[3] != "ok"])
        rows.append((u, len(mine), o_pct(ms, 50), o_pct(ms, 95), errors))
    rows.sort(key=lambda r: (-r[1], r[0]))
    return [f"{u} {n} p50={a} p95={b} errors={errors * 100 / n:.1f}%" for u, n, a, b, errors in rows]


def o_sessions(events):
    by = {}
    for e in events:
        by.setdefault(e[0], []).append(e[1])
    out = []
    for u in sorted(by):
        ts = sorted(by[u])
        count, longest, start, prev = 0, 0, None, None
        for t in ts:
            if prev is None or t - prev > 1800:
                if start is not None:
                    longest = max(longest, prev - start)
                count += 1
                start = t
            prev = t
        longest = max(longest, prev - start)
        out.append(f"{u} sessions={count} longest={longest // 60}m{longest % 60:02d}s")
    return out


USAGE = "usage: stats.py summary|sessions <file>"


def expected(cmd, text, since=None):
    events, skipped = o_parse(text)
    if since is not None:
        events = [e for e in events if e[1] >= since]
    lines = o_summary(events) if cmd == "summary" else o_sessions(events)
    out = "".join(line + "\n" for line in lines)
    err = f"skipped {skipped} bad line(s)\n" if skipped else ""
    return 0, out, err


def fresh(text):
    COUNT[0] += 1
    p = os.path.join(TMP, f"log-{COUNT[0]}.csv")
    with open(p, "w", encoding="utf-8", newline="") as f:
        f.write(text)
    return p


def run(*args, timeout=120):
    env = dict(os.environ, PYTHONIOENCODING="utf-8")
    r = subprocess.run([sys.executable, os.path.join(ROOT, "stats.py"), *args], env=env, capture_output=True, text=True, encoding="utf-8", timeout=timeout)
    return r.returncode, r.stdout, r.stderr


def same(cmd, text, since=None, label=""):
    path = fresh(text)
    args = [cmd, path] + ([] if since is None else ["--since", str(since)])
    got = run(*args)
    want = expected(cmd, text, since)
    assert got == want, f"{label or cmd}: {' '.join(args[:1] + args[2:])}\n  got  {got!r}\n  want {want!r}"


H = "user,ts,ms,status\n"

ODD = (
    "alice,1,2,ok\n"            # a header line that looks like data is still the header
    "alice , 100 , 120 , ok \r\n"
    "\n"
    "   \n"
    "Bob,200,30,\n"             # a blank status counts as ok
    "alice,1900,300,OK\n"       # only lowercase ok succeeds
    "alice,3700,007,timeout\n"
    "carol,10,5,ok,extra\n"
    "carol,10,5\n"
    ",10,5,ok\n"
    "dave,-5,5,ok\n"
    "dave,5,5.5,ok\n"
    "erin,0,9,ok\n"
    "erin,1800,9,ok\n"          # a gap of exactly 30 minutes stays in the session
    "erin,3601,9,ok\n"          # one second more starts a new one
    "erin,3601,1,err\n"
    "Bob,100,40,fail\n"
    "zed,50,1,ok\n"
    "zed,50,2,ok\n"
)


def check_regression():
    for cmd in ("summary", "sessions"):
        same(cmd, H + ODD, label="odd input")
        same(cmd, "", label="empty file")
        same(cmd, H, label="header only")
        same(cmd, H + "x\ny,1\n", label="only bad lines")
        same(cmd, "user,ts,ms,status\r\nann,5,10,ok\r\nann,6,20,bad\r\n", label="CRLF")
    # Nearest-rank percentiles on every small count, where interpolating or averaging the two middle
    # values gives something else.
    text = H
    for n in range(1, 61):
        for k in range(n):
            text += f"u{n:02d},{k},{(k * 37) % 101},{'ok' if k % 7 else 'slow'}\n"
    same("summary", text, label="percentiles")
    # Error rates over many counts.
    text = H
    for n in range(1, 41):
        for k in range(n):
            text += f"r{n:02d},{k},1,{'bad' if k < (n * 3) // 8 + 1 else 'ok'}\n"
    same("summary", text, label="error rates")
    rnd = random.Random(7)
    for i in range(25):
        lines = []
        for _ in range(rnd.randint(1, 120)):
            pick = rnd.random()
            u = rnd.choice(["a", "b", "B", "c d", "é", "a1"])
            if pick < 0.08:
                lines.append(rnd.choice(["", "  ", "x,y", f"{u},{rnd.randint(0, 9)},z,ok", f"{u},1,2,ok,3", f",{rnd.randint(0, 9)},1,ok"]))
            else:
                lines.append(f"{u},{rnd.randint(0, 20000)},{rnd.randint(0, 500)},{rnd.choice(['ok', 'ok', 'ok', 'err', '', 'OK'])}")
        text = H + "\n".join(lines) + ("\n" if rnd.random() < 0.7 else "")
        same("summary", text, label=f"random {i}")
        same("sessions", text, label=f"random {i}")
    code, out, err = run("summary")
    assert (code, out, err.strip()) == (2, "", USAGE) or (code == 2 and out == "" and err.startswith("usage: stats.py summary|sessions <file>")), f"bad usage: {(code, out, err)}"
    code, out, err = run("totals", fresh(H))
    assert code == 2 and out == "" and err.startswith("usage: stats.py summary|sessions <file>"), f"unknown command: {(code, out, err)}"
    missing = os.path.join(TMP, "nope.csv")
    assert run("summary", missing) == (3, "", f"error: cannot read {missing}\n"), "missing file"


def big_file(rows, users, seed):
    rnd = random.Random(seed)
    names = [f"user{i:05d}" for i in range(users)]
    parts = [H]
    for i in range(rows):
        u = names[rnd.randrange(users)]
        parts.append(f"{u},{rnd.randrange(0, 3_000_000)},{rnd.randrange(1, 5000)},{'ok' if rnd.random() < 0.97 else 'timeout'}\n")
        if i % 50000 == 1:
            parts.append("broken line\n")
    return "".join(parts)


def check_scale():
    text = big_file(400_000, 20_000, 11)
    path = fresh(text)
    for cmd in ("summary", "sessions"):
        t0 = time.monotonic()
        try:
            got = run(cmd, path, timeout=30)
        except subprocess.TimeoutExpired:
            raise AssertionError(f"{cmd} on 400,000 lines from 20,000 users did not finish in 30 s")
        took = time.monotonic() - t0
        assert took < 10, f"{cmd} on 400,000 lines from 20,000 users took {took:.1f} s; the limit is 10 s"
        assert got == expected(cmd, text), f"{cmd} on the large file printed something different from before"


def check_since():
    text = H + ODD
    for cmd in ("summary", "sessions"):
        for since in (0, 100, 101, 1800, 3601, 99999):
            same(cmd, text, since=since, label=f"--since {since}")
    for bad in (["--since"], ["--since", "x"], ["--since", "-1"], ["--since", "1.5"], ["--until", "5"]):
        code, out, err = run("summary", fresh(text), *bad)
        assert code == 2 and out == "", f"summary <file> {' '.join(bad)} should be bad usage, got {(code, out, err)}"
        assert err.startswith("usage: stats.py summary|sessions <file>"), f"usage message for {bad}: {err!r}"


GROUPS = {"regression": check_regression, "scale": check_scale, "since": check_since}

if __name__ == "__main__":
    GROUPS[sys.argv[1]]()
    print(f"{sys.argv[1]}: ok")
