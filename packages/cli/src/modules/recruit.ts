/**
 * Module slot: team, while the goal runs. `--recruit <N>`: every agent may ask for another one, and may leave.
 *
 * Both are ordinary messages in the Room. One that starts with `[recruit]` hands work over: the runner starts one more
 * agent, on the harness and model of whoever asked, with that message as its first task. One that starts with `[retire]`
 * is an agent's last: its container is stopped when its turn ends. N is how many the team may have had in all, those who
 * left included, so a team that grows by itself still has an end to what it can spend.
 *
 * Neither starts a turn for the others: a team of twenty would otherwise be woken by each other's comings and goings.
 * Everybody is told who came and who left with the next message that does wake them.
 *
 * Left out, nobody can ask, and a line that starts with these words is a line like any other.
 */
import { localError } from "../errors.ts";

export const RECRUIT_MARK = "[recruit]";
export const RETIRE_MARK = "[retire]";
/** What the runner says of the team; no turn starts for it. */
export const TEAM_MARK = "[team]";

export function parseRecruit(raw: string | undefined, start: number): number | null {
  if (raw === undefined) return null;
  const most = Number(raw);
  if (!/^\d+$/u.test(raw) || most <= start || most > 1_000) throw localError("invalid_arguments", `--recruit is how many agents the team may have had in all: more than the ${start} it starts with, and at most 1000.`);
  return most;
}

export type Staffing = { act: "recruit" | "retire"; text: string };

/** What a message asks of the team, or null. */
export function staffingOf(content: string): Staffing | null {
  const said = content.trimStart();
  for (const [act, mark] of [["recruit", RECRUIT_MARK], ["retire", RETIRE_MARK]] as const) {
    if (said.toLowerCase().startsWith(mark)) return { act, text: said.slice(mark.length).trim() };
  }
  return null;
}

/** Comings and goings: read by whoever reads the Room, and no reason to wake anybody. */
export function isStaffing(content: string): boolean {
  return staffingOf(content) !== null || content.trimStart().startsWith(TEAM_MARK);
}

/** The next free name of a driver: codex-5 after codex-4, whether or not codex-2 has left. */
export function nextName(driver: string, taken: Iterable<string>): string {
  const names = new Set(taken);
  for (let n = 1; ; n += 1) if (!names.has(`${driver}-${n}`)) return `${driver}-${n}`;
}

/** What every agent is told in its first prompt. */
export function recruitHelp(most: number, start: number): string[] {
  return [
    `The team can grow: it starts with ${start} and may have had ${most} members in all. When you find work that can go on beside yours and that nobody has, bring somebody in for it: say a message that starts with ${RECRUIT_MARK} and then hands the work over: what to do, which files are theirs, what to build on, and how they can tell that it is done. One message brings one agent. It joins within seconds, works in this same directory, starts on your message, and may bring in others as you may. Go on with your own work meanwhile. Do not recruit for what is quicker to do yourself.`,
    `When your part is done and you see nothing else worth doing, say a message that starts with ${RETIRE_MARK} and then what you leave behind; end your turn with it. You leave for good. If you may still be needed, only end your turn: you are woken when something is said. The last member cannot leave.`,
  ];
}

/** What a recruit is told besides the opening that everyone gets. */
export function recruitNote(by: string, task: string): string {
  return [`You join while the goal is under way. ${by} brought you in for this:`, "<task>", task, "</task>", "Read what has been said, look at what is there, then start on it. It is yours: nobody else has been asked to do it."].join("\n");
}

type Change = { seat: string; act: "joined" | "left"; by?: string; text: string };

/** Who came and who left, told to each member once, with the next prompt it gets anyway. */
export class Team {
  readonly most: number;
  /** Asked for and not refused, whether or not they are here yet. */
  had: number;
  private readonly changes: Change[] = [];
  private readonly told = new Map<string, number>();
  private readonly gone = new Set<string>();

  constructor(start: number, most: number) {
    [this.had, this.most] = [start, most];
  }

  get left(): number {
    return this.most - this.had;
  }
  hasLeft(name: string): boolean {
    return this.gone.has(name);
  }
  joined(seat: string, by: string, task: string): void {
    this.changes.push({ seat, act: "joined", by, text: task });
    // What was before it came it reads in the Room.
    this.told.set(seat, this.changes.length);
  }
  leaves(seat: string, text: string): void {
    this.gone.add(seat);
    this.changes.push({ seat, act: "left", text });
  }
  /** The changes a member has not been told of; empty when there are none. */
  news(seat: string): string[] {
    const from = this.told.get(seat) ?? 0;
    this.told.set(seat, this.changes.length);
    const lines = this.changes.slice(from).filter((change) => change.seat !== seat).map((change) => `- ${change.seat} ${change.act === "joined" ? `joined, brought in by ${change.by === seat ? "you" : change.by}` : "has left"}${change.text ? `: ${brief(change.text)}` : ""}`);
    return lines.length ? [["The team has changed since your last turn:", ...lines].join("\n")] : [];
  }
}

const BRIEF = 240;
/** The first words of a hand-over; the whole of it is in the Room. */
function brief(text: string): string {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > BRIEF ? `${line.slice(0, BRIEF).replace(/[\uD800-\uDBFF]$/u, "")}…` : line;
}
