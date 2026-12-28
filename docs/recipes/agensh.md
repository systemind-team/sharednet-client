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
  --loop self --rest 2m \
  --until 'check: python3 check.py' --until 'said: DONE' --until 'after: 3h'
```

| In Agensh | Here | Module |
| --- | --- | --- |
| Each worker has a clone, and merges into main on a Git server | `--workspaces own --merge-on commit` | [Workspace](../modules/workspace/own.md) |
| A shared board with claims and findings | `--task-board open` | [Board](../modules/board/task-board.md) |
| Messages that wake whom they name | `--message-routing mentions` | [Activation](../modules/activation/message-routing.md) |
| A worker that has gone idle is nudged | `--loop self --rest 2m` | [Activation](../modules/activation/loop.md) |
| Main has to keep passing | `--merge-check '<command>'` | [Workspace](../modules/workspace/own.md) |
| Testers of their own | `--probe '<your tests>'` comes closest: it reports, but no agent writes new tests | [Team](../modules/team/probe.md) |

**What differs.** Agensh runs its own Git and chat servers, and its board searches notes. Here the Room is both, and
the runner merges. This is our reading of their design, not their code, and we have not compared the two on a benchmark.

Repeat `--agent` for a larger team, and add `--active-turns 8` if your machine cannot run every turn at once.
