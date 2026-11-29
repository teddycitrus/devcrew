# logsum

Summarizes a web server access log in Common Log Format:

    127.0.0.1 - - [10/Oct/2026:13:55:36 +0000] "GET /index.html HTTP/1.1" 200 2326

Usage:

    node logsum.js <access.log>

It prints the number of requests, the count per status class (only classes that occur, in order),
the bytes sent (a "-" size counts as 0) and the number of lines it could not parse. Blank lines are
ignored. Exit codes: 0 success, 2 bad usage or an unreadable file.

Run the tests with `npm test`.
