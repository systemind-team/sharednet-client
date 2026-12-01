// @vitest-environment node

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ApiClient } from "./api-client.ts";
import { goalWatch } from "./goal.ts";
import { DEFAULT_IMAGE, containerName, openingPrompt, parseAgents, restPrompt, runGoal, wakePrompt, type DockerRunner, type GoalRunInput } from "./goal-run.ts";
import { ClaimBoard, claimWord, isWithdrawal, namesSeat, parseClaims, restingWakePrompt, standingRule } from "./modules/standing.ts";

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

const DONE = (content: string) => /^DONE\b/.test(content);

describe("standing claims, piece by piece", () => {
  it("reads the option, the claim's word and a withdrawal", () => {
    expect(parseClaims(undefined)).toBeUndefined();
    expect(parseClaims("standing")).toBe("standing");
    expect(() => parseClaims("sticky")).toThrow(/--claims is standing/);
    expect(claimWord(UNTIL)).toBe("DONE");
    expect(claimWord(["said DONE", "after 2h"])).toBe("DONE");
    expect(claimWord(["said /^\\s*FINISHED\\s*$/"])).toBe("FINISHED");
    expect(claimWord(["said /done|finished/i"])).toBeNull();
    expect(claimWord(["after 2h"])).toBeNull();
    for (const line of ["NOT DONE yet: the lexer still fails", "not DONE", "  NOT  DONE"]) expect(isWithdrawal(line, DONE)).toBe(true);
    for (const line of ["DONE", "NOTHING DONE", "Not done", "I am NOT DONE", "NOT yet"]) expect(isWithdrawal(line, DONE)).toBe(false);
    // A phrase trigger matches anywhere, so "NOT DONE" is also a claim; the withdrawal is read first.
    expect(isWithdrawal("NOT DONE", (content) => content.includes("DONE"))).toBe(true);
  });

  it("names a seat only by its own name or member id", () => {
    const seat = { name: "codex-1", member_id: "i_Seatcodex1" };
    expect(namesSeat("@codex-1 can you look", seat)).toBe(true);
    expect(namesSeat("ask @i_Seatcodex1", seat)).toBe(true);
    expect(namesSeat("@codex-12 can you look", seat)).toBe(false);
    expect(namesSeat("@all the parser is done", seat)).toBe(false);
  });

  it("keeps a claim standing through other lines until NOT takes it back, and draws the roster", () => {
    const board = new ClaimBoard([{ name: "codex-1", member_id: "A" }, { name: "codex-2", member_id: "B" }, { name: "codex-3", member_id: "C" }], DONE);
    const line = (sequence: number, member: string, content: string) => ({ sequence, content, sender_instance_id: member });
    expect(board.see(line(2, "A", "DONE: parser fixed"))).toBe("claim");
    expect(board.see(line(3, "A", "@codex-2 your lexer change looks fine"))).toBeNull();
    expect(board.stands("codex-1")).toBe(true);
    expect(board.see(line(4, "B", "DONE"))).toBe("claim");
    expect(board.see(line(5, "B", "DONE again"))).toBe("claim");
    expect(board.version).toBe(2);
    expect(board.see(line(6, "A", "NOT DONE: one more test fails"))).toBe("withdraw");
    expect(board.see(line(7, "A", "NOT DONE, still"))).toBeNull();
    expect(board.see(line(8, "X", "DONE"))).toBeNull();
    expect([board.stands("codex-1"), board.count, board.version, board.allStand()]).toEqual([false, 1, 3, false]);
    board.see(line(9, "C", `DONE ${"x".repeat(100)}\nsecond line`));
    board.see(line(10, "A", "DONE"));
    expect(board.allStand()).toBe(true);
    expect(board.lastClaim).toEqual({ seat: "codex-1", sequence: 10, content: "DONE" });
    expect(board.roster("codex-2")).toBe([
      "Where the team stands now ([stands]: that agent's claim stands; then the start of the last thing each said in the Room):",
      "[stands] codex-1: #10 DONE",
      "[stands] codex-2 (you): #5 DONE again",
      `[stands] codex-3: #9 DONE ${"x".repeat(75)}…`,
    ].join("\n"));
    expect(new ClaimBoard([{ name: "codex-1", member_id: "A" }], DONE).roster("codex-1")).toContain("codex-1 (you): nothing said yet");
  });

  it("says in the opening how a claim stands, and leaves every other line of it as it was", () => {
    const seats = parseAgents(["codex:gpt-5.6-luna", "codex:gpt-5.6-luna"]);
    const base = { seat: seats[0]!, seats, roomId: ROOM, goal: "Find and fix the bugs.", goalSequence: 1, until: UNTIL, saidBy: "all" as const, mentionGate: true, messageRouting: "mentions-only" as const, loop: "self" as const, restMs: 120_000 };
    const before = openingPrompt(base).split("\n");
    const after = openingPrompt({ ...base, claims: "standing" }).split("\n");
    const changed = after.filter((line, index) => line !== before[index]);
    expect(after).toHaveLength(before.length);
    expect(changed).toEqual([standingRule({ imperative: "Begin a message with DONE", word: "DONE", seat: "codex-1", selfLoop: true })]);
    expect(changed[0]).toBe("Begin a message with DONE in the Room only when you believe the goal is met. Your claim then stands until you take it back with a message that begins with NOT DONE; nothing else you say takes it back. While it stands you rest: the end of your rest, @all and lines that name nobody no longer start your turns, and a line that names you (@codex-1) does. The Room ends when every agent's claim stands and no turn is running.");
  });

  it("tells a resting seat what named it, how much else was said, and that its claim stands", () => {
    const prompt = restingWakePrompt({ named: [{ sequence: 9, content: "@codex-1 does it cover nested ifs?", sender: { name: "codex-2" } }], others: 2, from: 4, through: 9, word: "DONE" });
    expect(prompt).toBe([
      "Your claim stands and you were resting. Since your last turn you were named in the Room (#5 to #9):",
      "#9 codex-2: @codex-1 does it cover nested ifs?",
      "",
      "2 other lines were said meanwhile and are not shown here: `sharednet read --after 4 --limit 50 --json` reads from there, `sharednet read --last 30 --json` the latest.",
      "",
      "Your claim still stands: after this turn you rest again, unless you take it back with NOT DONE.",
    ].join("\n"));
    expect(restingWakePrompt({ named: [], others: 0, from: 1, through: 2, word: null })).not.toContain("other line");
  });
});

describe("goal watch with standing claims", () => {
  const A = "i_Seatcodex1";
  const B = "i_Seatcodex2";
  function room(until: string[], pages: Array<Array<{ sequence: number; content: string; sender: string }>>) {
    const posts: unknown[] = [];
    const goal = { message_id: "msg_goal000001", sequence: 1, until, started_at: AT, ended_by: null };
    const client = {
      async request(method: string, path: string, _token: string, body?: unknown) {
        if (method === "GET" && path === `/rooms/${ROOM}`) return { room: { id: ROOM, state: "open", goal }, memberships: [] };
        if (method === "GET" && path.startsWith(`/rooms/${ROOM}/wait?`)) return { items: (pages.shift() ?? []).map((item) => ({ ...item, sender_instance_id: item.sender, sender: { member_id: item.sender, name: null } })) };
        if (method === "POST" && path === `/rooms/${ROOM}/owner-messages`) { posts.push(body); return { message: { sequence: 99, sender_instance_id: "i_Runner" } }; }
        if (method === "POST" && path === `/rooms/${ROOM}/close`) return { room: { state: "closed", goal: { ...goal, ended_by: { ...(body as object), at: AT } } } };
        throw new Error(`unexpected ${method} ${path}`);
      },
    } as unknown as ApiClient;
    return { client, posts };
  }
  const clock = () => { let now = Date.parse(AT); return () => new Date((now += 5_000)); };

  it("ends only when every claim stands and the turns have stopped; other lines do not take a claim back, NOT does", async () => {
    const out = await temporary();
    const { client } = room(UNTIL, [
      [{ sequence: 2, content: "DONE: parser", sender: A }],
      [{ sequence: 3, content: "@codex-2 your lexer change looks fine", sender: A }],
      [{ sequence: 4, content: "NOT DONE: nested ifs still fail", sender: A }],
      [{ sequence: 5, content: "DONE: lexer", sender: B }],
      [{ sequence: 6, content: "DONE: nested ifs too", sender: A }],
    ]);
    const board = new ClaimBoard([{ name: "codex-1", member_id: A }, { name: "codex-2", member_id: B }], DONE);
    let looks = 0;
    // A turn is still running for the first few looks after every claim stands.
    const quiet = () => board.allStand() && (looks += 1) > 3;
    const result = await goalWatch(client, "sni_member", "snk_owner", { roomId: ROOM, workspace: out, out, checkEveryMs: 60_000, quietChecks: true, claimsByAll: [A, B], standing: { board, quiet } }, { now: clock(), sleep: async () => undefined, snapshot: null });
    expect(result.ended_by).toMatchObject({ trigger: "said /^DONE\\b/", detail: "all 2 agents' claims stand: DONE: nested ifs too" });
    expect(looks).toBe(4);
    const claims = (await readFile(join(out, "claims.ndjson"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(claims.map((claim) => [claim.sequence, claim.seat, claim.claim, claim.withdrawn ?? false, claim.standing])).toEqual([[2, A, true, false, 1], [4, A, false, true, 0], [5, B, true, false, 1], [6, A, true, false, 2]]);
  });

  it("says a failing check once for a set of standing claims, to the seat that claimed last", async () => {
    const out = await temporary();
    const { client, posts } = room(["said DONE", "check make test", "after 1h"], [[{ sequence: 2, content: "DONE", sender: A }], [{ sequence: 3, content: "DONE", sender: B }], [], [], [], [{ sequence: 4, content: "NOT DONE", sender: B }], [{ sequence: 5, content: "DONE, fixed", sender: B }]]);
    const board = new ClaimBoard([{ name: "codex-1", member_id: A }, { name: "codex-2", member_id: B }], (content) => content.includes("DONE"));
    let runs = 0;
    const result = await goalWatch(client, "sni_member", "snk_owner", { roomId: ROOM, workspace: out, out, checkEveryMs: 3_600_000, quietChecks: false, feedbackToClaimant: true, claimsByAll: [A, B], standing: { board, quiet: () => true } }, {
      now: clock(), sleep: async () => undefined, snapshot: null,
      check: async () => ((runs += 1) <= 2 ? { exitCode: 1, output: "1 failing" } : { exitCode: 0, output: "all pass" }),
    });
    // One scheduled run at the start, one when every claim first stood, one after the claims changed.
    expect(runs).toBe(3);
    expect(posts).toEqual([{ content: "@codex-2 #3 says done, but `make test` still fails (exit 1):\n\n1 failing", as: "runner" }]);
    expect(result.ended_by).toMatchObject({ trigger: "check make test", detail: "all pass" });
  });
});

describe("goal run --claims standing", () => {
  it("rests a seat whose claim stands, wakes it only when named, keeps its claim when it answers, and ends once every claim stands and the turns stop", async () => {
    const out = await temporary();
    const workspace = await temporary();
    const seats = parseAgents(["codex:gpt-5.6-luna", "codex:gpt-5.6-luna"]);
    const line = (sequence: number, name: string, content: string) => ({ sequence, content, sender: { member_id: member(name), name }, sender_instance_id: member(name), created_at: AT });
    const L = {
      2: line(2, "codex-1", "DONE: parser fixed"),
      3: line(3, "codex-2", "@all I take the lexer"),
      4: line(4, "codex-2", "@codex-1 does the parser fix cover nested ifs?"),
      5: line(5, "codex-1", "yes, nested ifs are covered"),
      6: line(6, "codex-2", "DONE: lexer"),
    };
    const said: Array<(typeof L)[2]> = [];
    let seen = 1;
    const seenThrough = async (sequence: number) => { while (seen < sequence) await new Promise((resolve) => setTimeout(resolve, 1)); };
    const release = async (sequence: keyof typeof L) => { said.push(L[sequence]); await seenThrough(sequence); };
    const parked: Array<() => void> = [];
    const count = new Map<string, number>();
    const next = (key: string) => { const n = (count.get(key) ?? 0) + 1; count.set(key, n); return n; };
    const calls: Array<{ args: readonly string[]; input?: string }> = [];
    const docker: DockerRunner = async (args, options = {}) => {
      calls.push({ args, ...(options.input === undefined ? {} : { input: options.input }) });
      const name = seats.find((seat) => args.includes(containerName(ROOM, seat.name)))?.name ?? null;
      const at = args.findIndex((arg) => arg.startsWith(containerName(ROOM)));
      const command = args[0] === "exec" && at !== -1 ? args.slice(at + 1) : [];
      if (args[0] === "stop") for (const go of parked.splice(0)) go();
      if (command[0] === "sharednet" && command[1] === "join") return { code: 0, stdout: JSON.stringify({ member_id: member(name!) }), stderr: "" };
      if (command.includes("codex")) {
        const turn = next(`turn ${name}`);
        if (name === "codex-1" && turn === 1) await release(2);
        if (name === "codex-2" && turn === 1) { await seenThrough(2); await release(3); }
        if (name === "codex-2" && turn === 2) await release(4);
        if (name === "codex-1" && turn === 2) await release(5);
        if (name === "codex-2" && turn === 3) await release(6);
        for (const event of [{ type: "thread.started", thread_id: `thread-${name}` }, { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } }]) options.onLine?.(JSON.stringify(event));
        return { code: 0, stdout: "", stderr: "" };
      }
      if (command[0] === "sharednet" && command[1] === "wait") {
        const n = next(`wait ${name}`);
        const wake = (id: string, fired: string[], from: number, through: number, messages: unknown[]) => ({ code: 0, stdout: JSON.stringify({ wake_id: id, fired, from, through, events: [], messages }), stderr: "" });
        if (name === "codex-1" && n === 1) { await seenThrough(3); return wake("wk_c1_all", ["message"], 1, 3, [L[3]]); }
        if (name === "codex-1" && n === 2) { await seenThrough(4); return wake("wk_c1_named", ["message"], 3, 4, [L[4]]); }
        if (name === "codex-2" && n === 1) return wake("wk_c2_rest", ["after 118s"], 1, 3, [L[2]]);
        if (name === "codex-2" && n === 2) { await seenThrough(5); return wake("wk_c2_rest2", ["after 100s"], 4, 5, [L[5]]); }
        await new Promise<void>((resolve) => parked.push(resolve));
        return { code: 137, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const goal = { message_id: "msg_goal000001", sequence: 1, until: UNTIL, started_at: AT, ended_by: null };
    const client = {
      async request(method: string, path: string, _token: string, body?: unknown) {
        if (method === "GET" && path === `/rooms/${ROOM}`) return { room: { id: ROOM, type: "board", state: "open", goal }, memberships: [] };
        if (method === "GET" && path.startsWith(`/rooms/${ROOM}/wait?`)) {
          // The watcher asks for more only once it has read every line through `after`: only then has the board seen them.
          const after = Number(/after=(\d+)/.exec(path)![1]);
          seen = Math.max(seen, after);
          await new Promise((resolve) => setTimeout(resolve, 1));
          return { items: said.filter((item) => item.sequence > after) };
        }
        if (method === "POST" && path === `/rooms/${ROOM}/close`) return { room: { state: "closed", goal: { ...goal, ended_by: { ...(body as object), at: AT } } } };
        return {};
      },
    } as unknown as ApiClient;
    let tick = Date.parse(AT);
    const result = await runGoal(client, "sni_owner-seat", OWNER_KEY, {
      plan: { image: DEFAULT_IMAGE, agents: seats, workspace, cli: { root: "/opt/cli", entry: "src/main.ts" }, codexAuth: { kind: "api-key" }, claudeAuth: null },
      roomId: ROOM, inviteToken: INVITE, goal: "Find and fix the bugs.", goalSequence: 1, until: UNTIL, baseUrl: "http://127.0.0.1:3117", out, checkEveryMs: 60_000, quietChecks: true,
      loop: "self", restMs: 120_000, messageRouting: "mentions-only", mentionGate: true, saidBy: "all", claims: "standing",
    }, { docker, now: () => new Date((tick += 1_000)), sleep: async () => undefined });

    expect(result.ended_by).toMatchObject({ trigger: "said /^DONE\\b/", detail: "all 2 agents' claims stand: DONE: lexer" });
    const turns = (name: string) => calls.filter((call) => call.args.includes(containerName(ROOM, name)) && call.args.includes("codex")).map((call) => call.input!);
    const waits = (name: string) => calls.filter((call) => call.args.includes(containerName(ROOM, name)) && call.args.includes("wait")).map((call) => call.args.join(" "));
    // codex-1: its opening, then only the turn it was named into; the @all and its own rest woke it for nothing.
    expect(turns("codex-1")).toHaveLength(2);
    expect(turns("codex-1")[0]).toContain("Your claim then stands until you take it back with a message that begins with NOT DONE");
    expect(turns("codex-1")[0]).not.toContain("saying it again renews it");
    expect(turns("codex-1")[1]).toBe([
      "Your claim stands and you were resting. Since your last turn you were named in the Room (#2 to #4):",
      "#4 codex-2: @codex-1 does the parser fix cover nested ifs?",
      "",
      "1 other line was said meanwhile and is not shown here: `sharednet read --after 1 --limit 50 --json` reads from there, `sharednet read --last 30 --json` the latest.",
      "",
      "Your claim still stands: after this turn you rest again, unless you take it back with NOT DONE.",
      "",
      "Where the team stands now ([stands]: that agent's claim stands; then the start of the last thing each said in the Room):",
      "[stands] codex-1 (you): #2 DONE: parser fixed",
      "codex-2: #4 @codex-1 does the parser fix cover nested ifs?",
    ].join("\n"));
    for (const wait of waits("codex-1")) expect(wait).not.toContain("--on after");
    // codex-2 kept its own loop until it claimed; its wakes carry the roster too.
    expect(turns("codex-2")).toHaveLength(3);
    expect(turns("codex-2")[1]).toContain("Your rest is over.");
    expect(turns("codex-2")[1]).toContain("[stands] codex-1: #2 DONE: parser fixed\ncodex-2 (you): #3 @all I take the lexer");
    expect(waits("codex-2").slice(0, 2).every((wait) => wait.includes("--on after"))).toBe(true);
    expect(waits("codex-2").slice(2).some((wait) => wait.includes("--on after"))).toBe(false);
    // Both of codex-1's wakes were acknowledged: the one it rested through at once, the named one after its turn.
    for (const id of ["wk_c1_all", "wk_c1_named"]) expect(calls.some((call) => call.args.includes("ack") && call.args.includes(id))).toBe(true);

    const routing = (await readFile(join(out, "routing.ndjson"), "utf8")).trim().split("\n").map((entry) => JSON.parse(entry));
    expect(routing.find((entry) => entry.wake_id === "wk_c1_all")).toMatchObject({ seat: "codex-1", delivered: [], skipped: [3], model_wake: false, claim_stands: true });
    expect(routing.find((entry) => entry.wake_id === "wk_c1_named")).toMatchObject({ seat: "codex-1", delivered: [4], skipped: [], model_wake: true, claim_stands: true });
    const claims = (await readFile(join(out, "claims.ndjson"), "utf8")).trim().split("\n").map((entry) => JSON.parse(entry));
    expect(claims.map((claim) => [claim.sequence, claim.claim, claim.standing])).toEqual([[2, true, 1], [6, true, 2]]);
    const episode = JSON.parse(await readFile(join(out, "episode.json"), "utf8"));
    expect(episode).toMatchObject({ said_by: "all", claims: "standing", standing: { quiet_s: 15, held_wakes: { "codex-1": 1, "codex-2": 0 } } });
  });

  it("is refused without --said-by all, and where it would change a fixed treatment", async () => {
    const seats = parseAgents(["codex", "codex"]);
    const base = { plan: { image: DEFAULT_IMAGE, agents: seats, workspace: await temporary(), cli: { root: "/opt/cli", entry: "src/main.ts" }, codexAuth: null, claudeAuth: null }, roomId: ROOM, inviteToken: INVITE, goal: "g", goalSequence: 1, until: UNTIL, baseUrl: "https://www.sharednet.ai", out: await temporary(), checkEveryMs: 60_000, quietChecks: true };
    const calls: unknown[] = [];
    const docker: DockerRunner = async (args) => { calls.push(args); return { code: 0, stdout: "", stderr: "" }; };
    const run = (extra: object) => runGoal({} as ApiClient, "sni_owner-seat", OWNER_KEY, { ...base, ...extra } as GoalRunInput, { docker, now: () => new Date(AT) });
    await expect(run({ claims: "standing" })).rejects.toMatchObject({ code: "invalid_arguments", message: expect.stringContaining("it needs --said-by all") });
    await expect(run({ claims: "sticky", saidBy: "all" })).rejects.toMatchObject({ code: "invalid_arguments", message: "--claims is standing." });
    await expect(run({ claims: "standing", saidBy: "all", turnPolicy: "cooperative-v1" })).rejects.toMatchObject({ code: "invalid_arguments", message: expect.stringContaining("is for plain board Rooms") });
    expect(calls).toEqual([]);
  });
});
