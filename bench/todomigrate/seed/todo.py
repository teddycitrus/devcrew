"""Command line to-do list. See README.md."""
import sys

import store


def fail(code, message):
    print(f"error: {message}", file=sys.stderr)
    sys.exit(code)


def parse_id(text):
    if not text.isdigit():
        fail(2, f"bad id {text}")
    return int(text)


def find(items, item_id):
    for item in items:
        if item["id"] == item_id:
            return item
    fail(3, f"no item {item_id}")


def main(argv):
    if not argv:
        fail(2, "usage: todo.py add|list|done|rm ...")
    cmd, args = argv[0], argv[1:]
    if cmd == "add":
        text = " ".join(args).strip()
        if not text:
            fail(2, "add needs text")
        items = store.load()
        new_id = max((i["id"] for i in items), default=0) + 1
        items.append({"id": new_id, "text": text, "done": False})
        store.save(items)
        print(f"added {new_id}")
    elif cmd == "list":
        if args:
            fail(2, "list takes no arguments")
        for item in store.load():
            print(f"[{'x' if item['done'] else ' '}] {item['id']} {item['text']}")
    elif cmd in ("done", "rm"):
        if len(args) != 1:
            fail(2, f"{cmd} takes one id")
        items = store.load()
        item = find(items, parse_id(args[0]))
        if cmd == "done":
            item["done"] = True
        else:
            items.remove(item)
        store.save(items)
    else:
        fail(2, f"unknown command {cmd}")


if __name__ == "__main__":
    main(sys.argv[1:])
