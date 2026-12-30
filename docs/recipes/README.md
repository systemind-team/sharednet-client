# Recipes

A module is one decision. A recipe is a set of them that works well together, with what somebody saw when they ran it. If you
found one, [share it](#share-yours): others can start from it, and need not find out again what does not work.

<!-- index: made by scripts/module-docs.mjs -->

| Recipe | How the team works | Good for | Tried on | By |
| --- | --- | --- | --- | --- |
| [agensh](agensh.md) | In the style of Agensh: a fixed team of peers that claim work and merge it all the time. | a large program that splits into parts | a tool with six commands; four GPT-6 Luna; one run, which passed the check in five minutes | systemind-team |
| [autoresearch](autoresearch.md) | Two leads choose what runs on two GPUs while 62 helpers write and review experiments. | many ideas and few chances to test them | karpathy/autoresearch, 64 Inkling 2 Small agents, one 12-hour run with drive sync | xisen-w |
| [bug-hunt](bug-hunt.md) | Many agents search a repository for bugs, each in its own loop, until all of them say they are done. | a search where there is always more to find | SWE-sweep, five repositories; 1 to 128 GPT-5.6 Luna; one run per repository, two hours | systemind-team |
| [islands](islands.md) | Two groups explore apart, each agent in its own copy, with a fixed form for handoffs. | a goal with more than one good way to it | a tool with six commands; four GPT-6 Luna; two runs, which passed the check in four and six minutes | systemind-team |
| [owners](owners.md) | Every part of the work has one owner, named in the goal. | many separate parts, each a file of its own | PolyBench, 12 programs; ten GPT-6 Luna; four runs with owners and three without, 30 minutes each | systemind-team |
| [smat](smat.md) | In the style of SMAT: one agent brings in others for work it finds, and they leave when done. | a goal whose parts are not known at the start | a tool with six commands; GPT-6 Luna; one run, which passed its check in two minutes with four agents | systemind-team |
| [three-tiers](three-tiers.md) | One way of working in three tiers: fast, best and saving differ in who is on the team and when it stops. | choosing a team by time, by quality or by cost | SWE-sweep, 64 agents: saving on four repositories and fast on one, one run each; best not run | systemind-team |
| [ultra-fast](ultra-fast.md) | Many strong agents for half an hour, each in its own copy; what passes the quick tests goes in at every commit. | a large repository, and a result within the hour | SWE-sweep, SciPy; 64 GPT-6.3 Astra; one run of 20 minutes, with an earlier form of these options | systemind-team |

<!-- end of index -->

## What goes well together

What our own runs taught us so far:

- **Quiet rooms need a loop.** With `--message-routing mentions-only` or `--topology islands:2`, fewer posts wake an agent. Add
  `--loop self`, or a team in which everybody waits for somebody stands still.
- **Say who owns what.** A list of owners in the goal raised a team of ten from 5.2 to 7.2 times on PolyBench, and cost
  fewer tokens. See [owners](owners.md).
- **Own copies need short turns.** With `--workspaces own` the others get your files when your turn ends. Add `--merge-on
  commit` if turns are long.
- **Read before you write.** `--mention-gate` goes with every routing. It cut missed or late posts by about half
  [in our report](../papers/drac-communication-failure.md).
- **Two ways to end.** A `check` says whether the work is good, and `after` or `budget` ends a team that never gets there. Give
  both.
- **More hands need more work.** `--recruit` and large teams pay off when there are parts that nobody has. For a goal that
  one agent finishes in minutes, use one agent.

## Share yours

**Without writing a page:** [fill in this form](https://github.com/systemind-team/sharednet-client/issues/new?template=recipe.yml). We
turn it into a page with your name on it.

**As a pull request:** copy [TEMPLATE.md](TEMPLATE.md) to `docs/recipes/<name>.md`, fill it in, and run
`node scripts/module-docs.mjs`.

A good recipe has three things:

1. **The exact command**, so that others can run it.
2. **What you compared it with.** The same task and model without the recipe, or with one agent. One run is welcome; say that it
   was one.
3. **What did not help.**

`episode.json` in the record of a run has its settings, tokens and how it ended. Before you share more of a record, read it: it
holds what the agents wrote about your files.
