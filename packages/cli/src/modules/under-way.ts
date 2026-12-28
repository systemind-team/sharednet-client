/**
 * With `--workspaces own`: which of the team's work is not in the workspace yet. What a seat does comes in when its turn ends. So
 * whoever says that the goal is met speaks of work that may still be on its way: their own, and that of the others, of which they
 * know what was said in the Room. Such a line counts once all is in that was under way when it was said: turns that ran then, turns
 * that were being merged, and turns that had been refused, until their seats have settled that or leave it as it is.
 *
 * Nobody is waited for without end. A turn that goes on after the line has ten minutes; a seat that was told of a refusal, ten
 * minutes from its last sign of life, and one whose harness fails again and again gives none.
 */
export const PATIENCE_MS = 600_000;

/**
 * `turn`: the last one it started; `clear`: the last one up to which all it did is in, or was left out for good. `told`: what it was last
 * told, and `knows`: the first turn that began with that.
 */
interface Seat { turn: number; clear: number; merging: number; owes: boolean; told: string; knows: number; down: boolean; gone: boolean; sign: number }

export class UnderWay {
  private readonly seats: Map<string, Seat>;
  private readonly now: () => number;

  constructor(seats: readonly string[], now: () => number) {
    this.now = now;
    this.seats = new Map();
    for (const name of seats) this.joins(name);
  }

  /** A seat of the run, from its start or brought in later (`--recruit`). */
  joins(name: string): void {
    this.seats.set(name, { turn: 0, clear: 0, merging: 0, owes: false, told: "", knows: 0, down: false, gone: false, sign: 0 });
  }

  private of(name: string): Seat {
    return this.seats.get(name)!;
  }

  /** `prompt`: what the turn begins with. A seat that is told of a refusal may have its next prompt already, and hears of it a turn later. */
  starts(name: string, turn: number, prompt: string): void {
    const seat = this.of(name);
    seat.turn = turn;
    if (seat.knows === Infinity && prompt.includes(seat.told)) seat.knows = turn;
    this.seen(name);
  }

  /** A line of its harness, say. */
  seen(name: string): void {
    const seat = this.of(name);
    if (!seat.down) seat.sign = this.now();
  }

  /** Its turns or waits fail, or work again. */
  down(name: string, down: boolean): void {
    this.of(name).down = down;
  }

  /** It takes no more turns: what it has not brought in by now it never will. */
  gone(name: string): void {
    this.of(name).gone = true;
  }

  /** A turn of its is on its way into the workspace, until `work` is done. */
  async merging<T>(name: string, work: Promise<T>): Promise<T> {
    const seat = this.of(name);
    seat.merging += 1;
    try {
      return await work;
    } finally {
      seat.merging -= 1;
    }
  }

  /** What it did up to this turn is in the workspace, or stays out of it. */
  settled(name: string, turn: number): void {
    const seat = this.of(name);
    seat.clear = Math.max(seat.clear, turn);
    seat.owes = false;
  }

  /** It is told of something that it has to answer to, first of all that a turn of its is not in. */
  told(name: string, what: string): void {
    const seat = this.of(name);
    seat.owes = true;
    seat.told = what;
    seat.knows = Infinity;
    seat.sign = this.now();
  }

  /** Whether this turn of its began with what it was last told: how the turn leaves that is the seat's answer. */
  knew(name: string, turn: number): boolean {
    return turn >= this.of(name).knows;
  }

  /** Its turn ended with what it was told before unchanged. */
  left(name: string, turn: number): void {
    if (this.knew(name, turn)) this.settled(name, turn);
  }

  /** Asked when a line would end the goal: whose work of all that is under way now is still not in, each time the answer is called. */
  out(): () => string[] {
    const since = this.now(), upTo = [...this.seats].filter(([, seat]) => seat.clear < seat.turn).map(([name, { turn }]) => ({ name, turn }));
    return () => upTo.filter(({ name, turn }) => {
      const seat = this.of(name);
      if (seat.clear >= turn) return false;
      if (seat.merging > 0) return true;
      return !seat.gone && this.now() - (seat.owes || seat.down ? seat.sign : since) < PATIENCE_MS;
    }).map(({ name }) => name);
  }
}
