import os
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def run(path, *args):
    env = dict(os.environ, TODO_FILE=path)
    return subprocess.run([sys.executable, os.path.join(ROOT, "todo.py"), *args], env=env, capture_output=True, text=True)


class TodoTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.dir.name, "todo.json")

    def tearDown(self):
        self.dir.cleanup()

    def test_add_list_done_rm(self):
        self.assertEqual(run(self.path, "add", "buy", "milk").stdout, "added 1\n")
        run(self.path, "add", "call mom")
        run(self.path, "done", "1")
        self.assertEqual(run(self.path, "list").stdout, "[x] 1 buy milk\n[ ] 2 call mom\n")
        run(self.path, "rm", "1")
        self.assertEqual(run(self.path, "list").stdout, "[ ] 2 call mom\n")

    def test_errors(self):
        self.assertEqual(run(self.path).returncode, 2)
        self.assertEqual(run(self.path, "done", "7").returncode, 3)
        self.assertEqual(run(self.path, "done", "x").returncode, 2)


if __name__ == "__main__":
    unittest.main()
