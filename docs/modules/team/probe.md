---
name: probe
module: team
description: "A participant without a model: your command runs on a clock and posts what it finds."
flags: "--probe, --probe-every"
default: "no probe"
code: "packages/cli/src/modules/information.ts"
tests: "packages/cli/src/modules/modules.test.ts, packages/cli/src/goal-run-workspaces.test.ts"
---

# probe

The runner runs your command every few minutes on the shared workspace, in the checks' container. What it prints goes to
everybody as a `[probe]` line. If it prints nothing, nothing is posted.

```sh
sharednet goal run TASK.md --agent codex --agent codex --agent claude-code \
  --probe 'python3 coverage.py' --probe-every 5m \
  --until 'check: python3 check.py' --until 'after: 1h'
```

A probe informs and does not judge. It could count how much is covered, or compare the program with a reference. To end
the run on a result, use [`--until 'check: …'`](../stop/until.md).

**In the record:** `probe.ndjson` has every run of it.

---

Code: [information.ts](../../../packages/cli/src/modules/information.ts) · Tests: [modules.test.ts](../../../packages/cli/src/modules/modules.test.ts), [goal-run-workspaces.test.ts](../../../packages/cli/src/goal-run-workspaces.test.ts) · [All options](../README.md)
