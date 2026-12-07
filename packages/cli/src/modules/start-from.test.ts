// @vitest-environment node

import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ApiClient } from "../api-client.ts";
import { DEFAULT_IMAGE, containerName, openingPrompt, parseAgents, runGoal, type DockerRunner } from "../goal-run.ts";
import { joinRecords, readResumeSource } from "../goal-resume.ts";
import { DEFAULT_MODULES, describeModules, isDefaultModules, type HarnessModules } from "./index.ts";
import { parseStartFrom, startNote, startOutcome, startScript } from "./start-from.ts";

/** `--start-from` (modules/start-from.ts): the workspace starts from earlier results, each a branch, file by file, checked. */

const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });

/** A repository at its baseline, and the patch of each earlier result made on a copy of it. */
async function repo() {
  const dir = await mkdtemp(join(tmpdir(), "sharednet-start-")); cleanup.push(dir);
  git(dir, "init", "-q", "-b", "main");
  for (const [file, text] of [["a.txt", "a\n"], ["b.txt", "b\n"], ["c.txt", "c\n"], ["e.txt", "e\n"]]) await writeFile(join(dir, file), text);
  git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", "baseline");
  const patch = async (change: (copy: string) => Promise<void>) => {
    const copy = await mkdtemp(join(tmpdir(), "sharednet-start-copy-")); cleanup.push(copy);
    execFileSync("cp", ["-a", `${dir}/.`, copy]);
    await change(copy); git(copy, "add", "-A");
    return git(copy, "diff", "--cached", "--binary", "HEAD");
  };
  const D = await patch(async (c) => { await writeFile(join(c, "a.txt"), "a by D\n"); await writeFile(join(c, "d.txt"), "new by D\n"); await rm(join(c, "e.txt")); });
  const E = await patch(async (c) => { await writeFile(join(c, "a.txt"), "a by E\n"); await writeFile(join(c, "b.txt"), "b by E\n"); });
  const C = await patch(async (c) => { await writeFile(join(c, "c.txt"), "BROKEN\n"); await writeFile(join(c, "b.txt"), "b by C\n"); });
  return { dir, D, E, C };
}
const run = (dir: string, name: string, patch: string, check?: string) => {
  const ran = spawnSync("sh", ["-c", startScript(dir, name)], { input: patch, encoding: "utf8", env: { ...process.env, START_CHECK: check ?? "" } });
  expect(ran.status, ran.stderr).toBe(0);
  return startOutcome(name, ran.stdout);
};

describe("--start-from", () => {
  it("takes <name>=<patch> pairs, reads each patch, and refuses anything else", () => {
    const read = (path: string) => `patch of ${path}`;
    expect(parseStartFrom(undefined, undefined, read)).toBeNull();
    expect(parseStartFrom("D=d.patch, E=e.patch", "make test", read)).toEqual({ results: [{ name: "D", patch: "patch of d.patch" }, { name: "E", patch: "patch of e.patch" }], check: "make test" });
    expect(() => parseStartFrom(undefined, "make test", read)).toThrow(/add --start-from/);
    for (const bad of ["D", "=x.patch", "D=x,D=y", "a b=x", "-D=x"]) expect(() => parseStartFrom(bad, undefined, read)).toThrow(/--start-from/);
    expect(() => parseStartFrom("D=x", " ", read)).toThrow(/needs a command/);
  });

  it("makes each result a branch and takes, in order, the files no earlier one took; a file more than one changed keeps the first's", async () => {
    const { dir, D, E } = await repo();
    const d = run(dir, "D", D), e = run(dir, "E", E);
    expect(d).toEqual({ name: "D", files: ["a.txt", "d.txt", "e.txt"], took: ["a.txt", "d.txt", "e.txt"], in: true, output: "" });
    expect(e).toEqual({ name: "E", files: ["a.txt", "b.txt"], took: ["b.txt"], in: true, output: "" });
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("a by D\n");
    expect(await readFile(join(dir, "b.txt"), "utf8")).toBe("b by E\n");
    expect(await readFile(join(dir, "d.txt"), "utf8")).toBe("new by D\n");
    expect(existsSync(join(dir, "e.txt"))).toBe(false);
    // Each result whole on its branch; the start's own commit and index untouched (nothing staged).
    expect(git(dir, "show", "E:a.txt")).toBe("a by E\n");
    expect(git(dir, "rev-parse", "refs/sharednet/start")).toBe(git(dir, "rev-parse", "HEAD"));
    expect(git(dir, "diff", "--cached", "--name-only")).toBe("");
  });

  it("leaves out of the tree a result whose files make the check fail, and keeps it as a branch", async () => {
    const { dir, D, E, C } = await repo();
    const check = "! grep -q BROKEN c.txt || { echo c.txt is broken; exit 1; }";
    run(dir, "D", D, check); run(dir, "E", E, check);
    const c = run(dir, "C", C, check);
    expect(c).toMatchObject({ name: "C", files: ["b.txt", "c.txt"], took: [], in: false });
    expect(c.output).toContain("c.txt is broken");
    expect(await readFile(join(dir, "c.txt"), "utf8")).toBe("c\n");
    expect(await readFile(join(dir, "b.txt"), "utf8")).toBe("b by E\n");
    expect(git(dir, "show", "C:c.txt")).toBe("BROKEN\n");
    const note = startNote([startOutcome("D", "file a.txt\nfile d.txt\nfile e.txt\ntook a.txt\n"), startOutcome("E", "file a.txt\nfile b.txt\ntook b.txt\n"), c], check);
    expect(note).toContain("in the order they finished: D, E, C (left out of the tree: with its files, `! grep -q BROKEN c.txt");
    expect(note).toContain("`git diff HEAD E -- <file>`");
    expect(note).toContain("2 files were changed by more than one; each holds the version of the first among them that is in the tree: a.txt, b.txt.");
  });

  it("is off by default: the opening and the run record as they were", () => {
    const input = { seat: { driver: "codex" as const, model: null, name: "a" }, seats: [{ driver: "codex" as const, model: null, name: "a" }, { driver: "codex" as const, model: null, name: "b" }], roomId: "rom_x", goal: "g", goalSequence: 1, until: ["after 10m"] };
    expect(openingPrompt({ ...input, start: null })).toBe(openingPrompt(input));
    expect(openingPrompt({ ...input, start: "Where the workspace starts: here." })).toContain("</goal>\n\nWhere the workspace starts: here.\n");
    const off: HarnessModules = { ...DEFAULT_MODULES, startFrom: null };
    expect(isDefaultModules(off)).toBe(true);
    expect(describeModules(off)).toEqual(describeModules(DEFAULT_MODULES));
    const on: HarnessModules = { ...DEFAULT_MODULES, startFrom: { results: [{ name: "D", patch: "" }], check: "make" } };
    expect(isDefaultModules(on)).toBe(false);
    expect(describeModules(on)).toMatchObject({ start: { from: ["D"], check: "make" } });
  });
});

describe("goal run --start-from", () => {
  it("puts the results in through the checks' container before anyone starts, writes start.json, and opens with where it starts", async () => {
    const { dir, D, E } = await repo();
    const out = await mkdtemp(join(tmpdir(), "sharednet-start-out-")); cleanup.push(out);
    const ROOM = "rom_AbCdEfGhIj", AT = "2026-10-05T12:00:00.000Z";
    const seats = parseAgents(["codex"]);
    const prompts: string[] = [], parked: Array<() => void> = [];
    const docker: DockerRunner = async (args, options = {}) => {
      const at = args.findIndex((arg) => arg.startsWith(containerName(ROOM)));
      const exec = args[0] === "exec" && at !== -1 ? args.slice(at + 1) : [];
      if (args[0] === "stop") for (const go of parked.splice(0)) go();
      if (args[at] === containerName(ROOM) && exec[0] === "sh") {
        const check = args.find((arg) => arg.startsWith("START_CHECK="));
        const ran = spawnSync("sh", ["-c", exec[2]!.replaceAll("'/workspace'", `'${dir}'`)], { input: options.input, encoding: "utf8", env: { ...process.env, START_CHECK: check?.slice(12) ?? "" } });
        return { code: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr };
      }
      if (exec[0] === "sharednet" && exec[1] === "join") return { code: 0, stdout: JSON.stringify({ member_id: "i_Seatcodex1" }), stderr: "" };
      if (exec.includes("codex")) {
        prompts.push(options.input ?? exec.at(-1)!);
        options.onLine?.(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }));
        return { code: 0, stdout: "", stderr: "" };
      }
      if (exec[0] === "sharednet" && exec[1] === "wait") { await new Promise<void>((resolve) => parked.push(resolve)); return { code: 137, stdout: "", stderr: "" }; }
      return { code: 0, stdout: "", stderr: "" };
    };
    const goal = { message_id: "msg_goal000001", sequence: 1, until: ["said /^DONE\\b/", "after 2h"], started_at: AT, ended_by: null };
    let said = false;
    const client = {
      async request(method: string, path: string, _token: string, body?: unknown) {
        if (method === "GET" && path === `/rooms/${ROOM}`) return { room: { id: ROOM, type: "board", state: "open", goal }, memberships: [] };
        if (method === "GET" && path.startsWith(`/rooms/${ROOM}/wait?`)) {
          await new Promise((resolve) => setTimeout(resolve, 1));
          return { items: !said && prompts.length ? [(said = true) && { sequence: 2, content: "DONE", sender: { member_id: "i_Seatcodex1", name: "codex-1" }, sender_instance_id: "i_Seatcodex1", created_at: AT }] : [] };
        }
        if (method === "POST" && path === `/rooms/${ROOM}/close`) return { room: { state: "closed", goal: { ...goal, ended_by: { ...(body as object), at: AT } } } };
        return {};
      },
    } as unknown as ApiClient;
    await runGoal(client, "sni_owner-seat", "snk_owner", {
      plan: { image: DEFAULT_IMAGE, agents: seats, workspace: dir, cli: { root: "/opt/cli", entry: "src/main.ts" }, codexAuth: { kind: "api-key" }, claudeAuth: null },
      roomId: ROOM, inviteToken: "rit_invite", goal: "Find and fix the bugs.", goalSequence: 1, until: goal.until, baseUrl: "http://127.0.0.1:3117", out, checkEveryMs: 60_000, quietChecks: true,
      loop: "wake", messageRouting: "mentions-only", modules: { ...DEFAULT_MODULES, startFrom: { results: [{ name: "D", patch: D }, { name: "E", patch: E }], check: "! grep -q 'by E' b.txt" } },
    }, { docker, now: () => new Date(AT), sleep: () => new Promise((resolve) => setImmediate(resolve)) });

    // E's one file of its own makes the check fail: E stays a branch, out of the tree.
    expect(await readFile(join(dir, "b.txt"), "utf8")).toBe("b\n");
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("a by D\n");
    expect(JSON.parse(await readFile(join(out, "start.json"), "utf8"))).toMatchObject([{ name: "D", in: true }, { name: "E", took: [], in: false }]);
    expect(prompts[0]).toContain("Where the workspace starts: not from the plain repository. The runner put earlier work on this same goal together, from these results, in the order they finished: D, E (left out of the tree: with its files, `! grep -q 'by E' b.txt` failed).");
    expect(prompts[0]).toContain("1 files were changed by more than one");
  });

  it("is a merge of two teams when it also takes up some seats of each: their own sessions, told where the workspace starts", async () => {
    const { dir, D, E } = await repo();
    const out = await mkdtemp(join(tmpdir(), "sharednet-start-out-")); cleanup.push(out);
    const ROOM = "rom_AbCdEfGhIj", AT = "2026-10-05T12:00:00.000Z";
    // Two finished teams' records: each kept its seats' homes, and in them their Codex sessions.
    const earlier = async (room: string, session: string, said: string) => {
      const record = await mkdtemp(join(tmpdir(), "sharednet-start-record-")); cleanup.push(record);
      await writeFile(join(record, "episode.json"), JSON.stringify({ room_id: room, agents: [{ name: "codex-1", driver: "codex", session_id: session }, { name: "codex-2", driver: "codex", session_id: null }] }));
      await writeFile(join(record, "room.ndjson"), `${JSON.stringify({ sequence: 2, content: said, sender: { name: "codex-1" }, created_at: AT })}\n`);
      await mkdir(join(record, "agents", "codex-1", "home", ".codex", "sessions"), { recursive: true });
      await writeFile(join(record, "agents", "codex-1", "home", ".codex", "sessions", `rollout-${session}.jsonl`), "{}\n");
      return record;
    };
    const [a, b] = [await earlier("rom_TeamDroom1", "session-d1", "fixed the index reader"), await earlier("rom_TeamEroom1", "session-e1", "fixed the url parser")];
    const seats = parseAgents(["codex", "codex"]);
    const source = joinRecords([{ source: await readResumeSource(a), seats: ["codex-1"] }, { source: await readResumeSource(b), seats: ["codex-1"] }], seats);
    const turns = new Map<string, Array<{ args: readonly string[]; input: string }>>(), copies: string[] = [], parked: Array<() => void> = [];
    const docker: DockerRunner = async (args, options = {}) => {
      const at = args.findIndex((arg) => arg.startsWith(containerName(ROOM)));
      const exec = args[0] === "exec" && at !== -1 ? args.slice(at + 1) : [];
      const name = seats.find((seat) => args[at] === containerName(ROOM, seat.name))?.name ?? "";
      if (args[0] === "stop") for (const go of parked.splice(0)) go();
      if (args[0] === "cp" && args[2]!.startsWith(containerName(ROOM))) copies.push(`${args[1]} ${args[2]}`);
      if (args[at] === containerName(ROOM) && exec[0] === "sh") {
        const ran = spawnSync("sh", ["-c", exec[2]!.replaceAll("'/workspace'", `'${dir}'`)], { input: options.input, encoding: "utf8" });
        return { code: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr };
      }
      if (exec[0] === "sharednet" && exec[1] === "join") return { code: 0, stdout: JSON.stringify({ member_id: `i_Seat${name.replace(/-/gu, "")}` }), stderr: "" };
      if (exec.includes("codex")) {
        turns.set(name, [...(turns.get(name) ?? []), { args: exec, input: options.input ?? "" }]);
        options.onLine?.(JSON.stringify({ type: "thread.started", thread_id: exec.includes("resume") ? exec.at(-2) : `thread-${name}` }));
        options.onLine?.(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }));
        return { code: 0, stdout: "", stderr: "" };
      }
      if (exec[0] === "sharednet" && exec[1] === "wait") { await new Promise<void>((resolve) => parked.push(resolve)); return { code: 137, stdout: "", stderr: "" }; }
      return { code: 0, stdout: "", stderr: "" };
    };
    const goal = { message_id: "msg_goal000001", sequence: 1, until: ["said /^DONE\\b/", "after 2h"], started_at: AT, ended_by: null };
    let said = false;
    const client = {
      async request(method: string, path: string, _token: string, body?: unknown) {
        if (method === "GET" && path === `/rooms/${ROOM}`) return { room: { id: ROOM, type: "board", state: "open", goal }, memberships: [] };
        if (method === "GET" && path.startsWith(`/rooms/${ROOM}/wait?`)) {
          await new Promise((resolve) => setTimeout(resolve, 1));
          return { items: !said && turns.size === 2 ? [(said = true) && { sequence: 2, content: "DONE", sender: { member_id: "i_Seatcodex1", name: "codex-1" }, sender_instance_id: "i_Seatcodex1", created_at: AT }] : [] };
        }
        if (method === "POST" && path === `/rooms/${ROOM}/close`) return { room: { state: "closed", goal: { ...goal, ended_by: { ...(body as object), at: AT } } } };
        return {};
      },
    } as unknown as ApiClient;
    await runGoal(client, "sni_owner-seat", "snk_owner", {
      plan: { image: DEFAULT_IMAGE, agents: seats, workspace: dir, cli: { root: "/opt/cli", entry: "src/main.ts" }, codexAuth: { kind: "api-key" }, claudeAuth: null },
      roomId: ROOM, inviteToken: "rit_invite", goal: "Find and fix the bugs.", goalSequence: 1, until: goal.until, baseUrl: "http://127.0.0.1:3117", out, checkEveryMs: 60_000, quietChecks: true,
      loop: "wake", messageRouting: "mentions-only", modules: { ...DEFAULT_MODULES, startFrom: { results: [{ name: "D", patch: D }, { name: "E", patch: E }], check: null } },
      resume: { source, earlierRooms: null },
    }, { docker, now: () => new Date(AT), sleep: () => new Promise((resolve) => setImmediate(resolve)) });

    // codex-1 is team D's codex-1 and codex-2 is team E's: each gets its own home, in the folder Codex filed its session under, and resumes it.
    expect(copies).toEqual([`${join(a, "agents", "codex-1", "home")}/. ${containerName(ROOM, "codex-1")}:/home/agents/codex-1`, `${join(b, "agents", "codex-1", "home")}/. ${containerName(ROOM, "codex-2")}:/home/agents/codex-1`]);
    for (const [seat, session] of [["codex-1", "session-d1"], ["codex-2", "session-e1"]] as const) {
      const first = turns.get(seat)![0]!;
      expect(first.args.slice(first.args.indexOf("exec"), first.args.indexOf("exec") + 2)).toEqual(["exec", "resume"]);
      expect(first.args.at(-2)).toBe(session);
      expect(first.input).toContain(`You are still ${seat}, and this is a new Goal for the same swarm.`);
      expect(first.input).toContain("</goal>\n\nWhere the workspace starts: not from the plain repository. The runner put earlier work on this same goal together, from these results, in the order they finished: D, E.");
    }
    // What was said in both teams' Rooms is in the workspace for them to search.
    const earlierRooms = await readFile(join(dir, "earlier-rooms", "earlier-room.md"), "utf8");
    expect([earlierRooms.includes("fixed the index reader"), earlierRooms.includes("fixed the url parser")]).toEqual([true, true]);
    expect(JSON.parse(await readFile(join(out, "episode.json"), "utf8")).resume.seats).toMatchObject({ "codex-1": { resumed: true, session_id: "session-d1" }, "codex-2": { resumed: true, session_id: "session-e1" } });
  });
});
