import json
import os
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class StockTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name
        with open(os.path.join(self.dir, "catalog.json"), "w") as f:
            json.dump({"BOLT": {"name": "Bolt", "pack": 10}, "DRILL": {"name": "Drill"}}, f)

    def tearDown(self):
        self.tmp.cleanup()

    def journal(self, *movements):
        with open(os.path.join(self.dir, "journal.jsonl"), "w") as f:
            for m in movements:
                f.write(json.dumps(m) + "\n")

    def run_cli(self, *args):
        return subprocess.run([sys.executable, os.path.join(ROOT, "stock.py"), self.dir, *args], capture_output=True, text=True)

    def test_report(self):
        self.journal(
            {"id": "m1", "ts": "2026-03-01T09:00:00Z", "kind": "receive", "sku": "BOLT", "qty": 3, "unit": "pack"},
            {"id": "m2", "ts": "2026-03-01T10:00:00Z", "kind": "reserve", "sku": "BOLT", "qty": 5},
            {"id": "m3", "ts": "2026-03-01T11:00:00Z", "kind": "ship", "sku": "BOLT", "qty": 4},
        )
        r = self.run_cli("report", "--at", "2026-03-01T12:00:00Z")
        self.assertEqual(r.stdout, "sku\ton_hand\treserved\tavailable\nBOLT\t26\t5\t21\nDRILL\t0\t0\t0\n")

    def test_ship_refused(self):
        self.journal({"id": "m1", "ts": "2026-03-01T09:00:00Z", "kind": "receive", "sku": "DRILL", "qty": 2})
        r = self.run_cli("ship", "DRILL", "3", "--at", "2026-03-01T10:00:00Z")
        self.assertEqual(r.returncode, 1)
        self.assertEqual(r.stderr, "error: insufficient stock for DRILL: available 2\n")
        r = self.run_cli("ship", "DRILL", "2", "--at", "2026-03-01T10:00:00Z")
        self.assertEqual(r.stdout, "m2\n")

    def test_usage(self):
        self.assertEqual(self.run_cli("ship", "DRILL").returncode, 2)
        self.assertEqual(self.run_cli("report", "--at", "yesterday").returncode, 2)


if __name__ == "__main__":
    unittest.main()
