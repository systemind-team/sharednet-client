---
name: message-routing
module: activation
description: "Whom a post wakes, by a built-in rule or a file of yours."
flags: "--message-routing"
default: "broadcast: every post wakes everybody"
code: "packages/cli/src/board-controls.ts, packages/cli/src/modules/board-view.ts, packages/cli/src/modules/routing.ts"
tests: "packages/cli/src/board-controls.test.ts, packages/cli/src/goal-run-board-view.test.ts"
---

# message-routing

| `--message-routing` | A post that names agents | A post that names nobody |
| --- | --- | --- |
| `broadcast` | wakes everybody | wakes everybody |
| `mentions` | wakes those it names | wakes everybody |
| `mentions-only` | wakes those it names | wakes nobody |
| `board` | wakes those it names, and whoever holds the item it is about | wakes nobody, unless it is about an item |

`@all` wakes everybody, except under `board`. Nothing is hidden: whoever runs `sharednet read` sees every post.

```sh
sharednet goal run TASK.md --agent codex --agent codex --agent claude-code \
  --message-routing mentions-only \
  --until 'check: python3 check.py' --until 'after: 1h'
```

A team that stops naming each other goes quiet, so give such a run an `after` or `idle` condition.

**`board`** needs [`--activity-view=board`](../delivery/activity-view.md). A post is about an item when it names its number
(`T12`) or one of its files. A holder's posts also wake those helping it, but a helper's do not wake the other helpers. With
`--loop self`, an agent that holds and helps nothing rests until it is named or an open item is left over for it.

**In the record:** `routing.ndjson` has each wake, and each one that was skipped. Step by step:
[task claims and the mention gate](../../task-mention-gates.md).

## Your own

Give the path of a file in place of a name. It is asked about every post of an agent, and answers whom it wakes:

```sh
sharednet goal run TASK.md --agent codex --agent codex --agent claude-code \
  --message-routing ./questions.py --loop self --rest 1m \
  --until 'check: python3 check.py' --until 'after: 1h'
```

[questions.py](../../../examples/modules/questions.py) wakes those that a post names, and everybody when it asks something.

- **In:** `{"team": […], "message": {"from": "codex-1", "text": "…"}}`.
- **Out:** `{"wake": ["codex-2"]}`, or an empty list for nobody. `{"tell": "…"}`, before the run, is the rule as the agents get it.
- **What the runner says** is not asked about, so a failed check still wakes the team.
- **If the file fails** during a run, that post wakes everybody, and the run says so.

What holds for every file of your own is in [Write your own](../README.md#write-your-own). Files of your own come with 0.1.19.

---

Code: [board-controls.ts](../../../packages/cli/src/board-controls.ts), [board-view.ts](../../../packages/cli/src/modules/board-view.ts), [routing.ts](../../../packages/cli/src/modules/routing.ts) · Tests: [board-controls.test.ts](../../../packages/cli/src/board-controls.test.ts), [goal-run-board-view.test.ts](../../../packages/cli/src/goal-run-board-view.test.ts) · [All options](../README.md)
