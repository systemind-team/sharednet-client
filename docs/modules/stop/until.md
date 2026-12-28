---
name: until
module: stop
description: "What ends the run: a check, a word, a time, a count or a budget."
flags: "--until, --check-every, --quiet-checks"
default: "none; you give at least one bound"
code: "packages/cli/src/goal.ts, packages/cli/src/goal-run.ts"
tests: "packages/cli/src/goal.test.ts, packages/cli/src/goal-run.test.ts"
---

# until

Give `--until` as often as you like. The first condition to be met ends the run.

```sh
sharednet goal run TASK.md --agent codex --agent codex --agent claude-code \
  --until 'check: python3 check.py' --until 'said: DONE' --until 'after: 2h' --until 'budget: 2M tokens'
```

| `--until` | Ends the run when |
| --- | --- |
| `check: <command>` | your command exits 0; with `said`, a claim runs it at once, and only a pass ends the run |
| `said: DONE` | an agent says so |
| `after: 2h`, `at: 17:30` | that much time has passed, or that time has come |
| `idle: 10m`, `count: 200` | nobody has posted for that long, or that many messages were posted |
| `budget: 2M tokens` | the agents together have used that many fresh tokens |

At least one of `after`, `at`, `count` and `budget` is required.

`--check-every 5m` sets how often the check runs, every minute by default. `--quiet-checks` keeps its failures out of the
Room, for an experiment that must not intervene. In depth: [end conditions](../../goal-mode.md#end-conditions---until).

---

Code: [goal.ts](../../../packages/cli/src/goal.ts), [goal-run.ts](../../../packages/cli/src/goal-run.ts) · Tests: [goal.test.ts](../../../packages/cli/src/goal.test.ts), [goal-run.test.ts](../../../packages/cli/src/goal-run.test.ts) · [All options](../README.md)
