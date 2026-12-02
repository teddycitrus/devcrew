# gridcalc

A command-line spreadsheet. A sheet is a text file of cells; gridcalc evaluates every formula and prints the values. Python 3, standard library only, run as `python gridcalc.py`.

## Sheet files

A sheet file is UTF-8 text. Blank lines (empty or only spaces and tabs) and lines whose first character other than spaces and tabs is `#` are ignored. Every other line is `CELL: CONTENT`: the line splits at its first `:`, the part before it with surrounding spaces and tabs removed is a cell reference, and the part after it with surrounding spaces and tabs removed is the content. A line ending (`\n` or `\r\n`) is not part of the content.

A cell reference is one to three column letters followed by a row number with no leading zero: columns run `A` to `Z`, then `AA` to `AZ`, `BA` to `ZZ`, then `AAA` to `XFD` (16384 columns), rows run 1 to 1048576. Letters are case-insensitive; gridcalc always writes them in uppercase. In a sheet file a cell reference has no `$`.

The file is invalid, and gridcalc exits 3 with `error: line N: <reason>` on stderr (N counts every line from 1) and nothing on stdout, if a non-ignored line has no `:`, its cell reference is not valid, or it names a cell that an earlier line already named.

### Content

- Empty content: the cell is empty, the same as a cell the file does not name.
- Content starting with `=` is a formula.
- Content starting with `'` is text: everything after the quote, so `'=1` is the text `=1` and `'12` is the text `12`.
- Content matching `[+-]?(\d+(\.\d*)?|\.\d+)` exactly is a number.
- `TRUE` or `FALSE` in any case is a boolean.
- Anything else is text, exactly as written.

## Values

A value is a number (a 64-bit float), a text, a boolean, empty, or an error. The errors are `#DIV/0!`, `#VALUE!`, `#REF!`, `#NAME?`, `#PARSE!` and `#CYCLE!`.

## Formulas

Spaces and tabs may appear between any two tokens. From lowest to highest precedence:

| Level | Operators | Notes |
|---|---|---|
| comparison | `=` `<>` `<` `>` `<=` `>=` | At most one per expression without parentheses: `=1<2<3` is `#PARSE!`, `=(1<2)<3` is fine |
| concatenation | `&` | Left to right |
| additive | `+` `-` | Left to right |
| multiplicative | `*` `/` | Left to right |
| unary | prefix `-` and `+` | `-2^2` is -4: power binds tighter. Both convert their operand to a number, and may repeat: `--2` is 2 |
| power | `^` | Right to left: `2^3^2` is 512. The exponent may carry a unary sign: `2^-1` is 0.5 |
| percent | postfix `%` | Divides by 100 and may repeat: `50%%` is 0.005 |

Operands:

- Number literals: `\d+(\.\d*)?|\.\d+` (no sign, no exponent).
- Text literals in double quotes, with `""` standing for one quote: `="say ""hi"""`.
- `TRUE` and `FALSE` in any case.
- A cell reference, where `$` before the column and/or the row marks that part absolute: `B2`, `$B2`, `B$2`, `$B$2`. The `$` only matters to fill; evaluation ignores it.
- `#REF!`, which evaluates to the `#REF!` error.
- A range `CELL:CELL`, two cell references with nothing between them and the colon (`A1 : B2` is a syntax error), meaning the rectangle with those two corners in either order (`B3:A1` is `A1:B3`). A range is only allowed directly as an argument of `SUM`, `AVERAGE`, `MIN`, `MAX`, `COUNT`, `AND`, `OR` and `CONCAT`; anywhere else (including inside parentheses) it evaluates to `#VALUE!`.
- A function call `NAME(arg, ...)`: a letter followed by letters, digits, `.` or `_`, then `(`, the arguments separated by commas, and `)`. Any such name followed by `(` is a call, even one that looks like a cell reference or `TRUE`, and names are case-insensitive. A name that is not a function below evaluates to `#NAME?`, and the arguments of an unknown function are not evaluated (they must still parse). An argument cannot be empty: `SUM(1,,2)` and `SUM()` are syntax errors.
- A parenthesized expression.

A formula that does not match this grammar, including `=` alone, evaluates to `#PARSE!`. So does a call to a known function with a number of arguments it does not accept. A cell reference outside the sheet's columns or rows is a syntax error too.

### Evaluation

Operands are evaluated left to right, and the first error met is the result: `=1/0+#REF!` is `#DIV/0!`, `=#REF!+1/0` is `#REF!`. A reference evaluates to the cell's value; a reference to an empty cell is empty.

To a number: a number is itself; `TRUE` is 1 and `FALSE` is 0; empty is 0; a text that, with surrounding spaces removed, matches the number-literal pattern of the Content section is that number; any other text is `#VALUE!`. Arithmetic and `%` convert their operands to numbers. Any arithmetic result that is not finite is `#VALUE!`. Division by zero is `#DIV/0!`, and so is 0 raised to a negative power; a negative number raised to a non-integer power is `#VALUE!`.

To text: a text is itself; a number is its display form (below); `TRUE` and `FALSE` are those words; empty is the empty text. `&` converts both operands to text.

To a boolean: a boolean is itself; a number is `TRUE` unless it is 0; empty is `FALSE`; the text `TRUE` or `FALSE` in any case is that boolean; any other text is `#VALUE!`.

Comparisons give a boolean. Two numbers compare numerically, two texts compare case-insensitively (by their lowercase forms), and `FALSE` is less than `TRUE`. Values of different types compare by type: every number is less than every text, and every text is less than every boolean. An empty operand takes the type of the other operand (0, the empty text or `FALSE`); two empty operands are equal.

A formula whose result is empty (`=A9` with A9 empty) gives the number 0.

### Functions

`SUM`, `AVERAGE`, `MIN`, `MAX` take one or more arguments. In a range argument they use the cells holding numbers and skip text, booleans and empty cells; a range cell holding an error makes the result that error (cells are visited row by row, left to right, ranges in argument order). Any other argument is converted to a number. `AVERAGE` with no numbers is `#DIV/0!`; `MIN` and `MAX` with no numbers are 0.

`COUNT` takes one or more arguments and counts the numbers among the range cells and the other arguments' values. It never returns an error: non-numbers and errors are not counted.

`AND` and `OR` take one or more arguments. Every argument is evaluated (no short circuit). In a range they use numbers and booleans, converted to booleans, and skip text and empty cells; an error cell makes the result that error. Other arguments are converted to booleans. With no values at all the result is `#VALUE!`.

`NOT(x)` converts `x` to a boolean and negates it.

`IF(cond, then)` and `IF(cond, then, else)` convert `cond` to a boolean and evaluate only the chosen branch; a missing `else` gives `FALSE`. `IFERROR(x, alt)` gives `x` unless it is an error, and evaluates `alt` only then.

`ROUND(x, digits)` converts both to numbers, truncates `digits` toward zero, and rounds `x` to that many decimal places (negative rounds to tens, hundreds, ...), half away from zero, working on the shortest decimal representation of `x` that reads back as the same float: `ROUND(2.675, 2)` is 2.68 and `ROUND(-2.5, 0)` is -3. `ABS(x)` is the absolute value.

`CONCAT` takes one or more arguments and joins their text forms; in a range it joins every non-empty cell's text form, and an error cell makes the result that error. `LEN(x)` is the number of characters of `x`'s text form. `UPPER(x)` and `LOWER(x)` convert `x` to text and change its case.

### Cycles

A cell is on a cycle when following the cell references and range cells written in formulas, starting from that cell, leads back to it. All references count, whichever branch an `IF` takes. Every cell on a cycle evaluates to `#CYCLE!`. A cell that is not on a cycle gets `#CYCLE!` from one only the way it would get any other error from it, so an `IF` branch not taken, `COUNT` and `IFERROR` keep it out. A formula that does not parse refers to nothing.

Evaluation must not depend on the depth of the reference chain: a chain of 100,000 cells, each referring to the one before it, evaluates in a few seconds.

### Display

A number displays as follows. Take the shortest decimal representation of the float that reads back as the same float and round it to 10 significant digits, half away from zero. If the result is 0 (including -0), show `0`. If its absolute value is at least 1e-6 and below 1e15, show it in plain decimal notation with no exponent, no trailing zeros after the point, and no point when nothing follows it. Otherwise show scientific notation: a mantissa from 1 up to below 10 written the same way, then `E`, a sign and at least two exponent digits, for example `1.5E+20` and `1E-07`. A `-` leads negative numbers.

Booleans display as `TRUE` and `FALSE`, text as itself, empty as nothing, and an error as its name.

## Commands

```
python gridcalc.py SHEET
python gridcalc.py SHEET CELL [CELL ...]
python gridcalc.py SHEET --fill SOURCE TARGET
```

The first form prints one line `CELL<TAB>value` for every cell the file gives non-empty content, ordered by row and then by column (`Z1` before `AA1`, `A2` after both).

The second form prints only the values of the cells named, one per line, in the order given; an empty cell prints an empty line. A cell argument is a cell reference without `$`, in any case.

`--fill` copies the content of cell `SOURCE` into every cell of `TARGET`, which is a cell or a range `CELL:CELL` (no `$`), and rewrites the file; it prints nothing. A copy of a formula that parses has each reference moved by the offset from `SOURCE` to the target cell, except the parts marked absolute with `$`. Every reference in the copy, moved or not, is written in uppercase with its `$` marks; the rest of the formula text, including text literals and the case of function names, is copied unchanged. A reference whose moved column or row falls outside the sheet is written `#REF!`, and a range with either corner outside the sheet becomes `#REF!` as a whole. Any other content, a formula that does not parse included, is copied as it is. If `SOURCE` is inside `TARGET`, it keeps its content and its line is left as it is.

The rewritten file keeps every line of the original, comments and blank lines included, except that each line naming a target cell has its content replaced, written `CELL: CONTENT` with the cell in uppercase. Target cells the file did not name are added at the end, one line each in that same form, ordered by row then column. Copying an empty source empties the targets: their lines are removed and no line is added. Every line of the rewritten file, kept or new, ends with `\n`.

## Exit codes

| Code | When |
|---|---|
| 0 | Success, whatever errors cells hold |
| 2 | Bad usage: wrong arguments or a bad cell or range argument. Prints a line starting with `usage:` to stderr and nothing to stdout |
| 3 | A sheet file that is missing, unreadable or invalid. Prints a line starting with `error:` to stderr and nothing to stdout |
