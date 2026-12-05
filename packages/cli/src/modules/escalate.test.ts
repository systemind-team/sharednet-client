// @vitest-environment node

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ApiClient } from "../api-client.ts";
import { taskMessage } from "../board-controls.ts";
import { DEFAULT_IMAGE, containerName, parseAgents, runGoal, type DockerRunner } from "../goal-run.ts";
import type { RoomLine } from "./runner-view.ts";
import { rendezvous, type BoardItem, type BoardState } from "./board-view.ts";
import { OVERDUE_MS, overdue, overdueLine, parseEscalate, weightedRendezvous } from "./escalate.ts";
import { DEFAULT_MODULES, describeModules, isDefaultModules, type HarnessModules } from "./index.ts";

/** `--escalate` (modules/escalate.ts): an item held OVERDUE_MS, not done, is named once to an idle agent that outweighs everyone on it. */

const MIN = 60_000, NOW = 100 * MIN;
const MODEL: Record<string, string> = { "codex-1": "astra", "codex-2": "astra", "codex-3": "luna", "codex-4": "luna" };
const weights = parseEscalate("astra=25")!;
const weight = (seat: string) => weights.get(MODEL[seat] ?? "") ?? 1;
const item = (over: Partial<BoardItem> = {}): BoardItem => ({ id: 7, title: "fix the index decoder", status: "held", holder: "codex-3", helpers: [], since: NOW - 30 * MIN, moved: NOW - MIN, files: [], others: [], note: null, ...over });
const board = (items: BoardItem[], busy: string[] = []): BoardState => ({
  at: NOW, items,
  seats: Object.keys(MODEL).map((name) => ({ name, member_id: null, working: busy.includes(name), items: items.filter((i) => i.status !== "done" && (i.holder === name || i.helpers.includes(name))).map((i) => i.id) })),
});

describe("--escalate", () => {
  it("takes <model>=<weight> pairs and refuses anything else", () => {
    expect(parseEscalate(undefined)).toBeNull();
    expect([...parseEscalate("gpt-6-astra=25, gpt-5.6-luna=1")!]).toEqual([["gpt-6-astra", 25], ["gpt-5.6-luna", 1]]);
    for (const bad of ["", "astra", "astra=0", "astra=-1", "astra=x", "a=1,,b=2"]) expect(() => parseEscalate(bad)).toThrow(/--escalate is/);
  });

  it("is the plain rendezvous with equal weights, and gives each name odds in proportion to its weight", () => {
    const names = ["codex-1", "codex-2", "codex-3"];
    for (let id = 1; id <= 200; id += 1) expect(weightedRendezvous(id, names.map((name) => ({ name, weight: 3 })))).toBe(rendezvous(id, names));
    let heavy = 0;
    for (let id = 1; id <= 2_000; id += 1) if (weightedRendezvous(id, [{ name: "codex-1", weight: 9 }, { name: "codex-3", weight: 1 }]) === "codex-1") heavy += 1;
    expect(heavy / 2_000).toBeGreaterThan(0.85);
    expect(heavy / 2_000).toBeLessThan(0.95);
    expect(weightedRendezvous(1, [])).toBeNull();
  });

  it("names an item held OVERDUE_MS and not done to one idle agent that outweighs everyone on it", () => {
    const due = overdue(board([item()]), weight, new Set());
    expect(due).toHaveLength(1);
    expect(["codex-1", "codex-2"]).toContain(due[0]!.to);
    expect(due[0]!.to).toBe(weightedRendezvous(7, [{ name: "codex-1", weight: 25 }, { name: "codex-2", weight: 25 }]));
    // Not yet overdue, done, open, or named before: nothing.
    expect(overdue(board([item({ since: NOW - OVERDUE_MS + 1 })]), weight, new Set())).toEqual([]);
    expect(overdue(board([item({ status: "done" })]), weight, new Set())).toEqual([]);
    expect(overdue(board([item({ status: "open", holder: null })]), weight, new Set())).toEqual([]);
    expect(overdue(board([item()]), weight, new Set([7]))).toEqual([]);
    // A stalled item is held too.
    expect(overdue(board([item({ status: "stalled" })]), weight, new Set())).toHaveLength(1);
  });

  it("names it only to an agent on no item, not working, and heavier than its holder and helpers", () => {
    // Both heavy agents busy: in a turn without an item, or on an item of their own.
    expect(overdue(board([item()], ["codex-1", "codex-2"]), weight, new Set())).toEqual([]);
    expect(overdue(board([item(), item({ id: 8, holder: "codex-1" }), item({ id: 9, holder: "codex-2", since: NOW })]), weight, new Set()).map((d) => d.item.id)).toEqual([]);
    // One heavy agent free: it is the one.
    expect(overdue(board([item()], ["codex-2"]), weight, new Set()).map((d) => d.to)).toEqual(["codex-1"]);
    // A heavy helper already on it: nobody outweighs everyone on it.
    expect(overdue(board([item({ helpers: ["codex-2"] })]), weight, new Set())).toEqual([]);
    // Equal weights everywhere (no model named): nobody outweighs anybody.
    expect(overdue(board([item()]), () => 1, new Set())).toEqual([]);
  });

  it("says what the item is, who is on it and for how long, and names the agent", () => {
    const line = overdueLine(item({ helpers: ["codex-4"] }), "codex-1", (seat) => `${seat} (${MODEL[seat]})`, NOW);
    expect(line.startsWith("@codex-1 T7 \"fix the index decoder\" has been held for 30 min by codex-3 (luna), codex-4 (luna)")).toBe(true);
    expect(line).toContain("`sharednet task claim 7`");
  });

  it("is off by default and leaves the run record as it was", () => {
    const off: HarnessModules = { ...DEFAULT_MODULES, escalate: null };
    expect(isDefaultModules(off)).toBe(true);
    expect(describeModules(off)).toEqual(describeModules(DEFAULT_MODULES));
    const on: HarnessModules = { ...DEFAULT_MODULES, escalate: weights };
    expect(isDefaultModules(on)).toBe(false);
    expect(describeModules(on)).toMatchObject({ activation: { escalate: { astra: 25 } } });
  });
});

const ROOM = "rom_AbCdEfGhIj", AT = "2026-10-05T12:00:00.000Z";
const member = (name: string) => `i_Seat${name.replace(/[^a-z0-9]/g, "")}`;
const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

/** A Luna seat claims an item and works on; an Astra seat is on nothing. Once the board has the item, the clock jumps 30 minutes. */
async function run(escalate: string | undefined) {
  const [out, workspace] = [await mkdtemp(join(tmpdir(), "sharednet-escalate-")), await mkdtemp(join(tmpdir(), "sharednet-escalate-ws-"))];
  cleanup.push(out, workspace);
  const seats = parseAgents(["codex:gpt-5.6-luna", "codex:gpt-6-astra"]);
  const lines: RoomLine[] = [], told: string[] = [], parked: Array<() => void> = [];
  const add = (name: string, content: string) => lines.push({ sequence: lines.length + 2, content, sender: { member_id: member(name), name }, sender_instance_id: member(name), created_at: AT });
  const docker: DockerRunner = async (args, options = {}) => {
    const name = seats.find((seat) => args.includes(containerName(ROOM, seat.name)))?.name ?? null;
    const at = args.findIndex((arg) => arg.startsWith(containerName(ROOM)));
    const exec = args[0] === "exec" && at !== -1 ? args.slice(at + 1) : [];
    if (args[0] === "stop") for (const go of parked.splice(0)) go();
    if (exec[0] === "sharednet" && exec[1] === "join") return { code: 0, stdout: JSON.stringify({ member_id: member(name!) }), stderr: "" };
    if (exec.includes("codex")) {
      options.onLine?.(JSON.stringify({ type: "thread.started", thread_id: `thread-${name}` }));
      if (name === "codex-1" && !lines.length) add("codex-1", taskMessage("claim", "Parser"));
      options.onLine?.(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } }));
      return { code: 0, stdout: "", stderr: "" };
    }
    if (exec[0] === "sharednet" && exec[1] === "wait") { await new Promise<void>((resolve) => parked.push(resolve)); return { code: 137, stdout: "", stderr: "" }; }
    return { code: 0, stdout: "", stderr: "" };
  };
  const goal = { message_id: "msg_goal000001", sequence: 1, until: ["said /^DONE\\b/", "after 2h"], started_at: AT, ended_by: null };
  const client = {
    async request(method: string, path: string, _token: string, body?: unknown) {
      if (method === "GET" && path === `/rooms/${ROOM}`) return { room: { id: ROOM, type: "board", state: "open", goal }, memberships: [] };
      if (method === "GET" && path.startsWith(`/rooms/${ROOM}/wait?`)) {
        const after = Number(/after=(\d+)/.exec(path)![1]);
        await new Promise((resolve) => setTimeout(resolve, 1));
        return { items: lines.filter((line) => line.sequence > after) };
      }
      if (method === "POST" && path === `/rooms/${ROOM}/owner-messages`) told.push((body as { content: string }).content);
      if (method === "POST" && path === `/rooms/${ROOM}/close`) return { room: { state: "closed", goal: { ...goal, ended_by: { ...(body as object), at: AT } } } };
      return {};
    },
  } as unknown as ApiClient;
  let tick = Date.parse(AT);
  const onBoard = async (text: string) => { while (!(await readFile(join(out, "live", "board.json"), "utf8").catch(() => "")).includes(text)) await new Promise((resolve) => setTimeout(resolve, 1)); };
  // Once the board has the item, half an hour passes; the run ends on a DONE a few board writes later, named or not.
  const ending = (async () => {
    await onBoard("Parser");
    tick += 30 * MIN;
    const then = tick;
    while (tick - then < 20_000) await new Promise((resolve) => setTimeout(resolve, 1));
    add("codex-1", "DONE");
  })();
  await runGoal(client, "sni_owner-seat", "snk_owner", {
    plan: { image: DEFAULT_IMAGE, agents: seats, workspace, cli: { root: "/opt/cli", entry: "src/main.ts" }, codexAuth: { kind: "api-key" }, claudeAuth: null },
    roomId: ROOM, inviteToken: "rit_invite", goal: "Find and fix the bugs.", goalSequence: 1, until: goal.until, baseUrl: "http://127.0.0.1:3117", out, checkEveryMs: 60_000, quietChecks: true,
    loop: "self", restMs: 120_000, messageRouting: "mentions-only", modules: { ...DEFAULT_MODULES, activityView: "own", taskBoard: "open", escalate: parseEscalate(escalate) },
  }, { docker, now: () => new Date((tick += 1_000)), sleep: () => new Promise((resolve) => setImmediate(resolve)) });
  await ending;
  const record = await readFile(join(out, "escalations.ndjson"), "utf8").catch(() => null);
  return { told, record };
}

describe("goal run --escalate", () => {
  it("names the Luna seat's overdue item once, to the Astra seat, and writes it down", async () => {
    const { told, record } = await run("gpt-6-astra=25");
    const named = told.filter((line) => line.startsWith("@codex-2 T1 "));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain("by codex-1 (gpt-5.6-luna)");
    expect(record!.trim().split("\n").map((line) => JSON.parse(line) as { item: number; to: string })).toMatchObject([{ item: 1, to: "codex-2" }]);
  });
  it("names nothing and writes nothing when it is off", async () => {
    const { told, record } = await run(undefined);
    expect(told.filter((line) => / T1 /u.test(line))).toEqual([]);
    expect(record).toBeNull();
  });
});
