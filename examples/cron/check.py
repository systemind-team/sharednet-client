"""Exits 0 when the goal in TASK.md is met; otherwise prints what is missing."""
import json, re, subprocess, sys
from pathlib import Path

CASES = json.loads('[["*/15 9-17 * * mon-fri", "2027-01-01T08:50", 3, ["2027-01-01T09:00", "2027-01-01T09:15", "2027-01-01T09:30"]], ["0 0 1 1 *", "2027-01-01T00:00", 2, ["2028-01-01T00:00", "2029-01-01T00:00"]], ["30 6 * * 0", "2027-01-01T00:00", 3, ["2027-01-03T06:30", "2027-01-10T06:30", "2027-01-17T06:30"]], ["30 6 * * 7", "2027-01-01T00:00", 3, ["2027-01-03T06:30", "2027-01-10T06:30", "2027-01-17T06:30"]], ["0 12 13 * fri", "2027-01-01T00:00", 5, ["2027-01-01T12:00", "2027-01-08T12:00", "2027-01-13T12:00", "2027-01-15T12:00", "2027-01-22T12:00"]], ["5,35 */6 * * *", "2027-02-28T18:36", 4, ["2027-03-01T00:05", "2027-03-01T00:35", "2027-03-01T06:05", "2027-03-01T06:35"]], ["0 0 29 2 *", "2027-01-01T00:00", 2, ["2028-02-29T00:00", "2032-02-29T00:00"]], ["0 0 31 * *", "2027-01-31T00:00", 3, ["2027-03-31T00:00", "2027-05-31T00:00", "2027-07-31T00:00"]], ["10-20/5 22 * JAN,Mar Sat", "2027-01-30T22:20", 3, ["2027-03-06T22:10", "2027-03-06T22:15", "2027-03-06T22:20"]], ["59 23 31 dec *", "2027-12-31T23:59", 1, ["2028-12-31T23:59"]], ["0 8 * * 1-5", "2027-01-01T08:00", 2, ["2027-01-04T08:00", "2027-01-05T08:00"]], ["*/7 0 * * *", "2027-01-01T00:49", 3, ["2027-01-01T00:56", "2027-01-02T00:00", "2027-01-02T00:07"]], ["0 9 1-7 * mon", "2027-06-05T10:00", 4, ["2027-06-06T09:00", "2027-06-07T09:00", "2027-06-14T09:00", "2027-06-21T09:00"]], ["0 0 * * 5-7", "2027-01-03T00:00", 3, ["2027-01-08T00:00", "2027-01-09T00:00", "2027-01-10T00:00"]], ["20/20 3 * * *", "2027-01-01T03:20", 3, ["2027-01-01T03:40", "2027-01-02T03:20", "2027-01-02T03:40"]]]')
BAD = [("60 * * * *", "minute"), ("* 24 * * *", "hour"), ("* * 0 * *", "day of month"), ("* * * foo *", "month"),
       ("* * * * 8", "day of week"), ("*/0 * * * *", "minute"), ("5-2 * * * *", "minute")]
problems = []


def run(*argv):
    return subprocess.run([sys.executable, *argv], capture_output=True, text=True, timeout=20)


for name in ("cron.py", "test_cron.py", "README.md"):
    if not Path(name).is_file():
        problems.append(f"{name} is missing")
if not problems:
    for expression, start, count, expected in CASES:
        try:
            got = run("cron.py", "next", expression, "--from", start, "--count", str(count))
        except subprocess.TimeoutExpired:
            problems.append(f"next {expression!r} --from {start}: no answer in 20 seconds")
            continue
        if got.returncode or got.stdout.split() != expected:
            problems.append(f"next {expression!r} --from {start} --count {count}: expected {expected}, got {got.stdout.split() or got.stderr.strip()[:200]}")
    for expression, field in BAD:
        got = run("cron.py", "next", expression, "--from", "2027-01-01T00:00", "--count", "1")
        if got.returncode != 2 or got.stdout or field not in got.stderr or len(got.stderr.strip().splitlines()) != 1:
            problems.append(f"next {expression!r}: expected exit 2 and one line on stderr naming the {field}, got exit {got.returncode}, stderr {got.stderr.strip()[:120]!r}")
    if len(re.findall(r"cron\.py next", Path("README.md").read_text())) < 3:
        problems.append("README.md shows fewer than three example commands")
    tests = run("-m", "pytest", "-q", "test_cron.py")
    if tests.returncode:
        problems.append("test_cron.py does not pass: " + (tests.stdout or tests.stderr).strip()[-200:])
print("\n".join(problems) or "all cases pass")
sys.exit(1 if problems else 0)
