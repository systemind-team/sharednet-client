# Harness modules

`goal run` has a fixed core and eight modules. The core is what every run needs: one container
per Agent with a private home, the image, the network (`--isolate`, `--web-search`,
`--model-api`), the sign-ins, the turn loop and the run record (`--out`, `--name`). A module is
one decision about how the team works together, with a reference setting and options that
change it. Six of the modules are the ones the DRAC technical report names (Team, Start,
Activation, Delivery, Board, Stop); Workspace is added here because how work lands is a decision
of the same kind, and View because what a seat is shown and what wakes it are one decision when a record wakes only
those whose view it changes. The picture below shows the first seven.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/sharednet-modules-dark.svg">
  <img src="assets/sharednet-modules-light.svg" alt="The seven modules of a goal run, each under the part of the run it configures, with its reference setting and its options">
</picture>

The top row is what a run is made of. Under each part is the module that configures it, its
reference setting in italics, and its `goal run` options. A dashed entry is an alternative the
report studied that has no option yet.

A run that sets no option runs with the reference settings, which is how `goal run` behaved
before any of these options existed. A run records what it used in `episode.json`.

## The modules

| Module | Decides | Reference setting | Options |
| --- | --- | --- | --- |
| Team | who is on the team | the seats you name, one model each | `--agent` (once per seat), `--reasoning-effort`, `--context-window`, `--compact-at`, `--probe` + `--probe-every`, `--roster`, `--weight` |
| Start | how the goal reaches the team | every seat gets the goal at once | none yet |
| Activation | what resumes a seat, and when its turn ends | a teammate's post resumes every idle seat once the board has been quiet for 2 s | `--message-routing`, `--turn-policy`, `--loop` + `--rest`, `--turn-limit`, `--disallow-tools` |
| Delivery | which posts a resumed seat is given, and what else comes with them | everything new at the start of the turn; more on `sharednet read` | `--mention-gate`, `--topology`, `--activity-view[=runner]` |
| Board | what a post is, and what a seat may publish | plain posts | `--task-gate`, `--task-judge`, `--task-board`, `--message-schema`, `--type compiled` |
| Stop | when the run ends | the first `--until` trigger to fire | `--until`, `--said-by`, `--claims`, `--check-every`, `--quiet-checks` |
| Workspace | where work lands | one shared `/workspace` that every seat writes to | `--workspace`, `--workspaces`, `--merge-check`, `--hand-in-check`, `--tmp` |
| View | what each seat is shown and whom a record wakes, as one | Delivery and Activation as set there | `--view names` |

Options marked new below came with the modules; the others were there before and are listed so
that every option has one place.

### Team

- `--agent <harness>:<model>`, once per seat, with `--reasoning-effort`, `--context-window` and
  `--compact-at` for the seats' models.
- New: `--probe <command> --probe-every 5m` adds a participant with no model behind it. The
  runner runs the command on a fixed clock in the checks container, on the shared workspace, and
  posts what it prints as a `[probe]` line to `@all`. Empty output posts nothing; each run is
  logged in `probe.ndjson`. A probe is a source of information, not a judge: a differential
  tester against a reference, a coverage count.
- New: `--roster models` names every seat with its model, in the opening ("The others: codex-2
  (gpt-6-astra), …") and in the runner's view. Left out, the roster is names only, and a seat cannot
  tell a stronger teammate from a weaker one.
- New: `--weight <model>=<n>[,<model>=<n>...]` (with `--view names` and `--roster models`) weighs each seat by its model (1 when
  not named). What a seat says is shown to every lighter seat as well: one it did not reach is handed it with its next wake,
  before the records that woke it. It wakes no one; acts (claim, note, done, check) and the runner's lines weigh nothing. With
  every weight the same no seat is lighter than another and a run is what it was without the option. The record keeps it under
  `team`, and `routing.ndjson` lists on each wait what a seat heard this way (`heard`).

Not yet: adding or retiring a seat during a run, roles.

### Start

`goal run` has one way to start: every seat receives the goal in its first turn. The planner-first
and staggered starts of the report have no option yet.

### Activation

- `--message-routing broadcast|mentions|mentions-only|board|view`: whom a post resumes. With
  `mentions-only`, a post that names nobody resumes nobody. New: with `board` (and
  `--activity-view=board`), a post resumes the seats it names and whoever holds an item it names by
  number (`T12`) or by one of the item's files; a holder's posts also resume those helping it, but a
  helper's do not resume the other helpers. `@all` and every other post resume nobody, and the board
  counts them at the next wake. With `--loop self`, a seat that holds and helps nothing rests until
  named while no open item is left over: an open item counts every seat in a turn with nothing of
  its own, and each seat the runner wakes counts at once, so one open item wakes one free seat.
  New: with `view` (and `--activity-view=own`), a post resumes the seats it names by name and the
  seats it touches: those on an item it names by number or file, those on an item with its sender,
  and those that wrote one of the files its sender wrote in the last 10 minutes. Who shares a file
  comes from the writes the runner saw, not from the items' titles. With `--workspaces own` there is
  no shared file: a write stays in its writer's copy until its turn merges, so the files written tie
  no one, and a post reaches those it names and those on its items. Every other post, an agent's
  `@all` included, resumes nobody and stays on the board. The runner's lines reach only whom they
  name: its `@all` lines everyone, a merge that did not go in only that seat. Resting is left to `--claims standing`, as under `mentions-only`.
- `--turn-policy cooperative-v1`: every wake ends by asking the seat to finish one bounded piece
  of work, publish it and end its turn, without polling or waiting.
- New: `--loop self [--rest 2m]`: a seat's next turn also starts when its rest ends, so every
  seat works in its own loop and a post is no longer the only thing that resumes one. `--loop
  wake`, the reference setting, resumes a seat only on a post. See [goal-mode.md](goal-mode.md).
- `--turn-limit <duration>`: the longest a turn may run. In runner-owned runs, omit it
  for no per-turn time limit; the Goal's `--until` conditions still stop the run.
- New: `--disallow-tools <Tool,Tool>` withholds the named tools from Claude Code seats. Its use
  here is `ScheduleWakeup`: a seat that schedules its own wake stays inside its turn until then,
  and the runner cannot resume a seat that is in a turn. See [goal-mode.md](goal-mode.md).

Not yet: resuming seats on a timer.

### Delivery

- `--mention-gate`: addressed delivery. If posts that name a seat are waiting unseen when it
  tries to post, its post is held back, it is given those posts, and it posts again or revises.
  It also makes `mentions` the default routing.
- New: `--topology islands:<K>` deals the seats round-robin into K islands. A post reaches the
  sender's own island and crosses to the others only when it names someone there with `@name` or
  starts with `[share]`. Lines from the runner reach everyone, and the Room's history stays
  whole: `sharednet read` still shows every post.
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
- New: `--activity-view=own` (with `--task-board open`): the same board, of which a seat is shown its own
  part only. Everyone on an item is on it alike: a claim of an item others are on puts the claimant on
  it too (never refused), anyone on it may note or finish it, and when the first gives it back the next
  keeps it. A wake starts with the items the seat is on, who else is on them, their files and latest
  note, and anyone else writing those files; with nothing of its own, the items nobody is on that are
  shown to it. Each of those is shown to one agent: of the agents on no item whose claim does not stand,
  the one rendezvous hashing ranks first for it, so agents woken together are not all sent to the same
  item (the whole board's view showed them all one list, and in a 64-seat run ten free seats joined one
  new item within twenty seconds). Its length does not grow with the team. A claim says who else is on the item and who is on the same
  files (by files only); a command ends with collisions only (files the seat wrote that are another
  item's, outside writes to its own). Who wakes is the routing's, as under the whole board's view.
- New: `--activity-view=runner` ends every wake with what the runner saw each seat do, from its
  own harness stream and the Room's log, never from what anyone said: whether it is in a turn and
  for how long, which file it last wrote and when, whose claim stands, which board items it holds;
  and what looks wrong: files two or more seats wrote in the last 10 minutes, items nobody holds or
  whose holder has written nothing for 15 minutes, seats that have written nothing for 15 minutes
  without a standing claim, standing claims followed by writes. Up to 16 seats a wake carries every
  row; above that, the reader's own row, what looks wrong and a count. The whole table is rewritten
  every minute to `/run/sharednet/activity.md`, a read-only mount of the record's `live/` in every
  seat's container. It reads nothing of the workspace's contents, so it means the same for any
  goal. A file is named relative to the workspace under any name the image links to it (asked once
  of the checks' container), so two seats writing one file through different paths show together.
  With `--claims standing` it takes whose claim stands from that module.

Not yet: neighbourhood or small-world graphs, summaries in place of posts.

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
  it (the all-member stop of the report). A seat's claim stands until it says anything else.
  `--said-by any`, the reference setting, ends on the first seat's claim. See
  [goal-mode.md](goal-mode.md).
- New: `--claims standing` (with `--said-by all`): a claim stands until taken back (`NOT DONE`), a
  seat whose claim stands is woken only by a line that names it, and the run ends when every claim
  stands and no turn is running. For Stop; it also changes Activation for standing seats.

Not yet: the verifier stop of the report.

### Workspace

`--workspace` names the folder every seat shares. Nothing stands between a seat and that folder.

New: `--workspaces own [--merge-check <command>]` gives each seat its own copy of that folder, and
makes a turn a transaction. A copy is an overlay volume (Docker's `local` driver, so a Linux Docker
host) over one base, the folder as the run starts, copied once beside it in `<workspace>.seats/`:
a seat's layer holds only what it changed, and what nobody changed (a build cache, a built tool, the
`.git` objects) is one copy on disk and in memory for every seat. Warm a cache by putting it in the
folder before the run. When a seat's turn starts, what has been merged into the shared folder since is merged
into its copy (a conflict stays in its files, between git's markers, and the turn starts by saying
so). When the turn ends, the runner commits what the seat changed and merges it into the shared
folder, one merge at a time. A merge that conflicts, or after which `--merge-check` fails in the
shared folder, is undone and said to that seat alone, by name, so it hears it even while its DONE
stands; one that goes in is in the shared folder's git history, which every copy takes in. A copy
takes in only what merged and passed (`refs/sharednet/main`), never a merge still being checked.
At the end, a seat's last turn that ended by itself is merged like any other; one the end of the run
cut short is half done, and is committed in its copy but not merged. Each seat's last state is kept
as `refs/seats/<seat>` in the shared folder's repository; then the volumes and the layers are removed
(a run that fails before that keeps the layers). The shared
folder stays where it was, so checks, snapshots and scores read it as before. Every merge is a line
of `merges.ndjson` in the record: the outcome (`merged`, `nothing`, `conflict`, `unresolved`,
`check_failed`, `refused`, `cut`), the files, git's or the command's words, the time it waited for the
merges before it, spent in the check, and took in all. Git runs in the checks' container, as the seats' user, so
the image needs git and the folder must be a git repository with a commit.

New: `--tmp turn` runs each turn of a seat with `TMPDIR` set to a directory of the turn's own
(`/tmp/sharednet-turn-NNN`), made as the turn starts and removed when it ends. What the turn's
programs leave in their temporary directory, such as a test suite's scratch repositories, does not
pile up in the seat's container over a run: one `go test ./...` on go-git leaves about 1 GB, and 64
seats filled a 290 GB disk in 69 minutes. Paths a program names itself (`/tmp/x`) stay where they
are. The default, `--tmp container`, is the container's own `/tmp` for the whole run.
A turn that changed nothing since its copy last took in the shared folder is said to be `nothing` without waiting for the
merges before it.

New: `--hand-in-check <command>` (with `--workspaces own`) runs the command in the shared folder when the run ends, after the
last merges. If it fails there, the shared folder goes back to the last merge after which it passes (found by stepping back 1,
2, 4… merges, then halving), and where it was is kept as `refs/sharednet/unbuilt`; when no merge since the start passes, it
stays as it is. The outcome is a line of `merges.ndjson` (`handed_in`, `handed_back`, `unbuilt`). Like a goal check, the
command may use only what the seats can see.

### View

New: `--view names` is one module for what each seat is shown and whom a record wakes; it stands in for `--activity-view`,
`--task-board` and `--message-routing`, which stay as they were for runs to compare against.

- **Names.** Everything is called by a name, with `/` between its parts: the workspace's directories and files, listed in the
  checks' container as the run starts (what git tracks or does not ignore), and the names agents claim. One rule matches
  them: a name covers every path that holds it as whole parts in a row, anywhere (`lib/system` covers `lib/system/io.nim`,
  `bace` covers `work/codex-3/bace/out.csv`, `io` does not cover `io.nim`). A seat's own `sharednet task claim` reads the
  claim's words in the tree, listed in its own container: the first word that reads as a path (a `/` or a `.ext`) and lands
  there, or a plain word that is the whole claim (`bace`, `config`), is the name, whole when it lands in one place; the other
  words are a note. In a sentence a plain word stays a word: in the 12-04 records, "Audit compiler front-end" would have put
  22 seats on all of `compiler/`. Landing in several places, the word covers them all and the reply
  lists each with its files. A claim under a claimed name is a part of it: that is how a team splits work, as finely as it
  likes. Nothing is refused: a claim of a name others are on puts the seat on it with them (as `--activity-view=own`).
- **What the runner sees.** Writes, from the seats' streams as before, and opens: the paths a command names (Codex's commands,
  Claude Code's Bash, Read, Grep, Glob), never a command over the whole tree (`grep -r x .`, `go test ./...`). A seat is on a
  name when it claimed it, or wrote under it in the last 10 minutes; opening a path does not put it there.
- **Who a record wakes.** A post reaches the seats it names, and those on a name it is on: an act's own name; the paths a post
  gives (a word with a `/` or a `.ext`, a claimed name, an item's number); a post that gives none, its sender's names. The
  runner's lines reach only whom they name. A wake carries those records only, an act shown as what it did, and one line: how
  many posts it was not handed and where the whole tree is. When a seat's turn merges, those on the names of what it changed
  are told so by name.
- **Offers.** Every few seconds, each seat on no name and holding no offer may be offered one, in a runner line naming it.
  First a name another model looked at and left: someone opened, wrote or claimed under it, nothing has been opened, written
  or checked under it for 10 minutes, and nobody of the seat's model has looked at it; each such name is offered to each model
  once. Then the shallowest names nobody has opened or written under and nobody is on, never the whole workspace (at the
  start, the top level). Among the seats a name fits, rendezvous hashing picks one. An offer is kept until someone else
  claims or writes the name; a seat whose DONE stands is offered one name.
- **The board.** `board.md` lists the names something happened on (someone on it, written, checked, noted or offered), each
  with who is on it and since when, its last change, its last check's exit code and last line, its note and whether it has
  stalled (nothing opened, written or checked under it for 10 minutes), then one line per agent: its model and effort,
  whether it is in a turn and for how long, resting or has said DONE, and its names. `board.json` is the same as data, from
  which a claim is answered with how its name stands and, with others on it, the parts under it nobody has touched.
- **`sharednet check <name> -- <command>`.** The command runs in the seat's own container and workspace. What it did goes on
  the board as the seat's act on that name: the command line, its exit code, its last ten lines, the seat's turn and a
  snapshot of the workspace as it was (a commit through an index of its own, so neither the files nor the seat's index move,
  kept as `refs/checks/<commit>`; with own workspaces they are gathered into the shared folder as `refs/checks/<seat>/`).
  Whether the result is good is not judged: the command prints what it prints, and may use only what the seats can see.

The opening adds one line of use per action and nothing else.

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
| `board-view.ts`, `board-news.ts` | `--activity-view=board`, `--activity-view=own`, `--message-routing board` | Delivery, Activation |
| `team.ts` | `--roster` | Team |
| `topology.ts` | `--topology` | Delivery |
| `protocol.ts` | `--message-schema` | Board |
| `information.ts` | `--probe` | Team |
| `standing.ts` | `--claims standing` | Stop (and Activation for standing seats) |
| `workspaces.ts` | `--workspaces`, `--merge-check`, `--hand-in-check`, `--tmp` | Workspace |
| `names.ts`, `names-view.ts`, `names-seat.ts` | `--view names`, `sharednet check` | View |

## Rules for adding an option

1. The reference setting stays the behaviour before the change; new behaviour is opt-in.
2. An option belongs to one module. If it changes two, name the one it is for and say so here.
3. An experiment changes one module at a time and records it in `episode.json`.
4. Protocol definitions belong to the research repository; this repository implements them.
