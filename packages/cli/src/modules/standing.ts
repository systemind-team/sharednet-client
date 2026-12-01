/**
 * `goal run --said-by all --claims standing`: a seat's completion claim is a state, not its latest message. Off unless
 * asked for; without it a claim stands only while it is the seat's latest line, as `--said-by all` has always meant
 * (docs/decisions/2026-11-29-goal-run-is-a-reliable-pipe.md, D6).
 *
 *  - A claim stands from the line that makes it until the seat takes it back with a line that begins with NOT and then
 *    the claim ("NOT DONE: the lexer still fails"). Whatever else it says leaves the claim standing.
 *  - A seat whose claim stands rests. @all, lines that name nobody and the end of its own rest (`--loop self`) no longer
 *    start its turns; a line that names it does. That turn is handed the lines that name it, not the ones that piled up
 *    while it rested: it is told how many there were and how to read them.
 *  - Every wake, of any seat, ends with the roster: whose claim stands, and the start of the last thing each seat said.
 *  - The Room ends when every seat's claim stands and no turn has run for QUIET_MS.
 *
 * Why: under the literal rule a seat that answers anyone must claim again, and with mentions-only routing every @all
 * wakes every seat. In 64-seat SWE-sweep teams 78–99% of turns came after a seat's claim, most of them only another
 * claim or nothing; each is a full model call that rereads the whole session.
 */
import { localError } from "../errors.ts";
import { mentions } from "../triggers.ts";

export type Claims = "standing";

export function parseClaims(raw: string | undefined): Claims | undefined {
  if (raw === undefined) return undefined;
  if (raw === "standing") return "standing";
  throw localError("invalid_arguments", "--claims is standing; left out, a claim stands only while it is the seat's latest line.");
}

/**
 * How long no turn may have run before a Room in which every claim stands ends. A line that names a resting seat
 * reaches its wait within a few seconds; this lets that turn, and whatever it names in turn, start first.
 */
export const QUIET_MS = 15_000;
/** How much of a seat's latest line the roster shows. */
const EXCERPT_CHARACTERS = 80;

export interface RoomLine {
  sequence: number;
  content: string;
  sender_instance_id?: string;
  sender?: { member_id?: string; name?: string | null };
}

/** A line that takes a claim back: NOT, then something that is itself a claim. */
export function isWithdrawal(content: string, isClaim: (content: string) => boolean): boolean {
  const rest = /^\s*NOT\s+([\s\S]+)$/iu.exec(content);
  return rest !== null && isClaim(rest[1]!);
}

/** Whether a line names this seat itself (`@codex-3`, or its member id); @all does not. */
export function namesSeat(content: string, seat: { name: string; member_id?: string | null }): boolean {
  return mentions(content, { memberId: seat.member_id ?? "", name: seat.name });
}

/** The word a claim begins with, for the sentence that says how to take it back: DONE for `said /^DONE\b/` or `said DONE`. */
export function claimWord(until: readonly string[]): string | null {
  for (const trigger of until) {
    if (!trigger.startsWith("said ")) continue;
    const said = trigger.slice(5);
    const pattern = /^\/(.+)\/[a-z]*$/su.exec(said);
    if (!pattern) return said;
    const word = /^\^(?:\\s\*)?([A-Za-z0-9][A-Za-z0-9 _!.-]*?)(?:\\b|(?:\\s\*)?\$)?$/u.exec(pattern[1]!);
    if (word) return word[1]!;
  }
  return null;
}

/** What the opening says of a claim under this option, in place of the literal rule's sentence. */
export function standingRule(input: { imperative: string; word: string | null; seat: string; selfLoop: boolean }): string {
  const back = input.word === null ? "a message that begins with NOT and then your claim" : `a message that begins with NOT ${input.word}`;
  const quiet = input.selfLoop ? "the end of your rest, @all and lines that name nobody" : "@all and lines that name nobody";
  return [
    `${input.imperative} in the Room only when you believe the goal is met.`,
    `Your claim then stands until you take it back with ${back}; nothing else you say takes it back.`,
    `While it stands you rest: ${quiet} no longer start your turns, and a line that names you (@${input.seat}) does.`,
    "The Room ends when every agent's claim stands and no turn is running.",
  ].join(" ");
}

function excerpt(content: string): string {
  const line = content.trim().split("\n")[0]!.replace(/\s+/gu, " ");
  return [...line].length <= EXCERPT_CHARACTERS ? line : `${[...line].slice(0, EXCERPT_CHARACTERS).join("")}…`;
}

/**
 * Whose claim stands and what each seat said last, kept by the runner from the Room's log as it reads it. The runner
 * asks it whom to wake, what to add to a wake, and whether the Room may end.
 */
export class ClaimBoard {
  private readonly names = new Map<string, string>();
  private readonly order: string[];
  private readonly standing = new Set<string>();
  private readonly latest = new Map<string, { sequence: number; content: string }>();
  /** Goes up whenever a claim starts or stops standing. */
  version = 0;
  /** The last claim said, by any seat: what a Room that ends on the claims reports. */
  lastClaim: { seat: string; sequence: number; content: string } | null = null;

  private readonly isClaim: (content: string) => boolean;

  constructor(seats: ReadonlyArray<{ name: string; member_id?: string | null }>, isClaim: (content: string) => boolean) {
    this.isClaim = isClaim;
    this.order = seats.map((seat) => seat.name);
    for (const seat of seats) if (seat.member_id) this.names.set(seat.member_id, seat.name);
  }

  /** Reads one line of the Room. Returns what it did to its speaker's claim, or null for a line that left it as it was. */
  see(line: RoomLine): "claim" | "withdraw" | null {
    const name = this.names.get(line.sender_instance_id ?? line.sender?.member_id ?? "");
    if (name === undefined) return null;
    this.latest.set(name, { sequence: line.sequence, content: line.content });
    if (isWithdrawal(line.content, this.isClaim)) {
      if (!this.standing.delete(name)) return null;
      this.version += 1;
      return "withdraw";
    }
    if (!this.isClaim(line.content)) return null;
    this.lastClaim = { seat: name, sequence: line.sequence, content: line.content };
    if (!this.standing.has(name)) {
      this.standing.add(name);
      this.version += 1;
    }
    return "claim";
  }

  stands(name: string): boolean {
    return this.standing.has(name);
  }

  get count(): number {
    return this.standing.size;
  }

  allStand(): boolean {
    return this.order.length > 0 && this.order.every((name) => this.standing.has(name));
  }

  /** The roster at the end of a wake: one line per seat, the woken one marked. */
  roster(you: string): string {
    const lines = this.order.map((name) => {
      const said = this.latest.get(name);
      return `${this.standing.has(name) ? "[stands] " : ""}${name}${name === you ? " (you)" : ""}: ${said ? `#${said.sequence} ${excerpt(said.content)}` : "nothing said yet"}`;
    });
    return [`Where the team stands now ([stands]: that agent's claim stands; then the start of the last thing each said in the Room):`, ...lines].join("\n");
  }
}

/** What a resting seat is told when a line names it: those lines, how much else was said, and that its claim stands. */
export function restingWakePrompt(input: {
  named: ReadonlyArray<{ sequence: number; content: string; sender?: { member_id?: string; name?: string | null } }>;
  others: number;
  from: number;
  through: number;
  word: string | null;
}): string {
  const lines = input.named.map((message) => `#${message.sequence} ${message.sender?.name ?? message.sender?.member_id ?? "someone"}: ${message.content}`);
  return [
    `Your claim stands and you were resting. Since your last turn you were named in the Room (#${input.from + 1} to #${input.through}):`,
    ...lines,
    ...(input.others === 0
      ? []
      : ["", `${input.others} other ${input.others === 1 ? "line was" : "lines were"} said meanwhile and ${input.others === 1 ? "is" : "are"} not shown here: \`sharednet read --after ${input.from} --limit 50 --json\` reads from there, \`sharednet read --last 30 --json\` the latest.`]),
    "",
    `Your claim still stands: after this turn you rest again, unless you take it back with ${input.word === null ? "NOT and then your claim" : `NOT ${input.word}`}.`,
  ].join("\n");
}
