---
name: roster
module: team
description: "Every agent knows which model its teammates run."
flags: "--roster"
default: "names only"
code: "packages/cli/src/modules/team.ts"
tests: "packages/cli/src/goal-run.test.ts, packages/cli/src/goal-run-runner-view.test.ts"
---

# roster

`--roster models` names every teammate with its model, in the opening prompt ("The others: codex-2 (gpt-6-astra), …") and
in the runner's view. With names only, an agent cannot tell a stronger teammate from a weaker one.

```sh
sharednet goal run TASK.md --agent codex --agent codex --agent claude-code \
  --roster models \
  --until 'check: python3 check.py' --until 'after: 1h'
```

---

Code: [team.ts](../../../packages/cli/src/modules/team.ts) · Tests: [goal-run.test.ts](../../../packages/cli/src/goal-run.test.ts), [goal-run-runner-view.test.ts](../../../packages/cli/src/goal-run-runner-view.test.ts) · [All options](../README.md)
