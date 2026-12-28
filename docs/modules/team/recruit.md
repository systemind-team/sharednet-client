---
name: recruit
module: team
description: "Agents bring in others while the goal runs, and leave when they are done."
flags: "--recruit"
default: "nobody joins or leaves"
code: "packages/cli/src/modules/recruit.ts"
tests: "packages/cli/src/goal-run-recruit.test.ts"
since: "0.1.19"
---

# recruit

By default a team has the agents it starts with. With `--recruit 7`, an agent that finds work nobody has can bring
somebody in for it, up to 7 members in all. Those who have left count too, so a team that grows by itself still has a
limit on what it can spend.

```sh
sharednet goal run TASK.md --agent codex:gpt-6-luna --recruit 7 \
  --until 'said: DONE' --until 'after: 15m'
```

- **To bring one in**, an agent posts a message that starts with `[recruit]` and hands the work over. The runner starts
  one more agent on the same harness and model, in the same workspace, with that message as its first task. The new
  agent may bring in others too.
- **To leave**, an agent posts a message that starts with `[retire]` and what it leaves behind. Its container is stopped
  when its turn ends. The last member cannot leave.

These messages start nobody's turn. Each member reads who came and who left at the top of its next prompt. If a request
is refused, only the agent that asked is told why.

**In the record:** `team.ndjson` has every change, and `episode.json` names who brought in whom.

**Goes with:** routing, `--loop self`, the task board, `--probe`. Refused with `--workspaces own`, `--topology`,
`--activity-view`, `--task-gate`, `--said-by`, `--claims`, `--first-turn`, `--resume-from`, `--room`, `--turn-policy` and
a frozen mode.

---

Code: [recruit.ts](../../../packages/cli/src/modules/recruit.ts) · Tests: [goal-run-recruit.test.ts](../../../packages/cli/src/goal-run-recruit.test.ts) · [All options](../README.md)
