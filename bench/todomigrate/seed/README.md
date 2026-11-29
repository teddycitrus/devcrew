# todo

A small to-do list for the command line. Items live in a JSON file: the path in the TODO_FILE
environment variable, or todo.json in the current directory.

    python todo.py add buy milk      # prints: added 1
    python todo.py list              # [ ] 1 buy milk
    python todo.py done 1
    python todo.py rm 1

Exit codes: 0 success, 2 bad usage, 3 no item with that id.

Run the tests with `python -m unittest discover -s tests`.
