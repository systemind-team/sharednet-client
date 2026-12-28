---
name: islands
description: "Two groups explore apart, each agent in its own copy, with a fixed form for handoffs."
flags: "--topology, --workspaces, --message-schema, --loop, --rest"
good_for: "a goal with more than one good way to it"
tried: "a tool with six commands; four GPT-6 Luna; two runs, which passed the check in four and six minutes"
by: "systemind-team"
---

# Two islands, own copies, clear handoffs

Who hears whom, where work lands, and what a handoff says, all changed at once.

```sh
sharednet goal run TASK.md \
  --agent codex --agent codex --agent codex --agent codex \
  --topology islands:2 \
  --workspaces own \
  --message-schema sbar \
  --loop self --rest 30s \
  --until 'check: python3 check.py' --until 'said: DONE' --until 'after: 1h'
```

| Module | Flag | What changes for the team |
| --- | --- | --- |
| [Delivery](../modules/delivery/topology.md) | `--topology islands:2` | two pairs explore apart; a post crosses over with `@name` or `[share]` |
| [Workspace](../modules/workspace/own.md) | `--workspaces own` | each agent has its own copy, and git merges a turn when it ends |
| [Board](../modules/board/message-schema.md) | `--message-schema sbar` | a post to a teammate says the situation, the background, an assessment and a request |
| [Activation](../modules/activation/loop.md) | `--loop self --rest 30s` | an agent goes on by itself after a short rest |

**What we saw.** Four GPT-6 Luna built a small command-line tool with six commands. Two runs passed the check, after four and
six minutes. The task is small: it shows how the team works, and not how it compares with one agent.

**What did not help:** the same command without the loop. On islands fewer posts reach an agent, so fewer wake it. After two
minutes two agents had said which parts they would take, and had ended their turns. Nobody posted again, and the run ended at
its limit of twelve minutes. The two islands also wrote one command twice, so say in the goal who starts with what.

**When it helps:** the goal has more than one good way to it, and you do not want everybody on the first one.

**Make it yours:** give [a program of your own](../modules/delivery/topology.md#your-own) in place of `islands:2`, or add
`--merge-check 'python3 -m pytest -q'` so that nothing goes in that breaks the tests. The folder has to be a git
repository with a commit.
