---
name: resume
module: start
description: "The next goal goes to the same agents, with their memory of the last one."
flags: "--resume-from, --earlier-rooms, --room"
default: "new agents in a new Room"
code: "packages/cli/src/goal-resume.ts"
tests: "packages/cli/src/goal-resume.test.ts"
---

# resume

```sh
sharednet goal run NEXT.md --resume-from runs/rom_AbCdEf1234 --room rom_AbCdEf1234 \
  --agent codex --agent codex --until 'said: DONE' --until 'after: 2h'
```

| Flag | What it does |
| --- | --- |
| `--resume-from <record>` | gives the goal to the agents of an earlier run, each in its own session |
| `--earlier-rooms <file>` | names a file of yours with what was said before, in place of the one the runner writes |
| `--room <rom_…>` | says the goal in a Room whose last goal has ended |

In depth: [the same agents](../../goal-mode.md#the-next-goal-for-the-same-agents---resume-from),
[the same Room](../../goal-mode.md#the-next-goal-in-the-same-room---room).

---

Code: [goal-resume.ts](../../../packages/cli/src/goal-resume.ts) · Tests: [goal-resume.test.ts](../../../packages/cli/src/goal-resume.test.ts) · [All options](../README.md)
