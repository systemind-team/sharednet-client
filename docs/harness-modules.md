# Harness modules

`goal run` has a fixed core and seven modules. The core is what every run needs: one container
per Agent with a private home, the image, the network (`--isolate`, `--web-search`,
`--model-api`), the sign-ins, the turn loop and the run record (`--out`, `--name`). A module is
one decision about how the team works together, with a reference setting and options that
change it. Six of the modules are the ones the DRAC technical report names (Team, Start,
Activation, Delivery, Board, Stop); Workspace is added here because how work lands is a decision
of the same kind.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/sharednet-modules-dark.svg">
  <img src="assets/sharednet-modules-light.svg" alt="A goal run: a goal goes to a team, whose agents post to and read from a Room and work in one workspace, which a check judges. Under each part is its module, with its default and the flags used most. Start: all get the goal at once; --resume-from, --room. Team: the agents you name; --agent, --reasoning-effort, --roster, --probe. Board: plain posts; --task-board, --task-judge, --task-gate, --message-schema. Activation: any new post, once quiet for 2 seconds; --message-routing, --loop, --turn-policy, --turn-limit. Delivery: every post since the last turn; --mention-gate, --topology, --activity-view. Workspace: one shared folder; --workspace. Stop: the first condition to be met; --until, --said-by, --claims, --check-every.">
</picture>

The top row is what a run is made of. Under each part is the module that configures it, its
reference setting in italics, and the options used most. The table below has all of them.

A run that sets no option runs with the reference settings, which is how `goal run` behaved
before any of these options existed. A run records what it used in `episode.json`, except for
`--check-every` and `--quiet-checks`.

## The modules

| Module | Decides | Reference setting | Options |
| --- | --- | --- | --- |
| Team | who is on the team | the seats you name, one model each | `--agent` (once per seat), `--reasoning-effort`, `--claude-effort`, `--context-window`, `--compact-at`, `--probe` + `--probe-every`, `--roster`, `--seats` |
| Start | how the goal reaches the team | new agents, who all get the goal at once | `--first-turn`, `--resume-from` + `--earlier-rooms`, `--room` |
| Activation | what resumes a seat, and when its turn ends | a teammate's post resumes every idle seat once the board has been quiet for 2 s | `--message-routing`, `--loop` + `--rest`, `--turn-policy`, `--turn-limit`, `--active-turns`, `--disallow-tools` |
| Delivery | which posts a resumed seat is given, and what else comes with them | everything new at the start of the turn; more on `sharednet read` | `--mention-gate`, `--topology`, `--activity-view[=runner\|board]` |
| Board | what a post is, and what a seat may publish | plain posts | `--task-gate`, `--task-judge`, `--task-board`, `--message-schema`, `--type compiled` |
| Stop | when the run ends | the first `--until` trigger to fire | `--until`, `--said-by`, `--claims`, `--check-every`, `--quiet-checks` |
| Workspace | where work lands | one shared `/workspace` that every seat writes to | `--workspace`, `--workspaces`, `--merge-check`, `--hand-in-check`, `--merge-on` |

Options marked new below came with the modules; the others were there before and are listed so
that every option has one place.

### Team

- `--agent <harness>:<model>`, once per seat, with `--reasoning-effort`, `--context-window` and
  `--compact-at` for the Codex seats' models and `--claude-effort` for the Claude Code seats.
- `--seats own` makes each agent a seat of your account, kept to this Room, in place of a guest.
  See [goal-mode.md](goal-mode.md).
- New: `--probe <command> --probe-every 5m` adds a participant with no model behind it. The
  runner runs the command on a fixed clock in the checks container, on the shared workspace, and
  posts what it prints as a `[probe]` line to `@all`. Empty output posts nothing; each run is
  logged in `probe.ndjson`. A probe is a source of information, not a judge: a differential
  tester against a reference, a coverage count.
- New: `--roster models` names every seat with its model, in the opening ("The others: codex-2
  (gpt-6-astra), …") and in the runner's view. Left out, the roster is names only, and a seat cannot
  tell a stronger teammate from a weaker one.

Not yet: roles.

#### A team that grows: `--recruit <N>`

By default a team has the agents it starts with. With `--recruit 7` an agent that finds work nobody has can bring somebody in for it, up to 7 members in all, counting those who have left:

- **To bring one in**, an agent says a message that starts with `[recruit]` and hands the work over. The runner starts one more agent on the same harness and model, in the same workspace, with that message as its first task. The new agent may bring in others too.
- **To leave**, an agent says a message that starts with `[retire]` and what it leaves behind. Its container is stopped when its turn ends. The last member cannot leave.

These messages start nobody's turn. Each member reads who came and who left at the top of its next prompt. If a request is refused, only the agent that asked is told why. The record keeps every change in `team.ndjson`, and `episode.json` names who brought in whom.

```bash
sharednet goal run TASK.md --agent codex:gpt-6-luna --recruit 7 --until 'said: DONE' --until 'after 15m'
```

It does not go with `--workspaces own`, `--topology` and the options that hand out turns or work yet.

### Start

Every seat receives the goal in its first turn, in the Room with the others, and all first turns start at once.

- New: `--first-turn alone`: each seat has its first turn by itself, with the goal and no word of a Room or of
  others, only its own name; the Room opens to it when that turn ends. `--first-turn room` is the reference setting.
- New: `--first-turn relay`: the first turns come one after another, each with what those before it left in the
  workspace; the Room opens to all when the last one has had its turn (`modules/first-turn.ts`).
- `--resume-from <record>` gives the goal to the same agents as an earlier run, each in its own
  session, with `--earlier-rooms <file>` for what was said before. `--room <rom_…>` gives it in a Room
  whose last goal has ended. See [goal-mode.md](goal-mode.md).

The planner-first and staggered starts of the report have no option yet. (`runtime/serve-first@1` is a
frozen three-agent mode in which only the first agent is called.)

### Activation

- `--message-routing broadcast|mentions|mentions-only|board`: whom a post resumes. With
  `mentions-only`, a post that names nobody resumes nobody. New: with `board` (and
  `--activity-view=board`), a post resumes the seats it names and whoever holds an item it names by
  number (`T12`) or by one of the item's files; a holder's posts also resume those helping it, but a
  helper's do not resume the other helpers. `@all` and every other post resume nobody, and the board
  counts them at the next wake. With `--loop self`, a seat that holds and helps nothing rests until
  named while no open item is left over: an open item counts every seat in a turn with nothing of
  its own, and each seat the runner wakes counts at once, so one open item wakes one free seat.
- `--turn-policy cooperative-v1`: every wake ends by asking the seat to finish one bounded piece
  of work, publish it and end its turn, without polling or waiting.
- New: `--loop self [--rest 2m]`: a seat's next turn also starts when its rest ends, so every
  seat works in its own loop and a post is no longer the only thing that resumes one. `--loop
  wake`, the reference setting, resumes a seat only on a post. See [goal-mode.md](goal-mode.md).
- `--turn-limit <duration>`: the longest a turn may run. In runner-owned runs, omit it
  for no per-turn time limit; the Goal's `--until` conditions still stop the run.
- `--active-turns <n>`: at most so many turns run at once; the other seats wait in order.
- New: `--disallow-tools <Tool,Tool>` withholds the named tools from Claude Code seats. Its use
  here is `ScheduleWakeup`: a seat that schedules its own wake stays inside its turn until then,
  and the runner cannot resume a seat that is in a turn. See [goal-mode.md](goal-mode.md).

### Delivery

- `--mention-gate`: addressed delivery. If posts that name a seat are waiting unseen when it
  tries to post, its post is held back, it is given those posts, and it posts again or revises.
  It also makes `mentions` the default routing.
- New: `--topology islands:<K>` deals the seats round-robin into K islands. A post reaches the
  sender's own island and crosses to the others only when it names someone there with `@name` or
  starts with `[share]`. Lines from the runner reach everyone, and the Room's history stays
  whole: `sharednet read` still shows every post.
- New: `--topology ./tree.py` takes a topology of your own: a program that says who hears whom. See
  [A topology of your own](#a-topology-of-your-own).
- New: `--activity-view` ends every wake with who is in a turn, who is idle and who holds which
  task, from the runner's own record of turns and from the task acts, not from what anyone said.
- New: `--activity-view=board` (with `--task-board open`): the board as the runner keeps it, for a
  team with no lead. Every item carries, from the seats' own tool calls and the task acts, who holds
  it and who helps, how long it has been held, the files written for it, when it last moved (a write,
  a command or a note) and whether it is stalled (nothing for 15 minutes), with its people's own
  progress line; every seat is working (in a turn, holding or helping an item, or writing without one) or free. A
  wake starts with the board: counts, the reader's items and who else writes their files, what
  changed since its last wake, items nobody holds, stalled items, free seats, writes no item covers,
  and the posts it was not handed, counted by item (up to 16 seats, every item held too). The board is `board.json` and
  `board.md` in the mounted `live/` directory; a seat's own `sharednet` reads it to name items by
  number, to say on a claim who else is on the files it names or on the same thing (a word few titles on
  the board share; never to refuse it), and to end its
  commands with what changed since it last looked: files it wrote that are another item's, and on its own
  items outside writes, new helpers and stalls.
- New: `--activity-view=runner` ends every wake with what the runner saw each seat do, from its
  own harness stream and the Room's log, never from what anyone said: whether it is in a turn and
  for how long, which file it last wrote and when, whose claim stands, which board items it holds;
  and what looks wrong: files two or more seats wrote in the last 10 minutes, items nobody holds or
  whose holder has written nothing for 15 minutes, seats that have written nothing for 15 minutes
  without a standing claim, standing claims followed by writes. Up to 16 seats a wake carries every
  row; above that, the reader's own row, what looks wrong and a count. The whole table is rewritten
  every minute to `/run/sharednet/activity.md`, a read-only mount of the record's `live/` in every
  seat's container. It reads nothing of the workspace's contents, so it means the same for any
  goal. It sees the files written with Codex's patch tool or Claude Code's edit tools, not those that
  a shell command or Gemini writes. A file is named relative to the workspace under any name the image links to it (asked once
  of the checks' container), so two seats writing one file through different paths show together.
  Under standing claims it takes whose claim stands from that module.

Not yet: neighbourhood or small-world graphs, summaries in place of posts.

#### A topology of your own

A topology is a small program, in any language. It reads the team from standard input and prints
whom each agent's posts reach. This one is a ring, where each agent talks with the next:

```python
import json, sys

names = [agent["name"] for agent in json.load(sys.stdin)]
print(json.dumps({name: [names[(i + 1) % len(names)]] for i, name in enumerate(names)}))
```

Look at it first, which starts no agent, then use it:

```
sharednet goal topology ./ring.py --agents 4
sharednet goal run TASK.md --topology ./ring.py --agent codex --agent codex --agent claude-code ...
```

- **In:** `[{"name": "codex-1", "model": "gpt-6-luna"}, ...]`, in the order of `--agent`. What follows a colon, as in
  `./tree.py:3`, is the program's first argument.
- **Out:** `{"codex-1": ["codex-2"], ...}`, with every agent in it. An agent that reaches nobody has an empty list.
- **The rest stays as it is:** `@name` and `[share]` still reach anybody, the runner's lines reach everyone, and each
  agent is told in its first prompt whom it reaches and whom it hears. In a team of up to 16, it also gets the whole map.
- **When it runs:** once, on your machine, before the Room opens. A mistake in it stops the run there. It is given no keys, but it
  is a program: read one that you got from somebody else before you run it.
- **In the record:** `episode.json` has what it said, and the hash of the file.

[examples/topologies/tree.py](../examples/topologies/tree.py) is a tree with a lead.

### Board

- `--task-gate`: a seat claims a task on the board before it works; claims and completions resume
  nobody. It currently locks Claude Code seats out: the shell guard reads
  `BASH_EXECUTION_STRING`, which under Claude Code is its own wrapper, so the claim itself is
  refused.
- New: `--task-judge lexical` refuses a claim whose title is close to a task another seat holds,
  naming that task and its owner, before anything is posted. The claimant takes other work or
  claims again with `--distinct "<how yours differs>"`. Closeness is the share of the shorter
  title's content words that the other has too, from 0.6 on.
- New: `--task-board open`: every seat is told the board is there; `task add "<title>"` lists an
  item nobody holds and `task release "<title>"` gives one back, besides `claim`, `done` and `list`;
  `task join "<title>"` works on an item someone holds, and `task note "<title>" "<text>"` says where
  it stands (its holder and helpers only). A helper's `release` takes only itself off.
  Task acts are state: the mention gate does not hold them back, and they resume nobody. Nothing
  makes a seat use the board (that is `--task-gate`). A client without these acts passes over
  them.
- New: `--message-schema sbar`: a post that names a teammate (other than `@all`) is a handoff and
  must carry `S:` situation, `B:` background, `A:` assessment and `R:` recommendation.
  `sharednet say` refuses one without them and shows the template. Every wake then lists what has
  been asked of the woken seat: the `R:` part of each handoff to it.
- `--type compiled`: a Room with the typed work protocol of `src/protocol/` in place of a board.

### Stop

`--until` holds the end of the run and can be given several times; the first to fire ends it:
`check: <command>`, `said: DONE`, `after: 30m`, `budget: 2M tokens`. `--check-every` sets how often the check runs and `--quiet-checks` keeps its results
out of the Room.

- New: `--said-by all`: `said: DONE` ends the run only when every seat has said it and stands by
  it (the all-member stop of the report). `--said-by any`, the reference setting, ends on the first
  seat's claim. See [goal-mode.md](goal-mode.md).
- `--claims standing|literal` (with `--said-by all`; `standing` unless set): under `standing` a claim
  stands until taken back (`NOT DONE`), a seat whose claim stands is woken only by a line that names
  it, and the run ends when every claim stands and no turn is running. `literal` is the rule before
  it: a claim stands until its seat says anything else. For Stop; it also changes Activation for
  standing seats. The reference setting, `--said-by any`, is untouched by either.
  Under `standing`, without `--loop self`, the runner looks every 30 s, without a model call, whether everybody
  rests while a claim is missing, and wakes only the seats whose claim it is: nothing that is said would.

Not yet: the verifier stop of the report.

### Workspace

`--workspace` names the folder every seat shares. Nothing stands between a seat and that folder.

New: `--workspaces own` gives each seat its own copy of that folder. A turn is then a transaction: git merges what it
changed into the shared folder when it ends, all of it or none, and a seat gets the others' work when its next turn starts.

#### What `--workspaces own` needs, and what it keeps

A copy is an overlay volume (Docker's `local` driver, so a Linux Docker host) over one base. The base is the folder as
the run starts, copied once beside it in `<workspace>.seats/`. A seat's layer holds only what it changed; what nobody
changed (a build cache, a built tool, the `.git` objects) is one copy on disk and in memory for every seat. Warm a
cache by putting it in the folder before the run.

The folder is a git repository with a commit, and everything in it is committed or ignored: the copies start from what
is committed. Only the goal's own file and the records of runs may lie there besides. This is checked before a Room is
opened, and the refusal says what to do. Refused too are:

- a worktree, a folder inside a repository, a repository inside the folder, and a clone that borrows its objects from
  another one (`git clone --shared`);
- files that go through a git filter of yours (Git LFS), which the agents' containers do not have, and a folder that is
  clean only with your own git settings, such as `core.autocrlf`, or only until git reads its files again, as with line
  ends that a later `.gitattributes` has a rule for;
- files that git was told not to look at (`--skip-worktree`), and files of the work that the agents' user cannot read.
  What it cannot read and git ignores, such as a database's folder, is left out of the copies, and the run says so.

The image needs git.

You can work in the folder while the run goes on. The run writes only the files that the team changed, and only what
has been merged. A file that you changed there too then has the team's version. Yours is kept in the
repository, and the run says at once where. While you are on another branch, or in the middle of a merge or a rebase, nothing
goes into the folder. In the moment in which the run writes, it holds git's own lock. A `git commit` of yours is then
told that another git is at work, and goes through when you repeat it. Do not save a file in that very moment that the
team changed too: as with a `git merge` of your own, what you saved can be lost.

An agent may look at another branch of yours. Nothing of it goes in because it is checked out as a turn ends: the seat is
told to go back, and to merge there what belongs into the team's work. A branch that it made for its own work goes in.

What `.gitignore` ignores (a build, a dataset, a key) stays in each copy and goes to nobody. So `--until 'check …'`,
which runs in the shared folder, has to build and install what it needs. When the run ends, what a seat made or changed
of it is moved into the record, `agents/<seat>/ignored`: a checkpoint may be the result. Left out are what a tool puts
there again by itself, such as `node_modules/`, and every `.env`. A seat hands in a new file that git ignores, such as a
result, with `git add -f`.

A post is read at once, but a seat's files reach the others only after its turn has ended. The opening tells the seats
to end the turn in which they say that something is ready. In a relay (`--first-turn relay`) the next seat begins once
the turn before its own has gone in.

A line that ends the goal, such as DONE, speaks of the team's work. So it counts once all the work is in the shared
folder that was under way when it was said: the turns that ran then, and the ones being merged. When one of these is
refused, the run goes on until its seat has settled that, or has heard of it and leaves it as it is. A turn that does
not end, or a seat that no longer answers, is waited for ten minutes at most.

A turn that `--turn-limit` ended goes in like any other, and its line in the record has `limit`. One that broke off,
because the harness failed, does not: its seat tries again, and what both did goes in together.

At the end each seat's last state is kept in the folder's repository as `refs/seats/<room>/<seat>`; a later goal of the
same Room has `<room>-goal-<n>` there. Beside it are its other branches, its stashes, its tags, and commits it left on no
branch.
The run says what of it is not in the folder: which seat, which files, why, and the `git diff` that shows it.
`workspaces` in `episode.json` has the same. Ctrl-C, `kill` and a closed terminal keep all this first. After a second Ctrl-C, or when the runner itself was killed, the copies stay in `<workspace>.seats/`.
The next run on the folder does not start over them, and says how to look into them and clear them away.

#### How turns are merged: `--merge-check`, `--hand-in-check`, `--merge-on`

When a seat's turn starts, what has been merged into the shared folder since is merged into its copy. When the turn
ends, the runner commits what the seat changed and merges it. It does so in a copy of its own, in a container of its
own, and runs `--merge-check` there. The shared folder gets only what has passed. A merge that conflicts, or after
which the check fails, does not go in. That is said to that seat alone, by name, so it hears it even while its DONE
stands. One that goes in is in the shared folder's git history, which every copy takes in, as it takes in what you
commit there yourself.

What comes in overwrites nothing that git ignores in the copy. Where the others hand in a file or a folder that the
seat has there, the seat's own is moved beside it, as `<name>.mine`. When the others change `.gitignore`, what git
ignored in the copy until then still goes into no turn, unless the seat adds it with `git add -f`. The seat is told of
both. A file that a seat takes out of git is deleted in the folder and in the other copies, as with `git pull`.

A conflict is settled in the seat's own copy. Its next turn starts with both sides in the file, between git's markers,
and is told so. Git cannot do that with a binary file, or one that a side deleted: it leaves one side there, and the
seat hears which, and the commands that choose. Until all of it is settled, nothing of the seat's is merged and nothing
of the others' comes in. The same holds while a `git bisect` of the seat's runs. A refusal is said once: the same one
again waits for the seat's next turn, so a seat that leaves it as it is, is not woken by it without end.

Lines that two seats add at the same place conflict too, as git has it. For a log or a table that everyone adds to, put
`<file> merge=union` into `.gitattributes`: git then keeps both sides' lines, now and then one of them twice.

A program that a seat left running, a training for example, may still write to a file that the others changed. Git
would put another file in its place, and what the program writes after that would be lost. So nothing comes into that
copy until the program has ended, and the seat is told which file it is.

A seat does not wait for its merge: what its turn changed is committed, and its next turn can start while that commit
is still being checked. It hears only of one that did not go in. The turns that ended while a check ran are merged
together and checked once. When that check fails, each half is tried by itself, so only the turns that fail by
themselves stay out. While `--until 'check …'` or `--probe` reads the shared folder nothing goes in there: a slow one
holds up the others, and a probe is stopped after ten minutes.

`refs/sharednet/main` is what had passed before, and what you have committed in the folder. A check that picks its tests
by what changed compares with that, not with `HEAD^`. One that runs only some tests should not fail on what fails there
too, or a break it missed is blamed on every later turn near it. What the check builds and git ignores stays in the
runner's copy for the next one.

A turn can be most of a run (12-16, 64 seats for an hour: the first one ended after 17 to 39 minutes),
and nobody gets anything of it before it ends. With `--merge-on commit` a commit the seat makes during
its turn is merged then, through the same check (its line in the record has `commit`): the seat says
with git which piece is whole. The end of the turn merges the rest, and says what did not go in. The
opening says so in the same place it says when a seat's work is merged.

At the end, a seat's last turn that ended by itself is merged like any other. One that the end of the run cut short, or
that broke off, is half done. With `--merge-check` it goes the same way, as the check says whether it may. Without one
it is committed in its copy, but not merged. Then `--hand-in-check` runs on what was merged. The merge check runs often, so it
has to be quick, and misses things: after ten minutes it is stopped, and has failed. The hand-in check runs once and may
take as long as it likes. When it fails twice in a row, the runner looks for the last merge that it fails after and did
not fail before. That one is taken out, with the later ones that build on it, and the rest is checked again until it
passes. As it was before, the folder's state stays `refs/sharednet/ended`. On that second try and during the search the
command runs with `SHAREDNET_SEARCHING=1`, and may look only at what failed the last time; one that can fail only as a
whole should not.

Every merge is a line of `merges.ndjson` in the record. It has the outcome, the files, git's or the command's words,
how long it waited, was checked and took in all, and how many merges were checked with it (`batch`). The outcome is
`merged`, `nothing`, `conflict`, `unresolved`, `check_failed`, `refused` or `cut`. The hand-in check adds `undone`,
`handed_in` and `never_passed`, or `refused` when git could not take a merge out and the folder stays as the run left
it.

Git runs as the seats' user. The runner's own commits and merges run none of the repository's hooks and are not signed.
Put what a build or a test run leaves behind in `.gitignore`: everything else a seat's turn leaves in its copy is
committed, but for Python's `__pycache__/` and `.pytest_cache/`. A turn does not go in when one of its commits holds a
file that lay in the folder before the run and that git ignored, such as a key; the seat hears how to take it out. What a seat does
inside a submodule does not go in either, but for a commit that the submodule's remote has. A seat tests its own copy,
so "it passes" is said of that copy: with `--probe '<the check>' --probe-every 2m` the Room hears when the merged folder
does not pass.

## Presets

`--harness-mode` names a frozen combination. The new options cannot be combined with one yet.

| Preset | Changes |
| --- | --- |
| `research/baseline@1` | nothing |
| `research/routing-only@1` | Activation: routing `mentions` |
| `research/receipt-only@1` | Delivery: mention gate, routing stays `broadcast` |
| `research/mentions@1` | Activation and Delivery |
| `research/tasks@1` | Board: task gate |
| `research/both@1` | Activation, Delivery and Board |
| `research/single@1` | Team: one seat |

## Where the code is

The new options live in `packages/cli/src/modules/`, one file per research area they came from,
with `index.ts` holding their defaults, the run record and the environment a seat's own
`sharednet` needs.

| File | Options | Module |
| --- | --- | --- |
| `state.ts` | `--task-judge`, `--activity-view`, `--task-board` | Board, Delivery |
| `runner-view.ts` | `--activity-view=runner` | Delivery |
| `board-view.ts`, `board-news.ts` | `--activity-view=board`, `--message-routing board` | Delivery, Activation |
| `team.ts` | `--roster` | Team |
| `topology.ts` | `--topology` | Delivery |
| `protocol.ts` | `--message-schema` | Board |
| `information.ts` | `--probe` | Team |
| `standing.ts` | `--claims standing\|literal` | Stop (and Activation for standing seats) |
| `workspaces.ts`, `workspace-fits.ts`, `under-way.ts` | `--workspaces`, `--merge-check`, `--hand-in-check`, `--merge-on` | Workspace |

## Rules for adding an option

1. The reference setting stays the behaviour before the change; new behaviour is opt-in.
2. An option belongs to one module. If it changes two, name the one it is for and say so here.
3. An experiment changes one module at a time and records it in `episode.json`.
