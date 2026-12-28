---
name: agensh
description: "In the style of Agensh: a fixed team of peers that claim work and merge it all the time."
flags: "--workspaces, --merge-on, --merge-check, --task-board, --message-routing, --loop, --rest"
good_for: "a large program that splits into parts"
tried: "a tool with six commands; four GPT-6 Luna; one run, which passed the check in five minutes"
by: "systemind-team"
---

# In the style of Agensh

[Agensh](https://github.com/microsoft/Agensh) ([paper](https://arxiv.org/abs/2609.26781)) is a team of a fixed size without a
lead. Its workers claim parts of the work on a shared board, message each other, and merge into one main branch as they
go. The same way of working is a set of flags here:

```sh
sharednet goal run TASK.md \
  --agent codex --agent codex --agent codex --agent codex \
  --workspaces own --merge-on commit --merge-check 'python3 -m pytest -q' \
  --task-board open \
  --message-routing mentions \
  --loop self --rest 30s \
  --until 'check: python3 check.py' --until 'said: DONE' --until 'after: 3h'
```

| In Agensh | Here | Module |
| --- | --- | --- |
| Each worker has a clone, and merges into main on a Git server | `--workspaces own --merge-on commit` | [Workspace](../modules/workspace/own.md) |
| A shared board with claims and findings | `--task-board open` | [Board](../modules/board/task-board.md) |
| Messages that wake whom they name | `--message-routing mentions` | [Activation](../modules/activation/message-routing.md) |
| A worker that has gone idle is nudged | `--loop self --rest 30s` | [Activation](../modules/activation/loop.md) |
| Main has to keep passing | `--merge-check '<command>'` | [Workspace](../modules/workspace/own.md) |
| Testers of their own | `--probe '<your tests>'` comes closest: it reports, but no agent writes new tests | [Team](../modules/team/probe.md) |

**What differs.** Agensh runs its own Git and chat servers, and its board searches notes. Here the Room is both, and
the runner merges. This is our reading of their design, not their code, and we have not compared the two on a benchmark.

**What we saw.** Four GPT-6 Luna built a small command-line tool with six commands. The run passed its check after five
minutes. Its `--merge-check` was `python3 -m compileall -q .`, which is quicker than the tests.

**What did not help:** `--rest 2m` on a task this small. The team was not done after twelve minutes. Three agents also put the
same part on the board under three titles, so agree on the names of the parts first.

Repeat `--agent` for a larger team, and add `--active-turns 8` if your machine cannot run every turn at once.
