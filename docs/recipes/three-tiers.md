---
name: three-tiers
description: "One way of working in three tiers: fast, best and saving differ in who is on the team and when it stops."
flags: "--agent, --until, --said-by, --topology, --workspaces, --merge-on, --merge-check, --hand-in-check, --task-board, --task-judge"
good_for: "choosing a team by time, by quality or by cost"
tried: "SWE-sweep, 64 agents: saving on four repositories and fast on one, one run each; best not run"
by: "systemind-team"
---

# Three tiers: fast, best, saving

A tier is a team and a way to stop. The rest is the same in all of them: every agent has its own copy of the repository, and only work
that passes the tests goes into the shared folder.

```sh
team() { printf -- "--agent $2 %.0s" $(seq "$1"); }   # team 3 codex: three of that agent
tier() {
  sharednet goal run TASK.md "$@" \
    --workspaces own --merge-on commit \
    --merge-check 'python3 -m pytest -q tests/unit' --hand-in-check 'python3 -m pytest -q' \
    --loop self --rest 2m --message-routing mentions-only --mention-gate
}

# fast: strong agents only, and the clock ends it
tier $(team 16 codex:gpt-6.3-astra) --task-board open --task-judge lexical --until 'after: 30m'

# saving: seven light agents for each strong one
tier $(team 2 codex:gpt-6.3-astra) $(team 14 codex:gpt-6-luna) \
  --task-board open --task-judge lexical --until 'after: 1h'

# best (our plan, not run yet): strong agents of two makers, in two groups, until all are done
tier $(team 4 codex:gpt-6.3-astra) $(team 4 claude-code:claude-opus-5-5) --topology islands:2 \
  --said-by all --until 'said: DONE' --until 'after: 2h'
```

| Module | Flag | Why |
| --- | --- | --- |
| [Team](../modules/team/agents.md) | `--agent` | saving keeps a strong agent for the hard parts; in best, another maker's model may find what the first one's misses |
| [Stop](../modules/stop/until.md) | `--until`, `--said-by all` | fast and saving end on the clock, and best when nobody has anything left |
| [Board](../modules/board/task-board.md) | `--task-board open --task-judge lexical` | two agents do not take the same part |
| [Delivery](../modules/delivery/topology.md) | `--topology islands:2` | two groups that do not hear each other may look in different places |
| [Workspace](../modules/workspace/own.md) | `--workspaces own`, `--merge-check`, `--hand-in-check` | a light agent's mistake costs its own time, and not the team's |

**What we saw.** Bugs fixed in [SWE-sweep](../scaling.md#swe-sweep-find-and-fix-the-bugs-of-a-repository), with the cost at list price.
Saving was 8 GPT-6.3 Astra and 56 GPT-6 Luna for an hour. Fast was 64 Astra for 20 minutes, and 11 more until all was merged.

| | Hidden bugs | Saving | Fast | Best single agent on the benchmark's site |
| --- | ---: | ---: | ---: | ---: |
| SciPy | 136 | 38 for $190 | 70 for $442 | 9 for $20 |
| pandas | 228 | 47 for $177 | | 46 for $34 |
| SQLGlot | 130 | 25 for $204 | | 9 for $17 |
| V | 239 | 19 for $169 | | 8 for $14 |

- **Each number is one run, and best has none.** The runs had an earlier form of these options: a turn's work went in only at its end,
  and there was no `--hand-in-check`.
- **Saving costs less than fast, and more than one agent.** For each dollar the single agents fixed more, on all four. They are other
  models in another agent program.
- **The light agents did a good part of the work.** On SQLGlot and V the 56 Luna made 6 of the 25 fixes and 9 of the 19, for $21 each
  time. The eight Astra made the others, for $183 and $147.

**What did not help.**

- **Saving on a small repository.** On go-git one Astra, four Luna and three Claude Haiku 5.5 fixed 10 bugs in an hour for about $40.
  Eight GPT-6.2 Sol in one shared folder had 12 to 15 after 30 minutes, for $14 to $16, in four runs.
- **Quick tests alone.** On pandas three of 122 merges broke 150 tests, and the quick check had let them in. The 47 are from after we had
  taken those three out, which `--hand-in-check` now does.

**When it does not fit:** a goal that one agent can finish, or one where only the cost of each bug counts. Start with one agent there.

`--workspaces own` comes with 0.1.19. It needs Docker on Linux; Docker Desktop cannot make the copies.
