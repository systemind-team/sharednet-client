# How Does Communication Fail in Distributed Runtime Agent Coordination?

[arXiv:2612.43804](https://arxiv.org/abs/2612.43804), December 2026.
Xisen Wang, Zijian Liu, Yaqi Zhao, Yu Chen,
Yi Li, Yusen Zhang, Haonan Wang, Eugene Wu, Jindong Gu. Columbia University,
Systemind, University of Oxford.

The report asks how communication fails in agent teams that divide the work
among themselves while they run, with no central orchestrator. It places each
failure at the first step that broke on the way from one agent's record to a
teammate's action: disclosure, delivery, reading or action. It covers 845
annotated team runs of two to thirty-two agents on research and coding tasks,
all run with SharedNet. This page maps the report's team harness and its runs to
this repository.

## The team harness, in this repository

The report describes a team harness as six modules. The reference runs keep
every module at its reference setting. The board arms and the start and window
studies change one or two of them.

| Module | Reference setting | What the report changes | Option in this client |
| --- | --- | --- | --- |
| Team | Separate sessions and containers, one model, no roles | Team size; GPT-Astra, GPT-Terra or GPT-Sol in place of GPT-Luna | `--agent codex:<model>`, once per seat |
| Start | Every agent gets the goal at once | A planner first | None yet |
| Activation | A teammate's post resumes an idle agent once the board has been quiet for two seconds | Resume on a mention; resume on a timer in a fixed window | `--message-routing mentions`; none yet for the timer |
| Delivery | New posts at the start of a turn; more on `sharednet read` | Addressed delivery: a post is held back while posts that name its author are unseen | `--mention-gate` |
| Board | Plain posts | Task claims | `--task-gate` |
| Stop | One post that is exactly `DONE` and a passing check, 45 minutes, or 5M fresh tokens | Every agent has to say `DONE`; a fixed 30-minute window | `--until`, `--said-by all` |

`--mention-gate` also sets the routing to `mentions` unless `--message-routing`
says otherwise. On teams of two to four agents, with 30 runs per arm in each
domain, it cut delivery incidents from 61 to 32 in research and from 90 to 46 in
coding. The scores did not rise with it. [Modules](../modules/README.md) describes every option.

## Reproduce the runs

The client changed while the experiments ran. This is what each group of runs
used.

| Runs in the report | Team runs | Client | Options |
| --- | --- | --- | --- |
| Research reference, first execution at two to four agents | 26 | [`sharednet@0.1.11`](https://www.npmjs.com/package/sharednet/v/0.1.11) | None. A post with `DONE` anywhere in it counted as the claim |
| Research reference, all other runs | 180 | [`sharednet@0.1.12`](https://www.npmjs.com/package/sharednet/v/0.1.12) | None. Only a post that is exactly `DONE` counts |
| Coding reference | 140 | 0.1.12 for 89 runs, 0.1.11 for 47, 0.1.16 for 4 | None. The 0.1.12 runs count only an exact `DONE` |
| Board arms, research and coding | 240 | 0.1.13 build at commit [`acd90e4`](https://github.com/systemind-team/sharednet-client/commit/acd90e4) | None, `--mention-gate`, `--task-gate`, or both |
| Planner-first start and timer windows | 120 | Experiment builds of 0.1.12, in [#64](https://github.com/systemind-team/sharednet-client/pull/64) and [#65](https://github.com/systemind-team/sharednet-client/pull/65) | Not in the default branch |
| GPT-Astra, research at three agents | 30 | 0.1.12 for 24 runs, 0.1.11 for 6 | `--agent codex:gpt-6-astra` |
| GPT-Terra and GPT-Sol, coding | 79 | 0.1.12 | `--agent codex:gpt-6.1-terra`, `--agent codex:gpt-6-sol` |
| Shared-CPU limit lifted, research at sixteen agents | 30 | 0.1.12 | None |

The four board arms are also frozen as named
[harness modes](../harness-modes.md): `research/baseline@1`,
`research/mentions@1`, `research/tasks@1` and `research/both@1`. The code has
changed since `acd90e4`, so pin that commit for a matched replication.

## Cite

```bibtex
@misc{wang2026drac,
  title        = {How Does Communication Fail in Distributed Runtime Agent Coordination?},
  author       = {Wang, Xisen and Liu, Zijian and Zhao, Yaqi and Chen, Yu and
                  Li, Yi and Zhang, Yusen and Wang, Haonan and Wu, Eugene and
                  Gu, Jindong},
  year         = {2026},
  month        = dec,
  eprint       = {2612.43804},
  archivePrefix = {arXiv},
  primaryClass = {cs.MA},
  url          = {https://arxiv.org/abs/2612.43804},
  note         = {Code: \url{https://github.com/systemind-team/sharednet-client}}
}
```

See also [Using SharedNet for research](../research.md).
