// @vitest-environment node

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { roomRules, routeWake } from "../goal-run.ts";
import { DEFAULT_MODULES, describeModules, isDefaultModules, seatEnvironment, type HarnessModules } from "./index.ts";
import { openMessageSchema, refusedByOwn, type OwnSchema } from "./protocol.ts";
import { openRouting, OwnRouting } from "./routing.ts";
import { drawTopology, parseTopology, reachesOf } from "./topology.ts";

/** A file of somebody's own in place of a built-in name: the examples that the guides point to, and what happens when one is wrong. */

const EXAMPLES = fileURLToPath(new URL("../../../../examples/modules", import.meta.url));
const team = ["codex-1", "codex-2", "codex-3"].map((name) => ({ name, model: null }));
const seats = team.map(({ name }) => ({ name, member_id: `i_${name}` }));
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true }); });
const folder = async (name: string, text: string) => {
  const dir = await mkdtemp(join(tmpdir(), "sharednet-own-"));
  dirs.push(dir);
  await writeFile(join(dir, name), text);
  return dir;
};
const message = (sequence: number, name: string, content: string) => ({ sequence, content, sender: { name, member_id: `i_${name}` } });

describe("--message-routing ./file", () => {
  it("wakes whom examples/modules/questions.py says, and asks it once about each message", async () => {
    const own = await openRouting("./questions.py", team, EXAMPLES), routing = new OwnRouting(own, () => team, () => undefined);
    expect(own.tell).toContain("wakes everybody");
    const wakes = (sequence: number, text: string) => routing.wakes(message(sequence, "codex-1", text));
    expect(await wakes(2, "@codex-2 the parser is in")).toEqual(["codex-2"]);
    expect(await wakes(3, "who has the parser?")).toEqual(["codex-1", "codex-2", "codex-3"]);
    expect(await wakes(4, "the parser is in")).toEqual([]);
    expect(routing.wakes(message(4, "codex-1", "the parser is in"))).toBe(wakes(4, "the parser is in"));
  });

  it("leaves what the runner says to the runner: a check's result still wakes everybody", () => {
    const wake = { wake_id: "w", fired: ["message"], from: 1, through: 3, messages: [message(2, "codex-1", "news"), { sequence: 3, content: "the check failed", sender: { name: "runner", member_id: "" } }] };
    expect(routeWake(wake as never, { name: "codex-2" }, seats, "own", () => false).messages.map(({ sequence }) => sequence)).toEqual([3]);
    expect(routeWake(wake as never, { name: "codex-2" }, seats, "own", () => true).messages.map(({ sequence }) => sequence)).toEqual([2, 3]);
  });

  it("wakes everybody when the file breaks in the middle of a run, and says so once", async () => {
    const dir = await folder("r.py", `import json, sys
asked = json.load(sys.stdin)
print(json.dumps({"wake": ["codex-9"] if "boom" in asked.get("message", {}).get("text", "") else []}))`);
    const said: string[] = [], routing = new OwnRouting(await openRouting("./r.py", team, dir), () => team, (line) => said.push(line));
    expect(await routing.wakes(message(2, "codex-1", "boom"))).toBeNull();
    expect(await routing.wakes(message(2, "codex-1", "boom"))).toBeNull();
    expect(said).toEqual(['#2 wakes everybody: --message-routing ./r.py: "codex-9" is not on the team: codex-1, codex-2, codex-3.']);
  });

  it("is refused before a Room opens when it does not say whom a message wakes", async () => {
    await expect(openRouting("./r.py", team, await folder("r.py", "print('{}')"))).rejects.toThrow(/has to answer \{"wake": \[names\]\}, and it answered \{\}/u);
  });
});

describe("--message-schema ./file", () => {
  it("refuses what examples/modules/evidence.py refuses, in a seat that has only its environment", async () => {
    const own = (await openMessageSchema("./evidence.py", team, EXAMPLES)) as OwnSchema, modules: HarnessModules = { ...DEFAULT_MODULES, messageSchema: own };
    const given = seatEnvironment(modules, "codex-1", team)[1]!.replace("SHAREDNET_MESSAGE_SCHEMA=", ""), warned: string[] = [];
    const says = (text: string) => refusedByOwn(given, text, (line) => warned.push(line));
    expect(await says("the parser is done")).toContain("Add how you checked it");
    expect(await says("the parser is done\nChecked: pytest -q -> 12 passed")).toBeNull();
    expect(await says("I take the parser")).toBeNull();
    expect(warned).toEqual([]);
    expect(roomRules({ seat: { driver: "codex", model: null, name: "codex-1" }, seats: team.map((one) => ({ driver: "codex" as const, ...one })), modules }).join("\n")).toContain("refuses the message without it");
    expect(isDefaultModules(modules)).toBe(false);
    // The record names the file and its version, and does not hold its code.
    expect(describeModules(modules).protocol).toEqual({ program: "./evidence.py", sha256: expect.stringMatching(/^[0-9a-f]{64}$/u), tell: own.tell });
  });

  it("lets a message through when the file cannot run there, and tells the agent", async () => {
    const warned: string[] = [], given = JSON.stringify({ program: "./x.py", argument: null, code: Buffer.from("raise SystemExit(3)").toString("base64"), from: "codex-1", team });
    expect(await refusedByOwn(given, "hello", (line) => warned.push(line))).toBeNull();
    expect(warned.join("")).toContain("posted without its check: --message-schema ./x.py: it failed: exit 3");
  });
});

describe("--topology ./file", () => {
  it("draws the tree of examples/modules/tree.py", async () => {
    const drawn = await drawTopology(parseTopology("./tree.py:2"), team, EXAMPLES);
    expect(reachesOf(team.map(({ name }) => name), drawn)).toEqual({ "codex-1": ["codex-2", "codex-3"], "codex-2": ["codex-1"], "codex-3": ["codex-1"] });
  });
});
