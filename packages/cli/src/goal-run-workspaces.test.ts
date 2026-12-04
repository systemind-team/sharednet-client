// @vitest-environment node

import { execFile, execFileSync } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ApiClient } from "./api-client.ts";
import { DEFAULT_IMAGE, containerName, openingPrompt, parseAgents, runGoal, type DockerRunner } from "./goal-run.ts";
import { DEFAULT_MODULES } from "./modules/index.ts";
import { parseWorkspaces } from "./modules/workspaces.ts";

/** `--workspaces own` (modules/workspaces.ts) in a whole run: a fake Docker, whose checks' container runs its git on this machine. */

const ROOM = "rom_AbCdEfGhIj";
const AT = "2026-10-05T12:00:00.000Z";
const UNTIL = ["said /^DONE\\b/", "after 2h"];
const FLAGS = { loop: "self", restMs: 120_000, messageRouting: "mentions-only", mentionGate: true, saidBy: "all" } as const;
const member = (name: string) => `i_Seat${name.replace(/[^a-z0-9]/g, "")}`;
const line = (sequence: number, name: string, content: string) => ({ sequence, content, sender: { member_id: member(name), name }, sender_instance_id: member(name), created_at: AT });
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("goal run --workspaces own", () => {
  it("mounts each seat's own copy, merges each turn into the workspace, tells a seat alone of a conflict, and keeps every seat's last state", async () => {
    const out = await mkdtemp(join(tmpdir(), "sharednet-goal-workspaces-"));
    const workspace = await mkdtemp(join(tmpdir(), "sharednet-goal-workspaces-ws-"));
    cleanup.push(out, workspace, `${workspace}.seats`);
    git(workspace, "init", "-q", "-b", "main");
    await writeFile(join(workspace, "f.txt"), "one\ntwo\n");
    git(workspace, "add", "-A");
    git(workspace, "commit", "-q", "-m", "base");
    const seats = parseAgents(["codex:gpt-5.6-luna", "codex:gpt-5.6-luna"]);
    const parked: Array<() => void> = [];
    const calls: string[][] = [];
    const requests: string[] = [];
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    const docker: DockerRunner = async (args, options = {}) => {
      calls.push([...args]);
      const group = args[0] === "exec" ? args.find((arg) => arg.startsWith(containerName(ROOM))) ?? "?" : "runner";
      const name = seats.find((seat) => group === containerName(ROOM, seat.name))?.name ?? "";
      const command = args[0] === "exec" ? args.slice(args.indexOf(group) + 1) : [];
      if (args[0] === "stop") for (const go of parked.splice(0)) go();
      // The checks' container: its /workspace and /seats are the test's directories.
      if (group === containerName(ROOM) && command[0] === "sh") {
        const script = command[2]!.replaceAll("'/workspace'", `'${workspace}'`).replaceAll("'/seats/", `'${workspace}.seats/`);
        return new Promise((resolve) => execFile("sh", ["-c", script], (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr })));
      }
      if (command[1] === "join") return ok(JSON.stringify({ member_id: member(name) }));
      if (command.includes("codex")) {
        // Each seat's first turn changes the same line of the same file in its own copy.
        await writeFile(join(`${workspace}.seats`, name, "f.txt"), `one\ntwo by ${name}\n`);
        for (const event of [{ type: "thread.started", thread_id: `thread-${name}` }, { type: "turn.completed", usage: { input_tokens: 1_000, cached_input_tokens: 800, output_tokens: 100 } }]) options.onLine?.(JSON.stringify(event));
        return ok();
      }
      if (command[1] !== "wait") return ok();
      await new Promise<void>((resolve) => parked.push(resolve));
      return { code: 137, stdout: "", stderr: "" };
    };
    const goal = { message_id: "msg_goal000001", sequence: 1, until: UNTIL, started_at: AT, ended_by: null };
    let said = false;
    const client = {
      async request(method: string, path: string, token: string, body?: unknown) {
        if (method !== "GET") requests.push(JSON.stringify([method, path, token, body ?? null]));
        if (method === "GET" && path === `/rooms/${ROOM}`) return { room: { id: ROOM, type: "board", state: "open", goal }, memberships: [] };
        if (method === "POST" && path === `/rooms/${ROOM}/close`) return { room: { state: "closed", goal: { ...goal, ended_by: { ...(body as object), at: AT } } } };
        if (!path.startsWith(`/rooms/${ROOM}/wait?`)) return { message: {} };
        await new Promise((resolve) => setTimeout(resolve, 1));
        return { items: said || parked.length < 2 ? [] : (said = true) && [line(3, "codex-1", "DONE"), line(4, "codex-2", "DONE")] };
      },
    } as unknown as ApiClient;
    const modules = { ...DEFAULT_MODULES, workspaces: parseWorkspaces("own", undefined) };
    await runGoal(client, "sni_owner-seat", "snk_owner-key", {
      plan: { image: DEFAULT_IMAGE, agents: seats, workspace, cli: { root: "/opt/cli", entry: "src/main.ts" }, codexAuth: { kind: "login", file: "/Users/someone/.codex/auth.json" }, claudeAuth: null },
      roomId: ROOM, inviteToken: "rit_invite", goal: "Find and fix the bugs.", goalSequence: 1, until: UNTIL, baseUrl: "http://127.0.0.1:3117", out, checkEveryMs: 60_000, quietChecks: true, modules,
      codeProvenance: { clientCommit: "c".repeat(40), runnerCommit: "c".repeat(40), sourceWorktreeDirty: false, packageVersion: "0.1.17", packageManifestSha256: "1".repeat(64), entrySha256: "2".repeat(64), codeTreeSha256: "3".repeat(64) },
      ...FLAGS,
    }, { docker, now: () => new Date(AT), sleep: async () => undefined, snapshot: null, stderr: () => undefined });

    // Each seat's container mounts its own copy; the checks' container mounts the workspace and every copy.
    const runs = calls.filter((args) => args[0] === "run");
    expect(runs.find((args) => args.includes(containerName(ROOM, "codex-1")))).toContain(`${workspace}.seats/codex-1:/workspace`);
    expect(runs.find((args) => args.includes(containerName(ROOM)))).toEqual(expect.arrayContaining([`${workspace}:/workspace`, `${workspace}.seats:/seats`]));
    // One turn went in; the other conflicted, was undone, and was told to its seat alone, by name.
    const merges = (await readFile(join(out, "merges.ndjson"), "utf8")).split("\n").filter(Boolean).map((entry) => JSON.parse(entry) as { seat: string; turn: number; outcome: string });
    const first = merges.slice(0, 2).sort((a, b) => a.outcome.localeCompare(b.outcome));
    expect(first.map((merge) => merge.outcome)).toEqual(["conflict", "merged"]);
    const [loser, winner] = [first[0]!.seat, first[1]!.seat];
    expect(await readFile(join(workspace, "f.txt"), "utf8")).toBe(`one\ntwo by ${winner}\n`);
    const told = requests.filter((request) => request.includes("/owner-messages")).map((request) => (JSON.parse(request)[3] as { content: string; as: string }));
    expect(told).toHaveLength(1);
    expect(told[0]!.as).toBe("runner");
    expect(told[0]!.content).toMatch(new RegExp(`^@${loser} your turn 1 was not merged into the team's workspace: it conflicts with what is there in f\\.txt`, "u"));
    // At the end every seat's last turn is merged once more (the loser's still conflicts), the copies go, their last states stay.
    expect(merges.slice(2).map((merge) => [merge.seat, merge.outcome]).sort()).toEqual([[loser, "conflict"], [winner, "nothing"]].sort());
    expect(git(workspace, "show", `refs/seats/${loser}:f.txt`)).toBe(`one\ntwo by ${loser}\n`);
    await expect(access(join(`${workspace}.seats`, "codex-1"))).rejects.toThrow();
    // The checks' container is stopped last, after the final merges.
    const stops = calls.filter((args) => args[0] === "stop");
    expect(stops.at(-1)).toEqual(["stop", "--time", "5", containerName(ROOM)]);
    expect(stops[0]).not.toContain(containerName(ROOM));
    // The opening says where a seat's changes go.
    expect(openingPrompt({ seat: seats[0]!, seats, roomId: ROOM, goal: "g", goalSequence: 1, until: UNTIL, ...FLAGS, modules })).toContain("Your /workspace is your own copy of the team's.");
  }, 30_000);
});
