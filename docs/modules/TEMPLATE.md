---
name: my-option
module: delivery
description: "One line: what is different for the team when this is on."
flags: "--my-option"
default: "what happens without it"
code: "packages/cli/src/modules/my-option.ts"
tests: "packages/cli/src/modules/my-option.test.ts"
since: "the first version that has it"
---

# my-option

What it does, in two or three sentences. When a team needs it.

```sh
sharednet goal run TASK.md --agent codex --agent codex \
  --my-option \
  --until 'check: python3 check.py' --until 'after: 1h'
```

What each value means, and what the agents are told.

**In the record:** which file shows what it did.

**Goes with:** what it combines with, and what refuses it.

---

Code: a link to the file · Tests: a link to its tests · [All options](README.md)
