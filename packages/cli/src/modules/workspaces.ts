/**
 * Module slot: workspace, `--workspaces own [--merge-check <command>]`. Each seat works in its own copy of the workspace,
 * and a turn is a transaction. When the turn starts, what has been merged into the shared workspace (main) since is
 * merged into the seat's copy; when it ends, the runner commits what the seat changed and merges it into main, one merge
 * at a time. A merge that conflicts, or that leaves main failing `--merge-check`, is undone and said to that seat alone,
 * with git's or the command's own words; one that goes in is in main's history, which every seat's copy takes in. Nobody's
 * half-done or broken state reaches anyone else's tree: what reaches main is whole turns that merged (and passed); a
 * turn the end of the run cuts short is kept with its seat, not merged.
 *
 * With islands (`--topology islands:K`), each island has a main of its own, `refs/sharednet/island-<n>` in the shared
 * workspace's repository: a seat takes in and merges into its island's, and main's tree is whichever island merged last.
 * When two islands become one, `join` merges one's main into the other's file by file; at the end of the run, islands still
 * apart are joined the same way into the lowest, and main is left at it.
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
}

export const SHARED_WORKSPACES: Workspaces = Object.freeze({ kind: "shared", mergeCheck: null }) as Workspaces;

export function parseWorkspaces(kind: string | undefined, mergeCheck: string | undefined): Workspaces {
  if (kind !== undefined && kind !== "shared" && kind !== "own") throw localError("invalid_arguments", "--workspaces must be shared or own.");
  if (mergeCheck !== undefined && kind !== "own") throw localError("invalid_arguments", "--merge-check runs after a seat's turn is merged: add --workspaces own.");
  if (mergeCheck !== undefined && !mergeCheck.trim()) throw localError("invalid_arguments", "--merge-check needs a command.");
  return kind === "own" ? { kind, mergeCheck: mergeCheck ?? null } : SHARED_WORKSPACES;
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
/** An island's main (`--topology islands:K`); islands are numbered from 0 here and from 1 to the seats. */
export const islandRef = (island: number) => `refs/sharednet/island-${island + 1}`;

export type MergeOutcome = "merged" | "nothing" | "conflict" | "refused" | "unresolved" | "check_failed" | "cut";
export interface Merge { seat: string; turn: number; outcome: MergeOutcome; files: string[]; output: string; wait_ms: number; check_ms: number; total_ms: number }
export type Shell = (script: string) => Promise<{ code: number; stdout: string; stderr: string }>;
/** One island's main merged into another's: the files that came in, those both changed (kept as `into` had them), and `from`'s head. */
export interface IslandJoin { into: number; from: number; outcome: "merged" | "check_failed"; head: string; taken: string[]; both: string[]; output: string }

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
  /** Each seat's island, with islands; it changes only inside a join, so a turn never merges into an island being joined. */
  private readonly island: Map<string, number> | null;

  constructor(sh: Shell, paths: { main: string; seats: string }, options: { mergeCheck: string | null; now: () => number; islands?: ReadonlyMap<string, number> }) {
    this.sh = sh;
    this.paths = paths;
    this.options = options;
    this.island = options.islands ? new Map(options.islands) : null;
  }

  /** Where the seat's turns merge and what it takes in: its island's main, or main. */
  private ref(seat: string): string {
    const at = this.island?.get(seat);
    return at === undefined ? MAIN_REF : islandRef(at);
  }

  copy(seat: string): string {
    return `${this.paths.seats}/${seat}`;
  }

  /** Main's mark set where it stands: what a seat's first turn starts from. Each seat's copy is the caller's to make. */
  async prepare(): Promise<void> {
    const marked = await this.git(this.paths.main, ["update-ref", MAIN_REF, "HEAD"]);
    if (marked.code !== 0) throw localError("workspace_failed", `--workspaces own needs the workspace to be a git repository with a commit: ${tail(marked)}`);
    for (const at of new Set(this.island?.values())) await this.git(this.paths.main, ["update-ref", islandRef(at), "HEAD"]);
  }

  /**
   * At a turn's start: what has merged into main since, merged into the seat's copy. Null when that went through (or there
   * was nothing); otherwise what to tell the seat first. A copy still holding an unfinished merge of main is left as it is.
   */
  async takeIn(seat: string): Promise<string | null> {
    const dir = this.copy(seat);
    if (await this.merging(dir)) return null;
    await this.commit(dir, seat, `${seat}: before taking in main`);
    const fetched = await this.git(dir, ["fetch", "-q", this.paths.main, this.ref(seat)]);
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
    return this.locked(async () => {
      const waited = this.options.now() - asked, main = this.paths.main, ref = this.ref(seat);
      if (this.island) await this.git(main, ["reset", "-q", "--hard", ref]);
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
      await this.git(main, ["update-ref", ref, "HEAD"]);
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
      case "merged": case "nothing": case "cut": return null;
      case "unresolved": return `@${merge.seat} ${turn}: your workspace still has conflicts from taking in the others' work, in ${listed(merge.files)}.`;
      case "conflict": return `@${merge.seat} ${turn}: it conflicts with what is there in ${listed(merge.files)}. It stays committed in your workspace, which takes in the others' work when your next turn starts. Git said:\n${merge.output}`;
      case "check_failed": return `@${merge.seat} ${turn}: after it, \`${mergeCheck}\` failed, so it was undone. It stays committed in your workspace. The command said:\n${merge.output}`;
      case "refused": return `@${merge.seat} ${turn}. Git said:\n${merge.output}`;
    }
  }

  /**
   * Island `from`'s main merged into island `into`'s, file by file: a file only `from` changed comes in as `from` left it; one
   * both changed keeps `into`'s version. With the merge check, `from`'s files come in only if it passes after them. Either way
   * `from`'s main is the merge's second parent, so no copy merges it again; then `from`'s seats are on `into`.
   */
  async join(into: number, from: number): Promise<IslandJoin> {
    return this.locked(async () => {
      const main = this.paths.main, ours = islandRef(into), theirs = islandRef(from), message = `island ${from + 1} merged into island ${into + 1}`;
      const head = (await this.git(main, ["rev-parse", theirs])).stdout.trim();
      const base = (await this.git(main, ["merge-base", ours, theirs])).stdout.trim();
      const mine = new Set(lines((await this.git(main, ["diff", "--name-only", "--no-renames", base, ours])).stdout));
      const changed = lines((await this.git(main, ["diff", "--name-status", "--no-renames", base, theirs])).stdout).map((line) => ({ gone: line.startsWith("D"), file: line.slice(line.indexOf("\t") + 1) }));
      const taken = changed.filter(({ file }) => !mine.has(file));
      await this.git(main, ["reset", "-q", "--hard", ours]);
      await this.git(main, ["merge", "-q", "--no-ff", "--no-commit", "-s", "ours", theirs]);
      const [kept, gone] = [taken.filter((f) => !f.gone).map((f) => f.file), taken.filter((f) => f.gone).map((f) => f.file)];
      if (kept.length) await this.git(main, ["checkout", theirs, "--", ...kept]);
      if (gone.length) await this.git(main, ["rm", "-q", "-f", "--", ...gone]);
      await this.git(main, ["commit", "-q", "--no-verify", "-m", message]);
      let outcome: IslandJoin["outcome"] = "merged", output = "";
      const checked = this.options.mergeCheck ? await this.sh(`cd ${quote(main)} && ${this.options.mergeCheck}`) : null;
      if (checked && checked.code !== 0) {
        [outcome, output] = ["check_failed", tail(checked)];
        await this.git(main, ["reset", "-q", "--hard", ours]);
        await this.git(main, ["merge", "-q", "--no-ff", "-s", "ours", "-m", `${message}, none of its files: the merge check failed`, theirs]);
      }
      await this.git(main, ["update-ref", ours, "HEAD"]);
      for (const [seat, at] of this.island ?? []) if (at === from) this.island!.set(seat, into);
      return { into, from, outcome, head, taken: outcome === "merged" ? taken.map((f) => f.file) : [], both: changed.filter(({ file }) => mine.has(file)).map((f) => f.file), output };
    });
  }

  /**
   * After the run: islands still apart joined into the lowest (island 1, which no join ever merges away), so main is left at
   * it; then each seat's last state kept in main's repository as refs/seats/<seat>. Returns the joins.
   */
  async finish(seats: readonly string[]): Promise<IslandJoin[]> {
    const joins: IslandJoin[] = [];
    const [into, ...rest] = [...new Set(this.island?.values())].sort((a, b) => a - b);
    for (const from of rest) joins.push(await this.join(into!, from));
    for (const seat of seats) await this.git(this.paths.main, ["fetch", "-q", this.copy(seat), `+HEAD:refs/seats/${seat}`]);
    return joins;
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
