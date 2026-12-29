---
name: ultra-fast
description: "Many strong agents for half an hour, each in its own copy; what passes the quick tests goes in at every commit."
flags: "--workspaces, --merge-on, --merge-check, --hand-in-check, --task-board, --task-judge, --loop, --rest, --message-routing, --mention-gate"
good_for: "a large repository, and a result within the hour"
tried: "SWE-sweep, SciPy; 64 GPT-6.3 Astra; one run of 20 minutes, with an earlier form of these options"
by: "systemind-team"
---

# Ultra-fast

Every agent is a strong one, and nobody waits for anybody. Each works in its own copy, and only work that passes the quick tests goes
into the shared folder. So what lies there can be used whenever the time is up.

```sh
# sixteen agents
sharednet goal run TASK.md $(printf -- '--agent codex:gpt-6.3-astra %.0s' {1..16}) \
  --workspaces own --merge-on commit \
  --merge-check 'python3 -m pytest -q tests/unit' --hand-in-check 'python3 -m pytest -q' \
  --task-board open --task-judge lexical \
  --loop self --rest 2m --message-routing mentions-only --mention-gate \
  --until 'after: 30m'
```

| Module | Flag | Why |
| --- | --- | --- |
| [Workspace](../modules/workspace/own.md) | `--workspaces own --merge-check` | one agent's broken file stops nobody else |
| [Workspace](../modules/workspace/own.md) | `--merge-on commit` | a turn can take most of the run, and its work should not wait for the end of it |
| [Workspace](../modules/workspace/own.md) | `--hand-in-check` | the full tests run once at the end, and take out only the merges that broke something |
| [Board](../modules/board/task-board.md) | `--task-board open --task-judge lexical` | two agents do not take the same part |
| [Activation](../modules/activation/loop.md) | `--loop self --rest 2m`, `--message-routing mentions-only` | an agent goes on by itself, and a post wakes only whom it names |
| [Delivery](../modules/delivery/mention-gate.md) | `--mention-gate` | what is addressed to an agent is read before it posts |

**What we saw.** 64 GPT-6.3 Astra looked for the 136 hidden bugs of SciPy in
[SWE-sweep](../scaling.md#swe-sweep-find-and-fix-the-bugs-of-a-repository) for 20 minutes, and their merges stood in line for another
11. One bug was fixed at minute 10, 25 at minute 20 and **70** at minute 31, for $442 at list price. The best single agent on the
benchmark's site had fixed 9 for $20, with another model and another agent program, so this does not say what the team adds.

**This was one run**, graded by us with the benchmark's grader, and not quite the command above: a turn's work went in only at its end,
one merge at a time. `--merge-on commit` came out of it, and we have not measured yet what it changes.

**What did not help.** A limit of 15 minutes: the median turn took 16, and 7 bugs were in. Own copies for a small team, when work goes
in only at the end of a turn: twelve GPT-6.2 Astra on go-git had nothing in after ten minutes, and 14 bugs in one shared folder. After an
hour the copies were ahead, 17 to 12. That was one run of each.

**When it does not fit:** a small repository, or a goal where the cost matters more than the time. On go-git four GPT-6.2 Astra in one
shared folder had 12 and 13 of the 23 bugs after ten minutes.

`--workspaces own` comes with 0.1.19. It needs Docker on Linux; Docker Desktop cannot make the copies.
