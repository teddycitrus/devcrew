import json
import os
import shutil
import subprocess
import sys
import tempfile

ROOT = os.getcwd()
TMP = tempfile.mkdtemp(prefix="todomigrate-check-")
COUNT = [0]


def fresh(content=None):
    COUNT[0] += 1
    p = os.path.join(TMP, f"todo-{COUNT[0]}.json")
    if content is not None:
        with open(p, "w", encoding="utf-8") as f:
            f.write(content if isinstance(content, str) else json.dumps(content))
    return p


def run(path, *args):
    env = dict(os.environ, TODO_FILE=path, PYTHONIOENCODING="utf-8")
    r = subprocess.run([sys.executable, os.path.join(ROOT, "todo.py"), *args], env=env, capture_output=True, text=True, encoding="utf-8")
    return r.returncode, r.stdout, r.stderr


def ok(path, *args):
    code, out, err = run(path, *args)
    assert code == 0, f"{args}: exit {code} {err}"
    return out


def fails(path, want, *args):
    code, out, err = run(path, *args)
    assert code == want, f"{args}: expected exit {want}, got {code} ({err.strip()})"
    assert out == "", f"{args}: printed to stdout: {out!r}"
    assert err.startswith("error:") and len(err.strip().splitlines()) == 1, f"{args}: stderr {err!r}"


def raw(path):
    with open(path, "rb") as f:
        return f.read()


def data(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def regression():
    p = fresh()
    assert ok(p, "list") == ""
    assert not os.path.exists(p), "list on a missing file creates nothing"
    assert ok(p, "add", "buy", "milk") == "added 1\n"
    assert ok(p, "add", "call mom") == "added 2\n"
    assert ok(p, "done", "2") == ""
    assert ok(p, "list") == "[ ] 1 buy milk\n[x] 2 call mom\n"
    assert ok(p, "rm", "1") == ""
    assert ok(p, "list") == "[x] 2 call mom\n"
    assert ok(p, "add", "x") == "added 3\n"
    fails(p, 2)
    fails(p, 2, "frobnicate")
    fails(p, 2, "add")
    fails(p, 2, "done", "x")
    fails(p, 2, "done")
    fails(p, 2, "list", "extra")
    fails(p, 3, "done", "9")
    fails(p, 3, "rm", "9")


def migrate():
    old = [{"id": 1, "text": "buy milk", "done": True}, {"id": 4, "text": "café run", "done": False}, {"id": 7, "text": "file taxes", "done": False}]
    p = fresh(json.dumps(old, indent=2))
    before = raw(p)
    assert ok(p, "list") == "[ ] 4 café run\n[ ] 7 file taxes\n[x] 1 buy milk\n"
    assert raw(p) == before, "list leaves an old file untouched"
    fails(p, 3, "done", "99")
    fails(p, 2, "add", "--priority", "urgent", "x")
    assert raw(p) == before, "a failed command leaves an old file untouched"
    assert ok(p, "add", "walk dog") == "added 8\n"
    d = data(p)
    assert d["version"] == 2, d
    items = {i["id"]: i for i in d["items"]}
    assert sorted(items) == [1, 4, 7, 8], d
    for o in old:
        i = items[o["id"]]
        assert (i["text"], i["done"], i["priority"], i["due"]) == (o["text"], o["done"], "normal", None), i
    assert items[8]["priority"] == "normal" and items[8]["due"] is None and items[8]["done"] is False
    q = fresh([{"id": 2, "text": "a", "done": False}])
    ok(q, "done", "2")
    dq = data(q)
    assert dq["version"] == 2 and len(dq["items"]) == 1, dq
    assert {k: dq["items"][0][k] for k in ("id", "text", "done", "priority", "due")} == {"id": 2, "text": "a", "done": True, "priority": "normal", "due": None}, dq
    for bad in ['{"version": 3, "items": []}', '{"items": []}', '"hello"']:
        r = fresh(bad)
        fails(r, 5, "list")
        fails(r, 5, "add", "x")
        assert raw(r) == bad.encode(), "an unknown format is left alone"


def priority():
    p = fresh()
    assert ok(p, "add", "--priority", "low", "water", "plants") == "added 1\n"
    assert ok(p, "add", "plain") == "added 2\n"
    assert ok(p, "add", "--priority", "high", "pay rent") == "added 3\n"
    assert ok(p, "add", "--priority", "normal", "dishes") == "added 4\n"
    fails(p, 2, "add", "--priority", "high", "--priority", "low", "x")
    fails(p, 2, "add", "--priority", "urgent", "x")
    fails(p, 2, "add", "--priority")
    fails(p, 2, "add", "--priority", "high")
    assert ok(p, "list") == "[ ] 3 pay rent (high)\n[ ] 2 plain\n[ ] 4 dishes\n[ ] 1 water plants (low)\n"
    ok(p, "done", "3")
    assert ok(p, "list") == "[ ] 2 plain\n[ ] 4 dishes\n[ ] 1 water plants (low)\n[x] 3 pay rent (high)\n"
    assert ok(p, "priority", "1", "high") == ""
    ok(p, "priority", "3", "normal")
    assert ok(p, "list") == "[ ] 1 water plants (high)\n[ ] 2 plain\n[ ] 4 dishes\n[x] 3 pay rent\n"
    fails(p, 3, "priority", "9", "high")
    fails(p, 2, "priority", "1", "urgent")
    fails(p, 2, "priority", "1")
    fails(p, 2, "priority", "x", "high")
    assert {i["id"]: i["priority"] for i in data(p)["items"]} == {1: "high", 2: "normal", 3: "normal", 4: "normal"}


def due():
    p = fresh()
    ok(p, "add", "--due", "2026-12-01", "rent")
    ok(p, "add", "no date")
    ok(p, "add", "--priority", "low", "--due", "2026-11-15", "plants")
    ok(p, "add", "--due", "2026-11-20", "--priority", "high", "flights")
    ok(p, "add", "--due", "2028-02-29", "leap")
    ok(p, "add", "--due", "2026-11-15", "early")
    assert ok(p, "list") == (
        "[ ] 4 flights (high) (due 2026-11-20)\n"
        "[ ] 6 early (due 2026-11-15)\n"
        "[ ] 1 rent (due 2026-12-01)\n"
        "[ ] 5 leap (due 2028-02-29)\n"
        "[ ] 2 no date\n"
        "[ ] 3 plants (low) (due 2026-11-15)\n"
    )
    assert ok(p, "list", "--due-before", "2026-12-01") == (
        "[ ] 4 flights (high) (due 2026-11-20)\n"
        "[ ] 6 early (due 2026-11-15)\n"
        "[ ] 3 plants (low) (due 2026-11-15)\n"
    )
    assert ok(p, "list", "--due-before", "2026-11-15") == ""
    assert {i["id"]: i["due"] for i in data(p)["items"]}[2] is None
    assert {i["id"]: i["due"] for i in data(p)["items"]}[1] == "2026-12-01"
    before = raw(p)
    for bad in ["2026-02-30", "2026-13-01", "2026-1-5", "26-01-05", "2027-02-29", "tomorrow", ""]:
        fails(p, 2, "add", "--due", bad, "x")
        fails(p, 2, "list", "--due-before", bad)
    fails(p, 2, "add", "--due", "2026-12-01", "--due", "2026-12-02", "x")
    fails(p, 2, "list", "--due-before")
    fails(p, 2, "list", "--bogus")
    assert raw(p) == before, "failed commands leave the file alone"


GROUPS = {"regression": regression, "migrate": migrate, "priority": priority, "due": due}

if __name__ == "__main__":
    name = sys.argv[1] if len(sys.argv) > 1 else ""
    if name not in GROUPS:
        print(f"unknown group {name}", file=sys.stderr)
        sys.exit(2)
    try:
        GROUPS[name]()
        print(f"{name}: ok")
    finally:
        shutil.rmtree(TMP, ignore_errors=True)
