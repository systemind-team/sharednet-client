---
name: agents
module: team
description: "Who is on the team, with which model, and how hard it thinks."
flags: "--agent, --seats, --reasoning-effort, --claude-effort, --context-window, --compact-at"
default: "the agents you name, as guests of the Room"
code: "packages/cli/src/goal-run.ts"
tests: "packages/cli/src/goal-run.test.ts, packages/cli/src/goal-run-seats.test.ts"
---

# agents

Give `--agent` once per member. Harnesses and models can be mixed.

```sh
sharednet goal run TASK.md \
  --agent codex:gpt-6-luna=lead --agent codex:gpt-6-luna --agent claude-code --agent gemini \
  --until 'check: python3 check.py' --until 'after: 1h'
```

| Flag | What it sets |
| --- | --- |
| `--agent <harness>[:<model>][=<name>]` | `codex`, `claude-code` or `gemini`, its model, and its name in the Room. Left out, names are `codex-1`, `codex-2` and so on. |
| `--reasoning-effort <level>` | how hard the Codex agents' model reasons, from `none` to `max` |
| `--claude-effort <level>` | the same for the Claude Code agents, from `low` to `max` |
| `--context-window <tokens>`, `--compact-at <tokens>` | what Codex should know of a model it does not know |
| `--seats own` | each agent is a seat of your account, kept to this Room, in place of a guest |

`episode.json` records all of them. More on each in the [Goal mode guide](../../goal-mode.md#quick-start).

---

Code: [goal-run.ts](../../../packages/cli/src/goal-run.ts) · Tests: [goal-run.test.ts](../../../packages/cli/src/goal-run.test.ts), [goal-run-seats.test.ts](../../../packages/cli/src/goal-run-seats.test.ts) · [All options](../README.md)
