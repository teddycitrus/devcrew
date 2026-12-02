import os
import subprocess
import sys
import tempfile
import time

ROOT = os.getcwd()
TMP = tempfile.mkdtemp(prefix="gridcalc-check-")
COUNT = [0]
FAILS = []


def sheet(text, raw=False):
    COUNT[0] += 1
    path = os.path.join(TMP, f"s{COUNT[0]}.txt")
    with open(path, "wb") as f:
        f.write(text.encode("utf-8") if raw else text.encode("utf-8"))
    return path


def run(*args, timeout=60):
    r = subprocess.run([sys.executable, os.path.join(ROOT, "gridcalc.py"), *args], cwd=ROOT,
                       capture_output=True, timeout=timeout)
    return r.returncode, r.stdout.decode("utf-8").replace("\r\n", "\n"), r.stderr.decode("utf-8").replace("\r\n", "\n")


def check(what, got, want):
    if got != want:
        FAILS.append(f"{what}: expected {want!r}, got {got!r}")


def values(path, cells):
    code, out, err = run(path, *cells)
    if code != 0:
        FAILS.append(f"{cells[:3]}...: exit {code}: {err.strip()[:200]}")
        return None
    return out.split("\n")[:-1] if out.endswith("\n") else out.split("\n")


def table(rows, extra=""):
    """rows: list of (formula content, expected display). Each goes in its own cell of column A."""
    text = extra + "".join(f"A{i}: {content}\n" for i, (content, _) in enumerate(rows, 1))
    path = sheet(text)
    got = values(path, [f"A{i}" for i in range(1, len(rows) + 1)])
    if got is None:
        return
    if len(got) != len(rows):
        FAILS.append(f"expected {len(rows)} lines, got {len(got)}: {got[:5]}")
        return
    for (content, want), value in zip(rows, got):
        check(content, value, want)


def failing(code, args, start):
    got, out, err = run(*args)
    if got != code or out != "" or not err.startswith(start):
        FAILS.append(f"{[os.path.basename(a) for a in args]}: expected exit {code} with {start!r} on stderr and no stdout, "
                     f"got exit {got}, stdout {out[:80]!r}, stderr {err[:120]!r}")


def cells():
    path = sheet("# comment\n  # indented comment\n\nA1: 12\nb1:   hello world  \nC1: '=1+2\nD1: =A1*2\nE1: true\n"
                 "F1: +3.50\nG1: .5\nH1: 1e5\nI1: \nJ1:'12\nZ1: z\nAA1: aa\nA2: x:y\nAB1: 3.\nA10: ten\nA9: nine\n"
                 "K1: =J1+1\nL1: =H1+1\nM1: =B1&\"!\"\nN1:\t-0\t\n")
    code, out, err = run(path)
    check("exit", code, 0)
    check("listing", out, "A1\t12\nB1\thello world\nC1\t=1+2\nD1\t24\nE1\tTRUE\nF1\t3.5\nG1\t0.5\nH1\t1e5\nJ1\t12\nK1\t13\n"
          "L1\t#VALUE!\nM1\thello world!\nN1\t0\nZ1\tz\nAA1\taa\nAB1\t3\nA2\tx:y\nA9\tnine\nA10\tten\n")
    check("named cells", values(path, ["I1", "i1", "q7", "b1", "A1"]), ["", "", "", "hello world", "12"])
    path = sheet("AAA1: 1\r\nZZ1: 2\r\nB1: 3\r\nXFD1048576: 7\r\nB2: =ZZ1+AAA1")
    code, out, err = run(path)
    check("wide columns", out, "B1\t3\nZZ1\t2\nAAA1\t1\nB2\t3\nXFD1048576\t7\n")
    for text, line in (("A1: 1\nA1 12\n", 2), ("A0: 1\n", 1), ("A1: 1\n\na1: 2\n", 3), ("$A1: 1\n", 1), ("XFE1: 1\n", 1),
                       ("A1048577: 1\n", 1), ("A01: 1\n", 1), ("# x\n1A: 2\n", 2), (": 5\n", 1)):
        failing(3, [sheet(text)], f"error: line {line}")
    failing(3, [os.path.join(TMP, "missing.txt")], "error:")
    failing(3, [os.path.join(TMP, "missing.txt"), "A1"], "error:")
    code, out, err = run(sheet(""))
    check("empty sheet", (code, out), (0, ""))


def arithmetic():
    table([
        ("=1+2*3", "7"), ("=(1+2)*3", "9"), ("=2^3^2", "512"), ("=-2^2", "-4"), ("=(-2)^2", "4"), ("=2^-1", "0.5"),
        ("=10-4-3", "3"), ("=12/4/3", "1"), ("=50%%", "0.005"), ("=200%*3", "6"), ("=-50%", "-0.5"), ("=2^50%", "1.414213562"),
        ("=--2", "2"), ("=+-+2", "-2"), ("=1/0", "#DIV/0!"), ("=0^-1", "#DIV/0!"), ("=(-8)^(1/3)", "#VALUE!"), ("=(-8)^3", "-512"),
        ("=TRUE+TRUE", "2"), ("=Z99+1", "1"), ("=\"3\"*\" 4 \"", "12"), ("=\"1e3\"+0", "#VALUE!"), ("=\"abc\"*1", "#VALUE!"),
        ("=+\"x\"", "#VALUE!"), ("=999999999999999999999999^20", "#VALUE!"), ("=1.5*2", "3"), ("=  1 +\t  2 ", "3"),
        ("=3-  -2", "5"), ("=.5+1.", "1.5"), ("=2*-3", "-6"), ("=-(1+2)", "-3"), ("=\"-.5\"*2", "-1"), ("=FALSE*5", "0"),
        ("=\"\"+1", "#VALUE!"), ("=7%", "0.07"), ("=8/2^2", "2"), ("=2+3%", "2.03"), ("=0^0", "1"),
    ])


def compare_text():
    table([
        ("=1<2", "TRUE"), ("=1<2<3", "#PARSE!"), ("=(1<2)<3", "FALSE"), ("=\"abc\"=\"ABC\"", "TRUE"), ("=\"a\"<\"B\"", "TRUE"),
        ("=1<\"0\"", "TRUE"), ("=\"z\"<FALSE", "TRUE"), ("=FALSE<TRUE", "TRUE"), ("=Z99=0", "TRUE"), ("=Z99=\"\"", "TRUE"),
        ("=Z99=FALSE", "TRUE"), ("=Z99=Z98", "TRUE"), ("=Z99<1", "TRUE"), ("=Z99<\"a\"", "TRUE"), ("=2<>2", "FALSE"),
        ("=2>=2", "TRUE"), ("=3<=2", "FALSE"), ("=1+1=2", "TRUE"), ("=\"a\"&\"b\"=\"AB\"", "TRUE"), ("=1+2&3", "33"),
        ("=\"x\"&1/4", "x0.25"), ("=\"x\"&1/3", "x0.3333333333"), ("=\"x\"&TRUE", "xTRUE"), ("=\"x\"&Z99", "x"),
        ("=\"say \"\"hi\"\"\"", "say \"hi\""), ("=\"\"", ""), ("=0.1+0.2=0.3", "FALSE"), ("=\"10\"<\"9\"", "TRUE"),
        ("=10<9", "FALSE"), ("=(1&2)+1", "13"), ("=UPPER(\"abc\")&LOWER(\"DeF\")", "ABCdef"), ("=LEN(\"héllo\")", "5"),
        ("=\"a\"&\"b\"&\"c\"", "abc"), ("=TRUE=\"TRUE\"", "FALSE"), ("=1=TRUE", "FALSE"), ("=\"1\"=1", "FALSE"),
        ("=\"x\"&10^15", "x1E+15"), ("=UPPER(TRUE)&LOWER(1.50)", "TRUE1.5"), ("=LEN(Z99)", "0"), ("=1<>\"1\"", "TRUE"),
    ])


FUNC_DATA = "B1: 1\nB2: 2\nB3: 'x\nB4: TRUE\nB6: 3\nC1: =1/0\nC2: =#REF!\nD1: =1+1\nD2: =\"5\"\n"


def functions():
    table([
        ("=SUM(B1:B6)", "6"), ("=AVERAGE(B1:B6)", "2"), ("=MIN(B1:B6)", "1"), ("=MAX(B6:B1)", "3"), ("=COUNT(B1:B6)", "3"),
        ("=SUM(B1:B6, TRUE, \"4\")", "11"), ("=SUM(B3)", "#VALUE!"), ("=AVERAGE(E1:E3)", "#DIV/0!"), ("=MIN(E1:E3)", "0"),
        ("=MAX(B3:B4)", "0"), ("=COUNT(1, \"2\", B3, 1/0, B1:B2)", "3"), ("=SUM(C1:C2)", "#DIV/0!"), ("=SUM(C2, C1)", "#REF!"),
        ("=SUM(B1:B2, C2:C2, C1)", "#REF!"), ("=AVERAGE(1,2,4)", "2.333333333"), ("=CONCAT(\"a\", B1:B4, 1/4)", "a12xTRUE0.25"),
        ("=CONCAT(B1:B6)", "12xTRUE3"), ("=LEN(1/3)", "12"), ("=SUM(B1:B6)/COUNT(B1:B6)", "2"), ("=sum(b1:b2)", "3"),
        ("=ABS(-3.5)", "3.5"), ("=SUM(B1:B2:B3)", "#PARSE!"), ("=MAX(-1,-5)", "-1"), ("=MIN(B3:B4, 7)", "7"),
        ("=SUM(D1:D2)", "2"), ("=SUM(B1:C1)", "#DIV/0!"), ("=SUM(B1:D2)", "#DIV/0!"), ("=SUM(B6:D6, B1)", "4"),
        ("=MAX(B1:B6, 10)", "10"), ("=COUNT(C1:C2, D1:D2)", "1"), ("=CONCAT(D1:D2, C1)", "#DIV/0!"), ("=AVERAGE(B4)", "1"),
        ("=Sum(B1, B2) + max(1, 2)", "5"), ("=SUM(1/0, #REF!)", "#DIV/0!"), ("=COUNT(B1:B1, B1:B1)", "2"), ("=ABS(\"-2\")", "2"),
    ], extra=FUNC_DATA)


def logic():
    table([
        ("=IF(1,\"y\",\"n\")", "y"), ("=IF(0,\"y\")", "FALSE"), ("=IF(\"true\",1,2)", "1"), ("=IF(\"yes\",1,2)", "#VALUE!"),
        ("=IF(Z99,1,2)", "2"), ("=IF(TRUE,1,1/0)", "1"), ("=IF(FALSE,1/0,2)", "2"), ("=IF(TRUE, Z99)", "0"),
        ("=AND(TRUE,1,\"TRUE\")", "TRUE"), ("=AND(TRUE,0)", "FALSE"), ("=OR(FALSE,0,Z99)", "FALSE"), ("=OR(TRUE,1/0)", "#DIV/0!"),
        ("=AND(B1:B3)", "FALSE"), ("=OR(B2:B2)", "#VALUE!"), ("=AND(E1:E3)", "#VALUE!"), ("=NOT(0)", "TRUE"),
        ("=NOT(\"x\")", "#VALUE!"), ("=IFERROR(1/0,\"bad\")", "bad"), ("=IFERROR(5,1/0)", "5"), ("=IFERROR(#REF!, Z99)", "0"),
        ("=IF(1<2, \"a\"&\"b\")", "ab"), ("=IFERROR(1/0, 2/0)", "#DIV/0!"), ("=OR(B1:B3)", "TRUE"), ("=AND(B1, B2)", "#VALUE!"),
        ("=OR(C1:C1, TRUE)", "#DIV/0!"), ("=AND(\"x\")", "#VALUE!"), ("=IF(B2, 1, 2)", "#VALUE!"), ("=IF(B3, 1, 2)", "2"), ("=NOT(Z99)", "TRUE"),
        ("=if(not(false), \"ok\")", "ok"), ("=IF(1/0, 1, 2)", "#DIV/0!"), ("=IFERROR(IF(TRUE, 1/0), \"x\")", "x"),
        ("=AND(B1:B2, B4:B4)", "TRUE"),
    ], extra="B1: 1\nB2: 'x\nB3: FALSE\nB4: true\nC1: =1/0\n")


def numbers():
    table([
        ("=ROUND(2.675,2)", "2.68"), ("=ROUND(-2.5,0)", "-3"), ("=ROUND(2.5,0)", "3"), ("=ROUND(1234.5678,-2)", "1200"),
        ("=ROUND(1.005,2)", "1.01"), ("=ROUND(1.25,1.9)", "1.3"), ("=ROUND(1.25,-0.9)", "1"), ("=ROUND(-0.4,0)", "0"),
        ("=1/3", "0.3333333333"), ("=2/3", "0.6666666667"), ("=0.1+0.2", "0.3"), ("=10^15", "1E+15"), ("=10^15-1", "1E+15"),
        ("=123456789012", "123456789000"), ("=1.5*10^20", "1.5E+20"), ("=10^-7", "1E-07"), ("=10^-6", "0.000001"),
        ("=0.0000012345678912", "0.000001234567891"), ("=-1/3", "-0.3333333333"), ("123.4500", "123.45"), ("-0", "0"),
        ("=1/7*10^-10", "1.428571429E-11"), ("=-12345678901234567890", "-1.23456789E+19"), ("=10^100", "1E+100"),
        ("0.50", "0.5"), ("=ROUND(-1.5, 0)", "-2"), ("=ROUND(15, -1)", "20"), ("=ROUND(-25, -1)", "-30"),
        ("=ROUND(1/3, 4)", "0.3333"), ("=99999.99999", "99999.99999"), ("=9999999999.5", "10000000000"),
        ("=9999999999.5+1", "10000000000"), ("=9999999998.5", "9999999999"), ("=-0.0000001", "-1E-07"), ("=123456.78901234", "123456.789"),
        ("=1-1", "0"), ("=-0*1", "0"), ("=ROUND(0.285, 2)", "0.29"), ("=ROUND(123.456, 20)", "123.456"),
        ("=2^0.5*2^0.5", "2"), ("=999999.99995", "1000000"), ("=0.00000099999999995", "0.000001"),
    ])


def errors():
    table([
        ("=1/0+#REF!", "#DIV/0!"), ("=#REF!+1/0", "#REF!"), ("=FOO(1/0)", "#NAME?"), ("=foo(1,,2)", "#PARSE!"),
        ("=SUM()", "#PARSE!"), ("=NOT(1,2)", "#PARSE!"), ("=IF(TRUE,1,2,3)", "#PARSE!"), ("=ROUND(1)", "#PARSE!"),
        ("=B1(2)", "#NAME?"), ("=TRUE(1)", "#NAME?"), ("=TRUE()", "#PARSE!"), ("=B1:C2", "#VALUE!"), ("=SUM((B1:B2))", "#VALUE!"),
        ("=B1:C2+1", "#VALUE!"), ("=ABS(B1:B2)", "#VALUE!"), ("=XFE1", "#PARSE!"), ("=B0", "#PARSE!"),
        ("=B1048577", "#PARSE!"), ("=", "#PARSE!"), ("=1+", "#PARSE!"), ("=(1", "#PARSE!"), ("=1 2", "#PARSE!"),
        ("=\"abc", "#PARSE!"), ("=SUM(B1 : B2)", "#PARSE!"), ("=$B$1+B$1+$B1", "6"), ("=b1", "2"),
        ("=1+\"x\"&1/0", "#VALUE!"), ("=IFERROR(C2, 7)", "7"), ("=C2", "#DIV/0!"), ("=LEN(#REF!)", "#REF!"),
        ("=UPPER(1/0)", "#DIV/0!"), ("=COUNT(#REF!, 1)", "1"), ("=1/0&\"x\"", "#DIV/0!"), ("=(1/0)<1", "#DIV/0!"),
        ("=LOG10(100)", "#NAME?"), ("=my.func(1)", "#NAME?"), ("=_X(1)", "#PARSE!"), ("=FOO(1+)", "#PARSE!"),
        ("=1)", "#PARSE!"), ("=B01", "#PARSE!"), ("=$$B1", "#PARSE!"), ("=SUM(B1,B2", "#PARSE!"), ("=E9", "#PARSE!"),
        ("=E9+1", "#PARSE!"), ("=1E3", "#PARSE!"), ("=AND(B1:B2)", "TRUE"), ("=B1:B1", "#VALUE!"),
        ("=CONCAT(\"a\",(B1:B2))", "#VALUE!"), ("=SUM(B1:B2)", "4"),
    ], extra="B1: 2\nB2: 2\nC1: =1/0\nC2: =C1+1\nE9: =1+\n")


def cycles():
    path = sheet("A1: =B1\nB1: =A1\nC1: =C1+1\nD1: =A1+1\nE1: =IF(TRUE,1,A1)\nF1: =IF(TRUE, 1, F1)\nG1: =COUNT(A1, 5)\n"
                 "H1: =IFERROR(A1, \"safe\")\nI1: =SUM(I2:I3)\nI2: 4\nI3: =I1\nJ1: =J2\nJ2: =J3\nJ3: =1/0+J1\n"
                 "K1: =K2+1\nK2: =L1\nL1: 5\nM1: =M1+\nN1: =M1\nO1: =IF(FALSE, O2, 3)\nO2: =O1\nP1: =SUM(P1:P1)\n"
                 "Q1: =COUNT(Q1:Q2)\nR1: =IF(FALSE, A1, 2)\n")
    check("cycles", values(path, ["A1", "B1", "C1", "D1", "E1", "F1", "G1", "H1", "I1", "I2", "I3", "J1", "J2", "J3", "K1",
                                  "M1", "N1", "O1", "O2", "P1", "Q1", "R1"]),
          ["#CYCLE!", "#CYCLE!", "#CYCLE!", "#CYCLE!", "1", "#CYCLE!", "1", "safe", "#CYCLE!", "4", "#CYCLE!", "#CYCLE!",
           "#CYCLE!", "#CYCLE!", "6", "#PARSE!", "#PARSE!", "#CYCLE!", "#CYCLE!", "#CYCLE!", "#CYCLE!", "2"])
    n = 100000
    lines = ["A1: 1"] + [f"A{i}: =A{i - 1}+1" for i in range(2, n + 1)]
    lines += [f"B{i}: =B{i + 1}+1" for i in range(1, n)] + [f"B{n}: 0"]
    lines += [f"C{i}: =C{i + 1}" for i in range(1, 50000)] + ["C50000: =C1"]
    lines += ["D1: =SUM(A1:A100000)", "D2: =C1", "D3: =IFERROR(C25000, \"loop\")"]
    path = sheet("\n".join(lines) + "\n")
    start = time.time()
    try:
        got = values(path, ["A100000", "B1", "C1", "C25000", "D1", "D2", "D3", "A50000"])
    except subprocess.TimeoutExpired:
        FAILS.append("deep chains: no answer within 60 seconds")
        return
    took = time.time() - start
    check("deep chains", got, ["100000", "99999", "#CYCLE!", "#CYCLE!", "5000050000", "#CYCLE!", "loop", "50000"])
    if took > 20:
        FAILS.append(f"deep chains took {took:.1f}s")


def cli():
    path = sheet("A1: 1\nA2: =A1+1\nB1: =1/0\n")
    check("named order", values(path, ["A2", "a1", "A2", "B1", "C3"]), ["2", "1", "2", "#DIV/0!", ""])
    failing(2, [], "usage:")
    for args in (["$A1"], ["A1:B2"], ["A0"], ["--fill", "A1"], ["--fill", "A1", "B1:$B2"], ["--fill", "A1:A2", "B1"],
                 ["A1", "--fill", "B1", "C1"], ["--fill", "A1", "B1", "C1"], ["--fill"], ["1A"], ["--fill", "A1", "B1:"],
                 ["--fill", "A1", "B1:C"]):
        failing(2, [path] + args, "usage:")
    with open(path, "rb") as f:
        before = f.read()
    run(path, "--fill", "A1", "B1:$B2")
    with open(path, "rb") as f:
        check("bad fill leaves the file", f.read(), before)
    failing(3, [sheet("A1 1\n"), "--fill", "A1", "B1"], "error: line 1")


def fill_case(text, source, target, want_file, query=None, want_values=None):
    path = sheet(text)
    code, out, err = run(path, "--fill", source, target)
    if code != 0 or out != "":
        FAILS.append(f"fill {source} {target}: exit {code}, stdout {out[:80]!r}, stderr {err[:160]!r}")
        return
    with open(path, "rb") as f:
        check(f"file after fill {source} {target}", f.read().decode("utf-8"), want_file)
    if query:
        check(f"values after fill {source} {target}", values(path, query), want_values)


def fill():
    base = "# prices\nA1: 2\nA2: 3\nB1: =A1*$C$1 + sum(A$1:a1) & \"A1\"\nC1: 10\n"
    fill_case(base, "B1", "B2:B3",
              base + "B2: =A2*$C$1 + sum(A$1:A2) & \"A1\"\nB3: =A3*$C$1 + sum(A$1:A3) & \"A1\"\n",
              ["B1", "B2", "B3"], ["22A1", "35A1", "5A1"])
    fill_case(base, "B1", "B3:B2",
              base + "B2: =A2*$C$1 + sum(A$1:A2) & \"A1\"\nB3: =A3*$C$1 + sum(A$1:A3) & \"A1\"\n")
    fill_case("D2: =A1+$A1+C2\n", "D2", "B1", "D2: =A1+$A1+C2\nB1: =#REF!+#REF!+A1\n", ["B1"], ["#REF!"])
    fill_case("E5: =SUM(A1:B2)+E1\n", "E5", "E4", "E5: =SUM(A1:B2)+E1\nE4: =SUM(#REF!)+#REF!\n", ["E4"], ["#REF!"])
    fill_case("F1: =a1+$b$2\nA2: 5\n", "F1", "F1:F2", "F1: =a1+$b$2\nA2: 5\nF2: =A2+$B$2\n", ["F2"], ["5"])
    fill_case("A1: 'abc\ng2:   old\nB9: x\n", "A1", "g2", "A1: 'abc\nG2: 'abc\nB9: x\n", ["G2"], ["abc"])
    fill_case("A1: 1.50\n", "A1", "A2", "A1: 1.50\nA2: 1.50\n")
    fill_case("A1: =A2+\n", "A1", "B1", "A1: =A2+\nB1: =A2+\n", ["B1"], ["#PARSE!"])
    fill_case("A1: 1\r\nA2: 2\r\n# keep\r\nB5: 7", "Z9", "A1:A2", "# keep\nB5: 7\n")
    fill_case("A1: =B1\n", "A1", "C3:D4", "A1: =B1\nC3: =D3\nD3: =E3\nC4: =D4\nD4: =E4\n")
    fill_case("Z1: =Y1\n", "Z1", "AA1", "Z1: =Y1\nAA1: =Z1\n")
    fill_case("A1: =XFD1+B$1\n", "A1", "B1", "A1: =XFD1+B$1\nB1: =#REF!+C$1\n")
    fill_case("A1: =\"a\"\"B1\"&B1\nB2: q\n", "A1", "A2", "A1: =\"a\"\"B1\"&B1\nB2: q\nA2: =\"a\"\"B1\"&B2\n", ["A2"], ["a\"B1q"])
    fill_case("A1: =log10(A2)+Sum(a2:b3)\n", "A1", "A2", "A1: =log10(A2)+Sum(a2:b3)\nA2: =log10(A3)+Sum(A3:B4)\n",
              ["A2"], ["#NAME?"])
    fill_case("A1: = A1 +  B1 + TRUE + #REF!\n", "A1", "B2", "A1: = A1 +  B1 + TRUE + #REF!\nB2: = B2 +  C2 + TRUE + #REF!\n")
    fill_case("B2: =$A$1:A1\n", "B2", "C3", "B2: =$A$1:A1\nC3: =$A$1:B2\n")
    fill_case("C3: =SUM(A1:B2, $A1:B$2)\n", "C3", "B2", "C3: =SUM(A1:B2, $A1:B$2)\nB2: =SUM(#REF!, #REF!)\n")
    fill_case("A1: 5\nC1: =A1*2\nC2: old\n", "C1", "C1:C3", "A1: 5\nC1: =A1*2\nC2: =A2*2\nC3: =A3*2\n", ["C1", "C2"], ["10", "0"])
    fill_case("A3: =A1\n", "A3", "A1", "A3: =A1\nA1: =#REF!\n")


GROUPS = {"cells": cells, "arithmetic": arithmetic, "compare_text": compare_text, "functions": functions, "logic": logic,
          "numbers": numbers, "errors": errors, "cycles": cycles, "cli": cli, "fill": fill}

if __name__ == "__main__":
    if len(sys.argv) != 2 or sys.argv[1] not in GROUPS:
        print("usage: hidden_test_gridcalc.py " + "|".join(GROUPS), file=sys.stderr)
        sys.exit(2)
    try:
        GROUPS[sys.argv[1]]()
    except Exception as e:
        FAILS.append(f"crashed: {type(e).__name__}: {e}")
    if FAILS:
        print(f"FAIL {sys.argv[1]}: {len(FAILS)} problem(s)", file=sys.stderr)
        for f in FAILS[:15]:
            print("  " + f, file=sys.stderr)
        sys.exit(1)
    print(f"ok {sys.argv[1]}")
