// @vitest-environment node

import { describe, expect, it } from "vitest";

import { apart, firstTurnNote, isFirstTurn, Relay } from "./first-turn.ts";

const settled = () => new Promise((resolve) => setImmediate(resolve));

describe("how the goal reaches the seats (--first-turn)", () => {
  it("knows its three values, and which of them keep a seat's first turn out of the Room", () => {
    expect(["room", "alone", "relay", "later"].map(isFirstTurn)).toEqual([true, true, true, false]);
    expect([undefined, "room", "alone", "relay"].map((value) => apart(value as "room" | undefined))).toEqual([false, false, true, true]);
  });

  it("tells who comes after others that work lies there, and gives them no part of it", () => {
    expect(firstTurnNote("/work", "ada")).toContain("nobody does any part of it for you");
    expect(firstTurnNote("/work", "ada", 1)).toContain("Another has taken this goal before you, and what they made lies in this directory");
    expect(firstTurnNote("/work", "ada", 2)).toContain("2 others have taken this goal before you, one after another, and what they made");
    for (const before of [0, 1, 2]) {
      expect(firstTurnNote("/work", "ada", before)).toContain("the Room opens to you");
      expect(firstTurnNote("/work", "ada", before)).toContain("Your name is ada");
      expect(firstTurnNote("/work", "ada", before)).not.toMatch(/codex|sharednet|role|assign/i);
    }
  });

  it("begins a seat's turn when the one before it has passed on, once, whatever is said again", async () => {
    const relay = new Relay(["a", "b", "c"]);
    const began: string[] = [];
    const all = ["c", "b", "a"].map(async (name) => { await relay.turn(name); began.push(name); });
    await settled();
    expect(began).toEqual(["a"]);
    relay.pass("a");
    relay.pass("a");
    await settled();
    expect(began).toEqual(["a", "b"]);
    let over = false;
    const ended = relay.over().then(() => { over = true; });
    relay.pass("b");
    await Promise.all(all);
    expect(over).toBe(false);
    relay.pass("c");
    await ended;
    expect(began).toEqual(["a", "b", "c"]);
    expect(["a", "b", "c", "nobody"].map((name) => relay.before(name))).toEqual([0, 1, 2, 0]);
  });
});
