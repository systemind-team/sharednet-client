/**
 * Module slot 2, topology (network science): which seat's messages reach which seat. Routing
 * (`--message-routing`) decides whom a message wakes; the topology decides, before that, whom it
 * can reach at all.
 *
 *  - `all` (the default): everyone can reach everyone, as before.
 *  - `islands:K`: the seats are dealt round-robin into K islands. A message reaches the sender's
 *    own island; it crosses to the others only when it names a seat there with @name, or when it
 *    starts with `[share]`. Lines from the runner reach everyone. The Room's history stays whole:
 *    `sharednet read` still shows every message to whoever asks for it.
 *  - a file of your own (`./tree.py`, `./tree.py:3`): asked once before the Room opens, it says whom each
 *    seat's messages reach. The rest is as with islands: @name and `[share]` cross. See `drawTopology`.
 *
 * This is the island model of evolutionary search, with `[share]` as migration: islands explore
 * apart and pass on only what they choose to, which keeps a team from converging on one line too
 * early (Lazer and Friedman 2007; Mason and Watts 2012).
 */
import { localError } from "../errors.ts";
import { mentions } from "../triggers.ts";
import { askOwn, findOwn, isOwn, tellOf, wrong, type OwnModule, type Teammate } from "./own.ts";

/** `own`: drawn by a file of somebody's own; `reaches` says for every seat whom its messages reach. Empty until it has been drawn. */
export type Topology =
  | { kind: "all" }
  | { kind: "islands"; count: number }
  | { kind: "own"; given: string; own: OwnModule | null; reaches: Record<string, string[]> };

export const SHARE_MARK = "[share]";

export function parseTopology(raw: string | undefined): Topology {
  if (raw === undefined || raw === "all") return { kind: "all" };
  const match = /^islands:(\d{1,2})$/u.exec(raw);
  if (match && Number(match[1]) >= 2) return { kind: "islands", count: Number(match[1]) };
  if (isOwn(raw)) return { kind: "own", given: raw, own: null, reaches: {} };
  throw localError("invalid_arguments", "--topology is all, islands:<K> with K at least 2, or a file of your own, given by its path, as in ./tree.py.");
}

/** Up to this many seats, each is told the whole topology; above it, the list would be longer than the rest of the prompt. */
const MAP_LIMIT = 16;

/**
 * Asks a file of somebody's own who hears whom (own.ts): once, before the Room opens, so that a mistake in it costs no model call. It
 * answers whom each seat's messages reach, `{"reaches": {"codex-1": ["codex-2"], …}}`, and what it said is in the record.
 */
export async function drawTopology(topology: Topology, team: readonly Teammate[], cwd: string): Promise<Topology> {
  if (topology.kind !== "own") return topology;
  const own = findOwn("--topology", topology.given, cwd), answer = await askOwn(own, { team }), drawn = answer.reaches;
  own.tell = tellOf(own, answer);
  if (typeof drawn !== "object" || drawn === null || Array.isArray(drawn)) throw wrong(own, `it has to answer whom each agent's messages reach, such as {"reaches": {"${team[0]?.name ?? "codex-1"}": ["${team[1]?.name ?? "codex-2"}"]}}, and it answered ${JSON.stringify(answer).slice(0, 200)}`);
  const names = team.map(({ name }) => name), reaches: Record<string, string[]> = {};
  for (const [name, reached] of Object.entries(drawn)) {
    if (!Array.isArray(reached)) throw wrong(own, `${name} needs a list of names, also an empty one.`);
    const stranger = [name, ...reached].find((one) => !names.includes(one as string));
    if (stranger !== undefined) throw wrong(own, `${JSON.stringify(stranger)} is not on the team: ${names.join(", ")}.`);
    reaches[name] = names.filter((one) => one !== name && reached.includes(one));
  }
  const missing = names.filter((name) => !(name in reaches));
  if (missing.length) throw wrong(own, `it says nothing about ${missing.join(", ")}. An agent that reaches nobody gets an empty list.`);
  return { ...topology, own, reaches };
}

/** Whom each seat's messages reach, whatever the topology: for `goal topology`, which shows it without a run. */
export function reachesOf(names: readonly string[], topology: Topology): Record<string, string[]> {
  if (topology.kind === "own") return topology.reaches;
  const island = islandsOf(names, topology);
  return Object.fromEntries(names.map((name) => [name, names.filter((one) => one !== name && island.get(one) === island.get(name))]));
}

/** Each seat's island, dealt round-robin in roster order. */
export function islandsOf(names: readonly string[], topology: Topology): Map<string, number> {
  const map = new Map<string, number>();
  names.forEach((name, index) => map.set(name, topology.kind === "islands" ? index % topology.count : 0));
  return map;
}

export function crossesIslands(content: string): boolean {
  return content.trimStart().toLowerCase().startsWith(SHARE_MARK);
}

interface Message { sequence: number; content: string; sender?: { member_id?: string; name?: string | null } }

/** The messages of a wake that can reach this seat under the topology. */
export function reachable<W extends { messages: Message[] }>(
  wake: W,
  seat: { name: string; member_id?: string | null },
  seats: ReadonlyArray<{ name: string; member_id?: string | null }>,
  topology: Topology,
): W {
  if (topology.kind === "all") return wake;
  const island = islandsOf(seats.map((s) => s.name), topology), mine = island.get(seat.name);
  const heard = (from: string) => (topology.kind === "own" ? topology.reaches[from]?.includes(seat.name) : island.get(from) === mine);
  const seatOf = (message: Message) => seats.find((s) => (message.sender?.member_id && s.member_id === message.sender.member_id) || s.name === message.sender?.name);
  return {
    ...wake,
    messages: wake.messages.filter((message) => {
      const sender = seatOf(message);
      if (!sender) return true; // the runner, the owner: the goal's machinery reaches everyone
      if (sender.name === seat.name || heard(sender.name)) return true;
      if (crossesIslands(message.content)) return true;
      return mentions(message.content, { memberId: seat.member_id ?? "", name: seat.name });
    }),
  };
}

/** What a seat is told about its island, or its place in a topology of somebody's own, in its first prompt. */
export function topologyHelp(seat: string, names: readonly string[], topology: Topology): string[] {
  if (topology.kind === "all") return [];
  if (topology.kind === "own") {
    const reached = topology.reaches[seat] ?? [], heard = names.filter((name) => topology.reaches[name]?.includes(seat));
    const same = reached.length === heard.length && reached.every((name) => heard.includes(name));
    return [
      `Not everyone on this team hears everyone. What you say reaches ${reached.join(", ") || "nobody"}${same ? ", and you hear the same" : `; you hear ${heard.join(", ") || "nobody"}`}.`,
      `It reaches somebody else only when it names them with @name, or when it starts with ${SHARE_MARK}: use ${SHARE_MARK} for what the whole team should know, such as an accepted result or a dead end.`,
      // Seen in a run: a lead that knew only its own two agents handed one of them somebody from the other's side.
      ...(topology.own?.tell ? [topology.own.tell] : []),
      ...(names.length <= MAP_LIMIT ? [`The whole team, and whom each one reaches: ${names.map((name) => `${name} → ${topology.reaches[name]?.join(", ") || "nobody"}`).join("; ")}.`] : []),
    ];
  }
  const island = islandsOf(names, topology);
  const mates = names.filter((name) => name !== seat && island.get(name) === island.get(seat));
  return [
    `The team works in ${topology.count} islands. Yours is island ${(island.get(seat) ?? 0) + 1}${mates.length > 0 ? `, with ${mates.join(", ")}` : ", where you are alone"}.`,
    `What you say reaches your island. It reaches the other islands only when it names someone there with @name, or when it starts with ${SHARE_MARK}: use ${SHARE_MARK} for what the whole team should know, such as an accepted result or a dead end, and keep the rest within your island.`,
  ];
}
