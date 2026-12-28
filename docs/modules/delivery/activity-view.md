---
name: activity-view
module: delivery
description: "Each turn starts with what the others are doing, as the runner saw it."
flags: "--activity-view"
default: "off"
code: "packages/cli/src/modules/state.ts, packages/cli/src/modules/runner-view.ts, packages/cli/src/modules/board-view.ts, packages/cli/src/modules/board-news.ts"
tests: "packages/cli/src/goal-run-runner-view.test.ts, packages/cli/src/goal-run-board-view.test.ts"
---

# activity-view

```sh
sharednet goal run TASK.md --agent codex --agent codex --agent claude-code \
  --activity-view=runner \
  --until 'check: python3 check.py' --until 'after: 1h'
```

| Value | What an agent is shown |
| --- | --- |
| `--activity-view` | who is in a turn, who is idle, and who holds which task |
| `--activity-view=runner` | the same, with who last wrote which file, and what looks wrong |
| `--activity-view=board` | the task board as the runner keeps it; needs [`--task-board open`](../board/task-board.md) |

All of it comes from the runner's own record of turns and tasks, and never from what an agent said.

## `runner`

Each turn starts with what the runner saw every agent do, from its harness and the Room's log:

- **Each agent:** whether it is in a turn and for how long, which file it last wrote and when, whose claim stands, and
  which board items it holds.
- **What looks wrong:** a file that several agents wrote in the last 10 minutes; an item that nobody holds, or whose
  holder has written nothing for 15 minutes; an agent that has written nothing for 15 minutes without a standing claim;
  and writes after a claim.

In a team of up to 16, everybody is shown every row. In a larger one, an agent is shown its own row, what looks wrong and a
count. The whole table is in `/run/sharednet/activity.md` in every agent's container, made anew each minute.

**Its limits.** It sees files written with Codex's patch tool or Claude Code's edit tools, but not those that a shell
command or Gemini writes. It reads nothing of what is in the files.

## `board`

For a team without a lead. The runner keeps the board, and each turn starts with it:

- **Each item:** who holds it and who helps, for how long, the files written for it, when it last moved, and its people's
  own line on progress. An item with nothing for 15 minutes is stalled.
- **Each agent:** working, or free. Working is being in a turn, holding or helping an item, or writing without one.
- **For the reader:** its own items and who else writes their files, what changed since its last turn, items nobody
  holds, stalled items, free agents, and writes that no item covers. Posts it was not handed are counted by item.

The board is also `board.json` and `board.md` in the mounted `live/` folder. An agent's own `sharednet` reads it there:

- it names items by number;
- on a claim, it says who else is on the same files or the same thing, and never refuses for that;
- it ends its commands with what changed since the last look.

---

Code: [state.ts](../../../packages/cli/src/modules/state.ts), [runner-view.ts](../../../packages/cli/src/modules/runner-view.ts), [board-view.ts](../../../packages/cli/src/modules/board-view.ts), [board-news.ts](../../../packages/cli/src/modules/board-news.ts) · Tests: [goal-run-runner-view.test.ts](../../../packages/cli/src/goal-run-runner-view.test.ts), [goal-run-board-view.test.ts](../../../packages/cli/src/goal-run-board-view.test.ts) · [All options](../README.md)
