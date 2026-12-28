---
name: said-by
module: stop
description: "Whose DONE counts: the first agent's, or everybody's."
flags: "--said-by, --claims"
default: "any: the first claim ends the run"
code: "packages/cli/src/modules/standing.ts"
tests: "packages/cli/src/goal-run-standing.test.ts"
---

# said-by

```sh
sharednet goal run TASK.md --agent codex --agent codex --agent codex \
  --said-by all --until 'said: DONE' --until 'after: 2h'
```

With `--said-by all` the run ends when every agent has said it and stands by it. `--claims` sets what standing by it means:

- **`standing`**, the default: a claim stands until its agent takes it back (`NOT DONE`). While it stands the agent rests, and
  only a post that names it wakes it. The run ends when every claim stands and no turn is running.
- **`literal`**: a claim stands until its agent says anything else.

Under `standing`, without `--loop self`, the runner looks every 30 seconds whether everybody rests while a claim is
missing. It then wakes only the agents whose claim it is.

A team that never agrees needs a hard end, so add `after` or `budget`. **In the record:** `claims.ndjson`. In depth:
[end conditions](../../goal-mode.md#end-conditions---until).

Not yet: a verifier that decides.

---

Code: [standing.ts](../../../packages/cli/src/modules/standing.ts) · Tests: [goal-run-standing.test.ts](../../../packages/cli/src/goal-run-standing.test.ts) · [All options](../README.md)
