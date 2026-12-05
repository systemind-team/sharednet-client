import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, mkdir, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAIN_REF, SeatWorkspaces, UNBUILT_REF, parseWorkspaces, workspacesRule, type Shell } from "./workspaces.ts";
import { SNAPSHOT } from "./names-seat.ts";

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

/** The shell the runner uses, here this machine's own: real git on real repositories. */
const sh: Shell = (script) => new Promise((resolve) => {
  execFile("sh", ["-c", script], (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr }));
});
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });

/** A workspace with a tracked file, an ignored built file, and a `baseline` tag; and room for the seats' copies. */
async function team(mergeCheck: string | null = null) {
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
  let clock = 0;
  const workspaces = new SeatWorkspaces(sh, { main, seats: join(root, "ws.seats") }, { mergeCheck, now: () => (clock += 10) });
  await workspaces.prepare();
  // The copies are the caller's to make (in a run, overlay volumes over one base): here, plain copies.
  for (const seat of ["a", "b"]) execFileSync("sh", ["-c", `mkdir -p '${workspaces.copy(seat)}' && cp -a '${main}'/. '${workspaces.copy(seat)}'/`]);
  return { main, workspaces };
}

describe("--workspaces own", () => {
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
    // A copy in the middle of a merge is left alone when a turn starts.
    expect(await workspaces.takeIn("b")).toBeNull();
    await writeFile(join(workspaces.copy("b"), "f.txt"), "one\nTWO by a and b\nthree\n");
    expect((await workspaces.give("b", 3)).outcome).toBe("merged");
    expect(await readFile(join(main, "f.txt"), "utf8")).toBe("one\nTWO by a and b\nthree\n");
    expect(SeatWorkspaces.told(await workspaces.give("b", 4), null)).toBeNull();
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
    const { main, workspaces } = await team(`while [ ! -e '${gate}/go' ]; do sleep 0.02; done; test ! -e broken`);
    const before = git(main, "rev-parse", "HEAD");
    await writeFile(join(workspaces.copy("a"), "broken"), "x\n");
    const giving = workspaces.give("a", 1);
    while (git(main, "rev-parse", "HEAD") === before) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await workspaces.takeIn("b")).toBeNull();
    await expect(access(join(workspaces.copy("b"), "broken"))).rejects.toThrow();
    await writeFile(join(gate, "go"), "");
    expect((await giving).outcome).toBe("check_failed");
  });

  it("merges one turn at a time when turns end together", async () => {
    const { main, workspaces } = await team();
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    await writeFile(join(workspaces.copy("b"), "b.txt"), "b\n");
    const merges = await Promise.all([workspaces.give("a", 1), workspaces.give("b", 1)]);
    expect(merges.map((merge) => merge.outcome)).toEqual(["merged", "merged"]);
    expect(git(main, "diff", "--name-only", "baseline").split("\n").filter(Boolean).sort()).toEqual(["a.txt", "b.txt"]);
  });

  it("keeps a turn cut short in its seat's copy without merging it", async () => {
    const { main, workspaces } = await team();
    await writeFile(join(workspaces.copy("a"), "half.txt"), "half\n");
    expect((await workspaces.keep("a", 3)).outcome).toBe("cut");
    await expect(access(join(main, "half.txt"))).rejects.toThrow();
    await workspaces.finish(["a", "b"]);
    expect(git(main, "show", "refs/seats/a:half.txt")).toBe("half\n");
  });

  it("keeps each seat's last state as refs/seats/<seat>", async () => {
    const { main, workspaces } = await team();
    await writeFile(join(workspaces.copy("a"), "f.txt"), "kept\n");
    await workspaces.give("a", 1);
    await workspaces.finish(["a", "b"]);
    expect(git(main, "show", "refs/seats/a:f.txt")).toBe("kept\n");
  });

  it("says a turn that changed nothing without waiting for the merges before it", async () => {
    const { workspaces } = await team("sleep 1");
    await workspaces.takeIn("b");
    await writeFile(join(workspaces.copy("a"), "f.txt"), "ONE\ntwo\nthree\n");
    const order: string[] = [];
    const a = workspaces.give("a", 1).then((merge) => order.push(`a ${merge.outcome}`));
    await new Promise((resolve) => setTimeout(resolve, 300));   // a's merge holds the lock while its check sleeps
    const b = workspaces.give("b", 1).then((merge) => order.push(`b ${merge.outcome}`));
    await Promise.all([a, b]);
    expect(order).toEqual(["b nothing", "a merged"]);
  });

  it("hands main in at the last merge after which the hand-in check passes, and keeps the end it went back from", async () => {
    const { main, workspaces } = await team();
    const turn = async (n: number, file: string, text: string) => {
      await workspaces.takeIn("a");
      await writeFile(join(workspaces.copy("a"), file), text);
      expect((await workspaces.give("a", n)).outcome).toBe("merged");
    };
    await turn(1, "f.txt", "good\n");
    const good = git(main, "rev-parse", "HEAD").trim();
    await turn(2, "f.txt", "BROKEN\n");
    await turn(3, "g.txt", "more\n");
    await turn(4, "h.txt", "more\n");
    const end = git(main, "rev-parse", "HEAD").trim();
    const handed = await workspaces.handIn("! grep -q BROKEN f.txt");
    expect([handed.outcome, handed.output]).toEqual(["handed_back", `${end} -> ${good}, 3 merges back`]);
    expect([git(main, "rev-parse", "HEAD").trim(), git(main, "rev-parse", MAIN_REF).trim(), git(main, "rev-parse", UNBUILT_REF).trim()]).toEqual([good, good, end]);
    expect(await readFile(join(main, "f.txt"), "utf8")).toBe("good\n");
    // Passing as it is, main stays.
    expect((await workspaces.handIn("true")).outcome).toBe("handed_in");
    expect(git(main, "rev-parse", "HEAD").trim()).toBe(good);
    // Nothing since the start passes: main stays as it is.
    expect((await workspaces.handIn("false")).outcome).toBe("unbuilt");
    expect(git(main, "rev-parse", "HEAD").trim()).toBe(good);
  });

  it("keeps the snapshots a seat's checks took as refs/checks/<seat>/, made without moving its files or its index", async () => {
    const { main, workspaces } = await team();
    const copy = workspaces.copy("a");
    await writeFile(join(copy, "f.txt"), "edited\n");
    await writeFile(join(copy, "new.txt"), "untracked\n");
    const status = git(copy, "status", "--porcelain");
    const snapshot = (await sh(`cd '${copy}' && ${SNAPSHOT}`)).stdout.trim();
    expect(snapshot).toMatch(/^[0-9a-f]{40}$/);
    expect(git(copy, "status", "--porcelain")).toBe(status);
    expect([git(copy, "show", `${snapshot}:f.txt`), git(copy, "show", `${snapshot}:new.txt`)]).toEqual(["edited\n", "untracked\n"]);
    expect(() => git(copy, "cat-file", "-e", `${snapshot}:build/tool`)).toThrow();   // what git ignores is not in it
    await workspaces.finish(["a", "b"]);
    expect(git(main, "rev-parse", `refs/checks/a/${snapshot}`).trim()).toBe(snapshot);
  });

  it("is off unless asked, and says where a seat's changes go", () => {
    expect(parseWorkspaces(undefined, undefined)).toEqual({ kind: "shared", mergeCheck: null });
    expect(parseWorkspaces("own", "make check")).toEqual({ kind: "own", mergeCheck: "make check" });
    expect(() => parseWorkspaces("mine", undefined)).toThrow("--workspaces must be shared or own");
    expect(() => parseWorkspaces(undefined, "make check")).toThrow("add --workspaces own");
    expect(parseWorkspaces("own", undefined, "go build ./...")).toEqual({ kind: "own", mergeCheck: null, handInCheck: "go build ./..." });
    expect(() => parseWorkspaces(undefined, undefined, "go build ./...")).toThrow("--hand-in-check runs on what the seats' turns merged: add --workspaces own.");
    expect(workspacesRule(parseWorkspaces(undefined, undefined))).toBeNull();
    expect(workspacesRule(parseWorkspaces("own", "make check"))).toContain("after which `make check` fails");
  });
});
