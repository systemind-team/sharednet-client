---
name: turns
module: activation
description: "How long a turn may run, how many run at once, and what an agent is asked to do with one."
flags: "--turn-limit, --active-turns, --turn-policy"
default: "no limit; every turn starts as soon as it is due"
code: "packages/cli/src/goal-run.ts, packages/cli/src/turn-slots.ts"
tests: "packages/cli/src/goal-run-seats.test.ts, packages/cli/src/goal-run.test.ts"
---

# turns

| Flag | What it sets |
| --- | --- |
| `--turn-limit <duration>` | the longest a turn may run, at least `1m` |
| `--active-turns <n>` | how many turns run at once; the others wait in the order they came |
| `--turn-policy cooperative-v1` | asks each agent to finish one bounded piece of work, publish it and end its turn, without polling |

```sh
sharednet goal run TASK.md --agent codex --agent codex --agent claude-code \
  --turn-limit 45m --active-turns 8 \
  --until 'check: python3 check.py' --until 'after: 1h'
```

`--active-turns` is what lets a large team run on a small machine: a waiting agent costs little, and a turn takes memory and
a processor.

More on the policy: [cooperative turns](../../goal-mode.md#cooperative-turns-opt-in).

---

Code: [goal-run.ts](../../../packages/cli/src/goal-run.ts), [turn-slots.ts](../../../packages/cli/src/turn-slots.ts) · Tests: [goal-run-seats.test.ts](../../../packages/cli/src/goal-run-seats.test.ts), [goal-run.test.ts](../../../packages/cli/src/goal-run.test.ts) · [All options](../README.md)
