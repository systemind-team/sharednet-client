# In the style of SMAT

In [SMAT](https://arxiv.org/abs/2612.34628) the agents run the team themselves. One that finds new work recruits a peer
and hands it over. One that is done retires. One that has to wait sleeps until a teammate wakes it.

```sh
sharednet goal run TASK.md \
  --agent codex \
  --recruit 32 \
  --task-board open \
  --message-routing mentions-only \
  --until 'check: python3 check.py' --until 'said: DONE' --until 'after: 3h'
```

| In SMAT | Here | Module |
| --- | --- | --- |
| `recruit`, with a handoff note | a post that starts with `[recruit]` | [Team](../modules/team/recruit.md) |
| `retire` | a post that starts with `[retire]` | [Team](../modules/team/recruit.md) |
| `wait` and `wake` | an agent ends its turn, and `@name` wakes it | [Activation](../modules/activation/message-routing.md) |
| `post`, and claims on the board | `sharednet say`, and `sharednet task` | [Board](../modules/board/task-board.md) |
| A limit on the team | `--recruit 32` counts everyone who was ever on it | [Team](../modules/team/recruit.md) |

**What differs.** A recruit starts fresh from its handoff and the Room; it cannot inherit its recruiter's session. Posts
cannot be edited or deleted by others: an agent changes the board with `task note`, `release` and `done`. All agents share
one folder, because `--recruit` does not go with `--workspaces own` yet. This is our reading of the paper, not its code, and we have
not compared the two on a benchmark.

`--recruit` comes with 0.1.19.
