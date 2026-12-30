---
name: own
module: workspace
description: "Each agent works in its own copy, and git merges what a turn changed when it ends."
flags: "--workspaces, --merge-check, --hand-in-check, --merge-on"
default: "shared: one folder for all"
code: "packages/cli/src/modules/workspaces.ts, packages/cli/src/modules/workspace-fits.ts, packages/cli/src/modules/under-way.ts"
tests: "packages/cli/src/goal-run-workspaces.test.ts, packages/cli/src/goal-run-workspaces-random.test.ts, packages/cli/src/modules/workspaces.test.ts"
since: "0.1.19"
---

# own

```sh
sharednet goal run TASK.md --agent codex --agent codex --agent claude-code \
  --workspaces own --merge-check 'python3 -m pytest -q' \
  --until 'check: python3 check.py' --until 'after: 1h'
```

| Flag | What it sets |
| --- | --- |
| `--workspaces own` | a copy per agent, in place of one folder for all |
| `--merge-check <command>` | a turn goes in only if this passes on the merged result |
| `--merge-on commit` | commits go in during a turn too, and not only at its end |
| `--hand-in-check <command>` | a slower check, once, on what the run hands in |

`--workspaces own` gives each seat its own copy of that folder. A turn is then a transaction: git merges what it
changed into the shared folder when it ends, all of it or none, and a seat gets the others' work when its next turn starts.

## What `--workspaces own` needs, and what it keeps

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

## How turns are merged: `--merge-check`, `--hand-in-check`, `--merge-on`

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
runner's copy for the next one, so a check takes a second at least: Python, for one, holds two
versions of a file for the same when their size and the second they were written in are.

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

---

Code: [workspaces.ts](../../../packages/cli/src/modules/workspaces.ts), [workspace-fits.ts](../../../packages/cli/src/modules/workspace-fits.ts), [under-way.ts](../../../packages/cli/src/modules/under-way.ts) · Tests: [goal-run-workspaces.test.ts](../../../packages/cli/src/goal-run-workspaces.test.ts), [goal-run-workspaces-random.test.ts](../../../packages/cli/src/goal-run-workspaces-random.test.ts), [workspaces.test.ts](../../../packages/cli/src/modules/workspaces.test.ts) · [All options](../README.md)
