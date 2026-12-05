// @vitest-environment node

import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ApiClient } from "./api-client.ts";
import { DEFAULT_IMAGE, containerName, parseAgents, runGoal, type DockerRunner } from "./goal-run.ts";
import { DEFAULT_MODULES } from "./modules/index.ts";
import { parseTopology } from "./modules/topology.ts";
import { parseWorkspaces } from "./modules/workspaces.ts";

/**
 * `--topology islands:2 --workspaces own --claims standing` in a whole run: a fake Docker whose checks' container runs its git
 * on this machine, and a fake Room in which what a seat says is seen once every seat waits.
 */

const ROOM = "rom_AbCdEfGhIj";
const AT = "2026-10-05T12:00:00.000Z";
const UNTIL = ["said /^DONE\\b/", "after 2h"];
const FLAGS = { loop: "self", restMs: 120_000, messageRouting: "mentions-only", mentionGate: true, saidBy: "all", claims: "standing" } as const;
const member = (name: string) => `i_Seat${name.replace(/[^a-z0-9]/g, "")}`;
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("goal run --topology islands:2 with own workspaces and standing claims", () => {
  it("keeps each island's work on its own main, and once all four stand makes them one island: merged, claims taken back, everyone named", async () => {
    const out = await mkdtemp(join(tmpdir(), "sharednet-goal-islands-"));
    const workspace = await mkdtemp(join(tmpdir(), "sharednet-goal-islands-ws-"));
    const seatsDir = `${workspace}.seats`;
    cleanup.push(out, workspace, seatsDir);
    git(workspace, "init", "-q", "-b", "main");
    await writeFile(join(workspace, "f.txt"), "one\ntwo\n");
    git(workspace, "add", "-A");
    git(workspace, "commit", "-q", "-m", "base");
    // Dealt by model: island 1 is codex-1 (Astra) and codex-3, island 2 codex-2 (Astra) and codex-4.
    const seats = parseAgents(["codex:gpt-6-astra", "codex:gpt-6-astra", "codex:gpt-5.6-luna", "codex:gpt-5.6-luna"]);
    type Line = { sequence: number; content: string; sender: { member_id?: string; name: string }; sender_instance_id?: string; created_at: string };
    const room: Line[] = [], pending: Line[] = [], cursor = new Map<string, number>(), turns = new Map<string, number>(), prompts = new Map<string, string[]>();
    let parked: Array<() => void> = [];
    let stopped = false;
    const post = (name: string | null, content: string) => {
      const line = { sequence: room.length + pending.length + 2, content, sender: name ? { member_id: member(name), name } : { name: "runner" }, ...(name ? { sender_instance_id: member(name) } : {}), created_at: AT };
      (name ? pending : room).push(line);
      if (!name) for (const go of parked.splice(0)) go();
    };
    const local = (script: string) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => execFile("sh", ["-c", script], (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr })));
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    const docker: DockerRunner = async (args, options = {}) => {
      const group = args[0] === "exec" ? args.find((arg) => arg.startsWith(containerName(ROOM))) ?? "?" : "runner";
      const name = seats.find((seat) => group === containerName(ROOM, seat.name))?.name ?? "";
      const command = args[0] === "exec" ? args.slice(args.indexOf(group) + 1) : [];
      if (args[0] === "stop") {
        stopped = true;
        for (const go of parked.splice(0)) go();
      }
      if (args[0] === "run" && args.includes("--rm") && args.includes("cp")) return local(`cp -a '${workspace}'/. '${seatsDir}/.base'/`);
      if (args[0] === "volume" && args[1] === "create") {
        const seat = args.at(-1)!.replace(`${containerName(ROOM)}-`, "").replace(/-workspace$/u, "");
        return local(`mkdir -p '${seatsDir}/sim/${seat}' && cp -a '${seatsDir}/.base'/. '${seatsDir}/sim/${seat}'/`);
      }
      if (args[0] === "run" && args.includes("--rm") && args.includes("find")) return local(`find '${seatsDir}' -mindepth 1 -delete`);
      if (group === containerName(ROOM) && command[0] === "sh") return local(command[2]!.replaceAll("'/workspace'", `'${workspace}'`).replaceAll("'/seats/", `'${seatsDir}/sim/`));
      if (command[1] === "join") return ok(JSON.stringify({ member_id: member(name) }));
      if (command.includes("codex")) {
        const n = (turns.get(name) ?? 0) + 1, copy = join(seatsDir, "sim", name);
        turns.set(name, n);
        prompts.set(name, [...(prompts.get(name) ?? []), options.input ?? ""]);
        // First turns: the Astra seats change the same line of f.txt, and everyone writes a file of its own.
        if (n === 1) {
          if (name === "codex-1" || name === "codex-2") await writeFile(join(copy, "f.txt"), `one\ntwo by ${name}\n`);
          await writeFile(join(copy, `${name}.txt`), `${name}\n`);
        }
        post(name, n === 1 ? "DONE: my part" : `DONE: seen ${(await readdir(copy)).filter((file) => file.endsWith(".txt")).sort().join(" ")}`);
        options.onLine?.(JSON.stringify({ type: "thread.started", thread_id: `thread-${name}` }));
        options.onLine?.(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1_000, cached_input_tokens: 800, output_tokens: 100 } }));
        return ok();
      }
      if (command[1] !== "wait") return ok();
      // A seat's wait: what the Room has said since its last, once there is something; what a seat says is seen once all four wait.
      for (;;) {
        if (stopped) return { code: 137, stdout: "", stderr: "" };
        const from = cursor.get(name) ?? 1, fresh = room.filter((line) => line.sequence > from);
        if (fresh.length) {
          cursor.set(name, fresh.at(-1)!.sequence);
          return ok(JSON.stringify({ wake_id: `wk_${name}_${from}`, fired: ["message"], from, through: fresh.at(-1)!.sequence, events: [], messages: fresh }));
        }
        await new Promise<void>((resolve) => {
          parked.push(resolve);
          if (parked.length === seats.length && pending.length) {
            room.push(...pending.splice(0));
            for (const go of parked.splice(0)) go();
          }
        });
      }
    };
    const goal = { message_id: "msg_goal000001", sequence: 1, until: UNTIL, started_at: AT, ended_by: null };
    const told: string[] = [];
    const client = {
      async request(method: string, path: string, _token: string, body?: unknown) {
        if (method === "GET" && path === `/rooms/${ROOM}`) return { room: { id: ROOM, type: "board", state: "open", goal }, memberships: [] };
        if (method === "POST" && path === `/rooms/${ROOM}/close`) return { room: { state: "closed", goal: { ...goal, ended_by: { ...(body as object), at: AT } } } };
        if (method === "POST" && path.endsWith("/owner-messages")) {
          told.push((body as { content: string }).content);
          post(null, (body as { content: string }).content);
          return { message: {} };
        }
        if (!path.startsWith(`/rooms/${ROOM}/wait?`)) return { message: {} };
        await new Promise((resolve) => setTimeout(resolve, 1));
        return { items: room.filter((line) => line.sequence > Number(/after=(\d+)/u.exec(path)![1])) };
      },
    } as unknown as ApiClient;
    let tick = Date.parse(AT);
    const modules = { ...DEFAULT_MODULES, workspaces: parseWorkspaces("own", undefined), topology: parseTopology("islands:2") };
    const result = await runGoal(client, "sni_owner-seat", "snk_owner-key", {
      plan: { image: DEFAULT_IMAGE, agents: seats, workspace, cli: { root: "/opt/cli", entry: "src/main.ts" }, codexAuth: { kind: "login", file: "/Users/someone/.codex/auth.json" }, claudeAuth: null },
      roomId: ROOM, inviteToken: "rit_invite", goal: "Find and fix the bugs.", goalSequence: 1, until: UNTIL, baseUrl: "http://127.0.0.1:3117", out, checkEveryMs: 60_000, quietChecks: true, modules,
      codeProvenance: { clientCommit: "c".repeat(40), runnerCommit: "c".repeat(40), sourceWorktreeDirty: false, packageVersion: "0.1.17", packageManifestSha256: "1".repeat(64), entrySha256: "2".repeat(64), codeTreeSha256: "3".repeat(64) },
      ...FLAGS,
    }, { docker, now: () => new Date((tick += 1_000)), sleep: async () => undefined, snapshot: null, stderr: () => undefined });

    // Each island merged its first turns into its own main: the Astra seats' f.txt changes did not conflict.
    const merges = (await readFile(join(out, "merges.ndjson"), "utf8")).split("\n").filter(Boolean).map((entry) => JSON.parse(entry) as { seat: string; turn: number; outcome: string });
    expect(merges.filter((merge) => merge.turn === 1 && merge.outcome === "merged").map((merge) => merge.seat).sort()).toEqual(["codex-1", "codex-2", "codex-3", "codex-4"]);
    // Once all four stood, the runner joined the islands: island 2's own files came in, f.txt kept island 1's version.
    const joins = (await readFile(join(out, "islands.ndjson"), "utf8")).split("\n").filter(Boolean).map((entry) => JSON.parse(entry));
    expect(joins).toHaveLength(1);
    expect(joins[0]).toMatchObject({ into: 1, from: 2, seats: ["codex-1", "codex-3", "codex-2", "codex-4"], outcome: "merged", taken: ["codex-2.txt", "codex-4.txt"], both: ["f.txt"] });
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/^@codex-1 @codex-3 @codex-2 @codex-4 islands 1 and 2 are one island now, island 1: every agent on both had a standing claim, so the runner took the claims back\. Island 2's main \([0-9a-f]{12}\) is merged into island 1's: 2 files \(codex-2\.txt, codex-4\.txt\) only island 2 changed came in; 1 file \(f\.txt\) both changed kept island 1's version\./u);
    // The claims were taken back, so the Room did not end on them: every seat had a second turn, handed the runner's line,
    // on the joined main, and the Room ended when all four stood again.
    for (const seat of seats) {
      expect(prompts.get(seat.name)).toHaveLength(2);
      expect(prompts.get(seat.name)![1]).toContain("islands 1 and 2 are one island now");
    }
    expect(room.filter((line) => line.content.startsWith("DONE: seen")).map((line) => line.content)).toEqual(Array(4).fill("DONE: seen codex-1.txt codex-2.txt codex-3.txt codex-4.txt f.txt"));
    expect(result.ended_by).toMatchObject({ trigger: "said /^DONE\\b/" });
    expect(result.ended_by?.detail).toMatch(/^all 4 agents: DONE: seen/u);
    // The workspace is the joined main.
    expect(await readFile(join(workspace, "f.txt"), "utf8")).toBe("one\ntwo by codex-1\n");
    expect(git(workspace, "ls-files").split("\n").filter(Boolean).sort()).toEqual(["codex-1.txt", "codex-2.txt", "codex-3.txt", "codex-4.txt", "f.txt"]);
    // The opening tells each seat its island, and nothing about [share].
    expect(prompts.get("codex-2")![0]).toContain("Yours is island 2, with codex-4.");
    expect(prompts.get("codex-2")![0]).toContain("Your island has its own main: your turns are merged into it, and you take in only your island's work.");
    expect(prompts.get("codex-2")![0]).toContain("Once every agent on two islands has a standing claim, the two become one island");
    expect(prompts.get("codex-2")![0]).not.toContain("[share]");
  }, 60_000);
});
