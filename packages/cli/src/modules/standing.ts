/**
 * `goal run --said-by all`, `--claims standing` unless `--claims literal`: a claim stands until its seat takes it back, and
 * a seat whose claim stands is woken only by a line that names it. `literal` is the rule before it (D6): a claim stands
 * only while it is its seat's latest line.
 */
import { localError } from "../errors.ts";

export type Claims = "standing" | "literal";

export function parseClaims(raw: string | undefined): Claims | undefined {
  if (raw === undefined || raw === "standing" || raw === "literal") return raw;
  throw localError("invalid_arguments", "--claims is standing or literal.");
}

/** Once every claim stands, the Room ends when no turn has run for this long: a turn a seat was named into finishes first. */
export const QUIET_MS = 15_000;

/** The opening's sentence on claims under this option. */
export function standingRule(imperative: string): string {
  return `${imperative} in the Room only when you believe the goal is met. Your claim then stands until you begin a message with NOT followed by your claim; nothing else takes it back. While it stands you rest: only a line that names you wakes you. The Room ends when every agent's claim stands and no turn is running.`;
}

/** Added to the wake of a resting seat that was named: it is handed only the lines that name it. */
export function restingNote(others: number): string {
  return `Your claim stands.${others > 0 ? ` ${others} other ${others === 1 ? "line was" : "lines were"} said while you rested; \`sharednet read\` shows them.` : ""}`;
}

/**
 * Added to a wake once half of the claims stand and this seat's does not: a seat may take the last words of its turn for its
 * claim, end every turn with them, and have the whole Room wait for it.
 */
export function missingNote(imperative: string, standing: number, seats: number): string {
  return `${standing} of ${seats} agents' claims stand and yours does not, so the Room waits for you. If you have nothing left to do: ${imperative.charAt(0).toLowerCase()}${imperative.slice(1)} in the Room. What you write at the end of a turn is not said there.`;
}

/** How often the runner looks, without a model call, whether everybody rests while a claim is missing. */
export const STALL_LOOK_S = 30;

/** The wake of a seat whose claim is missing when nobody works any more: nothing that is said would ever wake it, and the Room would wait out its time. */
export function stalledNote(imperative: string, standing: number, seats: number): string {
  return `Nobody is working now, and the Room waits: ${standing} of ${seats} agents' claims stand, and yours is not among them. Carry on with what is left, naming whoever you need. If nothing is left: ${imperative.charAt(0).toLowerCase()}${imperative.slice(1)} in the Room. What you write at the end of a turn is not said there.`;
}

/** Whose claim stands, kept from the Room as the watcher reads it. A seat that never joined is not counted, as in `claimsByAll`. */
export class ClaimBoard {
  private readonly seats: Map<string, string>;
  private readonly standing = new Set<string>();
  /** Goes up whenever a claim is made, made again or taken back: a failed check asks for DONE again, and that has to run it again. */
  version = 0;

  constructor(seats: ReadonlyArray<{ name: string; member_id?: string | null }>) {
    this.seats = new Map(seats.flatMap((seat) => (seat.member_id ? [[seat.member_id, seat.name] as const] : [])));
  }

  /** What one line does to its speaker's claim: NOT followed by a claim takes it back; any other line leaves it. */
  see(line: { content: string; sender_instance_id?: string; sender?: { member_id?: string } }, isClaim: (text: string) => boolean): "claim" | "withdraw" | null {
    const name = this.seats.get(line.sender_instance_id ?? line.sender?.member_id ?? "");
    if (name === undefined) return null;
    const back = /^\s*NOT\s+([\s\S]+)$/iu.exec(line.content);
    if (back && isClaim(back[1]!)) {
      if (!this.standing.delete(name)) return null;
      this.version += 1;
      return "withdraw";
    }
    if (!isClaim(line.content)) return null;
    this.version += 1;
    this.standing.add(name);
    return "claim";
  }

  stands(name: string): boolean {
    return this.standing.has(name);
  }

  get count(): number {
    return this.standing.size;
  }

  /** How many are in the Room. */
  get of(): number {
    return this.seats.size;
  }

  allStand(): boolean {
    return this.seats.size > 0 && this.standing.size === this.seats.size;
  }
}
