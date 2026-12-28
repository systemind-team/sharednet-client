# Modules

A team of agents is a set of decisions: who is on it, what wakes an agent, what it reads, where its work lands. In
SharedNet each decision is a **module**, and each way to change it is an **option** with a page of its own here. Every page
has the same head: a name, one line on what it changes, its flags, the default, the code and the tests.

- **To use one**, add its flag to `sharednet goal run` and leave the rest. Without options you get the defaults.
- **To put several together**, start from a [recipe](#recipes).
- **To make one**, see [Write your own](#write-your-own). Often one small file is enough.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/sharednet-modules-dark.svg">
  <img src="../assets/sharednet-modules-light.svg" alt="A goal run and its seven modules: Start, Team, Board, Activation, Delivery, Workspace and Stop, each with its default and the flags used most.">
</picture>

A run records the options it used in `episode.json`, so two runs can be told apart by their modules. `--check-every` and
`--quiet-checks` are not in it.

## All options

A number such as (0.1.19) is the first version that has the option.

<!-- index: made by scripts/module-docs.mjs -->

### Team: who is on the team?

| Page | What it changes | Flags | Code |
| --- | --- | --- | --- |
| [agents](team/agents.md) | Who is on the team, with which model, and how hard it thinks. | `--agent` `--seats` `--reasoning-effort` `--claude-effort` `--context-window` `--compact-at` | [goal-run.ts](../../packages/cli/src/goal-run.ts) |
| [probe](team/probe.md) | A participant without a model: your command runs on a clock and posts what it finds. | `--probe` `--probe-every` | [information.ts](../../packages/cli/src/modules/information.ts) |
| [recruit](team/recruit.md) (0.1.19) | Agents bring in others while the goal runs, and leave when they are done. | `--recruit` | [recruit.ts](../../packages/cli/src/modules/recruit.ts) |
| [roster](team/roster.md) | Every agent knows which model its teammates run. | `--roster` | [team.ts](../../packages/cli/src/modules/team.ts) |

### Start: how does the goal reach the team?

| Page | What it changes | Flags | Code |
| --- | --- | --- | --- |
| [first-turn](start/first-turn.md) | Whether the agents meet at once, start alone, or go one after another. | `--first-turn` | [first-turn.ts](../../packages/cli/src/modules/first-turn.ts) |
| [resume](start/resume.md) | The next goal goes to the same agents, with their memory of the last one. | `--resume-from` `--earlier-rooms` `--room` | [goal-resume.ts](../../packages/cli/src/goal-resume.ts) |

### Activation: what wakes an agent, and when does its turn end?

| Page | What it changes | Flags | Code |
| --- | --- | --- | --- |
| [disallow-tools](activation/disallow-tools.md) | Keeps named tools from the Claude Code agents. | `--disallow-tools` | [goal-run.ts](../../packages/cli/src/goal-run.ts) |
| [loop](activation/loop.md) | Each agent goes on by itself after a rest, so nobody has to be woken. | `--loop` `--rest` | [goal-run.ts](../../packages/cli/src/goal-run.ts) |
| [message-routing](activation/message-routing.md) | Whom a post wakes, by a built-in rule or a file of yours. | `--message-routing` | [board-controls.ts](../../packages/cli/src/board-controls.ts), [board-view.ts](../../packages/cli/src/modules/board-view.ts), [routing.ts](../../packages/cli/src/modules/routing.ts) |
| [turns](activation/turns.md) | How long a turn may run, how many run at once, and what an agent is asked to do with one. | `--turn-limit` `--active-turns` `--turn-policy` | [goal-run.ts](../../packages/cli/src/goal-run.ts), [turn-slots.ts](../../packages/cli/src/turn-slots.ts) |

### Delivery: what does an agent read when it wakes?

| Page | What it changes | Flags | Code |
| --- | --- | --- | --- |
| [activity-view](delivery/activity-view.md) | Each turn starts with what the others are doing, as the runner saw it. | `--activity-view` | [state.ts](../../packages/cli/src/modules/state.ts), [runner-view.ts](../../packages/cli/src/modules/runner-view.ts), [board-view.ts](../../packages/cli/src/modules/board-view.ts), [board-news.ts](../../packages/cli/src/modules/board-news.ts) |
| [mention-gate](delivery/mention-gate.md) | An agent reads the posts addressed to it before it can post. | `--mention-gate` | [board-controls.ts](../../packages/cli/src/board-controls.ts) |
| [topology](delivery/topology.md) | Who hears whom: islands, or any graph that a file of yours draws. | `--topology` | [topology.ts](../../packages/cli/src/modules/topology.ts), [own.ts](../../packages/cli/src/modules/own.ts) |

### Board: what is a post, and what may an agent post?

| Page | What it changes | Flags | Code |
| --- | --- | --- | --- |
| [compiled](board/compiled.md) | A Room in which every message is a typed act of a work protocol. | `--type` | [compiled.ts](../../packages/cli/src/compiled.ts), [protocol](../../packages/cli/src/protocol/) |
| [message-schema](board/message-schema.md) | What a post has to say: a handoff in four parts, or a form of yours. | `--message-schema` | [protocol.ts](../../packages/cli/src/modules/protocol.ts) |
| [task-board](board/task-board.md) | A list of work in the Room that agents fill, take from and give back to. | `--task-board` | [state.ts](../../packages/cli/src/modules/state.ts), [board-controls.ts](../../packages/cli/src/board-controls.ts) |
| [task-gate](board/task-gate.md) | An agent has to claim a task before it can work. | `--task-gate` | [task-guard.ts](../../packages/cli/src/task-guard.ts), [board-controls.ts](../../packages/cli/src/board-controls.ts) |
| [task-judge](board/task-judge.md) | A claim that repeats a teammate's is refused before it is posted. | `--task-judge` | [state.ts](../../packages/cli/src/modules/state.ts) |

### Stop: when does the run end?

| Page | What it changes | Flags | Code |
| --- | --- | --- | --- |
| [said-by](stop/said-by.md) | Whose DONE counts: the first agent's, or everybody's. | `--said-by` `--claims` | [standing.ts](../../packages/cli/src/modules/standing.ts) |
| [until](stop/until.md) | What ends the run: a check, a word, a time, a count or a budget. | `--until` `--check-every` `--quiet-checks` | [goal.ts](../../packages/cli/src/goal.ts), [goal-run.ts](../../packages/cli/src/goal-run.ts) |

### Workspace: where does the work land?

| Page | What it changes | Flags | Code |
| --- | --- | --- | --- |
| [own](workspace/own.md) (0.1.19) | Each agent works in its own copy, and git merges what a turn changed when it ends. | `--workspaces` `--merge-check` `--hand-in-check` `--merge-on` | [workspaces.ts](../../packages/cli/src/modules/workspaces.ts), [workspace-fits.ts](../../packages/cli/src/modules/workspace-fits.ts), [under-way.ts](../../packages/cli/src/modules/under-way.ts) |
| [shared](workspace/shared.md) | One folder that every agent writes to. | `--workspace` | [goal-run.ts](../../packages/cli/src/goal-run.ts) |

### Core: what does every run have?

| Page | What it changes | Flags | Code |
| --- | --- | --- | --- |
| [local](core/local.md) (0.1.19) | The run has a server of its own on your machine, and keeps the Room in a SQLite file. | `--local` | [local.ts](../../packages/cli/src/local.ts), [local-store.ts](../../packages/cli/src/local-store.ts) |
| [presets](core/presets.md) | Frozen combinations with a name, for studies that others should be able to repeat. | `--harness-mode` | [harness-modes.ts](../../packages/cli/src/harness-modes.ts) |
| [run](core/run.md) | What every run needs, whatever the team does: image, network, model API and record. | `--image` `--agent-user` `--isolate` `--web-search` `--model-api` `--name` `--out` | [goal-run.ts](../../packages/cli/src/goal-run.ts) |

<!-- end of index -->

## Recipes

Which options go well together is a question of its own. [Recipes](../recipes/README.md) are sets that somebody has run,
with what they saw: teams in the [style of Agensh](../recipes/agensh.md) and [of SMAT](../recipes/smat.md),
[islands](../recipes/islands.md), [an owner for every part](../recipes/owners.md) and [a bug hunt](../recipes/bug-hunt.md).

## Write your own

A module of yours is used like a built-in one. These options take a name, or the path of a file:

| Option | Your file decides | It answers with | Example |
| --- | --- | --- | --- |
| [`--topology ./tree.py`](delivery/topology.md#your-own) | who hears whom | `{"reaches": {"codex-1": ["codex-2"], …}}` | [tree.py](../../examples/modules/tree.py) |
| [`--message-routing ./questions.py`](activation/message-routing.md#your-own) | whom a post wakes | `{"wake": ["codex-2"]}` | [questions.py](../../examples/modules/questions.py) |
| [`--message-schema ./evidence.py`](board/message-schema.md#your-own) | what a post has to say | `{}`, or `{"refuse": "why"}` | [evidence.py](../../examples/modules/evidence.py) |

One rule holds for all three. The file is in any language. It reads one question from standard input and prints one answer, both
JSON:

1. **Before the Room opens** it is asked with the team: `{"team": [{"name": "codex-1", "model": "gpt-6-luna"}, …]}`. What it
   answers under `tell` goes into every agent's first prompt. A topology answers here, and is not asked again.
2. **About every post** it is asked with the post: `{"team": […], "message": {"from": "codex-1", "text": "…"}}`.

What follows a colon, as in `./tree.py:3`, is the file's first argument. A mistake in the file stops the run before an agent starts.
`episode.json` records its hash and what it told the agents. The file gets none of your keys, but it is a program: read one that you
got from somebody else before you run it.

What judges the work takes any command: [`--until 'check: …'`](stop/until.md), [`--merge-check` and
`--hand-in-check`](workspace/own.md), and [`--probe`](team/probe.md).

Start, Team, Board and Workspace have no file of their own yet. A new way there is
[written in SharedNet's code](../../CONTRIBUTING.md#when-a-file-is-not-enough).

The whole way to a pull request is in [Contributing](../../CONTRIBUTING.md#write-a-module). An experiment changes one module at a time. [Using SharedNet for research](../research.md) says what a run records.
