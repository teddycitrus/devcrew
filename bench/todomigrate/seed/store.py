"""Reads and writes the to-do file: a JSON list of {"id", "text", "done"} objects."""
import json
import os


def path():
    return os.environ.get("TODO_FILE") or "todo.json"


def load():
    p = path()
    if not os.path.exists(p):
        return []
    with open(p, encoding="utf-8") as f:
        return json.load(f)


def save(items):
    p = path()
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(items, f, indent=2)
    os.replace(tmp, p)
