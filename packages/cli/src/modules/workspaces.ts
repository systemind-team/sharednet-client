/**
 * Module slot: workspace, `--workspaces own [--merge-check <command>]`. Each seat works in its own copy of the workspace,
 * and a turn is a transaction. When the turn starts, what has been merged into the shared workspace (main) since is
 * merged into the seat's copy; when it ends, the runner commits what the seat changed and merges it into main, one merge
 * at a time. A merge that conflicts, or that leaves main failing `--merge-check`, is undone and said to that seat alone,
 * with git's or the command's own words; one that goes in is in main's history, which every seat's copy takes in. Nobody's
 * half-done or broken state reaches anyone else's tree: what reaches main is whole turns that merged (and passed); a
 * turn the end of the run cuts short is kept with its seat, not merged.
 *
 * Nothing here reads what the files say: it is git and the task's own command, so it is the same for a bug hunt, a
 * kernel race or a data task. The shared workspace stays where it was, so a check, a snapshot or a score of the run reads
 * main as before. Off by default (`shared`: every seat mounts the one workspace, as before).
 *
 * Every step runs through one shell (`sh`) that sees main and every copy: in a run, the checks' container, as the seats'
 * own user, so what a seat's commands left in its copy belongs to whoever runs git on it. The copies are the caller's to
 * make: in a run, each is an overlay volume over one base copied from main as the run starts, so a copy holds only what
 * its seat changed, and what nobody changed (a build cache, a built tool) is one copy on disk and in memory for all.
 */
import { localError } from "../errors.ts";

export type WorkspaceKind = "shared" | "own";

export interface Workspaces {
  kind: WorkspaceKind;
  /** Run in main after each merge (own only): a non-zero exit undoes the merge. */
  mergeCheck: string | null;
  /** Run in main when the run ends (own only): failing, main goes back to the last merge after which it passes. Left out: null. */
  handInCheck?: string | null;
}

export const SHARED_WORKSPACES: Workspaces = Object.freeze({ kind: "shared", mergeCheck: null }) as Workspaces;

export function parseWorkspaces(kind: string | undefined, mergeCheck: string | undefined, handInCheck?: string): Workspaces {
  if (kind !== undefined && kind !== "shared" && kind !== "own") throw localError("invalid_arguments", "--workspaces must be shared or own.");
  for (const [option, command] of [["--merge-check", mergeCheck], ["--hand-in-check", handInCheck]] as const) {
    if (command !== undefined && kind !== "own") throw localError("invalid_arguments", `${option} runs on what the seats' turns merged: add --workspaces own.`);
    if (command !== undefined && !command.trim()) throw localError("invalid_arguments", `${option} needs a command.`);
  }
  return kind === "own" ? { kind, mergeCheck: mergeCheck ?? null, ...(handInCheck ? { handInCheck } : {}) } : SHARED_WORKSPACES;
}

/**
 * Where a seat's programs keep their temporary files (`--tmp`). `container`: the container's own /tmp, for the whole run, as
 * before. `turn`: each turn runs with TMPDIR set to a directory of its own, removed when the turn ends, so what the turn's
 * programs leave there (a test suite's scratch repositories, a build's files) does not pile up over a run: one `go test ./...`
 * on go-git leaves about 1 GB in /tmp, and 64 seats filled a 290 GB disk in 69 minutes (go-git-IR64-1205-0500). Paths a
 * program names itself (/tmp/x) are not moved.
 */
export type TempFiles = "container" | "turn";

export function parseTempFiles(value: string | undefined): TempFiles {
  if (value !== undefined && value !== "container" && value !== "turn") throw localError("invalid_arguments", "--tmp must be container or turn.");
  return value ?? "container";
}

/** A turn's own temporary directory under `--tmp turn`: its TMPDIR. */
export const turnTempDir = (turn: number) => `/tmp/sharednet-turn-${String(turn).padStart(3, "0")}`;

/** What the opening says, so a seat knows where its changes go and when the others' come in. */
export function workspacesRule(workspaces: Workspaces): string | null {
  if (workspaces.kind !== "own") return null;
  return `Your /workspace is your own copy of the team's. When a turn of yours starts, what the others have merged since is merged into it; when it ends, what you changed is committed and merged into the team's, and the others get it at their next turn. A merge that conflicts${workspaces.mergeCheck ? ` or after which \`${workspaces.mergeCheck}\` fails` : ""} is undone and told to you alone. \`git log\` shows what has been merged, turn by turn.`;
}

/** Where main's last good state is kept: what has merged (and passed the check). A copy takes in this, not main's HEAD mid-merge. */
export const MAIN_REF = "refs/sharednet/main";
/** Main as the run started: how far back a hand-in may go. */
const START_REF = "refs/sharednet/start";
/** Main as the run ended, when the hand-in went back from it. */
export const UNBUILT_REF = "refs/sharednet/unbuilt";

/** `handed_in`, `handed_back` and `unbuilt` are the hand-in's (`--hand-in-check`): main passed, went back to a merge that passes, or none did. */
export type MergeOutcome = "merged" | "nothing" | "conflict" | "refused" | "unresolved" | "check_failed" | "cut" | "handed_in" | "handed_back" | "unbuilt";
export interface Merge { seat: string; turn: number; outcome: MergeOutcome; files: string[]; output: string; wait_ms: number; check_ms: number; total_ms: number }
export type Shell = (script: string) => Promise<{ code: number; stdout: string; stderr: string }>;

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);
/** The end of what a command said: enough to act on, never a whole build log. */
const tail = (result: { stdout: string; stderr: string }, chars = 1_500) => {
  const said = `${result.stdout}${result.stderr}`.trim();
  return said.length > chars ? `…${said.slice(-chars)}` : said;
};
const listed = (files: readonly string[], most = 6) => files.slice(0, most).join(", ") + (files.length > most ? ` and ${files.length - most} more` : "");

export class SeatWorkspaces {
  /** Merges into main go one at a time. */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly sh: Shell;
  private readonly paths: { main: string; seats: string };
  private readonly options: { mergeCheck: string | null; now: () => number };

  constructor(sh: Shell, paths: { main: string; seats: string }, options: { mergeCheck: string | null; now: () => number }) {
    this.sh = sh;
    this.paths = paths;
    this.options = options;
  }

  copy(seat: string): string {
    return `${this.paths.seats}/${seat}`;
  }

  /** Main's mark set where it stands: what a seat's first turn starts from. Each seat's copy is the caller's to make. */
  async prepare(): Promise<void> {
    const marked = await this.git(this.paths.main, ["update-ref", MAIN_REF, "HEAD"]);
    await this.git(this.paths.main, ["update-ref", START_REF, "HEAD"]);
    if (marked.code !== 0) throw localError("workspace_failed", `--workspaces own needs the workspace to be a git repository with a commit: ${tail(marked)}`);
  }

  /**
   * At a turn's start: what has merged into main since, merged into the seat's copy. Null when that went through (or there
   * was nothing); otherwise what to tell the seat first. A copy still holding an unfinished merge of main is left as it is.
   */
  async takeIn(seat: string): Promise<string | null> {
    const dir = this.copy(seat);
    if (await this.merging(dir)) return null;
    await this.commit(dir, seat, `${seat}: before taking in main`);
    const fetched = await this.git(dir, ["fetch", "-q", this.paths.main, MAIN_REF]);
    if (fetched.code !== 0) return `What the others merged could not be fetched into your workspace. Git said:\n${tail(fetched)}`;
    const merged = await this.git(dir, ["merge", "--no-edit", "FETCH_HEAD"], seat);
    if (merged.code === 0) return null;
    const files = await this.conflicted(dir);
    return files.length
      ? `What the others merged since your last turn conflicts with your changes in ${listed(files)}: those files hold both sides between <<<<<<< and >>>>>>>. Nothing of yours is merged while a conflict is left. Git said:\n${tail(merged)}`
      : `What the others merged since your last turn could not be merged into your workspace. Git said:\n${tail(merged)}`;
  }

  /** At a turn's end: the seat's changes committed in its copy and merged into main, or why not. */
  async give(seat: string, turn: number): Promise<Merge> {
    const dir = this.copy(seat), asked = this.options.now();
    const done = (outcome: MergeOutcome, files: string[] = [], output = "", waited = 0, checked = 0): Merge => ({ seat, turn, outcome, files, output, wait_ms: waited, check_ms: checked, total_ms: this.options.now() - asked });
    // Taking in main left conflicts: those whose files still hold git's markers are not resolved yet.
    if (await this.merging(dir)) {
      const files = await this.conflicted(dir);
      const left = files.length ? lines((await this.sh(`cd ${quote(dir)} && grep -l -E '^(<{7}|>{7})( |$)' -- ${files.map(quote).join(" ")}`)).stdout) : [];
      if (left.length) return done("unresolved", left);
    }
    await this.commit(dir, seat, `${seat}: turn ${turn}`);
    // Nothing new since what the copy last took in from main: said without waiting for the merges before it.
    if ((await this.git(dir, ["merge-base", "--is-ancestor", "HEAD", "FETCH_HEAD"])).code === 0) return done("nothing");
    return this.locked(async () => {
      const waited = this.options.now() - asked, main = this.paths.main;
      const fetched = await this.git(main, ["fetch", "-q", dir, "HEAD"]);
      if (fetched.code !== 0) return done("refused", [], tail(fetched), waited);
      if ((await this.git(main, ["merge-base", "--is-ancestor", "FETCH_HEAD", "HEAD"])).code === 0) return done("nothing", [], "", waited);
      const files = lines((await this.git(main, ["diff", "--name-only", "HEAD...FETCH_HEAD"])).stdout);
      const merged = await this.git(main, ["merge", "--no-ff", "--no-edit", "-m", `${seat}: turn ${turn}`, "FETCH_HEAD"], seat);
      if (merged.code !== 0) {
        const conflicts = await this.conflicted(main);
        await this.git(main, ["merge", "--abort"]);
        return conflicts.length ? done("conflict", conflicts, tail(merged), waited) : done("refused", files, tail(merged), waited);
      }
      let checked = 0;
      if (this.options.mergeCheck) {
        const from = this.options.now();
        const result = await this.sh(`cd ${quote(main)} && ${this.options.mergeCheck}`);
        checked = this.options.now() - from;
        if (result.code !== 0) {
          await this.git(main, ["reset", "-q", "--hard", "ORIG_HEAD"]);
          return done("check_failed", files, tail(result), waited, checked);
        }
      }
      await this.git(main, ["update-ref", MAIN_REF, "HEAD"]);
      return done("merged", files, "", waited, checked);
    });
  }

  /** A turn the end of the run cut short: half done, so committed in the seat's copy (and kept with it) but not merged. */
  async keep(seat: string, turn: number): Promise<Merge> {
    const asked = this.options.now();
    await this.commit(this.copy(seat), seat, `${seat}: turn ${turn}, cut short by the end of the run`);
    return { seat, turn, outcome: "cut", files: [], output: "", wait_ms: 0, check_ms: 0, total_ms: this.options.now() - asked };
  }

  /** What to say to the seat about a merge of its turn that did not go in; null when there is nothing to say. */
  static told(merge: Merge, mergeCheck: string | null): string | null {
    const turn = `your turn ${merge.turn} was not merged into the team's workspace`;
    switch (merge.outcome) {
      case "merged": case "nothing": case "cut": case "handed_in": case "handed_back": case "unbuilt": return null;
      case "unresolved": return `@${merge.seat} ${turn}: your workspace still has conflicts from taking in the others' work, in ${listed(merge.files)}.`;
      case "conflict": return `@${merge.seat} ${turn}: it conflicts with what is there in ${listed(merge.files)}. It stays committed in your workspace, which takes in the others' work when your next turn starts. Git said:\n${merge.output}`;
      case "check_failed": return `@${merge.seat} ${turn}: after it, \`${mergeCheck}\` failed, so it was undone. It stays committed in your workspace. The command said:\n${merge.output}`;
      case "refused": return `@${merge.seat} ${turn}. Git said:\n${merge.output}`;
    }
  }

  /**
   * When the run ends: main as it is if `check` passes on it; otherwise main goes back to the last merge after which it passes,
   * found by stepping back 1, 2, 4… merges and then halving the gap, and the end is kept as refs/sharednet/unbuilt. When no merge
   * since the start passes, main stays as it is.
   */
  async handIn(check: string): Promise<Merge> {
    const main = this.paths.main, asked = this.options.now();
    let checked = 0;
    const passes = async (commit: string) => {
      await this.git(main, ["reset", "-q", "--hard", commit]);
      const from = this.options.now(), result = await this.sh(`cd ${quote(main)} && ${check}`);
      checked += this.options.now() - from;
      return result.code === 0;
    };
    const done = (outcome: MergeOutcome, output: string): Merge => ({ seat: "runner", turn: 0, outcome, files: [], output, wait_ms: 0, check_ms: checked, total_ms: this.options.now() - asked });
    const head = (await this.git(main, ["rev-parse", "HEAD"])).stdout.trim();
    if (await passes(head)) return done("handed_in", head);
    const line = [...lines((await this.git(main, ["rev-list", "--first-parent", `${START_REF}..${head}`])).stdout), (await this.git(main, ["rev-parse", START_REF])).stdout.trim()];
    let bad = 0, good = -1;
    for (let step = 1; good === -1 && bad < line.length - 1; step *= 2) {
      const at = Math.min(bad + step, line.length - 1);
      if (await passes(line[at]!)) good = at;
      else bad = at;
    }
    if (good === -1) {
      await this.git(main, ["reset", "-q", "--hard", head]);
      return done("unbuilt", head);
    }
    while (good - bad > 1) {
      const at = (bad + good) >> 1;
      if (await passes(line[at]!)) good = at;
      else bad = at;
    }
    await this.git(main, ["reset", "-q", "--hard", line[good]!]);
    await this.git(main, ["update-ref", MAIN_REF, "HEAD"]);
    await this.git(main, ["update-ref", UNBUILT_REF, head]);
    return done("handed_back", `${head} -> ${line[good]}, ${good} ${good === 1 ? "merge" : "merges"} back`);
  }

  /** After the run: each seat's last state kept in main's repository as refs/seats/<seat>, and its checks' snapshots as refs/checks/<seat>/. */
  async finish(seats: readonly string[]): Promise<void> {
    for (const seat of seats) await this.git(this.paths.main, ["fetch", "-q", this.copy(seat), `+HEAD:refs/seats/${seat}`, `+refs/checks/*:refs/checks/${seat}/*`]);
  }

  private locked<T>(step: () => Promise<T>): Promise<T> {
    const next = this.queue.then(step, step);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private git(dir: string, args: readonly string[], as?: string) {
    const who = as ? ["-c", `user.name=${as}`, "-c", `user.email=${as}@seats.sharednet`] : ["-c", "user.name=runner", "-c", "user.email=runner@seats.sharednet"];
    return this.sh(["git", "-C", dir, ...who, ...args].map(quote).join(" "));
  }

  private async commit(dir: string, seat: string, message: string): Promise<void> {
    await this.git(dir, ["add", "-A"]);
    if ((await this.git(dir, ["diff", "--cached", "--quiet"])).code !== 0 || await this.merging(dir)) await this.git(dir, ["commit", "-q", "--no-verify", "-m", message], seat);
  }

  private async merging(dir: string): Promise<boolean> {
    return (await this.git(dir, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code === 0;
  }

  private async conflicted(dir: string): Promise<string[]> {
    return lines((await this.git(dir, ["diff", "--name-only", "--diff-filter=U"])).stdout);
  }
}
