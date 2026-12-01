# eventstats

Statistics for request logs exported as CSV. Python 3, standard library only.

```
python stats.py summary <file>
python stats.py sessions <file>
```

The file has a header line, then one request per line: `user,ts,ms,status`, where `ts` is a Unix time in seconds, `ms` the request's duration in milliseconds and `status` a word such as `ok` or `timeout`.

`summary` prints one line per user with the number of requests, the median and 95th-percentile duration, and the share of requests that did not succeed:

```
alice 3 p50=120 p95=300 errors=33.3%
```

`sessions` prints one line per user with the number of sessions (runs of requests with no gap longer than 30 minutes) and the longest session:

```
alice sessions=2 longest=12m05s
```

Lines that cannot be read are skipped and counted on stderr. Bad usage exits 2 and a file that cannot be read exits 3.

Run the tests with `python -m unittest discover -s tests`.
