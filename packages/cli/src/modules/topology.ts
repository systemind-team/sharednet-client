/**
 * Module slot 2, topology (network science): which seat's messages reach which seat. Routing
 * (`--message-routing`) decides whom a message wakes; the topology decides, before that, whom it
 * can reach at all.
 *
 *  - `all` (the default): everyone can reach everyone, as before.
 *  - `islands:K`: the seats are dealt into K islands, each model's seats in turn, round-robin, so every model is spread
 *    as evenly as its count allows. A message reaches the sender's own island; it crosses to another only when it names
 *    a seat there with @name. Lines from the runner reach everyone. The Room's history stays whole: `sharednet read`
 *    still shows every message to whoever asks for it. With `--workspaces own` each island has its own main
 *    (workspaces.ts). With `--claims standing`, once every seat of two islands stands, the two become one: the runner
 *    merges their mains, takes back their claims and names them. The run ends as before, when every claim stands, which
 *    is then on one island.
 *
 * This is the island model of evolutionary search: islands explore apart and meet once both have finished, which keeps a
 * team from converging on one line too early (Lazer and Friedman 2007; Mason and Watts 2012).
 */
import { localError } from "../errors.ts";
import { mentions } from "../triggers.ts";

export type Topology = { kind: "all" } | { kind: "islands"; count: number };

export function parseTopology(raw: string | undefined): Topology {
  if (raw === undefined || raw === "all") return { kind: "all" };
  const match = /^islands:(\d{1,2})$/u.exec(raw);
  if (match && Number(match[1]) >= 2) return { kind: "islands", count: Number(match[1]) };
  throw localError("invalid_arguments", "--topology is all or islands:<K>, with K at least 2.");
}

type Seat = { name: string; model?: string | null };

/** Each seat's island: the seats of each model in turn (models in the order they first appear), dealt round-robin. */
export function dealIslands(seats: readonly Seat[], count: number): Map<string, number> {
  const first = new Map<string | null | undefined, number>();
  for (const seat of seats) if (!first.has(seat.model)) first.set(seat.model, first.size);
  const order = [...seats].sort((a, b) => first.get(a.model)! - first.get(b.model)!);
  return new Map(order.map((seat, index) => [seat.name, index % count]));
}

/** Who is on which island now: dealt at the start; two islands that have both finished become one. */
export class Islands {
  private readonly island: Map<string, number>;

  constructor(seats: readonly Seat[], count: number) {
    this.island = dealIslands(seats, count);
  }

  of(name: string): number | undefined {
    return this.island.get(name);
  }

  members(island: number): string[] {
    return [...this.island].filter(([, at]) => at === island).map(([name]) => name);
  }

  /** The two lowest islands each of whose counted seats (at least one) all stand, or null while fewer than two do. */
  ready(stands: (name: string) => boolean, counted: (name: string) => boolean): [number, number] | null {
    const done = [...new Set(this.island.values())].sort((a, b) => a - b).filter((at) => {
      const seats = this.members(at).filter(counted);
      return seats.length > 0 && seats.every(stands);
    });
    return done.length >= 2 ? [done[0]!, done[1]!] : null;
  }

  /** The seats of `from` are on `into` from now on. */
  join(into: number, from: number): void {
    for (const [name, at] of this.island) if (at === from) this.island.set(name, into);
  }
}

interface Message { sequence: number; content: string; sender?: { member_id?: string; name?: string | null } }

/** The messages of a wake that can reach this seat: all of them with no islands. */
export function reachable<W extends { messages: Message[] }>(
  wake: W,
  seat: { name: string; member_id?: string | null },
  seats: ReadonlyArray<{ name: string; member_id?: string | null }>,
  islands: Islands | null,
): W {
  if (!islands) return wake;
  const mine = islands.of(seat.name);
  const seatOf = (message: Message) => seats.find((s) => (message.sender?.member_id && s.member_id === message.sender.member_id) || s.name === message.sender?.name);
  return {
    ...wake,
    messages: wake.messages.filter((message) => {
      const sender = seatOf(message);
      if (!sender) return true; // the runner, the owner: the goal's machinery reaches everyone
      if (islands.of(sender.name) === mine) return true;
      return mentions(message.content, { memberId: seat.member_id ?? "", name: seat.name });
    }),
  };
}

/** What a seat is told about its island in its first prompt. */
export function topologyHelp(seat: string, seats: readonly Seat[], topology: Topology, options: { ownMain: boolean; standing: boolean }): string[] {
  if (topology.kind === "all") return [];
  const island = dealIslands(seats, topology.count);
  const mates = seats.map((s) => s.name).filter((name) => name !== seat && island.get(name) === island.get(seat));
  return [
    `The team works in ${topology.count} islands. Yours is island ${(island.get(seat) ?? 0) + 1}${mates.length > 0 ? `, with ${mates.join(", ")}` : ", where you are alone"}.`,
    "What you say reaches your island. It reaches someone on another island only when it names them with @name. Lines from runner reach everyone, and `sharednet read` shows the whole Room.",
    ...(options.ownMain ? ["Your island has its own main: your turns are merged into it, and you take in only your island's work."] : []),
    ...(options.standing
      ? [`Once every agent on two islands has a standing claim, the two become one island and the runner takes back their claims${options.ownMain ? ". It merges the higher-numbered island's main into the other's file by file: a file both changed keeps the lower-numbered island's version, and the other island's whole main stays a parent of the merge" : ""}. Its line names everyone on the island and says what came in.`]
      : []),
  ];
}

/** The runner's line when two islands become one: it names everyone on the island and says what came in. */
export function islandsJoined(names: readonly string[], into: number, from: number, merge: { outcome: string; head: string; taken: readonly string[]; both: readonly string[]; output: string } | null, mergeCheck: string | null): string {
  const [a, b] = [into + 1, from + 1];
  const listed = (files: readonly string[]) => `${files.length} ${files.length === 1 ? "file" : "files"}${files.length ? ` (${files.slice(0, 6).join(", ")}${files.length > 6 ? ` and ${files.length - 6} more` : ""})` : ""}`;
  const head = merge?.head.slice(0, 12) ?? "";
  return [
    `${names.map((name) => `@${name}`).join(" ")} islands ${a} and ${b} are one island now, island ${a}: every agent on both had a standing claim, so the runner took the claims back.`,
    ...(!merge ? []
      : merge.outcome === "merged"
        ? [`Island ${b}'s main (${head}) is merged into island ${a}'s: ${listed(merge.taken)} only island ${b} changed came in; ${listed(merge.both)} both changed kept island ${a}'s version. Your next turn takes it in; \`git show ${head}:<file>\` shows island ${b}'s version of a file.`]
        : [`None of island ${b}'s files came in: after them, \`${mergeCheck}\` failed. Its main (${head}) is a parent of the merge, so \`git show ${head}:<file>\` shows its version of a file. The command said:\n${merge.output}`]),
  ].join(" ");
}
