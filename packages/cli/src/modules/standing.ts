/**
 * `goal run --said-by all --claims standing`, off unless asked for: a claim stands until its seat takes it back, and a
 * seat whose claim stands is woken only by a line that names it. Without it, `--said-by all` keeps its literal rule (D6).
 */
import { localError } from "../errors.ts";

export type Claims = "standing";

export function parseClaims(raw: string | undefined): Claims | undefined {
  if (raw === undefined || raw === "standing") return raw;
  throw localError("invalid_arguments", "--claims is standing.");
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

/** Whose claim stands, kept from the Room as the watcher reads it. A seat that never joined is not counted, as in `claimsByAll`. */
export class ClaimBoard {
  private readonly seats: Map<string, string>;
  private readonly standing = new Set<string>();
  /** Goes up whenever a claim starts or stops standing. */
  version = 0;
  /** Told the seat each time a claim of its is seen to stand (islands join on it). */
  claimed: ((name: string) => void) | null = null;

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
    if (!this.standing.has(name)) this.version += 1;
    this.standing.add(name);
    this.claimed?.(name);
    return "claim";
  }

  /** The runner takes these seats' claims back: they rest no more, and claim again when they believe the goal is met. */
  drop(names: Iterable<string>): void {
    for (const name of names) if (this.standing.delete(name)) this.version += 1;
  }

  stands(name: string): boolean {
    return this.standing.has(name);
  }

  get count(): number {
    return this.standing.size;
  }

  allStand(): boolean {
    return this.seats.size > 0 && this.standing.size === this.seats.size;
  }
}
