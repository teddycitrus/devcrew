import subprocess
import sys
import unittest

from slug import slugify


class Core(unittest.TestCase):
    def test_words(self):
        self.assertEqual(slugify('Hello, World!'), 'hello-world')

    def test_digits_kept(self):
        self.assertEqual(slugify('Top 10 Lists'), 'top-10-lists')


class Edges(unittest.TestCase):
    def test_empty(self):
        self.assertEqual(slugify(''), '')

    def test_runs_and_ends(self):
        self.assertEqual(slugify('  --A  b--  '), 'a-b')

    def test_non_ascii_letters_are_separators(self):
        self.assertEqual(slugify('café au lait'), 'caf-au-lait')

    def test_only_symbols(self):
        self.assertEqual(slugify('!!!'), '')


class Cli(unittest.TestCase):
    def run_cli(self, *args):
        return subprocess.run([sys.executable, 'slug.py', *args], capture_output=True, text=True)

    def test_joined_arguments(self):
        r = self.run_cli('Hello', 'Big', 'World')
        self.assertEqual(r.returncode, 0)
        self.assertEqual(r.stdout, 'hello-big-world\n')

    def test_no_arguments(self):
        r = self.run_cli()
        self.assertEqual(r.returncode, 2)
        self.assertEqual(r.stdout, '')
        self.assertTrue(r.stderr.strip())


if __name__ == '__main__':
    unittest.main()
