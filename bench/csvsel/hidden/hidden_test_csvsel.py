import os
import subprocess
import sys
import tempfile
import unittest

from csvparse import parse


class Parse(unittest.TestCase):
    def test_plain(self):
        self.assertEqual(parse('a,b,c\n1,2,3\n'), [['a', 'b', 'c'], ['1', '2', '3']])
        self.assertEqual(parse('a,b\r\n1,2'), [['a', 'b'], ['1', '2']])
        self.assertEqual(parse(''), [])

    def test_empty_fields_and_lines(self):
        self.assertEqual(parse(',\n'), [['', '']])
        self.assertEqual(parse('a\n\nb\n'), [['a'], [''], ['b']])
        self.assertEqual(parse('a,\n,b'), [['a', ''], ['', 'b']])

    def test_quoted(self):
        self.assertEqual(parse('"a,b",c\n'), [['a,b', 'c']])
        self.assertEqual(parse('"say ""hi""",x'), [['say "hi"', 'x']])
        self.assertEqual(parse('"line\nbreak","cr\r\nlf"\n2,3'), [['line\nbreak', 'cr\r\nlf'], ['2', '3']])
        self.assertEqual(parse('"",""\n'), [['', '']])
        self.assertEqual(parse('x,"y"'), [['x', 'y']])

    def test_unicode_and_spaces(self):
        self.assertEqual(parse(' a , b \n'), [[' a ', ' b ']])
        self.assertEqual(parse('café,"naïve, yes"\n'), [['café', 'naïve, yes']])


class ParseErrors(unittest.TestCase):
    def test_bad(self):
        for text in ('"abc', 'a"b,c', '"a"b,c', '"a" ,c', 'x,"y\n', 'a,b"\n'):
            with self.subTest(text=text):
                with self.assertRaises(ValueError):
                    parse(text)


DATA = 'name,city,age\nAda,London,36\n"Lin, Mei",Paris,29\nBo,London,41\n"Q ""Z""",Rome,29\n'


class Cli(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.file = self.write('people.csv', DATA)

    def tearDown(self):
        for f in os.listdir(self.dir):
            os.remove(os.path.join(self.dir, f))
        os.rmdir(self.dir)

    def write(self, name, text):
        p = os.path.join(self.dir, name)
        with open(p, 'w', encoding='utf-8', newline='') as fh:
            fh.write(text)
        return p

    def run_cli(self, *args):
        r = subprocess.run([sys.executable, 'csvsel.py', *args], capture_output=True)
        return r.returncode, r.stdout.decode('utf-8'), r.stderr.decode('utf-8')

    def fails(self, code, *args):
        rc, out, err = self.run_cli(*args)
        self.assertEqual(rc, code, f'{args}: {err}')
        self.assertEqual(out, '')
        self.assertTrue(err.strip())


class Select(Cli):
    def test_columns_in_order(self):
        rc, out, _ = self.run_cli(self.file, 'age,name')
        self.assertEqual(rc, 0)
        self.assertEqual(out, 'age,name\n36,Ada\n29,"Lin, Mei"\n41,Bo\n29,"Q ""Z"""\n')

    def test_where(self):
        rc, out, _ = self.run_cli(self.file, 'name', '--where', 'city=London')
        self.assertEqual((rc, out), (0, 'name\nAda\nBo\n'))
        rc, out, _ = self.run_cli(self.file, 'name,name', '--where', 'age=29', '--where', 'city=Rome')
        self.assertEqual((rc, out), (0, 'name,name\n"Q ""Z""","Q ""Z"""\n'))

    def test_no_match(self):
        rc, out, _ = self.run_cli(self.file, 'city', '--where', 'city=Oslo')
        self.assertEqual((rc, out), (0, 'city\n'))

    def test_value_with_equals_and_newline_field(self):
        f = self.write('eq.csv', 'k,v\r\na=b,"x\ny"\r\nc,d\r\n')
        rc, out, _ = self.run_cli(f, 'v,k', '--where', 'k=a=b')
        self.assertEqual((rc, out), (0, 'v,k\n"x\ny",a=b\n'))


class CliErrors(Cli):
    def test_usage(self):
        self.fails(2)
        self.fails(2, self.file)
        self.fails(2, self.file, 'name', '--where', 'city')
        self.fails(2, self.file, 'name', '--where')

    def test_unknown_column(self):
        self.fails(2, self.file, 'name,zip')
        self.fails(2, self.file, 'name', '--where', 'zip=1')

    def test_bad_file(self):
        self.fails(1, os.path.join(self.dir, 'missing.csv'), 'name')
        self.fails(1, self.write('bad.csv', 'a,b\n"x,1\n'), 'a')
        self.fails(1, self.write('ragged.csv', 'a,b\n1,2\n3\n'), 'a')
        self.fails(1, self.write('empty.csv', ''), 'a')


del Cli

if __name__ == '__main__':
    unittest.main()
