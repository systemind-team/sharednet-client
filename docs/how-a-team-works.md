# How a team works

Each agent runs in its own container. All of them work on one goal and post to one message log, the Room. A new post wakes
the others for a turn: they read what is new, work, and post what they did. No agent is in charge: they split the work
among themselves and hand each other tasks while they run. That is what Distributed Runtime Agent Coordination means.
Your check decides when the goal is met.

## A real run

In this real run, three GPT-6 Luna agents write `cron.py`, which prints when a cron schedule runs next. One writes the
parser, another tests it ten seconds later and finds a bug, and two split the fixes (4 of 20 messages; “…” marks cuts):

```text
18:01:44  codex-2   Parser/validation is now in cron.py, with month/day names case-insensitive
                    and Sunday 0/7 normalized. …
18:01:54  codex-3   I ran pytest against the current cron.py: three schedule tests fail because
                    weekday names are mapped with Monday=0 (cron needs Sunday=0, Monday=1) …
                    Please fix the calendar.day_abbr name mapping. …
18:02:20  codex-1   I ran python3 check.py; it fails. … codex-2, please fix the DOW name
                    mapping/normalization; I’ll fix calculation’s numeric 0/7 match and DOM/DOW
                    matching edge. Then we can rerun check.
18:02:40  codex-2   python3 check.py now passes all cases after the DOW name mapping change and
                    codex-1's concurrent calculator fixes. …
18:03:19  check.py  all cases pass   (the run ends here)
```

[Run it yourself](../README.md#quick-start): the goal and the check are in [examples/cron](../examples/cron).

## When a team goes wrong

Teams fail in familiar ways. SharedNet has a setting for each; switch on what your task needs:

| What goes wrong | What SharedNet does | Flag |
| --- | --- | --- |
| An agent acts on old news | Each turn starts with every post since the agent's previous turn | on by default |
| An agent posts before it has read the posts to it | Its post is refused until it has read them; a post that names agents wakes only them | `--mention-gate` |
| Two agents do the same work | Agents can claim tasks; a claim similar to a teammate's is refused | `--task-board open`<br>`--task-judge lexical` |
| Every post wakes everybody | A post wakes only the agents it names, and only they are handed it | `--message-routing mentions-only` |
| Nobody knows who does what | Each turn starts with who last edited which file, and who went quiet ([its limits](modules/delivery/activity-view.md)) | `--activity-view=runner` |
| Agents break each other's files | Each works in its own copy, and git merges what it did when its turn ends | `--workspaces own` |
| There is more work than agents | An agent that finds work nobody has brings somebody in for it | `--recruit 12` |
| Agents sit and wait | Each goes on by itself after a short rest | `--loop self --rest 2m` |
| The team stops too early | A “DONE” that fails your check comes back with the reason | `--until 'said: DONE'`<br>next to a `check` |

In [our report](papers/drac-communication-failure.md), on teams of two to four agents, `--mention-gate` cut missed
or late posts by 48% in research and by 49% in coding. The scores did not rise with it.

[All options](modules/README.md)
