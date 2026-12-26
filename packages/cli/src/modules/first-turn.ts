/**
 * Module slot: start. `goal run --first-turn room|alone|relay`: how the goal reaches the seats.
 *  - room: all at once, in the Room with the others (the reference setting);
 *  - alone: all at once, each by itself, with no word of the others; the Room opens to a seat when that turn ends;
 *  - relay: one after another, each by itself. A seat is told that others took the goal before it and that what they
 *    made lies in the workspace, and looks for what is still missing; when its turn ends the next one begins. The Room
 *    opens to all of them when the last has had its turn: who still looks for something is not to find the others at
 *    writing it up, for then it reads and does that too, and finds half as much.
 *
 * On four papers under review (2026-12-27, one model, one list of 643 weighty problems): one reader found 61 to 65%,
 * four in a relay 81%, and one that took the goal four times in a row 76 and 78%. So most of what a relay gains is
 * that the goal is taken again, not by whom.
 */
export type FirstTurn = "room" | "alone" | "relay";

export const isFirstTurn = (value: string): value is FirstTurn => value === "room" || value === "alone" || value === "relay";
/** Whether a seat's first turn is outside the Room. */
export const apart = (value: FirstTurn | undefined): value is "alone" | "relay" => value === "alone" || value === "relay";

/**
 * Said to a seat about its first turn; `before`: how many took the goal before it, in a relay. It is told its name: left to
 * guess, two seats sign the same one, and what one of them writes under it replaces what the other wrote.
 */
export function firstTurnNote(workspace: string, name: string, before = 0): string {
  const own = `Your name is ${name}: sign with it, and use it wherever the goal asks for your name. You work in this directory (${workspace}) in your own container.`;
  const until = "What it asks of all of you together waits until you have met: when you end this turn, the Room opens to you and the others who have the same goal.";
  if (before === 0) return `${own} This turn is yours alone: you are in no Room yet, nobody reads along, and nobody does any part of it for you. Do now what the goal asks of you by yourself, as if nobody else would, and go back to it for as long as going back still finds something. ${until}`;
  return `${own} ${before === 1 ? "Another has" : `${before} others have`} taken this goal before you, ${before === 1 ? "" : "one after another, "}and what they made lies in this directory and goes out as it is. You come fresh. See what is there, then look for yourself, at the thing itself and not only at what they say of it: what does their work still lack, what did ${before === 1 ? "that one" : "every one of them"} overlook or take for granted, and what do they say that is not so? Put in what you add the way the goal asks for it, and leave what is there already. Go back for as long as going back still finds something. This turn is yours alone: you are in no Room yet, and nobody reads along. ${until}`;
}

/** Whose turn it is in a relay: a seat's begins when the one before it has passed on. */
export class Relay {
  private readonly places: Array<{ name: string; over: Promise<void>; pass: () => void }>;

  constructor(names: readonly string[]) {
    this.places = names.map((name) => {
      let pass = () => {};
      const over = new Promise<void>((resolve) => { pass = resolve; });
      return { name, over, pass };
    });
  }

  before(name: string): number {
    return Math.max(0, this.places.findIndex((place) => place.name === name));
  }

  async turn(name: string): Promise<void> {
    await this.places[this.before(name) - 1]?.over;
  }

  /** When every seat has had its turn. */
  async over(): Promise<void> {
    await Promise.all(this.places.map((place) => place.over));
  }

  /** The seat has had its turn, or will have none. Said again, it changes nothing. */
  pass(name: string): void {
    this.places[this.before(name)]?.pass();
  }
}
