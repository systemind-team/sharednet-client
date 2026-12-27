import { describe, expect, it } from "vitest";
import { PATIENCE_MS, UnderWay } from "./under-way.ts";

const MINUTE = 60_000;

/** Two seats, each in its first turn, and a clock that goes on when it is told to. */
function team(...names: string[]) {
  let at = 0;
  const underWay = new UnderWay(names.length ? names : ["a", "b"], () => at);
  const later = (ms: number) => void (at += ms);
  const starts = (seat: string, turn: number, prompt = "Carry on.") => underWay.starts(seat, turn, prompt);
  /** A turn on its way into the workspace, until what is given back is called. */
  const merging = (seat: string) => {
    let done: () => void = () => undefined;
    const work = underWay.merging(seat, new Promise<void>((resolve) => (done = resolve)));
    return async () => {
      done();
      await work;
    };
  };
  return { underWay, starts, later, merging };
}

describe("what of the team's work is not in the workspace yet", () => {
  it("waits for every turn that was under way, in the order of the seats, until its work is in", async () => {
    const { underWay, starts, merging } = team();
    starts("b", 1);
    starts("a", 1);
    const out = underWay.out();
    expect(out()).toEqual(["a", "b"]);
    const done = merging("a");
    expect(out()).toEqual(["a", "b"]);
    underWay.settled("a", 1);
    await done();
    expect(out()).toEqual(["b"]);
    underWay.settled("b", 1);
    expect(out()).toEqual([]);
  });

  it("waits neither for a seat that has started nothing, nor for a turn that starts after the line", () => {
    const { underWay, starts } = team();
    starts("a", 1);
    underWay.settled("a", 1);
    const out = underWay.out();
    expect(out()).toEqual([]);
    starts("a", 2);
    starts("b", 1);
    expect(out()).toEqual([]);
    // Whoever says it now speaks of these too.
    expect(underWay.out()()).toEqual(["a", "b"]);
  });

  it("waits for a turn that goes on for ten minutes after the line, and for one that is being merged as long as that takes", async () => {
    const { underWay, starts, later, merging } = team();
    starts("a", 1);
    starts("b", 1);
    const out = underWay.out(), done = merging("b");
    later(PATIENCE_MS - 1);
    // A turn that shows life is no reason to wait longer: it may go on for hours.
    underWay.seen("a");
    expect(out()).toEqual(["a", "b"]);
    later(1);
    expect(out()).toEqual(["b"]);
    later(60 * MINUTE);
    expect(out()).toEqual(["b"]);
    await done();
    expect(out()).toEqual([]);
  });

  it("waits for a seat that was told of a refusal until it has settled that, ten minutes from its last sign of life", () => {
    const { underWay, starts, later } = team();
    starts("a", 1);
    underWay.told("a", "your turn is not in");
    const out = underWay.out();
    later(PATIENCE_MS - 1);
    expect(out()).toEqual(["a"]);
    starts("a", 2);
    later(PATIENCE_MS - 1);
    expect(out()).toEqual(["a"]);
    underWay.seen("a");
    later(PATIENCE_MS - 1);
    expect(out()).toEqual(["a"]);
    underWay.settled("a", 2);
    expect(out()).toEqual([]);

    starts("a", 3);
    underWay.told("a", "your turn is not in");
    const silent = underWay.out();
    later(PATIENCE_MS);
    expect(silent()).toEqual([]);
  });

  it("takes a refusal for left as it is only when the turn that ends so began with what the seat was told", () => {
    const { underWay, starts } = team();
    starts("a", 1);
    // Its next turn has begun before it is told of the last one; and the one after that with what was said to it before.
    starts("a", 2);
    underWay.told("a", "your turn 1 is not in");
    const out = underWay.out();
    underWay.left("a", 2);
    expect(out()).toEqual(["a"]);
    starts("a", 3, "New in the Room: have a look");
    underWay.left("a", 3);
    expect(out()).toEqual(["a"]);
    starts("a", 4, "New in the Room: @a your turn 1 is not in");
    // One that breaks off begins again with the same, or with more; it is still told.
    starts("a", 5);
    expect([3, 4, 5].map((turn) => underWay.knew("a", turn))).toEqual([false, true, true]);
    underWay.left("a", 5);
    expect(out()).toEqual([]);
    // Told of something else, it has not heard of that yet.
    underWay.told("a", "your turn 5 is not in");
    expect(underWay.knew("a", 5)).toBe(false);
  });

  it("waits ten minutes for a seat whose turns fail one after the other, however often it tries, and on when it works again", () => {
    const { underWay, starts, later } = team();
    starts("a", 1);
    underWay.down("a", true);
    const out = underWay.out();
    for (let turn = 2; turn < 6; turn += 1) {
      later(PATIENCE_MS / 5);
      starts("a", turn);
      expect(out()).toEqual(["a"]);
    }
    later(PATIENCE_MS / 5);
    expect(out()).toEqual([]);

    underWay.down("a", false);
    starts("a", 6);
    underWay.told("a", "your turn is not in");
    expect(underWay.out()()).toEqual(["a"]);
  });

  it("waits for a seat that takes no more turns only while its last one is being merged", async () => {
    const { underWay, starts, merging } = team();
    starts("a", 1);
    starts("b", 1);
    const out = underWay.out(), done = merging("a");
    underWay.gone("a");
    underWay.gone("b");
    expect(out()).toEqual(["a"]);
    await done();
    expect(out()).toEqual([]);
  });

  it("no longer counts a turn as being merged when its merge has failed", async () => {
    const { underWay, starts } = team();
    starts("a", 1);
    const out = underWay.out();
    await expect(underWay.merging("a", Promise.reject(new Error("git is gone")))).rejects.toThrow("git is gone");
    underWay.settled("a", 1);
    expect(out()).toEqual([]);
  });
});
