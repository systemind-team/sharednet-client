---
name: disallow-tools
module: activation
description: "Keeps named tools from the Claude Code agents."
flags: "--disallow-tools"
default: "every tool of the harness"
code: "packages/cli/src/goal-run.ts"
tests: "packages/cli/src/cli.test.ts"
---

# disallow-tools

```sh
sharednet goal run TASK.md --agent codex --agent claude-code \
  --disallow-tools ScheduleWakeup,CronCreate --until 'said: DONE' --until 'after: 1h'
```

It was added for `ScheduleWakeup`. An agent that schedules its own wake stays inside its turn until then, and the runner
cannot wake an agent that is in a turn. A teammate's `@name` then waits until the sleep ends.

Codex has no such list, so a run without a Claude Code agent refuses the flag. **In the record:** `disallowed_tools`.

---

Code: [goal-run.ts](../../../packages/cli/src/goal-run.ts) · Tests: [cli.test.ts](../../../packages/cli/src/cli.test.ts) · [All options](../README.md)
