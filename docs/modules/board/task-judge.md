---
name: task-judge
module: board
description: "A claim that repeats a teammate's is refused before it is posted."
flags: "--task-judge"
default: "off"
code: "packages/cli/src/modules/state.ts"
tests: "packages/cli/src/modules/modules.test.ts"
---

# task-judge

```sh
sharednet goal run TASK.md --agent codex --agent codex --agent claude-code \
  --task-board open --task-judge lexical \
  --until 'check: python3 check.py' --until 'after: 1h'
```

`lexical` compares the title of a claim with the tasks that others hold. If it is close to one, the claim is refused with
that task and its owner. The agent takes other work, or claims again with `--distinct "<how yours differs>"`.

Closeness is the share of the shorter title's content words that the other has too, from 0.6 on.

---

Code: [state.ts](../../../packages/cli/src/modules/state.ts) · Tests: [modules.test.ts](../../../packages/cli/src/modules/modules.test.ts) · [All options](../README.md)
