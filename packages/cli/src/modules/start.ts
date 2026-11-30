/**
 * Module slot 0, start: in what order the seats begin their first turn. Only the order changes: every seat gets the
 * same opening prompt, wakes and routing are untouched, and the `--until after` clock runs from the same moment.
 *
 *  - `all` (the default): every seat starts at once, as before.
 *  - `planner-first:<model>`: the seats running <model> (the planners) start at once; the others wait before their
 *    first turn until every planner has said something in the Room, or until PLANNER_FIRST_CAP_MS has passed.
 *
 * A slower, stronger model otherwise finds the Room already claimed by the fast one. Further kinds, such as
 * `staggered:<seconds>`, are one more arm in `parseStart` and `holdFor`.
 */
import { localError } from "../errors.ts";

export type Start = { kind: "all" } | { kind: "planner-first"; model: string };

/** How long a seat waits for the planners, at most. */
export const PLANNER_FIRST_CAP_MS = 10 * 60_000;

export function parseStart(raw: string | undefined): Start {
  if (raw === undefined || raw === "all") return { kind: "all" };
  const match = /^planner-first:(.+)$/u.exec(raw);
  if (match) return { kind: "planner-first", model: match[1]! };
  throw localError("invalid_arguments", "--start is all or planner-first:<model>.");
}

export function describeStart(start: Start): string {
  return start.kind === "planner-first" ? `planner-first:${start.model}` : "all";
}

/** The seats that start first: those running the planner model. A planner model no seat runs is an error, found before anything starts. */
export function plannersOf<S extends { name: string; model: string | null }>(seats: readonly S[], start: Start): S[] {
  if (start.kind !== "planner-first") return [];
  const planners = seats.filter((seat) => seat.model === start.model);
  if (planners.length === 0) throw localError("invalid_arguments", `--start planner-first:${start.model}: no seat runs ${start.model}.`);
  return planners;
}

/** Who has spoken, from the lines of the record's room.ndjson (a half-written last line is skipped). */
export function speakers(roomLog: string): Set<string> {
  const spoke = new Set<string>();
  for (const line of roomLog.split("\n")) {
    try {
      const message = JSON.parse(line) as { sender_instance_id?: string; sender?: { member_id?: string } };
      for (const id of [message.sender_instance_id, message.sender?.member_id]) if (id) spoke.add(id);
    } catch { /* an empty or unfinished line */ }
  }
  return spoke;
}

/** Why a waiting seat may start, or null while it should wait. */
export function holdFor(planners: readonly string[], spoke: ReadonlySet<string>, waitedMs: number, capMs = PLANNER_FIRST_CAP_MS): "spoke" | "cap" | null {
  if (planners.every((id) => spoke.has(id))) return "spoke";
  return waitedMs >= capMs ? "cap" : null;
}

/** Waits until holdFor lets the seat start (or the run ends); resolves with how long that took. */
export async function waitForPlanners(input: {
  planners: readonly string[];
  readRoomLog: () => Promise<string>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  ended: () => boolean;
  pollMs?: number;
  capMs?: number;
}): Promise<{ waitedMs: number; reason: "spoke" | "cap" | "ended" }> {
  const began = input.now();
  for (;;) {
    const waitedMs = input.now() - began;
    const reason = holdFor(input.planners, speakers(await input.readRoomLog().catch(() => "")), waitedMs, input.capMs);
    if (reason) return { waitedMs, reason };
    if (input.ended()) return { waitedMs, reason: "ended" };
    await input.sleep(input.pollMs ?? 1_000);
  }
}
