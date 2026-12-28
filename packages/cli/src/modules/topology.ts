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
 *  - a program of your own (`./tree.py`, `./tree.py:3`): run once before the Room opens, it says whom each
 *    seat's messages reach. The rest is as with islands: @name and `[share]` cross. See `drawTopology`.
 *
 * This is the island model of evolutionary search, with `[share]` as migration: islands explore
 * apart and pass on only what they choose to, which keeps a team from converging on one line too
 * early (Lazer and Friedman 2007; Mason and Watts 2012).
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";

import { localError } from "../errors.ts";
import { mentions } from "../triggers.ts";

/** `own`: drawn by a program; `reaches` says for every seat whom its messages reach. Empty until it has been drawn. */
export type Topology =
  | { kind: "all" }
  | { kind: "islands"; count: number }
  | { kind: "own"; program: string; argument: string | null; sha256: string; reaches: Record<string, string[]> };

export const SHARE_MARK = "[share]";

export function parseTopology(raw: string | undefined): Topology {
  if (raw === undefined || raw === "all") return { kind: "all" };
  const match = /^islands:(\d{1,2})$/u.exec(raw);
  if (match && Number(match[1]) >= 2) return { kind: "islands", count: Number(match[1]) };
  // A path has a slash in it, so a name that we may add later is never taken for somebody's file.
  if (raw.includes("/")) return { kind: "own", program: raw, argument: null, sha256: "", reaches: {} };
  throw localError("invalid_arguments", "--topology is all, islands:<K> with K at least 2, or a program of your own, given by its path, as in ./tree.py.");
}

/** What a program starts with when nobody has made it executable. */
const RUN_BY: Record<string, string> = { ".py": "python3", ".js": "node", ".mjs": "node", ".ts": "node", ".sh": "sh" };
const DRAW_LIMIT_MS = 10_000;
/** Up to this many seats, each is told the whole topology; above it, the list would be longer than the rest of the prompt. */
const MAP_LIMIT = 16;

/**
 * Asks the program who hears whom. It gets the team on standard input, `[{"name": "codex-1", "model": "gpt-6-luna"}, …]`, and what
 * follows the last colon of `./tree.py:3` as its argument. It prints whom each seat's messages reach: `{"codex-1": ["codex-2"], …}`.
 * It runs once, before the Room opens, so that a mistake in it costs no model call, and what it said is in the record.
 */
export async function drawTopology(topology: Topology, team: ReadonlyArray<{ name: string; model: string | null }>, cwd: string): Promise<Topology> {
  if (topology.kind !== "own") return topology;
  const given = topology.program, colon = given.lastIndexOf(":");
  const [path, argument] = existsSync(resolve(cwd, given)) || colon < 0 ? [given, null] : [given.slice(0, colon), given.slice(colon + 1)];
  const file = resolve(cwd, path), wrong = (what: string) => localError("invalid_topology", `--topology ${given}: ${what}`);
  if (!existsSync(file) || !statSync(file).isFile()) throw wrong(`there is no file ${path}.`);
  let runs = true;
  try { accessSync(file, constants.X_OK); } catch { runs = false; }
  const by = RUN_BY[extname(file)];
  if (!runs && !by) throw wrong(`${path} is not executable (chmod +x), and only ${Object.keys(RUN_BY).join(", ")} run without that.`);
  const command = by ?? file, args = [...(by ? [file] : []), ...(argument === null ? [] : [argument])];
  // It is somebody's program: it gets what it needs to start, and none of the keys in this environment.
  const env = Object.fromEntries(["PATH", "HOME", "LANG", "TMPDIR"].flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]!]])));
  const said = await new Promise<{ code: number | null; out: string; err: string }>((done) => {
    const child = spawn(command, args, { cwd, env, timeout: DRAW_LIMIT_MS, killSignal: "SIGKILL" });
    let out = "", err = "";
    child.stdout.on("data", (part) => (out += part));
    child.stderr.on("data", (part) => (err += part));
    child.on("error", (error) => done({ code: null, out, err: error.message }));
    child.on("close", (code) => done({ code, out, err: code === null && !err ? `it did not end within ${DRAW_LIMIT_MS / 1000} seconds` : err }));
    child.stdin.on("error", () => undefined); // It need not read the team.
    child.stdin.end(JSON.stringify(team.map(({ name, model }) => ({ name, model }))));
  });
  if (said.code !== 0) throw wrong(`it failed: ${said.err.trim().split("\n").at(-1) || `exit ${said.code}`}`);
  let drawn: unknown;
  try { drawn = JSON.parse(said.out); } catch { throw wrong(`it has to print JSON such as {"${team[0]?.name ?? "codex-1"}": ["${team[1]?.name ?? "codex-2"}"]}, and printed: ${said.out.trim().slice(0, 200) || "nothing"}`); }
  if (typeof drawn !== "object" || drawn === null || Array.isArray(drawn)) throw wrong("it has to print an object: each agent's name, and the names its messages reach.");
  const names = team.map(({ name }) => name), reaches: Record<string, string[]> = {};
  for (const [name, reached] of Object.entries(drawn)) {
    if (!Array.isArray(reached)) throw wrong(`${name} needs a list of names, also an empty one.`);
    const stranger = [name, ...reached].find((one) => !names.includes(one as string));
    if (stranger !== undefined) throw wrong(`${JSON.stringify(stranger)} is not on the team: ${names.join(", ")}.`);
    reaches[name] = names.filter((one) => one !== name && reached.includes(one));
  }
  const missing = names.filter((name) => !(name in reaches));
  if (missing.length) throw wrong(`it says nothing about ${missing.join(", ")}. An agent that reaches nobody gets an empty list.`);
  return { kind: "own", program: path, argument, sha256: createHash("sha256").update(readFileSync(file)).digest("hex"), reaches };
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
