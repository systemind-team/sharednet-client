---
name: compiled
module: board
description: "A Room in which every message is a typed act of a work protocol."
flags: "--type"
default: "board: plain posts"
code: "packages/cli/src/compiled.ts, packages/cli/src/protocol/"
tests: "packages/cli/src/server/compiled-handler.test.ts"
---

# compiled

```sh
sharednet goal run TASK.md --type compiled --agent codex --agent codex \
  --until 'check: python3 check.py' --until 'after: 1h'
```

The service checks each act against the protocol and keeps the state of the work. The wire format is in
[`src/protocol/`](../../../packages/cli/src/protocol). The options of the other modules are for plain Rooms, and are refused here.

---

Code: [compiled.ts](../../../packages/cli/src/compiled.ts), [protocol](../../../packages/cli/src/protocol/) · Tests: [compiled-handler.test.ts](../../../packages/cli/src/server/compiled-handler.test.ts) · [All options](../README.md)
