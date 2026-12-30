/**
 * Module slot: workspace, `--workspaces own [--merge-check <command>] [--hand-in-check <command>] [--merge-on commit]`. Each seat works in its
 * own copy of the workspace, and a turn is a transaction. When the turn starts, what has been merged into the shared
 * workspace (main) since is merged into the seat's copy; when it ends, the runner commits what the seat changed and merges
 * it into main. A merge that conflicts, or after which `--merge-check` fails, does not go in, and is said to that seat alone,
 * with git's or the command's own words; one that goes in is in main's history, which every seat's copy takes in. Nobody's
 * broken state reaches anyone else's tree.
 *
 * Merges are tried and checked in a copy of the runner's own. Main takes what has passed, only the files the team changed, and is never
 * put back: so a person can work in it while the run goes on, and however the run ends, what is there has passed.
 *
 * A seat does not wait for its merge: its next turn can start while the last one is still being checked, and it hears only of
 * one that did not go in. Turns that end while a check runs are merged together and checked once; when that fails, halves are
 * checked, so only the merges that fail by themselves are undone. A turn the end of the run cuts short goes the same way when there is a
 * merge check to say whether it may; without one it is kept with its seat. The merge check is run often, so it is quick and
 * misses things: `--hand-in-check`, as slow as it likes, runs once when the run ends, and the merges that broke it are undone.
 *
 * A turn can be most of a run, and nobody gets anything of it before it ends. With `--merge-on commit` a commit the seat makes
 * during its turn is merged then: the seat says with git which piece is whole, and the end of the turn merges the rest.
 *
 * Nothing here reads what the files say: it is git and the task's own command, so it is the same for a bug hunt, a
 * kernel race or a data task. The shared workspace stays where it was, so a check, a snapshot or a score of the run reads
 * main as before. Off by default (`shared`: every seat mounts the one workspace, as before).
 *
 * Every step runs through one shell (`sh`) that sees main and every copy: in a run, that of a container of its own, as the seats'
 * own user, so what a seat's commands left in its copy belongs to whoever runs git on it. The copies are the caller's to
 * make: in a run, each is an overlay volume over one base copied from main as the run starts, so a copy holds only what
 * its seat changed, and what nobody changed (a build cache, a built tool) is one copy on disk and in memory for all.
 */
import { localError } from "../errors.ts";

export type WorkspaceKind = "shared" | "own";

export interface Workspaces {
  kind: WorkspaceKind;
  /** Run in main after the merges that were waiting (own only): the ones it fails on are undone. */
  mergeCheck: string | null;
  /** Run in main when the run ends (own only): the merges it fails on are undone. */
  handInCheck?: string | null;
  /** When a seat's work is merged (own only): as its turn ends, or also at each commit the seat makes. Left out: turn. */
  mergeOn?: "commit";
}

export const SHARED_WORKSPACES: Workspaces = Object.freeze({ kind: "shared", mergeCheck: null }) as Workspaces;

/** What a copy per seat needs of Docker, said where that is missing. */
export const OVERLAY_NEEDS = "Each seat's copy is an overlay over the workspace's folder. That needs Docker running on Linux itself; Docker Desktop runs in a machine of its own and cannot make one. Without --workspaces, all of them work in the one folder.";

export const SHARED_INSTEAD = "or leave out --workspaces, and all of them work in the one folder";

/** A worktree's or a submodule's .git is a file that names a folder outside of it, which the containers do not have. */
export const ELSEWHERE = `--workspaces own needs the repository itself in the workspace, and here .git only names a folder somewhere else, as in a worktree or a submodule. Run it on a clone (git clone), ${SHARED_INSTEAD}.`;

/** A path among an overlay's mount options, where a comma ends an option and a colon a layer. */
export const layerPath = (path: string): string => path.replace(/[\\,:]/gu, "\\$&");

export function parseWorkspaces(kind: string | undefined, mergeCheck: string | undefined, handInCheck?: string, mergeOn?: string, platform: string = process.platform): Workspaces {
  if (kind !== undefined && kind !== "shared" && kind !== "own") throw localError("invalid_arguments", "--workspaces must be shared or own.");
  for (const [option, command] of [["--merge-check", mergeCheck], ["--hand-in-check", handInCheck]] as const) {
    if (command !== undefined && kind !== "own") throw localError("invalid_arguments", `${option} runs on what the seats' turns merged: add --workspaces own.`);
    if (command !== undefined && !command.trim()) throw localError("invalid_arguments", `${option} needs a command.`);
  }
  if (mergeOn !== undefined && mergeOn !== "turn" && mergeOn !== "commit") throw localError("invalid_arguments", "--merge-on must be turn or commit.");
  if (mergeOn !== undefined && kind !== "own") throw localError("invalid_arguments", "--merge-on says when a seat's work is merged: add --workspaces own.");
  if (kind === "own" && platform !== "linux") throw localError("workspace_failed", `--workspaces own does not work on this machine. ${OVERLAY_NEEDS}`);
  return kind === "own" ? { kind, mergeCheck: mergeCheck ?? null, ...(handInCheck ? { handInCheck } : {}), ...(mergeOn === "commit" ? { mergeOn } : {}) } : SHARED_WORKSPACES;
}

/** How often the runner looks for commits under `--merge-on commit`. */
export const COMMITS_EVERY_MS = 10_000;

/** What the opening says, so a seat knows where its changes go and when the others' come in. */
export function workspacesRule(workspaces: Workspaces): string | null {
  if (workspaces.kind !== "own") return null;
  return `Your /workspace is your own copy of the team's. When a turn of yours starts, what the others have merged since is merged into it; ${workspaces.mergeOn === "commit" ? "what you commit is merged into the team's at once, so add to a commit with another one and never amend or rebase it; when the turn ends, the rest is committed and merged too" : "when it ends, what you changed is committed and merged into the team's"}, and the others get it at their next turn. What you post is read at once, but your files are not there before ${workspaces.mergeOn === "commit" ? "that" : "your turn has ended"}: when you tell somebody that something is ready, end your turn. When something that is said to be ready is not in your copy yet, ask for it by name and end your turn. A file can change between two turns of yours: before you write out a whole file, read it again. What .gitignore ignores, such as what you build or install, stays in your copy only and is not handed in. When you say that the goal is met, end your turn: that counts once the work is in, yours and what the others were doing then. A merge that conflicts${workspaces.mergeCheck ? ` or after which \`${workspaces.mergeCheck}\` fails` : ""} is undone and told to you alone. \`git log\` shows what has been merged, turn by turn.`;
}

/** Where main's last good state is kept: what has merged (and passed the check). A copy takes in this, not main's HEAD mid-merge. */
export const MAIN_REF = "refs/sharednet/main";
/** Main as the run started. */
const START_REF = "refs/sharednet/start";
/** In a seat's copy: what of main it last took in. */
const TAKEN_REF = "refs/sharednet/taken";

/** Main as the run ended, before the hand-in check undid anything. */
const ENDED_REF = "refs/sharednet/ended";

/** `handed_in`, `undone` and `never_passed` are the hand-in check's: see `handIn`. */
export type MergeOutcome = "merged" | "nothing" | "conflict" | "refused" | "unresolved" | "check_failed" | "cut" | "handed_in" | "undone" | "never_passed";
/**
 * `of`: two refusals of the same are the same news: the last commit in which the seat itself changed something.
 * `batch`: how many merges its check was run on together. `branches`: the seat's own, whose commits its turn did not bring.
 * `dropped`: earlier turns of the seat that this one took out of its copy, though they are the team's.
 * `limit`: `--turn-limit` ended the turn.
 */
export interface Merge { seat: string; turn: number; outcome: MergeOutcome; files: string[]; output: string; wait_ms: number; check_ms: number; total_ms: number; of?: string; batch?: number; cut?: true; limit?: true; commit?: true; branches?: string[]; dropped?: number[] }
/** A turn's commit on its way into main, and how the one who gave it hears what came of it. The seat may have gone on since. */
interface Offer { seat: string; turn: number; commit: string; asked: number; settle: (outcome: MergeOutcome, with_: Partial<Merge>) => void; fail: (error: unknown) => void }
export type Shell = (script: string) => Promise<{ code: number; stdout: string; stderr: string }>;

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);
/** What git printed with -z: names as they are, whatever is in them. */
const names = (text: string) => text.split("\0").filter(Boolean);
/** "a/b/c": a, a/b, a/b/c. */
const upTo = (path: string) => path.split("/").map((_, at, parts) => parts.slice(0, at + 1).join("/"));
/** The end of what a command said: enough to act on, never a whole build log. */
const tail = (result: { stdout: string; stderr: string }, chars = 1_500) => {
  const said = `${result.stdout}${result.stderr}`.trim();
  return said.length > chars ? `…${said.slice(-chars)}` : said;
};
/** What Python leaves beside the code it ran: nobody's work, and never the same twice, so two seats' copies of it would conflict. */
export const LEFT_BEHIND = ["__pycache__/", ".pytest_cache/"] as const;
/**
 * What git ignores in a folder now, each name after "!! ", NUL between them. Not from `git ls-files --directory`: that names a whole
 * folder that a pattern ignores the files of (logs/ for *.log), and with it whatever anyone puts there later.
 */
export const IGNORED = ["-c", "status.renames=false", "status", "--porcelain", "-z", "--ignored=matching"] as const;
/** The same as lines of an exclude file. A name with a quote or a line break in it is left to the merge to refuse. */
export const ignoredHere = `git -c core.quotePath=false -c status.showUntrackedFiles=normal ${IGNORED.join(" ")} | tr '\\n\\0' '"\\n' | sed -n -e '/"/d' -e 's/[\\\\*?[]/\\\\&/g' -e 's/ $/\\\\ /' -e 's/^!! /\\//p'`;
/**
 * The shell line that keeps `patterns`, and all that git ignores in a fresh copy, out of what git takes from that copy from now on.
 * What git ignores is in no commit: a key, a dataset. So it stays its owner's when a turn writes a new .gitignore. No .gitignore changes.
 * What the first one says of `.env` files holds for those that a seat makes, too: it is mostly a copy of the key. Where it names .env, so
 * do a backup of that and a .env.local; not a .env.example, which is for everybody.
 */
export const leaveOut = (dir: string, patterns: readonly string[]) =>
  `cd ${quote(dir)} && [ -d .git ] && mkdir -p .git/info && { ${ignoredHere}; printf '%s\\n' ${patterns.map(quote).join(" ")}; ! grep -qE '^/?([*][*]/)?[.]env$' .gitignore 2>/dev/null || printf '.env%s\\n' '~' .local '.*.local' '.*~' '.bak*' '.*.bak' '.backup*' '.old*' '.orig*' '.save*' '.copy*'; grep -E '^!?/?([*][*]/)?[.]env' .gitignore 2>/dev/null; } >> .git/info/exclude; true`;
/**
 * The runner's own git. The repository's hooks and its signing are for a person's own commits, and need what the task's image may
 * not have; and its settings may not change what git answers here.
 */
export const RUNNERS_GIT = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", "-c", "core.quotePath=false", "-c", "status.showUntrackedFiles=normal", "-c", "gc.auto=0"] as const;
export const GIT = `git ${RUNNERS_GIT.join(" ")}`;
/** Whatever `branch.<name>.mergeOptions` and `merge.*` say. */
const MERGE = ["merge", "--commit", "--no-squash", "--no-verify-signatures", "--no-edit"] as const;
const AS_RUNNER = "-c user.name=runner -c user.email=runner@seats.sharednet";
/** A merge check that does not end would hold every merge after it, and the run's own end: then it is stopped, and has failed. In an image without a `timeout` that takes -k there is no limit. */
const CHECK_LIMIT_S = 600;
export const limited = (command: string, seconds: number) => `if timeout -k 1 9 true >/dev/null 2>&1; then timeout -k 10 ${seconds} sh -c ${quote(command)}; else ${command}\nfi`;
/** A command of the run's with a mark in its environment, by which it and all it started are found when the run is stopped. */
export const marked = (command: string, mark?: string) => mark ? `env SHAREDNET_CHECK=${quote(mark)} sh -c ${quote(command)}` : command;
export const stopMarked = (mark: string) => `for p in /proc/[0-9]*; do tr '\\0' '\\n' < "$p/environ" 2>/dev/null | grep -qxF ${quote(`SHAREDNET_CHECK=${mark}`)} && kill -9 "\${p#/proc/}" 2>/dev/null; done; true`;
/** In main another git (an editor's, a person's) may hold the lock for a moment, and somebody may just be saving a file: how often, and how long after each, it is tried again. */
const TRIES = 20, WAIT_MS = 500;
/** What a person may be in the middle of in main, by what git keeps in .git until it is over. */
const MIDDLE_OF: Record<string, string> = { "rebase-merge": "rebase", "rebase-apply": "rebase", MERGE_HEAD: "merge", CHERRY_PICK_HEAD: "cherry-pick", REVERT_HEAD: "revert" };
/**
 * What is not settled in the folder this runs in, NUL between: "r" when a rebase has stopped, "a" when `git am` has, "b" while a `git bisect` runs; then each file git still calls unmerged,
 * after "m" when it holds git's markers or cannot be read, "g" when it is not there, "d" when a folder is, "-" else. The names go from
 * git to the loop: a command holds 128 KB, and with more of them than that this would find nothing.
 */
const UNSETTLED = `[ ! -e .git/BISECT_LOG ] || printf 'b\\0'; if [ -e .git/rebase-apply/applying ]; then printf 'a\\0'; elif [ -d .git/rebase-merge ] || [ -d .git/rebase-apply ]; then printf 'r\\0'; fi; ${GIT} diff --name-only -z --diff-filter=U | xargs -0 -r sh -c 'for f; do if [ -h "$f" ]; then s=-; elif [ -d "$f" ]; then s=d; elif [ ! -e "$f" ]; then s=g; else grep -qE "^(<{7,}|>{7,})( |$)" -- "$f"; if [ $? = 1 ]; then s=-; else s=m; fi; fi; printf "%s%s\\0" "$s" "$f"; done' sh`;
/** Why what a seat did cannot go in as it is; `files` when it is for them, and git had no part in it. */
interface Barred { files: string[]; output: string }
const insideSaid = (inside: string[]): Barred => ({ files: inside, output: `${listed(inside)} is a git repository of its own inside the workspace, or a \`git worktree\`, and git takes none of the files in one. If it is not part of the work, name it in .gitignore, or take it away (a worktree with \`git worktree remove\`); files of the team's that went with it come back with \`git checkout -- <folder>\`. If it is, remove its .git. If you committed it, also \`git rm -r -f --cached\` it.` });
const listed = (files: readonly string[], most = 6) => files.slice(0, most).join(", ") + (files.length > most ? ` and ${files.length - most} more` : "");
/** More files than a command is told with that names each. */
const MANY = 20;

/**
 * `run` names the run in the refs it leaves. `outside`: what the run itself keeps in main, its record: not the team's work. `mark`: see
 * `marked`. `writing`: the files of its copy that programs of a seat's have open for writing now. `say`: to the one who started the run, at once.
 */
export interface OwnOptions { mergeCheck: string | null; now: () => number; run: string; outside?: readonly string[]; checkLimitS?: number; sleep?: (ms: number) => Promise<void>; mark?: string; writing?: (seat: string) => Promise<readonly string[]>; say?: (line: string) => void }

/** The copy in which the runner merges, among the seats': a name no seat can have. */
export const MERGES = ".merges";

export class SeatWorkspaces {
  /** Turns waiting to be merged; `landing` while some are. */
  private waiting: Offer[] = [];
  private landing = false;
  /** What writes into main or reads it whole, one after the other: what has passed, a check, a probe (see onMain). */
  private queue: Promise<unknown> = Promise.resolve();
  /** The run is being stopped by hand (see halt). */
  private halted = false;
  /** Seats whose turn's end is being committed in their copy: the next turn starts after that, not after the merge. */
  private readonly committing = new Map<string, Promise<unknown>>();
  /** What of main each seat's copy last took in. */
  private readonly taken = new Map<string, string>();
  /** The commits of turns that were merged, and whose turn each is. */
  private readonly merges = new Map<string, { seat: string; turn: number }>();
  /** The files that the hand-in check's undoing took out of main again, by the seat whose they were. */
  private readonly undid = new Map<string, Set<string>>();
  /** Each seat's commit that was last given to main, or that its turn started from. */
  private readonly given = new Map<string, string>();
  /** Where each seat's turn started, and the last commit in which the seat itself changed something. */
  private readonly from = new Map<string, string>();
  private readonly of = new Map<string, string>();
  /** Paths in each seat's copy that go into a commit only when the seat itself adds them. */
  private readonly out = new Map<string, Set<string>>();
  /** After `finish`: the seats of whose copy something is in no ref, and what, where that is known. */
  readonly notKept = new Map<string, string[]>();
  /** Each seat's last commit of which main has everything. */
  private readonly allIn = new Map<string, string>();
  /** Each seat's turns that are merged or wait to be, with the commit; and those of them that it took out of its copy since its last turn ended. */
  private readonly gave = new Map<string, Array<{ turn: number; commit: string }>>();
  private readonly lost = new Map<string, Map<string, number>>();
  /** Where taking in main ended in a conflict: that state of main, and the files that git then marked. */
  private readonly met = new Map<string, { main: string; files: Set<string> }>();
  /** What was in main before the run and is in no commit: what git ignored there, and the run's own files. No merge may touch it. */
  private owners = new Set<string>();
  /** Of these, the run's own. */
  private records = new Set<string>();
  /** The folders those are in. */
  private above = new Set<string>();
  /** Main's HEAD as the runner last saw it, on which its own copy builds. */
  private at = "";
  private started = "";
  /** The branch main was on as the run started, "" for none: what the team does goes there and nowhere else. */
  private branch = "";
  /** The refs and commits that hold files of main's as somebody had left them, which the team changed too; and which files those are. */
  private readonly changed = new Map<string, string[]>();
  /** Such refs that were there before the run: another run's. */
  private keptBefore = new Set<string>();
  /** What seats left beside their last states: branches of their own, stashes. */
  private readonly besides: string[] = [];
  /** Submodules that nobody had checked out in main: empty folders. */
  private links: string[] = [];
  /** Commits on a branch of its own that a seat has heard are not merged: once is enough. */
  private readonly heard = new Set<string>();
  private readonly sh: Shell;
  private readonly paths: { main: string; seats: string; merges: string };
  private readonly options: OwnOptions;

  /** `merges`: the copy in which the runner merges. Beside the seats' unless it is said. */
  constructor(sh: Shell, paths: { main: string; seats: string; merges?: string }, options: OwnOptions) {
    this.sh = sh;
    this.paths = { merges: `${paths.seats}/${MERGES}`, ...paths };
    this.options = options;
  }

  copy(seat: string): string {
    return `${this.paths.seats}/${seat}`;
  }

  /** Main's marks set where it stands, there and in the copy for the merges: what a seat's first turn starts from. The copies are the caller's to make. */
  async prepare(): Promise<void> {
    await this.begin();
    const { main, merges: copy } = this.paths;
    await this.leaveOut(copy);
    // Somebody may have committed in main since the copies were made.
    const noted = [await this.fetch(copy, main, this.at)];
    for (const dir of [copy, main]) for (const ref of [MAIN_REF, START_REF]) noted.push(await this.git(dir, ["update-ref", ref, this.at]));
    const failed = noted.find(({ code }) => code !== 0);
    if (failed) throw localError("workspace_failed", `git could not write in the workspace's repository: ${tail(failed)}`);
    await this.back(this.at);
  }

  /**
   * What a copy has that is nobody's work, or that git ignored in it as the run began, stays out of what git takes from it. A
   * `git bisect` that the person has not ended came with the copy, and is no seat's to end.
   */
  private async leaveOut(dir: string): Promise<void> {
    await this.sh(`rm -f ${quote(dir)}/.git/BISECT_*`);
    await this.sh(leaveOut(dir, [...LEFT_BEHIND, ...(this.options.outside ?? []).map((path) => `/${path}`)]));
  }

  /** Where main stands as the run starts, and what in it is nobody's but the person's. */
  private async begin(): Promise<void> {
    const ignored = await this.startsFrom();
    this.started = this.at = await this.head(this.paths.main);
    this.branch = await this.on();
    this.keptBefore = new Set(await this.keptRefs());
    this.records = new Set((this.options.outside ?? []).map((path) => path.replace(/\/$/u, "")));
    this.owners = new Set([...ignored.map((path) => path.replace(/\/$/u, "")), ...this.records]);
    this.above = new Set([...this.owners].flatMap((path) => upTo(path).slice(0, -1)));
  }

  /**
   * What both layouts start from: a repository with a commit, and in it everything committed or ignored. What the team does is written
   * over main, and put back to a commit, so what is in none would be lost. Asked twice: on the person's machine, before a Room is
   * opened, and where the run's git works. The names of what git ignores there are said back. `line`: whether to say how to settle a file
   * that git takes for unchanged only by the time and size it has noted.
   */
  async startsFrom(line = true): Promise<string[]> {
    const main = this.paths.main, outside = this.options.outside ?? [];
    if ((await this.git(main, ["rev-parse", "-q", "--verify", "HEAD"])).code === 1) throw localError("workspace_failed", `--workspaces own starts from what is committed, and the repository has no commit yet: commit what is there, ${SHARED_INSTEAD}.`);
    this.links = await this.noneInside();
    // Of a file that git was told to leave alone it says nothing below, whatever is in it; nor does it take what a seat changes there.
    const alone = names((await this.git(main, ["ls-files", "-v", "-z"])).stdout).flatMap((entry) => (/^(?:S|[a-z]) /u.test(entry) ? [entry.slice(2)] : []));
    const there = alone.length ? names((await this.sh(`cd ${quote(main)} && ${GIT} ls-files -v -z | tr '\\n\\0' '\\001\\n' | LC_ALL=C sed -n -e 's/^S //p' -e 's/^[a-z] //p' | tr '\\001\\n' '\\n\\0' | xargs -0 -r sh -c 'for f; do { [ ! -e "$f" ] && [ ! -h "$f" ]; } || printf "%s\\0" "$f"; done' sh`)).stdout) : [];
    if (there.length) throw localError("workspace_failed", `--workspaces own starts from what is committed, and git was told not to look at ${listed(there)} (git update-index --skip-worktree or --assume-unchanged), so what is changed there is in no commit. Take that back (git update-index --no-skip-worktree <file>, then --no-assume-unchanged) and commit or undo what is changed, ${SHARED_INSTEAD}.`);
    // Every file by its name: an older git names a folder also when all in it is left out here.
    const asked = [...IGNORED, "--untracked-files=all", "--", ".", ...LEFT_BEHIND.map((folder) => `:(exclude,glob)**/${folder}**`), ...outside.map((path) => `:(exclude,literal)${path}`)];
    const state = await this.git(main, asked);
    if (state.code !== 0) throw localError("workspace_failed", `--workspaces own starts from what is committed in the workspace, and git did not say what is: ${tail(state)}`);
    const isIgnored = (entry: string) => entry.startsWith("!! "), entries = names(state.stdout);
    const loose = entries.filter((entry) => !isIgnored(entry)).map((entry) => entry.slice(3));
    if (loose.length) throw localError("workspace_failed", `--workspaces own starts from what is committed, and writes over the rest: everything here has to be committed or ignored first. Not yet: ${listed(loose)}.`);
    // The copies' files are new to git, which reads each of them then. So it does here with a copy of the index whose own time is before all the
    // times in it. What differs only then, such as line ends that a later .gitattributes has other rules for, would be in every seat's turn.
    const anew = await this.sh(`cd ${quote(main)} && d=$(mktemp -d) && cp "$(${GIT} rev-parse --git-path index)" "$d/index" && touch -t 197001020000 "$d/index" && GIT_INDEX_FILE=$d/index ${GIT} ${asked.map(quote).join(" ")}; code=$?; rm -rf "$d"; exit $code`);
    const differ = anew.code === 0 ? names(anew.stdout).filter((entry) => !isIgnored(entry)).map((entry) => entry.slice(3)) : [];
    if (differ.length) throw localError("workspace_failed", `--workspaces own starts from what is committed, and writes over the rest: everything here has to be committed or ignored first. Not yet: ${listed(differ)}.${line ? " `git status` does not show it, as it goes by the time and size of a file and has not read it again. Mostly it is line ends, which .gitattributes now has a rule for: `git add --renormalize .` and a commit settle that." : ""}`);
    return entries.filter(isIgnored).map((entry) => entry.slice(3));
  }

  /**
   * A repository inside the workspace stops the run before it starts: git takes none of its files, so what a seat changes in one would reach
   * nobody, and go with the copy. A submodule that nobody has checked out is an empty folder: these are said back.
   */
  private async noneInside(): Promise<string[]> {
    const main = this.paths.main;
    const [tracked, loose] = await Promise.all([this.git(main, ["ls-files", "-z", "--stage"]), this.git(main, ["ls-files", "-z", "--others", "--exclude-standard"])]);
    const links = names(tracked.stdout).filter((entry) => entry.startsWith("160000 ")).map((entry) => entry.slice(entry.indexOf("\t") + 1));
    const there = await Promise.all(links.map(async (path) => (await this.sh(`[ -e ${quote(`${main}/${path}/.git`)} ]`)).code === 0));
    const inside = [...links.filter((_, at) => there[at]), ...names(loose.stdout).filter((path) => path.endsWith("/"))];
    if (inside.length) throw localError("workspace_failed", `--workspaces own cannot carry what the agents change inside a git repository that is in the workspace: ${listed(inside)}. Take it out for the run, ${SHARED_INSTEAD}.`);
    return links;
  }

  /** The branch main is on, "" when it is on none. */
  private async on(): Promise<string> {
    return (await this.git(this.paths.main, ["symbolic-ref", "-q", "HEAD"])).stdout.trim();
  }

  /** Before anything is written into main: a person may have switched to another branch there meanwhile, or be in the middle of a merge, and that is no place for the team's work. */
  private async staysPut(): Promise<void> {
    const main = this.paths.main, short = (ref: string) => ref.replace(/^refs\/heads\//u, ""), its = this.branch ? short(this.branch) : this.at;
    const asked = await this.sh(`cd ${quote(`${main}/.git`)} && for f in ${Object.keys(MIDDLE_OF).join(" ")}; do [ ! -e "$f" ] || echo "$f"; done`), [middle] = lines(asked.stdout).map((name) => MIDDLE_OF[name]);
    if (asked.code !== 0) throw new Error(`the workspace could not be looked at: ${tail(asked)}`);
    if (middle) throw new Error(`a ${middle} that somebody began in the workspace is not finished. Nothing of the team's goes into it before that is done, or dropped: git ${middle} --abort`);
    const on = await this.on();
    if (on === this.branch && (on || (await this.git(main, ["merge-base", "--is-ancestor", this.at, "HEAD"])).code === 0)) return;
    throw new Error(`the workspace is now on ${on ? `the branch ${short(on)}` : "a commit of its own"}, and the team's work goes to ${its}. Nothing goes into it until it is back there: git checkout ${its}`);
  }

  /** The commit that the team's work in main ends with: what has merged there, and what a person has committed on top of it. */
  private async tip(): Promise<string> {
    const main = this.paths.main, its = await this.head(main, this.branch || "HEAD");
    // On no branch, main may be somewhere else by now.
    return its && (this.branch || (await this.git(main, ["merge-base", "--is-ancestor", MAIN_REF, its])).code === 0) ? its : this.head(main, MAIN_REF);
  }

  /**
   * At a turn's start: what has come into main since, merged into the seat's copy. Null when that went through (or there
   * was nothing); otherwise what to tell the seat first. A copy where a conflict or a rebase is not settled is left as it is, and
   * the seat is reminded.
   */
  async takeIn(seat: string): Promise<string | null> {
    const dir = this.copy(seat);
    await this.committing.get(seat);
    if (!this.taken.has(seat)) await this.leaveOut(dir);
    const open = await this.unsettled(seat);
    if (open) return `Until this is settled in your workspace, nothing of yours is merged and nothing of the others' comes in. ${open.output}`;
    const strayed = await this.strayed(seat);
    if (strayed) return `Nothing of yours is merged and nothing of the others' comes in as your workspace is now. ${strayed.output}`;
    this.met.delete(seat);
    await this.commit(dir, seat, `${seat}: before taking in main`);
    const main = await this.tip(), fetched = await this.fetch(dir, this.paths.main, main);
    if (fetched.code !== 0) return `What the others merged could not be fetched into your workspace. Git said:\n${tail(fetched)}`;
    const writing = await this.writing(seat, main);
    if (writing.length) return `What the others merged since your last turn is not in your workspace yet: they changed ${listed(writing)}, which a program you left running still writes to. git would put another file in its place, and what the program writes after that would be lost. It comes in at the start of a turn of yours once that program has ended. If it has long to go, let it write to a file that nobody else has.`;
    this.taken.set(seat, main);
    await this.git(dir, ["update-ref", TAKEN_REF, main]);
    const rules = names((await this.git(dir, ["diff", "--name-only", "-z", "--no-renames", "HEAD", main, "--", ".gitignore", ":(glob)**/.gitignore"])).stdout).length > 0;
    const had = rules ? await this.ignored(seat) : [], lay = await this.aside(seat, dir, main);
    const merged = await this.git(dir, [...MERGE, "--ff", main], seat), aside = await this.came(dir, lay);
    const shown = rules ? await this.stillOut(seat, had) : [];
    const news = [
      ...(aside.length ? [`The others handed in ${listed(aside.map(([path]) => path))}, where you had something that git ignores. Yours is ${listed(aside.map(([, now]) => now))} now.`] : []),
      ...(shown.length ? [`The others changed what .gitignore names. ${listed(shown)}, which git ignored in your copy, still goes into no turn of yours: \`git add -f\` it if it belongs into the team's work.`] : []),
    ].join(" ");
    const head = await this.head(dir);
    this.given.set(seat, head);
    this.from.set(seat, head);
    if (merged.code === 0) return news || null;
    const conflict = await this.unsettled(seat, main);
    return (news && `${news}\n`) + (conflict
      ? `What the others merged since your last turn conflicts with your changes in ${listed(conflict.files)} (git's --ours is yours, --theirs is theirs). Nothing of yours is merged while a conflict is left. ${conflict.output} Git said:\n${tail(merged)}`
      : `What the others merged since your last turn could not be merged into your workspace. Git said:\n${tail(merged)}`);
  }

  /**
   * What git has no part of in a copy and what lies in the way of what `main` brings: git would write over it without a word, or delete a
   * whole folder for a file of that name. Moved beside, with its old and new name; back where it was when nothing came there after all.
   */
  private async aside(seat: string, dir: string, main: string): Promise<Array<[path: string, now: string]>> {
    // `t`: what is in the way of the file: a file or a link where the path has a folder, the uppermost; or what is at the path itself.
    const moved = names((await this.sh(`cd ${quote(dir)} && base=$(${GIT} merge-base HEAD ${quote(main)}) && export base && ${GIT} diff --name-only -z --no-renames --diff-filter=A HEAD ${quote(main)} | xargs -0 -r sh -c 'for f; do
t=; g=$f; while case "$g" in */*) g="\${g%/*}";; *) false;; esac; do if [ -h "$g" ] || { [ -e "$g" ] && [ ! -d "$g" ]; }; then t=$g; fi; done
if [ -z "$t" ] && { [ -h "$f" ] || [ -e "$f" ]; }; then t=$f; [ "$(git hash-object --no-filters -- "$f" 2>/dev/null)" != "$(git rev-parse ${main}:"$f")" ] || t=; fi
[ -n "$t" ] && [ "$(git rev-parse -q --verify "$base:$f")" != "$(git rev-parse ${main}:"$f")" ] || continue
n=$t.mine; i=2; while [ -e "$n" ] || [ -h "$n" ]; do n=$t.mine$i; i=$((i+1)); done
if [ -z "$(git --literal-pathspecs ls-files -- "$t" | head -n 1)" ]; then mv -- "$t" "$n"
elif [ -d "$t" ] && [ ! -h "$t" ]; then git --literal-pathspecs ls-files -z --others -- "$t" | t=$t n=$n xargs -0 -r sh -c '"'"'for p; do to=$n/"\${p#"$t"/}"; mkdir -p -- "\${to%/*}" && mv -- "$p" "$to"; done'"'"' sh; [ -e "$n" ]
else false; fi && printf "%s\\0%s\\0" "$t" "$n"; done' sh`)).stdout);
    const pairs = moved.flatMap((path, at): Array<[string, string]> => (at % 2 ? [] : [[path, moved[at + 1]!]]));
    await this.keepOut(seat, pairs.map(([, now]) => now));
    return pairs;
  }

  /** Of these, the ones in whose place something has come. The others go back. */
  private async came(dir: string, pairs: ReadonlyArray<[path: string, now: string]>): Promise<Array<[path: string, now: string]>> {
    const back = await Promise.all(pairs.map(async ([path, now]) => (await this.sh(`cd ${quote(dir)} && [ ! -e ${quote(path)} ] && [ ! -h ${quote(path)} ] && mv -- ${quote(now)} ${quote(path)}`)).code === 0));
    return pairs.filter((_, at) => !back[at]);
  }

  /** What git ignored in the copy, and does not since the others changed a .gitignore: a key's copy may be among it. It stays out of the seat's turns. */
  private async stillOut(seat: string, had: readonly string[]): Promise<string[]> {
    const dir = this.copy(seat), now = new Set(await this.ignored(seat)), loose = names((await this.git(dir, ["ls-files", "-z", "--others", "--exclude-standard"])).stdout);
    const shown = had.filter((path) => !now.has(path) && loose.some((file) => file === path || (path.endsWith("/") && file.startsWith(path))));
    await this.keepOut(seat, shown);
    return shown;
  }

  /** These paths, out of what git takes from the copy from now on: also where a .gitignore has a `!` for them, which goes before what is said here. */
  private async keepOut(seat: string, paths: readonly string[]): Promise<void> {
    const dir = this.copy(seat);
    this.out.set(seat, new Set([...this.out.get(seat) ?? [], ...paths.map((path) => path.replace(/\/$/u, ""))]));
    const patterns = paths.filter((path) => !path.includes("\n")).map((path) => `/${path.replace(/[\\*?[]/gu, "\\$&").replace(/ $/u, "\\ ")}`);
    // A command holds 128 KB.
    for (let at = 0; at < patterns.length; at += 100) await this.sh(`mkdir -p ${quote(`${dir}/.git/info`)} && printf '%s\\n' ${patterns.slice(at, at + 100).map(quote).join(" ")} >> ${quote(`${dir}/.git/info/exclude`)}`);
  }

  /** Of the files that `main` changes in the seat's copy, those that a program of the seat's still writes to: git puts a new file in the place of each. */
  private async writing(seat: string, main: string): Promise<string[]> {
    if (!this.options.writing) return [];
    const theirs = names((await this.git(this.copy(seat), ["diff", "--name-only", "-z", "--no-renames", `HEAD...${main}`])).stdout);
    if (!theirs.length) return [];
    const open = new Set(await this.options.writing(seat));
    return theirs.filter((file) => open.has(file));
  }

  /**
   * What of a conflict, or of a rebase, is not settled in a seat's copy, and how it is: null when nothing is. Whoever began it, its
   * markers are nobody's work; and where git cannot mark a file (a binary one, one that a side deleted) it leaves one side there, which
   * would go in over the other as if the seat had chosen it. `main`: the seat has just met that state of main.
   */
  async unsettled(seat: string, main?: string): Promise<Barred | null> {
    const dir = this.copy(seat), met = this.met.get(seat);
    // Git's own markers name the commit: with it they are told from any the file is about, also once the seat has added or committed them, or moved the file.
    const added = met ? `; ${GIT} grep --untracked -lz -F -e '>>>>>>> ${met.main}' | xargs -0 -r printf 'm%s\\0'` : "";
    const read = await this.sh(`cd ${quote(dir)} && { ${UNSETTLED}${added}; }`), said = names(read.stdout);
    if (read.code !== 0) return { files: [], output: `Git could not be asked what is open in it:\n${tail(read)}` };
    const marked = [...new Set(said.filter((entry) => entry.startsWith("m")).map((entry) => entry.slice(1)))];
    if (main) this.met.set(seat, { main, files: new Set(marked) });
    // Marked when it came and not any more: the seat has settled it, also where it chose one side whole.
    const bare = said.filter((entry) => entry.startsWith("-")).map((entry) => entry.slice(1)).filter((name) => !met?.files.has(name));
    const sided = bare.length ? await this.sided(dir, bare) : [];
    // A file where the other side has a folder: git before 2.34 leaves its name unmerged, newer ones the name it now has.
    for (const entry of said) if (entry.startsWith("d")) sided.push([entry.slice(1), "a folder here, a file on the other side: git has put that beside it, as <file>~<its commit>"]);
    const words = [
      ...(marked.length ? [`${listed(marked)} ${marked.length > 1 ? "hold" : "holds"} both sides between <<<<<<< and >>>>>>>, or one of those marks alone: settle what is between them and take the marks out.`] : []),
      ...(sided.length ? [`Git cannot put both sides into one file for ${listed(sided.map(([name, side]) => `${name} (${side})`))}. For each: \`git add -- <file>\` keeps what is there, \`git checkout --ours -- <file>\` or \`--theirs\` and then \`git add\` takes that side, \`git rm -- <file>\` deletes it.`] : []),
      ...(said.includes("b") ? ["A `git bisect` is running, and a commit or a merge would move it: end it with `git bisect reset`."] : []),
      ...(said.includes("a") ? ["A `git am` has stopped halfway: go on with `git am --continue`, or drop it with `git am --abort`."] : []),
      ...(said.includes("r") ? ["A rebase has stopped halfway: go on with `git rebase --continue`, or drop it with `git rebase --abort`."] : []),
    ];
    return words.length ? { files: [...marked, ...sided.map(([name]) => name)], output: words.join(" ") } : null;
  }

  /**
   * The seat has checked out another branch of the person's, or one made from it, perhaps only to look: what is there is not its work, and
   * would go into the team's with all that this branch has. Null when it has not. `own`: whether it did something there.
   */
  async strayed(seat: string): Promise<{ own: boolean; output: string } | null> {
    if (!this.branch) return null;
    const { main } = this.paths, dir = this.copy(seat), on = (await this.git(dir, ["symbolic-ref", "-q", "HEAD"])).stdout.trim();
    if (on === this.branch) return null;
    const tip = await this.tip(), since = lines((await this.git(dir, ["rev-list", "HEAD", `^${this.taken.get(seat) ?? this.started}`])).stdout);
    if (!since.length) return null;
    const theirs = new Set(lines((await this.git(main, ["rev-list", "--branches", "--remotes", "--tags", `^${tip}`])).stdout)), [its] = since.filter((commit) => theirs.has(commit));
    if (!its) return null;
    const what = (await this.git(dir, ["log", "-1", "--format=%h %s", its])).stdout.trim(), short = this.branch.replace(/^refs\/heads\//u, "");
    const own = since.some((commit) => !theirs.has(commit)) || (await this.git(dir, ["status", "--porcelain"])).stdout.trim() !== "";
    return { own, output: `You have ${on ? `the branch ${on.replace(/^refs\/heads\//u, "")}` : "another commit"} checked out, with commits that are not in ${short}, which is the team's, and that were there before you, such as "${what}". Go back: \`git checkout ${short}\`. If that work belongs into the team's, merge it there; if only yours does, \`git cherry-pick\` it there.` };
  }

  /** Of these unmerged files, those that are one side of the conflict as it was, and which. */
  private async sided(dir: string, files: readonly string[]): Promise<Array<[name: string, side: string]>> {
    const [staged, ours, theirs] = await Promise.all([["ls-files", "-z", "-u"], ["diff", "--name-status", "-z", "--no-renames", "--ours"], ["diff", "--name-status", "-z", "--no-renames", "--theirs"]].map((args) => this.git(dir, args)));
    const has = new Set(names(staged!.stdout).map((entry) => entry.slice(entry.indexOf("\t") - 1)));
    // Pairs: a letter, then the name. U says only that it is unmerged; any other, that the file there is not that side's.
    const other = ({ stdout }: { stdout: string }) => new Set(names(stdout).filter((_, at, all) => at % 2 === 1 && all[at - 1] !== "U"));
    const notOurs = other(ours!), notTheirs = other(theirs!);
    return files.flatMap((name): Array<[string, string]> => {
      const [mine, others] = [has.has(`2\t${name}`), has.has(`3\t${name}`)], gone = has.has(`1\t${name}`) ? "deleted it" : "has no such file";
      if (mine && !notOurs.has(name)) return [[name, others ? "it is --ours" : `it is --ours; --theirs ${gone}`]];
      return others && !notTheirs.has(name) ? [[name, mine ? "it is --theirs" : `it is --theirs; --ours ${gone}`]] : [];
    });
  }

  /** At a turn's end: the seat's changes committed in its copy and merged into main, or why not. `cut`: the end of the run ended the turn. */
  async give(seat: string, turn: number, cut = false): Promise<Merge> {
    const asked = this.options.now();
    const committed = this.turnCommit(seat, `${seat}: turn ${turn}${cut ? ", cut short by the end of the run" : ""}`);
    this.committing.set(seat, committed.catch(() => undefined));
    const { commit, open, refused, dropped } = await committed;
    const more = { ...(cut ? { cut } : {}), ...(dropped.length ? { dropped } : {}) };
    const done = (outcome: MergeOutcome, with_: Partial<Merge> = {}): Merge => ({ seat, turn, outcome, files: [], output: "", wait_ms: 0, check_ms: 0, total_ms: this.options.now() - asked, ...more, ...with_ });
    if (refused) return done("refused", refused);
    if (open) return done("unresolved", open);
    if (commit) {
      const of = commit === this.from.get(seat) ? this.of.get(seat) ?? commit : commit;
      this.of.set(seat, of);
      return this.offer(seat, turn, commit, asked, (outcome, with_) => done(outcome, { of, ...with_ }));
    }
    const elsewhere = (await this.elsewhere(seat)).filter(({ commit: one }) => !this.heard.has(one));
    for (const { commit: one } of elsewhere) this.heard.add(one);
    return done("nothing", elsewhere.length ? { branches: elsewhere.map(({ branch }) => branch) } : {});
  }

  /** The seat's branches with commits that are neither in what it has checked out nor in any ref of main's. */
  private async elsewhere(seat: string): Promise<Array<{ branch: string; commit: string }>> {
    const dir = this.copy(seat);
    const branches = lines((await this.git(dir, ["for-each-ref", "--no-merged", "HEAD", "--format=%(objectname) %(refname:lstrip=2)", "refs/heads"])).stdout).map((line) => ({ commit: line.slice(0, line.indexOf(" ")), branch: line.slice(line.indexOf(" ") + 1) }));
    const known = await Promise.all(branches.map(async ({ commit }) => (await this.git(this.paths.main, ["for-each-ref", "--count=1", "--contains", commit])).stdout !== ""));
    return branches.filter((_, at) => !known[at]);
  }

  /**
   * Commits that a seat made on no branch and then left (`git checkout --detach`), and that no branch of its copy has, nor what it has
   * checked out, also not as the same change: only git's log of where HEAD was names them. What main has too is not the seat's.
   */
  private async leftBehind(seat: string): Promise<string[]> {
    const dir = this.copy(seat), behind: string[] = [];
    const from = lines((await this.git(dir, ["log", "-g", "--format=%gs", "HEAD"])).stdout).flatMap((said) => /^checkout: moving from ([0-9a-f]{40,64}) to /u.exec(said)?.[1] ?? []);
    for (const commit of new Set(from)) {
      const [alone, others] = await Promise.all([[commit, "--not", "--branches", ...behind], ["--cherry-pick", "--right-only", "--no-merges", `HEAD...${commit}`]].map(async (args) => lines((await this.git(dir, ["rev-list", ...args])).stdout)));
      const its = new Set(others);
      if (alone!.some((one) => its.has(one)) && (await this.git(this.paths.main, ["for-each-ref", "--count=1", "--contains", commit])).stdout === "") behind.push(commit);
    }
    return behind;
  }

  /** What the seat changed, committed in its copy: the commit, null when main has it all; what is still `open` of a conflict; or why it could not be. */
  private async turnCommit(seat: string, message: string): Promise<{ commit: string | null; open?: Barred; refused?: Barred; dropped: number[] }> {
    const dir = this.copy(seat), open = await this.unsettled(seat);
    if (open) return { commit: null, open, dropped: [] };
    const strayed = await this.strayed(seat);
    if (strayed) return { commit: null, ...(strayed.own ? { refused: { files: [], output: strayed.output } } : {}), dropped: [] };
    const refused = await this.commit(dir, seat, message);
    if (refused) return { commit: null, refused, dropped: [] };
    const commit = await this.head(dir), taken = this.taken.get(seat);
    await this.drops(seat, this.given.get(seat), commit);
    // Not what a later step of the turn brought back.
    const lost = this.lost.get(seat) ?? new Map<string, number>();
    this.lost.delete(seat);
    const gone = lost.size ? new Set(lines((await this.git(dir, ["rev-list", ...lost.keys(), `^${commit}`])).stdout)) : new Set<string>();
    const dropped = [...new Set([...lost].filter(([one]) => gone.has(one)).map(([, turn]) => turn))];
    const had = taken !== undefined && (await this.git(dir, ["merge-base", "--is-ancestor", commit, taken])).code === 0;
    return { commit: had ? null : commit, dropped };
  }

  /** The seat's earlier turns that were in its copy at `had` and are not at `head` (`git reset`), though they are the team's: noted, for the seat to hear. */
  private async drops(seat: string, had: string | undefined, head: string): Promise<void> {
    const gave = this.gave.get(seat);
    if (!had || had === head || !gave?.length) return;
    const gone = new Set(lines((await this.git(this.copy(seat), ["rev-list", had, `^${head}`])).stdout));
    for (const { turn, commit } of gave) if (gone.has(commit)) this.lost.set(seat, (this.lost.get(seat) ?? new Map<string, number>()).set(commit, turn));
  }

  /** `--merge-on commit`: of the seats whose turns run, those that committed since the turn started or they were last asked; their commits merged into main. */
  async giveCommitted(running: ReadonlyArray<{ seat: string; turn: number }>): Promise<Merge[]> {
    // In a rebase, HEAD is on its way through commits that are none yet.
    const asked = this.options.now(), heads = lines((await this.sh(running.map(({ seat }) => {
      const git = quote(`${this.copy(seat)}/.git`);
      return `if [ -d ${git}/rebase-merge ] || [ -d ${git}/rebase-apply ]; then echo none; else git -C ${quote(this.copy(seat))} rev-parse -q --verify HEAD || echo none; fi`;
    }).join("; "))).stdout);
    const committed = running.map((turn, at) => ({ ...turn, head: heads[at] })).filter(({ seat, head }) => head && head !== "none" && head !== this.given.get(seat));
    return (await Promise.all(committed.map(async ({ seat, turn, head }) => {
      const met = this.met.get(seat), had = this.given.get(seat);
      this.given.set(seat, head!);
      await this.drops(seat, had, head!);
      if (await this.strayed(seat)) return [];
      // A conflict committed with its markers waits for the turn's end, which says so.
      if (met && (await this.git(this.copy(seat), ["grep", "-q", "-F", "-e", `>>>>>>> ${met.main}`, head!])).code === 0) return [];
      return [await this.offer(seat, turn, head!, asked, (outcome, with_) => ({ seat, turn, outcome, files: [], output: "", wait_ms: 0, check_ms: 0, total_ms: this.options.now() - asked, of: head!, commit: true, ...with_ }))];
    }))).flat();
  }

  private offer(seat: string, turn: number, commit: string, asked: number, done: (outcome: MergeOutcome, with_: Partial<Merge>) => Merge): Promise<Merge> {
    const gave = this.gave.get(seat) ?? [], one = { turn, commit };
    this.gave.set(seat, gave);
    gave.push(one);
    const back = () => void gave.splice(gave.indexOf(one), 1);
    return new Promise<Merge>((resolve, reject) => {
      this.waiting.push({ seat, turn, commit, asked, settle: (outcome, with_) => resolve(done(outcome, with_)), fail: reject });
      void this.landWaiting();
    }).then((merge) => {
      if (merge.outcome !== "merged") back();
      if (merge.outcome === "merged" || merge.outcome === "nothing") this.allIn.set(seat, commit);
      return merge;
    }, (error: unknown) => {
      back();
      throw error;
    });
  }

  /** What writes into main or reads it whole, one after the other: nothing goes in while a check reads it. */
  onMain<T>(work: () => Promise<T>): Promise<T> {
    const done = this.queue.then(async () => {
      await this.staysPut();
      return work();
    });
    this.queue = done.catch(() => undefined);
    return done;
  }

  /** The one who started the run stops it: what waits to be merged is not any more, it stays its seat's. */
  halt(): void {
    this.halted = true;
  }

  /** Files that the team changed too, as somebody had them in main: noted for the end, and said at once, as they see another file there now. */
  private keeps(ref: string, files: string[]): void {
    this.changed.set(ref, files);
    this.options.say?.(`${listed(files)} in the workspace ${files.length > 1 ? "have" : "has"} the team's version now. As somebody had changed ${files.length > 1 ? "them" : "it"} there: git show ${ref}:<file>`);
  }

  private async differ(dir: string, from: string, to: string): Promise<string[]> {
    return names((await this.git(dir, ["diff", "--name-only", "-z", "--no-renames", from, to])).stdout);
  }

  /** All that waits, together; then all that came meanwhile. */
  private async landWaiting(): Promise<void> {
    if (this.landing) return;
    this.landing = true;
    while (this.waiting.length) {
      const batch = this.waiting.splice(0);
      await this.land(batch).catch((error: unknown) => batch.forEach((offer) => offer.fail(error)));
    }
    this.landing = false;
  }

  /**
   * The batch merged in the runner's copy, on what main has, then one check there; what passes goes into main. When it fails, each
   * half goes by itself, the second on top of what went in of the first; when all of the first did, the second is known to fail
   * (`fails`), and is halved without a check of the whole. One bad merge among n costs about log2(n) checks, none costs one; no merge
   * is kept out without a check of its own. An offer that did not merge is settled only when the check passes, as what it conflicts
   * with may be what the check fails on. Whether the check kept any out is returned.
   */
  private async land(batch: readonly Offer[], fails = false): Promise<boolean> {
    const copy = this.paths.merges, began = this.options.now();
    if (this.halted) return this.leave(batch);
    await this.follow();
    const went: Array<{ offer: Offer; files: string[]; commit: string }> = [], stayed: Array<{ offer: Offer; settle: () => void }> = [];
    for (const offer of batch) {
      const result = await this.merge(offer), waited = { wait_ms: began - offer.asked };
      if (result.outcome === "merged") went.push({ offer, files: result.files, commit: result.output });
      else stayed.push({ offer, settle: () => offer.settle(result.outcome, { ...result, ...waited }) });
    }
    // A check may leave the copy at another commit.
    const from = this.options.now(), made = await this.head(copy);
    const known = fails && went.length > 1;
    const limit = this.options.checkLimitS ?? CHECK_LIMIT_S;
    const check = !this.halted && went.length && this.options.mergeCheck && !known ? await this.check(limited(this.options.mergeCheck, limit)) : null;
    // Stopped with the run, the check has said nothing of what it ran on.
    if (this.halted) return this.leave(batch);
    const said = (offer: Offer) => ({ wait_ms: began - offer.asked, check_ms: check ? this.options.now() - from : 0, batch: went.length });
    if (known || (check && check.code !== 0)) {
      if (went.length > 1) {
        const half = batch.length >> 1, out = await this.land(batch.slice(0, half));
        return (await this.land(batch.slice(half), !out)) || out;
      }
      // What a stopped command leaves as its code depends on the image's timeout, and on how the command ends.
      const late = check!.code === 124 || ([137, 143].includes(check!.code) && this.options.now() - from >= limit * 1_000);
      const output = [tail(check!), ...(late ? [`It had not ended after ${limit / 60} min, and was stopped.`] : [])].filter(Boolean).join("\n");
      went[0]!.offer.settle("check_failed", { files: went[0]!.files, output, ...said(went[0]!.offer) });
      if (stayed.length) await this.land(stayed.map(({ offer }) => offer));
      return true;
    }
    // Somebody has committed there meanwhile: all of it again, on top of that.
    if (went.length && !(await this.onMain(() => this.write(made)))) return this.land(batch);
    for (const { offer, files, commit } of went) {
      this.merges.set(commit, offer);
      offer.settle("merged", { files, ...said(offer) });
    }
    for (const { settle } of stayed) settle();
    return false;
  }

  /** The run is being stopped: these are not merged, and stay their seats'. */
  private leave(batch: readonly Offer[]): boolean {
    for (const offer of batch) offer.settle("cut", {});
    return false;
  }

  /** The commit merged in the runner's copy; `output` is the merge commit, or git's words when there is none. */
  private async merge({ seat, turn, commit }: Offer): Promise<Pick<Merge, "outcome" | "files" | "output">> {
    const copy = this.paths.merges, before = await this.head(copy);
    // The commit itself: the seat may have gone on, and its HEAD be elsewhere.
    const fetched = await this.fetch(copy, this.copy(seat), commit);
    if (fetched.code !== 0) return { outcome: "refused", files: [], output: tail(fetched) };
    if ((await this.git(copy, ["merge-base", "--is-ancestor", commit, "HEAD"])).code === 0) return { outcome: "nothing", files: [], output: "" };
    const barred = await this.barred(commit);
    if (barred) return { outcome: "refused", ...barred };
    const merge = () => this.git(copy, [...MERGE, "--no-ff", "-m", `${seat}: turn ${turn}`, commit], seat);
    let merged = await merge();
    // Git also refuses where a folder that a check left, and git ignores, is in the place of a file.
    if (merged.code !== 0 && !(await this.conflicted(copy)).length) {
      await this.sh(`cd ${quote(copy)} && ${GIT} diff --name-only -z --no-renames --diff-filter=A HEAD...${quote(commit)} | xargs -0 -r ${GIT} --literal-pathspecs clean -ffdqx --`);
      merged = await merge();
    }
    if (merged.code === 0) {
      const files = names((await this.git(copy, ["diff", "--name-only", "-z", "HEAD^1", "HEAD"])).stdout);
      if (files.length) return { outcome: "merged", files, output: await this.head(copy) };
      // A turn that only took in what the others did brings nothing: no merge, and nothing to check.
      await this.back(before);
      return { outcome: "nothing", files, output: "" };
    }
    const conflicts = await this.conflicted(copy);
    await this.back(before);
    return { outcome: conflicts.length ? "conflict" : "refused", files: conflicts, output: tail(merged) };
  }

  /** A commit of another copy's, by its name: only protocol 2 gives out one that no ref names. */
  private fetch(dir: string, from: string, ...what: string[]): Promise<Awaited<ReturnType<Shell>>> {
    // A seat's tags are not the team's; what the person tags, the seats get.
    return this.git(dir, ["-c", "protocol.version=2", "fetch", "-q", ...(from === this.paths.main ? [] : ["--no-tags"]), from, ...what]);
  }

  private pause(ms: number): Promise<void> {
    return this.options.sleep ? this.options.sleep(ms) : new Promise((done) => setTimeout(done, ms));
  }

  /** The runner's copy, at what main has now: what the team merged, and what a person has committed there. */
  private async follow(): Promise<void> {
    await this.staysPut();
    const { main, merges: copy } = this.paths, there = await this.head(main);
    if (!there) throw new Error("git in the workspace does not say where it is");
    if (there !== this.at) {
      const fetched = await this.fetch(copy, main, there);
      if (fetched.code !== 0) throw new Error(`what is committed in the workspace could not be read: ${tail(fetched)}`);
      // The next merge is made on it, and a check that asks what changed is not to find the person's commit in the turn.
      for (const dir of [copy, main]) await this.git(dir, ["update-ref", MAIN_REF, there]);
    }
    await this.back(there);
    this.at = there;
  }

  /**
   * A check in the runner's copy, a second long at least. What it builds there stays for the next one, and a tool may tell by a file's size
   * and the second it was written in whether that still holds, as Python does: two versions of a file must not come within one second.
   */
  private async check(command: string): ReturnType<Shell> {
    const [done] = await Promise.all([this.sh(marked(`cd ${quote(this.paths.merges)} && ${command}`, this.options.mark)), this.pause(1_000)]);
    return done;
  }

  /** The runner's copy at a commit. What a check left there in files of git's, and beside them, goes; what git ignores, a build, stays. */
  private async back(commit: string): Promise<void> {
    // Nobody else has git at work there: a lock is one that a check left as it was stopped.
    const reset = `rm -f .git/index.lock; ${GIT} reset -q --hard ${quote(commit)}`;
    const done = await this.sh(`cd ${quote(this.paths.merges)} && { ${GIT} cherry-pick --quit 2>/dev/null; ${reset} 2>/dev/null || { ${GIT} ls-files -z | xargs -0 -r sh -c 'for f; do [ ! -d "$f" ] || [ -h "$f" ] || rm -rf -- "$f"; done' sh; ${reset}; }; } && { ${GIT} clean -ffdq >/dev/null 2>&1; true; }`);
    if (done.code !== 0) throw new Error(`the copy in which turns are merged could not be put back: ${tail(done)}`);
  }

  /**
   * A commit that has passed, into main, whole or not at all: the files that differ from what main has now are written there, and no other
   * is touched. False: somebody has committed there since, or is in the middle of something.
   */
  private async write(to: string): Promise<boolean> {
    const main = this.paths.main, from = this.at, fetched = await this.fetch(main, this.paths.merges, to);
    if (fetched.code !== 0) throw new Error(`git could not write in the workspace's repository: ${tail(fetched)}`);
    for (let tries = 1; ; tries += 1) {
      const done = await this.sh(this.writes(from, to));
      if (done.code === 0) {
        const [ref, ...files] = names(done.stdout);
        if (ref) this.keeps(ref, [...new Set(files)]);
        break;
      }
      if (done.code === 3) return false;
      if (tries === TRIES) throw new Error(`the workspace does not take in what the team has merged: ${tail(done)}`);
      await this.pause(WAIT_MS);
    }
    await this.git(this.paths.merges, ["update-ref", MAIN_REF, to]);
    this.at = to;
    return true;
  }

  /**
   * The script of `write`. It holds main's index lock from its first look to its last step, as any git that changes something does: so a
   * person who commits, stages or switches branches there in that moment is told that another git is at work, and never gets half of a merge.
   * All is done on a copy of the index, which takes the index's place at the end.
   *
   * Of the files that differ between the two commits, those that are not in main as in `from` somebody has changed there, or has put
   * something in their place. They are kept as refs/sharednet/changed/<the tree with them>, which is said back with their names. Then git
   * itself goes from that tree to `to`, and refuses where a file has changed again since it was kept: that is tried again. The branch is
   * moved last. When somebody has moved it meanwhile, which takes no lock, the files are put back as they were.
   */
  private writes(from: string, to: string): string {
    const git = `${GIT} --literal-pathspecs`, [team, differ, mine, kept, next] = ["team", "differ", "mine", "kept", "next"].map((name) => `.git/sharednet-${name}`) as [string, string, string, string, string];
    const each = (script: string) => `xargs -0 -r sh -c ${quote(`for f; do ${script}; done`)} sh`;
    // `up`: the file or link that is there where the path has a folder, the uppermost. Then it stands for all beneath it.
    const above = `up=; g=$f; while case "$g" in */*) g="\${g%/*}";; *) false;; esac; do if [ -h "$g" ] || { [ -e "$g" ] && [ ! -d "$g" ]; }; then up=$g; fi; done`;
    const head = `"$(${GIT} rev-parse -q --verify HEAD)"`, asTheyAre = `update-index -z --add --remove --replace --stdin < ${mine}`;
    return `cd ${quote(this.paths.main)} || exit 1
said=$({ set -C; : > .git/index.lock; } 2>&1) || { [ ! -e .git/index.lock ] || said='another git is at work there, such as a commit whose message is being written; or one was killed, and has left .git/index.lock'; echo "$said"; exit 4; }
trap 'rm -f .git/index.lock ${[team, differ, mine, kept, next].join(" ")}' EXIT
trap 'exit 1' HUP INT TERM
for f in ${Object.keys(MIDDLE_OF).join(" ")}; do [ ! -e ".git/$f" ] || exit 3; done
[ "$(${GIT} symbolic-ref -q HEAD)" = ${quote(this.branch)} ] && [ ${head} = ${from} ] || exit 3
export GIT_INDEX_FILE=${next}
ref= as=${from}
${[
      `cp .git/index ${next}`,
      `${git} diff --name-only -z --no-renames ${from} ${to} > ${team}`,
      // Changed, or staged; or there, and not git's.
      `{ ${[["diff"], ["diff", "--cached"]].map((args) => `xargs -0 -r ${git} ${args.join(" ")} --name-only -z --no-renames ${from} -- < ${team}`).join(" && ")} && xargs -0 -r ${git} ls-files -z --others -- < ${team}; } > ${differ}`,
      `{ ${each(`${above}; [ -z "$up" ] || printf "%s\\0" "$up"`)} < ${team} && ${each(`${above}; [ -n "$up" ] || printf "%s\\0" "$f"`)} < ${differ}; } > ${mine}`,
      `if [ -s ${mine} ]; then ${[
        `rm -f ${kept}`,
        `GIT_INDEX_FILE=${kept} ${git} read-tree ${from}`,
        `GIT_INDEX_FILE=${kept} ${git} ${asTheyAre}`,
        `tree=$(GIT_INDEX_FILE=${kept} ${git} write-tree)`,
        `if [ "$tree" != "$(${git} rev-parse ${from}^{tree})" ]; then ${[
          `as=$(${git} ${AS_RUNNER} commit-tree "$tree" -p ${from} -m 'Files in the workspace that the team changed too, as somebody had left them')`,
          `ref=refs/sharednet/changed/$(printf %.12s "$tree")`,
          `${git} update-ref "$ref" "$as"`,
        ].join(" && ")}; fi`,
        `${git} ${asTheyAre}`,
      ].join(" && ")}; fi`,
      `{ ${git} update-index -q --refresh >/dev/null 2>&1; ${git} read-tree -m -u "$as" ${to}; }`,
      `{ printf 'update HEAD ${to} ${from}\\nupdate ${MAIN_REF} ${to}\\n' | ${git} ${AS_RUNNER} update-ref -m 'sharednet: what the team merged' --stdin || { ${git} read-tree -m -u ${to} "$as"; [ ${head} = ${from} ] || exit 3; exit 1; }; }`,
      `mv -f ${next} .git/index`,
      `{ [ -z "$ref" ] || { printf '%s\\0' "$ref" && cat ${mine}; }; }`,
    ].join(" &&\n")}`;
  }

  /**
   * Why a commit may not go in, whatever git says of it, or null. A repository inside the seat's copy: git takes note of it, and none of
   * its files. And a file in the place of one that was in main before the run and in no commit: the merge would write over it. Such a
   * file may be a key, and what one commit holds stays in main's history when the next takes it out: so every commit that comes in is
   * looked at. The seat hears of it when its next turn has begun, and main has come in once more: so it is told a name for where its own
   * commits start, not the commit. From an older one, the others' work would count as its own.
   */
  private async barred(commit: string): Promise<Barred | null> {
    const copy = this.paths.merges, brought = await this.brought(copy, `HEAD...${commit}`);
    if (brought.inside.length) return insideSaid(brought.inside);
    const files = [...new Set([...brought.files.filter((file) => this.above.has(file)), ...await this.owned(copy, "HEAD", commit)])];
    // Of more files than one would name, all that the seat had added is taken back: what git ignores is not added again when its turn ends.
    const own = `"$(git merge-base HEAD ${TAKEN_REF})"`;
    const back = files.length > MANY ? `\`git reset -q ${own}\`; what else of your work git ignores you then have to add again` : `\`git reset --soft ${own}\`, then \`git rm -q --cached --ignore-unmatch -- ${files.map((file) => (/^[\w./-]+$/u.test(file) ? file : quote(file))).join(" ")}\``;
    return files.length ? { files, output: `${listed(files)} was there before the run and git ignored it, so it is not the team's, and no commit that holds it goes in. Make your commits since one without it: ${back}. The file itself stays where it is, and the rest is committed when your turn ends.` } : null;
  }

  /**
   * The files that the commits since `from` hold in the place of what git ignored in main before the run: by what each commit changed,
   * whatever is in them. In a folder that git ignored whole, only those that are there: a new one, such as a result that a seat hands in
   * with `git add -f`, is in nobody's way.
   */
  private owned(dir: string, from: string, commit: string): Promise<string[]> {
    return this.persons(`cd ${quote(dir)} && ${GIT} rev-list ${quote(`${from}..${commit}`)} | ${GIT} diff-tree --stdin -r -m --root -z --name-only --no-commit-id --no-renames --diff-filter=d`);
  }

  /** Of the files that a command prints, NUL between, those that hold the place of what git ignored in main before the run. */
  private async persons(its: string): Promise<string[]> {
    const main = quote(this.paths.main), at = (file: string, among: ReadonlySet<string>) => upTo(file).some((path) => among.has(path));
    const all = [...new Set(names((await this.sh(its)).stdout))].filter((file) => at(file, this.owners));
    const sure = (file: string) => this.owners.has(file) || at(file, this.records);
    if (all.every(sure)) return all;
    const there = new Set(names((await this.sh(`{ ${its}; } | (cd ${main} && xargs -0 -r sh -c 'for f; do { [ ! -e "$f" ] && [ ! -h "$f" ]; } || printf "%s\\0" "$f"; done' sh)`)).stdout));
    // One that has gone in is the team's.
    for (const file of names((await this.git(this.paths.main, ["ls-tree", "-r", "-z", "--name-only", await this.tip()])).stdout)) there.delete(file);
    return all.filter((file) => sure(file) || there.has(file));
  }

  /** What git would take from a copy, as a .gitignore has a `!` for it, and what is not the runner's to add: what git ignored in main before the run, and what is kept out. */
  private async held(seat: string): Promise<string[]> {
    const loose = `cd ${quote(this.copy(seat))} && ${GIT} ls-files -z --others --exclude-standard`, out = this.out.get(seat) ?? new Set<string>();
    return [...new Set([...await this.persons(loose), ...(out.size ? names((await this.sh(loose)).stdout).filter((file) => upTo(file).some((path) => out.has(path))) : [])])];
  }

  /** What is new between two states of a repository: files, and repositories `inside` it that git only points to. */
  private async brought(dir: string, ...range: string[]): Promise<{ files: string[]; inside: string[] }> {
    // Pairs: ":<mode before> <mode now> <hash> <hash> <letter>", then the name. 160000 is a repository.
    const said = names((await this.git(dir, ["diff", "--raw", "-z", "--no-renames", "--ignore-submodules=none", "--diff-filter=AT", ...range])).stdout), files: string[] = [], inside: string[] = [];
    for (let at = 0; at + 1 < said.length; at += 2) (said[at]!.split(" ")[1] === "160000" ? inside : files).push(said[at + 1]!);
    return { files, inside };
  }

  /** Once no seat runs any more: a git command killed with its seat leaves its lock, and with it there nothing of the seat's work can be committed. */
  async unlock(seats: readonly string[]): Promise<void> {
    await this.sh(`rm -f ${seats.map((seat) => quote(`${this.copy(seat)}/.git/index.lock`)).join(" ")}`);
  }

  /** A turn the end of the run cut short: half done, so committed in the seat's copy (and kept with it) but not merged. */
  async keep(seat: string, turn: number): Promise<Merge> {
    const asked = this.options.now();
    await this.commit(this.copy(seat), seat, `${seat}: turn ${turn}, cut short by the end of the run`);
    return { seat, turn, outcome: "cut", files: [], output: "", wait_ms: 0, check_ms: 0, total_ms: this.options.now() - asked };
  }

  /** What to say to the seat about a merge of its turn that did not go in; null when there is nothing to say. */
  told(merge: Merge): string | null {
    return SeatWorkspaces.told(merge, this.options.mergeCheck);
  }

  static told(merge: Merge, mergeCheck: string | null): string | null {
    const seat = merge.seat, dropped = merge.dropped?.map((turn) => `\`${seat}: turn ${turn}\``).join(", ");
    const said = [
      SeatWorkspaces.why(merge, mergeCheck),
      dropped ? `your turn ${merge.turn} took out of your copy what had already gone to the team, and comes back when your next turn starts: ${dropped}. To take it out for everyone, \`git revert -m 1\` its merge, which has that name in \`git log\`.` : null,
    ].filter(Boolean);
    return said.length ? `@${seat} ${said.join("\n")}` : null;
  }

  private static why(merge: Merge, mergeCheck: string | null): string | null {
    const turn = `your turn ${merge.turn} was not merged into the team's workspace`;
    switch (merge.outcome) {
      case "merged": case "cut": case "handed_in": case "undone": case "never_passed": return null;
      case "nothing": return merge.branches ? `your turn ${merge.turn} brought nothing into the team's workspace. ${listed(merge.branches)} holds commits of yours that are not in what you have checked out, and only that is merged when a turn ends: merge them into it.` : null;
      case "unresolved": return `${turn}: your workspace has ${merge.files.length ? "a conflict" : "something open"} that is not settled. ${merge.output}`;
      case "conflict": return `${turn}: it conflicts with what is there in ${listed(merge.files)}. It stays committed in your workspace, which takes in the others' work when your next turn starts. Git said:\n${merge.output}`;
      case "check_failed": return `${turn}: after it, \`${mergeCheck}\` failed, so it was undone. It stays committed in your workspace. The command said:\n${merge.output}`;
      case "refused": return `${turn}${merge.files.length || merge.output.startsWith("You have ") ? ":" : ". Git said:"}\n${merge.output}`;
    }
  }

  /**
   * When the run ends and nothing waits: `check` on what main has, in the runner's copy. When it fails, the last merge it fails after and
   * did not before is taken out, with those after it that build on it and cannot stand without it (`undone`), and what is left is
   * checked again, until it passes (`handed_in`). Then main takes that; as the run ended it stays refs/sharednet/ended. A check that
   * fails on main as the run started says nothing about the merges, and undoes none (`never_passed`); and what a person committed there
   * is not the run's to take out (`refused`). Work is undone on a failure that repeats: a check that fails is run once more. That run
   * and those that look for the merge have SHAREDNET_SEARCHING=1: they may look only at what failed when it last ran without.
   */
  async handIn(check: string): Promise<Merge[]> {
    const { main, merges: copy } = this.paths;
    await this.follow();
    for (const dir of [copy, main]) await this.git(dir, ["update-ref", ENDED_REF, this.at]);
    try {
      const said = await this.handingIn(check);
      if ((await this.head(copy)) === this.at || (await this.onMain(() => this.handBack()))) return said;
      this.undid.clear();
      return [{ seat: "runner", turn: 0, outcome: "refused", files: [], output: "somebody committed in the workspace while the check ran, and that does not go without what the check fails on", wait_ms: 0, check_ms: 0, total_ms: 0 }];
    } catch (error) {
      this.undid.clear();
      throw error;
    }
  }

  /** What is left after the hand-in check, into main, with what a person has committed there meanwhile on top. False: that does not go together. */
  private async handBack(): Promise<boolean> {
    const { main, merges: copy } = this.paths;
    while (!(await this.write(await this.head(copy)))) {
      await this.staysPut();
      const there = await this.head(main);
      if ((await this.fetch(copy, main, there)).code !== 0 || (await this.git(copy, ["merge-base", "--is-ancestor", this.at, there])).code !== 0) return false;
      if ((await this.git(copy, ["cherry-pick", "--keep-redundant-commits", `${this.at}..${there}`])).code !== 0) return false;
      this.at = there;
    }
    return true;
  }

  private async handingIn(check: string): Promise<Merge[]> {
    const copy = this.paths.merges, said: Merge[] = [];
    const line = async (from: string) => lines((await this.git(copy, ["rev-list", "--first-parent", "--reverse", `${from}..HEAD`])).stdout);
    const passes = async (commit: string, searching: boolean) => {
      await this.back(commit);
      const run = async (only: boolean) => {
        const passed = !this.halted && (await this.check(`${only ? "export SHAREDNET_SEARCHING=1 && " : ""}${check}`)).code === 0;
        // Stopped with the run, it has said nothing of the merges.
        if (this.halted) throw new Error("the run was stopped");
        return passed;
      };
      return (await run(searching)) || run(true);
    };
    for (let from = this.options.now(); ; from = this.options.now()) {
      const say = (outcome: MergeOutcome, output: string, whose = { seat: "runner", turn: 0 }, files: string[] = []) => said.push({ seat: whose.seat, turn: whose.turn, outcome, files, output, wait_ms: 0, check_ms: 0, total_ms: this.options.now() - from });
      const head = await this.head(copy), merges = [START_REF, ...await line(START_REF)];
      /** All stays as the run ended, also what was taken out before. */
      const leave = async (outcome: MergeOutcome, output: string) => {
        await this.back(ENDED_REF);
        said.length = 0;
        this.undid.clear();
        say(outcome, output);
      };
      if (await passes(head, false)) {
        // What it passed on, wherever the check has left the copy.
        await this.back(head);
        say("handed_in", head);
        break;
      }
      if (merges.length === 1 || !(await passes(START_REF, true))) {
        await leave("never_passed", head);
        break;
      }
      // Back from the end, twice as far each time, to where it passes: what an early merge broke and a later one mended stays.
      let bad = merges.length - 1, good = bad - 1;
      for (let back = 2; good > 0 && !(await passes(merges[good]!, true)); back *= 2) {
        bad = good;
        good = Math.max(0, good - back);
      }
      while (bad - good > 1) {
        const at = (good + bad) >> 1;
        if (await passes(merges[at]!, true)) good = at;
        else bad = at;
      }
      // What came after, each merge's own change again, on top of what came before.
      await this.back(merges[good]!);
      const gone = [merges[bad]!], after = merges.slice(bad + 1);
      let again = after.length ? await this.git(copy, ["cherry-pick", "-m", "1", "--keep-redundant-commits", ...after]) : null;
      let stuck = "";
      while (again && again.code !== 0 && (stuck = await this.head(copy, "CHERRY_PICK_HEAD"))) {
        gone.push(stuck);
        again = await this.git(copy, ["cherry-pick", "--skip"]);
      }
      const theirs = gone.find((commit) => !this.merges.has(commit));
      if (theirs || (again && again.code !== 0)) {
        await leave("refused", theirs ? `it fails with ${theirs}, which somebody committed in the workspace while the run went on${theirs === gone[0] ? "" : ", and which builds on what it fails on"}` : tail(again!));
        break;
      }
      for (const commit of gone) {
        const whose = this.merges.get(commit)!, files = names((await this.git(copy, ["diff", "--name-only", "-z", "--no-renames", `${commit}^1`, commit])).stdout);
        this.undid.set(whose.seat, new Set([...this.undid.get(whose.seat) ?? [], ...files]));
        say("undone", commit === merges[bad] ? commit : `${commit} builds on ${merges[bad]}`, whose, files);
      }
      const stays = after.filter((commit) => !gone.includes(commit));
      for (const [at, commit] of (await line(merges[good]!)).entries()) {
        const whose = this.merges.get(stays[at]!);
        if (whose) this.merges.set(commit, whose);
      }
    }
    return said;
  }

  /**
   * After the run: each seat's last state, merged or not, kept in main's repository as refs/seats/<run>/<seat>, and beside it its other
   * branches (<seat>.branches/<name>) and what it stashed (<seat>.stash/<n>). What of a copy is then in no ref is said back.
   */
  async finish(seats: readonly string[]): Promise<string[]> {
    const main = this.paths.main, unsaved: string[] = [];
    this.besides.length = 0;
    this.notKept.clear();
    for (const seat of seats) {
      const dir = this.copy(seat), ref = this.kept(seat);
      const keep = async (commit: string, to: string) => {
        const fetched = await this.fetch(main, dir, `+${commit}:${to}`);
        if (fetched.code !== 0 || (await this.head(main, to)) !== commit) throw new Error(tail(fetched) || `${commit} did not arrive`);
      };
      try {
        const strayed = await this.strayed(seat);
        // A file that the seat told git to leave alone, and changed, is named in no other way.
        await this.sh(`cd ${quote(dir)} && for flag in skip-worktree assume-unchanged; do ${GIT} ls-files -v -z | tr '\\n\\0' '\\001\\n' | LC_ALL=C sed -n -e 's/^S //p' -e 's/^[a-z] //p' | tr '\\001\\n' '\\n\\0' | xargs -0 -r sh -c 'for f; do { [ ! -e "$f" ] && [ ! -h "$f" ]; } || printf "%s\\0" "$f"; done' sh | ${GIT} update-index -z --no-$flag --stdin; done`);
        const refused = await this.commit(dir, seat, `${seat}: as the run ended`);
        // What git takes no files of stays in the copy. What the seat did beside it is kept like any other.
        const but: string[] = [];
        for (let more = refused; more?.files.some((path) => !but.includes(path));) {
          but.push(...more.files);
          more = await this.commit(dir, seat, `${seat}: as the run ended, without ${listed(but)}`, but);
        }
        // Of somebody else's branch that it only looked at, nothing is its own.
        const looked = strayed && !strayed.own ? await this.head(dir, this.branch) : "";
        await keep(await this.without(seat, looked || await this.head(dir)), ref);
        for (const { branch, commit } of await this.elsewhere(seat)) {
          await keep(await this.without(seat, commit), `${ref}.branches/${branch}`);
          this.besides.push(`${seat} left commits on a branch of its own, ${branch}, that are not in the workspace: git log HEAD..${ref}.branches/${branch}`);
        }
        for (const [at, commit] of (await this.leftBehind(seat)).entries()) {
          await keep(await this.without(seat, commit), `${ref}.commits/${at}`);
          this.besides.push(`${seat} left commits on no branch, that are not in the workspace: git log HEAD..${ref}.commits/${at}`);
        }
        const tags = async (of: string) => lines((await this.git(of, ["for-each-ref", "--format=%(objectname) %(refname:lstrip=2)", "refs/tags"])).stdout), had = new Set(await tags(main));
        for (const tag of (await tags(dir)).filter((one) => !had.has(one))) {
          const [commit, name] = [tag.slice(0, tag.indexOf(" ")), tag.slice(tag.indexOf(" ") + 1)], [held] = await this.owned(dir, this.taken.get(seat) ?? this.started, commit);
          if (held) throw new Error(`its tag ${name} holds ${held}, which git ignored here before the run and which goes into no commit of yours`);
          await keep(commit, `${ref}.tags/${name}`);
          this.besides.push(`${seat} made a tag, ${name}, that is not among yours: git tag ${name} ${ref}.tags/${name}`);
        }
        const stash = async (commit: string, name: string, what: string) => {
          // What the person had stashed came with the copy, and main has it.
          if ((await this.git(main, ["cat-file", "-e", commit])).code === 0) return;
          const [held] = await this.owned(dir, this.taken.get(seat) ?? this.started, commit);
          if (held) throw new Error(`what it stashed holds ${held}, which git ignored here before the run and which goes into no commit of yours`);
          await keep(commit, `${ref}.stash/${name}`);
          this.besides.push(`${seat} ${what}: git stash show -p ${ref}.stash/${name}`);
        };
        const stashed = lines((await this.git(dir, ["reflog", "show", "--format=%H", "refs/stash"])).stdout);
        for (const [at, commit] of stashed.entries()) await stash(commit, String(at), "stashed changes and did not take them out again");
        // `--autostash`: git takes them out again when the rebase or the merge is over, and until then names them only here.
        for (const commit of lines((await this.sh(`cd ${quote(`${dir}/.git`)} && cat rebase-merge/autostash rebase-apply/autostash MERGE_AUTOSTASH 2>/dev/null; true`)).stdout)) await stash(commit, "autostash", "had changes that git set aside for a rebase or a merge, which did not end");
        const { inside } = await this.brought(dir, this.started, "HEAD");
        if (refused || inside.length) {
          this.notKept.set(seat, [...new Set([...but, ...inside])]);
          throw new Error((refused ?? insideSaid(inside)).output);
        }
      } catch (error) {
        if (!this.notKept.has(seat)) this.notKept.set(seat, []);
        unsaved.push(`${seat}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return unsaved;
  }

  /** The last of main that this commit of a seat's is built on. Not what came in last: the seat may have ended that merge (`git merge --abort`), and to build on it would then take the others' work out. */
  private async builtOn(seat: string, commit = "HEAD"): Promise<string> {
    return (await this.git(this.copy(seat), ["merge-base", commit, TAKEN_REF])).stdout.trim() || this.started;
  }

  /** A seat's commit; or, where its commits hold a file in the place of what git ignored in main before the run, one with all they changed but that. */
  private async without(seat: string, commit: string): Promise<string> {
    const dir = this.copy(seat), taken = await this.builtOn(seat, commit), files = await this.owned(dir, taken, commit);
    if (!files.length) return commit;
    const index = ".git/sharednet-index", there = `GIT_INDEX_FILE=${index}`;
    const read = await this.sh(`cd ${quote(dir)} && rm -f ${index} && ${there} ${GIT} read-tree ${quote(commit)}`);
    if (read.code !== 0) throw new Error(tail(read));
    // A command holds 128 KB.
    for (let at = 0; at < files.length; at += 100) await this.sh(`cd ${quote(dir)} && printf '%s\\0' ${files.slice(at, at + 100).map(quote).join(" ")} | ${there} ${GIT} update-index -z --force-remove --stdin`);
    const made = await this.sh(`cd ${quote(dir)} && tree=$(${there} ${GIT} write-tree) && ${GIT} -c ${quote(`user.name=${seat}`)} -c ${quote(`user.email=${seat}@seats.sharednet`)} commit-tree "$tree" -p ${quote(taken)} -m ${quote(`${seat}: all it did since, without ${listed(files)}, which git ignored in the workspace before the run`)}; code=$?; rm -f ${index}; exit $code`);
    if (made.code !== 0) throw new Error(tail(made));
    return made.stdout.trim();
  }

  /** Where a seat's last state is kept in main's repository. */
  kept(seat: string): string {
    return `refs/seats/${this.options.run}/${seat}`;
  }

  private async keptRefs(): Promise<string[]> {
    return lines((await this.git(this.paths.main, ["for-each-ref", "--format=%(refname)", "refs/sharednet/changed"])).stdout);
  }

  /**
   * What a try at `write` had kept that then did not go through. The next try mostly keeps the same, or it has been committed since. But git
   * takes a file away before it puts the new one there, and an editor that looks just then finds none, and saves one with only the new in it.
   */
  private async keptByATry(): Promise<void> {
    const main = this.paths.main, has = async (at: string) => new Set(lines((await this.git(main, ["show", at])).stdout));
    for (const ref of await this.keptRefs()) if (!this.keptBefore.has(ref) && !this.changed.has(ref)) {
      const files = await this.differ(main, `${ref}^`, ref), said = [...this.changed], alone: string[] = [];
      for (const file of files) {
        const later = await Promise.all(["HEAD", ...said.filter(([, those]) => those.includes(file)).map(([one]) => one)].map((one) => has(`${one}:${file}`)));
        const its = [...await has(`${ref}:${file}`)];
        if (!later.some((one) => its.every((line) => one.has(line)))) alone.push(file);
      }
      if (alone.length) this.changed.set(ref, alone);
    }
  }

  /** Once nothing is merged any more: what else the one who started the run should hear. */
  async notes(): Promise<string[]> {
    await this.keptByATry();
    const kept = [...this.changed].map(([ref, files]) => `${listed(files)} (git show ${ref}:<file>)`);
    return [...(kept.length ? [`files that somebody changed in the workspace while the run went on, and the team too, have the team's version now. As they were, they are kept: ${kept.join("; ")}`] : []), ...this.besides];
  }

  /** What the seat did, since it and main were last the same, and main does not have so. */
  async left(seat: string): Promise<string[]> {
    const differ = (range: string[]) => this.git(this.paths.main, ["diff", "--name-only", "-z", "--no-renames", ...range]);
    // Where the hand-in check has undone turns: before it did. What it took out is also in the copies of others, who had taken it in.
    const tip = await this.tip(), main = this.undid.size ? ENDED_REF : tip;
    // Since its last commit of which main had everything: before that, it may have taken in what others have changed again.
    const had = this.allIn.get(seat), [own, all, now, since] = await Promise.all([differ([`${main}...${this.kept(seat)}`]), differ([main, this.kept(seat)]), differ([tip, this.kept(seat)]), had ? differ([had, this.kept(seat)]) : null]);
    // A copy whose commits have nothing in common with main any more: all that differs.
    const its = new Set(names((own.code === 0 ? own : all).stdout)), out = new Set(names(all.stdout)), undid = this.undid.get(seat), after = since?.code === 0 ? new Set(names(since.stdout)) : null;
    return names(now.stdout).filter((file) => (its.has(file) && out.has(file) && (!after || after.has(file))) || undid?.has(file));
  }

  /** What git ignores in a seat's copy, by its path there: it goes to nobody, and with the copy when the run ends. */
  async ignored(seat: string): Promise<string[]> {
    const dir = this.copy(seat), ignores = names((await this.git(dir, IGNORED)).stdout).flatMap((entry) => (entry.startsWith("!! ") ? [entry.slice(3)] : []));
    // Such a file that the seat has committed is not ignored in its copy any more, and stays out of its last state (see `without`).
    return [...ignores, ...await this.held(seat), ...await this.owned(dir, this.taken.get(seat) ?? this.started, "HEAD")];
  }

  private git(dir: string, args: readonly string[], as = "runner") {
    return this.sh(["git", "-C", dir, ...RUNNERS_GIT, "-c", `user.name=${as}`, "-c", `user.email=${as}@seats.sharednet`, ...args].map(quote).join(" "));
  }

  /** The commit a name stands for, "" when there is none. */
  private async head(dir: string, name = "HEAD"): Promise<string> {
    return (await this.git(dir, ["rev-parse", "-q", "--verify", name])).stdout.trim();
  }

  /** All that changed in `dir`, `but` these, committed as the seat; why it could not be, else null. */
  private async commit(dir: string, seat: string, message: string, but: readonly string[] = []): Promise<Barred | null> {
    const said = (result: Awaited<ReturnType<Shell>>) => ({ files: [], output: tail(result) || "git would not commit what the turn changed" });
    const filled = (await this.filled(dir, await this.builtOn(seat))).filter((path) => !but.includes(path));
    if (filled.length) return { files: filled, output: `${listed(filled)} is a submodule's folder, and git takes none of the files in one, nor a commit that only your copy of it has. Put what you made there somewhere else, and leave that folder as it was.` };
    const held = await this.held(seat), added = await this.git(dir, ["add", "-A", ...(but.length ? ["--", ".", ...but.map((path) => `:(exclude,literal)${path}`)] : [])]);
    if (added.code !== 0) {
      // At a repository that has no commit yet, as `git init` leaves one, git add stops.
      const loose = names((await this.git(dir, ["ls-files", "-z", "--others", "--exclude-standard"])).stdout).filter((path) => path.endsWith("/"));
      if (loose.length) return insideSaid(loose.map((path) => path.slice(0, -1)));
      // Nor does it go past a worktree that the seat has committed, a pointer, when what its .git names is not there (see `worktrees`).
      const pointers = names((await this.git(dir, ["ls-files", "-z", "--stage"])).stdout).flatMap((entry) => (entry.startsWith("160000 ") ? [entry.slice(entry.indexOf("\t") + 1)] : [])).filter((path) => !this.links.includes(path));
      if (!pointers.length) return said(added);
      await this.sh(`cd ${quote(dir)} && printf '%s\\0' ${pointers.map(quote).join(" ")} | ${GIT} update-index -z --force-remove --stdin`);
      return this.commit(dir, seat, message, but);
    }
    for (let at = 0; at < held.length; at += 100) await this.sh(`cd ${quote(dir)} && printf '%s\\0' ${held.slice(at, at + 100).map(quote).join(" ")} | ${GIT} update-index -z --force-remove --stdin`);
    if ((await this.git(dir, ["diff", "--cached", "--quiet", "--ignore-submodules=none"])).code === 0 && !(await this.merging(dir))) return null;
    const inside = [...new Set([...(await this.brought(dir, "--cached")).inside, ...await this.worktrees(dir)])];
    if (inside.length) {
      // Left in the index it would stay there, a pointer also once it is no repository any more.
      await this.git(dir, ["--literal-pathspecs", "reset", "-q", "--", ...inside]);
      // What a merge that is still open has changed there is the team's: with the index as before it, the seat's commit would undo that.
      if (await this.merging(dir)) await this.sh(`cd ${quote(dir)} && ${GIT} --literal-pathspecs diff --name-only -z --no-renames HEAD...MERGE_HEAD -- ${inside.map(quote).join(" ")} | xargs -0 -r ${GIT} --literal-pathspecs reset -q MERGE_HEAD --`);
      return insideSaid(inside);
    }
    const made = await this.git(dir, ["commit", "-q", "-m", message], seat);
    return made.code === 0 ? null : said(made);
  }

  /**
   * The worktrees that `git add` has just taken files of. The .git of one is a file that names the repository by its path where the seat
   * works, which is another folder here: git finds none there, and takes what the seat only looked at for files of its own. Any other
   * .git it knows what to do with, also beside files that the team has. What a merge that is still open has brought there is the team's.
   */
  private async worktrees(dir: string): Promise<string[]> {
    const all = [...new Set(names((await this.sh(`cd ${quote(dir)} && ${GIT} diff --cached --name-only -z --no-renames --diff-filter=A | xargs -0 -r sh -c 'for f; do file=$f; while case "$f" in */*) f="\${f%/*}";; *) false;; esac; do [ ! -f "$f/.git" ] || ! grep -q -e "^gitdir: .*/worktrees/" -- "$f/.git" || git cat-file -e "MERGE_HEAD:$file" 2>/dev/null || printf "%s\\0" "$f"; done; done' sh`)).stdout))];
    return all.filter((path) => !all.some((other) => path.startsWith(`${other}/`)));
  }

  /**
   * The submodules' folders, empty as the run began, in which there is work now: files; or in one that a seat checked out, changes, or
   * another commit than the team has (`taken`), when none of its remote's branches or tags has it: nobody else could get at that one.
   */
  private async filled(dir: string, taken: string): Promise<string[]> {
    if (!this.links.length) return [];
    const links = new Set(names((await this.git(dir, ["ls-files", "-z", "--stage"])).stdout).flatMap((entry) => (entry.startsWith("160000 ") ? [entry.slice(entry.indexOf("\t") + 1)] : [])));
    const its = this.links.filter((path) => links.has(path)).map(quote).join(" ");
    if (!its) return [];
    const alone = `[ "$(${GIT} -C "$f" rev-parse HEAD)" = "$(${GIT} rev-parse ${quote(taken)}:"$f")" ] || [ -n "$(${GIT} -C "$f" for-each-ref --count=1 --contains HEAD refs/remotes refs/tags)" ] || echo alone`;
    return names((await this.sh(`cd ${quote(dir)} && for f in ${its}; do if [ -e "$f/.git" ]; then said=$(${GIT} -C "$f" status --porcelain 2>/dev/null; ${alone}); else said=$(ls -A "$f" 2>/dev/null); fi; [ -z "$said" ] || printf '%s\\0' "$f"; done`)).stdout);
  }

  private async merging(dir: string): Promise<boolean> {
    return (await this.head(dir, "MERGE_HEAD")) !== "";
  }

  private async conflicted(dir: string): Promise<string[]> {
    return names((await this.git(dir, ["diff", "--name-only", "-z", "--diff-filter=U"])).stdout);
  }
}
