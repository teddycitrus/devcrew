import subprocess
import sys
import unittest

from calc import evaluate


class Precedence(unittest.TestCase):
    def test_basic(self):
        self.assertEqual(evaluate('1 + 2 * 3'), 7)
        self.assertEqual(evaluate('(1 + 2) * 3'), 9)
        self.assertEqual(evaluate('10 - 4 - 3'), 3)
        self.assertEqual(evaluate('  42  '), 42)
        self.assertEqual(evaluate('2*(3+(4-1))*2'), 24)

    def test_power(self):
        self.assertEqual(evaluate('2^3^2'), 512)
        self.assertEqual(evaluate('-2^2'), -4)
        self.assertEqual(evaluate('(-2)^2'), 4)
        self.assertEqual(evaluate('2^0'), 1)
        self.assertEqual(evaluate('2*3^2'), 18)

    def test_unary(self):
        self.assertEqual(evaluate('--3'), 3)
        self.assertEqual(evaluate('-+-3'), 3)
        self.assertEqual(evaluate('4 - -2'), 6)
        self.assertEqual(evaluate('-(2+3)'), -5)
        self.assertEqual(evaluate('2^--2'), 4)

    def test_returns_int(self):
        self.assertIs(type(evaluate('7/2')), int)


class Division(unittest.TestCase):
    def test_truncates_toward_zero(self):
        self.assertEqual(evaluate('7/2'), 3)
        self.assertEqual(evaluate('-7/2'), -3)
        self.assertEqual(evaluate('7/-2'), -3)
        self.assertEqual(evaluate('-7/-2'), 3)

    def test_remainder_sign(self):
        self.assertEqual(evaluate('7%2'), 1)
        self.assertEqual(evaluate('-7%2'), -1)
        self.assertEqual(evaluate('7%-2'), 1)
        self.assertEqual(evaluate('-7%-2'), -1)

    def test_left_associative(self):
        self.assertEqual(evaluate('100/10/5'), 2)
        self.assertEqual(evaluate('17%10%4'), 3)
        self.assertEqual(evaluate('-17/5*5 + -17%5'), -17)

    def test_by_zero(self):
        for expr in ('1/0', '1%0', '5/(3-3)'):
            with self.assertRaises(ZeroDivisionError):
                evaluate(expr)


class Errors(unittest.TestCase):
    def test_malformed(self):
        for expr in ('', '   ', '1 +', '* 2', '(1 + 2', '1 + 2)', '()', '1 2', '2 ^', '3 $ 4', '1.5', '(1)(2)'):
            with self.subTest(expr=expr):
                with self.assertRaises(ValueError):
                    evaluate(expr)

    def test_negative_exponent(self):
        with self.assertRaises(ValueError):
            evaluate('2^-1')


class Cli(unittest.TestCase):
    def run_cli(self, *args):
        return subprocess.run([sys.executable, 'calc.py', *args], capture_output=True, text=True)

    def test_result(self):
        r = self.run_cli('-7 / 2 + 2^3')
        self.assertEqual(r.returncode, 0)
        self.assertEqual(r.stdout, '5\n')

    def test_error(self):
        for expr in ('1/0', '1 +'):
            with self.subTest(expr=expr):
                r = self.run_cli(expr)
                self.assertEqual(r.returncode, 1)
                self.assertEqual(r.stdout, '')
                self.assertTrue(r.stderr.startswith('error: '))

    def test_usage(self):
        for args in ((), ('1', '2')):
            with self.subTest(args=args):
                r = self.run_cli(*args)
                self.assertEqual(r.returncode, 2)
                self.assertEqual(r.stdout, '')
                self.assertTrue(r.stderr.strip())


if __name__ == '__main__':
    unittest.main()
