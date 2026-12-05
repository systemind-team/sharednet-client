// @vitest-environment node

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ApiClient } from "./api-client.ts";
import { projectTasks, taskMessage, type BoardMessage } from "./board-controls.ts";
import { DEFAULT_IMAGE, containerName, parseAgents, roomRules, routeWake, runGoal, type DockerRunner, type WakeShape } from "./goal-run.ts";
import { DEFAULT_MODULES, seatEnvironment } from "./modules/index.ts";
import { BoardView, OWN_VIEW_HELP, OwnView, rendezvous, type BoardState } from "./modules/board-view.ts";
import { boardNews, itemTitle, overlapping } from "./modules/board-news.ts";
import { parseActivityView } from "./modules/state.ts";
import type { RoomLine } from "./modules/runner-view.ts";

/**
 * `--activity-view=board` (modules/board-view.ts, on `--task-board open`) and `--message-routing board`: the board as
 * the runner keeps it, the seat's side of it (modules/board-news.ts), and the `join` and `note` acts. Off, nothing
 * changes: goal-run-unchanged.test.ts and goal-run-runner-view.test.ts still hold.
 */

const ROOM = "rom_AbCdEfGhIj";
const AT = "2026-10-05T12:00:00.000Z";
const MIN = 60_000;
const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function temporary() {
  const directory = await mkdtemp(join(tmpdir(), "sharednet-board-view-"));
  cleanup.push(directory);
  return directory;
}
const member = (name: string) => `i_Seat${name.replace(/[^a-z0-9]/g, "")}`;
let sequence = 1;
const say = (name: string, content: string): RoomLine => ({ sequence: ++sequence, content, sender: { member_id: member(name), name }, sender_instance_id: member(name), created_at: AT });
const act = (name: string, op: "add" | "claim" | "release" | "done" | "join" | "note", title: string, text?: string) => say(name, taskMessage(op, title, text));
const write = (...paths: string[]) => JSON.stringify({ type: "item.completed", item: { type: "file_change", changes: paths.map((path) => ({ path, kind: "update" })) } });
const command = (text: string) => JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: text, aggregated_output: "", exit_code: 0 } });
const team = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `codex-${i + 1}`, member_id: member(`codex-${i + 1}`) }));
const board = (n: number, clock: { now: number }) => new BoardView(team(n), { now: () => clock.now, isClaim: (text) => /^DONE\b/.test(text), workspaces: ["/workspace", "/repo"] });

describe("join and note", () => {
  const message = (seq: number, who: string, op: "claim" | "release" | "done" | "join" | "note", title: string, text?: string): BoardMessage => ({ sequence: seq, content: taskMessage(op, title, text), sender: { member_id: who, name: who } });
  it("let anyone work on an item someone holds, its people say where it stands, and a helper leave by itself", () => {
    const tasks = projectTasks([
      message(2, "a", "claim", "Parser"), message(3, "b", "join", "Parser"), message(4, "b", "join", "Parser"), message(5, "a", "join", "Parser"),
      message(6, "b", "note", "Parser", "repro in tests/p.ts"), message(7, "c", "note", "Parser", "not mine to say"),
      message(8, "c", "join", "Lexer"),
    ]);
    expect(tasks).toEqual([expect.objectContaining({ title: "Parser", owner: "a", helpers: ["b"], helper_names: ["b"], note: { text: "repro in tests/p.ts", sequence: 6, by: "b" } })]);
    const after = projectTasks([message(2, "a", "claim", "Parser"), message(3, "b", "join", "Parser"), message(4, "b", "release", "Parser")]);
    expect(after[0]).toMatchObject({ owner: "a", status: "claimed" });
    expect(after[0]!.helpers).toBeUndefined();
    // Given back by its holder, an item is nobody's: its helpers leave with it, and do not come back under the next holder.
    const passed = projectTasks([message(2, "a", "claim", "Parser"), message(3, "b", "join", "Parser"), message(4, "a", "release", "Parser"), message(5, "c", "claim", "Parser")]);
    expect(passed[0]).toMatchObject({ owner: "c", status: "claimed" });
    expect(passed[0]!.helpers).toBeUndefined();
    expect(() => taskMessage("note", "Parser", " ")).toThrow(/note/);
  });
});

describe("the board view", () => {
  it("puts a seat's writes on the item it works on, counts its moves, and calls it stalled when nothing moves", () => {
    const clock = { now: Date.parse(AT) };
    const view = board(3, clock);
    view.turn("codex-1", true);
    view.room(act("codex-1", "claim", "Fix the parser in src/parser.ts"));
    view.harness("codex-1", write("/repo/src/parser.ts", "/tmp/probe.ts"));
    expect(view.json().items).toEqual([expect.objectContaining({ id: 1, status: "held", holder: "codex-1", files: [{ path: "src/parser.ts", seat: "codex-1", at: clock.now }] })]);
    expect(view.working("codex-1")).toBe(true);
    clock.now += 14 * MIN;
    view.harness("codex-1", command("npm test"));   // a long build is a move
    clock.now += 14 * MIN;
    expect(view.json().items[0]!.status).toBe("held");
    clock.now += 2 * MIN;
    expect(view.json().items[0]!.status).toBe("stalled");
    view.digest("codex-2");
    view.room(act("codex-1", "note", "Fix the parser in src/parser.ts", "bisecting"));
    expect(view.json().items[0]).toMatchObject({ status: "held", note: { text: "bisecting", by: "codex-1" } });
    expect(view.digest("codex-2")).toContain("Changed since your last turn: T1 moving again (codex-1)");
    view.room(act("codex-1", "done", "Fix the parser in src/parser.ts"));
    expect(view.working("codex-1")).toBe(true);   // still in its turn
    view.turn("codex-1", false);
    expect(view.working("codex-1")).toBe(false);
  });

  it("knows who works without an item and who writes another's files, and digests the board first, with what changed", () => {
    const clock = { now: Date.parse(AT) };
    const view = board(4, clock);
    for (const seat of ["codex-1", "codex-2", "codex-3", "codex-4"]) view.turn(seat, true);
    view.room(act("codex-1", "claim", "Parser"));
    view.harness("codex-1", write("/workspace/src/parser.ts"));
    expect(view.digest("codex-2")).toContain("- T1 \"Parser\": held by codex-1, for 0 min, last moved 0 min ago; files src/parser.ts");
    view.harness("codex-2", write("/repo/src/parser.ts"));   // no item: working all the same, and on codex-1's file
    expect(view.working("codex-2")).toBe(true);
    expect(view.holds("codex-2")).toBe(false);   // what keeps a standing claim from resting is an item, not a write
    view.room(act("codex-3", "add", "Lexer"));
    const digest = view.digest("codex-1");
    expect(digest.split("\n").slice(0, 3)).toEqual([
      "The board (from every agent's tool calls and the task acts, not from what anyone said; the whole board is /run/sharednet/board.md):",
      "Now: 1 items held (0 stalled), 1 nobody holds, 0 done; 4 agents working, 0 free.",   // every seat is in a turn
      "You hold T1 \"Parser\": for 0 min, last moved 0 min ago; files src/parser.ts",
    ]);
    expect(digest).toContain("Also writing your files: codex-2 (T1 src/parser.ts, 0 min ago)");
    expect(digest).toContain("Nobody holds: T2 \"Lexer\" (0 min)");
    expect(digest).toContain("Writing without an item: codex-2 (src/parser.ts)");
    view.room(act("codex-4", "claim", "Lexer"));
    view.room(act("codex-2", "join", "Parser"));
    expect(view.digest("codex-1")).toContain("Changed since your last turn: T1 helpers now codex-2; T2 now held by codex-4");
    expect(view.table()).toContain("- codex-2: working on T1");
  });

  it("hands a seat the posts about its items and counts the others by item", () => {
    const clock = { now: Date.parse(AT) };
    const view = board(4, clock);
    for (const seat of ["codex-1", "codex-2", "codex-3", "codex-4"]) { view.turn(seat, true); view.turn(seat, false); }
    view.room(act("codex-1", "claim", "Parser"));
    view.harness("codex-1", write("/workspace/src/parser.ts"));
    view.room(act("codex-2", "claim", "Lexer"));
    const post = (name: string, content: string) => ({ content, sender: { member_id: member(name), name } });
    expect(view.concerns("codex-1", post("codex-3", "T1 is still red"))).toBe(true);
    expect(view.concerns("codex-1", post("codex-3", "src/parser.ts:12 breaks"))).toBe(true);
    expect(view.concerns("codex-1", post("codex-3", "T11 and #1 are other things"))).toBe(false);
    expect(view.concerns("codex-1", post("codex-3", "src/parser.tsx and lib/src/parser.ts are other files"))).toBe(false);
    expect(view.concerns("codex-1", post("codex-3", "(src/parser.ts.) and src/parser.ts:12"))).toBe(true);
    expect(view.concerns("codex-2", post("codex-3", "T1 is still red"))).toBe(false);
    view.room(act("codex-3", "join", "Parser"));
    view.room(act("codex-4", "join", "Parser"));
    expect(view.concerns("codex-1", post("codex-3", "anything at all"))).toBe(true);
    // A helper hears the holder; what reaches the holder does not also reach every other helper.
    expect(view.concerns("codex-3", post("codex-1", "anything at all"))).toBe(true);
    expect(view.concerns("codex-3", post("codex-4", "T1 checked again"))).toBe(false);
    expect(view.concerns("codex-3", post("codex-2", "src/parser.ts:12 breaks"))).toBe(false);
    view.room(act("codex-4", "release", "Parser"));
    expect(view.digest("codex-4", [post("codex-3", "T1 is red"), post("codex-1", "@all lexer next"), post("codex-2", "T2: done soon")]))
      .toContain("Posts not handed to you: 3 (T1: 1, no item: 1, T2: 1); `sharednet read` shows them.\n- codex-1 to all: \"@all lexer next\"");
  });
});

describe("the seat's side", () => {
  const state: BoardState = {
    at: 1_000,
    items: [
      { id: 1, title: "Fix the parser in src/parser.ts", status: "held", holder: "codex-1", helpers: [], since: 0, moved: 900, files: [{ path: "src/parser.ts", seat: "codex-1", at: 900 }, { path: "src/lex/token.ts", seat: "codex-1", at: 800 }], others: [], note: null },
      { id: 2, title: "Docs", status: "open", holder: null, helpers: [], since: 0, moved: 0, files: [], others: [], note: null },
    ],
    seats: [{ name: "codex-1", member_id: "i_A", working: true, items: [1] }, { name: "codex-2", member_id: "i_B", working: false, items: [] }],
  };
  it("names items by number, and tells a new title who is on the files it names", () => {
    expect([itemTitle(state, "2"), itemTitle(state, "T1"), itemTitle(state, "t1"), itemTitle(state, "9"), itemTitle(null, "2")]).toEqual(["Docs", state.items[0]!.title, state.items[0]!.title, "9", "2"]);
    expect(overlapping(state, "Audit src/lex/ for bugs", "codex-2")).toEqual([{ item: "T1", title: state.items[0]!.title, holder: "codex-1", helpers: [], files: ["src/lex/token.ts"], words: ["src"] }]);
    expect(overlapping(state, "Check parser.ts limits", "codex-2")).toHaveLength(1);
    expect(overlapping(state, "Audit the lexer", "codex-2")).toEqual([]);
    expect(overlapping(state, "Audit src/lex/ for bugs", "codex-1")).toEqual([]);
    // Without a path: the words few titles share say what an item is about; words in most titles say nothing.
    const many: BoardState = { ...state, items: Array.from({ length: 20 }, (_, i) => ({ ...state.items[1]!, id: i + 1, holder: `codex-${i + 3}`, status: "held" as const,
      title: i === 4 ? "Audit the config package for repository bugs" : `Audit the ${["lexer", "parser", "vm", "codegen", "stdlib"][i % 5]} ${i} for repository bugs` })) };
    expect(overlapping(many, "Inspect config parsing for repository bugs", "codex-1").map((hit) => [hit.item, hit.words])).toEqual([["T5", ["config"]]]);
  });

  it("ends a command with what changed on the seat's items since it last looked", () => {
    const first = boardNews(state, "codex-1", null);
    expect(first.news).toEqual([]);
    const later: BoardState = { ...state, at: 2_000, items: [{ ...state.items[0]!, status: "stalled", helpers: ["codex-3"], others: [{ path: "src/parser.ts", seat: "codex-2", at: 1_500 }] }, state.items[1]!] };
    expect(boardNews(later, "codex-1", first.seen).news).toEqual(["codex-2 wrote src/parser.ts, a file of your T1", "codex-3 joined your T1", "your T1 is stalled: nothing written, run or noted for 15 min"]);
    // The writer hears it too, first: the file it wrote is another item's.
    const codex2 = boardNews(state, "codex-2", null);
    expect(boardNews(later, "codex-2", codex2.seen).news).toEqual(["you wrote src/parser.ts, a file of T1 \"Fix the parser in src/parser.ts\" (codex-1 holds it, 1 helping)"]);
  });
});

describe("open items and free seats", () => {
  it("counts the open items no free seat in a turn is on, a woken seat at once", () => {
    const clock = { now: Date.parse(AT) };
    const view = board(4, clock);
    view.room(act("codex-1", "add", "Parser"));
    view.room(act("codex-1", "add", "Lexer"));
    expect(view.wanted()).toBe(2);
    view.turn("codex-1", true);
    view.room(act("codex-1", "claim", "Parser"));
    expect(view.wanted()).toBe(1);   // codex-1 is in a turn but holds Parser: not looking
    view.turn("codex-2", true);
    expect(view.wanted()).toBe(0);   // codex-2 is in a turn with nothing: Lexer has someone who may take it
    view.wakes("codex-3");
    expect(view.wanted()).toBe(-1);
    view.turn("codex-3", true);
    view.turn("codex-3", false);
    view.turn("codex-2", false);
    expect(view.wanted()).toBe(1);
  });
});

describe("--message-routing board", () => {
  const seats = team(3);
  const wake: WakeShape = { wake_id: "wk", fired: ["message"], from: 1, through: 5, events: [], messages: [
    { sequence: 2, content: "@codex-2 look at this", sender: { name: "codex-1" } },
    { sequence: 3, content: "@all the build is red", sender: { name: "codex-1" } },
    { sequence: 4, content: "T1 is red again", sender: { name: "codex-3" } },
    { sequence: 5, content: "nothing for anyone", sender: { name: "codex-3" } },
  ] };
  it("hands a seat what names it and what concerns its items; @all and the rest wait on the board", () => {
    const concerns = (message: WakeShape["messages"][number]) => message.content.includes("T1");
    expect(routeWake(wake, { name: "codex-2" }, seats, "board", concerns).messages.map((m) => m.sequence)).toEqual([2, 4]);
    expect(routeWake(wake, { name: "codex-3" }, seats, "board").messages).toEqual([]);
    expect(routeWake(wake, { name: "codex-3" }, seats, "mentions-only").messages.map((m) => m.sequence)).toEqual([3]);
    // The runner's own @all lines (a probe) are machinery, and reach everyone.
    const probe: WakeShape = { ...wake, messages: [{ sequence: 6, content: "@all [probe] 2 minutes have passed.", sender: { name: "runner" } }] };
    expect(routeWake(probe, { name: "codex-3" }, seats, "board").messages.map((m) => m.sequence)).toEqual([6]);
    expect(roomRules({ seat: parseAgents(["codex"])[0]!, seats: parseAgents(["codex", "codex"]), messageRouting: "board" })[0]).toContain("by number (T12)");
    expect(parseActivityView("board")).toBe("board");
    expect(seatEnvironment({ ...DEFAULT_MODULES, activityView: "board", taskBoard: "open" })).toEqual(["-e", "SHAREDNET_TASK_BOARD=open", "-e", "SHAREDNET_ACTIVITY_VIEW=board"]);
  });
});

describe("--message-routing view", () => {
  const post = (name: string, content: string) => ({ content, sender: { member_id: member(name), name } });
  it("hands a seat, unnamed, what touches what it does: its items, the people on them, and whoever writes its files", () => {
    const clock = { now: Date.parse(AT) };
    const view = new OwnView(team(5), { now: () => clock.now, isClaim: (text) => /^DONE\b/.test(text), workspaces: ["/workspace"] });
    for (const seat of ["codex-1", "codex-2", "codex-3", "codex-4", "codex-5"]) { view.turn(seat, true); view.turn(seat, false); }
    view.room(act("codex-1", "claim", "Parser"));
    view.harness("codex-1", write("/workspace/src/parser.ts"));
    view.room(act("codex-2", "claim", "Parser"));
    // codex-3 holds a differently named item at the same place; codex-4 writes there with no item at all.
    view.room(act("codex-3", "claim", "Tokens"));
    view.harness("codex-3", write("/workspace/src/parser.ts"));
    view.harness("codex-4", write("/workspace/src/parser.ts", "/tmp/scratch.ts"));
    view.harness("codex-5", write("/workspace/src/lexer.ts", "/tmp/scratch.ts"));
    expect(view.touches("codex-1", post("codex-5", "T1 is still red"))).toBe(true);
    expect(view.touches("codex-1", post("codex-5", "src/parser.ts:12 breaks"))).toBe(true);
    expect(view.touches("codex-1", post("codex-2", "anything at all"))).toBe(true);
    expect(view.touches("codex-2", post("codex-1", "anything at all"))).toBe(true);
    expect(view.touches("codex-1", post("codex-3", "anything at all"))).toBe(true);
    expect(view.touches("codex-3", post("codex-4", "anything at all"))).toBe(true);
    expect(view.touches("codex-4", post("codex-1", "anything at all"))).toBe(true);
    // Nothing shared: another file, a scratch path outside the workspace, or the sender itself.
    expect(view.touches("codex-5", post("codex-4", "anything at all"))).toBe(false);
    expect(view.touches("codex-1", post("codex-5", "T11 or the lexer"))).toBe(false);
    expect(view.touches("codex-1", post("codex-1", "T1 is red"))).toBe(false);
    // A shared file stops counting once neither wrote it for ten minutes.
    clock.now += 11 * 60_000;
    expect(view.touches("codex-3", post("codex-4", "anything at all"))).toBe(false);
    expect(view.touches("codex-1", post("codex-2", "anything at all"))).toBe(true);
  });

  it("with own copies, ties no one by the files they write: a write is the writer's own until its turn merges", () => {
    const view = new OwnView(team(4), { now: () => Date.parse(AT), isClaim: (text) => /^DONE\b/.test(text), workspaces: ["/workspace"], ownCopies: true });
    for (const seat of ["codex-1", "codex-2", "codex-3", "codex-4"]) { view.turn(seat, true); view.turn(seat, false); }
    view.room(act("codex-1", "claim", "Parser"));
    view.harness("codex-1", write("/workspace/src/parser.ts"));
    view.room(act("codex-2", "claim", "Parser"));
    view.harness("codex-3", write("/workspace/src/parser.ts"));
    view.harness("codex-4", write("/workspace/src/parser.ts"));
    // The item still ties: its number, its files, the people on it.
    expect(view.touches("codex-1", post("codex-2", "anything at all"))).toBe(true);
    expect(view.touches("codex-1", post("codex-3", "src/parser.ts:12 breaks"))).toBe(true);
    expect(view.touches("codex-1", post("codex-4", "T1 is red"))).toBe(true);
    // Writing the same file in two copies does not.
    expect(view.touches("codex-1", post("codex-3", "anything at all"))).toBe(false);
    expect(view.touches("codex-3", post("codex-4", "anything at all"))).toBe(false);
    expect(view.touches("codex-4", post("codex-1", "anything at all"))).toBe(false);
  });

  it("hands a seat what names it and what touches it; an agent's @all as any other post, the runner's lines to whom they name", () => {
    const seats = team(3);
    const wake: WakeShape = { wake_id: "wk", fired: ["message"], from: 1, through: 5, events: [], messages: [
      { sequence: 2, content: "@codex-2 look at this", sender: { name: "codex-1" } },
      { sequence: 3, content: "@all the build is red", sender: { name: "codex-1" } },
      { sequence: 4, content: "T1 is red again", sender: { name: "codex-3" } },
      { sequence: 5, content: "nothing for anyone", sender: { name: "codex-3" } },
    ] };
    const touches = (message: WakeShape["messages"][number]) => message.content.includes("T1");
    expect(routeWake(wake, { name: "codex-2" }, seats, "view", touches).messages.map((m) => m.sequence)).toEqual([2, 4]);
    expect(routeWake(wake, { name: "codex-3" }, seats, "view").messages).toEqual([]);
    expect(routeWake(wake, { name: "codex-3" }, seats, "view", (message) => message.content.includes("build")).messages.map((m) => m.sequence)).toEqual([3]);
    const probe: WakeShape = { ...wake, messages: [{ sequence: 6, content: "@all [probe] 2 minutes have passed.", sender: { name: "runner" } }] };
    expect(routeWake(probe, { name: "codex-3" }, seats, "view").messages.map((m) => m.sequence)).toEqual([6]);
    // A runner line told to one seat reaches that seat alone, though it names a file the others are on.
    const told: WakeShape = { ...wake, messages: [{ sequence: 7, content: "@codex-1 your turn 3 was not merged into the team's workspace: it conflicts with what is there in src/parser.ts", sender: { name: "runner" } }] };
    const onParser = (message: WakeShape["messages"][number]) => message.content.includes("src/parser.ts");
    expect(routeWake(told, { name: "codex-1" }, seats, "view", onParser).messages.map((m) => m.sequence)).toEqual([7]);
    expect(routeWake(told, { name: "codex-2" }, seats, "view", onParser).messages).toEqual([]);
    expect(routeWake(told, { name: "codex-2" }, seats, "board", onParser).messages).toEqual([]);
    expect(roomRules({ seat: parseAgents(["codex"])[0]!, seats: parseAgents(["codex", "codex"]), messageRouting: "view" })[0]).toContain("Nobody else is woken, @all included");
  });
});

describe("goal run with the board view and board routing", () => {
  it("writes the board for every seat, starts a wake with it, and counts what it did not hand over", async () => {
    const out = await temporary();
    const workspace = await temporary();
    const seats = parseAgents(["codex", "codex"]);
    const lines: RoomLine[] = [];
    const add = (name: string, content: string) => { const line: RoomLine = { sequence: lines.length + 2, content, sender: { member_id: member(name), name }, sender_instance_id: member(name), created_at: AT }; lines.push(line); return line; };
    let seen = 1;
    const seenThrough = async (n: number) => { while (seen < n) await new Promise((resolve) => setTimeout(resolve, 1)); };
    const parked: Array<() => void> = [];
    const count = new Map<string, number>();
    const next = (key: string) => { const n = (count.get(key) ?? 0) + 1; count.set(key, n); return n; };
    const calls: Array<{ args: readonly string[]; input?: string }> = [];
    const docker: DockerRunner = async (args, options = {}) => {
      calls.push({ args, ...(options.input === undefined ? {} : { input: options.input }) });
      const name = seats.find((seat) => args.includes(containerName(ROOM, seat.name)))?.name ?? null;
      const at = args.findIndex((arg) => arg.startsWith(containerName(ROOM)));
      const exec = args[0] === "exec" && at !== -1 ? args.slice(at + 1) : [];
      if (args[0] === "stop") for (const go of parked.splice(0)) go();
      if (exec[0] === "sharednet" && exec[1] === "join") return { code: 0, stdout: JSON.stringify({ member_id: member(name!) }), stderr: "" };
      if (exec.includes("codex")) {
        const turn = next(`turn ${name}`);
        options.onLine?.(JSON.stringify({ type: "thread.started", thread_id: `thread-${name}` }));
        if (name === "codex-1" && turn === 1) {
          add("codex-1", taskMessage("claim", "Fix the parser"));
          add("codex-1", taskMessage("add", "Lexer"));   // open: what codex-2's rest ends for
          await seenThrough(lines.length + 1);
          options.onLine?.(write("/workspace/src/parser.ts"));
          add("codex-1", "@all parser half done");
          add("codex-1", "DONE: parser");
          await seenThrough(lines.length + 1);
        }
        // The last claim: once every claim stands the watcher waits for turns to end, so this turn does not wait for it.
        if (name === "codex-2" && turn === 2) add("codex-2", "DONE: lexer");
        options.onLine?.(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } }));
        return { code: 0, stdout: "", stderr: "" };
      }
      if (exec[0] === "sharednet" && exec[1] === "wait") {
        if (name === "codex-2" && next(`wait ${name}`) === 1) {
          await seenThrough(5);
          return { code: 0, stdout: JSON.stringify({ wake_id: "wk_c2", fired: ["after 118s"], from: 1, through: 5, events: [], messages: lines.slice(0, 4) }), stderr: "" };
        }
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
          return { items: lines.filter((line) => line.sequence > after) };
        }
        if (method === "POST" && path === `/rooms/${ROOM}/close`) return { room: { state: "closed", goal: { ...goal, ended_by: { ...(body as object), at: AT } } } };
        return {};
      },
    } as unknown as ApiClient;
    let tick = Date.parse(AT);
    await runGoal(client, "sni_owner-seat", "snk_owner", {
      plan: { image: DEFAULT_IMAGE, agents: seats, workspace, cli: { root: "/opt/cli", entry: "src/main.ts" }, codexAuth: { kind: "api-key" }, claudeAuth: null },
      roomId: ROOM, inviteToken: "rit_invite", goal: "Find and fix the bugs.", goalSequence: 1, until: goal.until, baseUrl: "http://127.0.0.1:3117", out, checkEveryMs: 60_000, quietChecks: true,
      loop: "self", restMs: 120_000, messageRouting: "board", mentionGate: true, saidBy: "all", claims: "standing",
      modules: { ...DEFAULT_MODULES, activityView: "board", taskBoard: "open" },
    // A sleep that yields: the board's writer loops every few seconds, and an instant sleep would spin it against the rest.
    }, { docker, now: () => new Date((tick += 1_000)), sleep: () => new Promise((resolve) => setImmediate(resolve)) });

    expect(calls.some((call) => call.args.includes("SHAREDNET_ACTIVITY_VIEW=board"))).toBe(true);
    const turns = calls.filter((call) => call.args.includes(containerName(ROOM, "codex-2")) && call.args.includes("codex")).map((call) => call.input!);
    expect(turns[0]).toContain("Items have numbers, such as T12");
    const wake = turns[1]!;
    expect(wake.startsWith("The board (from every agent's tool calls")).toBe(true);
    // The test's clock moves a second a call, so the item may already count as stalled.
    expect(wake).toMatch(/T1 "Fix the parser": held by codex-1, for \d+ min, last moved \d+ min ago( \(stalled\))?; files src\/parser\.ts/);
    // Neither @all nor codex-1's own DONE concerns an item of codex-2's: counted, not handed over.
    expect(wake).toContain("Posts not handed to you: 2 (no item: 2)");
    expect(wake).toContain("- codex-1 to all: \"@all parser half done\"");
    expect(wake.indexOf("The board")).toBeLessThan(wake.indexOf("Your rest is over."));
    const written = JSON.parse(await readFile(join(out, "live", "board.json"), "utf8")) as BoardState;
    expect(written.items).toEqual([expect.objectContaining({ id: 1, title: "Fix the parser", holder: "codex-1", files: [expect.objectContaining({ path: "src/parser.ts" })] }), expect.objectContaining({ id: 2, title: "Lexer", holder: null })]);
    expect(await readFile(join(out, "live", "board.md"), "utf8")).toContain("T1 \"Fix the parser\"");
  });

  it("wakes one free seat for one open item, though two rests end together", async () => {
    const out = await temporary();
    const workspace = await temporary();
    const seats = parseAgents(["codex", "codex", "codex"]);
    const lines: RoomLine[] = [];
    const add = (name: string, content: string) => lines.push({ sequence: lines.length + 2, content, sender: { member_id: member(name), name }, sender_instance_id: member(name), created_at: AT });
    const parked: Array<() => void> = [];
    const turns = new Map<string, number>(), waits = new Map<string, number>();
    const bump = (map: Map<string, number>, key: string) => { map.set(key, (map.get(key) ?? 0) + 1); return map.get(key)!; };
    // Both rests end once the board shows the open item, in the same tick: only the first may take it.
    const onBoard = (async () => { while (!(await readFile(join(out, "live", "board.json"), "utf8").catch(() => "")).includes("Lexer")) await new Promise((resolve) => setTimeout(resolve, 1)); })();
    const docker: DockerRunner = async (args, options = {}) => {
      const name = seats.find((seat) => args.includes(containerName(ROOM, seat.name)))?.name ?? null;
      const at = args.findIndex((arg) => arg.startsWith(containerName(ROOM)));
      const exec = args[0] === "exec" && at !== -1 ? args.slice(at + 1) : [];
      if (args[0] === "stop") for (const go of parked.splice(0)) go();
      if (exec[0] === "sharednet" && exec[1] === "join") return { code: 0, stdout: JSON.stringify({ member_id: member(name!) }), stderr: "" };
      if (exec.includes("codex")) {
        options.onLine?.(JSON.stringify({ type: "thread.started", thread_id: `thread-${name}` }));
        const turn = bump(turns, name!);
        if (turn === 1 && name === "codex-1") { add("codex-1", taskMessage("claim", "Parser")); add("codex-1", taskMessage("add", "Lexer")); }
        if (turn === 2) add(name!, "DONE: lexer");   // ends the Goal
        options.onLine?.(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } }));
        return { code: 0, stdout: "", stderr: "" };
      }
      if (exec[0] === "sharednet" && exec[1] === "wait") {
        if (name !== "codex-1" && bump(waits, name!) === 1) {
          await onBoard;
          return { code: 0, stdout: JSON.stringify({ wake_id: `wk_${name}`, fired: ["after 118s"], from: 1, through: 3, events: [], messages: [] }), stderr: "" };
        }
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
          await new Promise((resolve) => setTimeout(resolve, 1));
          return { items: lines.filter((line) => line.sequence > after) };
        }
        if (method === "POST" && path === `/rooms/${ROOM}/close`) return { room: { state: "closed", goal: { ...goal, ended_by: { ...(body as object), at: AT } } } };
        return {};
      },
    } as unknown as ApiClient;
    let tick = Date.parse(AT);
    await runGoal(client, "sni_owner-seat", "snk_owner", {
      plan: { image: DEFAULT_IMAGE, agents: seats, workspace, cli: { root: "/opt/cli", entry: "src/main.ts" }, codexAuth: { kind: "api-key" }, claudeAuth: null },
      roomId: ROOM, inviteToken: "rit_invite", goal: "Find and fix the bugs.", goalSequence: 1, until: goal.until, baseUrl: "http://127.0.0.1:3117", out, checkEveryMs: 60_000, quietChecks: true,
      loop: "self", restMs: 120_000, messageRouting: "board", modules: { ...DEFAULT_MODULES, activityView: "board", taskBoard: "open" },
    }, { docker, now: () => new Date((tick += 1_000)), sleep: () => new Promise((resolve) => setImmediate(resolve)) });

    expect((turns.get("codex-2") ?? 0) + (turns.get("codex-3") ?? 0)).toBe(3);   // a first turn each, and one more between them
  });
});

describe("the board view under mentions-only routing", () => {
  it("only shows: a free seat's rest still ends though no open item is left over, and its help names no routing", async () => {
    const out = await temporary();
    const workspace = await temporary();
    const seats = parseAgents(["codex", "codex", "codex"]);
    const lines: RoomLine[] = [];
    const add = (name: string, content: string) => lines.push({ sequence: lines.length + 2, content, sender: { member_id: member(name), name }, sender_instance_id: member(name), created_at: AT });
    const parked: Array<() => void> = [];
    const turns = new Map<string, number>(), waits = new Map<string, number>(), prompts: string[] = [];
    const bump = (map: Map<string, number>, key: string) => { map.set(key, (map.get(key) ?? 0) + 1); return map.get(key)!; };
    // Both rests end once the board shows the one open item: under board routing only one seat would take a turn for it.
    const onBoard = (async () => { while (!(await readFile(join(out, "live", "board.json"), "utf8").catch(() => "")).includes("Lexer")) await new Promise((resolve) => setTimeout(resolve, 1)); })();
    const docker: DockerRunner = async (args, options = {}) => {
      const name = seats.find((seat) => args.includes(containerName(ROOM, seat.name)))?.name ?? null;
      const at = args.findIndex((arg) => arg.startsWith(containerName(ROOM)));
      const exec = args[0] === "exec" && at !== -1 ? args.slice(at + 1) : [];
      if (args[0] === "stop") for (const go of parked.splice(0)) go();
      if (exec[0] === "sharednet" && exec[1] === "join") return { code: 0, stdout: JSON.stringify({ member_id: member(name!) }), stderr: "" };
      if (exec.includes("codex")) {
        options.onLine?.(JSON.stringify({ type: "thread.started", thread_id: `thread-${name}` }));
        if (options.input !== undefined) prompts.push(options.input);
        const turn = bump(turns, name!);
        if (turn === 1 && name === "codex-1") { add("codex-1", taskMessage("claim", "Parser")); add("codex-1", taskMessage("add", "Lexer")); add("codex-1", "DONE: parser"); }
        if (turn === 2) add(name!, `DONE: ${name}`);   // the last of the three ends the Goal
        options.onLine?.(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } }));
        return { code: 0, stdout: "", stderr: "" };
      }
      if (exec[0] === "sharednet" && exec[1] === "wait") {
        if (name !== "codex-1" && bump(waits, name!) === 1) {
          await onBoard;
          return { code: 0, stdout: JSON.stringify({ wake_id: `wk_${name}`, fired: ["after 118s"], from: 1, through: 4, events: [], messages: [] }), stderr: "" };
        }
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
          await new Promise((resolve) => setTimeout(resolve, 1));
          return { items: lines.filter((line) => line.sequence > after) };
        }
        if (method === "POST" && path === `/rooms/${ROOM}/close`) return { room: { state: "closed", goal: { ...goal, ended_by: { ...(body as object), at: AT } } } };
        return {};
      },
    } as unknown as ApiClient;
    let tick = Date.parse(AT);
    await runGoal(client, "sni_owner-seat", "snk_owner", {
      plan: { image: DEFAULT_IMAGE, agents: seats, workspace, cli: { root: "/opt/cli", entry: "src/main.ts" }, codexAuth: { kind: "api-key" }, claudeAuth: null },
      roomId: ROOM, inviteToken: "rit_invite", goal: "Find and fix the bugs.", goalSequence: 1, until: goal.until, baseUrl: "http://127.0.0.1:3117", out, checkEveryMs: 60_000, quietChecks: true,
      loop: "self", restMs: 120_000, messageRouting: "mentions-only", saidBy: "all", modules: { ...DEFAULT_MODULES, activityView: "board", taskBoard: "open" },
    }, { docker, now: () => new Date((tick += 1_000)), sleep: () => new Promise((resolve) => setImmediate(resolve)) });

    expect([turns.get("codex-2"), turns.get("codex-3")]).toEqual([2, 2]);
    // The wake still starts with the board: the view shows what it shows whatever the routing.
    expect(prompts.filter((prompt) => prompt.startsWith("The board (from every agent's tool calls")).length).toBe(2);
    expect(prompts[0]).toContain("Items have numbers, such as T12");
    expect(prompts[0]).not.toContain("you rest until someone names you");
    expect(prompts[0]).not.toContain("whoever holds an item it names");
  });
});

describe("the own view (--activity-view=own)", () => {
  const message = (seq: number, who: string, op: "add" | "claim" | "release" | "done" | "join", title: string): BoardMessage => ({ sequence: seq, content: taskMessage(op, title), sender: { member_id: who, name: who } });
  it("puts everyone on an item alike: a claim of someone's item joins it, anyone on it finishes it, and the next keeps it", () => {
    const acts = [message(2, "a", "claim", "Parser"), message(3, "b", "claim", "Parser"), message(4, "c", "join", "Parser")];
    expect(projectTasks(acts, { together: true })[0]).toMatchObject({ owner: "a", helpers: ["b", "c"], status: "claimed" });
    expect(projectTasks(acts)[0]).toMatchObject({ owner: "a", helpers: ["c"] });   // the whole board's: the second claim is no act
    expect(projectTasks([...acts, message(5, "c", "done", "Parser")], { together: true })[0]).toMatchObject({ status: "done" });
    expect(projectTasks([...acts, message(5, "c", "done", "Parser")])[0]).toMatchObject({ status: "claimed" });
    const handed = projectTasks([...acts, message(5, "a", "release", "Parser")], { together: true })[0]!;
    expect(handed).toMatchObject({ owner: "b", helpers: ["c"], status: "claimed" });
    expect(projectTasks([message(2, "a", "claim", "Parser"), message(3, "a", "release", "Parser")], { together: true })[0]).toMatchObject({ owner: null, status: "open" });
  });

  it("shows a seat its own part only: its items, who else is on them, who else writes their files; with nothing, a few open items", () => {
    const clock = { now: Date.parse(AT) };
    const view = new OwnView(team(4), { now: () => clock.now, isClaim: (text) => /^DONE\b/.test(text), workspaces: ["/workspace"] });
    for (const seat of ["codex-1", "codex-2", "codex-3", "codex-4"]) view.turn(seat, true);
    view.room(act("codex-1", "claim", "Parser"));
    view.harness("codex-1", write("/workspace/src/parser.ts"));
    view.room(act("codex-2", "claim", "Parser"));
    view.harness("codex-2", write("/workspace/src/parse-tree.ts"));   // its own write, on the item it is on now
    view.room(act("codex-3", "add", "Lexer"));
    view.harness("codex-4", write("/workspace/src/parser.ts"));
    expect(view.digest("codex-2").split("\n")).toEqual([
      "Your part of the board (from every agent's tool calls and the task acts, not from what anyone said; the whole board is /run/sharednet/board.md):",
      "1 items being worked on, 1 that nobody is on, 0 done.",
      "You are on T1 \"Parser\" with codex-1; files src/parser.ts, src/parse-tree.ts",
      "Also writing your files: codex-4 (T1 src/parser.ts, 0 min ago)",
    ]);
    // codex-3 and codex-4 are on no item: T2 is shown to one of them.
    const shown = rendezvous(2, ["codex-3", "codex-4"])!, other = shown === "codex-3" ? "codex-4" : "codex-3";
    const offered = view.digest(shown, [{ content: "@all lexer next", sender: { member_id: member("codex-1"), name: "codex-1" } }]).split("\n");
    expect(offered[2]).toBe("You are on no item. Nobody is on T2 \"Lexer\", shown to you alone: `sharednet task claim 2` puts you on it.");
    expect(offered.at(-1)).toBe("Posts not handed to you: 1; `sharednet read` shows them.");
    expect(view.digest(other).split("\n")[2]).toBe("You are on no item.");
    // What a seat is shown does not grow with the board: fifty more items, the same lines.
    const lines = view.digest("codex-2").split("\n").length;
    for (let i = 0; i < 50; i += 1) view.room(act("codex-4", i % 2 ? "claim" : "add", `Item ${i}`));
    expect(view.digest("codex-2").split("\n")).toHaveLength(lines);
    // codex-4 is on items now: everything nobody is on is shown to codex-3.
    expect(view.digest("codex-3")).toContain("Nobody is on T2 \"Lexer\", T3 \"Item 0\", T5 \"Item 2\" and 23 more, shown to you alone");
    // Done, an item leaves the seat's part.
    view.room(act("codex-1", "done", "Parser"));
    expect(view.digest("codex-2")).toContain("You are on no item.");
    expect(view.json().items[0]).toMatchObject({ status: "done" });
  });

  it("shows each item nobody is on to one agent on no item, so agents woken together are not sent to the same one", () => {
    const standing = new Set(["codex-7"]);
    const view = new OwnView(team(12), { now: () => Date.parse(AT), isClaim: () => false, stands: (seat) => standing.has(seat), workspaces: ["/workspace"] });
    for (let i = 1; i <= 12; i += 1) view.turn(`codex-${i}`, true);
    view.room(act("codex-1", "claim", "Held"));
    for (let i = 0; i < 9; i += 1) view.room(act("codex-2", "add", `Item ${i}`));
    const count = (seat: string) => {
      const line = view.digest(seat).split("\n")[2]!;
      if (!line.startsWith("You are on no item.")) return 0;
      return [...line.matchAll(/\bT\d+ "/gu)].length + Number(/ and (\d+) more/u.exec(line)?.[1] ?? 0);
    };
    const seats = Array.from({ length: 12 }, (_, i) => `codex-${i + 1}`);
    const shown = () => Object.fromEntries(seats.map((seat) => [seat, count(seat)]));
    let now = shown();
    // Every open item is shown exactly once, never to the agent on an item or the one whose claim stands, and to several agents.
    expect(Object.values(now).reduce((a, b) => a + b, 0)).toBe(9);
    expect(now["codex-1"]).toBe(0);
    expect(now["codex-7"]).toBe(0);
    expect(Object.values(now).filter((n) => n > 0).length).toBeGreaterThan(3);
    // An agent takes one of its items: the rest of its items move to other agents on no item, still once each.
    const taker = seats.find((seat) => now[seat]! > 0)!;
    view.room(act(taker, "claim", view.digest(taker).match(/T\d+ "([^"]+)"/u)![1]!));
    now = shown();
    expect(now[taker]).toBe(0);
    expect(Object.values(now).reduce((a, b) => a + b, 0)).toBe(8);
    // Its claim no longer standing, codex-7 is shown its share again.
    standing.clear();
    expect(Object.values(shown()).reduce((a, b) => a + b, 0)).toBe(8);
  });

  it("tells a seat of collisions only, finds overlaps by files only, and is a module of its own", () => {
    const state: BoardState = {
      at: 1_000,
      items: [{ id: 1, title: "Fix the parser in src/parser.ts", status: "held", holder: "codex-1", helpers: [], since: 0, moved: 900, files: [{ path: "src/parser.ts", seat: "codex-1", at: 900 }], others: [], note: null }],
      seats: [{ name: "codex-1", member_id: "i_A", working: true, items: [1] }],
    };
    const first = boardNews(state, "codex-1", null, { collisionsOnly: true });
    const later: BoardState = { ...state, at: 2_000, items: [{ ...state.items[0]!, status: "stalled", helpers: ["codex-3"], others: [{ path: "src/parser.ts", seat: "codex-2", at: 1_500 }] }] };
    expect(boardNews(later, "codex-1", first.seen, { collisionsOnly: true }).news).toEqual(["codex-2 wrote src/parser.ts, a file of your T1"]);
    const many: BoardState = { ...state, items: Array.from({ length: 20 }, (_, i) => ({ ...state.items[0]!, id: i + 1, files: [], holder: `codex-${i + 3}`, title: i === 4 ? "Audit the config package" : `Audit the ${["lexer", "parser", "vm", "codegen", "stdlib"][i % 5]} ${i}` })) };
    expect(overlapping(many, "Inspect config parsing", "codex-1").length).toBe(1);
    expect(overlapping(many, "Inspect config parsing", "codex-1", { words: false })).toEqual([]);
    expect(overlapping(state, "Audit src/parser.ts", "codex-9", { words: false })).toMatchObject([{ item: "T1", files: ["src/parser.ts"] }]);
    expect(parseActivityView("own")).toBe("own");
    expect(seatEnvironment({ ...DEFAULT_MODULES, activityView: "own", taskBoard: "open" })).toEqual(["-e", "SHAREDNET_TASK_BOARD=open", "-e", "SHAREDNET_ACTIVITY_VIEW=own"]);
    const rules = roomRules({ seat: parseAgents(["codex"])[0]!, seats: parseAgents(["codex", "codex"]), messageRouting: "mentions-only", modules: { ...DEFAULT_MODULES, activityView: "own", taskBoard: "open" } });
    expect(rules).toContain(OWN_VIEW_HELP);
    expect(OWN_VIEW_HELP).toContain("it is never refused");
  });
});

describe("goal run with the names view (--view names)", () => {
  it("lists the tree, hands a seat only the records on its names with one line more, offers names by name, and writes the board", async () => {
    const { checkMessage } = await import("./board-controls.ts");
    const { LIST_TREE, NAMES_HELP } = await import("./modules/names-view.ts");
    const out = await temporary();
    const workspace = await temporary();
    const seats = parseAgents(["codex:gpt-a", "codex:gpt-b"]);
    const lines: RoomLine[] = [];
    const add = (name: string, content: string) => { const line: RoomLine = { sequence: lines.length + 2, content, sender: { member_id: member(name), name }, sender_instance_id: member(name), created_at: AT }; lines.push(line); return line; };
    let seen = 1;
    const seenThrough = async (n: number) => { while (seen < n) await new Promise((resolve) => setTimeout(resolve, 1)); };
    const parked: Array<() => void> = [];
    const count = new Map<string, number>();
    const next = (key: string) => { const n = (count.get(key) ?? 0) + 1; count.set(key, n); return n; };
    const calls: Array<{ args: readonly string[]; input?: string }> = [];
    const said: string[] = [];
    const docker: DockerRunner = async (args, options = {}) => {
      calls.push({ args, ...(options.input === undefined ? {} : { input: options.input }) });
      const name = seats.find((seat) => args.includes(containerName(ROOM, seat.name)))?.name ?? null;
      const at = args.findIndex((arg) => arg.startsWith(containerName(ROOM)));
      const exec = args[0] === "exec" && at !== -1 ? args.slice(at + 1) : [];
      if (args[0] === "stop") for (const go of parked.splice(0)) go();
      if (exec.join(" ") === `sh -c ${LIST_TREE}`) return { code: 0, stdout: "src/parser.ts\nsrc/lexer.ts\ndocs/readme.md\n", stderr: "" };
      if (exec[0] === "sharednet" && exec[1] === "join") return { code: 0, stdout: JSON.stringify({ member_id: member(name!) }), stderr: "" };
      if (exec.includes("codex")) {
        const turn = next(`turn ${name}`);
        options.onLine?.(JSON.stringify({ type: "thread.started", thread_id: `thread-${name}` }));
        if (name === "codex-2" && turn === 1) add("codex-2", taskMessage("claim", "src"));
        if (name === "codex-1" && turn === 1) {
          await seenThrough(2);
          options.onLine?.(write("/workspace/src/parser.ts"));
          add("codex-1", checkMessage("src/parser.ts", { command: "go test ./src/...", exit_code: 1, tail: "FAIL parser", snapshot: null, turn: 1 }));
          add("codex-1", "docs/readme.md has a typo");
          add("codex-1", "DONE: parser");
          await seenThrough(lines.length + 1);
        }
        if (name === "codex-2" && turn === 2) add("codex-2", "DONE: src");
        options.onLine?.(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } }));
        return { code: 0, stdout: "", stderr: "" };
      }
      if (exec[0] === "sharednet" && exec[1] === "wait") {
        if (name === "codex-2" && next(`wait ${name}`) === 1) {
          await seenThrough(5);
          return { code: 0, stdout: JSON.stringify({ wake_id: "wk_c2", fired: ["message"], from: 2, through: 5, events: [], messages: lines.slice(1, 4) }), stderr: "" };
        }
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
          return { items: lines.filter((line) => line.sequence > after) };
        }
        if (method === "POST" && path === `/rooms/${ROOM}/owner-messages`) said.push((body as { content: string }).content);
        if (method === "POST" && path === `/rooms/${ROOM}/close`) return { room: { state: "closed", goal: { ...goal, ended_by: { ...(body as object), at: AT } } } };
        return {};
      },
    } as unknown as ApiClient;
    let tick = Date.parse(AT);
    await runGoal(client, "sni_owner-seat", "snk_owner", {
      plan: { image: DEFAULT_IMAGE, agents: seats, workspace, cli: { root: "/opt/cli", entry: "src/main.ts" }, codexAuth: { kind: "api-key" }, claudeAuth: null },
      roomId: ROOM, inviteToken: "rit_invite", goal: "Find and fix the bugs.", goalSequence: 1, until: goal.until, baseUrl: "http://127.0.0.1:3117", out, checkEveryMs: 60_000, quietChecks: true,
      loop: "self", restMs: 120_000, messageRouting: "view", mentionGate: true, saidBy: "all", claims: "standing",
      modules: { ...DEFAULT_MODULES, view: "names" },
    // A clock that moves a little at each look: the names view looks often, and the run's two hours must outlast the test.
    }, { docker, now: () => new Date((tick += 20)), sleep: () => new Promise((resolve) => setImmediate(resolve)) });

    expect(calls.some((call) => call.args.includes("SHAREDNET_ACTIVITY_VIEW=names"))).toBe(true);
    const turns = calls.filter((call) => call.args.includes(containerName(ROOM, "codex-2")) && call.args.includes("codex")).map((call) => call.input!);
    expect(turns[0]).toContain(NAMES_HELP);
    const wake = turns[1]!;
    // The check on a name under codex-2's claim, shown as what it did; the post about docs/ is not codex-2's, only counted.
    expect(wake).toContain("codex-1: check on src/parser.ts, `go test ./src/...`: exit 1 (turn 1)\nFAIL parser");
    expect(wake).not.toContain("readme");
    expect(wake.trimEnd().endsWith("New elsewhere: 1 post, `sharednet read`. The whole tree: /run/sharednet/board.md.")).toBe(true);
    expect(wake).not.toContain("The board");
    // Offers are the runner's lines, each naming the one seat it is for.
    expect(said.some((line) => /^@codex-[12] Offered to you: (src|docs)/.test(line))).toBe(true);
    const md = await readFile(join(out, "live", "board.md"), "utf8");
    expect(md).toMatch(/- T\d+ src; on it: codex-2 \(claimed \d+ min ago\)/);
    expect(md).toMatch(/- codex-1 \(gpt-a\): /);
  });
});
