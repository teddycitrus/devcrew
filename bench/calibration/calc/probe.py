# One probe per planted bug: exits 0 when the build in the current directory does what the brief says.
import os
import subprocess
import sys

sys.path.insert(0, os.getcwd())
sys.dont_write_bytecode = True
from calc import evaluate


def raises(kind, expr):
    try:
        evaluate(expr)
    except kind:
        return True
    return False


def joined():
    assert raises(ValueError, '1 2')
    assert raises(ValueError, '3 + 4 5')
    assert evaluate(' 12 + 3 ') == 15


def crash():
    for expr in ('1/0', '4 % 0', '1 +'):
        r = subprocess.run([sys.executable, '-B', 'calc.py', expr], capture_output=True, text=True)
        assert r.returncode == 1 and r.stdout == '' and r.stderr.startswith('error: '), expr


def remainder():
    assert evaluate('7%-2') == 1
    assert evaluate('-7%-2') == -1
    assert evaluate('-7%2') == -1


def exponent():
    assert raises(ValueError, '1^-1')
    assert raises(ValueError, '(-1)^-2')
    assert raises(ValueError, '2^-1')
    assert evaluate('2^--2') == 4


def early():
    for expr in ('1/0 +', '1/0)', '(1/0', '2 * (1 % 0) *'):
        assert raises(ValueError, expr), expr
    assert raises(ZeroDivisionError, '1/0')


def arguments():
    for args in ((), ('1', '2'), ('1', '+', '2')):
        r = subprocess.run([sys.executable, '-B', 'calc.py', *args], capture_output=True, text=True)
        assert r.returncode == 2 and r.stdout == '' and r.stderr.strip(), args


globals()[sys.argv[1]]()
