---
name: task-gate
module: board
description: "An agent has to claim a task before it can work."
flags: "--task-gate"
default: "off"
code: "packages/cli/src/task-guard.ts, packages/cli/src/board-controls.ts"
tests: "packages/cli/src/task-guard.test.ts, packages/cli/src/board-controls.test.ts"
---

# task-gate

```sh
sharednet goal run TASK.md --agent codex --agent codex --task-gate \
  --until 'check: python3 check.py' --until 'after: 1h'
```

Until an agent holds a task, its shell refuses commands other than SharedNet's own. Claims and completions wake nobody.

**Codex only for now.** Claude Code agents are locked out: the guard sees Claude Code's own wrapper instead of the command, and
refuses the claim itself.

Step by step: [task claims and the mention gate](../../task-mention-gates.md).

---

Code: [task-guard.ts](../../../packages/cli/src/task-guard.ts), [board-controls.ts](../../../packages/cli/src/board-controls.ts) · Tests: [task-guard.test.ts](../../../packages/cli/src/task-guard.test.ts), [board-controls.test.ts](../../../packages/cli/src/board-controls.test.ts) · [All options](../README.md)
