/**
 * Module slot: state, `--activity-view=runner`. What the runner itself saw each seat do, never what anyone said about
 * it: whether it is in a turn and since when, which file it last wrote and when, whether its claim stands, which board
 * items it holds. It reads only what every goal has: each seat's own harness stream (the files the harness reports
 * writing) and the Room's log (claims and task acts). Nothing in it depends on what the workspace holds, so it means
 * the same for a bug hunt, a factor search or a kernel race.
 *
 * Every wake ends with a digest: up to 16 seats the whole table, above that the reader's own row, what looks wrong
 * (files several seats wrote lately, items nobody holds or whose holder has gone quiet, seats that wrote nothing for a
 * while, standing claims followed by writes) and a count. The whole table is also a file every seat can read.
 */
import { open } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { isTaskMessage, projectTasks, type BoardMessage, type Task } from "../board-controls.ts";
import { seatLabel, type Roster } from "./team.ts";

/** Where every seat finds the whole table (a read-only mount of the run's `live/` directory). */
export const RUNNER_VIEW_DIR = "/run/sharednet";
export const RUNNER_VIEW_FILE = `${RUNNER_VIEW_DIR}/activity.md`;
/** How often the runner rewrites that file. */
export const RUNNER_VIEW_EVERY_MS = 60_000;
export const RUNNER_VIEW_HELP = `Each time you are woken, the message ends with what the runner saw the team do (from every agent's tool calls and the Room, not from what anyone said): who is in a turn, who wrote which files lately, whose claim stands and what looks stuck. The whole table, rewritten every minute, is in ${RUNNER_VIEW_FILE}.`;

/** A seat that has written nothing for this long, or holds an item it has not written for in this long, is quiet. */
const QUIET_MS = 15 * 60_000;
/** Files that two or more seats wrote within this window are shown together. */
const RECENT_MS = 10 * 60_000;
/** Up to this many seats every wake carries the whole table; above it, the reader's row and what looks wrong. */
const WHOLE_TABLE_UP_TO = 16;
/** How many names or files a digest line lists before it says how many more. */
const LIST_AT_MOST = 6;
const SAID_CHARACTERS = 60;
const WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

export interface ViewSeat { name: string; member_id?: string | null; model?: string | null }
export interface RoomLine { sequence: number; content: string; created_at?: string; sender_instance_id?: string; sender?: { member_id?: string; name?: string | null } }

/**
 * Prints every link at the top two levels of a container's tree that leads to the workspace. An image may give the
 * workspace a name of its own (a repository's usual path linked to it), and a harness reports writes under either.
 */
export const WORKSPACE_ALIASES = `for p in /* /*/*; do [ -L "$p" ] && [ "$(readlink -f "$p")" = /workspace ] && echo "$p"; done; true`;

/**
 * The files one line of a harness stream says were written: Codex's `file_change`, Claude Code's file-writing tools.
 * A path under the workspace, by any of its names, is given relative to it, so one file is one file whoever wrote it.
 */
export function filesWritten(line: string, workspaces: readonly string[] = ["/workspace"]): string[] {
  let event: { type?: string; item?: { type?: string; changes?: Array<{ path?: unknown }> }; message?: { content?: Array<{ type?: string; name?: string; input?: Record<string, unknown> }> } };
  try { event = JSON.parse(line); } catch { return []; }
  const paths: unknown[] = [];
  if (event?.type === "item.completed" && event.item?.type === "file_change") paths.push(...(event.item.changes ?? []).map((change) => change?.path));
  if (event?.type === "assistant") {
    for (const part of event.message?.content ?? []) if (part?.type === "tool_use" && WRITE_TOOLS.has(part.name ?? "")) paths.push(part.input?.file_path ?? part.input?.notebook_path);
  }
  const relative = (path: string) => {
    const root = workspaces.find((name) => path.startsWith(`${name}/`));
    return root ? path.slice(root.length + 1) : path;
  };
  return paths.filter((path): path is string => typeof path === "string" && path !== "").map(relative);
}

/** The Room's log as the watcher appends it (`room.ndjson`): each `read()` returns the lines added since the last. */
export class RoomLog {
  private offset = 0;
  private decoder = new StringDecoder("utf8");
  private partial = "";
  private readonly path: string;
  constructor(path: string) {
    this.path = path;
  }

  async read(): Promise<RoomLine[]> {
    const handle = await open(this.path, "r").catch(() => null);
    if (!handle) return [];
    try {
      const { size } = await handle.stat();
      // The watcher starts the log again when it starts: read it again from the top.
      if (size < this.offset) [this.offset, this.decoder, this.partial] = [0, new StringDecoder("utf8"), ""];
      if (size === this.offset) return [];
      const bytes = Buffer.alloc(size - this.offset);
      await handle.read(bytes, 0, bytes.length, this.offset);
      this.offset = size;
      const lines = (this.partial + this.decoder.write(bytes)).split("\n");
      this.partial = lines.pop() ?? "";
      return lines.flatMap((line) => { try { return [JSON.parse(line) as RoomLine]; } catch { return []; } });
    } finally {
      await handle.close();
    }
  }
}

export interface SeatState {
  turnSince: number | null;
  firstTurn: number | null;
  lastWrite: { at: number; path: string } | null;
  /** When the runner first saw its present claim, while the seat's latest line is a claim (the literal rule). */
  claimAt: number | null;
  said: { sequence: number; content: string } | null;
}

export interface RunnerViewOptions {
  now: () => number;
  /** Whether a line is a claim of being done (the goal's `said` triggers). */
  isClaim: (content: string) => boolean;
  /** Whose claim stands, when another module keeps that (`--claims standing`); left out, the literal rule. */
  stands?: (seat: string) => boolean;
  roster?: Roster;
  /** The workspace and every other name the seats' containers give it. */
  workspaces?: readonly string[];
  /** Each seat writes in its own copy (`--workspaces own`): a write is the writer's alone until its turn merges. */
  ownCopies?: boolean;
}

/** What the runner saw each seat do, kept from the seats' streams and the Room's log. */
export class RunnerView {
  protected readonly state = new Map<string, SeatState>();
  protected readonly recentWrites: Array<{ at: number; seat: string; path: string }> = [];
  protected readonly taskActs: BoardMessage[] = [];
  protected readonly seats: readonly ViewSeat[];
  protected readonly options: RunnerViewOptions;

  constructor(seats: readonly ViewSeat[], options: RunnerViewOptions) {
    this.seats = seats;
    this.options = options;
    for (const seat of seats) this.state.set(seat.name, { turnSince: null, firstTurn: null, lastWrite: null, claimAt: null, said: null });
  }

  /** A seat's turn starts (`true`) or ends. */
  turn(seat: string, running: boolean): void {
    const state = this.state.get(seat);
    if (!state) return;
    const now = this.options.now();
    state.turnSince = running ? now : null;
    state.firstTurn ??= now;
  }

  /** One line of a seat's harness stream. */
  harness(seat: string, line: string): void {
    const state = this.state.get(seat);
    if (!state) return;
    const at = this.options.now();
    for (const path of filesWritten(line, this.options.workspaces)) {
      state.lastWrite = { at, path };
      this.recentWrites.push({ at, seat, path });
    }
  }

  /** One line of the Room's log. A task act is state: it goes to the board, not to what the seat said. */
  room(line: RoomLine): void {
    const act = isTaskMessage(line.content);
    if (act) this.taskActs.push({ sequence: line.sequence, content: line.content, sender: { member_id: line.sender?.member_id ?? line.sender_instance_id ?? "", name: line.sender?.name ?? null } });
    const seat = this.seatOf(line.sender?.name, line.sender?.member_id ?? line.sender_instance_id);
    const state = seat ? this.state.get(seat) : undefined;
    if (!state) return;
    if (!act) state.said = { sequence: line.sequence, content: line.content };
    // As the watcher counts claims under the literal rule: any other line of the seat's takes its claim back.
    state.claimAt = this.options.isClaim(line.content) ? (state.claimAt ?? this.options.now()) : null;
  }

  /** What a wake carries for this seat. */
  digest(you: string): string {
    const whole = this.seats.length <= WHOLE_TABLE_UP_TO;
    return [
      `What the runner saw the team do (tool calls and the Room, not what anyone said; the whole table is in ${RUNNER_VIEW_FILE}):`,
      ...(whole ? this.seats : this.seats.filter((seat) => seat.name === you)).map((seat) => this.row(seat, you)),
      ...this.problems(LIST_AT_MOST),
      this.counts(),
    ].join("\n");
  }

  /** The whole table: every seat, every item on the board, everything that looks wrong. */
  table(): string {
    const tasks = this.tasks();
    return [
      `What the runner saw the team do, at ${new Date(this.options.now()).toISOString()} (tool calls and the Room, not what anyone said).`,
      "",
      "Agents:",
      ...this.seats.map((seat) => this.row(seat, null)),
      ...(tasks.length ? ["", "Board:", ...tasks.map((task) => this.item(task))] : []),
      "",
      ...this.problems(Infinity),
      this.counts(),
      "",
    ].join("\n");
  }

  protected stands(seat: string): boolean {
    return this.options.stands ? this.options.stands(seat) : this.state.get(seat)?.claimAt !== null;
  }

  /** How long since the seat last wrote a file, or since its first turn if it never has; null before it started. */
  protected quietFor(seat: string): number | null {
    const state = this.state.get(seat)!;
    const since = state.lastWrite?.at ?? state.firstTurn;
    return since === null ? null : this.options.now() - since;
  }

  private row(seat: ViewSeat, you: string | null): string {
    const state = this.state.get(seat.name)!;
    const now = this.options.now();
    const held = this.tasks().filter((task) => task.status === "claimed" && this.holder(task) === seat.name);
    const parts = [
      seat.name === you ? "this turn" : state.turnSince !== null ? `in a turn for ${minutes(now - state.turnSince)}` : state.firstTurn === null ? "not started" : "idle",
      state.lastWrite ? `last wrote ${state.lastWrite.path} ${minutes(now - state.lastWrite.at)} ago` : "has written no file",
      ...(held.length ? [`holds ${held.map((task) => JSON.stringify(task.title)).join(", ")}`] : []),
      ...(this.stands(seat.name) ? ["claim stands"] : []),
      ...(state.said ? [`said #${state.said.sequence} ${JSON.stringify(excerpt(state.said.content))}`] : []),
    ];
    return `- ${seatLabel(seat, this.options.roster)}${seat.name === you ? " (you)" : ""}: ${parts.join("; ")}`;
  }

  private item(task: Task): string {
    if (task.status === "open") return `- ${JSON.stringify(task.title)}: nobody holds it`;
    const holder = this.holder(task) ?? task.owner_name ?? "someone";
    if (task.status === "done") return `- ${JSON.stringify(task.title)}: done by ${holder}`;
    const quiet = this.state.has(holder) ? this.quietFor(holder) : null;
    return `- ${JSON.stringify(task.title)}: held by ${holder}${quiet === null ? "" : `, who last wrote a file ${minutes(quiet)} ago`}`;
  }

  /** What looks wrong, one line per kind, each listing at most `most` entries. */
  private problems(most: number): string[] {
    const now = this.options.now();
    while (this.recentWrites.length && now - this.recentWrites[0]!.at > RECENT_MS) this.recentWrites.shift();
    const writers = new Map<string, Set<string>>();
    for (const write of this.recentWrites) writers.set(write.path, (writers.get(write.path) ?? new Set()).add(write.seat));
    const shared = [...writers].filter(([, seats]) => seats.size > 1).map(([path, seats]) => `${path} (${[...seats].join(", ")})`);
    const tasks = this.tasks();
    const open = tasks.filter((task) => task.status === "open").map((task) => JSON.stringify(task.title));
    const stale = tasks.flatMap((task) => {
      const holder = task.status === "claimed" ? this.holder(task) : null;
      const quiet = holder ? this.quietFor(holder) : null;
      return quiet !== null && quiet >= QUIET_MS ? [`${JSON.stringify(task.title)} (${holder}, ${minutes(quiet)})`] : [];
    });
    const silent = this.seats
      .map((seat) => ({ name: seat.name, quiet: this.quietFor(seat.name) }))
      .filter(({ name, quiet }) => quiet !== null && quiet >= QUIET_MS && !this.stands(name))
      .sort((a, b) => b.quiet! - a.quiet!)
      .map(({ name, quiet }) => `${name} (${minutes(quiet!)})`);
    const wroteSince = this.seats.flatMap((seat) => {
      const state = this.state.get(seat.name)!;
      return this.stands(seat.name) && state.claimAt !== null && state.lastWrite && state.lastWrite.at > state.claimAt ? [`${seat.name} (${state.lastWrite.path})`] : [];
    });
    return [
      list(`Files written by more than one agent in the last ${minutes(RECENT_MS)}`, shared, most),
      list("Items on the board nobody holds", open, most),
      list(`Items whose holder has written no file for ${minutes(QUIET_MS)} or more`, stale, most),
      list(`No file written for ${minutes(QUIET_MS)} or more, and no standing claim`, silent, most),
      list("Claim stands, but wrote a file since", wroteSince, most),
    ].filter((line): line is string => line !== null);
  }

  private counts(): string {
    const states = [...this.state.values()];
    const running = states.filter((state) => state.turnSince !== null).length;
    const standing = this.seats.filter((seat) => this.stands(seat.name)).length;
    return `Now: ${running} in a turn, ${this.seats.length - running} not; ${standing} of ${this.seats.length} claims stand.`;
  }

  protected tasks(): Task[] {
    return this.taskActs.length ? projectTasks(this.taskActs) : [];
  }

  protected holder(task: Task): string | null {
    return this.seatOf(task.owner_name ?? undefined, task.owner ?? undefined);
  }

  protected seatOf(name: string | null | undefined, memberId: string | null | undefined): string | null {
    const seat = this.seats.find((candidate) => (name && candidate.name === name) || (memberId && candidate.member_id === memberId));
    return seat?.name ?? null;
  }
}

export function minutes(ms: number): string {
  return `${Math.max(0, Math.round(ms / 60_000))} min`;
}

export function excerpt(content: string): string {
  const line = content.trim().split("\n")[0]!.replace(/\s+/gu, " ");
  return [...line].length <= SAID_CHARACTERS ? line : `${[...line].slice(0, SAID_CHARACTERS).join("")}…`;
}

export function list(label: string, entries: readonly string[], most: number): string | null {
  if (entries.length === 0) return null;
  const shown = entries.slice(0, most);
  return `${label}: ${shown.join("; ")}${entries.length > shown.length ? `; and ${entries.length - shown.length} more` : ""}`;
}
