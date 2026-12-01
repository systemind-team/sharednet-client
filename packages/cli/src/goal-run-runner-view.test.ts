// @vitest-environment node

import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ApiClient } from "./api-client.ts";
import { addTask, claimTask, projectTasks, taskMessage } from "./board-controls.ts";
import { DEFAULT_IMAGE, containerName, openingPrompt, parseAgents, runGoal, type DockerRunner } from "./goal-run.ts";
import { DEFAULT_MODULES, describeModules, isDefaultModules, seatEnvironment, type HarnessModules } from "./modules/index.ts";
import { RUNNER_VIEW_FILE, RoomLog, RunnerView, WORKSPACE_ALIASES, filesWritten, type RoomLine } from "./modules/runner-view.ts";
import { TASK_BOARD_HELP, parseActivityView, parseTaskBoard } from "./modules/state.ts";
import { parseRoster, seatLabel } from "./modules/team.ts";

/**
 * Three opt-in options: `--roster models` (team slot), `--activity-view=runner` (state slot, modules/runner-view.ts)
 * and `--task-board open` (state slot, board-controls.ts). Off, nothing changes: goal-run-unchanged.test.ts and the
 * pinned runs in goal-run-standing.test.ts still hold.
 */

const ROOM = "rom_AbCdEfGhIj";
const AT = "2026-10-05T12:00:00.000Z";
const MIN = 60_000;
const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function temporary() {
  const directory = await mkdtemp(join(tmpdir(), "sharednet-runner-view-"));
  cleanup.push(directory);
  return directory;
}
const member = (name: string) => `i_Seat${name.replace(/[^a-z0-9]/g, "")}`;
const line = (sequence: number, name: string, content: string, at = AT): RoomLine => ({ sequence, content, sender: { member_id: member(name), name }, sender_instance_id: member(name), created_at: at });
const codexWrite = (...paths: string[]) => JSON.stringify({ type: "item.completed", item: { type: "file_change", changes: paths.map((path) => ({ path, kind: "update" })) } });

describe("the options", () => {
  it("parse, and change nothing a run records while they are off", () => {
    expect([parseActivityView(undefined), parseActivityView(true), parseActivityView("tasks"), parseActivityView("runner")]).toEqual([false, true, true, "runner"]);
    expect(() => parseActivityView("all")).toThrow(/--activity-view/);
    expect([parseTaskBoard(undefined), parseTaskBoard("open")]).toEqual(["off", "open"]);
    expect(() => parseTaskBoard("gated")).toThrow(/--task-board/);
    expect([parseRoster(undefined), parseRoster("models")]).toEqual(["names", "models"]);
    expect(() => parseRoster("ranks")).toThrow(/--roster/);

    const off: HarnessModules = { ...DEFAULT_MODULES, roster: "names", taskBoard: "off" };
    expect(isDefaultModules(off)).toBe(true);
    expect(describeModules(off)).toEqual(describeModules(DEFAULT_MODULES));
    expect(seatEnvironment(off)).toEqual([]);
    const on: HarnessModules = { ...DEFAULT_MODULES, activityView: "runner", roster: "models", taskBoard: "open" };
    expect(isDefaultModules(on)).toBe(false);
    expect(describeModules(on)).toMatchObject({ team: { roster: "models" }, state: { task_judge: "off", activity_view: "runner", task_board: "open" } });
    expect(seatEnvironment(on)).toEqual(["-e", "SHAREDNET_TASK_BOARD=open"]);
  });

  it("name each seat with its model, and tell the opening what the board and the view are", () => {
    const seats = parseAgents(["codex:gpt-6-astra", "codex:gpt-5.6-luna", "codex"]);
    expect(seats.map((seat) => seatLabel(seat, "models"))).toEqual(["codex-1 (gpt-6-astra)", "codex-2 (gpt-5.6-luna)", "codex-3"]);
    expect(seatLabel(seats[0]!)).toBe("codex-1");
    const base = { seats, roomId: ROOM, goal: "Find and fix the bugs.", goalSequence: 1, until: ["said DONE", "after 2h"] };
    const plain = openingPrompt({ ...base, seat: seats[1]! });
    const opened = openingPrompt({ ...base, seat: seats[1]!, modules: { ...DEFAULT_MODULES, roster: "models", activityView: "runner", taskBoard: "open" } });
    expect(opened).toContain("You are codex-2 (gpt-5.6-luna), one of 3 agents working on one goal in SharedNet Room rom_AbCdEfGhIj. The others: codex-1 (gpt-6-astra), codex-3.");
    expect(opened).toContain(TASK_BOARD_HELP);
    expect(opened).toContain(RUNNER_VIEW_FILE);
    expect(opened.startsWith(plain.split("\n")[0]!)).toBe(false);
    // Everything else is as it was: the opening only gains the labels and the two module notes.
    expect(opened.replaceAll(" (gpt-5.6-luna)", "").replaceAll(" (gpt-6-astra)", "").split("\n").filter((text) => !plain.includes(text))).toHaveLength(TASK_BOARD_HELP.split("\n").length + 1);
  });
});

describe("the open task board", () => {
  const msg = (sequence: number, who: string, op: Parameters<typeof taskMessage>[0], title: string) => ({ sequence, content: taskMessage(op, title), sender: { member_id: who, name: who } });

  it("lists an item before anyone takes it, lets its holder give it back, and keeps first-come for everything else", () => {
    const tasks = projectTasks([
      msg(1, "A", "add", "Lexer"), msg(2, "B", "add", "lexer"), msg(3, "B", "claim", "LEXER"), msg(4, "C", "claim", "lexer"),
      msg(5, "C", "release", "lexer"), msg(6, "B", "release", "lexer"), msg(7, "C", "claim", "lexer"),
      msg(8, "A", "add", "Parser"), msg(9, "A", "done", "parser"),
      msg(10, "A", "claim", "Codegen"), msg(11, "B", "add", "codegen"),
    ]);
    expect(tasks.find((task) => task.key === "lexer")).toMatchObject({ title: "Lexer", owner: "C", status: "claimed", claim_sequence: 7 });
    // Nobody holds an open item, so nobody can finish it; listing a title someone already holds changes nothing.
    expect(tasks.find((task) => task.key === "parser")).toMatchObject({ owner: null, status: "open", claim_sequence: 8 });
    expect(tasks.find((task) => task.key === "codegen")).toMatchObject({ owner: "A", status: "claimed", claim_sequence: 10 });
  });

  it("refuses to list a title twice, and lets anyone claim what is listed", async () => {
    const messages: Array<ReturnType<typeof msg>> = [];
    const board = (who: string) => ({ list: async () => [...messages], post: async (content: string) => { const posted = { sequence: messages.length + 1, content, sender: { member_id: who, name: who } }; messages.push(posted); return posted; } });
    await expect(addTask(board("A"), "Lexer")).resolves.toMatchObject({ status: "open", owner: null });
    await expect(addTask(board("B"), "lexer")).rejects.toThrow(/already on the board \(open\)/);
    await expect(claimTask(board("B"), "B", "lexer")).resolves.toMatchObject({ status: "claimed", owner: "B" });
    await expect(claimTask(board("C"), "C", "Lexer")).rejects.toThrow(/already exists/);
    await expect(addTask(board("C"), "lexer")).rejects.toThrow(/held by B/);
  });
});

describe("what the runner saw", () => {
  it("reads the files a harness says it wrote, for Codex and Claude Code", () => {
    expect(filesWritten(codexWrite("/workspace/src/a.ts", "/repo/b.ts"))).toEqual(["src/a.ts", "/repo/b.ts"]);
    // An image may link its own name for the repository to the workspace: a write under either name is the same file.
    expect(filesWritten(codexWrite("/workspace/src/a.ts", "/repo/src/a.ts", "/repository/c.ts"), ["/workspace", "/repo"])).toEqual(["src/a.ts", "src/a.ts", "/repository/c.ts"]);
    const claude = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/workspace/x.py" } }, { type: "tool_use", name: "Read", input: { file_path: "/workspace/y.py" } }, { type: "text", text: "hi" }] } });
    expect(filesWritten(claude)).toEqual(["x.py"]);
    expect(filesWritten("not json")).toEqual([]);
    expect(filesWritten(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "cat > out.csv" } }))).toEqual([]);
  });

  const team = (n: number) => Array.from({ length: n }, (_, index) => ({ name: `codex-${index + 1}`, member_id: member(`codex-${index + 1}`), model: index === 0 ? "gpt-6-astra" : "gpt-5.6-luna" }));
  const viewOf = (n: number, clock: { now: number }) => new RunnerView(team(n), { now: () => clock.now, isClaim: (content) => /^DONE\b/.test(content), roster: "models" });

  it("shows every seat to a small team, and what looks wrong", () => {
    const clock = { now: Date.parse(AT) };
    const view = viewOf(4, clock);
    for (const seat of ["codex-1", "codex-2", "codex-3"]) view.turn(seat, true);
    view.harness("codex-1", codexWrite("/workspace/factors/value.py"));
    view.harness("codex-2", codexWrite("/workspace/factors/value.py"));
    view.room(line(2, "codex-3", taskMessage("claim", "momentum family")));
    view.room(line(3, "codex-1", taskMessage("add", "liquidity factors")));
    view.room(line(4, "codex-2", "DONE: value factor checked"));
    clock.now += 2 * MIN;
    view.harness("codex-2", codexWrite("/workspace/results/ic.csv"));
    view.turn("codex-2", false);
    // Files written by two seats show while the writes are recent.
    expect(view.digest("codex-1")).toContain("Files written by more than one agent in the last 10 min: factors/value.py (codex-1, codex-2)");
    clock.now += 16 * MIN;

    expect(view.digest("codex-2").split("\n")).toEqual([
      `What the runner saw the team do (tool calls and the Room, not what anyone said; the whole table is in ${RUNNER_VIEW_FILE}):`,
      "- codex-1 (gpt-6-astra): in a turn for 18 min; last wrote factors/value.py 18 min ago",
      "- codex-2 (gpt-5.6-luna) (you): this turn; last wrote results/ic.csv 16 min ago; claim stands; said #4 \"DONE: value factor checked\"",
      "- codex-3 (gpt-5.6-luna): in a turn for 18 min; has written no file; holds \"momentum family\"",
      "- codex-4 (gpt-5.6-luna): not started; has written no file",
      "Items on the board nobody holds: \"liquidity factors\"",
      "Items whose holder has written no file for 15 min or more: \"momentum family\" (codex-3, 18 min)",
      "No file written for 15 min or more, and no standing claim: codex-1 (18 min); codex-3 (18 min)",
      "Claim stands, but wrote a file since: codex-2 (results/ic.csv)",
      "Now: 2 in a turn, 2 not; 1 of 4 claims stand.",
    ]);
  });

  it("shows a large team only the reader's row, what looks wrong and a count; the file has everything", () => {
    const clock = { now: Date.parse(AT) };
    const view = viewOf(20, clock);
    for (const seat of team(20)) view.turn(seat.name, true);
    clock.now += 20 * MIN;
    const digest = view.digest("codex-7").split("\n");
    expect(digest.filter((text) => text.startsWith("- "))).toEqual(["- codex-7 (gpt-5.6-luna) (you): this turn; has written no file"]);
    expect(digest).toContain("No file written for 15 min or more, and no standing claim: codex-1 (20 min); codex-2 (20 min); codex-3 (20 min); codex-4 (20 min); codex-5 (20 min); codex-6 (20 min); and 14 more");
    expect(view.table().split("\n").filter((text) => text.startsWith("- "))).toHaveLength(20);
  });

  it("takes whose claim stands from the module that keeps it, and a claim stops standing on the seat's next line", () => {
    const clock = { now: Date.parse(AT) };
    const literal = viewOf(2, clock);
    literal.room(line(2, "codex-1", "DONE"));
    expect(literal.digest("codex-2")).toContain("1 of 2 claims stand");
    literal.room(line(3, "codex-1", "one more thing"));
    expect(literal.digest("codex-2")).toContain("0 of 2 claims stand");
    const kept = new RunnerView(team(2), { now: () => clock.now, isClaim: () => false, stands: (seat) => seat === "codex-2" });
    expect(kept.digest("codex-1")).toContain("- codex-2: not started; has written no file; claim stands");
  });

  it("follows the Room's log as the watcher appends it, across a half-written line and a restart", async () => {
    const path = join(await temporary(), "room.ndjson");
    const log = new RoomLog(path);
    expect(await log.read()).toEqual([]);
    await writeFile(path, `${JSON.stringify(line(1, "codex-1", "héllo"))}\n${JSON.stringify(line(2, "codex-2", "second")).slice(0, 20)}`);
    expect((await log.read()).map((entry) => entry.content)).toEqual(["héllo"]);
    await appendFile(path, `${JSON.stringify(line(2, "codex-2", "second")).slice(20)}\n`);
    expect((await log.read()).map((entry) => entry.sequence)).toEqual([2]);
    await writeFile(path, `${JSON.stringify(line(1, "codex-1", "again"))}\n`);
    expect((await log.read()).map((entry) => entry.content)).toEqual(["again"]);
  });
});

describe("goal run with the three options and --claims standing", () => {
  it("mounts the table, ends each wake with the runner's view (whose claim stands taken from --claims standing), and records the options", async () => {
    const out = await temporary();
    const workspace = await temporary();
    const seats = parseAgents(["codex:gpt-6-astra", "codex:gpt-5.6-luna"]);
    const L = { 2: line(2, "codex-1", "DONE: parser fixed"), 3: line(3, "codex-2", "DONE: lexer") };
    const said: RoomLine[] = [];
    let seen = 1;
    const seenThrough = async (sequence: number) => { while (seen < sequence) await new Promise((resolve) => setTimeout(resolve, 1)); };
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
      // The image links /repo to the workspace; codex-1 writes through that name.
      if (command.join(" ") === `sh -c ${WORKSPACE_ALIASES}`) return { code: 0, stdout: "/repo\n", stderr: "" };
      if (command.includes("codex")) {
        const turn = next(`turn ${name}`);
        options.onLine?.(JSON.stringify({ type: "thread.started", thread_id: `thread-${name}` }));
        if (name === "codex-1" && turn === 1) { options.onLine?.(codexWrite("/repo/src/parser.ts")); said.push(L[2]); await seenThrough(2); }
        if (name === "codex-2" && turn === 2) { said.push(L[3]); await seenThrough(3); }
        options.onLine?.(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } }));
        return { code: 0, stdout: "", stderr: "" };
      }
      if (command[0] === "sharednet" && command[1] === "wait") {
        if (name === "codex-2" && next(`wait ${name}`) === 1) { await seenThrough(2); return { code: 0, stdout: JSON.stringify({ wake_id: "wk_c2_rest", fired: ["after 118s"], from: 1, through: 2, events: [], messages: [L[2]] }), stderr: "" }; }
        await new Promise<void>((resolve) => parked.push(resolve));
        return { code: 137, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const goal = { message_id: "msg_goal000001", sequence: 1, until: ["said /^DONE\\b/", "after 2h"], started_at: AT, ended_by: null };
    const client = {
      async request(method: string, path: string, _token: string, body?: unknown) {
        if (method === "GET" && path === `/rooms/${ROOM}`) return { room: { id: ROOM, type: "board", state: "open", goal }, memberships: [] };
        if (method === "GET" && path.startsWith(`/rooms/${ROOM}/wait?`)) {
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
    const result = await runGoal(client, "sni_owner-seat", "snk_owner", {
      plan: { image: DEFAULT_IMAGE, agents: seats, workspace, cli: { root: "/opt/cli", entry: "src/main.ts" }, codexAuth: { kind: "api-key" }, claudeAuth: null },
      roomId: ROOM, inviteToken: "rit_invite", goal: "Find and fix the bugs.", goalSequence: 1, until: goal.until, baseUrl: "http://127.0.0.1:3117", out, checkEveryMs: 60_000, quietChecks: true,
      loop: "self", restMs: 120_000, messageRouting: "mentions-only", mentionGate: true, saidBy: "all", claims: "standing",
      modules: { ...DEFAULT_MODULES, activityView: "runner", roster: "models", taskBoard: "open" },
    }, { docker, now: () => new Date((tick += 1_000)), sleep: async () => undefined });

    expect(result.ended_by.detail).toMatch(/^all 2 agents.*: DONE: lexer$/);
    // Every seat container sees the table's directory, read-only, and its own `sharednet` knows the board is open.
    for (const seat of seats) {
      const run = calls.find((call) => call.args[0] === "run" && call.args.includes(containerName(ROOM, seat.name)))!;
      expect(run.args.join(" ")).toContain(`${join(out, "live")}:/run/sharednet:ro`);
    }
    expect(calls.some((call) => call.args.includes("SHAREDNET_TASK_BOARD=open"))).toBe(true);
    const turns = (name: string) => calls.filter((call) => call.args.includes(containerName(ROOM, name)) && call.args.includes("codex")).map((call) => call.input!);
    expect(turns("codex-2")[0]).toContain("The others: codex-1 (gpt-6-astra).");
    const wake = turns("codex-2")[1]!;
    expect(wake).toContain("Your rest is over.");
    // codex-1's turn may or may not have wound down when codex-2 is woken: both waited on the same line.
    expect(wake).toMatch(/- codex-1 \(gpt-6-astra\): (idle|in a turn for \d+ min); last wrote src\/parser\.ts \d+ min ago; claim stands; said #2 "DONE: parser fixed"/);
    expect(wake).toContain("- codex-2 (gpt-5.6-luna) (you): this turn; has written no file");
    expect(await readFile(join(out, "live", "activity.md"), "utf8")).toContain("- codex-1 (gpt-6-astra)");
    const episode = JSON.parse(await readFile(join(out, "episode.json"), "utf8"));
    expect(episode.modules).toMatchObject({ team: { roster: "models" }, state: { activity_view: "runner", task_board: "open" } });
  });
});
