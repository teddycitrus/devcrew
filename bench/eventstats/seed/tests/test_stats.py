import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import stats  # noqa: E402


def write(text):
    fd, path = tempfile.mkstemp(suffix=".csv")
    with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
        f.write(text)
    return path


class StatsTest(unittest.TestCase):
    def test_summary(self):
        events, skipped = stats.parse(write("user,ts,ms,status\nalice,1,120,ok\nalice,2,300,timeout\nalice,3,100,ok\nbob,4,50,ok\n"))
        self.assertEqual(skipped, 0)
        self.assertEqual(stats.summary(events), ["alice 3 p50=120 p95=300 errors=33.3%", "bob 1 p50=50 p95=50 errors=0.0%"])

    def test_sessions(self):
        events, _ = stats.parse(write("user,ts,ms,status\nalice,0,1,ok\nalice,725,1,ok\nalice,5000,1,ok\n"))
        self.assertEqual(stats.sessions(events), ["alice sessions=2 longest=12m05s"])

    def test_bad_lines(self):
        events, skipped = stats.parse(write("user,ts,ms,status\nalice,x,1,ok\nbob,1,2\ncarol,1,2,ok\n"))
        self.assertEqual(skipped, 2)
        self.assertEqual(len(events), 1)


if __name__ == "__main__":
    unittest.main()
