---
name: presets
module: core
description: "Frozen combinations with a name, for studies that others should be able to repeat."
flags: "--harness-mode"
default: "none"
code: "packages/cli/src/harness-modes.ts"
tests: "packages/cli/src/harness-modes.test.ts"
---

# presets

```sh
sharednet goal run TASK.md --harness-mode research/both@1 \
  --agent codex:gpt-6-luna --agent codex:gpt-6-luna \
  --until 'check: python3 check.py' --until 'after: 1h'
```

| Preset | What it changes |
| --- | --- |
| `research/baseline@1` | nothing |
| `research/routing-only@1` | Activation: routing `mentions` |
| `research/receipt-only@1` | Delivery: the mention gate, with routing `broadcast` |
| `research/mentions@1` | Activation and Delivery |
| `research/tasks@1` | Board: the task gate |
| `research/both@1` | Activation, Delivery and Board |
| `research/single@1` | Team: one agent |

A published preset never changes: another behaviour gets a new version. It cannot be combined with the options it fixes, or with
the newer module options. All modes: [frozen harness modes](../../harness-modes.md).

---

Code: [harness-modes.ts](../../../packages/cli/src/harness-modes.ts) · Tests: [harness-modes.test.ts](../../../packages/cli/src/harness-modes.test.ts) · [All options](../README.md)
