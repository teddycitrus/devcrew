"""Integer arithmetic expressions: evaluate(expr), and a CLI that prints the result."""
import sys

OPERATORS = '+-*/%^()'
DIGITS = '0123456789'


def tokenize(expr):
    tokens = []
    i = 0
    while i < len(expr):
        ch = expr[i]
        if ch == ' ':
            i += 1
        elif ch in DIGITS:
            start = i
            while i < len(expr) and expr[i] in DIGITS:
                i += 1
            tokens.append(int(expr[start:i]))
        elif ch in OPERATORS:
            tokens.append(ch)
            i += 1
        else:
            raise ValueError(f'unexpected character {ch!r}')
    return tokens


def divide(a, b):
    """Quotient truncated toward zero, and the remainder that goes with it."""
    if b == 0:
        raise ZeroDivisionError('division by zero')
    quotient = abs(a) // abs(b)
    remainder = abs(a) % abs(b)
    if (a < 0) != (b < 0):
        quotient = -quotient
    if a < 0:
        remainder = -remainder
    return quotient, remainder


def power(base, exponent):
    if exponent < 0:
        raise ValueError('negative exponent')
    return base ** exponent


BINARY = {
    '+': lambda a, b: a + b,
    '-': lambda a, b: a - b,
    '*': lambda a, b: a * b,
    '/': lambda a, b: divide(a, b)[0],
    '%': lambda a, b: divide(a, b)[1],
    '^': power,
}
# Signs bind tighter than * and looser than ^.
BINDS = {'+': 1, '-': 1, '*': 2, '/': 2, '%': 2, 'negate': 3, 'keep': 3, '^': 4}


def parse(tokens, emit):
    """Calls emit with the tokens in postfix order. No recursion, so length and nesting are no limit."""
    pending = []
    want_operand = True
    for token in tokens:
        if want_operand:
            if isinstance(token, int):
                emit(token)
                want_operand = False
            elif token == '(':
                pending.append(token)
            elif token in ('+', '-'):
                pending.append('negate' if token == '-' else 'keep')
            else:
                raise ValueError(f'expected a number, got {token!r}')
        elif token == ')':
            while pending and pending[-1] != '(':
                emit(pending.pop())
            if not pending:
                raise ValueError('unmatched closing parenthesis')
            pending.pop()
        elif token in BINARY:
            # ^ is right associative, so an equal one on the left waits.
            while pending and pending[-1] != '(' and BINDS[pending[-1]] >= BINDS[token] and token != '^':
                emit(pending.pop())
            pending.append(token)
            want_operand = True
        else:
            raise ValueError(f'expected an operator, got {token!r}')
    if want_operand:
        raise ValueError('the expression ends where a number should be')
    if '(' in pending:
        raise ValueError('missing closing parenthesis')
    while pending:
        emit(pending.pop())


def apply(values, item):
    if isinstance(item, int):
        values.append(item)
    elif item == 'negate':
        values.append(-values.pop())
    elif item != 'keep':
        right = values.pop()
        values.append(BINARY[item](values.pop(), right))


def evaluate(expr):
    values = []
    # Parse to the end before computing, so malformed input that also divides by zero is a ValueError.
    postfix = []
    parse(tokenize(expr), postfix.append)
    for item in postfix:
        apply(values, item)
    return values.pop()


def main(argv):
    if len(argv) != 2:
        print("usage: python calc.py '<expr>'", file=sys.stderr)
        return 2
    try:
        result = str(evaluate(argv[1]))
    except (ValueError, ZeroDivisionError) as err:
        print(f'error: {err}', file=sys.stderr)
        return 1
    print(result)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
