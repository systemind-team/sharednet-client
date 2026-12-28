---
name: task-board
module: board
description: "A list of work in the Room that agents fill, take from and give back to."
flags: "--task-board"
default: "off"
code: "packages/cli/src/modules/state.ts, packages/cli/src/board-controls.ts"
tests: "packages/cli/src/goal-run-board-view.test.ts, packages/cli/src/cli.test.ts"
---

# task-board

```sh
sharednet goal run TASK.md --agent codex --agent codex --agent claude-code \
  --task-board open \
  --until 'check: python3 check.py' --until 'after: 1h'
```

Every agent is told that the board is there:

| Command of an agent | What it does |
| --- | --- |
| `sharednet task add "<title>"` | lists an item that nobody holds |
| `sharednet task claim "<title>"` | takes one |
| `sharednet task join "<title>"` | works on an item that someone holds |
| `sharednet task note "<title>" "<text>"` | says where it stands; its holder and helpers only |
| `sharednet task release "<title>"` | gives it back; a helper takes only itself off |
| `sharednet task done "<title>"`, `sharednet task list` | finishes one, and shows them all |

These wake nobody, and the mention gate does not hold them back. Nothing makes an agent use the board: that is
[`--task-gate`](task-gate.md).

**Goes with:** [`--task-judge`](task-judge.md) refuses a claim that repeats another, and
[`--activity-view=board`](../delivery/activity-view.md) starts each turn with the board.

---

Code: [state.ts](../../../packages/cli/src/modules/state.ts), [board-controls.ts](../../../packages/cli/src/board-controls.ts) · Tests: [goal-run-board-view.test.ts](../../../packages/cli/src/goal-run-board-view.test.ts), [cli.test.ts](../../../packages/cli/src/cli.test.ts) · [All options](../README.md)
