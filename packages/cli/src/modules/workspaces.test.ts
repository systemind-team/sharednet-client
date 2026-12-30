import { execFile, execFileSync } from "node:child_process";
import { access, link, mkdir, mkdtemp, open, readFile, readdir, readlink, rename, rm, utimes, writeFile } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAIN_REF, MERGES, SeatWorkspaces, layerPath, parseWorkspaces, stopMarked, workspacesRule, type OwnOptions, type Shell } from "./workspaces.ts";

// Real git, many times: on a machine that has much else to do a test takes a while.
vi.setConfig({ testTimeout: 30_000 });

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

/** The shell the runner uses, here this machine's own: real git on real repositories. */
const sh: Shell = (script) => new Promise((resolve) => {
  // What a signal ended has 128 and its number for a code, as Docker has it.
  execFile("sh", ["-c", script], (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 128 + (constants.signals[error.signal!] ?? 0)) : 0, stdout, stderr }));
});
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** A check that keeps what it read of f.txt in build/, as Python keeps bytecode: it reads it again when its size or the second it was written in is another one. */
const KEEPS = `'${process.execPath}' -e '
  const fs = require("node:fs"), { size, mtimeMs } = fs.statSync("f.txt"), key = [size, Math.floor(mtimeMs / 1000)].join();
  let [of, text] = fs.existsSync("build/kept") ? JSON.parse(fs.readFileSync("build/kept", "utf8")) : [];
  if (of !== key) fs.writeFileSync("build/kept", JSON.stringify([key, text = fs.readFileSync("f.txt", "utf8")]));
  process.exit(text.startsWith("bad") ? 1 : 0)'`;

/** A workspace with a tracked file, an ignored built file, and a `baseline` tag; and room for the seats' copies. */
async function team(mergeCheck: string | null = null, seats: readonly string[] = ["a", "b"], shell: Shell = sh, options: Partial<OwnOptions> = {}, before: (main: string) => Promise<unknown> = async () => {}) {
  const root = await mkdtemp(join(tmpdir(), "sharednet-workspaces-"));
  cleanup.push(root);
  const main = join(root, "ws");
  await mkdir(join(main, "build"), { recursive: true });
  git(root, "init", "-q", "-b", "main", main);
  await writeFile(join(main, "f.txt"), "one\ntwo\nthree\n");
  await writeFile(join(main, ".gitignore"), "build/\n");
  await writeFile(join(main, "build", "tool"), "built\n");
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "base");
  git(main, "tag", "baseline");
  await before(main);
  let clock = 0;
  const workspaces = new SeatWorkspaces(shell, { main, seats: join(root, "ws.seats") }, { mergeCheck, now: () => (clock += 10), run: "run", sleep: async () => {}, ...options });
  // The copies are the caller's to make (in a run, overlay volumes over one base): here, plain copies; the first is the runner's own.
  for (const seat of [MERGES, ...seats]) execFileSync("sh", ["-c", `mkdir -p '${workspaces.copy(seat)}' && cp -a '${main}'/. '${workspaces.copy(seat)}'/`]);
  await workspaces.prepare();
  return { main, workspaces };
}

describe("--workspaces own", () => {
  it("refuses no turn for what a quick check has kept of the one before it, which it refused", async () => {
    const { workspaces } = await team(KEEPS, ["a", "b"], sh, { sleep });
    await writeFile(join(workspaces.copy("a"), "f.txt"), "bad\ntwo\nthree\n");
    await writeFile(join(workspaces.copy("b"), "b.txt"), "b\n");
    // Both within one second.
    await sleep(1_000 - (Date.now() % 1_000));
    expect((await workspaces.give("a", 1)).outcome).toBe("check_failed");
    expect((await workspaces.give("b", 1)).outcome).toBe("merged");
  });

  it("merges a turn's changes into main for the others to take in, and keeps what is ignored the seat's own", async () => {
    const { main, workspaces } = await team();
    expect(await readFile(join(workspaces.copy("a"), "build", "tool"), "utf8")).toBe("built\n");
    expect(git(main, "rev-parse", MAIN_REF)).toBe(git(main, "rev-parse", "HEAD"));
    await writeFile(join(workspaces.copy("a"), "f.txt"), "ONE\ntwo\nthree\n");
    await writeFile(join(workspaces.copy("a"), "build", "tool"), "rebuilt\n");
    const merge = await workspaces.give("a", 1);
    expect([merge.outcome, merge.files]).toEqual(["merged", ["f.txt"]]);
    expect(await readFile(join(main, "f.txt"), "utf8")).toBe("ONE\ntwo\nthree\n");
    // What is ignored stays the seat's own.
    expect(await readFile(join(main, "build", "tool"), "utf8")).toBe("built\n");
    expect(git(main, "log", "-1", "--format=%s")).toContain("a: turn 1");
    // b sees nothing of it until its next turn starts.
    expect(await readFile(join(workspaces.copy("b"), "f.txt"), "utf8")).toBe("one\ntwo\nthree\n");
    expect(await workspaces.takeIn("b")).toBeNull();
    expect(await readFile(join(workspaces.copy("b"), "f.txt"), "utf8")).toBe("ONE\ntwo\nthree\n");
    // A turn that changed nothing gives nothing.
    expect((await workspaces.give("b", 1)).outcome).toBe("nothing");
    expect(git(main, "diff", "--name-only", "baseline")).toBe("f.txt\n");
  });

  it("merges a turn although a check changed a file and left another where the turn brings one, and main hears of neither", async () => {
    // As a build or a test run does: it writes into a file of git's, and leaves a new one behind, which the next one does not find.
    const { main, workspaces } = await team("test ! -e beside.txt && echo left > beside.txt || exit 1; echo checked >> f.txt; echo left > new.txt; echo rebuilt > build/tool");
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    expect([git(main, "status", "--short"), git(main, "ls-files")]).toEqual(["", ".gitignore\na.txt\nf.txt\n"]);
    await writeFile(join(workspaces.copy("b"), "f.txt"), "one\nTWO by b\nthree\n");
    await writeFile(join(workspaces.copy("b"), "new.txt"), "new by b\n");
    const merge = await workspaces.give("b", 1);
    expect([merge.outcome, merge.files]).toEqual(["merged", ["f.txt", "new.txt"]]);
    expect([git(main, "status", "--short"), await readFile(join(main, "f.txt"), "utf8"), await readFile(join(main, "new.txt"), "utf8")]).toEqual(["", "one\nTWO by b\nthree\n", "new by b\n"]);
    // What git ignores, a build: the checks find the one the last of them made, and main's stays as it was.
    expect(await Promise.all([main, workspaces.copy(MERGES)].map((dir) => readFile(join(dir, "build", "tool"), "utf8")))).toEqual(["built\n", "rebuilt\n"]);
  });

  it("runs none of the repository's git hooks, which are for the person's own commits", async () => {
    const { main, workspaces } = await team();
    // As a check of commit messages does, or one that needs tools the image has not: every hook git knows here says no.
    for (const dir of [main, workspaces.copy("a"), workspaces.copy("b")])
      for (const hook of ["pre-commit", "commit-msg", "prepare-commit-msg", "pre-merge-commit", "post-merge", "post-checkout", "reference-transaction"])
        await writeFile(join(dir, ".git", "hooks", hook), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    await writeFile(join(workspaces.copy("b"), "b.txt"), "b\n");
    expect(await workspaces.takeIn("b")).toBeNull();
    expect((await workspaces.give("b", 1)).outcome).toBe("merged");
    expect(git(main, "ls-files").trim().split("\n")).toEqual([".gitignore", "a.txt", "b.txt", "f.txt"]);
  });

  it("tells a seat whose turn git would not commit, instead of taking the turn for an empty one", async () => {
    const { main, workspaces } = await team();
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    await writeFile(join(workspaces.copy("a"), ".git", "index.lock"), "");
    const merge = await workspaces.give("a", 1);
    expect(merge.outcome).toBe("refused");
    expect(workspaces.told(merge)).toMatch(/^@a your turn 1 was not merged into the team's workspace\. Git said:\n[^]*index\.lock/);
    expect(git(main, "ls-files")).not.toContain("a.txt");
    // Nothing is lost: once the lock is gone, the next turn brings it.
    await rm(join(workspaces.copy("a"), ".git", "index.lock"));
    expect((await workspaces.give("a", 2)).files).toEqual(["a.txt"]);
  });

  it("starts only when everything in main is committed or ignored", async () => {
    // The seats' copies start from a commit, so what is in none would reach nobody, and be written over by the first turn that changes it too.
    const { main, workspaces } = await team("false");
    await writeFile(join(main, "f.txt"), "one\ntwo\nthree\nmine, not committed\n");
    await mkdir(join(main, "my notes"));
    await writeFile(join(main, "my notes", "today.txt"), "mine\n");
    await mkdir(join(main, "lib", "__pycache__"), { recursive: true });
    await writeFile(join(main, "lib", "__pycache__", "x.pyc"), "x\n");
    await expect(workspaces.prepare()).rejects.toThrow(/committed or ignored.*f\.txt, my notes\/today\.txt\.$/);
    // Nothing was touched, and it starts once that is settled. A build and what Python left do not count.
    expect(await readFile(join(main, "f.txt"), "utf8")).toContain("mine, not committed");
    git(main, "add", "f.txt", "my notes");
    await expect(workspaces.prepare()).rejects.toThrow(/f\.txt/);
    git(main, "commit", "-q", "-m", "mine");
    await workspaces.prepare();
    expect(git(main, "rev-parse", MAIN_REF)).toBe(git(main, "rev-parse", "HEAD"));
  });

  it("never takes the files git ignored here before the run, whatever a turn does to .gitignore", async () => {
    const { main, workspaces } = await team("test ! -e broken");
    // A key, a build, and a name with what git reads as a pattern: ignored, so in no commit, and gone for good if lost.
    const mine = { ".env": "KEY=mine\n", "build/tool": "built\n", "data/a [1]*.db": "mine\n" };
    await mkdir(join(main, "data"));
    await writeFile(join(main, "data", "read.me"), "tracked\n");
    await writeFile(join(main, ".gitignore"), "build/\n.env\n*.db\n");
    git(main, "add", "-A");
    git(main, "commit", "-q", "-m", "more is ignored");
    await writeFile(join(main, ".env"), mine[".env"]);
    await writeFile(join(main, "data", "a [1]*.db"), mine["data/a [1]*.db"]);
    await workspaces.prepare();
    const still = async () => Promise.all(Object.entries(mine).map(async ([name, text]) => expect([name, await readFile(join(main, name), "utf8")]).toEqual([name, text])));
    for (const seat of ["a", "b"]) {
      execFileSync("sh", ["-c", `rm -rf '${workspaces.copy(seat)}' && cp -a '${main}' '${workspaces.copy(seat)}'`]);
      expect(await workspaces.takeIn(seat)).toBeNull();
    }
    // a writes a .gitignore of its own, as agents do, and changes the files it no longer names; the check undoes the turn.
    await writeFile(join(workspaces.copy("a"), ".gitignore"), "node_modules/\n");
    await writeFile(join(workspaces.copy("a"), ".env"), "KEY=a's\n");
    await writeFile(join(workspaces.copy("a"), "data", "a1.db"), "a's own\n");
    await writeFile(join(workspaces.copy("a"), "broken"), "");
    const undone = await workspaces.give("a", 1);
    expect([undone.outcome, undone.files]).toEqual(["check_failed", [".gitignore", "broken", "data/a1.db"]]);
    await still();
    // It goes in once the check passes: still without them.
    await rm(join(workspaces.copy("a"), "broken"));
    expect((await workspaces.give("a", 2)).files).toEqual([".gitignore", "data/a1.db"]);
    await still();
    // A turn that commits one by force is not merged, and its seat is told which.
    git(workspaces.copy("b"), "add", "-f", ".env");
    const forced = await workspaces.give("b", 1);
    expect([forced.outcome, forced.files]).toEqual(["refused", [".env"]]);
    expect(workspaces.told(forced)).toContain(".env");
    await still();
  });

  it("lets in no commit that holds a file git ignored here before the run, also when a later one takes it out, and says how to make them without it", async () => {
    // A key: what one commit holds stays in the history, and is pushed with it, whatever the next one does.
    for (const [ends, keys] of [["turn", [".env"]], ["commit", ["my keys/a 'b'.pem"]], ["turn", Array.from({ length: 30 }, (_, at) => `my keys/${at}.pem`)]] as const) {
      const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => {
        await writeFile(join(dir, ".gitignore"), "build/\n.env\n*.pem\n");
        git(dir, "commit", "-qam", "keys are ignored");
        await mkdir(join(dir, "my keys"));
        for (const name of keys) await writeFile(join(dir, name), "KEY=mine\n");
      });
      await workspaces.takeIn("a");
      const copy = workspaces.copy("a");
      await writeFile(join(copy, "a.txt"), "a\n");
      git(copy, "add", "-f", "a.txt", ...keys);
      git(copy, "commit", "-q", "-m", "with the key");
      git(copy, "rm", "-q", "--cached", ...keys);
      git(copy, "commit", "-q", "-m", "without it");
      const refused = ends === "turn" ? await workspaces.give("a", 1) : (await workspaces.giveCommitted([{ seat: "a", turn: 1 }]))[0]!;
      expect([refused.outcome, [...refused.files].sort()]).toEqual(["refused", [...keys].sort()]);
      expect(git(main, "log", "--format=%s", "-1")).toBe("keys are ignored\n");
      // What it is told, run as it stands there.
      const told = [...workspaces.told(refused)!.matchAll(/`(git [^`]+)`/gu)].map(([, command]) => command!);
      // More of them than one would name: one command for all.
      expect(told).toHaveLength(keys.length > 20 ? 1 : 2);
      expect(told.join("").length).toBeLessThan(200);
      for (const command of told) execFileSync("sh", ["-c", command], { cwd: copy });
      expect(await workspaces.give("a", 2)).toMatchObject({ outcome: "merged", files: ["a.txt"] });
      expect([await workspaces.finish(["a", "b"]), await workspaces.notes()]).toEqual([[], []]);
      // No commit has it, in any ref; and it lies where it was, on both sides.
      expect(git(main, "log", "--all", "--format=%s", "--", ...keys)).toBe("");
      for (const name of keys) expect(await Promise.all([main, copy].map((dir) => readFile(join(dir, name), "utf8")))).toEqual(["KEY=mine\n", "KEY=mine\n"]);
    }
  });

  it("lets in no such file either by a commit without a parent, or by one that a merge alone adds", async () => {
    for (const steps of [
      "git checkout -q --orphan fresh && git add -f .env && git commit -qm key && git rm -q --cached .env && git commit -qm gone && git checkout -q main && git merge -q --allow-unrelated-histories -m both fresh",
      "git checkout -q -b side && git commit -q --allow-empty -m side && git checkout -q main && git commit -q --allow-empty -m mine && git merge -q --no-commit side && git add -f .env && git commit -qm both && git rm -q --cached .env && git commit -qm gone",
    ]) {
      const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => {
        await writeFile(join(dir, ".gitignore"), "build/\n.env\n");
        git(dir, "commit", "-qam", "keys are ignored");
        await writeFile(join(dir, ".env"), "KEY=mine\n");
      });
      await workspaces.takeIn("a");
      const copy = workspaces.copy("a");
      execFileSync("sh", ["-c", `export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t; ${steps}; [ -e .env ] || echo KEY=mine > .env`], { cwd: copy, stdio: "ignore" });
      await writeFile(join(copy, "a.txt"), "a\n");
      expect(await workspaces.give("a", 1)).toMatchObject({ outcome: "refused", files: [".env"] });
      expect(await workspaces.finish(["a", "b"])).toEqual([]);
      expect([git(main, "log", "--all", "--format=%s", "--", ".env"), git(main, "show", "refs/seats/run/a:a.txt")]).toEqual(["", "a\n"]);
    }
  });

  it("knows a file git ignored here before the run by its name, also when what a seat puts there is in the repository already", async () => {
    // As an agent does that sets a project up: the example is in git, and so its content is nothing new.
    const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => {
      await writeFile(join(dir, ".gitignore"), "build/\n.env\n");
      await writeFile(join(dir, ".env.example"), "KEY=\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "an example");
      await writeFile(join(dir, ".env"), "KEY=mine\n");
    });
    await workspaces.takeIn("a");
    const copy = workspaces.copy("a");
    execFileSync("sh", ["-c", "cp .env.example .env && echo a > a.txt && git add -A && git add -f .env"], { cwd: copy });
    const merge = await workspaces.give("a", 1);
    expect([merge.outcome, merge.files]).toEqual(["refused", [".env"]]);
    expect(await workspaces.finish(["a", "b"])).toEqual([]);
    expect(git(main, "ls-tree", "--name-only", "refs/seats/run/a").trim().split("\n")).toEqual([".env.example", ".gitignore", "a.txt", "f.txt"]);
    expect([await readFile(join(main, ".env"), "utf8"), git(main, "log", "--all", "--format=%s", "--", ".env"), git(main, "for-each-ref", "refs/sharednet/changed")]).toEqual(["KEY=mine\n", "", ""]);
  });

  it("keeps a seat's last state without a file that git ignored here before the run, also from its branches, and leaves a stash with one in the copy", async () => {
    const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => {
      await writeFile(join(dir, ".gitignore"), "build/\n.env\n");
      git(dir, "commit", "-qam", "keys are ignored");
      await writeFile(join(dir, ".env"), "KEY=mine\n");
    });
    for (const seat of ["a", "b"]) await workspaces.takeIn(seat);
    const [a, b] = [workspaces.copy("a"), workspaces.copy("b")];
    await writeFile(join(a, "a.txt"), "a's\n");
    git(a, "add", "-f", ".env", "a.txt");
    git(a, "commit", "-q", "-m", "with the key");
    git(a, "branch", "other");
    expect((await workspaces.give("a", 1)).outcome).toBe("refused");
    await writeFile(join(b, "f.txt"), "one\ntwo\nthree by b\n");
    git(b, "add", "-f", ".env");
    git(b, "stash");
    expect(await workspaces.finish(["a", "b"])).toEqual([expect.stringMatching(/^b: what it stashed holds \.env, which git ignored here before the run/u)]);
    expect(git(main, "log", "--all", "--format=%s", "--", ".env")).toBe("");
    expect([git(main, "show", "refs/seats/run/a:a.txt"), git(main, "log", "-1", "--format=%s", "refs/seats/run/a")]).toEqual(["a's\n", "a: all it did since, without .env, which git ignored in the workspace before the run\n"]);
    expect(await workspaces.left("a")).toEqual(["a.txt"]);
    expect(await readFile(join(a, ".env"), "utf8")).toBe("KEY=mine\n");
  });

  it("writes nothing into another branch the person has switched main to, says so, and goes on once main is back", async () => {
    const { main, workspaces } = await team("test ! -e broken");
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    git(main, "checkout", "-q", "-b", "mine", "baseline");
    await writeFile(join(main, "f.txt"), "one\ntwo\nthree\nmine, not committed\n");
    await writeFile(join(workspaces.copy("b"), "b.txt"), "b\n");
    const away = /the workspace is now on the branch mine, and the team's work goes to main\. Nothing goes into it until it is back there: git checkout main$/;
    await expect(workspaces.give("b", 1)).rejects.toThrow(away);
    // A check would read the person's branch and take it for the team's work.
    await expect(workspaces.onMain(async () => "read")).rejects.toThrow(away);
    await expect(workspaces.handIn("true")).rejects.toThrow(away);
    expect([git(main, "log", "-1", "--format=%s"), git(main, "status", "--porcelain")]).toEqual(["base\n", " M f.txt\n"]);
    // What the seats did is kept all the same, and it goes in when main is back.
    expect(await workspaces.finish(["a", "b"])).toEqual([]);
    expect(await workspaces.left("b")).toEqual(["b.txt"]);
    git(main, "commit", "-qam", "mine");
    git(main, "checkout", "-q", "main");
    expect(await workspaces.give("b", 2)).toMatchObject({ outcome: "merged", files: ["b.txt"] });
    expect(git(main, "log", "-1", "--format=%s", "mine")).toBe("mine\n");
    // The same of a commit without a branch, elsewhere than the run left it; on a run that started so, it is what it goes on with.
    git(main, "checkout", "-q", "--detach", "baseline");
    await writeFile(join(workspaces.copy("a"), "a2.txt"), "a\n");
    await expect(workspaces.give("a", 2)).rejects.toThrow(/the workspace is now on a commit of its own, and the team's work goes to main\./);
  });

  it("goes on where main is on no branch, as a clone at a tag is", async () => {
    const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => void git(dir, "checkout", "-q", "--detach"));
    for (const turn of [1, 2]) {
      await writeFile(join(workspaces.copy("a"), `a${turn}.txt`), "a\n");
      expect((await workspaces.give("a", turn)).outcome).toBe("merged");
    }
    expect(git(main, "ls-files").trim().split("\n")).toEqual([".gitignore", "a1.txt", "a2.txt", "f.txt"]);
    expect(git(main, "branch", "--contains", "HEAD", "--format=%(refname:short)").trim()).toMatch(/^\(HEAD detached/u);
  });

  it("keeps a file that came into main while the run goes on and that git ignores, before a turn brings one of that name", async () => {
    // What was ignored before the run no turn may bring; this one the person made since, and git would write over it without a word.
    const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => {
      await writeFile(join(dir, ".gitignore"), "build/\n*.local\n");
      git(dir, "commit", "-qam", "local settings are ignored");
    });
    await workspaces.takeIn("a");
    await writeFile(join(main, "settings.local"), "the person's\n");
    await writeFile(join(workspaces.copy("a"), "settings.local"), "a's\n");
    git(workspaces.copy("a"), "add", "-f", "settings.local");
    expect(await workspaces.give("a", 1)).toMatchObject({ outcome: "merged", files: ["settings.local"] });
    expect(await readFile(join(main, "settings.local"), "utf8")).toBe("a's\n");
    await workspaces.finish(["a", "b"]);
    const [note, ...others] = await workspaces.notes(), ref = /refs\/sharednet\/changed\/\w+/u.exec(note!)![0];
    expect(others).toEqual([]);
    expect(git(main, "show", `${ref}:settings.local`)).toBe("the person's\n");
  });

  /** The ref a note names: files of main's as somebody had left them. */
  const aside = async (workspaces: SeatWorkspaces) => (await workspaces.notes()).join().match(/refs\/sharednet\/changed\/\w+/gu) ?? [];

  it("leaves all that somebody edits, stages, adds or deletes in main as it is, but for the files that the team changes too, which it keeps as they were", async () => {
    const { main, workspaces } = await team("test ! -e broken", ["a", "b"], sh, {}, async (dir) => {
      for (const name of ["edited.txt", "staged.txt", "gone.txt"]) await writeFile(join(dir, name), "the base's\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "more");
    });
    await writeFile(join(main, "edited.txt"), "by hand\n");
    await writeFile(join(main, "staged.txt"), "by hand\n");
    git(main, "add", "staged.txt");
    await rm(join(main, "gone.txt"));
    await writeFile(join(main, "notes.txt"), "by hand\n");
    const its = " M edited.txt\n D gone.txt\nM  staged.txt\n?? notes.txt\n";
    // A turn that does not pass, and one that does.
    await writeFile(join(workspaces.copy("b"), "broken"), "");
    expect((await workspaces.give("b", 1)).outcome).toBe("check_failed");
    expect(git(main, "status", "--short")).toBe(its);
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a's\n");
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    expect([git(main, "status", "--short"), await readFile(join(main, "a.txt"), "utf8"), await workspaces.notes()]).toEqual([its, "a's\n", []]);
    // Two files that the team changes too: one edited, one new on both sides.
    await writeFile(join(main, "f.txt"), "one\nedited by hand\nthree\n");
    await writeFile(join(main, "todo.txt"), "by hand\n");
    await writeFile(join(workspaces.copy("a"), "f.txt"), "one\ntwo\nthree by a\n");
    await writeFile(join(workspaces.copy("a"), "todo.txt"), "by a\n");
    expect(await workspaces.give("a", 2)).toMatchObject({ outcome: "merged", files: ["f.txt", "todo.txt"] });
    expect([git(main, "status", "--short"), await readFile(join(main, "f.txt"), "utf8"), await readFile(join(main, "todo.txt"), "utf8")]).toEqual([its, "one\ntwo\nthree by a\n", "by a\n"]);
    const [note, ...none] = await workspaces.notes(), [ref] = await aside(workspaces);
    expect(none).toEqual([]);
    expect(note).toBe(`files that somebody changed in the workspace while the run went on, and the team too, have the team's version now. As they were, they are kept: f.txt, todo.txt (git show ${ref}:<file>)`);
    expect(git(main, "diff", "--name-only", `${ref}^`, ref!)).toBe("f.txt\ntodo.txt\n");
    expect([git(main, "show", `${ref}:f.txt`), git(main, "show", `${ref}:todo.txt`)]).toEqual(["one\nedited by hand\nthree\n", "by hand\n"]);
  });

  it("builds on what somebody commits in main while the run goes on, also while a check runs, and hands it to the others", async () => {
    const gate = await mkdtemp(join(tmpdir(), "sharednet-workspaces-gate-"));
    cleanup.push(gate);
    // The first check waits for the commit; the merge is made and checked again on top of it.
    const { main, workspaces } = await team(`git log -1 --format=%s HEAD^1 >> '${gate}/on'; git diff --name-only ${MAIN_REF} HEAD >> '${gate}/changed'; while [ ! -e '${gate}/go' ]; do sleep 0.02; done; test ! -e broken`);
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a's\n");
    const giving = workspaces.give("a", 1);
    while (!(await access(join(gate, "on")).then(() => true, () => false))) await new Promise((wait) => setTimeout(wait, 20));
    await writeFile(join(main, "mine.txt"), "by hand\n");
    git(main, "add", "mine.txt");
    git(main, "commit", "-q", "-m", "mine");
    await writeFile(join(gate, "go"), "");
    expect(await giving).toMatchObject({ outcome: "merged", files: ["a.txt"] });
    // What a check finds changed is the turn's work alone, on either.
    expect([await readFile(join(gate, "on"), "utf8"), await readFile(join(gate, "changed"), "utf8")]).toEqual(["base\nmine\n", "a.txt\na.txt\n"]);
    expect(git(main, "log", "--first-parent", "--format=%s")).toBe("a: turn 1\nmine\nbase\n");
    await workspaces.takeIn("b");
    expect(git(workspaces.copy("b"), "ls-files")).toBe(".gitignore\na.txt\nf.txt\nmine.txt\n");
    // One that conflicts with a turn is like anybody else's work: the seat settles it.
    await writeFile(join(main, "f.txt"), "one\ntwo by hand\nthree\n");
    git(main, "commit", "-qam", "mine again");
    await writeFile(join(workspaces.copy("b"), "f.txt"), "one\ntwo by b\nthree\n");
    expect(await workspaces.give("b", 1)).toMatchObject({ outcome: "conflict", files: ["f.txt"] });
    expect([git(main, "status", "--short"), await workspaces.notes()]).toEqual(["", []]);
    // It has both sides as its next turn starts, although nothing of the team's has gone in since.
    expect(await workspaces.takeIn("b")).toContain("conflicts with your changes in f.txt");
    await writeFile(join(workspaces.copy("b"), "f.txt"), "one\ntwo by hand and by b\nthree\n");
    expect(await workspaces.give("b", 2)).toMatchObject({ outcome: "merged", files: ["f.txt"] });
    expect(await readFile(join(main, "f.txt"), "utf8")).toBe("one\ntwo by hand and by b\nthree\n");
    // What nobody's turn has met yet is there too as a turn starts, and is not taken for the seat's own when the run ends.
    await writeFile(join(main, "late.txt"), "by hand\n");
    git(main, "add", "late.txt");
    git(main, "commit", "-qm", "mine, late");
    expect(await workspaces.takeIn("a")).toBeNull();
    expect(await readFile(join(workspaces.copy("a"), "late.txt"), "utf8")).toBe("by hand\n");
    expect([await workspaces.finish(["a", "b"]), await workspaces.left("a"), await workspaces.left("b")]).toEqual([[], [], []]);
  });

  it("writes nothing into main while a merge, a rebase or another such step of the person's is not finished there, and says so", async () => {
    const { main, workspaces } = await team();
    git(main, "checkout", "-q", "-b", "mine");
    await writeFile(join(main, "f.txt"), "one\nmine\nthree\n");
    git(main, "commit", "-qam", "mine");
    git(main, "checkout", "-q", "main");
    await writeFile(join(main, "f.txt"), "one\ntwo, main\nthree\n");
    git(main, "commit", "-qam", "main's");
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a's\n");
    for (const [at, [step, ...args]] of ([["merge", "mine"], ["cherry-pick", "mine"], ["revert", "HEAD~1"]] as const).entries()) {
      if (step === "revert") {
        await writeFile(join(main, "f.txt"), "one\ntwo, once more\nthree\n");
        git(main, "commit", "-qam", "once more");
      }
      expect(() => execFileSync("git", ["-C", main, "-c", "user.name=t", "-c", "user.email=t@t", step, "--no-edit", ...args], { stdio: "ignore" })).toThrow();
      const before = [git(main, "rev-parse", "HEAD"), await readFile(join(main, "f.txt"), "utf8")];
      await expect(workspaces.give("a", at + 1)).rejects.toThrow(`a ${step} that somebody began in the workspace is not finished. Nothing of the team's goes into it before that is done, or dropped: git ${step} --abort`);
      expect([git(main, "rev-parse", "HEAD"), await readFile(join(main, "f.txt"), "utf8")]).toEqual(before);
      git(main, step, "--abort");
    }
    expect((await workspaces.give("a", 4)).outcome).toBe("merged");
  });

  /**
   * The runner's shell, in which somebody does something in main just before the n-th program that the script starts which writes a merge
   * there: `act`, a shell script. What it said, once it was run; null when the script had started fewer.
   */
  const inTheMiddle = async (act: string) => {
    const bin = await mkdtemp(join(tmpdir(), "sharednet-workspaces-bin-"));
    cleanup.push(bin);
    await writeFile(join(bin, "act"), act);
    await writeFile(join(bin, "git"), `#!/bin/sh\nPATH='${process.env.PATH}'\necho >> '${bin}/count'\n[ "$(wc -l < '${bin}/count')" != "$(cat '${bin}/nth' 2>/dev/null)" ] || (unset GIT_INDEX_FILE; sh '${bin}/act' > '${bin}/said' 2>&1; echo $? > '${bin}/code')\nexec "\${0##*/}" "$@"\n`, { mode: 0o755 });
    for (const name of ["cp", "mv", "rm", "cat"]) await link(join(bin, "git"), join(bin, name));
    const text = (name: string) => readFile(join(bin, name), "utf8").catch(() => null);
    return {
      shell: ((script) => sh(script.includes("sharednet-next") ? `PATH='${bin}':"$PATH"\n${script}` : script)) as Shell,
      at: (nth: number) => writeFile(join(bin, "nth"), String(nth)),
      did: async () => ({ code: await text("code"), said: await text("said") }),
    };
  };
  /**
   * What a person may do in main at any moment. `ready`: before; `again`: what they do when it was refused, as it is when another git is at
   * work. `saves`: the file is theirs then, also over what the team has just merged into it, as an editor does with any file.
   */
  const doing: Array<[what: string, act: { ready?: string; does: string; again?: string; after?: string; saves?: true }]> = [
    ["commits all that they have changed", { does: "git commit -qam mine" }],
    ["ends a commit begun before, which holds what was staged then", { ready: "git add f.txt mine.txt; git write-tree > .git/tree; git rev-parse HEAD > .git/parent", does: "git update-ref HEAD $(git commit-tree $(cat .git/tree) -p $(cat .git/parent) -m mine) $(cat .git/parent)", again: "git commit -qam mine" }],
    ["stages it", { does: "git add f.txt mine.txt" }],
    ["stashes it", { does: "git stash -q" }],
    ["saves the file once more", { does: "printf 'one by hand, again\\ntwo\\nthree\\n' > f.txt", saves: true }],
    ["switches to another branch", { does: "git stash -q && git checkout -q other", again: "git stash -q; git checkout -q other", after: "git checkout -q main" }],
    ["starts a branch of their own", { does: "git checkout -q -b own", after: "git checkout -q main" }],
    // An older git (2.25) that finds another at work gives up, and leaves the merge begun all the same.
    ["begins a merge and has not committed it yet", { does: "git merge -q --no-commit --no-ff side", again: "git merge --abort 2>/dev/null; git merge -q --no-commit --no-ff side", after: "[ ! -e .git/MERGE_HEAD ] || git commit -qm merged" }],
    ["begins a merge that stops in a conflict", { does: "git commit -qam mine && ! git merge -q other", again: "git commit -qam mine; git merge -q other || true", after: "[ ! -e .git/MERGE_HEAD ] || git merge --abort" }],
  ];
  it.each(doing)("writes a merge into main whole or not at all, at whatever moment of it somebody %s there", async (what, { ready = "", does, again = does, after = "", saves }) => {
    const tries = async (nth: number): Promise<boolean> => {
      const { shell, at, did } = await inTheMiddle(`export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t; ${does}`);
      const { main, workspaces } = await team(null, ["a", "b"], shell, { sleep: async () => {} }, async (dir) => {
        await writeFile(join(dir, "mine.txt"), "the base's\n");
        git(dir, "add", "-A");
        git(dir, "commit", "-qm", "more");
        git(dir, "checkout", "-q", "-b", "other");
        await writeFile(join(dir, "f.txt"), "another one\ntwo\nthree\n");
        git(dir, "commit", "-qam", "other");
        git(dir, "checkout", "-q", "-b", "side", "main");
        await writeFile(join(dir, "side.txt"), "aside\n");
        git(dir, "add", "-A");
        git(dir, "commit", "-qm", "side");
        git(dir, "checkout", "-q", "main");
      });
      const by = (script: string) => execFileSync("sh", ["-c", script], { cwd: main, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }, stdio: "ignore" });
      await writeFile(join(main, "f.txt"), "one by hand\ntwo\nthree\n");
      await writeFile(join(main, "mine.txt"), "by hand\n");
      by(ready);
      await writeFile(join(workspaces.copy("a"), "f.txt"), "one\ntwo\nthree by a\n");
      await writeFile(join(workspaces.copy("a"), "new.txt"), "by a\n");
      await at(nth);
      await workspaces.give("a", 1).catch(() => null);
      const { code, said } = await did(), where = () => `at ${nth}: ${code} ${said}\n${git(main, "status", "--short", "--branch")}${git(main, "log", "--all", "--oneline", "--graph")}`;
      if (code === null) return false;
      if (code !== "0\n") by(again);
      if (after) by(after);
      // The next turn brings what did not go in then, on top of what the person has done.
      await writeFile(join(workspaces.copy("a"), "more.txt"), "by a\n");
      expect(await workspaces.give("a", 2), where()).toMatchObject({ outcome: "merged" });
      const lines = async (file: string) => (await readFile(join(main, file), "utf8")).split("\n"), notes = (await workspaces.notes()).join();
      // The team's work is there, in what is committed and in the files.
      const over = saves && (await lines("f.txt"))[0] === "one by hand, again";
      expect([git(main, "show", "HEAD:f.txt").split("\n")[2], over || (await lines("f.txt"))[2], await lines("new.txt"), await lines("more.txt")], where()).toEqual(["three by a", over || "three by a", ["by a", ""], ["by a", ""]]);
      expect(git(main, "diff", "--name-only", "HEAD", "--", ...(over ? [] : ["f.txt"]), "new.txt", "more.txt"), where()).toBe("");
      // The person's too: committed, stashed, still in the file, or kept and named.
      for (const [file, text] of [["f.txt", saves ? "one by hand, again" : "one by hand"], ["mine.txt", "by hand"]] as const) {
        const kept = (await Promise.all([...notes.matchAll(/refs\/sharednet\/changed\/\w+/gu)].map(([ref]) => git(main, "show", `${ref}:${file}`)))).join();
        // And what is kept as theirs is not the team's.
        if (!saves) expect(kept, `${file} ${where()}`).not.toContain("by a");
        const stashed = git(main, "stash", "list") ? git(main, "show", `stash@{0}:${file}`) : "";
        expect([git(main, "show", `HEAD:${file}`), stashed, (await lines(file)).join("\n"), kept].some((one) => one.startsWith(text)), `${file} ${where()}`).toBe(true);
      }
      expect(execFileSync("sh", ["-c", "ls .git | grep -e lock -e sharednet- || true"], { cwd: main, encoding: "utf8" })).toBe("");
      return true;
    };
    // Every third moment, another third for each thing they do; SHAREDNET_EVERY_MOMENT=1 tries them all.
    const step = process.env.SHAREDNET_EVERY_MOMENT ? 1 : 3, all: boolean[] = [];
    while (!all.includes(false)) all.push(...await Promise.all([0, 1, 2, 3].map((at) => tries(1 + doing.findIndex(([one]) => one === what) % step + (all.length + at) * step))));
    expect(all.indexOf(false) * step).toBeGreaterThan(12);
  }, 120_000);

  it("keeps what somebody has put in the place of a file or a folder of the team's, or made a link of", async () => {
    const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => {
      for (const folder of ["lib", "src", "docs"]) await mkdir(join(dir, folder));
      for (const name of ["lib/x.txt", "lib/y.txt", "src/x.txt", "docs/x.txt", "file"]) await writeFile(join(dir, name), "the base's\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "more");
    });
    // A folder for a file, a file for a folder, a link for a folder, and a file and a folder where a turn brings the other.
    execFileSync("sh", ["-c", "rm file && mkdir file && echo mine > file/in.txt; rm -r lib && echo mine > lib; mkdir ../else && echo elsewhere > ../else/x.txt && rm -r src && ln -s ../else src; echo mine > new; mkdir other && echo mine > other/in.txt"], { cwd: main });
    execFileSync("sh", ["-c", "for f in file lib/x.txt src/x.txt docs/x.txt; do echo by a > $f; done; mkdir new && echo by a > new/in.txt; echo by a > other"], { cwd: workspaces.copy("a") });
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    const all = ["docs/x.txt", "file", "lib/x.txt", "new/in.txt", "other", "src/x.txt"];
    expect(await Promise.all([...all, "lib/y.txt", "../else/x.txt"].map((name) => readFile(join(main, name), "utf8")))).toEqual([...all.map(() => "by a\n"), "the base's\n", "elsewhere\n"]);
    expect(git(main, "status", "--short")).toBe("");
    const [ref, ...none] = await aside(workspaces);
    expect(none).toEqual([]);
    expect(["file/in.txt", "lib", "new", "other/in.txt", "src"].map((name) => git(main, "show", `${ref}:${name}`))).toEqual(["mine\n", "mine\n", "mine\n", "mine\n", "../else"]);
  });

  it("names what it had kept of a file when it is tried again and somebody has saved the file anew meanwhile, without that", async () => {
    // git takes a file away before it puts the new one there: an editor that looks just then finds none.
    for (const saved of ["new by hand\n", "one by hand\ntwo\nthree\nnew by hand\n"]) {
      let tried = 0;
      const { main, workspaces } = await team(null, ["a", "b"], ((script) => sh(script.includes("read-tree -m -u \"$as\"") && (tried += 1) === 1 ? script.replace(/\{ [^\n]* read-tree -m -u "\$as"/u, (rest) => `{ printf '${saved.replaceAll("\n", "\\n")}' > f.txt; exit 1; } &&\n${rest}`) : script)) as Shell, { sleep: async () => {} });
      await writeFile(join(main, "f.txt"), "one by hand\ntwo\nthree\n");
      await writeFile(join(workspaces.copy("a"), "f.txt"), "one\ntwo\nthree by a\n");
      expect((await workspaces.give("a", 1)).outcome).toBe("merged");
      const refs = await aside(workspaces), whole = saved.startsWith("one");
      expect([tried, refs.length]).toEqual([2, whole ? 1 : 2]);
      expect(refs.map((ref) => git(main, "show", `${ref}:f.txt`)).sort()).toEqual(whole ? [saved] : [saved, "one by hand\ntwo\nthree\n"].sort());
      expect((await workspaces.notes()).length).toBe(1);
    }
  });

  it("keeps files that somebody changed in main, also more of them than one command can name", async () => {
    const all = Array.from({ length: 640 }, (_, at) => `${"long-".repeat(42)}${at}.txt`);
    const write = (dir: string, text: string) => Promise.all(all.map((name) => writeFile(join(dir, name), text)));
    const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => {
      await write(dir, "one\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "many");
    });
    await write(main, "by hand\n");
    await write(workspaces.copy("a"), "by a\n");
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    const [ref] = await aside(workspaces);
    expect(git(main, "diff", "--name-only", `${ref}^`, ref!).trim().split("\n")).toHaveLength(all.length);
    expect([git(main, "show", `${ref}:${all[7]}`), await readFile(join(main, all[7]!), "utf8"), git(main, "status", "--short")]).toEqual(["by hand\n", "by a\n", ""]);
    expect(await workspaces.notes()).toEqual([expect.stringMatching(/ and 634 more \(git show/u)]);
  });

  it("does not start where git was told not to look at a file that is there: what is in it, and what a seat changes in it, would reach nobody", async () => {
    const { main, workspaces } = await team();
    for (const [flag, back] of [["--skip-worktree", "--no-skip-worktree"], ["--assume-unchanged", "--no-assume-unchanged"]] as const) {
      git(main, "update-index", flag, "f.txt");
      await expect(workspaces.prepare()).rejects.toThrow(/git was told not to look at f\.txt \(git update-index --skip-worktree or --assume-unchanged\)/u);
      git(main, "update-index", back, "f.txt");
    }
    // One that is not there, as in a sparse checkout, is no work of anybody's.
    git(main, "update-index", "--skip-worktree", "f.txt");
    await rm(join(main, "f.txt"));
    await workspaces.prepare();
  });

  it("starts with the run's own record in main, which is nobody's work", async () => {
    const { main, workspaces } = await team("false", ["a"], sh, { outside: ["runs/rom_x"] });
    await mkdir(join(main, "runs", "rom_x"), { recursive: true });
    await writeFile(join(main, "runs", "rom_x", "wakes.ndjson"), "{}\n");
    await workspaces.prepare();
    // An older record there is not this run's: it has to be ignored, like anything else.
    await mkdir(join(main, "runs", "rom_old"));
    await writeFile(join(main, "runs", "rom_old", "wakes.ndjson"), "{}\n");
    await expect(workspaces.prepare()).rejects.toThrow(/committed or ignored/);
    await workspaces.takeIn("a");
    execFileSync("cp", ["-r", join(main, "runs"), workspaces.copy("a")]);
    await rm(join(workspaces.copy("a"), "runs", "rom_old"), { recursive: true });
    expect((await workspaces.give("a", 1)).outcome).toBe("nothing");
    expect(await readFile(join(main, "runs", "rom_x", "wakes.ndjson"), "utf8")).toBe("{}\n");
  });

  it("reads git's answers whatever the names are, and whatever the repository's settings say", async () => {
    const odd = "\u8bf4\u660e \"1\".md", { main, workspaces } = await team();
    await writeFile(join(main, odd), "one\ntwo\n");
    git(main, "config", "status.showUntrackedFiles", "no");
    await expect(workspaces.prepare()).rejects.toThrow(/committed or ignored/);
    git(main, "add", "-A");
    git(main, "commit", "-q", "-m", "odd");
    git(main, "config", "merge.ff", "only");
    await workspaces.prepare();
    for (const seat of ["a", "b"]) {
      execFileSync("sh", ["-c", `rm -rf '${workspaces.copy(seat)}' && cp -a '${main}' '${workspaces.copy(seat)}'`]);
      await workspaces.takeIn(seat);
      await writeFile(join(workspaces.copy(seat), odd), `one\ntwo by ${seat}\n`);
    }
    expect((await workspaces.give("a", 1)).files).toEqual([odd]);
    expect(await workspaces.give("b", 1)).toMatchObject({ outcome: "conflict", files: [odd] });
    expect(await workspaces.takeIn("b")).toContain("both sides");
    // Left as it is, with both sides in it, it goes nowhere.
    expect(await workspaces.give("b", 2)).toMatchObject({ outcome: "unresolved", files: [odd] });
    expect(await readFile(join(main, odd), "utf8")).toBe("one\ntwo by a\n");
  });

  it("merges nothing of a turn that left conflicts, also in more files than one command can name", async () => {
    const names = Array.from({ length: 640 }, (_, at) => `${"long-".repeat(42)}${at}.txt`);
    const write = (dir: string, text: string) => Promise.all(names.map((name) => writeFile(join(dir, name), text)));
    const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => {
      await write(dir, "one\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "many");
    });
    await write(workspaces.copy("a"), "one by a\n");
    await write(workspaces.copy("b"), "one by b\n");
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    expect((await workspaces.give("b", 1)).outcome).toBe("conflict");
    expect(await workspaces.takeIn("b")).toContain("both sides");
    const merge = await workspaces.give("b", 2);
    expect([merge.outcome, merge.files.length]).toEqual(["unresolved", names.length]);
    expect(await readFile(join(main, names[7]!), "utf8")).toBe("one by a\n");
  }, 30_000);

  it("tells a seat of a repository inside its copy, of which git takes no file, and merges the files once it is none", async () => {
    const { main, workspaces } = await team(), copy = workspaces.copy("a");
    await workspaces.takeIn("a");
    await mkdir(join(copy, "service"));
    git(copy, "init", "-q", "service");
    await writeFile(join(copy, "service", "server.js"), "the work\n");
    await writeFile(join(copy, "beside.txt"), "kept\n");
    // Without a commit git stops there and only says that; with one it would take a pointer, and nothing else. A seat hears the same of both.
    const none = await workspaces.give("a", 1);
    expect([none.outcome, none.files]).toEqual(["refused", ["service"]]);
    expect(workspaces.told(none)).toMatch(/^@a your turn 1 was not merged into the team's workspace:\nservice is a git repository of its own .* remove its \.git\./);
    expect(await workspaces.finish(["a"])).toEqual([expect.stringMatching(/^a: service is a git repository/)]);
    expect([await workspaces.left("a"), workspaces.notKept.get("a"), git(main, "show", "refs/seats/run/a:beside.txt")]).toEqual([["beside.txt"], ["service"], "kept\n"]);
    git(join(copy, "service"), "add", "-A");
    git(join(copy, "service"), "commit", "-q", "-m", "init");
    const merge = await workspaces.give("a", 2);
    expect([merge.outcome, merge.files]).toEqual(["refused", ["service"]]);
    expect(workspaces.told(merge)).toMatch(/^@a your turn 2 was not merged into the team's workspace:\nservice is a git repository of its own/);
    // As long as its files are there alone, the copy has to stay.
    expect(await workspaces.finish(["a", "b"])).toEqual([expect.stringMatching(/^a: service is a git repository/)]);
    await rm(join(copy, "service", ".git"), { recursive: true });
    expect((await workspaces.give("a", 3)).files).toEqual(["beside.txt", "service/server.js"]);
    expect([await workspaces.finish(["a", "b"]), await workspaces.notes()]).toEqual([[], []]);
    // Committed by the seat itself, the pointer is refused as well.
    await workspaces.takeIn("b");
    execFileSync("sh", ["-c", `cd '${workspaces.copy("b")}' && git init -q lib && cd lib && echo x > x && git add x && git -c user.name=t -c user.email=t@t commit -qm x && cd .. && git add lib 2>/dev/null && git -c user.name=t -c user.email=t@t commit -qm lib`]);
    expect(await workspaces.give("b", 1)).toMatchObject({ outcome: "refused", files: ["lib"] });
    expect(await workspaces.finish(["a", "b"])).toHaveLength(1);
    expect(git(main, "ls-files")).not.toContain("lib");
  });

  it("takes nothing of a `git worktree` in a seat's copy for the seat's work, though its .git names a folder that is not there", async () => {
    const { main, workspaces } = await team(null, ["a"], sh, {}, async (dir) => {
      git(dir, "checkout", "-q", "-b", "old");
      await mkdir(join(dir, "docs"));
      await writeFile(join(dir, "docs", "only old.txt"), "old\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "old");
      git(dir, "checkout", "-q", "main");
    }), a = workspaces.copy("a"), look = join(a, ".claude", "worktrees", "to look at");
    await workspaces.takeIn("a");
    git(a, "worktree", "add", "-q", look, "old");
    const right = await readFile(join(look, ".git"), "utf8");
    // In a container the seat's copy has another path than where the runner's git sees it.
    await writeFile(join(look, ".git"), "gitdir: /not here/.git/worktrees/look\n");
    await writeFile(join(a, "a.txt"), "a\n");
    const refused = await workspaces.give("a", 1);
    expect([refused.outcome, refused.files]).toEqual(["refused", [".claude/worktrees/to look at"]]);
    expect(workspaces.told(refused)).toContain("git worktree remove");
    // Nor once the seat has committed it, where its path is right: then git would only say that there is no repository.
    await writeFile(join(look, ".git"), right);
    git(a, "add", "-A");
    git(a, "commit", "-qm", "all of it");
    await writeFile(join(look, ".git"), "gitdir: /not here/.git/worktrees/look\n");
    expect(await workspaces.give("a", 2)).toMatchObject({ outcome: "refused", files: [".claude/worktrees/to look at"] });
    expect(await workspaces.finish(["a"])).toHaveLength(1);
    expect(await workspaces.left("a")).toEqual([".claude/worktrees/to look at", "a.txt"]);
    git(a, "worktree", "prune");
    await rm(look, { recursive: true });
    expect(await workspaces.give("a", 3)).toMatchObject({ outcome: "merged", files: ["a.txt"] });
    expect(git(main, "ls-files")).not.toContain("only old");
  });

  it("keeps what a merge that stopped has brought into the folder where a seat has a `git worktree`", async () => {
    for (const ignored of [true, false]) {
      const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => {
        await mkdir(join(dir, "-w"));
        await writeFile(join(dir, "-w", "changed.txt"), "old\n");
        await writeFile(join(dir, "-w", "gone.txt"), "old\n");
        git(dir, "add", "-A");
        git(dir, "commit", "-qm", "a folder");
      }), a = workspaces.copy("a"), b = workspaces.copy("b");
      await workspaces.takeIn("a");
      await workspaces.takeIn("b");
      await writeFile(join(a, "f.txt"), "a's\n");
      expect(await workspaces.give("a", 1)).toMatchObject({ outcome: "merged" });
      await writeFile(join(b, "-w", "b.txt"), "b\n");
      await writeFile(join(b, "-w", "changed.txt"), "b's\n");
      await rm(join(b, "-w", "gone.txt"));
      await writeFile(join(b, "f.txt"), "b's\n");
      git(b, "add", "-A");
      git(b, "commit", "-qm", "b");
      // Then its file is in main, and a's next change to the same line meets it in a merge that stops.
      await workspaces.give("b", 1);
      await workspaces.takeIn("b");
      await writeFile(join(b, "f.txt"), "both\n");
      expect(await workspaces.give("b", 2)).toMatchObject({ outcome: "merged" });
      const looks = async () => {
        await writeFile(join(a, "-w", ".git"), "gitdir: /not here/.git/worktrees/-w\n");
        await writeFile(join(a, "-w", "only here.txt"), "x\n");
      };
      await writeFile(join(a, "f.txt"), "a's again\n");
      if (ignored) {
        await looks();
        expect(await workspaces.give("a", 2)).toMatchObject({ outcome: "refused", files: ["-w"] });
        await writeFile(join(a, ".gitignore"), "build/\n-w/\n");
      }
      expect(await workspaces.give("a", 3)).toMatchObject({ outcome: "conflict", files: ["f.txt"] });
      await workspaces.takeIn("a");
      expect(await readFile(join(a, "-w", "b.txt"), "utf8")).toBe("b\n");
      await writeFile(join(a, "f.txt"), "all\n");
      if (!ignored) {
        await looks();
        const refused = await workspaces.give("a", 4);
        expect(refused).toMatchObject({ outcome: "refused", files: ["-w"] });
        expect(workspaces.told(refused)).toContain("`git checkout -- <folder>`");
        await rm(join(a, "-w"), { recursive: true });
        git(a, "checkout", "--", "./-w");
      }
      expect(await workspaces.give("a", 5)).toMatchObject({ outcome: "merged" });
      expect(git(main, "ls-files", "./-w")).toBe("-w/b.txt\n-w/changed.txt\n");
      expect(git(main, "show", "HEAD:-w/changed.txt")).toBe("b's\n");
      expect(git(main, "show", "HEAD:f.txt")).toBe("all\n");
    }
  });

  it("keeps the team's files in a folder where a seat, or a test of its, ran `git init`", async () => {
    const { main, workspaces } = await team(null, ["a"], sh, {}, async (dir) => {
      await mkdir(join(dir, "tests", "fixture"), { recursive: true });
      await writeFile(join(dir, "tests", "fixture", "in.txt"), "in\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "a fixture");
    }), a = workspaces.copy("a");
    await workspaces.takeIn("a");
    git(join(a, "tests", "fixture"), "init", "-q");
    await writeFile(join(a, "tests", "fixture", "out.txt"), "out\n");
    expect(await workspaces.give("a", 1)).toMatchObject({ outcome: "merged", files: ["tests/fixture/out.txt"] });
    // Of a turn that is refused for a repository beside them, no file of the team's goes when that is then ignored.
    git(a, "init", "-q", "tests/other");
    await writeFile(join(a, "tests", "other", "x"), "x\n");
    git(join(a, "tests", "other"), "add", "x");
    git(join(a, "tests", "other"), "commit", "-qm", "x");
    expect(await workspaces.give("a", 2)).toMatchObject({ outcome: "refused", files: ["tests/other"] });
    await writeFile(join(a, ".gitignore"), "build/\ntests/other/\ntests/fixture/\n");
    expect(await workspaces.give("a", 3)).toMatchObject({ outcome: "merged", files: [".gitignore"] });
    expect(git(main, "ls-files", "tests")).toBe("tests/fixture/in.txt\ntests/fixture/out.txt\n");
  });

  it("does not start on a workspace with a git repository inside it, of which no copy could give anything back", async () => {
    const { main, workspaces } = await team();
    git(main, "init", "-q", "-b", "main", "vendor/lib");
    await writeFile(join(main, "vendor", "lib", "lib.c"), "x\n");
    git(join(main, "vendor", "lib"), "add", "-A");
    git(join(main, "vendor", "lib"), "commit", "-q", "-m", "lib");
    git(main, "-c", "advice.addEmbeddedRepo=false", "add", "vendor/lib");
    git(main, "commit", "-q", "-m", "as a submodule");
    await expect(workspaces.prepare()).rejects.toThrow(/cannot carry .* git repository .*: vendor\/lib\./);
    // One nobody has checked out is an empty folder.
    execFileSync("mv", [join(main, "vendor", "lib"), join(main, "..", "lib")]);
    await mkdir(join(main, "vendor", "lib"));
    await workspaces.prepare();
    // What a seat puts there git does not see: it hears so, and that is not lost with its copy.
    const copy = workspaces.copy("a");
    execFileSync("sh", ["-c", `rm -rf '${copy}' && cp -a '${main}' '${copy}'`]);
    expect((await workspaces.give("a", 1)).outcome).toBe("nothing");
    await writeFile(join(copy, "vendor", "lib", "new.c"), "a's\n");
    const merge = await workspaces.give("a", 2);
    expect([merge.outcome, merge.files]).toEqual(["refused", ["vendor/lib"]]);
    expect(workspaces.told(merge)).toMatch(/^@a your turn 2 was not merged into the team's workspace:\nvendor\/lib is a submodule's folder, and git takes none of the files in one, nor a commit/u);
    expect(await workspaces.finish(["a"])).toEqual([expect.stringMatching(/^a: vendor\/lib is a submodule's folder/u)]);
    // Checked out by the seat itself, to build with it, it is as git has it: until the seat changes something there.
    execFileSync("sh", ["-c", `rm '${copy}/vendor/lib/new.c' && cp -a '${join(main, "..", "lib")}'/. '${copy}/vendor/lib'/`]);
    expect((await workspaces.give("a", 3)).outcome).toBe("nothing");
    await writeFile(join(copy, "vendor", "lib", "lib.c"), "a's\n");
    expect(await workspaces.give("a", 4)).toMatchObject({ outcome: "refused", files: ["vendor/lib"] });
    // Committed there, it is in no repository that anyone else gets at, also when the seat has committed that commit's name.
    const its = join(copy, "vendor", "lib");
    git(its, "commit", "-qam", "a's");
    expect(await workspaces.give("a", 5)).toMatchObject({ outcome: "refused", files: ["vendor/lib"] });
    git(copy, "commit", "-qam", "lib");
    expect(await workspaces.give("a", 6)).toMatchObject({ outcome: "refused", files: ["vendor/lib"] });
    expect(await workspaces.finish(["a"])).toHaveLength(1);
    // One that its remote has is a change like any other.
    git(join(main, "..", "lib"), "commit", "-q", "--allow-empty", "-m", "theirs");
    git(its, "fetch", "-q", join(main, "..", "lib"), "main:refs/remotes/origin/main");
    git(its, "reset", "-q", "--hard", "origin/main");
    expect(await workspaces.give("a", 7)).toMatchObject({ outcome: "merged", files: ["vendor/lib"] });
    expect(git(main, "rev-parse", "HEAD:vendor/lib")).toBe(git(its, "rev-parse", "HEAD"));
    expect(git(main, "status", "--porcelain")).toBe("");
  });

  it("keeps what a seat stashed and never took out again, and not what the person had stashed before", async () => {
    const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => {
      await writeFile(join(dir, "f.txt"), "the person's\n");
      git(dir, "stash");
    });
    await workspaces.takeIn("a");
    const copy = workspaces.copy("a");
    for (const text of ["first", "second"]) {
      await writeFile(join(copy, "f.txt"), `${text}\n`);
      git(copy, "stash");
    }
    expect((await workspaces.give("a", 1)).outcome).toBe("nothing");
    // It went to nobody, so whoever started the run hears where it is.
    expect([await workspaces.finish(["a", "b"]), await workspaces.notes()]).toEqual([[], [0, 1].map((at) => expect.stringContaining(`git stash show -p refs/seats/run/a.stash/${at}`))]);
    expect(git(main, "for-each-ref", "--format=%(refname)", "refs/seats").trim().split("\n")).toEqual(["refs/seats/run/a", "refs/seats/run/a.stash/0", "refs/seats/run/a.stash/1", "refs/seats/run/b"]);
    expect([0, 1].map((at) => git(main, "show", `refs/seats/run/a.stash/${at}:f.txt`))).toEqual(["second\n", "first\n"]);
  });

  it("tells a seat once of commits it left on a branch of its own, and keeps them when the run ends", async () => {
    const { main, workspaces } = await team(), copy = workspaces.copy("a");
    git(main, "branch", "dev");
    await workspaces.takeIn("a");
    git(copy, "checkout", "-q", "-b", "feature/x");
    await writeFile(join(copy, "x.txt"), "x\n");
    git(copy, "add", "-A");
    git(copy, "commit", "-q", "-m", "x");
    git(copy, "checkout", "-q", "main");
    const merge = await workspaces.give("a", 1);
    expect([merge.outcome, merge.branches]).toEqual(["nothing", ["feature/x"]]);
    expect(workspaces.told(merge)).toContain("feature/x holds commits of yours");
    expect(workspaces.told(await workspaces.give("a", 2))).toBeNull();
    expect([await workspaces.finish(["a", "b"]), await workspaces.notes()]).toEqual([[], [expect.stringMatching(/^a left commits on a branch of its own, feature\/x, .*: git log HEAD\.\.refs\/seats\/run\/a\.branches\/feature\/x$/u)]]);
    expect(git(main, "show", "refs/seats/run/a.branches/feature/x:x.txt")).toBe("x\n");
    // Merged in, it is like any other work.
    git(copy, "merge", "-q", "feature/x");
    expect((await workspaces.give("a", 3)).files).toEqual(["x.txt"]);
    expect([await workspaces.finish(["a", "b"]), await workspaces.notes()]).toEqual([[], []]);
  });

  it("stops a merge check that does not end, and undoes the merge it ran on", async () => {
    const { main, workspaces } = await team("test ! -e endless || sleep 60", ["a", "b"], sh, { checkLimitS: 1, now: Date.now });
    await writeFile(join(workspaces.copy("a"), "endless"), "");
    const merge = await workspaces.give("a", 1);
    expect(merge.outcome).toBe("check_failed");
    expect(merge.output).toMatch(/had not ended .* was stopped/);
    await writeFile(join(workspaces.copy("b"), "b.txt"), "b\n");
    expect((await workspaces.give("b", 1)).outcome).toBe("merged");
    expect(git(main, "ls-files")).not.toContain("endless");
  });

  it.each([[137, "KILL"], [143, "TERM"]])("says that a check was stopped also where the image's timeout leaves the command's own code, %d", async (code, signal) => {
    // BusyBox's: not 124 when the time is up, but what the signal made of the command.
    const bin = await mkdtemp(join(tmpdir(), "sharednet-workspaces-timeout-"));
    cleanup.push(bin);
    await writeFile(join(bin, "timeout"), `#!/bin/sh\nshift 2; [ "$1" = 9 ] && exit 0; sleep "$1"; kill -${signal} $$\n`, { mode: 0o755 });
    const shell: Shell = (script) => sh(`PATH='${bin}':"$PATH"; export PATH; ${script}`);
    const { workspaces } = await team("sleep 30", ["a", "b"], shell, { checkLimitS: 1, now: Date.now });
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a's\n");
    const merge = await workspaces.give("a", 1);
    expect(merge.outcome).toBe("check_failed");
    expect(merge.output).toMatch(/had not ended .* was stopped/u);
    // The same code from a command that ends by itself is that command's own.
    const { workspaces: others } = await team(`exit ${code}`, ["a", "b"], sh, { checkLimitS: 60, now: Date.now });
    await writeFile(join(others.copy("a"), "a.txt"), "a's\n");
    expect(await others.give("a", 1)).toMatchObject({ outcome: "check_failed", output: "" });
  });

  it("leaves an earlier run's kept states alone", async () => {
    const { main, workspaces } = await team();
    await writeFile(join(workspaces.copy("a"), "half.txt"), "of the first run\n");
    await workspaces.keep("a", 1);
    await workspaces.finish(["a"]);
    const next = new SeatWorkspaces(sh, { main, seats: join(main, "..", "next.seats") }, { mergeCheck: null, now: () => 0, run: "next" });
    for (const one of [MERGES, "a"]) execFileSync("sh", ["-c", `mkdir -p '${next.copy(one)}' && cp -a '${main}'/. '${next.copy(one)}'/`]);
    await next.prepare();
    await next.finish(["a"]);
    expect(git(main, "show", "refs/seats/run/a:half.txt")).toBe("of the first run\n");
    expect(git(main, "for-each-ref", "--format=%(refname)", "refs/seats").trim().split("\n")).toEqual(["refs/seats/next/a", "refs/seats/run/a"]);
  });

  it("leaves what Python left behind out of a turn, and the workspace's .gitignore as it is", async () => {
    const { main, workspaces } = await team();
    for (const seat of ["a", "b"]) {
      expect(await workspaces.takeIn(seat)).toBeNull();
      const pkg = join(workspaces.copy(seat), "pkg");
      await mkdir(join(pkg, "__pycache__"), { recursive: true });
      await writeFile(join(pkg, "__pycache__", "m.pyc"), `compiled by ${seat}`);
      await writeFile(join(pkg, `${seat}.py`), "1\n");
      const merge = await workspaces.give(seat, 1);
      expect([merge.outcome, merge.files]).toEqual(["merged", [`pkg/${seat}.py`]]);
    }
    expect(git(main, "show", "HEAD:.gitignore")).toBe("build/\n");
  });

  it("undoes a merge that conflicts, tells that seat alone, and leaves the conflict in its copy to resolve", async () => {
    const { main, workspaces } = await team();
    await writeFile(join(workspaces.copy("a"), "f.txt"), "one\nTWO by a\nthree\n");
    await writeFile(join(workspaces.copy("b"), "f.txt"), "one\nTWO by b\nthree\n");
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    const conflict = await workspaces.give("b", 1);
    expect([conflict.outcome, conflict.files]).toEqual(["conflict", ["f.txt"]]);
    expect(conflict.output).toContain("CONFLICT");
    expect(SeatWorkspaces.told(conflict, null)).toMatch(/^@b your turn 1 was not merged.*conflicts with what is there in f\.txt/su);
    expect(await readFile(join(main, "f.txt"), "utf8")).toBe("one\nTWO by a\nthree\n");
    expect(git(main, "status", "--porcelain", "--untracked-files=no")).toBe("");
    // Its next turn takes in main, and the conflict is in its own file.
    expect(await workspaces.takeIn("b")).toMatch(/conflicts with your changes in f\.txt/u);
    expect(await readFile(join(workspaces.copy("b"), "f.txt"), "utf8")).toContain("<<<<<<<");
    const unresolved = await workspaces.give("b", 2);
    expect([unresolved.outcome, unresolved.files]).toEqual(["unresolved", ["f.txt"]]);
    // A copy in the middle of a merge is left as it is when a turn starts, and its seat reminded.
    expect(await workspaces.takeIn("b")).toMatch(/^Until this is settled in your workspace, nothing of yours is merged and nothing of the others' comes in\. f\.txt holds both sides between/u);
    await writeFile(join(workspaces.copy("b"), "f.txt"), "one\nTWO by a and b\nthree\n");
    expect((await workspaces.give("b", 3)).outcome).toBe("merged");
    expect(await readFile(join(main, "f.txt"), "utf8")).toBe("one\nTWO by a and b\nthree\n");
    expect(SeatWorkspaces.told(await workspaces.give("b", 4), null)).toBeNull();
  });

  it("merges no side of a conflict that git cannot mark over the other before the seat has chosen", async () => {
    // Git leaves one side in the copy where a file cannot hold both, and where one side deleted it: nothing says the seat wants that one.
    const files = { "logo.bin": "PNG\0one", "photo.bin": "PNG\0one", "third.bin": "PNG\0one", "gone.txt": "one\n", "kept.txt": "one\n" };
    const write = (dir: string, all: Record<string, string>) => Promise.all(Object.entries(all).map(([name, text]) => writeFile(join(dir, name), text)));
    const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => {
      await write(dir, files);
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "files");
    });
    const [a, b] = [workspaces.copy("a"), workspaces.copy("b")];
    await write(a, { "logo.bin": "PNG\0by a", "photo.bin": "PNG\0by a", "third.bin": "PNG\0by a", "kept.txt": "by a\n" });
    await rm(join(a, "gone.txt"));
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    await write(b, { "logo.bin": "PNG\0by b", "photo.bin": "PNG\0by b", "third.bin": "PNG\0by b", "gone.txt": "by b\n" });
    await rm(join(b, "kept.txt"));
    expect((await workspaces.give("b", 1)).outcome).toBe("conflict");
    const said = await workspaces.takeIn("b");
    for (const one of ["logo.bin (it is --ours)", "gone.txt (it is --ours; --theirs deleted it)", "kept.txt (it is --theirs; --ours deleted it)"]) expect(said).toContain(one);
    // The seat does nothing about it: nothing goes in, and it is told how to choose.
    const left = await workspaces.give("b", 2);
    expect([left.outcome, left.files.sort()]).toEqual(["unresolved", ["gone.txt", "kept.txt", "logo.bin", "photo.bin", "third.bin"]]);
    expect(workspaces.told(left)).toMatch(/^@b your turn 2 was not merged into the team's workspace: .*`git add -- <file>` keeps what is there/u);
    expect(await readFile(join(main, "logo.bin"), "utf8")).toBe("PNG\0by a");
    // Its own side, theirs, one made of both, and two deletions settled either way.
    git(b, "add", "logo.bin");
    git(b, "checkout", "--theirs", "--", "photo.bin");
    git(b, "add", "photo.bin");
    await writeFile(join(b, "third.bin"), "PNG\0by both");
    git(b, "add", "gone.txt");
    git(b, "rm", "-q", "--", "kept.txt");
    expect(await workspaces.give("b", 3)).toMatchObject({ outcome: "merged", files: ["gone.txt", "kept.txt", "logo.bin", "third.bin"] });
    expect(await Promise.all(["logo.bin", "photo.bin", "third.bin", "gone.txt"].map((name) => readFile(join(main, name), "utf8")))).toEqual(["PNG\0by b", "PNG\0by a", "PNG\0by both", "by b\n"]);
  });

  it("does not say of a new file that the other side deleted it", async () => {
    // One makes a file, the other a folder of that name: git puts the file beside it under another name, and only one side has that.
    const { workspaces } = await team();
    await writeFile(join(workspaces.copy("a"), "docs"), "all of it\n");
    await mkdir(join(workspaces.copy("b"), "docs"));
    await writeFile(join(workspaces.copy("b"), "docs", "read.me"), "some of it\n");
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    expect((await workspaces.give("b", 1)).outcome).toBe("conflict");
    const said = await workspaces.takeIn("b");
    // An older git leaves the folder's name as the one that is unmerged.
    expect(said).toMatch(/docs~\w+ \(it is --theirs; --ours has no such file\)|docs \(a folder here, a file on the other side: /u);
    git(workspaces.copy("b"), "add", "-A");
    expect((await workspaces.give("b", 2)).outcome).toBe("merged");
    expect(said).not.toContain("deleted it");
  });

  it("merges no markers, whichever git command left them, and whether or not they are already committed", async () => {
    const { main, workspaces } = await team(null, ["a", "b", "c"]);
    const write = (seat: string, text: string) => writeFile(join(workspaces.copy(seat), "f.txt"), text);
    const quiet = (seat: string, ...args: string[]) => { try { git(workspaces.copy(seat), ...args); } catch { /* it stops at the conflict */ } };
    // a: git stash pop, of which git keeps no MERGE_HEAD.
    await write("a", "one\ntwo, stashed\nthree\n");
    git(workspaces.copy("a"), "stash", "-q");
    await write("a", "one\ntwo, committed\nthree\n");
    git(workspaces.copy("a"), "commit", "-qam", "a's");
    quiet("a", "stash", "pop");
    const popped = await workspaces.give("a", 1);
    expect([popped.outcome, popped.files]).toEqual(["unresolved", ["f.txt"]]);
    // One side whole, taken for the marked file: that is settled, and needs no git add.
    await write("a", "one\ntwo, stashed\nthree\n");
    git(workspaces.copy("a"), "add", "f.txt");
    expect((await workspaces.give("a", 2)).outcome).toBe("merged");
    // b: a rebase that stopped.
    git(workspaces.copy("b"), "checkout", "-q", "-b", "other");
    await write("b", "one\ntwo, other\nthree\n");
    git(workspaces.copy("b"), "commit", "-qam", "other");
    git(workspaces.copy("b"), "checkout", "-q", "main");
    await write("b", "one\ntwo, main\nthree\n");
    git(workspaces.copy("b"), "commit", "-qam", "main");
    quiet("b", "rebase", "other");
    const stopped = await workspaces.give("b", 1);
    expect([stopped.outcome, stopped.files]).toEqual(["unresolved", ["f.txt"]]);
    expect(stopped.output).toContain("git rebase --abort");
    expect(await workspaces.takeIn("b")).toContain("A rebase has stopped halfway");
    git(workspaces.copy("b"), "rebase", "--abort");
    expect((await workspaces.give("b", 2)).outcome).toBe("conflict");
    // c: the conflict with what the others merged, markers and all, added and committed.
    await workspaces.takeIn("c");
    await write("c", "one\ntwo by c\nthree\n");
    await write("a", "one\ntwo by a\nthree\n");
    expect((await workspaces.give("a", 3)).outcome).toBe("merged");
    expect((await workspaces.give("c", 1)).outcome).toBe("conflict");
    expect(await workspaces.takeIn("c")).toContain("f.txt holds both sides");
    git(workspaces.copy("c"), "commit", "-qam", "merged");
    expect(await workspaces.giveCommitted([{ seat: "c", turn: 2 }])).toEqual([]);
    expect(await workspaces.give("c", 2)).toMatchObject({ outcome: "unresolved", files: ["f.txt"] });
    expect(await workspaces.takeIn("c")).toContain("f.txt holds both sides");
    expect(await readFile(join(main, "f.txt"), "utf8")).toBe("one\ntwo by a\nthree\n");
    // Moved to a name git does not know yet, they are as open as before.
    await rename(join(workspaces.copy("c"), "f.txt"), join(workspaces.copy("c"), "moved.txt"));
    expect(await workspaces.give("c", 3)).toMatchObject({ outcome: "unresolved", files: ["moved.txt"] });
    await rename(join(workspaces.copy("c"), "moved.txt"), join(workspaces.copy("c"), "f.txt"));
    // Theirs as it was, written over the marked lines: settled, without git add.
    await write("c", "one\ntwo by a and c\nthree\n");
    expect((await workspaces.give("c", 4)).outcome).toBe("merged");
    expect(await readFile(join(main, "f.txt"), "utf8")).toBe("one\ntwo by a and c\nthree\n");
  });

  it("takes a marked file as settled when the seat has left either side whole in it", async () => {
    const { main, workspaces } = await team();
    await writeFile(join(workspaces.copy("a"), "f.txt"), "one\ntwo by a\nthree\n");
    await writeFile(join(workspaces.copy("b"), "f.txt"), "one\ntwo by b\nthree\n");
    await workspaces.give("a", 1);
    await workspaces.give("b", 1);
    await workspaces.takeIn("b");
    await writeFile(join(workspaces.copy("b"), "f.txt"), "one\ntwo by b\nthree\n");
    expect((await workspaces.give("b", 2)).outcome).toBe("merged");
    expect(await readFile(join(main, "f.txt"), "utf8")).toBe("one\ntwo by b\nthree\n");
  });

  it("merges a new file beside ones that git ignores by their names, and not only their folder's", async () => {
    // Until the seat puts one there, logs/ holds only ignored files, and git names the folder for them.
    const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => {
      await writeFile(join(dir, ".gitignore"), "build/\n*.log\n");
      git(dir, "commit", "-qam", "logs are ignored");
      await mkdir(join(dir, "logs"));
      await writeFile(join(dir, "logs", "old.log"), "the person's\n");
    });
    await workspaces.takeIn("a");
    await writeFile(join(workspaces.copy("a"), "logs", "README.md"), "what the logs say\n");
    await writeFile(join(workspaces.copy("a"), ".gitignore"), "build/\n");
    expect(await workspaces.give("a", 1)).toMatchObject({ outcome: "merged", files: [".gitignore", "logs/README.md"] });
    expect(await readFile(join(main, "logs", "old.log"), "utf8")).toBe("the person's\n");
  });

  it("tells a seat that took a merged turn out of its copy alone that the team still has it", async () => {
    const { main, workspaces } = await team();
    await workspaces.takeIn("a");
    await writeFile(join(workspaces.copy("a"), "wrong.txt"), "wrong\n");
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    await workspaces.takeIn("a");
    git(workspaces.copy("a"), "reset", "-q", "--hard", "baseline");
    const back = await workspaces.give("a", 2);
    expect([back.outcome, back.dropped]).toEqual(["nothing", [1]]);
    expect(workspaces.told(back)).toMatch(/^@a your turn 2 took out of your copy what had already gone to the team.*`a: turn 1`.*`git revert -m 1`/u);
    // Said once; and as it says, a revert takes it out for all.
    await workspaces.takeIn("a");
    expect(await readFile(join(workspaces.copy("a"), "wrong.txt"), "utf8")).toBe("wrong\n");
    git(workspaces.copy("a"), "revert", "--no-edit", "-m", "1", "HEAD");
    const reverted = await workspaces.give("a", 3);
    expect([reverted.outcome, reverted.files, reverted.dropped]).toEqual(["merged", ["wrong.txt"], undefined]);
    await expect(access(join(main, "wrong.txt"))).rejects.toThrow();
  });

  it("goes on after a check that was killed in the middle of a git command, or left a folder in the place of a file", async () => {
    const { main, workspaces } = await team("if [ -e broken ]; then touch .git/index.lock; rm f.txt; mkdir f.txt; touch f.txt/left; exit 1; fi");
    const before = git(main, "rev-parse", "HEAD").trim();
    await writeFile(join(workspaces.copy("a"), "broken"), "");
    expect((await workspaces.give("a", 1)).outcome).toBe("check_failed");
    expect([git(main, "rev-parse", MAIN_REF).trim(), git(main, "rev-parse", "HEAD").trim(), git(main, "status", "--short")]).toEqual([before, before, ""]);
    await writeFile(join(workspaces.copy("b"), "f.txt"), "one\ntwo by b\nthree\n");
    expect(await workspaces.give("b", 1)).toMatchObject({ outcome: "merged", files: ["f.txt"] });
    expect(await readFile(join(main, "f.txt"), "utf8")).toBe("one\ntwo by b\nthree\n");
  });

  it("waits for a lock that another git holds for a moment, and says so when it is there to stay", async () => {
    let waited = 0, lock = "";
    const { main, workspaces } = await team(null, ["a", "b"], sh, { sleep: async () => { if ((waited += 1) === 3) await rm(lock); } });
    lock = join(main, ".git", "index.lock");
    await writeFile(lock, "");
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    expect(waited).toBe(3);
    // Nothing of main has moved then, and the next turn brings it all.
    await writeFile(lock, "");
    const before = git(main, "rev-parse", "HEAD");
    await writeFile(join(workspaces.copy("a"), "more.txt"), "more\n");
    await expect(workspaces.give("a", 2)).rejects.toThrow(/does not take in what the team has merged: .*index\.lock/su);
    expect([git(main, "rev-parse", "HEAD"), git(main, "ls-files")]).toEqual([before, ".gitignore\na.txt\nf.txt\n"]);
    await rm(lock);
    expect((await workspaces.give("a", 3)).files).toEqual(["more.txt"]);
  });

  it("writes a merge into main only once its check has passed, and nothing while somebody reads main", async () => {
    const { main, workspaces } = await team("touch build/checking; while [ ! -e build/go ]; do sleep 0.02; done; test ! -e broken"), checked = join(workspaces.copy(MERGES), "build");
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    const merge = workspaces.give("a", 1);
    while (!(await access(join(checked, "checking")).then(() => true, () => false))) await new Promise((wait) => setTimeout(wait, 10));
    // Main can be read meanwhile: it has nothing that has not passed.
    let read = () => {};
    const reading = workspaces.onMain(() => new Promise<void>((done) => (read = done)));
    expect(git(main, "ls-files")).not.toContain("a.txt");
    await writeFile(join(checked, "go"), "");
    await new Promise((wait) => setTimeout(wait, 500));
    expect(git(main, "ls-files")).not.toContain("a.txt");
    read();
    await reading;
    expect((await merge).outcome).toBe("merged");
    expect(git(main, "ls-files")).toContain("a.txt");
  });

  it("when the run is stopped, waits for no check, and leaves the turns it ran on to their seats", async () => {
    const mark = `test-${process.pid}`;
    const { main, workspaces } = await team("touch build/checking; sleep 60", ["a", "b", "c"], sh, { mark });
    for (const seat of ["a", "b", "c"]) await writeFile(join(workspaces.copy(seat), `${seat}.txt`), "x\n");
    const checked = workspaces.give("a", 1);
    while (!(await access(join(workspaces.copy(MERGES), "build", "checking")).then(() => true, () => false))) await new Promise((wait) => setTimeout(wait, 10));
    const waiting = workspaces.give("b", 1), began = Date.now();
    workspaces.halt();
    await sh(stopMarked(mark));
    expect([(await checked).outcome, (await waiting).outcome, (await workspaces.give("c", 1)).outcome]).toEqual(["cut", "cut", "cut"]);
    expect(Date.now() - began).toBeLessThan(20_000);
    expect(git(main, "ls-files")).toBe(".gitignore\nf.txt\n");
    await workspaces.finish(["a", "b", "c"]);
    expect(git(main, "show", "refs/seats/run/a:a.txt")).toBe("x\n");
  }, 30_000);

  it("knows the same refusal of the same work from a new one", async () => {
    const { workspaces } = await team("test ! -e broken");
    await workspaces.takeIn("a");
    await writeFile(join(workspaces.copy("a"), "broken"), "");
    const first = await workspaces.give("a", 1);
    // Somebody else's work comes in with the next turn, in which the seat itself does nothing.
    await writeFile(join(workspaces.copy("b"), "b.txt"), "b\n");
    expect((await workspaces.give("b", 1)).outcome).toBe("merged");
    await workspaces.takeIn("a");
    const second = await workspaces.give("a", 2);
    expect([second.outcome, second.of]).toEqual(["check_failed", first.of]);
    await workspaces.takeIn("a");
    await writeFile(join(workspaces.copy("a"), "more.txt"), "more\n");
    expect((await workspaces.give("a", 3)).of).not.toBe(first.of);
  });

  it("with --merge-check, undoes a merge after which the command fails, and a copy never takes in what did not pass", async () => {
    const { main, workspaces } = await team("test ! -e broken");
    const before = git(main, "rev-parse", "HEAD");
    await writeFile(join(workspaces.copy("a"), "broken"), "x\n");
    const failed = await workspaces.give("a", 1);
    expect(failed.outcome).toBe("check_failed");
    expect(failed.check_ms).toBeGreaterThan(0);
    expect(SeatWorkspaces.told(failed, "test ! -e broken")).toContain("`test ! -e broken` failed, so it was undone");
    expect(git(main, "rev-parse", "HEAD")).toBe(before);
    expect(git(main, "rev-parse", MAIN_REF)).toBe(before);
    await expect(access(join(main, "broken"))).rejects.toThrow();
    expect(await workspaces.takeIn("b")).toBeNull();
    await expect(access(join(workspaces.copy("b"), "broken"))).rejects.toThrow();
    // Fixed in a's next turn: its whole branch goes in, and passes.
    await rm(join(workspaces.copy("a"), "broken"));
    await writeFile(join(workspaces.copy("a"), "f.txt"), "one\ntwo\nthree\nfour\n");
    expect((await workspaces.give("a", 2)).outcome).toBe("merged");
    expect(git(main, "rev-parse", MAIN_REF)).toBe(git(main, "rev-parse", "HEAD"));
  });

  it("lets no copy take in a merge whose check is still running", async () => {
    const gate = await mkdtemp(join(tmpdir(), "sharednet-workspaces-gate-"));
    cleanup.push(gate);
    const { main, workspaces } = await team(`touch '${gate}/checking'; while [ ! -e '${gate}/go' ]; do sleep 0.02; done; test ! -e broken`);
    await writeFile(join(workspaces.copy("a"), "broken"), "x\n");
    const giving = workspaces.give("a", 1);
    while (!(await access(join(gate, "checking")).then(() => true, () => false))) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await workspaces.takeIn("b")).toBeNull();
    for (const dir of [workspaces.copy("b"), main]) await expect(access(join(dir, "broken"))).rejects.toThrow();
    await writeFile(join(gate, "go"), "");
    expect((await giving).outcome).toBe("check_failed");
  });

  it("lets the next turn start while the last one is still being checked, from what had passed", async () => {
    const gate = await mkdtemp(join(tmpdir(), "sharednet-workspaces-gate-"));
    cleanup.push(gate);
    // The commit at a turn's end takes its time.
    const slow: Shell = async (script) => (script.includes(": turn 1'") && script.includes("'commit'") ? new Promise((resolve) => setTimeout(resolve, 300)).then(() => sh(script)) : sh(script));
    const { main, workspaces } = await team(`while [ ! -e '${gate}/go' ]; do sleep 0.02; done; test ! -e broken`, ["a", "b"], slow);
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    await writeFile(join(workspaces.copy("b"), "b.txt"), "b\n");
    const giving = [workspaces.give("a", 1), workspaces.give("b", 1)];
    // At once: the turn's end is committed before the next turn touches the copy.
    for (const seat of ["a", "b"]) {
      expect(await workspaces.takeIn(seat)).toBeNull();
      expect(git(workspaces.copy(seat), "log", "-1", "--format=%s")).toBe(`${seat}: turn 1\n`);
      // What turn 2 does meanwhile is not turn 1's, even when the seat commits it.
      await writeFile(join(workspaces.copy(seat), "broken"), "x\n");
      git(workspaces.copy(seat), "add", "-A");
      git(workspaces.copy(seat), "commit", "-q", "-m", "half of turn 2");
    }
    await writeFile(join(gate, "go"), "");
    expect((await Promise.all(giving)).map((merge) => merge.outcome)).toEqual(["merged", "merged"]);
    expect(git(main, "ls-files").split("\n")).toEqual(expect.arrayContaining(["a.txt", "b.txt"]));
    expect(git(main, "ls-files")).not.toContain("broken");
    expect((await workspaces.give("a", 2)).outcome).toBe("check_failed");
  });

  it("knows a turn that changed nothing from one whose seat committed or fetched by itself", async () => {
    const { workspaces } = await team("test ! -e broken");
    await workspaces.takeIn("a");
    expect((await workspaces.give("a", 1)).outcome).toBe("nothing");
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    git(workspaces.copy("a"), "add", "-A");
    git(workspaces.copy("a"), "commit", "-q", "-m", "mine");
    git(workspaces.copy("a"), "fetch", "-q", ".", "HEAD");
    expect((await workspaces.give("a", 2)).outcome).toBe("merged");
  });

  it("merges a finished turn whose seat has moved its HEAD away since", async () => {
    const { main, workspaces } = await team("sleep 0.3");
    for (const seat of ["a", "b"]) await writeFile(join(workspaces.copy(seat), `${seat}.txt`), "done\n");
    const first = workspaces.give("a", 1), waits = workspaces.give("b", 1);
    expect(await workspaces.takeIn("b")).toBeNull();
    git(workspaces.copy("b"), "checkout", "-q", "baseline");
    expect((await Promise.all([first, waits])).map((merge) => merge.outcome)).toEqual(["merged", "merged"]);
    expect(git(main, "ls-files").split("\n")).toEqual(expect.arrayContaining(["a.txt", "b.txt"]));
  });

  it("neither merges nor checks a turn that only took in what the others did", async () => {
    const { workspaces } = await team("sleep 0.3");
    for (const seat of ["a", "b"]) await writeFile(join(workspaces.copy(seat), `${seat}.txt`), "done\n");
    await workspaces.give("a", 1);
    const merging = workspaces.give("b", 1);
    await workspaces.takeIn("b");
    const idle = workspaces.give("b", 2);
    expect(await merging).toMatchObject({ outcome: "merged", files: ["b.txt"] });
    expect(await idle).toMatchObject({ outcome: "nothing", check_ms: 0 });
  });

  it("merges every turn when turns end together", async () => {
    const { main, workspaces } = await team();
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    await writeFile(join(workspaces.copy("b"), "b.txt"), "b\n");
    const merges = await Promise.all([workspaces.give("a", 1), workspaces.give("b", 1)]);
    expect(merges.map((merge) => merge.outcome)).toEqual(["merged", "merged"]);
    expect(git(main, "diff", "--name-only", "baseline").split("\n").filter(Boolean).sort()).toEqual(["a.txt", "b.txt"]);
  });

  /** Eight seats whose turns end together; the first is checked by itself, the rest wait for it. `checks`: what main held at each. */
  const together = async (change: (seat: string, copy: string) => Promise<void>) => {
    const seats = ["a", "b", "c", "d", "e", "f", "g", "h"], log = await mkdtemp(join(tmpdir(), "sharednet-workspaces-log-"));
    cleanup.push(log);
    const { main, workspaces } = await team(`echo "$(git log --first-parent --format=%s | grep -c turn)" >> '${log}/checks'; test ! -e broken`, seats);
    for (const seat of seats) await change(seat, workspaces.copy(seat));
    const merges = await Promise.all(seats.map((seat) => workspaces.give(seat, 1)));
    const outcomes = Object.fromEntries(merges.map((merge) => [merge.seat, merge.outcome]));
    return { main, workspaces, merges, outcomes, checks: (await readFile(join(log, "checks"), "utf8")).trim().split("\n").map(Number) };
  };

  it("leaves out what the others changed in a file that a program of the seat's still writes to, and says so, until that has ended", async () => {
    const writing: string[] = [], asked: string[] = [];
    const { main, workspaces } = await team(null, ["a", "b"], sh, { writing: async (seat) => (asked.push(seat), seat === "a" ? writing : []) });
    const at = (seat: string, file: string) => join(workspaces.copy(seat), file), text = (seat: string) => readFile(at(seat, "f.txt"), "utf8");
    for (const seat of ["a", "b"]) expect(await workspaces.takeIn(seat)).toBeNull();
    expect(asked).toEqual([]);
    const program = await open(at("a", "f.txt"), "r+");
    try {
      writing.push("f.txt", "its own.log");
      await writeFile(at("b", "f.txt"), "ONE\ntwo\nthree\n");
      expect((await workspaces.give("b", 1)).outcome).toBe("merged");
      await program.write("THR", 8);
      expect(await workspaces.takeIn("a")).toMatch(/^What the others merged since your last turn is not in your workspace yet: they changed f\.txt, which a program you left running still writes to\. /u);
      // It writes on in the file that is there, and the seat's own work goes in as ever.
      await program.write("EE", 11);
      expect(await text("a")).toBe("one\ntwo\nTHREE\n");
      await writeFile(at("a", "a.txt"), "a's\n");
      expect(await workspaces.give("a", 1)).toMatchObject({ outcome: "merged", files: ["a.txt", "f.txt"] });
      expect(await readFile(join(main, "f.txt"), "utf8")).toBe("ONE\ntwo\nTHREE\n");
      // As long as it runs; and a turn that changed nothing gives nothing.
      expect(await workspaces.takeIn("a")).toContain("they changed f.txt, which");
      expect((await workspaces.give("a", 2)).outcome).toBe("nothing");
    } finally {
      await program.close();
    }
    writing.shift();
    expect(await workspaces.takeIn("a")).toBeNull();
    expect(await text("a")).toBe("ONE\ntwo\nTHREE\n");
  });

  it("checks the turns that ended while a check ran all at once", async () => {
    const { main, merges, checks } = await together((seat, copy) => writeFile(join(copy, `${seat}.txt`), seat));
    expect(merges.map((merge) => merge.outcome)).toEqual(Array(8).fill("merged"));
    // However they split between the first and those that waited: at most two checks, not eight.
    expect(checks.length).toBeLessThanOrEqual(2);
    expect(checks.at(-1)).toBe(8);
    // Each says how many its check was for: of n turns each counts for 1/n of a check.
    expect(merges.reduce((sum, merge) => sum + 1 / (merge.batch ?? 1), 0)).toBeCloseTo(checks.length);
    expect(git(main, "rev-parse", MAIN_REF)).toBe(git(main, "rev-parse", "HEAD"));
  });

  it("finds by halves the one turn a batch fails on, undoes it alone, and tells it alone", async () => {
    const { main, outcomes, merges, checks } = await together((seat, copy) => writeFile(join(copy, seat === "f" ? "broken" : `${seat}.txt`), seat));
    expect(outcomes).toEqual({ a: "merged", b: "merged", c: "merged", d: "merged", e: "merged", f: "check_failed", g: "merged", h: "merged" });
    expect(merges.filter((merge) => SeatWorkspaces.told(merge, "x") !== null).map((merge) => merge.seat)).toEqual(["f"]);
    expect(git(main, "ls-files").split("\n").filter((file) => /^.\.txt$/u.test(file) && file !== "f.txt")).toEqual(["a.txt", "b.txt", "c.txt", "d.txt", "e.txt", "g.txt", "h.txt"]);
    expect(git(main, "ls-files")).not.toContain("broken");
    expect(git(main, "rev-parse", MAIN_REF)).toBe(git(main, "rev-parse", "HEAD"));
    expect(checks.length).toBeLessThanOrEqual(8);
  });

  it("does not refuse a turn for conflicting with one that does not stay", async () => {
    const gate = await mkdtemp(join(tmpdir(), "sharednet-workspaces-gate-"));
    cleanup.push(gate);
    const { main, workspaces } = await team(`while [ ! -e '${gate}/go' ]; do sleep 0.02; done; test ! -e broken`, ["a", "b", "c"]);
    // While a is checked, b and then c wait: b breaks main and changes the line c changes, so c conflicts with b only, and b goes.
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    await writeFile(join(workspaces.copy("b"), "broken"), "x\n");
    for (const seat of ["b", "c"]) await writeFile(join(workspaces.copy(seat), "f.txt"), `one\n${seat}\nthree\n`);
    const giving: Array<Promise<{ outcome: string }>> = [];
    for (const seat of ["a", "b", "c"]) {
      giving.push(workspaces.give(seat, 1));
      while (!git(workspaces.copy(seat), "log", "-1", "--format=%s").startsWith(`${seat}: turn 1`)) await new Promise((resolve) => setTimeout(resolve, 20));
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await writeFile(join(gate, "go"), "");
    expect((await Promise.all(giving)).map((merge) => merge.outcome)).toEqual(["merged", "check_failed", "merged"]);
    expect(await readFile(join(main, "f.txt"), "utf8")).toBe("one\nc\nthree\n");
  });

  it("fails the turns it was merging, and no later one, when the shell itself fails", async () => {
    let down = false;
    const { workspaces } = await team(null, ["a", "b"], (script) => (down && script.includes("'merge'") ? Promise.reject(new Error("no docker")) : sh(script)));
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    down = true;
    await expect(workspaces.give("a", 1)).rejects.toThrow("no docker");
    down = false;
    expect((await workspaces.give("a", 2)).outcome).toBe("merged");
  });

  it("merges a turn the end cut short only as a whole: not while it holds both sides of a conflict, which is kept as it is", async () => {
    const { main, workspaces } = await team("test ! -e broken");
    await writeFile(join(workspaces.copy("a"), "f.txt"), "one\nTWO by a\nthree\n");
    await writeFile(join(workspaces.copy("b"), "f.txt"), "one\nTWO by b\nthree\n");
    expect(await workspaces.give("a", 1, true)).toMatchObject({ outcome: "merged", cut: true });
    expect(git(main, "log", "--format=%s", "HEAD^2", "-1")).toBe("a: turn 1, cut short by the end of the run\n");
    await workspaces.takeIn("b");
    expect(await workspaces.give("b", 1, true)).toMatchObject({ outcome: "unresolved", cut: true });
    await workspaces.finish(["a", "b"]);
    expect(git(main, "show", "refs/seats/run/b:f.txt")).toMatch(/<<<<<<<[^]*TWO by b[^]*TWO by a/u);
    expect(git(main, "show", "HEAD:f.txt")).not.toContain("<<<<<<<");
  });

  describe("--hand-in-check", () => {
    /** Main after one merge of each change, in order, by a and b in turn; the merge check sees nothing. */
    const mergedWith = (options: Partial<OwnOptions>) => async (...changes: Array<Record<string, string>>) => {
      const run = await team(null, ["a", "b"], sh, options);
      for (const [at, change] of changes.entries()) {
        const seat = at % 2 ? "b" : "a";
        await run.workspaces.takeIn(seat);
        for (const [file, text] of Object.entries(change)) await writeFile(join(run.workspaces.copy(seat), file), text);
        expect((await run.workspaces.give(seat, at + 1)).outcome).toBe("merged");
      }
      return { ...run, head: git(run.main, "rev-parse", "HEAD").trim() };
    };
    const merged = mergedWith({});
    const said = (merges: Array<{ seat: string; turn: number; outcome: string }>) => merges.map((merge) => [merge.seat, merge.turn, merge.outcome]);

    it("hands main in as it is when it passes", async () => {
      const { main, workspaces, head } = await merged({ "1.txt": "1" }, { "2.txt": "2" });
      expect(said(await workspaces.handIn("test -e 2.txt"))).toEqual([["runner", 0, "handed_in"]]);
      expect(git(main, "rev-parse", "HEAD").trim()).toBe(head);
    });

    it("hands in what it passed on, also when it leaves the copy at another commit, or commits there", async () => {
      for (const check of ["git checkout -q refs/sharednet/start", "echo x > made && git add made && git -c user.name=t -c user.email=t@t commit -qm made"]) {
        const { main, workspaces, head } = await merged({ "1.txt": "1" }, { "2.txt": "2" });
        expect(said(await workspaces.handIn(check))).toEqual([["runner", 0, "handed_in"]]);
        expect([git(main, "rev-parse", "HEAD").trim(), git(main, "status", "--porcelain")]).toEqual([head, ""]);
      }
    });

    it("undoes the merges it fails on and keeps what came before, between and after them", async () => {
      const { main, workspaces } = await merged({ "1.txt": "1" }, { "bad2": "x", "2.txt": "2" }, { "3.txt": "3" }, { "4.txt": "4" }, { "bad5": "x" }, { "6.txt": "6" });
      expect(said(await workspaces.handIn("! ls | grep -q bad"))).toEqual([["b", 2, "undone"], ["a", 5, "undone"], ["runner", 0, "handed_in"]]);
      expect(git(main, "ls-files").split("\n").filter((file) => /^\d\.txt|bad/u.test(file))).toEqual(["1.txt", "3.txt", "4.txt", "6.txt"]);
      expect(git(main, "rev-parse", MAIN_REF)).toBe(git(main, "rev-parse", "HEAD"));
    });

    it("names what it took out as the work of the seat whose it was, and not of the ones that had taken it in", async () => {
      const { workspaces } = await merged({ "1.txt": "1" }, { "bad": "x", "2.txt": "2" });
      // Taken in by a, of whose turns none has gone in since.
      await workspaces.takeIn("a");
      await writeFile(join(workspaces.copy("a"), "never merged.txt"), "a's");
      await workspaces.finish(["a", "b"]);
      expect(await Promise.all(["a", "b"].map((seat) => workspaces.left(seat)))).toEqual([["never merged.txt"], []]);
      const merges = await workspaces.handIn("test ! -e bad");
      expect(merges.map((merge) => [merge.seat, merge.outcome, merge.files])).toEqual([["b", "undone", ["2.txt", "bad"]], ["runner", "handed_in", []]]);
      expect(await Promise.all(["a", "b"].map((seat) => workspaces.left(seat)))).toEqual([["never merged.txt"], ["2.txt", "bad"]]);
    });

    it("undoes with it the later merges that build on it, and only those", async () => {
      const { main, workspaces, head } = await merged({ "1.txt": "1" }, { "f.txt": "bad\n" }, { "f.txt": "bad and more\n" }, { "4.txt": "4" });
      expect(said(await workspaces.handIn("! grep -q bad f.txt"))).toEqual([["b", 2, "undone"], ["a", 3, "undone"], ["runner", 0, "handed_in"]]);
      expect(git(main, "ls-files").split("\n").filter((file) => /^\d\.txt/u.test(file))).toEqual(["1.txt", "4.txt"]);
      expect(await readFile(join(main, "f.txt"), "utf8")).toBe("one\ntwo\nthree\n");
      expect(git(main, "status", "--porcelain", "--untracked-files=no")).toBe("");
      expect(git(main, "rev-parse", "refs/sharednet/ended").trim()).toBe(head);
    });

    it("undoes nothing when it fails on the workspace as the run started, or nothing was merged", async () => {
      const { main, workspaces, head } = await merged({ "1.txt": "1" }, { "2.txt": "2" });
      expect(said(await workspaces.handIn("false"))).toEqual([["runner", 0, "never_passed"]]);
      expect(git(main, "rev-parse", "HEAD").trim()).toBe(head);
      expect(said(await (await merged()).workspaces.handIn("false"))).toEqual([["runner", 0, "never_passed"]]);
    });

    it("says when it is only looking for the merge, so the command can run less", async () => {
      const { workspaces } = await merged({ "1.txt": "1" }, { "bad": "x" }, { "3.txt": "3" });
      const log = await mkdtemp(join(tmpdir(), "sharednet-workspaces-log-"));
      cleanup.push(log);
      await workspaces.handIn(`echo "\${SHAREDNET_SEARCHING:-whole}" >> '${log}/runs'; test ! -e bad`);
      expect((await readFile(join(log, "runs"), "utf8")).trim().split("\n")).toEqual(["whole", "1", "1", "1", "1", "1", "whole"]);
    });

    it("keeps what an early merge broke and a later one mended, and undoes only what breaks the end", async () => {
      const { main, workspaces } = await merged({ "1.txt": "1" }, { "bad": "x", "2.txt": "2" }, { "3.txt": "3" }, { "mended": "x" }, { "5.txt": "5" }, { "6.txt": "6" }, { "worse": "x" });
      expect(said(await workspaces.handIn("test ! -e worse && { test ! -e bad || test -e mended; }"))).toEqual([["a", 7, "undone"], ["runner", 0, "handed_in"]]);
      expect(git(main, "ls-files").split("\n").filter((file) => /^\d\.txt/u.test(file))).toEqual(["1.txt", "2.txt", "3.txt", "5.txt", "6.txt"]);
    });

    it("undoes nothing for a failure that does not repeat", async () => {
      const { main, workspaces, head } = await merged({ "1.txt": "1" }, { "2.txt": "2" });
      expect(said(await workspaces.handIn(`test -e '${main}/../once' || { touch '${main}/../once'; false; }`))).toEqual([["runner", 0, "handed_in"]]);
      expect(git(main, "rev-parse", "HEAD").trim()).toBe(head);
    });

    it("finds the merge it fails on also when it is quick and tells a file's versions by their size and second", async () => {
      const { main, workspaces } = await mergedWith({ sleep })({ "1.txt": "1" }, { "f.txt": "bad\ntwo\nthree\n" }, { "3.txt": "3" }, { "4.txt": "4" }, { "5.txt": "5" });
      expect(said(await workspaces.handIn(KEEPS))).toEqual([["b", 2, "undone"], ["runner", 0, "handed_in"]]);
      expect(await readFile(join(main, "f.txt"), "utf8")).toBe("one\ntwo\nthree\n");
    });

    it("puts a merge back over a file the check left where that merge has its own", async () => {
      const { main, workspaces, head } = await merged({ "1.txt": "1" }, { "bad": "x" }, { "report.xml": "committed by a seat" }, { "4.txt": "4" });
      expect(said(await workspaces.handIn("test ! -e bad || { git ls-files --error-unmatch report.xml || echo of the check > report.xml; false; }"))).toEqual([["b", 2, "undone"], ["runner", 0, "handed_in"]]);
      expect(await readFile(join(main, "report.xml"), "utf8")).toBe("committed by a seat");
      expect(git(main, "rev-parse", "refs/sharednet/ended").trim()).toBe(head);
    });

    it("takes out nothing that somebody committed in main, and puts what was committed while it ran on top of what is left", async () => {
      const by = (main: string, name: string) => execFileSync("sh", ["-c", `echo mine > ${name} && git add ${name} && git -c user.name=t -c user.email=t@t commit -qm ${name}`], { cwd: main });
      const { main, workspaces } = await merged({ "1.txt": "1" }, { "bad": "x" });
      by(main, "mine.txt");
      await writeFile(join(main, "notes.txt"), "not committed\n");
      const during = `test -e '${main}/later.txt' || (cd '${main}' && echo mine > later.txt && git add later.txt && git -c user.name=t -c user.email=t@t commit -qm later.txt)`;
      expect(said(await workspaces.handIn(`${during}; test ! -e bad`))).toEqual([["b", 2, "undone"], ["runner", 0, "handed_in"]]);
      expect(git(main, "log", "--first-parent", "--format=%s", "-3")).toBe("later.txt\nmine.txt\na: turn 1\n");
      expect([git(main, "ls-files"), git(main, "status", "--short")]).toEqual([".gitignore\n1.txt\nf.txt\nlater.txt\nmine.txt\n", "?? notes.txt\n"]);
      // What fails with a person's commit is theirs to look at.
      const other = await merged({ "1.txt": "1" });
      by(other.main, "bad");
      const [refused, ...none] = await other.workspaces.handIn("test ! -e bad"), head = git(other.main, "rev-parse", "HEAD").trim();
      expect([refused!.outcome, refused!.output, none]).toEqual(["refused", `it fails with ${head}, which somebody committed in the workspace while the run went on`, []]);
      expect([git(other.main, "ls-files"), git(other.main, "log", "-1", "--format=%s")]).toEqual([".gitignore\n1.txt\nbad\nf.txt\n", "bad\n"]);
    });

    it("leaves main as the run ended when git cannot put a merge back", async () => {
      const broken: Shell = (script) => sh(script.includes("'cherry-pick' '-m'") ? `${script.replaceAll("'1'", "'9'")}` : script);
      const { main, workspaces, head } = await merged({ "1.txt": "1" }, { "bad": "x" }, { "3.txt": "3" }, { "4.txt": "4" });
      (workspaces as unknown as { sh: Shell }).sh = broken;
      expect(said(await workspaces.handIn("test ! -e bad"))).toEqual([["runner", 0, "refused"]]);
      expect(git(main, "rev-parse", "HEAD").trim()).toBe(head);
      expect(git(main, "status", "--porcelain")).toBe("");
      await expect(access(join(main, ".git", "sequencer"))).rejects.toThrow();
    });
  });

  it("commits a last turn whose seat was stopped while its own git held the lock", async () => {
    const { main, workspaces } = await team("true");
    for (const seat of ["a", "b"]) {
      await writeFile(join(workspaces.copy(seat), `${seat}.txt`), "half\n");
      await writeFile(join(workspaces.copy(seat), ".git", "index.lock"), "");
    }
    await workspaces.unlock(["a", "b"]);
    expect((await workspaces.give("a", 1, true)).files).toEqual(["a.txt"]);
    await workspaces.keep("b", 1);
    await workspaces.finish(["a", "b"]);
    expect(git(main, "show", "refs/seats/run/b:b.txt")).toBe("half\n");
  });

  it("with --merge-on commit, merges what a seat committed while its turn runs, once, and not what it has not committed", async () => {
    const { main, workspaces } = await team("test ! -e broken", ["new", "a", "b"]);
    // One seat is on a branch with no commit yet: nothing of it to merge, and the others' are still their own.
    git(workspaces.copy("new"), "checkout", "-q", "--orphan", "empty");
    const running = [{ seat: "new", turn: 1 }, { seat: "a", turn: 1 }, { seat: "b", turn: 1 }];
    const asked = async () => (await workspaces.giveCommitted(running)).map((merge) => [merge.seat, merge.outcome, merge.commit]);
    for (const seat of ["a", "b"]) await workspaces.takeIn(seat);
    expect(await asked()).toEqual([]);
    const commit = async (seat: string, file: string) => {
      await writeFile(join(workspaces.copy(seat), file), "x\n");
      git(workspaces.copy(seat), "add", file);
      git(workspaces.copy(seat), "commit", "-q", "-m", file);
    };
    await commit("a", "whole.txt");
    await writeFile(join(workspaces.copy("a"), "half.txt"), "half\n");
    expect(await asked()).toEqual([["a", "merged", true]]);
    expect(git(main, "ls-files")).toContain("whole.txt");
    expect(git(main, "ls-files")).not.toContain("half.txt");
    expect(await asked()).toEqual([]);
    // What the others merged, taken in as a turn starts, is not the seat's own commit.
    await workspaces.takeIn("b");
    expect(await asked()).toEqual([]);
    // A commit that breaks main does not go in, and is not tried again by itself; the turn's end gives it again, with what mends it.
    await commit("b", "broken");
    expect(await asked()).toEqual([["b", "check_failed", true]]);
    expect(await asked()).toEqual([]);
    await rm(join(workspaces.copy("b"), "broken"));
    await commit("b", "mended.txt");
    expect((await workspaces.give("b", 1)).outcome).toBe("merged");
    expect((await workspaces.give("a", 1)).files).toEqual(["half.txt"]);
  });

  it("with --merge-on commit, does not take a look at an older state for taking merged work out", async () => {
    const { workspaces } = await team(), copy = workspaces.copy("a");
    const piece = (name: string) => {
      execFileSync("sh", ["-c", `echo x > ${name}`], { cwd: copy });
      git(copy, "add", "-A");
      git(copy, "commit", "-q", "-m", name);
      return workspaces.giveCommitted([{ seat: "a", turn: 1 }]);
    };
    await workspaces.takeIn("a");
    expect((await piece("one.txt")).map(({ outcome }) => outcome)).toEqual(["merged"]);
    // It looks at how things were, as with git bisect or to run a test there; the runner looks for commits in that moment.
    git(copy, "checkout", "-q", "HEAD~1");
    await workspaces.giveCommitted([{ seat: "a", turn: 1 }]);
    git(copy, "checkout", "-q", "main");
    await piece("two.txt");
    const ended = await workspaces.give("a", 1);
    expect([ended.dropped, workspaces.told(ended)]).toEqual([undefined, null]);
    // Gone when the turn ends, it is out: that is said, once, and by the number of the turn that brought it.
    await workspaces.takeIn("a");
    git(copy, "reset", "-q", "--hard", "baseline");
    await workspaces.giveCommitted([{ seat: "a", turn: 2 }]);
    expect((await workspaces.give("a", 2)).dropped).toEqual([1]);
  });

  it("keeps a turn cut short in its seat's copy without merging it", async () => {
    const { main, workspaces } = await team();
    await writeFile(join(workspaces.copy("a"), "half.txt"), "half\n");
    expect((await workspaces.keep("a", 3)).outcome).toBe("cut");
    await expect(access(join(main, "half.txt"))).rejects.toThrow();
    await workspaces.finish(["a", "b"]);
    expect(git(main, "show", "refs/seats/run/a:half.txt")).toBe("half\n");
  });

  it("keeps each seat's last state as refs/seats/<run>/<seat>", async () => {
    const { main, workspaces } = await team();
    await writeFile(join(workspaces.copy("a"), "f.txt"), "kept\n");
    await workspaces.give("a", 1);
    await workspaces.finish(["a", "b"]);
    expect(git(main, "show", "refs/seats/run/a:f.txt")).toBe("kept\n");
  });

  it("does not start where git finds files changed only when it reads them again, as every seat's copy does", async () => {
    // Line ends that a later .gitattributes has a rule for: `git status` goes by the time and size it noted, and shows nothing.
    const before = async (main: string) => {
      await writeFile(join(main, "run.bat"), "a\r\nb\r\n");
      await utimes(join(main, "run.bat"), 1e9, 1e9);
      git(main, "add", "-A");
      git(main, "commit", "-qm", "scripts");
      await writeFile(join(main, ".gitattributes"), "*.bat text eol=crlf\n");
      git(main, "add", "-A");
      git(main, "commit", "-qm", "attributes");
      expect(git(main, "status", "--porcelain")).toBe("");
    };
    let at = "";
    await expect(team(null, ["a"], sh, {}, async (main) => before(at = main))).rejects.toThrow(/Not yet: run\.bat\. `git status` does not show it.*`git add --renormalize \.` and a commit settle that\.$/u);
    expect((await readdir(join(at, ".git"))).filter((name) => /lock|sharednet/u.test(name))).toEqual([]);
    const { workspaces } = await team(null, ["a"], sh, {}, async (main) => {
      await before(main);
      git(main, "add", "--renormalize", ".");
      git(main, "commit", "-qm", "line ends");
    });
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    expect(await workspaces.give("a", 1)).toMatchObject({ outcome: "merged", files: ["a.txt"] });
  });

  /** A branch of the person's with a commit that is not for main yet. */
  const wip = async (main: string) => {
    git(main, "checkout", "-q", "-b", "wip");
    await writeFile(join(main, "wip.txt"), "unfinished\n");
    git(main, "add", "-A");
    git(main, "commit", "-qm", "WIP: not for main yet");
    git(main, "checkout", "-q", "main");
  };

  it("brings nothing of another branch into main because a seat has it checked out", async () => {
    const { main, workspaces } = await team(null, ["a", "b"], sh, {}, wip), a = workspaces.copy("a"), head = git(main, "rev-parse", "HEAD");
    // Only to look at it: nothing is the seat's, and it hears so when its next turn starts.
    git(a, "checkout", "-q", "wip");
    expect(await workspaces.giveCommitted([{ seat: "a", turn: 1 }])).toEqual([]);
    const looked = await workspaces.give("a", 1);
    expect([looked.outcome, workspaces.told(looked)]).toEqual(["nothing", null]);
    expect(await workspaces.takeIn("a")).toMatch(/You have the branch wip checked out, with commits that are not in main, .* such as "\w+ WIP: not for main yet"\. Go back: `git checkout main`\./u);
    expect([await workspaces.finish(["a"]), await workspaces.notes(), await workspaces.left("a")]).toEqual([[], [], []]);
    // With work of its own there, also on a branch made from it, it is told at once, and nothing is lost.
    git(a, "checkout", "-q", "-b", "try");
    await writeFile(join(a, "a.txt"), "a\n");
    const refused = await workspaces.give("a", 2);
    expect(refused.outcome).toBe("refused");
    expect(workspaces.told(refused)).toMatch(/^@a your turn 2 was not merged into the team's workspace:\nYou have the branch try checked out/u);
    expect(git(main, "rev-parse", "HEAD")).toBe(head);
    await workspaces.finish(["a"]);
    expect(await workspaces.left("a")).toContain("a.txt");
    git(a, "checkout", "-q", "main");
    git(a, "cherry-pick", "try");
    // Merged into the team's branch it is the seat's decision; so is a branch of its own that holds only its work.
    expect(await workspaces.give("a", 3)).toMatchObject({ outcome: "merged", files: ["a.txt"] });
    git(a, "merge", "-q", "--no-edit", "wip");
    expect(await workspaces.give("a", 4)).toMatchObject({ outcome: "merged", files: ["wip.txt"] });
    git(workspaces.copy("b"), "checkout", "-q", "-b", "mine");
    await writeFile(join(workspaces.copy("b"), "b.txt"), "b\n");
    expect(await workspaces.give("b", 1)).toMatchObject({ outcome: "merged", files: ["b.txt"] });
  });

  it("keeps commits that a seat left on no branch, and what a rebase had set aside, and says so", async () => {
    const { main, workspaces } = await team(), a = workspaces.copy("a"), b = workspaces.copy("b");
    const commit = async (dir: string, file: string, text: string) => {
      await writeFile(join(dir, file), text);
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", file);
    };
    git(a, "checkout", "-q", "--detach");
    await commit(a, "found.txt", "found\n");
    git(a, "checkout", "-q", "main");
    // One that it took over is not left behind.
    git(a, "checkout", "-q", "--detach");
    await commit(a, "taken.txt", "taken\n");
    git(a, "checkout", "-q", "main");
    await commit(a, "before.txt", "before\n");
    git(a, "cherry-pick", "HEAD@{2}");
    // Nor does a branch name this one any more, only a tag.
    git(a, "checkout", "-q", "-b", "short", "baseline");
    await commit(a, "tagged.txt", "tagged\n");
    git(a, "tag", "measured");
    git(a, "checkout", "-q", "main");
    git(a, "branch", "-q", "-D", "short");
    git(b, "checkout", "-q", "-b", "other");
    await commit(b, "f.txt", "one of the other\ntwo\nthree\n");
    git(b, "checkout", "-q", "main");
    await commit(b, "f.txt", "one of main\ntwo\nthree\n");
    await writeFile(join(b, ".gitignore"), "build/\nnot committed\n");
    expect(() => execFileSync("git", ["-C", b, "-c", "user.name=t", "-c", "user.email=t@t", "rebase", "-q", "--autostash", "other"], { stdio: "ignore" })).toThrow();
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    expect((await workspaces.give("b", 1)).outcome).toBe("unresolved");
    expect(await workspaces.finish(["a", "b"])).toEqual([]);
    const notes = (await workspaces.notes()).join("\n");
    expect(notes).toContain("a left commits on no branch, that are not in the workspace: git log HEAD..refs/seats/run/a.commits/0");
    expect(git(main, "show", "refs/seats/run/a.commits/0:found.txt")).toBe("found\n");
    // The tag is the seat's: it stands among its states, and not among the person's tags.
    expect(notes).toContain("a made a tag, measured, that is not among yours: git tag measured refs/seats/run/a.tags/measured");
    expect(git(main, "show", "refs/seats/run/a.tags/measured:tagged.txt")).toBe("tagged\n");
    expect(git(main, "tag")).toBe("baseline\n");
    expect(notes).toContain("b had changes that git set aside for a rebase or a merge, which did not end: git stash show -p refs/seats/run/b.stash/autostash");
    expect(git(main, "show", "refs/seats/run/b.stash/autostash:.gitignore")).toContain("not committed");
  });

  it("does not name as left out what a seat only took in while its turn was being checked", async () => {
    const { main, workspaces } = await team("sleep 0.5"), a = workspaces.copy("a");
    await workspaces.takeIn("a");
    await writeFile(join(a, "a.txt"), "a\n");
    const first = workspaces.give("a", 1);
    // The person commits meanwhile, a's next turn takes that in, and changes nothing. Then the person goes on with the same file.
    await writeFile(join(main, "p.txt"), "one\n");
    git(main, "add", "p.txt");
    git(main, "commit", "-qm", "p");
    await workspaces.takeIn("a");
    expect((await first).outcome).toBe("merged");
    expect((await workspaces.give("a", 2)).outcome).toBe("nothing");
    await writeFile(join(main, "p.txt"), "two\n");
    git(main, "commit", "-qam", "p again");
    expect([await workspaces.finish(["a", "b"]), await workspaces.left("a")]).toEqual([[], []]);
    // What it writes after that is named, and nothing else.
    await writeFile(join(a, "late.txt"), "late\n");
    await workspaces.finish(["a"]);
    expect(await workspaces.left("a")).toEqual(["late.txt"]);
  });

  it("lets in a new file that a seat adds in a folder git ignores, as it hands in a result, and none that was there before the run", async () => {
    const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => {
      await writeFile(join(dir, ".gitignore"), "build/\nresults/\n");
      git(dir, "commit", "-qam", "results are ignored");
      await mkdir(join(dir, "results"));
      await writeFile(join(dir, "results", "old.json"), "old\n");
    });
    for (const seat of ["a", "b"]) await workspaces.takeIn(seat);
    const [a, b] = [workspaces.copy("a"), workspaces.copy("b")];
    await writeFile(join(a, "results", "final.json"), "0.97\n");
    git(a, "add", "-f", "results/final.json");
    expect(await workspaces.give("a", 1)).toMatchObject({ outcome: "merged", files: ["results/final.json"] });
    expect([await readFile(join(main, "results", "final.json"), "utf8"), await readFile(join(main, "results", "old.json"), "utf8")]).toEqual(["0.97\n", "old\n"]);
    // It is the team's from here on: another may change it.
    await workspaces.takeIn("b");
    await writeFile(join(b, "results", "final.json"), "0.98\n");
    expect(await workspaces.give("b", 1)).toMatchObject({ outcome: "merged", files: ["results/final.json"] });
    // The one that lay there is still its owner's. What is refused is among what the run moves into its record.
    await writeFile(join(b, "results", "old.json"), "b's\n");
    git(b, "add", "-f", "results/old.json");
    expect(await workspaces.give("b", 2)).toMatchObject({ outcome: "refused", files: ["results/old.json"] });
    expect(await workspaces.ignored("b")).toContain("results/old.json");
    expect(await workspaces.finish(["a", "b"])).toEqual([]);
    expect([await readFile(join(main, "results", "old.json"), "utf8"), git(main, "log", "--all", "--format=%s", "--", "results/old.json")]).toEqual(["old\n", ""]);
  });

  it("moves a seat's own ignored file beside when the others hand in one of that name, and says so", async () => {
    const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => {
      await writeFile(join(dir, ".gitignore"), "build/\n*.pt\n");
      git(dir, "commit", "-qam", "models are ignored");
    }), [a, b] = [workspaces.copy("a"), workspaces.copy("b")];
    for (const seat of ["a", "b"]) await workspaces.takeIn(seat);
    const model = "it's a [model] .pt";
    for (const [copy, text] of [[a, "a's\n"], [b, "b's\n"]] as const) await writeFile(join(copy, "top.pt"), text);
    git(a, "add", "-f", "top.pt");
    for (const [copy, text] of [[a, "a's\n"], [b, "b's, trained for hours\n"]] as const) for (const name of ["same", model]) await writeFile(join(copy, "build", name), name === "same" ? "same\n" : text);
    await writeFile(join(b, "build", `${model}.mine`), "an earlier one\n");
    git(a, "add", "-f", `build/${model}`, "build/same");
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    const told = await workspaces.takeIn("b");
    expect(told).toContain(`The others handed in build/${model}, top.pt, where you had something that git ignores. Yours is build/${model}.mine2, top.pt.mine now.`);
    // Of which git would take that one: no rule names it.
    expect([await readFile(join(b, "top.pt.mine"), "utf8"), git(b, "status", "--porcelain")]).toEqual(["b's\n", ""]);
    expect(await Promise.all(["", ".mine", ".mine2"].map((end) => readFile(join(b, "build", model + end), "utf8")))).toEqual(["a's\n", "an earlier one\n", "b's, trained for hours\n"]);
    // It goes into no turn, also once git ignores the folder no more.
    await writeFile(join(a, ".gitignore"), "tool\n");
    await workspaces.give("a", 2);
    await workspaces.takeIn("b");
    await writeFile(join(b, "b.txt"), "b\n");
    expect(await workspaces.give("b", 1)).toMatchObject({ outcome: "merged", files: ["b.txt"] });
    expect(git(main, "ls-files", "build").trim().split("\n")).toHaveLength(2);
  });

  it("moves a whole ignored folder beside for a file or a link of its name, and a file or a link for a folder", async () => {
    const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => {
      await writeFile(join(dir, ".gitignore"), "build/\ndata/\nout/\nleaf\nlinked\npart/*.pt\n");
      await mkdir(join(dir, "part"));
      await writeFile(join(dir, "part", "tracked.txt"), "t\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "ignores");
    }), [a, b] = [workspaces.copy("a"), workspaces.copy("b")];
    for (const seat of ["a", "b"]) await workspaces.takeIn(seat);
    execFileSync("sh", ["-c", "mkdir -p data/deep out && echo results > data/deep/run1.csv && echo mine > out/own && echo mine > leaf && ln -s /nowhere linked && echo weights > part/w.pt"], { cwd: b });
    // A pattern for a folder names no link: this one goes in without a word from git.
    execFileSync("sh", ["-c", "ln -s /mnt/shared data && echo a file > out && mkdir leaf linked && echo a > leaf/a && echo a > linked/a && git add -f leaf linked && git rm -rqf part && echo a > part && git add -A"], { cwd: a });
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    expect(await workspaces.takeIn("b")).toContain("The others handed in data, leaf, linked, out, part, where you had something that git ignores. Yours is data.mine, leaf.mine, linked.mine, out.mine, part.mine now.");
    expect(await Promise.all(["data.mine/deep/run1.csv", "out.mine/own", "leaf.mine", "part.mine/w.pt", "out", "leaf/a", "part"].map((file) => readFile(join(b, file), "utf8")))).toEqual(["results\n", "mine\n", "mine\n", "weights\n", "a file\n", "a\n", "a\n"]);
    expect(await Promise.all(["data", "linked.mine"].map((link) => readlink(join(b, link))))).toEqual(["/mnt/shared", "/nowhere"]);
    expect([git(b, "status", "--porcelain"), (await workspaces.give("b", 1)).outcome, git(main, "ls-files").includes(".mine")]).toEqual(["", "nothing", false]);
  });

  it("leaves a file where it is that a seat took out of git, when nobody handed in another", async () => {
    const { workspaces } = await team("! test -e bad"), [a, b] = [workspaces.copy("a"), workspaces.copy("b")];
    for (const seat of ["a", "b"]) await workspaces.takeIn(seat);
    execFileSync("sh", ["-c", "echo mine > f.txt && git rm -q --cached f.txt && echo f.txt >> .gitignore && echo x > bad"], { cwd: a });
    expect((await workspaces.give("a", 1)).outcome).toBe("check_failed");
    await writeFile(join(b, "b.txt"), "b\n");
    expect((await workspaces.give("b", 1)).outcome).toBe("merged");
    expect(await workspaces.takeIn("a")).toBeNull();
    expect(await readFile(join(a, "f.txt"), "utf8")).toBe("mine\n");
    // Nor was it away for a moment, for a program that reads it.
    expect(await readFile(join(a, ".git", "info", "exclude"), "utf8")).not.toContain("f.txt.mine");
  });

  it("does not add by itself what git ignored here before the run, also where a seat wrote a `!` for its name, and the way out that it is told works", async () => {
    const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => {
      await writeFile(join(dir, ".gitignore"), "build/\n*.log\nconfig/*\n");
      git(dir, "commit", "-qam", "settings are ignored");
      await mkdir(join(dir, "config"));
      await writeFile(join(dir, "config", "secret.json"), "KEY=mine\n");
    }), [a, b] = [workspaces.copy("a"), workspaces.copy("b")];
    for (const seat of ["a", "b"]) await workspaces.takeIn(seat);
    await writeFile(join(a, ".gitignore"), "build/\n*.log\nconfig/*\n!config/*.json\n");
    await writeFile(join(a, "config", "default.json"), "{}\n");
    expect(await workspaces.give("a", 1)).toMatchObject({ outcome: "merged", files: [".gitignore", "config/default.json"] });
    // One that adds it by itself is told how to take it out, and that is all it needs.
    await writeFile(join(a, "a.txt"), "a\n");
    git(a, "add", "-A");
    git(a, "commit", "-qm", "all of it");
    const refused = await workspaces.give("a", 2);
    expect([refused.outcome, refused.files]).toEqual(["refused", ["config/secret.json"]]);
    for (const [, command] of workspaces.told(refused)!.matchAll(/`(git [^`]+)`/gu)) execFileSync("sh", ["-c", command!], { cwd: a });
    expect(await workspaces.give("a", 3)).toMatchObject({ outcome: "merged", files: ["a.txt"] });
    // Nor what a seat made that git ignored until another wrote such a rule.
    await workspaces.takeIn("b");
    await writeFile(join(b, "b.log"), "b's\n");
    await writeFile(join(a, ".gitignore"), "build/\n*.log\n!b*.log\nconfig/*\n!config/*.json\n");
    expect((await workspaces.give("a", 4)).outcome).toBe("merged");
    expect(await workspaces.takeIn("b")).toMatch(/still goes into no turn of yours/u);
    await writeFile(join(b, "b.txt"), "b\n");
    expect(await workspaces.give("b", 1)).toMatchObject({ outcome: "merged", files: ["b.txt"] });
    expect(await workspaces.ignored("b")).toContain("b.log");
    expect(await workspaces.finish(["a", "b"])).toEqual([]);
    expect(git(main, "log", "--all", "--format=%s", "--", "config/secret.json", "b.log")).toBe("");
  });

  it("tells a seat how to take a file out of its commits so that what the others handed in since stays the others'", async () => {
    const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => { await writeFile(join(dir, ".gitignore"), "build/\n.env\n"); git(dir, "commit", "-qam", "the key is ignored"); await writeFile(join(dir, ".env"), "KEY=mine\n"); }), [a, b] = [workspaces.copy("a"), workspaces.copy("b")];
    for (const seat of ["a", "b"]) await workspaces.takeIn(seat);
    git(a, "add", "-f", ".env");
    await writeFile(join(a, "a.txt"), "a\n");
    const refused = await workspaces.give("a", 1);
    expect(refused.outcome).toBe("refused");
    git(b, "mv", "f.txt", "moved.txt");
    expect((await workspaces.give("b", 1)).outcome).toBe("merged");
    // It hears of its refused turn when the next has begun, with b's work in its copy. Were b's move in its own commit too, git would drop the new f.txt without a word.
    await workspaces.takeIn("a");
    for (const [, command] of workspaces.told(refused)!.matchAll(/`(git [^`]+)`/gu)) execFileSync("sh", ["-c", command!], { cwd: a });
    await writeFile(join(a, "f.txt"), "a new one\n");
    expect(await workspaces.give("a", 2)).toMatchObject({ outcome: "merged", files: ["a.txt", "f.txt"] });
    expect([git(main, "show", "HEAD:f.txt"), git(main, "show", "HEAD:moved.txt"), git(main, "log", "--all", "--format=%s", "--", ".env")]).toEqual(["a new one\n", "one\ntwo\nthree\n", ""]);
  });

  it("builds on what a seat has of main, not on what it did not let in: nothing of the others' goes with a key that is taken out", async () => {
    const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => { await writeFile(join(dir, ".gitignore"), "build/\n.env\n"); git(dir, "commit", "-qam", "the key is ignored"); await writeFile(join(dir, ".env"), "KEY=mine\n"); }), [a, b] = [workspaces.copy("a"), workspaces.copy("b")];
    for (const seat of ["a", "b"]) await workspaces.takeIn(seat);
    await writeFile(join(a, "f.txt"), "a\ntwo\nthree\n");
    await writeFile(join(a, "a.txt"), "a\n");
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    await writeFile(join(b, "f.txt"), "b\ntwo\nthree\n");
    git(b, "add", "-A");
    git(b, "add", "-f", ".env");
    git(b, "commit", "-qm", "b");
    const refused = await workspaces.give("b", 1);
    expect(refused.outcome).toBe("refused");
    expect(await workspaces.takeIn("b")).toMatch(/conflicts with your changes in f\.txt/u);
    git(b, "merge", "--abort");
    for (const [, command] of workspaces.told(refused)!.matchAll(/`(git [^`]+)`/gu)) execFileSync("sh", ["-c", command!], { cwd: b });
    expect(await workspaces.give("b", 2)).toMatchObject({ outcome: "conflict", files: ["f.txt"] });
    expect(git(b, "diff", "--name-only", "HEAD~1", "HEAD")).toBe("f.txt\n");
    // Nor does the state that is kept at the end say that a's work is to go, had it left the key in.
    git(b, "add", "-f", ".env");
    git(b, "commit", "-qm", "again");
    expect(await workspaces.finish(["a", "b"])).toEqual([]);
    expect(git(main, "diff", "--name-only", "HEAD...refs/seats/run/b")).toBe("f.txt\n");
  });

  it("keeps thousands of files out of a seat's own commits too, once another took away the rule that git ignored them by", async () => {
    const { workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => { await writeFile(join(dir, ".gitignore"), "build/\n*.npy\n"); git(dir, "commit", "-qam", "arrays are ignored"); }), [a, b] = [workspaces.copy("a"), workspaces.copy("b")];
    for (const seat of ["a", "b"]) await workspaces.takeIn(seat);
    await mkdir(join(b, "arrays"));
    // More names than one command holds.
    await Promise.all(Array.from({ length: 1_500 }, (_, at) => writeFile(join(b, "arrays", `${"long ".repeat(20)}${at}.npy`), "")));
    await writeFile(join(a, ".gitignore"), "build/\n");
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    expect(await workspaces.takeIn("b")).toMatch(/still goes into no turn of yours/u);
    git(b, "add", "-A");
    expect(git(b, "diff", "--cached", "--name-only")).toBe("");
  }, 30_000);

  it("names what a seat changed in a file that it told git to leave alone", async () => {
    for (const flag of ["--skip-worktree", "--assume-unchanged"]) {
      const { main, workspaces } = await team(null, ["a"]), a = workspaces.copy("a");
      await workspaces.takeIn("a");
      git(a, "update-index", flag, "f.txt");
      await writeFile(join(a, "f.txt"), "for me alone\n");
      expect((await workspaces.give("a", 1)).outcome).toBe("nothing");
      expect([await workspaces.finish(["a"]), await workspaces.left("a"), git(main, "show", "refs/seats/run/a:f.txt")]).toEqual([[], ["f.txt"], "for me alone\n"]);
    }
  });

  it("merges whatever the repository's settings say of a merge", async () => {
    const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => {
      git(dir, "config", "branch.main.mergeoptions", "--no-commit --squash");
      git(dir, "config", "merge.verifySignatures", "true");
    });
    for (const [seat, other] of [["a", "b"], ["b", "a"]] as const) {
      await workspaces.takeIn(seat);
      await writeFile(join(workspaces.copy(seat), `${seat}.txt`), "x\n");
      expect((await workspaces.give(seat, 1)).outcome).toBe("merged");
      expect(await workspaces.takeIn(other)).toBeNull();
      expect(await readFile(join(workspaces.copy(other), `${seat}.txt`), "utf8")).toBe("x\n");
    }
    expect(git(main, "ls-files")).toContain("b.txt");
  });

  it("takes a backup of an ignored .env for a key too, and an example for none", async () => {
    const { main, workspaces } = await team(null, ["a"], sh, {}, async (dir) => {
      await writeFile(join(dir, ".gitignore"), "build/\n.env\n");
      git(dir, "commit", "-qam", "the key is ignored");
    }), a = workspaces.copy("a");
    await workspaces.takeIn("a");
    for (const name of [".env.bak", ".env.local", ".env.test.local", ".env~", ".env.example", ".env.test"]) await writeFile(join(a, name), "KEY=\n");
    expect(await workspaces.give("a", 1)).toMatchObject({ outcome: "merged", files: [".env.example", ".env.test"] });
    expect(git(main, "ls-files")).not.toContain(".env.bak");
  });

  it("takes no file that git ignored in a copy into a turn because somebody wrote .gitignore anew, and tells the seat", async () => {
    const { main, workspaces } = await team(null, ["a", "b"], sh, {}, async (dir) => {
      await writeFile(join(dir, ".gitignore"), "build/\n.env*\n!.env.example\n*.key\n");
      git(dir, "commit", "-qam", "keys are ignored");
    }), [a, b] = [workspaces.copy("a"), workspaces.copy("b")];
    for (const seat of ["a", "b"]) await workspaces.takeIn(seat);
    // Copies of keys, as an agent makes them that sets a project up.
    for (const name of [".env.local", "my server.key"]) await writeFile(join(a, name), "KEY=mine\n");
    await writeFile(join(b, ".env.b"), "KEY=mine\n");
    await writeFile(join(b, ".env.example"), "KEY=\n");
    await writeFile(join(b, ".gitignore"), "build/\n");
    expect(await workspaces.give("b", 1)).toMatchObject({ outcome: "merged", files: [".env.example", ".gitignore"] });
    expect(await workspaces.takeIn("a")).toContain("The others changed what .gitignore names. my server.key, which git ignored in your copy, still goes into no turn of yours: `git add -f` it if it belongs into the team's work.");
    await writeFile(join(a, "a.txt"), "a\n");
    expect(await workspaces.give("a", 1)).toMatchObject({ outcome: "merged", files: ["a.txt"] });
    expect(await workspaces.takeIn("a")).toBeNull();
    expect(await workspaces.finish(["a", "b"])).toEqual([]);
    expect(git(main, "log", "--all", "--format=%s", "--", ".env.local", ".env.b", "my server.key")).toBe("");
    // One that belongs in goes in when the seat says so.
    git(a, "add", "-f", "my server.key");
    expect(await workspaces.give("a", 2)).toMatchObject({ outcome: "merged", files: ["my server.key"] });
  });

  it("holds no seat up for a `git bisect` that the person has not ended, and leaves that one as it is", async () => {
    const { main, workspaces } = await team(null, ["a"], sh, {}, async (dir) => {
      for (const text of ["1", "2", "3"]) git(dir, "commit", "-q", "--allow-empty", "-m", text);
      git(dir, "bisect", "start", "HEAD", "HEAD~3");
      git(dir, "checkout", "-q", "main");
    });
    expect(await workspaces.takeIn("a")).toBeNull();
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    expect(git(main, "bisect", "log")).toContain("git bisect start");
  });

  it("moves no `git bisect` of a seat's, and says how a stopped `git am` goes on", async () => {
    const { workspaces } = await team(), a = workspaces.copy("a"), b = workspaces.copy("b");
    for (const text of ["2", "3", "4"]) {
      await writeFile(join(a, "a.txt"), text);
      git(a, "add", "-A");
      git(a, "commit", "-qm", text);
    }
    await writeFile(join(b, "f.txt"), "one\nb\nthree\n");
    expect((await workspaces.give("b", 1)).outcome).toBe("merged");
    expect(await workspaces.takeIn("a")).toBeNull();
    git(a, "bisect", "start", "HEAD", "baseline");
    const at = git(a, "rev-parse", "HEAD");
    // The script it tries each commit with is no work to be committed there.
    await writeFile(join(a, "try.sh"), "exit 0\n");
    const running = await workspaces.give("a", 1);
    expect([running.outcome, workspaces.told(running)]).toEqual(["unresolved", expect.stringMatching(/end it with `git bisect reset`/u)]);
    expect(await workspaces.takeIn("a")).toMatch(/end it with `git bisect reset`/u);
    expect(git(a, "rev-parse", "HEAD")).toBe(at);
    git(a, "bisect", "reset");
    expect(await workspaces.takeIn("a")).toBeNull();
    expect(await readFile(join(a, "f.txt"), "utf8")).toBe("one\nb\nthree\n");
    // A patch that does not fit.
    git(b, "checkout", "-q", "--detach", "baseline");
    await writeFile(join(b, "f.txt"), "one\nanother\nthree\n");
    git(b, "commit", "-qam", "patch");
    const patch = join(b, "..", "patch");
    await writeFile(patch, git(b, "format-patch", "-1", "--stdout"));
    git(b, "checkout", "-q", "main");
    expect(() => execFileSync("git", ["-C", b, "-c", "user.name=t", "-c", "user.email=t@t", "am", "-q", patch], { stdio: "ignore" })).toThrow();
    const stopped = await workspaces.give("b", 2);
    expect(stopped.outcome).toBe("unresolved");
    expect(workspaces.told(stopped)).toContain("go on with `git am --continue`, or drop it with `git am --abort`");
    expect(workspaces.told(stopped)).not.toContain("rebase");
  });

  it("writes what it merged into main, also after a check that leaves its copy at another commit", async () => {
    const { main, workspaces } = await team("git checkout -q baseline");
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    expect(await readFile(join(main, "a.txt"), "utf8")).toBe("a\n");
    await writeFile(join(workspaces.copy("b"), "b.txt"), "b\n");
    expect((await workspaces.give("b", 1)).outcome).toBe("merged");
    expect(git(main, "ls-files")).toBe(".gitignore\na.txt\nb.txt\nf.txt\n");
  });

  it("does not name another's commits as those that a seat left on no branch", async () => {
    const { workspaces } = await team(), a = workspaces.copy("a"), b = workspaces.copy("b");
    git(b, "checkout", "-q", "-b", "side");
    await writeFile(join(b, "b.txt"), "b\n");
    git(b, "add", "-A");
    git(b, "commit", "-qm", "b's");
    // a looks at it, as another's branch is looked at, and goes back.
    git(a, "fetch", "-q", b, "side");
    git(a, "checkout", "-q", "--detach", "FETCH_HEAD");
    git(a, "checkout", "-q", "main");
    expect(await workspaces.finish(["b", "a"])).toEqual([]);
    expect((await workspaces.notes()).join("\n")).not.toContain("a left commits on no branch");
  });

  it("says at once that a file somebody changed in main has the team's version now, and where theirs is", async () => {
    const said: string[] = [], { main, workspaces } = await team(null, ["a"], sh, { say: (line) => void said.push(line) });
    await writeFile(join(main, "f.txt"), "one\ntwo\nthree by hand\n");
    await writeFile(join(workspaces.copy("a"), "f.txt"), "one by a\ntwo\nthree\n");
    await workspaces.give("a", 1);
    expect(said).toEqual([expect.stringMatching(/^f\.txt in the workspace has the team's version now\. As somebody had changed it there: git show refs\/sharednet\/changed\/\w+:<file>$/u)]);
    expect(git(main, "show", `${/refs\S+(?=:<file>)/u.exec(said[0]!)![0]}:f.txt`)).toBe("one\ntwo\nthree by hand\n");
  });

  it("keeps the last state of a seat that committed thousands of ignored files, without them", async () => {
    const { main, workspaces } = await team(null, ["a"], sh, {}, async (main) => {
      for (let at = 0; at < 3000; at += 1) await writeFile(join(main, "build", `a file with a rather long name for a command, number ${at}`), "x\n");
    });
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    git(workspaces.copy("a"), "add", "-A", "-f");
    git(workspaces.copy("a"), "commit", "-qm", "all of it");
    expect((await workspaces.give("a", 1)).outcome).toBe("refused");
    expect(await workspaces.finish(["a"])).toEqual([]);
    expect(git(main, "diff", "--name-only", "HEAD", "refs/seats/run/a")).toBe("a.txt\n");
  });

  it("says that it cannot look at main when its container is gone, and nothing of a branch", async () => {
    let gone = false;
    const { workspaces } = await team(null, ["a"], (script) => (gone ? Promise.resolve({ code: 1, stdout: "", stderr: "container is not running" }) : sh(script)));
    gone = true;
    await expect(workspaces.onMain(async () => undefined)).rejects.toThrow("the workspace could not be looked at: container is not running");
  });

  it("is off unless asked, and says where a seat's changes go", () => {
    expect(parseWorkspaces(undefined, undefined)).toEqual({ kind: "shared", mergeCheck: null });
    expect(parseWorkspaces("own", "make check")).toEqual({ kind: "own", mergeCheck: "make check" });
    expect(() => parseWorkspaces("mine", undefined)).toThrow("--workspaces must be shared or own.");
    // As a real Docker took them: a folder with a comma or a colon in its name is no list of options.
    expect(layerPath("/home/me/a, b:c/w.seats/.base")).toBe("/home/me/a\\, b\\:c/w.seats/.base");
    // An overlay over a folder of this machine: only where Docker runs on it.
    expect(() => parseWorkspaces("own", undefined, undefined, undefined, "darwin")).toThrow("--workspaces own does not work on this machine. Each seat's copy is an overlay");
    expect(parseWorkspaces("shared", undefined, undefined, undefined, "darwin")).toEqual({ kind: "shared", mergeCheck: null });
    expect(() => parseWorkspaces(undefined, "make check")).toThrow("add --workspaces own");
    expect(parseWorkspaces("own", undefined, "make test")).toEqual({ kind: "own", mergeCheck: null, handInCheck: "make test" });
    expect(() => parseWorkspaces("shared", undefined, "make test")).toThrow("--hand-in-check runs on what the seats' turns merged");
    expect(parseWorkspaces("own", undefined, undefined, "turn")).toEqual({ kind: "own", mergeCheck: null });
    expect(() => parseWorkspaces("own", undefined, undefined, "save")).toThrow("--merge-on must be turn or commit");
    expect(() => parseWorkspaces(undefined, undefined, undefined, "commit")).toThrow("add --workspaces own");
    expect(workspacesRule(parseWorkspaces("own", undefined))).toContain("when it ends, what you changed is committed and merged into the team's, and the others");
    expect(workspacesRule(parseWorkspaces("own", undefined, undefined, "commit"))).toMatch(/what you commit is merged into the team's at once, so .* never amend or rebase it; when the turn ends/u);
    expect(workspacesRule(parseWorkspaces(undefined, undefined))).toBeNull();
    expect(workspacesRule(parseWorkspaces("own", "make check"))).toContain("after which `make check` fails");
  });
});
