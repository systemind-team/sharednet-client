import { describe, expect, it } from "vitest";
import { checkMessage, taskMessage } from "../board-controls.ts";
import { NAMES_MD, NamesView, WINDOW_MS, actLine, parseView } from "./names-view.ts";
import type { RoomLine } from "./runner-view.ts";

/**
 * `--view names`: one log, one name tree. A seat is on a name it claimed or wrote under in the last 10 minutes, never on one it
 * only opened; a record reaches those on its name; a seat on no name is offered one; the board lists names and agents.
 */
const MIN = 60_000;
const FILES = ["lib/system/io.nim", "lib/system/ansi_c.nim", "lib/pure/os.nim", "compiler/sem.nim", "doc/intro.md", "config/config.go", "plumbing/format/config/decoder.go"];
const member = (name: string) => `i_${name.replace(/-/g, "")}`;
let sequence = 1;
const line = (name: string, content: string): RoomLine => ({ sequence: ++sequence, content, sender: { member_id: member(name), name }, sender_instance_id: member(name) });
const write = (path: string) => JSON.stringify({ type: "item.completed", item: { type: "file_change", changes: [{ path: `/workspace/${path}`, kind: "update" }] } });
const run = (command: string) => JSON.stringify({ type: "item.started", item: { type: "command_execution", command } });
const post = (name: string, content: string) => ({ content, sender: { member_id: member(name), name } });

function team(seats: Array<[string, string]>, files = FILES, ownCopies = false) {
  const clock = { now: 0 }, standing = new Set<string>();
  const view = new NamesView(seats.map(([name, model]) => ({ name, member_id: member(name), model })), {
    now: () => clock.now, isClaim: (text) => /^DONE\b/.test(text), stands: (name) => standing.has(name), workspaces: ["/workspace"], files, effort: "xhigh", ownCopies,
  });
  return { view, clock, standing };
}

describe("who is on a name", () => {
  it("is who claimed it or wrote under it in the last 10 minutes; who only opened it is not", () => {
    const { view, clock } = team([["luna-1", "luna"], ["luna-2", "luna"], ["astra-1", "astra"]]);
    view.room(line("luna-1", taskMessage("claim", "lib/system")));
    view.harness("luna-2", write("lib/pure/os.nim"));
    view.harness("astra-1", run("cat compiler/sem.nim"));
    expect(view.isOn("luna-1", "lib/system/io.nim")).toBe(true);
    expect(view.isOn("luna-2", "lib/pure")).toBe(true);
    expect(view.isOn("astra-1", "compiler/sem.nim")).toBe(false);
    expect(view.onNames("astra-1")).toEqual([]);
    clock.now += WINDOW_MS + 1;
    expect([view.isOn("luna-2", "lib/pure"), view.isOn("luna-1", "lib/system")]).toEqual([false, true]);
  });

  it("hands a record to those on its name: an act by its name, a post by the paths it gives or else by its sender's names", () => {
    const { view } = team([["luna-1", "luna"], ["luna-2", "luna"], ["astra-1", "astra"]]);
    view.room(line("luna-1", taskMessage("claim", "lib/system")));
    view.harness("luna-2", write("config/config.go"));
    view.harness("astra-1", run("cat lib/system/io.nim"));
    // An act on a name under the claim reaches its claimant, not one who only opened there, nor its own sender.
    const check = post("luna-2", checkMessage("lib/system/io.nim", { command: "koch tests", exit_code: 1, tail: "2 failed", snapshot: null, turn: 3 }));
    expect(["luna-1", "luna-2", "astra-1"].filter((seat) => view.touches(seat, check))).toEqual(["luna-1"]);
    // A path, or a file's name that lands once, is a name; a plain word is not.
    expect(view.touches("luna-1", post("astra-1", "io.nim readLine is off by one"))).toBe(true);
    expect(view.touches("luna-2", post("astra-1", "the config parser is slow"))).toBe(false);
    expect(view.touches("luna-2", post("astra-1", "the config/ parser is slow"))).toBe(true);
    // Giving no name, a post is on its sender's names: luna-2 is on config/config.go, which nobody else is on.
    expect(["luna-1", "astra-1"].some((seat) => view.touches(seat, post("luna-2", "half done, back soon")))).toBe(false);
    expect(view.touches("luna-2", post("astra-1", "half done, back soon"))).toBe(false);
    // A merge of these paths is told to those on them, never to the seat whose turn it was.
    expect(view.onPaths(["lib/system/io.nim", "config/config.go"], "luna-2")).toEqual(["luna-1"]);
  });

  it("with own copies, ties seats by their claims only: a write is its writer's until its turn merges", () => {
    const { view } = team([["luna-1", "luna"], ["luna-2", "luna"], ["luna-3", "luna"]], FILES, true);
    view.harness("luna-1", write("lib/system/io.nim"));
    view.harness("luna-2", write("lib/system/io.nim"));
    view.room(line("luna-3", taskMessage("claim", "lib/system")));
    // Two seats mending the same file in their own copies are not handed each other's posts; the claimant is.
    expect(["luna-2", "luna-3"].filter((seat) => view.touches(seat, post("luna-1", "fixed it, check io.nim")))).toEqual(["luna-3"]);
    expect(["luna-2", "luna-3"].filter((seat) => view.touches(seat, post("luna-1", "half done")))).toEqual(["luna-3"]);
    expect(view.onPaths(["lib/system/io.nim"], "luna-1")).toEqual(["luna-3"]);
    // A seat writing is still on something, so it is offered nothing.
    expect(view.offer().map((offer) => offer.seat)).toEqual([]);
  });
});

describe("offers", () => {
  it("offer a seat on no name the shallowest names nobody has opened or written under, one each, never the whole tree", () => {
    const { view, clock } = team([["luna-1", "luna"], ["luna-2", "luna"]]);
    const first = view.offer();
    expect(first.map((offer) => offer.seat).sort()).toEqual(["luna-1", "luna-2"]);
    expect(first.every((offer) => ["compiler", "config", "doc", "lib", "plumbing"].includes(offer.name))).toBe(true);
    expect(first[0]!.name).not.toBe(first[1]!.name);
    expect(first[0]!.text).toMatch(new RegExp(`^@${first[0]!.seat} Offered to you: ${first[0]!.name} \\(nobody has opened or written anything under it\\)\\. \`sharednet task claim ${first[0]!.name}\``));
    // Kept: nothing new while nobody else claims or writes it.
    expect(view.offer()).toEqual([]);
    // Someone else claims what one seat was offered: that seat gets another (here the one the claimant held and dropped).
    const [a, b] = first;
    view.room(line(b!.seat, taskMessage("claim", a!.name)));
    clock.now += 1;
    const again = view.offer();
    expect(again.map((offer) => offer.seat)).toEqual([a!.seat]);
    expect(again[0]!.name).not.toBe(a!.name);
    expect(view.json().seats.find((seat) => seat.name === b!.seat)!.offered).toBeNull();
  });

  it("go deeper once a name has been opened, and pass over names someone is on", () => {
    const { view } = team([["luna-1", "luna"], ["luna-2", "luna"], ["luna-3", "luna"], ["luna-4", "luna"], ["luna-5", "luna"], ["luna-6", "luna"]]);
    view.harness("luna-1", run("cat lib/system/io.nim"));
    view.room(line("luna-2", taskMessage("claim", "doc")));
    view.room(line("luna-3", taskMessage("claim", "plumbing/format/config/decoder.go")));
    // luna-1 only opened: it is on no name. lib is touched, so its parts come up; doc is claimed. The name `config` covers
    // plumbing/format/config/decoder.go too, which is claimed, so of config only what nobody is on comes up.
    const names = view.offer().map((offer) => offer.name).sort();
    expect(names).toEqual(["compiler", "config/config.go", "lib/pure", "lib/system/ansi_c.nim"]);
  });

  it("offer first a name another model looked at and left, once to each model; a seat whose DONE stands, once", () => {
    const files = ["compiler/sem.nim", "doc/intro.md", "lib/pure/os.nim"];
    const early = team([["luna-1", "luna"], ["astra-1", "astra"]], files);
    early.view.harness("luna-1", run("cat compiler/sem.nim"));
    early.clock.now += 5 * MIN;
    // Not yet left: something moved under it within 10 minutes.
    expect(early.view.offer().find((offer) => offer.seat === "astra-1")?.name).not.toBe("compiler/sem.nim");
    const fresh = team([["luna-1", "luna"], ["luna-2", "luna"], ["astra-1", "astra"]], files);
    fresh.view.harness("luna-1", run("cat compiler/sem.nim"));
    fresh.clock.now += 11 * MIN;
    fresh.view.harness("luna-1", write("lib/pure/os.nim"));   // luna-1 has moved on, and is on a name
    const offers = fresh.view.offer();
    const astra = offers.find((offer) => offer.seat === "astra-1")!;
    expect(astra.name).toBe("compiler/sem.nim");
    expect(astra.text).toContain("looked at by luna-1 (luna); nothing opened, written or checked under it for 11 min");
    // The same model gets no second look of its own kind: luna-2 is offered what nobody has touched.
    expect(offers.find((offer) => offer.seat === "luna-2")!.name).toBe("doc");
    // Once to each model: astra-1 takes doc and gives it back; compiler/sem.nim is not offered to an astra again.
    fresh.view.room(line("astra-1", taskMessage("claim", "doc")));
    fresh.view.offer();
    fresh.view.room(line("astra-1", taskMessage("release", "doc")));
    expect(fresh.view.offer().find((offer) => offer.seat === "astra-1")?.name).not.toBe("compiler/sem.nim");
    // A seat whose DONE stands is offered once; given to someone else, it is not offered another.
    const done = team([["luna-1", "luna"], ["luna-2", "luna"]], ["a/x", "b/y", "c/z"]);
    done.standing.add("luna-1");
    const once = done.view.offer().find((offer) => offer.seat === "luna-1")!;
    done.view.harness("luna-2", write(`${once.name}/${once.name === "a" ? "x" : once.name === "b" ? "y" : "z"}`));
    done.clock.now += 1;
    expect(done.view.offer().filter((offer) => offer.seat === "luna-1")).toEqual([]);
    // Its claim taken back, it is like any other seat on no name again.
    done.standing.delete("luna-1");
    expect(done.view.offer().filter((offer) => offer.seat === "luna-1")).toHaveLength(1);
  });
});

describe("the board and the wake", () => {
  it("lists the names something happened on and one line per agent, with no counts; a name nothing moves on stalls", () => {
    const { view, clock } = team([["luna-1", "luna"], ["astra-1", "astra"]]);
    view.turn("luna-1", true);
    view.room(line("luna-1", taskMessage("claim", "lib/system")));
    view.room(line("luna-1", taskMessage("note", "lib/system", "io.nim reads one byte short")));
    view.harness("luna-1", write("lib/system/io.nim"));
    view.room(line("luna-1", checkMessage("lib/system", { command: "koch tests lib/system", exit_code: 1, tail: "ok tio\n2 failed: tio, tstrutils", snapshot: "3f2a9c1d0e3f2a9c1d0e3f2a9c1d0e3f2a9c1d0e", turn: 6 })));
    clock.now += 2 * MIN;
    const md = view.table();
    expect(md).toContain("- T1 lib/system; on it: luna-1 (claimed 2 min ago, wrote 2 min ago); last change luna-1, lib/system/io.nim, 2 min ago; check by luna-1 `koch tests lib/system`: exit 1, \"2 failed: tio, tstrutils\" (2 min ago, turn 6, snapshot 3f2a9c1d0e); note (luna-1): \"io.nim reads one byte short\"");
    expect(md).toContain("- luna-1 (luna, xhigh): in a turn for 2 min; on lib/system, lib/system/io.nim");
    expect(md).toContain("- astra-1 (astra, xhigh): not started");
    // Names nothing happened on are not listed.
    expect(md).not.toContain("compiler");
    expect(md).not.toMatch(/merges|checks run|\d+ done/);
    clock.now += WINDOW_MS;
    expect(view.json().names.find((name) => name.name === "lib/system")!.stalled).toBe(true);
    expect(view.table()).toContain("stalled: nothing opened, written or checked under it for 10 min or more");
  });

  it("adds one line to a wake, and shows an act as what it did", () => {
    const { view } = team([["luna-1", "luna"]]);
    expect(view.digest("luna-1")).toBe(`The whole tree: ${NAMES_MD}.`);
    expect(view.digest("luna-1", [1, 2, 3])).toBe(`New elsewhere: 3 posts, \`sharednet read\`. The whole tree: ${NAMES_MD}.`);
    expect(actLine(taskMessage("claim", "lib/system"))).toBe("claim lib/system");
    expect(actLine(taskMessage("note", "lib/system", "half"))).toBe("note on lib/system: half");
    expect(actLine(checkMessage("lib", { command: "make", exit_code: 2, tail: "error: x", snapshot: "abcdef0123456789", turn: 4 }))).toBe("check on lib, `make`: exit 2 (turn 4, snapshot abcdef0123)\nerror: x");
    expect(actLine("plain words")).toBe("plain words");
    expect([parseView(undefined), parseView("names")]).toEqual([undefined, "names"]);
    expect(() => parseView("own")).toThrow("--view is names.");
  });
});
