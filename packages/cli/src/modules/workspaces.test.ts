import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, mkdir, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAIN_REF, SeatWorkspaces, islandRef, parseWorkspaces, workspacesRule, type Shell } from "./workspaces.ts";

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

/** The shell the runner uses, here this machine's own: real git on real repositories. */
const sh: Shell = (script) => new Promise((resolve) => {
  execFile("sh", ["-c", script], (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr }));
});
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });

/** A workspace with tracked files, an ignored built file, and a `baseline` tag; and room for the seats' copies (a and b, or the islands' seats). */
async function team(mergeCheck: string | null = null, islands?: Record<string, number>) {
  const root = await mkdtemp(join(tmpdir(), "sharednet-workspaces-"));
  cleanup.push(root);
  const main = join(root, "ws");
  await mkdir(join(main, "build"), { recursive: true });
  git(root, "init", "-q", "-b", "main", main);
  await writeFile(join(main, "f.txt"), "one\ntwo\nthree\n");
  await writeFile(join(main, "g.txt"), "g\n");
  await writeFile(join(main, ".gitignore"), "build/\n");
  await writeFile(join(main, "build", "tool"), "built\n");
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "base");
  git(main, "tag", "baseline");
  let clock = 0;
  const scripts: string[] = [];
  const recorded: Shell = (script) => (scripts.push(script.split(root).join("<root>")), sh(script));
  const workspaces = new SeatWorkspaces(recorded, { main, seats: join(root, "ws.seats") }, { mergeCheck, now: () => (clock += 10), ...(islands ? { islands: new Map(Object.entries(islands)) } : {}) });
  await workspaces.prepare();
  // The copies are the caller's to make (in a run, overlay volumes over one base): here, plain copies.
  for (const seat of Object.keys(islands ?? { a: 0, b: 0 })) execFileSync("sh", ["-c", `mkdir -p '${workspaces.copy(seat)}' && cp -a '${main}'/. '${workspaces.copy(seat)}'/`]);
  return { main, workspaces, scripts };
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

  it("without islands, runs the git it ran before islands existed", async () => {
    const { workspaces, scripts } = await team();
    await writeFile(join(workspaces.copy("a"), "f.txt"), "ONE\ntwo\nthree\n");
    await workspaces.give("a", 1);
    await workspaces.takeIn("b");
    await workspaces.finish(["a"]);
    const said = scripts.map((script) => script.replace(/^'git' '-C' '([^']*)' '-c' 'user\.name=[^']*' '-c' 'user\.email=[^']*' /u, "$1: "));
    expect(said).toEqual([
      "<root>/ws: 'update-ref' 'refs/sharednet/main' 'HEAD'",
      "<root>/ws.seats/a: 'rev-parse' '-q' '--verify' 'MERGE_HEAD'", "<root>/ws.seats/a: 'add' '-A'", "<root>/ws.seats/a: 'diff' '--cached' '--quiet'", "<root>/ws.seats/a: 'commit' '-q' '--no-verify' '-m' 'a: turn 1'",
      "<root>/ws: 'fetch' '-q' '<root>/ws.seats/a' 'HEAD'", "<root>/ws: 'merge-base' '--is-ancestor' 'FETCH_HEAD' 'HEAD'", "<root>/ws: 'diff' '--name-only' 'HEAD...FETCH_HEAD'", "<root>/ws: 'merge' '--no-ff' '--no-edit' '-m' 'a: turn 1' 'FETCH_HEAD'", "<root>/ws: 'update-ref' 'refs/sharednet/main' 'HEAD'",
      "<root>/ws.seats/b: 'rev-parse' '-q' '--verify' 'MERGE_HEAD'", "<root>/ws.seats/b: 'add' '-A'", "<root>/ws.seats/b: 'diff' '--cached' '--quiet'", "<root>/ws.seats/b: 'rev-parse' '-q' '--verify' 'MERGE_HEAD'", "<root>/ws.seats/b: 'fetch' '-q' '<root>/ws' 'refs/sharednet/main'", "<root>/ws.seats/b: 'merge' '--no-edit' 'FETCH_HEAD'",
      "<root>/ws: 'fetch' '-q' '<root>/ws.seats/a' '+HEAD:refs/seats/a'",
    ]);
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

  it("with islands, merges a turn into its island's main and takes in only its island's work", async () => {
    const { main, workspaces } = await team(null, { a: 0, b: 1, c: 0 });
    await writeFile(join(workspaces.copy("a"), "f.txt"), "one\nTWO by a\nthree\n");
    await writeFile(join(workspaces.copy("b"), "f.txt"), "one\nTWO by b\nthree\n");
    await writeFile(join(workspaces.copy("b"), "b.txt"), "b\n");
    // The same line changed on two islands is no conflict: each merges into its own main.
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    expect((await workspaces.give("b", 1)).outcome).toBe("merged");
    expect(git(main, "show", `${islandRef(0)}:f.txt`)).toBe("one\nTWO by a\nthree\n");
    expect(git(main, "show", `${islandRef(1)}:f.txt`)).toBe("one\nTWO by b\nthree\n");
    expect(git(main, "rev-parse", MAIN_REF)).toBe(git(main, "rev-parse", "baseline"));
    expect(await workspaces.takeIn("c")).toBeNull();
    expect(await readFile(join(workspaces.copy("c"), "f.txt"), "utf8")).toBe("one\nTWO by a\nthree\n");
    await expect(access(join(workspaces.copy("c"), "b.txt"))).rejects.toThrow();
  });

  it("joins two islands file by file: what only the other changed comes in, what both changed keeps the lower island's, and the other's seats take it in cleanly", async () => {
    const { main, workspaces } = await team(null, { a: 0, b: 1 });
    await writeFile(join(workspaces.copy("a"), "f.txt"), "one\nTWO by a\nthree\n");
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    await writeFile(join(workspaces.copy("b"), "f.txt"), "one\nTWO by b\nthree\n");
    await writeFile(join(workspaces.copy("b"), "b.txt"), "b\n");
    await rm(join(workspaces.copy("b"), "g.txt"));
    await workspaces.give("a", 1);
    await workspaces.give("b", 1);
    const head = git(main, "rev-parse", islandRef(1)).trim();
    const joined = await workspaces.join(0, 1);
    expect(joined).toEqual({ into: 0, from: 1, outcome: "merged", head, taken: ["b.txt", "g.txt"], both: ["f.txt"], output: "" });
    expect(git(main, "rev-parse", "HEAD")).toBe(git(main, "rev-parse", islandRef(0)));
    expect(git(main, "rev-parse", "HEAD^2").trim()).toBe(head);
    expect(git(main, "ls-files").split("\n").filter(Boolean).sort()).toEqual([".gitignore", "a.txt", "b.txt", "f.txt"]);
    expect(await readFile(join(main, "f.txt"), "utf8")).toBe("one\nTWO by a\nthree\n");
    // b is on island 1 now: its next turn takes in the joined main without a conflict, and merges into it.
    expect(await workspaces.takeIn("b")).toBeNull();
    expect(await readFile(join(workspaces.copy("b"), "f.txt"), "utf8")).toBe("one\nTWO by a\nthree\n");
    await writeFile(join(workspaces.copy("b"), "b2.txt"), "b2\n");
    expect((await workspaces.give("b", 2)).outcome).toBe("merged");
    expect(git(main, "show", `${islandRef(0)}:b2.txt`)).toBe("b2\n");
    expect(git(main, "rev-parse", islandRef(1)).trim()).toBe(head);
  });

  it("with --merge-check, a join after which it fails brings none of the other's files in, and keeps its main a parent", async () => {
    // Each island passes alone; together they do not, as a header changed on one island and its callers on another.
    const { main, workspaces } = await team("! { test -e a.txt && test -e b.txt; }", { a: 0, b: 1 });
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    await writeFile(join(workspaces.copy("b"), "b.txt"), "b\n");
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    expect((await workspaces.give("b", 1)).outcome).toBe("merged");
    const head = git(main, "rev-parse", islandRef(1)).trim();
    const joined = await workspaces.join(0, 1);
    expect([joined.outcome, joined.taken, joined.both]).toEqual(["check_failed", [], []]);
    expect(git(main, "rev-parse", "HEAD^2").trim()).toBe(head);
    expect(git(main, "ls-files").split("\n").filter(Boolean).sort()).toEqual([".gitignore", "a.txt", "f.txt", "g.txt"]);
    // b's next turn takes in island 1's main as it was: its own files are left in the history only.
    expect(await workspaces.takeIn("b")).toBeNull();
    await expect(access(join(workspaces.copy("b"), "b.txt"))).rejects.toThrow();
    expect(git(workspaces.copy("b"), "show", `${head}:b.txt`)).toBe("b\n");
  });

  it("at the end, joins islands still apart into the lowest and leaves main there", async () => {
    const { main, workspaces } = await team(null, { a: 0, b: 1, c: 2 });
    for (const seat of ["a", "b", "c"]) {
      await writeFile(join(workspaces.copy(seat), `${seat}.txt`), `${seat}\n`);
      await workspaces.give(seat, 1);
    }
    const joins = await workspaces.finish(["a", "b", "c"]);
    expect(joins.map((made) => [made.into, made.from, made.taken])).toEqual([[0, 1, ["b.txt"]], [0, 2, ["c.txt"]]]);
    expect(git(main, "rev-parse", "HEAD")).toBe(git(main, "rev-parse", islandRef(0)));
    expect(git(main, "diff", "--name-only", "baseline").split("\n").filter(Boolean)).toEqual(["a.txt", "b.txt", "c.txt"]);
    expect(git(main, "show", "refs/seats/c:c.txt")).toBe("c\n");
  });

  it("is off unless asked, and says where a seat's changes go", () => {
    expect(parseWorkspaces(undefined, undefined)).toEqual({ kind: "shared", mergeCheck: null });
    expect(parseWorkspaces("own", "make check")).toEqual({ kind: "own", mergeCheck: "make check" });
    expect(() => parseWorkspaces("mine", undefined)).toThrow("--workspaces must be shared or own");
    expect(() => parseWorkspaces(undefined, "make check")).toThrow("add --workspaces own");
    expect(workspacesRule(parseWorkspaces(undefined, undefined))).toBeNull();
    expect(workspacesRule(parseWorkspaces("own", "make check"))).toContain("after which `make check` fails");
  });
});
