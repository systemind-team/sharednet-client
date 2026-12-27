# A cron calculator

Write `cron.py`, a command-line tool with no dependencies:

    python3 cron.py next "*/15 9-17 * * mon-fri" --from 2027-01-01T08:50 --count 3

It prints the next run times after `--from`, one per line, as `2027-01-01T09:00`.

- It takes the five standard fields, with `*`, lists, ranges, steps, month and weekday names in any case, and both 0 and 7 for Sunday.
- When day of month and day of week are both restricted, a day matches if either of them does.
- An expression that is not valid prints one line on stderr that names the bad field (minute, hour, day of month, month or day of week), prints nothing on stdout, and exits 2.

Deliver `cron.py`, `test_cron.py` (pytest) and `README.md` with three example commands and their output.

Split the work in the Room before you write anything: who writes the parser, who writes the calculation, and who tests what the other two write. Say DONE only when `python3 check.py` passes.
