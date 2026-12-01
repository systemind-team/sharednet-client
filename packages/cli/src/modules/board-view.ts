/**
 * Module slot: state, `--activity-view=board` (on the open board, `--task-board open`). The board as the runner keeps
 * it, for a team with no lead: every item with who holds it and who helps, how long it has been held, the files
 * written for it and when it last moved, all from the seats' own tool calls and the Room's log; the line its holder or a
 * helper last wrote on where it stands (`task note`); and each seat's state: working while it holds or helps an item
 * or writes without one, free otherwise. Only the runner writes these facts, and nothing in them reads the workspace,
 * so they mean the same for a bug hunt, a factor search or a kernel race.
 *
 * A wake starts with the board: the counts, the reader's items and who else writes their files, what changed since its
 * last wake, items nobody holds, stalled items, free seats, writes no item covers, and the posts it was not handed,
 * counted by item. `concerns` is what `--message-routing board` hands a seat: posts about its items. `offers` names a
 * free seat for an item nobody holds, one seat per item at a time. The whole board is `board.json` and `board.md` in the
 * run's `live/` directory, which every seat mounts read-only; a seat's own `sharednet` reads it there.
 */
import { projectTasks, type Task } from "../board-controls.ts";
import { RUNNER_VIEW_DIR, RunnerView, excerpt, filesWritten, list, minutes, type RoomLine } from "./runner-view.ts";

export const BOARD_JSON = `${RUNNER_VIEW_DIR}/board.json`;
export const BOARD_MD = `${RUNNER_VIEW_DIR}/board.md`;
export const BOARD_VIEW_HELP = `Each time you are woken, the message starts with the board as the runner keeps it from every agent's tool calls and the task acts: who holds or helps which item, for how long, which files were written for it, what changed since your last turn, what nobody holds and who is free. Posts about your items come in full; the others are counted by item, and \`sharednet read\` shows them. Items have numbers, such as T12: \`sharednet task join 12\` to work on one someone holds, \`sharednet task note 12 "<where it stands>"\` to update yours, and T12 in a post to reach whoever is on it. The whole board is in ${BOARD_MD}.`;

/** An item that has not moved for this long is stalled; a seat that wrote without an item this recently is working. */
const STALL_MS = 15 * 60_000;
/** How often the runner writes the board out and names free seats for items nobody holds. */
export const BOARD_VIEW_EVERY_MS = 5_000;
/** Writes to an item's files by seats outside it are shown for this long. */
const RECENT_MS = 10 * 60_000;
const MOST = 6;
/** Up to this many seats every wake lists every item held; above it, the reader's own and what changed. */
const WHOLE_BOARD_UP_TO = 16;
const CHANGES_AT_MOST = 8;
const TOOL_CALL = /"type":"(command_execution|file_change|mcp_tool_call|tool_use)"/u;

interface Item { id: number; files: Map<string, { at: number; seat: string }>; since: number; moved: number }
export interface BoardItem { id: number; title: string; status: "open" | "held" | "stalled" | "done"; holder: string | null; helpers: string[]; since: number; moved: number; files: Array<{ path: string; seat: string; at: number }>; others: Array<{ path: string; seat: string; at: number }>; note: { text: string; by: string | null } | null }
export interface BoardState { at: number; items: BoardItem[]; seats: Array<{ name: string; member_id: string | null; working: boolean; items: number[] }> }
type Post = { content: string; sender?: { member_id?: string; name?: string | null } };

export class BoardView extends RunnerView {
  private readonly items = new Map<string, Item>();
  /** The item each seat acted on last: its writes go to that item while it still holds or helps it. */
  private readonly current = new Map<string, string>();
  private readonly untracked = new Map<string, { at: number; path: string }>();
  private readonly seen = new Map<string, Map<number, string>>();
  private readonly offered = new Map<string, { seat: string | null; asked: Set<string> }>();
  private projected: { acts: number; tasks: Task[] } = { acts: -1, tasks: [] };
  private readonly mineCache = new Map<string, { acts: number; current: string | undefined; tasks: Task[] }>();

  override harness(seat: string, line: string): void {
    super.harness(seat, line);
    if (!TOOL_CALL.test(line)) return;
    const at = this.options.now(), key = this.mine(seat)[0]?.key;
    while (this.recentWrites.length && at - this.recentWrites[0]!.at > RECENT_MS) this.recentWrites.shift();
    if (key) this.itemOf(key).moved = at;
    for (const path of filesWritten(line, this.options.workspaces)) {
      if (path.startsWith("/")) continue;   // outside the workspace: the seat's own scratch
      if (key) this.itemOf(key).files.set(path, { at, seat });
      else this.untracked.set(seat, { at, path });
    }
  }

  override room(line: RoomLine): void {
    super.room(line);
    const act = taskAct(line.content), seat = this.seatOf(line.sender?.name, line.sender?.member_id ?? line.sender_instance_id);
    const task = act && this.tasks().find((t) => t.key === keyOf(act.title));
    if (!act || !seat || !task) return;
    const item = this.itemOf(task.key), now = this.options.now();
    if (act.op === "claim" && this.holder(task) === seat) [item.since, item.moved] = [now, now];
    if (act.op === "join" || act.op === "note") item.moved = now;
    if (act.op === "claim" || act.op === "join" || act.op === "note") this.current.set(seat, task.key);
    if (task.status !== "open") this.offered.delete(task.key);
  }

  override turn(seat: string, running: boolean): void {
    super.turn(seat, running);
    // An offer lasts one turn of the seat it named; after that the next free seat may be named.
    if (!running) for (const offer of this.offered.values()) if (offer.seat === seat) offer.seat = null;
  }

  /** Working (1) or free (0): holds or helps an item, or wrote in the workspace without one lately. */
  working(seat: string): boolean {
    const untracked = this.untracked.get(seat);
    return this.mine(seat).length > 0 || (untracked !== undefined && this.options.now() - untracked.at < STALL_MS);
  }

  /** Whether a post is about one of the seat's items: it names the item's number or one of its files, or comes from someone else on it. */
  concerns(seat: string, post: Post): boolean {
    const from = this.seatOf(post.sender?.name, post.sender?.member_id);
    const ids = numbersIn(post.content);
    return this.mine(seat).some((task) => this.about(this.itemOf(task.key), ids, post.content) || (from !== null && from !== seat && this.members(task).includes(from)));
  }

  /** Free seats out of a turn to name for items nobody holds: one seat per item at a time, longest free first, never twice. */
  offers(): Array<{ seat: string; id: number; title: string }> {
    const pending = new Set([...this.offered.values()].map((offer) => offer.seat));
    const free = this.seats.map((seat) => seat.name)
      .filter((name) => !pending.has(name) && !this.working(name) && this.state.get(name)!.turnSince === null && this.state.get(name)!.firstTurn !== null)
      .sort((a, b) => (this.quietFor(b) ?? 0) - (this.quietFor(a) ?? 0));
    return this.tasks().filter((task) => task.status === "open").flatMap((task) => {
      const offer = this.offered.get(task.key) ?? { seat: null, asked: new Set<string>() };
      const seat = offer.seat === null ? free.find((name) => !offer.asked.has(name)) : undefined;
      if (!seat) return [];
      free.splice(free.indexOf(seat), 1);
      offer.seat = seat; offer.asked.add(seat); this.offered.set(task.key, offer);
      return [{ seat, id: this.itemOf(task.key).id, title: task.title }];
    });
  }

  override digest(you: string, unshown: readonly Post[] = []): string {
    const board = this.json(), now = this.options.now();
    const mine = board.items.filter((item) => item.holder === you || item.helpers.includes(you));
    const free = board.seats.filter((seat) => !seat.working).map((seat) => seat.name);
    const count = (...status: Array<BoardItem["status"]>) => board.items.filter((item) => status.includes(item.status)).length;
    const outside = mine.flatMap((item) => item.others.map((write) => `${write.seat} (T${item.id} ${write.path}, ${minutes(now - write.at)} ago)`));
    const byItem = new Map<string, number>(), live = [...this.items.values()].filter((item) => board.items.some((shown) => shown.id === item.id && shown.status !== "done"));
    for (const post of unshown) {
      const ids = numbersIn(post.content);
      const id = live.find((item) => this.about(item, ids, post.content))?.id;
      const label = id === undefined ? "no item" : `T${id}`;
      byItem.set(label, (byItem.get(label) ?? 0) + 1);
    }
    return [
      `The board (from every agent's tool calls and the task acts, not from what anyone said; the whole board is ${BOARD_MD}):`,
      `Now: ${count("held", "stalled")} items held (${count("stalled")} stalled), ${count("open")} nobody holds, ${count("done")} done; ${board.seats.length - free.length} agents working, ${free.length} free.`,
      ...(mine.length ? mine.map((item) => this.card(item, you)) : ["You hold no item."]),
      // A small team sees every item at every wake, as the runner view shows a small team's whole table.
      ...(board.seats.length <= WHOLE_BOARD_UP_TO ? board.items.filter((item) => !mine.includes(item) && item.status !== "done" && item.status !== "open").map((item) => `- ${this.card(item, null)}`) : []),
      list("Also writing your files", [...outside, ...this.alsoWriting(you, mine)], MOST),
      list("Changed since your last turn", this.changes(you, board.items), CHANGES_AT_MOST),
      list("Nobody holds", board.items.filter((item) => item.status === "open").map((item) => `T${item.id} ${JSON.stringify(item.title)} (${minutes(now - item.since)})`), MOST),
      list(`Stalled (nothing written, run or noted for ${minutes(STALL_MS)} or more)`, board.items.filter((item) => item.status === "stalled").map((item) => `T${item.id} ${JSON.stringify(item.title)} (${item.holder}, ${minutes(now - item.moved)})`), MOST),
      list("Free", free, MOST + 2),
      list("Writing without an item", this.unitemized(you), MOST),
      ...(unshown.length ? [`Posts not handed to you: ${unshown.length} (${[...byItem].sort((a, b) => b[1] - a[1]).map(([label, n]) => `${label}: ${n}`).join(", ")}); \`sharednet read\` shows them.`] : []),
      ...unshown.filter((post) => /@all\b/iu.test(post.content)).slice(-3).reverse().map((post) => `- ${post.sender?.name ?? "someone"} to all: ${JSON.stringify(excerpt(post.content))}`),
    ].filter((line): line is string => line !== null).join("\n");
  }

  override table(): string {
    const board = this.json();
    return [
      `The board at ${new Date(board.at).toISOString()} (from every agent's tool calls and the task acts, not from what anyone said).`,
      "", "Items:", ...board.items.map((item) => `- ${this.card(item, null)}`),
      "", "Agents:", ...board.seats.map((seat) => `- ${seat.name}: ${seat.working ? "working" : "free"}${seat.items.length ? ` on ${seat.items.map((id) => `T${id}`).join(", ")}` : ""}`),
      "", list("Writing without an item", this.unitemized(null), Infinity) ?? "", "",
    ].join("\n");
  }

  /** The board as data: what `board.json` holds and a seat's own `sharednet` reads. */
  json(): BoardState {
    const now = this.options.now();
    const recent = this.recentWrites.filter((write) => now - write.at < RECENT_MS);
    const items = this.tasks().map((task): BoardItem => {
      const item = this.itemOf(task.key), members = this.members(task);
      return {
        id: item.id, title: task.title, holder: this.holder(task), helpers: this.helpers(task), since: item.since, moved: item.moved,
        status: task.status === "done" ? "done" : task.status === "open" ? "open" : now - item.moved >= STALL_MS ? "stalled" : "held",
        files: [...item.files].map(([path, write]) => ({ path, ...write })).sort((a, b) => b.at - a.at),
        // Writes to its files by seats not on it, lately: who else is at the same place.
        others: task.status === "done" ? [] : recent.filter((write) => item.files.has(write.path) && !members.includes(write.seat)).map((write) => ({ ...write })),
        note: task.note ? { text: task.note.text, by: task.note.by } : null,
      };
    }).sort((a, b) => a.id - b.id);
    return { at: now, items, seats: this.seats.map((seat) => ({ name: seat.name, member_id: seat.member_id ?? null, working: this.working(seat.name), items: this.mine(seat.name).map((task) => this.itemOf(task.key).id) })) };
  }

  /** The board's tasks, projected again only when a task act has come in since. */
  protected override tasks(): Task[] {
    if (this.projected.acts !== this.taskActs.length) this.projected = { acts: this.taskActs.length, tasks: this.taskActs.length ? projectTasks(this.taskActs) : [] };
    return this.projected.tasks;
  }

  private card(item: BoardItem, you: string | null): string {
    const now = this.options.now(), lead = you === null ? "" : item.holder === you ? "You hold " : "You help ";
    const state = item.status === "open" ? "nobody holds it" : item.status === "done" ? `done by ${item.holder ?? "someone"}`
      : `${item.holder === you ? "" : `held by ${item.holder}, `}for ${minutes(now - item.since)}, last moved ${minutes(now - item.moved)} ago${item.status === "stalled" ? " (stalled)" : ""}`;
    return [
      `${lead}T${item.id} ${JSON.stringify(item.title)}: ${state}`,
      ...(item.helpers.length ? [`helpers ${item.helpers.join(", ")}`] : []),
      ...(item.files.length ? [`files ${item.files.slice(0, MOST).map((file) => file.path).join(", ")}${item.files.length > MOST ? ` and ${item.files.length - MOST} more` : ""}`] : []),
      ...(item.note ? [`note (${item.note.by ?? "?"}): ${JSON.stringify(excerpt(item.note.text))}`] : []),
    ].join("; ");
  }

  /** Other seats writing files the reader wrote lately outside its items. */
  private alsoWriting(you: string, mine: readonly BoardItem[]): string[] {
    const now = this.options.now(), covered = new Set(mine.flatMap((item) => item.files.map((file) => file.path)));
    const recent = this.recentWrites.filter((write) => now - write.at < RECENT_MS && !write.path.startsWith("/"));
    const yours = new Set(recent.filter((write) => write.seat === you && !covered.has(write.path)).map((write) => write.path));
    return [...new Set(recent.filter((write) => write.seat !== you && yours.has(write.path)).map((write) => `${write.seat} (${write.path}, which you wrote too)`))];
  }

  private unitemized(you: string | null): string[] {
    const now = this.options.now();
    return [...this.untracked].filter(([seat, write]) => seat !== you && this.mine(seat).length === 0 && now - write.at < RECENT_MS).map(([seat, write]) => `${seat} (${write.path})`);
  }

  /** What changed for each item since the reader's last digest, one line each. */
  private changes(you: string, items: readonly BoardItem[]): string[] {
    const before = this.seen.get(you), after = new Map(items.map((item) => [item.id, `${item.status}|${item.holder}|${item.helpers.join(",")}`]));
    this.seen.set(you, after);
    if (!before) return [];
    return items.flatMap((item) => {
      const was = before.get(item.id);
      if (was === after.get(item.id)) return [];
      const [status, holder] = [item.status, item.holder ?? "nobody"];
      if (was === undefined) return [`T${item.id} new: ${JSON.stringify(item.title)}, ${status === "open" ? "nobody holds it" : `held by ${holder}`}`];
      const [wasStatus, wasHolder] = was.split("|");
      if (status === "done") return [`T${item.id} done by ${holder}`];
      if (status === "open") return [`T${item.id} nobody holds it now`];
      if (status === "stalled" && wasStatus !== "stalled") return [`T${item.id} stalled (${holder})`];
      if (wasHolder !== item.holder) return [`T${item.id} now held by ${holder}`];
      return [`T${item.id} helpers now ${item.helpers.join(", ") || "none"}`];
    });
  }

  /** Whether a post names the item: its number (`T12`) or one of its files. */
  private about(item: Pick<Item, "id" | "files">, numbers: ReadonlySet<number>, content: string): boolean {
    if (numbers.has(item.id)) return true;
    for (const path of item.files.keys()) if (content.includes(path)) return true;
    return false;
  }

  /** The claimed items a seat holds or helps, the one it acted on last first: its writes go there. */
  private mine(seat: string): Task[] {
    const acts = this.taskActs.length, current = this.current.get(seat), cached = this.mineCache.get(seat);
    if (cached && cached.acts === acts && cached.current === current) return cached.tasks;
    const tasks = this.tasks().filter((task) => task.status === "claimed" && this.members(task).includes(seat)).sort((a, b) => Number(b.key === current) - Number(a.key === current));
    this.mineCache.set(seat, { acts, current, tasks });
    return tasks;
  }

  private members(task: Task): string[] {
    return [this.holder(task), ...this.helpers(task)].filter((name): name is string => name !== null);
  }

  private helpers(task: Task): string[] {
    return (task.helpers ?? []).map((id, i) => this.seatOf(task.helper_names?.[i], id)).filter((name): name is string => name !== null);
  }

  private itemOf(key: string): Item {
    let item = this.items.get(key);
    if (!item) {
      const now = this.options.now();
      this.items.set(key, (item = { id: this.items.size + 1, files: new Map(), since: now, moved: now }));
    }
    return item;
  }
}

function taskAct(content: string): { op: string; title: string } | null {
  if (!content.startsWith("[sharednet-task:v1] ")) return null;
  try {
    const act = JSON.parse(content.slice(content.indexOf("{"))) as { op?: unknown; title?: unknown };
    return typeof act.op === "string" && typeof act.title === "string" ? { op: act.op, title: act.title } : null;
  } catch {
    return null;
  }
}

const keyOf = (title: string) => title.toLowerCase().replace(/\s/gu, "");
const numbersIn = (content: string) => new Set([...content.matchAll(/\bT(\d+)\b/gu)].map((match) => Number(match[1])));
