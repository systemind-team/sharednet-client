// @vitest-environment node

import { execFile, execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { runCli } from "../cli.ts";
import type { DockerRunner } from "../goal-run.ts";
import { agentsReach, shellIn, workspaceFits } from "./workspace-fits.ts";

// Each of these runs git many times: on a busy machine that is no matter of five seconds.
vi.setConfig({ testTimeout: 30_000 });
const cleanup: string[] = [];
afterEach(async () => {
  for (const path of cleanup) execFileSync("chmod", ["-R", "u+rwX", path]);
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

/** A person's machine: a home with their git settings, and a repository with a commit in it. */
async function machine(config = "") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sharednet-fits-")));
  cleanup.push(root);
  // Nothing above it is asked: the machine the tests run on may have a repository there.
  const env = { PATH: process.env.PATH!, HOME: join(root, "home"), GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: root };
  const repo = join(root, "repo");
  await mkdir(env.HOME);
  await mkdir(join(repo, "part"), { recursive: true });
  await writeFile(join(env.HOME, ".gitconfig"), `[user]\nname = t\nemail = t@t\n${config}`);
  const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env });
  git(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "f.txt"), "one\n");
  await writeFile(join(repo, "part", "p.txt"), "one\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const commit = (dir = repo) => {
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "more");
  };
  /** An image whose user is the one who runs this. */
  const docker: DockerRunner = (args) => new Promise((resolve) => execFile("sh", ["-c", args.at(-1)!], { cwd: repo }, (error, stdout, stderr) => resolve({ code: error ? 1 : 0, stdout, stderr })));
  return {
    root, env, repo, git, commit,
    fits: (dir = repo, outside: string[] = []) => workspaceFits(dir, shellIn(dir, env), outside),
    reach: (asks = docker) => agentsReach(repo, { image: "an-image", user: "1234" }, asks, shellIn(repo, env)),
  };
}

const NONE = { ignore: null, notes: [] };

describe("the folder for --workspaces own", () => {
  it("is a repository with a commit", async () => {
    const { root, repo, git, fits } = await machine();
    const plain = join(root, "plain"), empty = join(root, "empty");
    await mkdir(plain);
    await mkdir(empty);
    git(empty, "init", "-q");
    expect(await fits()).toEqual(NONE);
    await expect(fits(plain)).rejects.toThrow(/has to be a git repository with a commit\. Make it one/);
    await expect(fits(empty)).rejects.toThrow(/has no commit yet: commit what is there/);
    // A worktree's repository is somewhere else, where no container sees it; so is a submodule's, and that behind a link.
    git(repo, "worktree", "add", "-q", join(root, "tree"));
    await mkdir(join(root, "linked"));
    await symlink(join(repo, ".git"), join(root, "linked", ".git"));
    for (const dir of ["tree", "linked"]) await expect(fits(join(root, dir))).rejects.toMatchObject({ code: "workspace_failed", message: expect.stringMatching(/only names a folder somewhere else, as in a worktree/) });
  });

  it("is the repository itself and no folder inside one", async () => {
    const { repo, fits } = await machine();
    await expect(fits(join(repo, "part"))).rejects.toThrow(`it is a folder inside one: run it in ${repo}`);
  });

  it("has everything in it committed or ignored, but for what the run itself keeps there", async () => {
    const { repo, commit, fits } = await machine();
    await writeFile(join(repo, ".gitignore"), "*.log\n");
    commit();
    await writeFile(join(repo, "old.log"), "x\n");
    await writeFile(join(repo, "goal.md"), "Do it.\n");
    await mkdir(join(repo, "runs", "rom_x"), { recursive: true });
    await writeFile(join(repo, "runs", "rom_x", "room.ndjson"), "{}\n");
    expect(await fits(repo, ["goal.md", "runs/rom_x"])).toEqual(NONE);
    await expect(fits(repo, ["goal.md"])).rejects.toMatchObject({ code: "workspace_failed", message: expect.stringMatching(/everything here has to be committed or ignored first\. Not yet: runs\/rom_x\/room\.ndjson\.$/) });
    await writeFile(join(repo, "f.txt"), "one, and more\n");
    await expect(fits(repo, ["goal.md", "runs/rom_x"])).rejects.toThrow(/Not yet: f\.txt\.$/);
    await writeFile(join(repo, "f.txt"), "one\n");
  });

  it("has no files that go through a filter of the person's git, which would not run on what the agents commit", async () => {
    const { repo, commit, fits } = await machine('[filter "strip"]\nclean = cat\n');
    await writeFile(join(repo, ".gitattributes"), "*.dat filter=nobody\n# *.txt filter=strip\n");
    await writeFile(join(repo, "my data.dat"), "x\n");
    commit();
    // A filter nobody has set up does nothing, here or there.
    expect(await fits()).toEqual(NONE);
    // One for files that are not there yet: what an agent adds is committed as it is, which the person should know.
    await mkdir(join(repo, "part", "books"));
    await writeFile(join(repo, "part", "books", ".gitattributes"), "*.ipynb\tfilter=strip diff=x\n");
    commit();
    expect(await fits()).toEqual({ ignore: null, notes: [expect.stringMatching(/sends some files through a git filter \(strip\) that the agents' containers do not have/)] });
    await writeFile(join(repo, "part", "books", "a.ipynb"), "{}\n");
    commit();
    await expect(fits()).rejects.toThrow(/files here go through one \(strip\)/);
    // Git LFS: without it on this machine too, what the agents change would go in whole, not as a pointer.
    await rm(join(repo, "part", "books"), { recursive: true });
    await writeFile(join(repo, ".gitattributes"), "*.dat filter=lfs diff=lfs merge=lfs -text\n");
    commit();
    await expect(fits()).rejects.toThrow(/\(lfs\)/);
  });

  it("comes with the person's own ignore file, wherever git finds it", async () => {
    const { env, repo, fits } = await machine();
    await mkdir(join(env.HOME, ".config", "git"), { recursive: true });
    await writeFile(join(env.HOME, ".config", "git", "ignore"), ".idea/\n");
    expect((await fits()).ignore).toBe(join(env.HOME, ".config", "git", "ignore"));
    await writeFile(join(env.HOME, "mine"), ".idea/\n");
    execFileSync("git", ["-C", repo, "config", "--global", "core.excludesFile", "~/mine"], { env });
    expect((await fits()).ignore).toBe(join(env.HOME, "mine"));
  });

  it("is clean also for a git that has none of the person's settings but their ignore file, as in the containers", async () => {
    const { env, repo, git, commit, fits } = await machine("[core]\nautocrlf = true\n");
    await writeFile(join(repo, "dos.txt"), "one\r\ntwo\r\n");
    // Written long before it was committed, as most files are: git goes by its time then, and does not read it again.
    await utimes(join(repo, "dos.txt"), 1e9, 1e9);
    commit();
    await mkdir(join(env.HOME, ".config", "git"), { recursive: true });
    await writeFile(join(env.HOME, ".config", "git", "ignore"), "it's mine/\n");
    await mkdir(join(repo, "it's mine"));
    await writeFile(join(repo, "it's mine", "x"), "x\n");
    expect(git(repo, "status", "--porcelain")).toBe("");
    await expect(fits()).rejects.toThrow(/Not yet: dos\.txt\. Git says so without your own settings, which the agents' containers do not have\. Give the repository the one it needs: git config core\.autocrlf true\.$/);
    git(repo, "config", "core.autocrlf", "true");
    expect((await fits()).notes).toEqual([]);
  });

  it("holds all of its repository: not one that keeps a part of it in another", async () => {
    const { root, repo, git, fits } = await machine(), clone = join(root, "clone");
    git(root, "clone", "-q", "--shared", repo, clone);
    const said = await fits(clone).then(() => "", (error: Error) => error.message);
    expect(said).toContain("part of what this one holds is in another");
    execFileSync("sh", ["-c", /\((git repack [^)]*)\)/u.exec(said)![1]!], { cwd: clone, env: { PATH: process.env.PATH! } });
    await rm(repo, { recursive: true });
    expect(await fits(clone)).toEqual(NONE);
    expect(git(clone, "show", "HEAD:f.txt")).toBe("one\n");
  });

  // Root reads everything.
  it.skipIf(process.getuid?.() === 0)("is the agents' to read, but for what git ignores, of which the person hears", async () => {
    const { repo, git, commit, reach } = await machine();
    await writeFile(join(repo, ".gitignore"), "pgdata/\n*.key\n");
    commit();
    await symlink("nowhere", join(repo, "part", "link"));
    commit();
    expect(await reach()).toEqual({ unreadable: [], notes: [] });
    await mkdir(join(repo, "pgdata", "base"), { recursive: true });
    await writeFile(join(repo, "pgdata", "base", "1"), "rows");
    await writeFile(join(repo, "part", "it's.key"), "a key");
    await chmod(join(repo, "pgdata", "base"), 0);
    await chmod(join(repo, "part", "it's.key"), 0);
    // Not to write in: said for what is the work's.
    await mkdir(join(repo, "pgdata", "log", "old"), { recursive: true });
    for (const dir of ["pgdata/log/old", "pgdata/log", "part"]) await chmod(join(repo, dir), 0o555);
    expect(await reach()).toEqual({ unreadable: ["part/it's.key", "pgdata/base"], notes: [
      "the agents' user (1234) cannot read part/it's.key, pgdata/base, which git ignores: it is in none of their copies",
      "the agents' user (1234) cannot write in part: what they change there does not get into the workspace",
    ] });
    // What is part of the work has to be there; so has the repository.
    await chmod(join(repo, "f.txt"), 0);
    await expect(reach()).rejects.toThrow(/makes a copy of the workspace for each agent, and the agents' user \(1234\) cannot read f\.txt\. Let them read it/);
    await chmod(join(repo, "f.txt"), 0o644);
    const [object] = git(repo, "rev-parse", "HEAD").match(/^../u)!;
    await chmod(join(repo, ".git", "objects", object!), 0o555);
    await expect(reach()).rejects.toThrow(`does not get at .git/objects/${object}. Give it to them, as the rest is: sudo chown -R --reference=. .git; `);
    await expect(reach(async () => ({ code: 125, stdout: "", stderr: "no such image" }))).rejects.toMatchObject({ code: "container_failed", message: expect.stringContaining("no such image") });
  });

  it("is asked, however many files in it nobody else can read", async () => {
    const { repo, commit, reach } = await machine();
    await writeFile(join(repo, ".gitignore"), "secret/\n");
    commit();
    const files = Array.from({ length: 3_000 }, (_, at) => `secret/${"a long name of a file, ".repeat(3)}${at}.txt`);
    const { unreadable, notes } = await reach(async () => ({ code: 0, stdout: files.map((file) => `r${file}\0`).join(""), stderr: "" }));
    expect(new Set(unreadable)).toEqual(new Set(files));
    expect(notes).toEqual([expect.stringMatching(/ and 2994 more, which git ignores: it is in none of their copies$/)]);
  });

  it("is looked at before a Room is opened", async () => {
    const { root, env } = await machine();
    const dir = join(root, "plain"), asked: string[] = [], stderr: string[] = [];
    await mkdir(dir);
    await writeFile(join(dir, "TASK.md"), "Do it.");
    const goal = (...argv: string[]) => runCli(["goal", "run", "TASK.md", "--agent", "gemini", "--until", "after: 1h", ...argv], {
      cwd: dir, cliEntry: join(dir, "main.js"), env: { ...env, SHAREDNET_BASE_URL: "http://127.0.0.1:3001", SHAREDNET_API_KEY: "snk_synthetic", GEMINI_API_KEY: "synthetic" },
      docker: async (args) => ({ code: 0, stdout: args[0] === "inspect" ? "true\n" : "", stderr: "" }),
      fetch: (async (url: string | URL) => { asked.push(String(url)); return new Response("{}", { status: 500 }); }) as unknown as typeof globalThis.fetch,
      stdout: () => undefined, stderr: (line) => void stderr.push(line),
    });
    if (process.platform !== "linux") return;
    expect(await goal("--workspaces", "own")).toBe(2);
    expect(stderr.join("")).toMatch(/has to be a git repository with a commit/);
    // Nor is one opened while another run has its copies there: it is named, and nobody is told to delete them.
    await mkdir(`${dir}.seats`);
    await writeFile(join(`${dir}.seats`, ".room"), "rom_Other00001\n");
    stderr.length = 0;
    expect(await goal("--workspaces", "own")).toBe(2);
    expect(stderr.join("")).toMatch(/Another run is working on this workspace, in Room rom_Other00001/);
    expect(stderr.join("")).not.toMatch(/delete/);
    expect(asked).toEqual([]);
  });
});
