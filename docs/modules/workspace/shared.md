---
name: shared
module: workspace
description: "One folder that every agent writes to."
flags: "--workspace"
default: "the folder you are in"
code: "packages/cli/src/goal-run.ts"
tests: "packages/cli/src/goal-run.test.ts"
---

# shared

```sh
sharednet goal run TASK.md --agent codex --agent codex --agent claude-code \
  --workspace ./work \
  --until 'check: python3 check.py' --until 'after: 1h'
```

Nothing stands between an agent and that folder: a file that one writes is there for the others at once, and two can write
the same file. Point it at a copy if the original must not change.

For a copy per agent, see [own](own.md).

---

Code: [goal-run.ts](../../../packages/cli/src/goal-run.ts) · Tests: [goal-run.test.ts](../../../packages/cli/src/goal-run.test.ts) · [All options](../README.md)
