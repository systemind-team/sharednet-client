// @vitest-environment node

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ApiClient } from "./api-client.ts";
import { checkMessage, taskMessage } from "./board-controls.ts";
import { DEFAULT_IMAGE, containerName, parseAgents, runGoal, type DockerRunner } from "./goal-run.ts";
import { DEFAULT_MODULES, describeModules, type HarnessModules } from "./modules/index.ts";
import { LIST_TREE } from "./modules/names-view.ts";
import type { RoomLine } from "./modules/runner-view.ts";
import { outweighs, parseWeights } from "./modules/weight.ts";

const ROOM = "rom_AbCdEfGhIj";
const AT = "2026-10-05T12:00:00.000Z";
const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function temporary() {
  const directory = await mkdtemp(join(tmpdir(), "sharednet-weight-"));
  cleanup.push(directory);
  return directory;
}
const member = (name: string) => `i_Seat${name.replace(/[^a-z0-9]/g, "")}`;
const write = (path: string) => JSON.stringify({ type: "item.completed", item: { type: "file_change", changes: [{ path, kind: "update" }] } });

describe("--weight", () => {
  it("reads <model>=<n> pairs, each model once, n above 0", () => {
    expect(parseWeights(undefined)).toBeUndefined();
    expect([...parseWeights("gpt-6-astra=2, gpt-5.6-luna=0.5")!]).toEqual([["gpt-6-astra", 2], ["gpt-5.6-luna", 0.5]]);
    for (const bad of ["", "gpt-a", "gpt-a=0", "gpt-a=-1", "gpt-a=x", "gpt-a=2,gpt-a=3", "=2"]) expect(() => parseWeights(bad)).toThrow(/--weight/);
  });

  it("weighs a model left out as 1, and puts no one above anyone when every weight is the same", () => {
    const weights = parseWeights("gpt-a=2");
    expect(outweighs(weights, { model: "gpt-a" }, { model: "gpt-b" })).toBe(true);
    expect(outweighs(weights, { model: "gpt-b" }, { model: "gpt-a" })).toBe(false);
    expect(outweighs(weights, { model: "gpt-a" }, { model: "gpt-a" })).toBe(false);
    expect(outweighs(weights, { model: null }, { model: "gpt-b" })).toBe(false);
    expect(outweighs(weights, undefined, { model: "gpt-b" })).toBe(false);
    expect(outweighs(undefined, { model: "gpt-a" }, { model: "gpt-b" })).toBe(false);
    expect(outweighs(parseWeights("gpt-a=2,gpt-b=2"), { model: "gpt-a" }, { model: "gpt-b" })).toBe(false);
  });

  it("is recorded with the roster, and a run without it records what it did before", () => {
    expect(describeModules({ ...DEFAULT_MODULES, roster: "models" }).team).toEqual({ roster: "models" });
    expect(describeModules({ ...DEFAULT_MODULES, roster: "models", weight: parseWeights("gpt-a=2") }).team).toEqual({ roster: "models", weight: { "gpt-a": 2 } });
    expect(describeModules(DEFAULT_MODULES)).not.toHaveProperty("team");
  });
});

/**
 * Two seats under the names view; codex-1 runs gpt-a, codex-2 gpt-b and claims src/. Each of codex-2's waits is scripted:
 *   1. codex-1's post about docs/readme.md (no name of codex-2's) and its note on docs (an act): nothing that wakes codex-2;
 *   2. codex-1's check on src/parser.ts (under codex-2's claim) and its post about docs/guide.md: codex-2's second turn, which
 *      ends in DONE, so its claim stands;
 *   3. while it stands, another post of codex-1's about docs/: nothing that wakes it;
 *   4. a post of codex-1's naming codex-2: its third turn. Then codex-1 is named, says DONE, and every claim stands.
 */
async function names(modules: HarnessModules) {
  const out = await temporary();
  const workspace = await temporary();
  const seats = parseAgents(["codex:gpt-a", "codex:gpt-b"]);
  const lines: RoomLine[] = [];
  const add = (name: string, content: string) => { lines.push({ sequence: lines.length + 2, content, sender: { member_id: member(name), name }, sender_instance_id: member(name), created_at: AT }); return lines.at(-1)!; };
  let seen = 1;
  const seenThrough = async (n: number) => { while (seen < n) await new Promise((resolve) => setTimeout(resolve, 1)); };
  const parked: Array<() => void> = [];
  let thirdTurnDone: () => void = () => {};
  const thirdTurn = new Promise<void>((resolve) => { thirdTurnDone = resolve; });
  const count = new Map<string, number>();
  const next = (key: string) => { const n = (count.get(key) ?? 0) + 1; count.set(key, n); return n; };
  const calls: Array<{ args: readonly string[]; input?: string }> = [];
  const wait = (messages: RoomLine[]) => ({ code: 0, stdout: JSON.stringify({ wake_id: `wk_${messages[0]!.sequence}`, fired: ["message"], from: messages[0]!.sequence, through: messages.at(-1)!.sequence, events: [], messages }), stderr: "" });
  const docker: DockerRunner = async (args, options = {}) => {
    calls.push({ args, ...(options.input === undefined ? {} : { input: options.input }) });
    const name = seats.find((seat) => args.includes(containerName(ROOM, seat.name)))?.name ?? null;
    const at = args.findIndex((arg) => arg.startsWith(containerName(ROOM)));
    const exec = args[0] === "exec" && at !== -1 ? args.slice(at + 1) : [];
    if (args[0] === "stop") for (const go of parked.splice(0)) go();
    if (exec.join(" ") === `sh -c ${LIST_TREE}`) return { code: 0, stdout: "src/parser.ts\nsrc/lexer.ts\ndocs/readme.md\ndocs/guide.md\n", stderr: "" };
    if (exec[0] === "sharednet" && exec[1] === "join") return { code: 0, stdout: JSON.stringify({ member_id: member(name!) }), stderr: "" };
    if (exec.includes("codex")) {
      const turn = next(`turn ${name}`);
      options.onLine?.(JSON.stringify({ type: "thread.started", thread_id: `thread-${name}` }));
      if (name === "codex-2" && turn === 1) add("codex-2", taskMessage("claim", "src"));
      if (name === "codex-1" && turn === 1) {
        await seenThrough(2);
        options.onLine?.(write("/workspace/src/parser.ts"));
        add("codex-1", "docs/readme.md has a typo");
        add("codex-1", taskMessage("note", "docs", "readme spelling"));
        add("codex-1", checkMessage("src/parser.ts", { command: "go test ./src/...", exit_code: 1, tail: "FAIL parser", snapshot: null, turn: 1 }));
        add("codex-1", "docs/guide.md is stale");
        await seenThrough(lines.length + 1);
      }
      if (name === "codex-1" && turn === 2) add("codex-1", "DONE: parser");
      if (name === "codex-2" && turn === 2) add("codex-2", "DONE: src");
      if (name === "codex-2" && turn === 3) {
        add("codex-2", "@codex-1 src/lexer.ts fixed");
        add("codex-2", "DONE: src");
        thirdTurnDone();
      }
      options.onLine?.(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } }));
      return { code: 0, stdout: "", stderr: "" };
    }
    if (exec[0] === "sharednet" && exec[1] === "wait") {
      const n = next(`wait ${name}`);
      if (name === "codex-2" && n <= 2) await seenThrough(6);
      if (name === "codex-2" && n === 1) return wait(lines.slice(1, 3));
      if (name === "codex-2" && n === 2) return wait(lines.slice(3, 5));
      if (name === "codex-2" && n === 3) {
        const said = add("codex-1", "docs/readme.md fixed upstream");
        await seenThrough(said.sequence);
        return wait([said]);
      }
      if (name === "codex-2" && n === 4) {
        const said = add("codex-1", "@codex-2 src/lexer.ts needs a look");
        await seenThrough(said.sequence);
        return wait([said]);
      }
      if (name === "codex-1" && n === 1) {
        await thirdTurn;
        const said = lines.find((line) => line.content.startsWith("@codex-1"))!;
        await seenThrough(said.sequence);
        return wait([said]);
      }
      await new Promise<void>((resolve) => parked.push(resolve));
      return { code: 137, stdout: "", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const goal = { message_id: "msg_goal000001", sequence: 1, until: ["said /^DONE\\b/", "after 2h"], started_at: AT, ended_by: null };
  const client = {
    async request(method: string, path: string) {
      if (method === "GET" && path === `/rooms/${ROOM}`) return { room: { id: ROOM, type: "board", state: "open", goal }, memberships: [] };
      if (method === "GET" && path.startsWith(`/rooms/${ROOM}/wait?`)) {
        const after = Number(/after=(\d+)/.exec(path)![1]);
        seen = Math.max(seen, after);
        await new Promise((resolve) => setTimeout(resolve, 1));
        return { items: lines.filter((line) => line.sequence > after) };
      }
      if (method === "POST" && path === `/rooms/${ROOM}/close`) return { room: { state: "closed", goal: { ...goal, ended_by: { at: AT } } } };
      return {};
    },
  } as unknown as ApiClient;
  let tick = Date.parse(AT);
  await runGoal(client, "sni_owner-seat", "snk_owner", {
    plan: { image: DEFAULT_IMAGE, agents: seats, workspace, cli: { root: "/opt/cli", entry: "src/main.ts" }, codexAuth: { kind: "api-key" }, claudeAuth: null },
    roomId: ROOM, inviteToken: "rit_invite", goal: "Find and fix the bugs.", goalSequence: 1, until: goal.until, baseUrl: "http://127.0.0.1:3117", out, checkEveryMs: 60_000, quietChecks: true,
    loop: "self", restMs: 120_000, messageRouting: "view", mentionGate: true, saidBy: "all", claims: "standing", modules,
  }, { docker, now: () => new Date((tick += 20)), sleep: () => new Promise((resolve) => setImmediate(resolve)) });
  const routing = (await readFile(join(out, "routing.ndjson"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  return {
    // Every prompt each seat was given, in its order (the seats run side by side; how long a rest lasts is the test clock's).
    prompts: Object.groupBy(calls.filter((call) => call.args.includes("codex")), (call) => call.args.find((arg) => arg.startsWith(containerName(ROOM)))!),
    turns: calls.filter((call) => call.args.includes(containerName(ROOM, "codex-2")) && call.args.includes("codex")).map((call) => call.input!),
    routing: routing.filter((line) => line.seat === "codex-2").map(({ at: _at, ...line }) => line),
  };
}

describe("goal run with --weight under the names view", () => {
  const plain: HarnessModules = { ...DEFAULT_MODULES, view: "names", roster: "models" };

  it("hands a lighter seat what a heavier one said with its next wake, in order, and wakes it for nothing of it", async () => {
    const run = await names({ ...plain, weight: parseWeights("gpt-a=2") });
    // Three turns, as without it: to open, for the check on its name, and when named. What codex-1 said elsewhere woke nothing.
    expect(run.turns).toHaveLength(3);
    expect(run.routing.map((line) => [line.delivered, line.heard ?? []])).toEqual([[[], [3]], [[5], [6]], [[], [8]], [[9], []]]);
    expect(run.routing[2]).toMatchObject({ claim_stands: true, model_wake: false });
    const second = run.turns[1]!;
    const order = ["docs/readme.md has a typo", "check on src/parser.ts", "docs/guide.md is stale"].map((text) => second.indexOf(text));
    expect(order.every((at, k) => at !== -1 && (k === 0 || at > order[k - 1]!))).toBe(true);
    // The note is an act: not weighed. What was handed is not counted as not handed.
    expect(second).not.toContain("readme spelling");
    expect(second).not.toContain("New elsewhere");
    // Said while codex-2's claim stood, handed when a post named it.
    const third = run.turns[2]!;
    expect(third.indexOf("docs/readme.md fixed upstream")).toBeGreaterThan(-1);
    expect(third.indexOf("docs/readme.md fixed upstream")).toBeLessThan(third.indexOf("@codex-2 src/lexer.ts needs a look"));
  });

  it("without it, or with every weight the same, a lighter seat is handed what it was before, and the run does all it did", async () => {
    const without = await names(plain);
    expect(without.turns).toHaveLength(3);
    expect(without.turns[1]).not.toMatch(/readme|guide/);
    expect(without.turns[1]).toContain("New elsewhere: 2 posts");
    expect(without.turns[2]).not.toContain("fixed upstream");
    expect(without.routing.some((line) => "heard" in line)).toBe(false);
    const same = await names({ ...plain, weight: parseWeights("gpt-a=2,gpt-b=2") });
    expect(same.prompts).toEqual(without.prompts);
    expect(same.routing).toEqual(without.routing);
  });
});
