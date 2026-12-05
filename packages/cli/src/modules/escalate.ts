/**
 * Module slot: activation. `--escalate <model>=<weight>[,...]` (with the open board, `--activity-view=own|board`): an item
 * that has been held for OVERDUE_MS without being done is named, once, to one agent that is on no item and outweighs
 * everyone on it. The runner's line names that agent, so it is woken even while its DONE stands, and says only what the item
 * is, who is on it (with their models) and for how long; the agent decides. The weight is never said. Nothing is assigned or refused, and the item stays its holder's.
 *
 * A seat weighs what its model is given (1 for a model not named). Of the agents that qualify, weighted rendezvous hashing
 * picks one, each with odds in proportion to its weight: every runner picks the same agent, without a lock or a lead.
 * With equal weights it is the own view's plain rendezvous. Off by default: no line, no wake, the record as before.
 *
 * Why (analysis/arch-search/escalation, 36 runs): a bug a Luna seat had worked on for 30 minutes was fixed by it afterwards
 * 11% of the time, by Astra seats 34-43%; in teams of 16 and more the Astra seats were often on nothing.
 */
import { localError } from "../errors.ts";
import { rendezvousHash, type BoardItem, type BoardState } from "./board-view.ts";
import { minutes } from "./runner-view.ts";

export type Escalate = ReadonlyMap<string, number>;

/** How long an item is held, not done, before it is named to an agent that outweighs everyone on it. */
export const OVERDUE_MS = 25 * 60_000;

export function parseEscalate(raw: string | undefined): Escalate | null {
  if (raw === undefined) return null;
  const pairs = raw.split(",").map((pair) => /^([^=\s,]+)=(\d+(?:\.\d+)?)$/u.exec(pair.trim()));
  if (pairs.some((match) => !match || !(Number(match[2]) > 0))) throw localError("invalid_arguments", "--escalate is <model>=<weight>[,<model>=<weight>...], each weight above 0.");
  return new Map(pairs.map((match) => [match![1]!, Number(match![2])]));
}

/** Weighted rendezvous: the name with the highest weight / -ln(hash), so each wins with odds in proportion to its weight. */
export function weightedRendezvous(id: number, names: ReadonlyArray<{ name: string; weight: number }>): string | null {
  let best: string | null = null, top = -Infinity;
  for (const { name, weight } of names) {
    const score = weight / -Math.log((rendezvousHash(id, name) + 1) / 4_294_967_297);
    if (score > top) [best, top] = [name, score];
  }
  return best;
}

/** The items due to be named now, each with the agent it is named to; `named` holds the items named before. */
export function overdue(board: BoardState, weight: (seat: string) => number, named: ReadonlySet<number>): Array<{ item: BoardItem; to: string }> {
  const idle = board.seats.filter((seat) => seat.items.length === 0 && !seat.working).map((seat) => ({ name: seat.name, weight: weight(seat.name) }));
  return board.items.flatMap((item) => {
    if (item.status === "open" || item.status === "done" || named.has(item.id) || board.at - item.since < OVERDUE_MS) return [];
    const heaviest = Math.max(...[item.holder, ...item.helpers].filter((name): name is string => name !== null).map(weight));
    const to = weightedRendezvous(item.id, idle.filter((seat) => seat.weight > heaviest));
    return to ? [{ item, to }] : [];
  });
}

/** The runner's line that names an overdue item to the agent picked for it. */
export function overdueLine(item: BoardItem, to: string, label: (seat: string) => string, now: number): string {
  const on = [item.holder, ...item.helpers].filter((name): name is string => name !== null).map(label).join(", ");
  return `@${to} T${item.id} ${JSON.stringify(item.title)} has been held for ${minutes(now - item.since)} by ${on} and is not done; you are on no item. \`sharednet task claim ${item.id}\` puts you on it with them.`;
}
