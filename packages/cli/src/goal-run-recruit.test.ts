// @vitest-environment node

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import type { ApiClient } from "./api-client.ts";
import { runCli } from "./cli.ts";
import { containerName, parseAgents, runGoal, type DockerRunner, type GoalRunInput } from "./goal-run.ts";
import { DEFAULT_MODULES } from "./modules/index.ts";
import { openRouting } from "./modules/routing.ts";
import { Team, isStaffing, nextName, parseRecruit, staffingOf } from "./modules/recruit.ts";

/** A team that grows and shrinks while it works (`--recruit`): whole runs against a fake Docker and a fake Room that keeps what is said. */

const ROOM = "rom_AbCdEfGhIj", AT = "2026-12-28T01:00:00.000Z";
const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
const memberId = (seat: string) => `i_${seat.replace(/-/gu, "")}0000`;

type Message = { sequence: number; content: string; sender_instance_id: string | null; sender?: { name: string; member_id: string } };
type Turn = { seat: string; n: number; prompt: string; say: (content: string) => void; so: { said: Message[]; prompts: Array<{ seat: string }>; calls: Array<{ seat: string; args: readonly string[] }> } };

/** Every seat's turn is `turn`; a wait returns once something was said that the seat has not had. The goal ends on DONE. */
async function run(agents: string[], turn: (turn: Turn) => Promise<void> | void, input: { most?: number | null; startFails?: string[]; prepare?: Partial<GoalRunInput> } = {}) {
  const out = await mkdtemp(join(tmpdir(), "sharednet-recruit-"));
  cleanup.push(out);
  const said: Message[] = [{ sequence: 1, content: "Do it.", sender_instance_id: "i_owner" }];
  const say = (name: string, content: string) => void said.push({ sequence: said.length + 1, content, sender_instance_id: memberId(name), sender: { name, member_id: memberId(name) } });
  const calls: Array<{ seat: string; args: readonly string[] }> = [], prompts: Array<{ seat: string; n: number; prompt: string }> = [];
  const turns = new Map<string, number>(), had = new Map<string, number>(), up = new Set<string>(), removed = new Set<string>();
  let clock = Date.parse(AT), over = false;
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 1));
  const docker: DockerRunner = async (args, options = {}) => {
    const container = args.find((arg) => arg.startsWith(`${containerName(ROOM)}-`)) ?? "", seat = container.slice(containerName(ROOM).length + 1);
    calls.push({ seat, args });
    const answer = (stdout = "", code = 0) => ({ code, stdout, stderr: code ? "no room for it" : "" });
    if (args[0] === "run" && seat) { if (input.startFails?.includes(seat)) return answer("", 125); up.add(seat); }
    if (args[0] === "rm" || args[0] === "stop") for (const arg of args) { const name = arg.slice(containerName(ROOM).length + 1); up.delete(name); if (args[0] === "rm") removed.add(name); }
    const command = args[0] === "exec" && container ? args.slice(args.indexOf(container) + 1) : [];
    if (command[0] === "sharednet" && command[1] === "join") { had.set(seat, said.length); return answer(JSON.stringify({ member_id: memberId(seat) })); }
    if (command[0] === "sharednet" && command[1] === "wait") {
      const from = had.get(seat)!;
      let news: Message[] = [];
      while (!over && up.has(seat) && !(news = said.slice(from).filter((message) => message.sender?.name !== seat)).length) await pause();
      if (over || !up.has(seat)) return answer(JSON.stringify({ fired: ["closed"], from, through: from, messages: [] }));
      had.set(seat, said.length);
      return answer(JSON.stringify({ wake_id: `wk_${seat}_${said.length}`, fired: ["message"], from, through: said.length, messages: news }));
    }
    if (command.includes("gemini") || command[0] === "gemini") {
      const n = (turns.get(seat) ?? 0) + 1;
      turns.set(seat, n);
      prompts.push({ seat, n, prompt: options.input ?? "" });
      await turn({ seat, n, prompt: options.input ?? "", say: (content) => say(seat, content), so: { said, prompts, calls } });
      const id = `${String(prompts.length).padStart(8, "0")}-1234-4234-8234-123456789abc`;
      for (const line of [{ type: "init", session_id: id }, { type: "result", status: "success", stats: { total_tokens: 16, input_tokens: 3, input: 1, cached: 2 } }]) options.onLine?.(JSON.stringify(line));
    }
    return answer();
  };
  const goal = { message_id: "msg_goal000001", sequence: 1, until: ["said DONE"], started_at: AT, ended_by: null as null | object };
  const client = {
    async request(method: string, path: string, _token: string, body?: { content?: string }) {
      await pause();
      if (path.endsWith("/owner-messages")) { said.push({ sequence: said.length + 1, content: body!.content!, sender_instance_id: null, sender: { name: "runner", member_id: "" } }); return {}; }
      over ||= path.endsWith("/close") || said.some((message) => message.content === "DONE");
      const room = { room: { id: ROOM, state: over ? "closed" : "open", type: "board", goal: over ? { ...goal, ended_by: { trigger: "said DONE", at: AT } } : goal }, memberships: [] };
      if (path === `/rooms/${ROOM}` || path.endsWith("/close")) return room;
      const after = Number(/after(?:_sequence)?=(\d+)/u.exec(path)?.[1] ?? 0);
      return { items: said.filter((message) => message.sequence > after).map((message) => ({ ...message, id: `msg_${message.sequence}`, created_at: AT })), next_cursor: null };
    },
  } as unknown as ApiClient;
  const seats = parseAgents(agents), most = input.most === undefined ? 6 : input.most;
  const result = await runGoal(client, "sni_runner", "snk_owner", {
    plan: { image: "synthetic:1", agents: seats, workspace: out, cli: { root: "/opt/synthetic", entry: "main.js" }, codexAuth: null, claudeAuth: null },
    roomId: ROOM, inviteToken: "rit_guests", goal: "Do it.", goalSequence: 1, until: goal.until, baseUrl: "https://www.sharednet.ai", out, checkEveryMs: 60_000, quietChecks: true,
    ...(most === null ? {} : { modules: { ...DEFAULT_MODULES, recruit: most, recruitStart: agents.length } }), ...input.prepare,
  }, { docker, now: () => new Date((clock += 100)), sleep: pause });
  const lines = async (file: string) => (await readFile(join(out, file), "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  return { result, calls, prompts, said, removed, up, team: await lines("team.ndjson"), episode: JSON.parse(await readFile(join(out, "episode.json"), "utf8")) as Record<string, any>, of: (seat: string) => prompts.filter((one) => one.seat === seat).map(({ prompt }) => prompt) };
}
const until = async (is: () => boolean) => { for (let n = 0; !is() && n < 2_000; n += 1) await new Promise((resolve) => setTimeout(resolve, 1)); if (!is()) throw new Error("it never came"); };

describe("goal run --message-routing ./file", () => {
  it("wakes only whom a file of somebody's own names, and has the rule and every answer in the record", async () => {
    const own = await openRouting("./questions.py", ["gemini-1", "gemini-2", "gemini-3"].map((name) => ({ name, model: null })), fileURLToPath(new URL("../../../examples/modules", import.meta.url)));
    const { of, episode, calls } = await run(["gemini", "gemini", "gemini"], async ({ seat, n, say, so }) => {
      if (seat === "gemini-1" && n === 1) { await until(() => so.prompts.length === 3); say("the parser is in"); await new Promise((resolve) => setTimeout(resolve, 60)); say("@gemini-2 look at a.py"); }
      if (seat === "gemini-2" && n === 2) say("DONE");
    }, { most: null, prepare: { messageRouting: "own", modules: { ...DEFAULT_MODULES, routing: own } } });
    expect(of("gemini-1")[0]).toContain("Any other message wakes nobody");
    expect(of("gemini-2")).toHaveLength(2);
    expect(of("gemini-2")[1]).toContain("look at a.py");
    expect(of("gemini-3")).toHaveLength(1);
    expect(episode).toMatchObject({ message_routing: "own", modules: { activation: { program: "./questions.py" } } });
    expect(calls.length).toBeGreaterThan(0);
  });
});

describe("goal run --recruit", () => {
  it("starts the agent that was asked for on the message that asked, and that agent may ask for the next", async () => {
    const met = new Set<string>();
    const { of, episode, team, removed, up, result } = await run(["gemini:one"], async ({ seat, n, say }) => {
      if (seat === "gemini-1" && n === 1) { say("[recruit] Write the tests in tests/.\nThey are done when pytest passes."); await until(() => met.size === 2); say("DONE"); }
      if (seat === "gemini-2" && n === 1) { met.add(seat); say("[Recruit] Write the parser."); }
      if (seat === "gemini-3") met.add(seat);
    });
    expect(of("gemini-1")[0]).toContain("may have had 6 members in all");
    expect(of("gemini-2")[0]).toContain("gemini-1 brought you in for this:\n<task>\nWrite the tests in tests/.\nThey are done when pytest passes.\n</task>");
    expect(of("gemini-2")[0]).toContain("The others: gemini-1.");
    expect(of("gemini-3")[0]).toContain("gemini-2 brought you in for this:\n<task>\nWrite the parser.\n</task>");
    expect(episode.agents.map((seat: any) => [seat.name, seat.model, seat.recruited_by ?? null])).toEqual([["gemini-1", "one", null], ["gemini-2", "one", "gemini-1"], ["gemini-3", "one", "gemini-2"]]);
    expect(episode.modules.team).toEqual({ recruit: 6, start: 1 });
    expect(team.filter(({ event }) => event === "joined").map(({ seat, by }) => [seat, by])).toEqual([["gemini-2", "gemini-1"], ["gemini-3", "gemini-2"]]);
    expect(result.agents).toHaveLength(3);
    // Nothing is left behind: whoever was brought in is removed with the rest.
    for (const name of ["gemini-1", "gemini-2", "gemini-3"]) expect(removed.has(name)).toBe(true);
    expect(up.size).toBe(0);
  });

  it("wakes nobody for comings and goings, and tells of them with the next message that does", async () => {
    let joined = false;
    let early = 0;
    const { of } = await run(["gemini", "gemini"], async ({ seat, n, say, so }) => {
      if (seat === "gemini-1" && n === 1) { say("[recruit] Measure it."); await until(() => joined); await new Promise((resolve) => setTimeout(resolve, 60)); early = so.prompts.filter((one) => one.seat === "gemini-2").length; say("@gemini-2 look at a.py"); }
      if (seat === "gemini-3") joined = true;
      if (seat === "gemini-2" && n === 2) say("DONE");
    });
    expect(early).toBe(1);
    expect(of("gemini-2")[1]).toContain("The team has changed since your last turn:\n- gemini-3 joined, brought in by gemini-1: Measure it.");
    expect(of("gemini-2")[1]).toContain("gemini-1: @gemini-2 look at a.py");
    expect(of("gemini-2")[1]).not.toContain("[recruit]");
  });

  it("refuses what is too many or says no task, to the one who asked alone", async () => {
    const { of, episode, team } = await run(["gemini", "gemini"], async ({ seat, n, prompt, say, so }) => {
      if (seat !== "gemini-1") return;
      if (n === 1) for (const text of ["[recruit]", "[recruit] one", "[recruit] two"]) say(text);
      await until(() => so.said.some(({ content }) => content.includes("the team has had its 3 members")));
      if (prompt.includes("the team has had its 3 members")) say("DONE");
    }, { most: 3 });
    expect(episode.agents.map((seat: any) => seat.name)).toEqual(["gemini-1", "gemini-2", "gemini-3"]);
    expect(team.filter(({ event }) => event === "refused").map(({ why }) => why)).toEqual(["no_task", "full"]);
    expect(of("gemini-2").join("\n")).not.toContain("nobody was brought in");
  });

  it("lets a member leave for good, and never the last", async () => {
    let gone = false;
    const { of, episode, calls, team } = await run(["gemini", "gemini"], async ({ seat, n, prompt, say, so }) => {
      if (seat === "gemini-2") { say("[retire] The parser is in parse.py."); gone = true; }
      if (seat === "gemini-1" && n === 1) { await until(() => gone); await until(() => so.calls.some((call) => call.seat === "gemini-2" && call.args[0] === "stop")); say("@gemini-2 are you there?"); say("[retire] me too"); }
      if (seat === "gemini-1" && prompt.includes("you are the last member and cannot leave")) say("DONE");
    });
    expect(of("gemini-2")).toHaveLength(1);
    expect(of("gemini-1")[1]).toContain("- gemini-2 has left: The parser is in parse.py.");
    expect(episode.agents.map((seat: any) => typeof seat.left_at)).toEqual(["undefined", "string"]);
    expect(team.map(({ event, why }) => why ?? event)).toEqual(["leaves", "last"]);
    // What it did is still copied out, from its stopped container.
    expect(calls.some((call) => call.args[0] === "cp" && call.args[1]!.includes("-gemini-2:"))).toBe(true);
  });

  it("keeps the last one here until whoever it asked for has come, and for good when nobody comes", async () => {
    const leaves = async (startFails: string[]) => run(["gemini"], ({ seat, n, prompt, say }) => {
      if (seat === "gemini-1" && n === 1) { say("[recruit] Write the tests."); say("[retire] The parser is in parse.py."); }
      if (seat === "gemini-2" || prompt.includes("you are the last member and cannot leave")) say("DONE");
    }, { startFails });
    const alone = await leaves(["gemini-2"]);
    expect(alone.team.map(({ event, why }) => (event === "refused" ? why : event))).toEqual(["not_started", "last"]);
    expect(alone.episode.agents.map((seat: any) => [seat.name, typeof seat.left_at])).toEqual([["gemini-1", "undefined"]]);
    const followed = await leaves([]);
    expect(followed.team.map(({ event }) => event).slice(0, 2)).toEqual(["joined", "leaves"]);
    expect(followed.of("gemini-2")).toHaveLength(1);
  });

  it("tells who asked when the machine does not start another agent, and goes on; the place is free again", async () => {
    const { episode, team, removed, of } = await run(["gemini"], async ({ seat, n, prompt, say }) => {
      if (seat === "gemini-1" && n === 1) say("[recruit] one");
      if (seat === "gemini-1" && prompt.includes("the machine did not start another agent")) say("[recruit] again");
      if (seat === "gemini-3") say("DONE");
    }, { most: 2, startFails: ["gemini-2"] });
    expect(episode.agents.map((seat: any) => seat.name)).toEqual(["gemini-1", "gemini-3"]);
    expect(team[0]).toMatchObject({ event: "not_started", seat: "gemini-2" });
    expect(removed.has("gemini-2")).toBe(true);
    expect(of("gemini-1")[1]).toContain("@gemini-1 nobody could be brought in for your message #2");
  });

  it("leaves nobody running who was on the way in when the goal ended", async () => {
    const { up, removed } = await run(["gemini"], ({ say }) => { say("[recruit] late"); say("DONE"); });
    expect(up.size).toBe(0);
    expect(removed.has("gemini-1")).toBe(true);
  });

  it("without the option a line that says [recruit] is a line like any other", async () => {
    const { episode, of } = await run(["gemini", "gemini"], ({ seat, n, say }) => {
      if (seat === "gemini-1" && n === 1) say("[recruit] somebody");
      if (seat === "gemini-2" && n === 2) say("DONE");
    }, { most: null });
    expect(of("gemini-1")[0]).not.toMatch(/recruit|retire/u);
    expect(of("gemini-2")[1]).toContain("gemini-1: [recruit] somebody");
    expect(episode.agents).toHaveLength(2);
    expect(episode.modules).not.toHaveProperty("team");
  });
});

describe("what a message asks of the team", () => {
  it("is read from its first word", () => {
    expect(staffingOf("  [RECRUIT] tests\nmore")).toEqual({ act: "recruit", text: "tests\nmore" });
    expect(staffingOf("[retire]")).toEqual({ act: "retire", text: "" });
    expect(staffingOf("say [recruit] to grow")).toBeNull();
    expect(isStaffing("[team] codex-5 has joined")).toBe(true);
  });
  it("names the next one after every name there has been", () => {
    expect(nextName("codex", ["codex-1", "lead", "codex-3"])).toBe("codex-2");
  });
  it("tells each member each change once, and not of itself", () => {
    const team = new Team(2, 4);
    team.joined("c", "a", "x ".repeat(400));
    expect(team.news("b")[0]).toMatch(/^The team has changed since your last turn:\n- c joined, brought in by a: x x .*…$/u);
    expect(team.news("a")[0]).toContain("brought in by you");
    expect(team.news("b")).toEqual([]);
    expect(team.news("c")).toEqual([]);
  });
  it("is limited by a number above the size the team starts with", async () => {
    expect(parseRecruit(undefined, 2)).toBeNull();
    expect(parseRecruit("8", 2)).toBe(8);
    for (const raw of ["2", "0", "x", "1001", "3.5"]) expect(() => parseRecruit(raw, 2)).toThrow(/more than the 2 it starts with/u);
    let error = "";
    await runCli(["goal", "run", "GOAL.md", "--agent", "codex", "--recruit", "4", "--topology", "islands:2", "--until", "after 1m"], { stderr: (line: string) => void (error += line), stdout: () => undefined });
    expect(error).toContain("--recruit does not go with --topology yet");
  });
});
