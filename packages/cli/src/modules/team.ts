/**
 * Module slot: team. Who is on the team is the seats named with `--agent`; this slot decides what each seat is told
 * about the others. `--roster models` names every seat with its model, in the opening and in the runner's view:
 * a seat cannot tell a stronger teammate from a weaker one otherwise. Off by default: the roster is names only.
 */
import { localError } from "../errors.ts";

export type Roster = "names" | "models";

export function parseRoster(raw: string | undefined): Roster {
  if (raw === undefined || raw === "names") return "names";
  if (raw === "models") return "models";
  throw localError("invalid_arguments", "--roster is names or models.");
}

/** How a seat is named to its team: its name, and under `models` the model it runs (when the run names one). */
export function seatLabel(seat: { name: string; model?: string | null }, roster: Roster = "names"): string {
  return roster === "models" && seat.model ? `${seat.name} (${seat.model})` : seat.name;
}
