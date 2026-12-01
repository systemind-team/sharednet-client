// @vitest-environment node

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ApiClient } from "./api-client.ts";
import { DEFAULT_IMAGE, containerName, openingPrompt, parseAgents, restPrompt, runGoal, wakePrompt, type DockerRunner, type GoalRunInput } from "./goal-run.ts";

/**
 * `goal run --claims standing` (modules/standing.ts) is off unless asked for. The first block holds a run with the
 * flags of the SWE-sweep baseline (`--loop self --rest 2m --message-routing mentions-only --mention-gate --said-by all`)
 * to what it was before the option existed: every Docker call, every request, the log, the result and the record,
 * pinned on 0bef803. The second block covers the option itself.
 */

const ROOM = "rom_AbCdEfGhIj";
const OWNER_KEY = "snk_owner-key-never-in-a-container";
const INVITE = "rit_invite-token-travels-by-environment";
const AT = "2026-10-05T12:00:00.000Z";
const UNTIL = ["said /^DONE\\b/", "after 2h"];

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function temporary() {
  const directory = await mkdtemp(join(tmpdir(), "sharednet-goal-standing-"));
  cleanup.push(directory);
  return directory;
}

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const member = (name: string) => `i_Seat${name.replace(/[^a-z0-9]/g, "")}`;

/**
 * A whole baseline run, written down in an order that does not depend on timing: each seat takes its opening turn,
 * is handed one @all, takes a second turn and waits; then the Room hears codex-1 claim, say something else (which
 * withdraws it), codex-2 claim and codex-1 claim again, and ends on that.
 */
async function baselineTranscript(input: Partial<GoalRunInput>): Promise<string> {
  const out = await temporary();
  const workspace = await temporary();
  const seats = parseAgents(["codex:gpt-5.6-luna", "codex:gpt-5.6-luna"]);
  const parked = new Map<string, () => void>();
  const waits = new Map<string, number>();
  const turns = new Map<string, number>();
  const calls: Array<{ group: string; call: unknown }> = [];
  const docker: DockerRunner = async (args, options = {}) => {
    const container = args[0] === "exec" ? args.find((arg) => arg.startsWith(containerName(ROOM))) ?? "?" : "runner";
    calls.push({ group: container, call: { args, env: options.env ?? {}, ...(options.input === undefined ? {} : { input: options.input }) } });
    const at = args.findIndex((arg) => arg.startsWith(containerName(ROOM)));
    const command = args[0] === "exec" && at !== -1 ? args.slice(at + 1) : [];
    const name = seats.find((seat) => container === containerName(ROOM, seat.name))?.name ?? null;
    if (args[0] === "stop") for (const release of parked.values()) release();
    let lines: string[] = [];
    let stdout = "";
    let code = 0;
    if (command[0] === "sharednet" && command[1] === "join") stdout = JSON.stringify({ member_id: member(name!) });
    else if (command.includes("codex")) {
      const turn = (turns.get(name!) ?? 0) + 1;
      turns.set(name!, turn);
      lines = [
        JSON.stringify({ type: "thread.started", thread_id: `thread-${name}` }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1_000 * turn, cached_input_tokens: 800 * turn, output_tokens: 100 * turn } }),
      ];
    } else if (command[0] === "sharednet" && command[1] === "wait") {
      const count = (waits.get(name!) ?? 0) + 1;
      waits.set(name!, count);
      if (count === 1) stdout = JSON.stringify({ wake_id: `wk_${name}`, fired: ["message"], from: 1, through: 2, events: [], messages: [{ sequence: 2, content: "@all split it", sender: { member_id: "i_other", name: "someone" } }] });
      else {
        await new Promise<void>((resolve) => parked.set(name!, resolve));
        code = 137;
      }
    }
    for (const line of lines) options.onLine?.(line);
    return { code, stdout, stderr: "" };
  };

  const goal = { message_id: "msg_goal000001", sequence: 1, until: UNTIL, started_at: AT, ended_by: null };
  const requests: string[] = [];
  let said = false;
  const from = (sequence: number, name: string, content: string) => ({ sequence, content, sender: { member_id: member(name), name }, sender_instance_id: member(name), created_at: AT });
  const client = {
    async request(method: string, path: string, token: string, body?: unknown) {
      if (method !== "GET") requests.push(JSON.stringify([method, path, token, body ?? null]));
      if (method === "GET" && path === `/rooms/${ROOM}`) return { room: { id: ROOM, type: "board", state: "open", goal }, memberships: [] };
      if (method === "GET" && path.startsWith(`/rooms/${ROOM}/wait?`)) {
        await new Promise((resolve) => setTimeout(resolve, 2));
        if (said || parked.size < seats.length) return { items: [] };
        said = true;
        return { items: [from(3, "codex-1", "DONE: parser fixed"), from(4, "codex-1", "@codex-2 your lexer change looks fine"), from(5, "codex-2", "DONE: lexer"), from(6, "codex-1", "DONE again")] };
      }
      if (method === "POST" && path === `/rooms/${ROOM}/close`) return { room: { state: "closed", goal: { ...goal, ended_by: { ...(body as object), at: AT } } } };
      if (method === "POST" && path === `/rooms/${ROOM}/owner-messages`) return { message: {} };
      throw new Error(`unexpected ${method} ${path}`);
    },
  } as unknown as ApiClient;

  const logged: string[] = [];
  const result = await runGoal(
    client,
    "sni_owner-seat",
    OWNER_KEY,
    {
      plan: { image: DEFAULT_IMAGE, agents: seats, workspace, cli: { root: "/opt/cli", entry: "src/main.ts" }, codexAuth: { kind: "login", file: "/Users/someone/.codex/auth.json" }, claudeAuth: null },
      roomId: ROOM,
      inviteToken: INVITE,
      goal: "Find and fix the bugs.",
      goalSequence: 1,
      until: UNTIL,
      baseUrl: "http://127.0.0.1:3117",
      out,
      checkEveryMs: 60_000,
      quietChecks: false,
      codeProvenance: { clientCommit: "c".repeat(40), runnerCommit: "c".repeat(40), sourceWorktreeDirty: false, packageVersion: "0.1.17", packageManifestSha256: "1".repeat(64), entrySha256: "2".repeat(64), codeTreeSha256: "3".repeat(64) },
      ...input,
    },
    { docker, now: () => new Date(AT), sleep: async () => undefined, stderr: (line) => logged.push(line) },
  );

  const file = (name: string) => readFile(join(out, name), "utf8").catch(() => "(none)");
  const sorted = async (name: string) => (await file(name)).split("\n").filter(Boolean).sort().join("\n");
  const groups = [...new Set(calls.map((entry) => entry.group))].sort();
  const text = [
    ...groups.map((group) => `## docker ${group}\n${calls.filter((entry) => entry.group === group).map((entry) => JSON.stringify(entry.call)).join("\n")}`),
    `## requests\n${requests.join("\n")}`,
    `## log\n${logged.join("")}`,
    `## result\n${JSON.stringify(result)}`,
    `## episode.json\n${await file("episode.json")}`,
    `## wakes.ndjson\n${await sorted("wakes.ndjson")}`,
    `## routing.ndjson\n${await sorted("routing.ndjson")}`,
    `## claims.ndjson\n${await file("claims.ndjson")}`,
    `## room.ndjson\n${await file("room.ndjson")}`,
  ].join("\n\n");
  return text.split(out).join("<out>").split(workspace).join("<workspace>").replace(/"snapshots":\s*\d+/g, '"snapshots":"<n>"');
}

describe("goal run without --claims standing is what it was", () => {
  it.each([
    ["the SWE-sweep baseline flags", { loop: "self", restMs: 120_000, messageRouting: "mentions-only", mentionGate: true, saidBy: "all" }, "1e606358780034ea98a318392b221befbb7a4df6a5e695f85b499ca55ce08ae7"],
    ["--said-by all, woken only when spoken to", { saidBy: "all" }, "85e21c0ac3f73722a2d49b89cf31bbd1a6545d8781550893c13f3bd925326a09"],
  ] as const)("%s", async (_name, input, expected) => {
    const text = await baselineTranscript(input as Partial<GoalRunInput>);
    if (process.env.SHAREDNET_PRINT_PINS) console.log(`PIN ${_name}: ${sha(text)} (${text.length} chars)`);
    if (process.env.SHAREDNET_DUMP) console.log(text);
    expect(sha(text)).toBe(expected);
  });

  it("gives the same prompts", () => {
    const seats = parseAgents(["codex:gpt-5.6-luna", "codex:gpt-5.6-luna", "codex:gpt-6-astra"]);
    const prompts = [
      openingPrompt({ seat: seats[0]!, seats, roomId: ROOM, goal: "Find and fix the bugs.", goalSequence: 1, until: UNTIL, saidBy: "all", mentionGate: true, messageRouting: "mentions-only", loop: "self", restMs: 120_000 }),
      openingPrompt({ seat: seats[2]!, seats, roomId: ROOM, goal: "Find and fix the bugs.", goalSequence: 1, until: ["said DONE", "after 2h"], saidBy: "all" }),
      openingPrompt({ seat: seats[1]!, seats, roomId: ROOM, goal: "Find and fix the bugs.", goalSequence: 1, until: UNTIL, messageRouting: "mentions-only", loop: "self", restMs: 120_000 }),
      wakePrompt({ wake_id: "wk_1", fired: ["message"], messages: [{ sequence: 7, content: "@all I take the parser", sender: { name: "codex-2" } }], events: [], from: 6, through: 7 }),
      restPrompt({ wake_id: "wk_2", fired: ["after 120s"], messages: [], events: [], from: 7, through: 9 }, 2),
    ];
    if (process.env.SHAREDNET_PRINT_PINS) console.log(`PIN prompts: ${sha(JSON.stringify(prompts))}`);
    expect(sha(JSON.stringify(prompts))).toBe("280d62effdabf96dd6878498956e480644c0f681eec3a39e00283def8b6e7973");
  });
});
