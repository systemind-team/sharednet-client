/**
 * Module slot: view, `--view names`. One log, one name tree (names.ts); each seat sees its own part, and a record wakes only
 * the seats on its name. The log is what the Room holds (posts, and the acts: claim, note, done, check) and what the runner saw
 * (who opened and who wrote which path, whose turn merged). A seat is on a name when it claimed it, or wrote under it in the
 * last 10 minutes. Opening a path does not put a seat on a name: it only says that someone has looked there.
 *
 * To a seat on no name the runner offers one, chosen by rendezvous hashing among such seats, so the same seat is chosen
 * wherever it is worked out, without a lead or a lock. First come names another model looked at and left: someone opened,
 * wrote or claimed under the name, nothing has been opened, written or checked under it for 10 minutes, and nobody of the
 * seat's model has looked at it. Each such name is offered to each model once. Then come the shallowest names nobody has
 * opened or written under and nobody is on, never the whole workspace. A seat holds one offer at a time, until someone else
 * claims or writes it; a seat whose DONE stands is offered one name.
 *
 * `board.md` lists the names something happened on and one line per agent; `board.json` is the same as data, from which a
 * seat's own `sharednet` answers a claim with the name's progress. Nothing here reads what the files say.
 */
import { projectTasks, readTaskAct, type Task } from "../board-controls.ts";
import { localError } from "../errors.ts";
import { hashOf, rendezvous } from "./board-view.ts";
import { Tree, commandOf, covers, normal, pointedAt, runs } from "./names.ts";
import { RUNNER_VIEW_DIR, RunnerView, excerpt, filesWritten, minutes, type RoomLine, type RunnerViewOptions, type ViewSeat } from "./runner-view.ts";

export const NAMES_JSON = `${RUNNER_VIEW_DIR}/board.json`;
export const NAMES_MD = `${RUNNER_VIEW_DIR}/board.md`;
/** The one window: written lately, looked at and left, stalled. */
export const WINDOW_MS = 10 * 60_000;
/** How the runner lists the workspace as the run starts, in the workspace: what git tracks or does not ignore, else every file. */
export const LIST_TREE = "git -c core.quotePath=off ls-files -co --exclude-standard 2>/dev/null || find . -type f ! -path './.git/*' | sed 's|^\\./||'";

export const NAMES_HELP = [
  "Everything is called by a name: a directory or file of the workspace, or a name you give what you take on.",
  '  sharednet task claim "<name>"              take on a name; the reply says who else is on it and how it stands',
  '  sharednet task note "<name>" "<text>"      say where it stands',
  '  sharednet task release "<name>"            give it back',
  '  sharednet task done "<name>"               mark it finished',
  "  sharednet check <name> -- <command>        run a command on a name in your workspace, and record what it printed",
  `The whole tree, with who is on what: ${NAMES_MD}.`,
].join("\n");

/** `--view names`; left out, off. */
export type View = "names";

export function parseView(raw: string | undefined): View | undefined {
  if (raw === undefined || raw === "names") return raw;
  throw localError("invalid_arguments", "--view is names.");
}

/** A task act as a wake shows it: `claim lib/system`, `note on lib/system: …`, a check with its exit code and last lines. */
export function actLine(content: string): string {
  const act = readTaskAct(content);
  if (!act) return content;
  if (act.op === "note") return `note on ${act.title}: ${String(act.text ?? "")}`;
  if (act.op !== "check") return `${act.op} ${act.title}`;
  const where = [act.turn ? `turn ${String(act.turn)}` : null, typeof act.snapshot === "string" ? `snapshot ${act.snapshot.slice(0, 10)}` : null].filter(Boolean).join(", ");
  return `check on ${act.title}, \`${String(act.command)}\`: exit ${String(act.exit_code)}${where ? ` (${where})` : ""}\n${String(act.tail ?? "")}`;
}

interface Seen { at: number; seat: string; path: string }
export interface CheckRecord { at: number; seat: string; name: string; command: string; exit_code: number; tail: string; snapshot: string | null; turn: number | null }
export interface NameRow {
  id: number; name: string; status: "open" | "claimed" | "done" | null;
  /** Who is on it: who claimed it (and when), who wrote under it lately (and when last). */
  on: Array<{ seat: string; claimed: number | null; wrote: number | null }>;
  last_write: Seen | null; check: CheckRecord | null; note: { text: string; by: string | null } | null; stalled: boolean; offered_to: string | null;
}
export interface SeatRow { name: string; member_id: string | null; model: string | null; state: "in a turn" | "resting" | "said DONE" | "not started"; since: number | null; on: string[]; offered: string | null }
export interface NamesBoard { at: number; names: NameRow[]; seats: SeatRow[]; touched: string[] }
type Post = { content: string; sender?: { member_id?: string; name?: string | null } };

export class NamesView extends RunnerView {
  readonly tree: Tree;
  private readonly roots: readonly string[];
  private readonly effort: string | null;
  private readonly opens: Seen[] = [];
  private readonly writes: Seen[] = [];
  private readonly claims: Seen[] = [];
  private readonly checks = new Map<string, CheckRecord>();
  /** For every name that covers a path someone opened, wrote, claimed or checked: when that last happened. */
  private readonly moved = new Map<string, number>();
  /** For every such name: who opened, wrote or claimed under it. */
  private readonly lookers = new Map<string, Set<string>>();
  /** Names someone opened or wrote under: not offered as untouched. */
  private readonly touched = new Set<string>();
  /** The paths themselves, as they were opened, written or claimed: the names that can be offered as looked at and left. */
  private readonly looked = new Set<string>();
  /** For every name that covers a path someone wrote: the last write under it. */
  private readonly lastWrite = new Map<string, Seen>();
  private readonly turns = new Map<string, number>();
  private readonly offers = new Map<string, { name: string; at: number }>();
  private readonly offeredTo = new Map<string, Set<string>>();
  private readonly offeredDone = new Set<string>();
  private readonly ids = new Map<string, number>();
  private projected = { acts: -1, tasks: [] as Task[] };

  constructor(seats: readonly ViewSeat[], options: RunnerViewOptions & { files: readonly string[]; effort?: string | null }) {
    super(seats, options);
    this.tree = new Tree(options.files);
    this.roots = options.workspaces ?? ["/workspace"];
    this.effort = options.effort ?? null;
  }

  override turn(seat: string, running: boolean): void {
    super.turn(seat, running);
    if (running) this.turns.set(seat, (this.turns.get(seat) ?? 0) + 1);
  }

  override harness(seat: string, line: string): void {
    super.harness(seat, line);
    if (!this.state.has(seat)) return;
    const at = this.options.now();
    for (const path of filesWritten(line, this.roots)) {
      if (path.startsWith("/")) continue;   // outside the workspace: the seat's own scratch
      this.tree.add(path);
      const seen = { at, seat, path: normal(path) ?? path };
      this.writes.push(seen);
      for (const run of runs(seen.path)) this.lastWrite.set(run, seen);
      this.saw(seen, true, true);
    }
    const command = commandOf(line);
    if (command) for (const path of pointedAt(command, this.tree, this.roots)) this.saw({ at, seat, path }, true, true, this.opens);
  }

  override room(line: RoomLine): void {
    super.room(line);
    const act = readTaskAct(line.content), seat = this.seatOf(line.sender?.name, line.sender?.member_id ?? line.sender_instance_id);
    if (!act || !seat) return;
    const at = this.options.now(), name = act.title.trim();
    if (act.op === "claim") this.saw({ at, seat, path: name }, true, false, this.claims);
    if (act.op !== "check") return;
    this.checks.set(name, { at, seat, name, command: String(act.command ?? ""), exit_code: Number(act.exit_code), tail: String(act.tail ?? ""), snapshot: typeof act.snapshot === "string" ? act.snapshot : null, turn: typeof act.turn === "number" ? act.turn : this.turns.get(seat) ?? null });
    for (const run of runs(name)) this.moved.set(run, at);
  }

  /** The names a seat is on: what it claimed, and what it wrote in the window. */
  onNames(seat: string, now = this.options.now()): string[] {
    return [...new Set([...this.claimed(seat), ...this.lately(now).filter((write) => write.seat === seat).map((write) => write.path)])];
  }

  /**
   * Whether a seat is on name `name` for what reaches it: it claimed a name that covers it, or wrote under it in the window. With
   * own copies (`--workspaces own`) a write stays in its writer's copy until its turn merges, and git tells a conflict to that
   * seat alone, so writes put no one on a name there (as view routing, 65d2313): claims do.
   */
  isOn(seat: string, name: string, now = this.options.now()): boolean {
    return this.claimed(seat).some((mine) => covers(mine, name)) || (!this.options.ownCopies && this.lately(now).some((write) => write.seat === seat && covers(name, write.path)));
  }

  /**
   * Whether a post is on a name the seat is on: what `--view names` hands a seat besides what names it. An act is on its name; a
   * post on the names it gives (a path of the tree, a claimed name, an item's number); a post that gives none, on its sender's.
   */
  touches(seat: string, post: Post): boolean {
    const from = this.seatOf(post.sender?.name, post.sender?.member_id);
    if (from === seat || !this.state.has(seat)) return false;
    const now = this.options.now();
    return this.namesIn(post, from, now).some((name) => this.isOn(seat, name, now));
  }

  /** Who is on a name one of these paths is under, but the seat that wrote them: told when its turn merges. */
  onPaths(paths: readonly string[], except: string): string[] {
    const now = this.options.now();
    return this.seats.map((seat) => seat.name).filter((seat) => seat !== except && paths.some((path) => this.isOn(seat, path, now)));
  }

  /** The offers to make now, as the runner's lines: one to each seat on no name that holds none, if there is a name for it. */
  offer(): Array<{ seat: string; name: string; text: string }> {
    const now = this.options.now(), names = this.seats.map((seat) => seat.name);
    for (const seat of [...this.offeredDone]) if (!this.stands(seat)) this.offeredDone.delete(seat);
    const free = names.filter((seat) => this.onNames(seat, now).length === 0);
    // An offer is kept until the seat takes something or someone else claims or writes the name.
    const acts = [...this.writes, ...this.claims];
    for (const [seat, offer] of [...this.offers]) {
      const taken = acts.some((seen) => seen.seat !== seat && seen.at >= offer.at && (covers(offer.name, seen.path) || covers(seen.path, offer.name)));
      if (taken || !free.includes(seat)) this.offers.delete(seat);
    }
    const offered = new Set([...this.offers.values()].map((offer) => offer.name));
    let open = free.filter((seat) => !this.offers.has(seat) && !(this.stands(seat) && this.offeredDone.has(seat)));
    const made: Array<{ seat: string; name: string; text: string }> = [];
    const give = (name: string, seat: string, why: string) => {
      this.offers.set(seat, { name, at: now });
      if (this.stands(seat)) this.offeredDone.add(seat);
      open = open.filter((other) => other !== seat);
      offered.add(name);
      const quoted = /\s/u.test(name) ? JSON.stringify(name) : name;
      made.push({ seat, name, text: `@${seat} Offered to you: ${quoted} (${why}). \`sharednet task claim ${quoted}\` takes it on.` });
    };
    // Looked at and left, by models other than the seat's: a second pair of eyes of another kind, once per model.
    for (const name of [...this.looked].sort((a, b) => hashOf(a) - hashOf(b))) {
      if (!open.length) break;
      const last = this.moved.get(name);
      if (offered.has(name) || (last !== undefined && now - last < WINDOW_MS)) continue;
      const lookers = [...(this.lookers.get(name) ?? [])], models = new Set(lookers.map((seat) => this.model(seat)));
      const seat = rendezvous(name, open.filter((candidate) => !models.has(this.model(candidate)) && !this.offeredTo.get(name)?.has(this.model(candidate))));
      if (!seat) continue;
      this.offeredTo.set(name, (this.offeredTo.get(name) ?? new Set()).add(this.model(seat)));
      give(name, seat, `looked at by ${lookers.map((looker) => `${looker} (${this.model(looker) || "?"})`).join(", ")}; nothing opened, written or checked under it for ${minutes(last === undefined ? WINDOW_MS : now - last)}`);
    }
    for (const name of this.untouched()) {
      if (!open.length) break;
      if (offered.has(name)) continue;
      give(name, rendezvous(name, open)!, "nobody has opened or written anything under it");
    }
    return made;
  }

  /** What a wake adds to the records it carries: one line. */
  override digest(_you: string, unshown: readonly unknown[] = []): string {
    return `${unshown.length ? `New elsewhere: ${unshown.length} ${unshown.length === 1 ? "post" : "posts"}, \`sharednet read\`. ` : ""}The whole tree: ${NAMES_MD}.`;
  }

  /** The board as data: what `board.json` holds and a seat's own `sharednet` reads. */
  json(): NamesBoard {
    const now = this.options.now(), tasks = this.tasks(), recent = this.lately(now);
    const offeredTo = new Map([...this.offers].map(([seat, offer]) => [offer.name, seat]));
    const active = new Set([...tasks.map((task) => task.title), ...this.writes.map((write) => write.path), ...this.checks.keys(), ...offeredTo.keys()]);
    const names = [...active].map((name): NameRow => {
      const task = tasks.find((candidate) => candidate.title === name), on = new Map<string, { seat: string; claimed: number | null; wrote: number | null }>();
      for (const seat of task?.status === "claimed" ? this.members(task) : []) on.set(seat, { seat, claimed: [...this.claims].reverse().find((claim) => claim.seat === seat && claim.path === name)?.at ?? null, wrote: null });
      for (const write of recent) if (covers(name, write.path)) on.set(write.seat, { ...(on.get(write.seat) ?? { seat: write.seat, claimed: null }), wrote: write.at });
      const last = this.moved.get(name);
      return {
        id: this.idOf(name), name, status: task?.status ?? null, on: [...on.values()],
        last_write: this.lastWrite.get(name) ?? null, check: this.checks.get(name) ?? null, note: task?.note ? { text: task.note.text, by: task.note.by } : null,
        stalled: task?.status === "claimed" && (last === undefined || now - last >= WINDOW_MS), offered_to: offeredTo.get(name) ?? null,
      };
    }).sort((a, b) => a.id - b.id);
    const seats = this.seats.map((seat): SeatRow => {
      const state = this.state.get(seat.name)!;
      return {
        name: seat.name, member_id: seat.member_id ?? null, model: seat.model ?? null, since: state.turnSince, on: this.onNames(seat.name, now), offered: this.offers.get(seat.name)?.name ?? null,
        state: state.turnSince !== null ? "in a turn" : this.stands(seat.name) ? "said DONE" : state.firstTurn === null ? "not started" : "resting",
      };
    });
    return { at: now, names, seats, touched: [...new Set([...this.opens, ...this.writes].map((seen) => seen.path))] };
  }

  /** `board.md`: the names something happened on, then one line per agent. */
  override table(): string {
    const board = this.json(), now = board.at;
    const seat = (row: SeatRow) => `- ${row.name} (${[row.model ?? "?", this.effort].filter(Boolean).join(", ")}): ${row.state === "in a turn" && row.since !== null ? `in a turn for ${minutes(now - row.since)}` : row.state}${row.on.length ? `; on ${row.on.join(", ")}` : ""}${row.offered ? `; offered ${row.offered}` : ""}`;
    return [
      `The names at ${new Date(now).toISOString()}: those something happened on, from every agent's tool calls, the task acts and the checks, not from what anyone said.`,
      "", "Names:", ...board.names.map((name) => `- ${describeName(name, now)}`), "", "Agents:", ...board.seats.map(seat), "",
    ].join("\n");
  }

  protected override tasks(): Task[] {
    if (this.projected.acts !== this.taskActs.length) this.projected = { acts: this.taskActs.length, tasks: this.taskActs.length ? projectTasks(this.taskActs, { together: true }) : [] };
    return this.projected.tasks;
  }

  /** Records what a seat did on a path: every name covering it has been looked at, and (but for a claim) moved and touched. */
  private saw(seen: Seen, moves: boolean, touches: boolean, into?: Seen[]): void {
    into?.push(seen);
    this.looked.add(seen.path);
    for (const run of runs(seen.path)) {
      this.lookers.set(run, (this.lookers.get(run) ?? new Set()).add(seen.seat));
      if (moves) this.moved.set(run, seen.at);
      if (touches) this.touched.add(run);
    }
  }

  /** The shallowest names nobody has opened or written under and nobody is on, never the whole workspace; by depth, then hash. */
  private untouched(): string[] {
    const claims = this.tasks().filter((task) => task.status === "claimed").map((task) => task.title);
    const out: string[] = [];
    for (let level = this.tree.children(""); level.length;) {
      const next: string[] = [];
      for (const name of level.sort((a, b) => hashOf(a) - hashOf(b))) {
        if (claims.some((claim) => covers(claim, name))) continue;
        if (this.touched.has(name) || claims.some((claim) => covers(name, claim))) next.push(...this.tree.children(name));
        else out.push(name);
      }
      level = next;
    }
    return out;
  }

  private namesIn(post: Post, from: string | null, now: number): string[] {
    const act = readTaskAct(post.content);
    if (act) return [act.title.trim()];
    const titles = new Set(this.tasks().map((task) => task.title)), byId = new Map([...this.ids].map(([name, id]) => [id, name]));
    const names = new Set<string>();
    for (const word of post.content.split(/[\s,;()"'`<>[\]{}]+/u)) {
      const id = /^T(\d+)$/u.exec(word)?.[1], name = normal(word, this.roots);
      if (id !== undefined && byId.has(Number(id))) names.add(byId.get(Number(id))!);
      else if (name && titles.has(name)) names.add(name);
      // Only a word that reads as a path is taken for one: `config/` or `io.go`, not the word "config".
      else if (name && /\/|\.\w/u.test(word)) {
        const places = this.tree.places(name);
        if (places.length) names.add(places.length === 1 ? places[0]!.place : name);
      }
    }
    return names.size ? [...names] : from ? this.onNames(from, now) : [];
  }

  private claimed(seat: string): string[] {
    return this.tasks().filter((task) => task.status === "claimed" && this.members(task).includes(seat)).map((task) => task.title);
  }

  private members(task: Task): string[] {
    return [this.holder(task), ...(task.helpers ?? []).map((id, i) => this.seatOf(task.helper_names?.[i], id))].filter((name): name is string => name !== null);
  }

  private model(seat: string): string {
    return this.seats.find((candidate) => candidate.name === seat)?.model ?? "";
  }

  /** The writes of the window, newest last. */
  private lately(now: number): Seen[] {
    let from = this.writes.length;
    while (from > 0 && now - this.writes[from - 1]!.at < WINDOW_MS) from -= 1;
    return this.writes.slice(from);
  }

  private idOf(name: string): number {
    if (!this.ids.has(name)) this.ids.set(name, this.ids.size + 1);
    return this.ids.get(name)!;
  }
}

/** One name's line, as `board.md` lists it and a claim of it is told: who is on it, its last change and check, its note, whether it has stalled. */
export function describeName(name: NameRow, now: number): string {
  const ago = (at: number) => `${minutes(now - at)} ago`;
  return [
    `T${name.id} ${name.name}${name.status === "done" ? " (done)" : ""}`,
    name.on.length ? `on it: ${name.on.map((on) => `${on.seat} (${[on.claimed !== null ? `claimed ${ago(on.claimed)}` : null, on.wrote !== null ? `wrote ${ago(on.wrote)}` : null].filter(Boolean).join(", ")})`).join(", ")}` : "nobody on it",
    ...(name.last_write ? [`last change ${name.last_write.seat}, ${name.last_write.path}, ${ago(name.last_write.at)}`] : []),
    ...(name.check ? [`check by ${name.check.seat} \`${name.check.command}\`: exit ${name.check.exit_code}, ${JSON.stringify(excerpt(name.check.tail.split("\n").filter(Boolean).at(-1) ?? ""))} (${ago(name.check.at)}${name.check.turn !== null ? `, turn ${name.check.turn}` : ""}${name.check.snapshot ? `, snapshot ${name.check.snapshot.slice(0, 10)}` : ""})`] : []),
    ...(name.note ? [`note (${name.note.by ?? "?"}): ${JSON.stringify(excerpt(name.note.text))}`] : []),
    ...(name.stalled ? [`stalled: nothing opened, written or checked under it for ${minutes(WINDOW_MS)} or more`] : []),
    ...(name.offered_to ? [`offered to ${name.offered_to}`] : []),
  ].join("; ");
}
