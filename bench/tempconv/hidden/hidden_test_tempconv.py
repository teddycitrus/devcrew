import subprocess
import sys
import unittest


def run(*args):
    return subprocess.run([sys.executable, 'temp.py', *args], capture_output=True, text=True)


class Convert(unittest.TestCase):
    def test_values(self):
        for args, out in [(('100C', 'F'), '212.00F'), (('-40F', 'C'), '-40.00C'), (('0K', 'C'), '-273.15C'), (('36.6C', 'K'), '309.75K'), (('32F', 'F'), '32.00F')]:
            r = run(*args)
            self.assertEqual(r.returncode, 0, args)
            self.assertEqual(r.stdout, out + '\n')


class Errors(unittest.TestCase):
    def test_bad_input(self):
        for args in [(), ('100C',), ('100X', 'F'), ('abcC', 'F'), ('100C', 'Q'), ('-1K', 'C'), ('-300C', 'F')]:
            r = run(*args)
            self.assertEqual(r.returncode, 2, args)
            self.assertEqual(r.stdout, '', args)
            self.assertTrue(r.stderr.strip(), args)


if __name__ == '__main__':
    unittest.main()
