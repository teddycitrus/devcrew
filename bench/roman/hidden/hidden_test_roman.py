import unittest

from roman import from_roman, to_roman


class Encode(unittest.TestCase):
    def test_values(self):
        for n, s in [(1, 'I'), (4, 'IV'), (9, 'IX'), (14, 'XIV'), (40, 'XL'), (90, 'XC'), (400, 'CD'), (1994, 'MCMXCIV'), (3999, 'MMMCMXCIX')]:
            self.assertEqual(to_roman(n), s)


class Decode(unittest.TestCase):
    def test_values(self):
        for n, s in [(3, 'III'), (58, 'LVIII'), (1994, 'MCMXCIV'), (2024, 'MMXXIV'), (3999, 'MMMCMXCIX')]:
            self.assertEqual(from_roman(s), n)

    def test_round_trip(self):
        for n in range(1, 4000):
            self.assertEqual(from_roman(to_roman(n)), n)


class Rejects(unittest.TestCase):
    def test_bad_integers(self):
        for bad in [0, 4000, -5, True, 2.0, '12']:
            with self.assertRaises(ValueError):
                to_roman(bad)

    def test_bad_numerals(self):
        for bad in ['', 'iv', 'IIII', 'VV', 'IC', 'XM', 'MMMM', 'ABC', ' X']:
            with self.assertRaises(ValueError):
                from_roman(bad)


if __name__ == '__main__':
    unittest.main()
