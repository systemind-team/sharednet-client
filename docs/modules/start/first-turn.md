---
name: first-turn
module: start
description: "Whether the agents meet at once, start alone, or go one after another."
flags: "--first-turn"
default: "room: everybody gets the goal at once, in the Room"
code: "packages/cli/src/modules/first-turn.ts"
tests: "packages/cli/src/modules/first-turn.test.ts"
---

# first-turn

| `--first-turn` | How the team starts |
| --- | --- |
| `room` | all first turns start at once, in the Room with the others |
| `alone` | each agent has its first turn by itself, and is told of no Room and no others. The Room opens to it when that turn ends. |
| `relay` | the first turns come one after another, each with what those before it left in the workspace. The Room opens when the last one has had its turn. |

```sh
sharednet goal run TASK.md --agent codex --agent codex --agent claude-code \
  --first-turn alone \
  --until 'check: python3 check.py' --until 'after: 1h'
```

An agent that knows others are on the same goal stops sooner than one that is alone with it. A relay finds more than as
many agents who begin together, and takes as long as the turns do one after another.

**In the record:** `first_turn` in `episode.json`. More in the [Goal mode guide](../../goal-mode.md#end-conditions---until).

Not yet: a planner that goes first, and staggered starts.

---

Code: [first-turn.ts](../../../packages/cli/src/modules/first-turn.ts) · Tests: [first-turn.test.ts](../../../packages/cli/src/modules/first-turn.test.ts) · [All options](../README.md)
