import subprocess
import sys
import unittest

from calc import evaluate


class Evaluate(unittest.TestCase):
    def test_precedence(self):
        self.assertEqual(evaluate('1 + 2 * 3'), 7)
        self.assertEqual(evaluate('(1 + 2) * 3'), 9)
        self.assertEqual(evaluate('2^3^2'), 512)
        self.assertEqual(evaluate('-2^2'), -4)

    def test_division(self):
        self.assertEqual(evaluate('-7/2'), -3)
        self.assertEqual(evaluate('-7%2'), -1)
        with self.assertRaises(ZeroDivisionError):
            evaluate('1/0')

    def test_malformed(self):
        for expr in ('', '1 +', '(1', '3 $ 4'):
            with self.assertRaises(ValueError):
                evaluate(expr)

    def test_cli(self):
        r = subprocess.run([sys.executable, 'calc.py', '2+3'], capture_output=True, text=True)
        self.assertEqual((r.returncode, r.stdout), (0, '5\n'))


if __name__ == '__main__':
    unittest.main()
