# What a team gets done

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/sharednet-scaling-dark.svg">
    <img src="assets/sharednet-scaling-light.svg" width="400" alt="More agents, more bugs fixed. Bugs fixed in two hours on five SWE-sweep repositories, of 278, by number of agents on the team. GPT-5.6 Luna: 7, 9, 16.5, 20 and 22 with 1, 4, 16, 64 and 128 agents. GPT-6 Astra: 15 with 1 agent and 42 with 4.">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/sharednet-team-vs-alone-dark.svg">
    <img src="assets/sharednet-team-vs-alone-light.svg" width="400" alt="A team beats the best agent working alone. Each run lasted 30 minutes. Hidden tests of Pandoc passed with Gemini 4 Neon: 24.1% by the best of 47 single agents, 28.2% on average by 12 teams of four. With GPT-6 Sol: 15.9% by the best of 3, 23.9% by 4 teams of four. PolyBench with GPT-6 Luna, times as fast as before: 4.5 for the best of 5 single agents, 7.2 on average for 4 teams of ten.">
  </picture>
</p>

Every number behind the two charts of the [README](../README.md): how it was measured, what it cost, and where more
agents did not help.

## How to read it

- **The first chart shows what a larger team delivers.** Every point is one run per repository, except that 16 Luna ran
  twice on JerryScript and the chart has the mean. A small step may be chance, such as 7 to 9 bugs or 20 to 22. The
  benchmark's authors saw [two runs of one set-up](https://swesweep.com/multi-agent/) differ by up to 10 bugs (of 948)
  with five agents, and by up to 19 with one.
- **The second chart shows what working together adds.** The same model did the same task for the same 30 minutes, as
  a team and alone. The green bar is the average team. The grey bar is the best single agent: the best of 47 with
  Gemini 4 Neon, of 5 with GPT-6 Luna, and of only 3 with GPT-6 Sol. The tasks have different scores, so the bars are
  drawn to a scale on which the best single agent is equally high in all three. We have not made that comparison on SWE-sweep.
  The benchmark's authors [have](https://swesweep.com/multi-agent/), with a swarm of their own and mostly on other
  repositories. For every model they tried, five agents in a swarm fixed more bugs than five apart. When five Luna
  agents apart had to use the same two hours, they did as well: they fixed 22 bugs and the swarm 18.5. Ten apart fixed
  26 and a swarm of ten 33, or 51 when it also compacted its context.
- **A larger team costs more**, and the cost grows faster than the result.

## SWE-sweep: find and fix the bugs of a repository

[SWE-sweep](https://arxiv.org/abs/2611.35250) hands the agents a real repository and asks them to find and fix its bugs,
without saying what they are. Hidden tests count the bugs that were fixed. These are five of the benchmark's 100
repositories. In late November 2026 we chose the five on which the single-agent runs published by then had cost the most
in total. They are not a random sample, so the sums are not a benchmark score.

| Team | Nim | go-git | JerryScript | Jest | F# | All five, at 2 h | Cost, all five | Longest run |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| *hidden bugs* | *192* | *23* | *15* | *20* | *28* | *278* | | |
| 1 Luna | 4 | 1 | 2 | 0 | 0 | **7** | $9 | 1.6 h |
| 4 Luna | 4 | 4 | 1 | 0 | 0 | **9** | $62 | 6.9 h |
| 16 Luna | 7 | 5 | 3.5 | 1 | 0 | **16.5** | $245 | 6.0 h |
| 64 Luna | 9 | 5 | 4 | 2 | 0&nbsp;† | **20** | $886 | 2 h |
| 128 Luna | 8 | 6 | 7 | 1 | 0 | **22** | $1,433 | 2 h |
| 1 Astra | 7 | 6 | 0 | 1 | 1 | **15** | $143 | 1 h |
| 4 Astra | 12 | 13 | 8 | 8 | 1 | **42** | $4,565 | 10.9 h |
| 1 Astra + 3 Luna | 10 | 10 | 5 | 4 | 0&nbsp;† | **29** | $373 | 3.5 h |
| 4 Astra + 12 Luna | 11 | 3 | 8 | 0 | 0&nbsp;† | **22** | $1,413 | 3.9 h |
| 4 Astra + 60 Luna | 16 | 7 | 7 | 3 | 1 | **34** | $2,105 | 2 h |
| 8 Astra + 120 Luna | 20 | 7 | 7 | 2 | 0 | **36** | $4,267 | 2 h |

- **The scores are ours.** We graded the runs on our own machines with the benchmark's grader. They are not official
  results.
- **Models.** Luna is `gpt-5.6-luna`, Astra is `gpt-6-astra`, both in Codex at `xhigh` effort.
- **Repositories.** Nim 1.6.0, go-git 5.5.0, JerryScript 2.2.0, Jest 29.0.0 and F# main-20240807.
- **The internet.** Web search was off, and the machine's firewall let through only the model service and SharedNet. On
  28 November about ten runs could also call the connectors of the account they ran on, for just under two hours (closed
  by [#106](https://github.com/systemind-team/sharednet-client/pull/106)). Our logs show calls to SharedNet's only.
- **The clock and the cost.** Teams of 1, 4 and 16 were allowed to go on for longer than two hours. The table counts
  the bugs fixed by minute 120, while the cost is for the five whole runs, with tokens at list price. For 16 Luna on
  JerryScript it is the mean of the two runs. Nine runs were paused and went on later with the same agents, four of them
  within the first two hours. The clock counts running time only.
- **The end of a run.** A run ended early when every agent had said it was done, or when our credits ran out. The
  credits ended seven runs, all past the two hours, four of them of 4 Astra. The single agents were done after 28 to 95
  minutes, while every team of 128 Luna and of 4 Astra was still open when the two hours were up. After one hour these
  two teams already had 18 and 37 bugs. The second hour added 4 and 5.
- **The safety filter.** OpenAI's filter refused turns of Astra on two repositories. On JerryScript it refused one of the
  single agent's two turns, and that agent fixed nothing there. Three of the four-Astra team had dropped out there by
  minute 50, and so had all four Astra of the 4 Astra + 12 Luna team by minute 54. On Nim the four-Astra team lost one
  agent within two hours. Without JerryScript, one and four Astra fixed 15 and 34 bugs (+127%), and one and 128 Luna 5
  and 15 (+200%).
- **The rule about old tests.** Go-git, JerryScript and F# count 0 if a visible test that passed before now fails. For
  Nim and Jest the benchmark has no such check. † marks the three teams that lost one fix on F# to this rule.
- **Mixed teams** fixed more than Luna alone at every size, but fewer than 4 Astra alone: 42 became 22 with 12 Luna
  added, and 34 with 60. They are in the table, not in the chart.
- **The single agents against others.** On 26 December 2026 the [benchmark's site](https://swesweep.com/) listed runs of
  the same two models with an agent program of its own. On these five repositories one Luna fixed 6 bugs there and one
  Astra 20, against 7 and 15 here. Its Astra ran at `max` effort, by the address of the page, and ours at `xhigh`.
- **Not in the table.** The provider's rate limits held back eight runs of 64 Luna, and each was repeated. Four of the
  eight had been graded: 4 bugs on go-git, 4 on JerryScript, 1 on Jest, none on F#. We also stopped five runs of 16
  Astra after 10 to 12 minutes, when we decided to run teams of Astra alone only up to four agents. They had fixed 36
  bugs by then. In 19 more runs of mixed teams Astra had to post first, a start that `goal run` does not have. These
  teams fixed 20 to 28 bugs.
- **More runs on this benchmark:** [Deep Bug Swarm](https://github.com/systemind-team/deep-bug-swarm/tree/main/docs/benchmark),
  which runs on SharedNet, publishes its own on three of these repositories. Twelve GPT-6.2 Astra agents fixed 37 of
  58 bugs in an hour each; one agent fixed 28 and 26 in up to two.

```sh
# once per agent: --agent codex:gpt-5.6-luna
sharednet goal run GOAL.md --type board --agent codex:gpt-5.6-luna … \
  --image <the repository's benchmark image plus the agents' tools> --agent-user root \
  --loop self --rest 2m --message-routing mentions-only --mention-gate \
  --reasoning-effort xhigh --web-search off \
  --said-by all --claims literal --until 'said: /^DONE\b/' --until 'after: 2h'
```

`GOAL.md` is the benchmark's own instruction, word for word. One agent alone has nobody to wake it. In place of
`--loop`, `--rest`, `--said-by` and `--claims` it ran with `--until 'said: DONE'` and
`--probe "echo '2 minutes have passed.'" --probe-every 2m`, which posts that line to it every two minutes. The runs of
one agent used this repository at commit `85e1f5a`, the others at `01becf8`. The teams of 64 and 128, and the second run
of 16 Luna on JerryScript, also had early forms of [#106](https://github.com/systemind-team/sharednet-client/pull/106)
and [#107](https://github.com/systemind-team/sharednet-client/pull/107). `01becf8` had one rule for "every agent is
done", which is now `--claims literal`.

## ProgramBench: the same agents, together and apart

[ProgramBench](https://arxiv.org/abs/2605.03546) gives the agents a program and its documentation, but not its source,
and asks them to rebuild it. Hidden tests compare the two. The programs here are Pandoc, with 5,214 hidden tests, and
ctags, with 2,258. We graded these runs ourselves too, with the benchmark's own evaluator.

### Gemini 4 Neon on Pandoc

| | Four agents as a team | Four agents, each alone |
| --- | --- | --- |
| Runs | 12 | 12 groups of four |
| Time | 30 minutes | 30 minutes |
| Machine | 8 cores and 40 GB for the team | 2 cores and 10 GB for each agent |
| Hidden tests passed | **28.2%** (24.3% to 32.9%) | one agent: 21.8% (18.9% to 24.1%)<br>best of each four: 23.4% (21.3% to 24.1%)<br>best of all: 24.1% |
| Tokens, median | 52 million | 38 million for the four |

- **The result.** The average team is 17% above the best of the 47 single agents, 20% above the best of each four, and
  29% above the average one. The weakest of the 12 teams passed more tests than the strongest single agent. One single
  run of the 48 could not be graded.
- **How it was run.** In six rounds on 21 and 22 November 2026, two teams and two groups of four at a time, in
  alternating order. The set-up and the rule for reading the result were written down before the first run. That plan had
  three rounds. While they ran, and before any run had a score, it was extended to six. The first three alone give the
  same result (27.6% against 23.2%), and the teams were ahead in all six.
- **Equal on both sides.** Both used `gemini-4-neon` at medium effort, in the Codex CLI behind a small bridge to
  Gemini's API. The time, the machine as a whole and the token limits per agent were the same. Every agent had a tool to
  query the original program and one to compare answers with it. Every agent got the reminders, and a nudge when it had
  rested for 30 seconds. Nobody had internet access: the network reached only the model service and the Room.
- **Not equal.** The teams used 37% more tokens, so this is the same number of agents for the same time, not the same
  spending. The team's instructions also say how to share a repository, and to keep widening its own test cases.
- **What this does not show.** It tests the team set-up as a whole for 30 minutes, not which part of it helps. The
  numbers are shares of one program's tests. ProgramBench's own score counts the programs that pass every test, and
  none did here.
- **One agent with more effort gets as far.** On 26 December 2026 the
  [benchmark's page for Pandoc](https://programbench.com/task/jgm__pandoc.5caad90/) listed one run of a single agent with
  the same model at `xhigh` effort, without our 30-minute limit. It passed 28.4%, about as much as our teams.

### GPT-6 Sol on Pandoc and ctags

| | Four agents as a team | One agent alone |
| --- | --- | --- |
| Runs | 4 on each program | 3 on each program |
| Time | 30 minutes | 30 minutes |
| Machine | 8 cores and 40 GB for the team | 8 cores and 40 GB for the one agent |
| Hidden tests passed, Pandoc | **23.9%** (21.9% to 25.2%) | 14.9% (13.5% to 15.9%)<br>best of the three: 15.9% |
| Hidden tests passed, ctags | **16.1%** (12.4% to 17.8%) | 13.8% (11.9% to 14.8%)<br>best of the three: 14.8% |
| Tokens, median, Pandoc | 61 million | 15 million |
| Tokens, median, ctags | 72 million | 17 million |

- **The result.** On Pandoc the average team is 50% above the best of the three single agents, and the weakest team
  passed more tests than any of them. On ctags it is 8% above the best one. There, one of the four teams fell behind two
  of the three single agents, so with this few runs the gain may be chance. The chart leaves ctags out.
- **The cost.** A team used about as many tokens as four single agents: 61 million against 61 on Pandoc, and 72
  against 67 on ctags.
- **How it was run.** On 18 November 2026, with `gpt-6-sol` at medium effort in the Codex CLI. The launcher, the
  tools, the reminders and the instructions were those of the Gemini runs. The two sides ran at different hours of
  that day, as part of a larger comparison of team set-ups. The single agents were a reference in it, not a planned
  test.
- **Teams with roles.** In three more teams on each program, one agent designed the interface and another kept the
  shared library. They passed 23.9% on Pandoc and 19.1% on ctags. The chart leaves them out, because the Gemini teams
  had no roles.
- **Other programs and models.** For eight more pairs of a program and a model there are only one or two single agents.
  In six of them the teams of four or eight did better on average. With `gpt-6-luna` on Pandoc it was a tie, and
  `gpt-5-nano` on ctags passed no test either way.

### The command

```sh
sharednet goal run GOAL.md --type board \
  --agent codex:gemini-4-neon --agent codex:gemini-4-neon \
  --agent codex:gemini-4-neon --agent codex:gemini-4-neon \
  --image <the benchmark's image plus the agents' tools> \
  --message-routing mentions-only --web-search off --turn-limit 30m \
  --until 'budget: 20000M tokens'      # the launcher stops the run after 30 minutes
```

For GPT-6 Sol the four agents were `--agent codex:gpt-6-sol`. Agents had no roles: the goal calls them equal engineers.
The runs used this repository at commit `efb2a72`, with a local change that restarts an agent after a temporary error,
under a launcher of our lab. The launcher adds four things. With its merge gate, a change lands only if it builds in a
clean copy and passes the agents' own tests. It sends the reminders and nudges, starts the agents of a team 30 seconds
apart, and stops the run at the end of the time. The single agents ran under the same launcher.

## PolyBench: the same agents, together and apart

[PolyBench/C](https://www.cs.colostate.edu/~pouchet/software/polybench/) 4.2.1 is a collection of small numerical
programs. The agents got twelve of them and 30 minutes to make them run faster on one core, with the same results. Each
program is a file of its own. Afterwards our grader runs every program on two input sizes that the agents never saw. The
score is how many times as fast as the original it runs, as a geometric mean over the twelve. A program with a wrong
result counts as 1, as if nothing had been done.

| | Ten agents, an owner for each program | Ten agents, no owners | One agent alone |
| --- | --- | --- | --- |
| Runs | 4 | 3 | 5 |
| Times as fast as the original | **7.2** (6.0 to 8.1) | 5.2 (4.8 to 5.5) | 4.2 (3.8 to 4.5)<br>best of the five: 4.5 |
| Fresh tokens, mean | 4.5 million | 7.4 million | 0.33 million |

- **The result.** The average team with owners is 58% above the best of the five single agents, and the weakest team is
  33% above it. The best version of each program from any of the five, put together, would be 5.0 times as fast. That is
  still less than the weakest team.
- **Owners.** The goal had a list of who owns which program, and asked every agent to change only its own and to share
  what it found. The rest of the goal was the same for all, word for word.
- **How it was run.** From 22 to 30 October 2026, with `gpt-6-luna` in the Codex CLI and `goal run` in its default
  settings. Web search was off. An agent that said it was done early heard how much time was left.
- **The machine.** Every agent worked at medium effort and had its own share, alone or in a team: one core and 2 GB. Two
  of the single agents and two of the teams with owners had less, 0.3 of a core and 768 MB per agent.
- **Not counted.** On 27 December we ran ten more single agents. Five ran out of memory after three minutes. For the
  other five the model answered at half its October speed, so they got half as much done; the best reached 4.2 times.
- **Graded together.** We graded all these runs on one machine on 27 December. The scores that 15 of them had got in
  October were within 5% of the new ones.
- **One wrong result.** One team's `seidel-2d` was wrong on an unseen size and counts as 1.
- **A token budget.** The runs with 0.3 of a core had a budget of 1 million fresh tokens. No single agent came near it.
  It ended the two teams with owners after 28 and 29 minutes. It also ended three more teams without owners, after 11 to
  19 minutes. Those are not in the table; they reached 4.5 times.
- **More time for one agent.** In October, two single agents with 90 minutes, and a reminder to measure again every
  five, reached 4.9 and 4.5 times.
- **Smaller teams.** Ten teams of three, four of them with owners, reached 4.7 times on average in October.
- **Three hours.** In November, three more teams of ten with owners stood at 8.6 times on average after 30 minutes and
  at 10.8 after three hours. Three without owners stood at 5.4 and 7.0.

```sh
# once per agent: --agent codex:gpt-6-luna
sharednet goal run GOAL.md --type board --agent codex:gpt-6-luna … \
  --image <gcc plus the agents' tools> --web-search off --turn-limit 30m \
  --until 'check: <fails, and says how much time is left>' --until 'said: /^DONE$/' --until 'after: 30m'
```

The runs used this repository at commit `d5c245c`.

## Where more agents did not help

- **Ten research tasks** from ResearchClawBench, in the [DRAC report](papers/drac-communication-failure.md), with
  `gpt-6-luna`: 16.6 to 19.5 of 100 points at every size from 1 to 32 agents, with no clear trend.
- **Ten other ProgramBench programs**, in the same report: with `gpt-6-luna`, teams of 2 to 32 agents passed 42% to 49%
  of the hidden tests, with no clear trend. One agent passed 26%, but it got only one turn, because nobody was there to
  wake it. With `gpt-6.1-terra` it was 58.6% for two agents and 64.4% for 16.
- **One program to make faster.** On a C++ solver for minimum-cost flow, teams of three and ten `gpt-6-luna` agents did no
  better on average than one agent in 30 minutes. The best run of all was a single agent. [Our notes from
  October](https://www.wangxisen.com/blogs/do-agent-teams-just-try-harder) describe these runs and the first ones on
  PolyBench.
- **Teams against one agent, elsewhere on ProgramBench.** In 30 minutes on Pandoc, twelve teams of four `gpt-6-luna`
  agents passed 12.9% and two single agents 12.4%. One team of 16 `gpt-5.6-sol` agents passed 13.9% there and one
  agent 18.3%. On DataSurgeon, a small program, twelve teams of four Qwen3.5 9B agents passed 35% on average. That is
  more than one agent alone (29% over 24 runs), but less than the best of four alone would (41%, worked out from those
  24). With another runner of ours, one Claude Sonnet 5.5 agent passed 316 of FFmpeg's 3,041 hidden tests and a team
  of four 273.
