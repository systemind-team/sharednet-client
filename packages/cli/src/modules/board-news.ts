/**
 * The seat's side of `--activity-view=board`: what its own `sharednet` reads from the board the runner writes
 * (board-view.ts, mounted at /run/sharednet/board.json). Items are named by number (`12` or `T12`); a claim is told who
 * else is on the same files or the same thing, and never refused for it; and any command a seat runs mid-turn ends with what changed on
 * its items since it last looked, so news reaches it before its next wake.
 */
import { readFile } from "node:fs/promises";
import type { BoardItem, BoardState } from "./board-view.ts";
import { titleTerms } from "./state.ts";

const NEWS_AT_MOST = 3;

export async function readBoard(path: string): Promise<BoardState | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as BoardState;
  } catch {
    return null;
  }
}

/** The title an item reference stands for: `12` or `T12` is item 12; anything else is a title already. */
export function itemTitle(board: BoardState | null, reference: string): string {
  const number = /^T?(\d+)$/iu.exec(reference.trim())?.[1];
  return (number !== undefined && board?.items.find((item) => item.id === Number(number))?.title) || reference;
}

export function seatName(board: BoardState, memberId: string): string | null {
  return board.seats.find((seat) => seat.member_id === memberId)?.name ?? null;
}

/**
 * Items someone else is on that a new title seems to name: a path in it (`src/a.ts`, `src/`) among their files or in their title,
 * or a word that few titles on the board share (what the work is about, not how titles are phrased: a word in more than a tenth of
 * them says nothing). Told on the claim, never a reason to refuse it.
 */
export function overlapping(board: BoardState, title: string, me: string | null, options: { words?: boolean } = {}): Array<{ item: string; title: string; holder: string | null; helpers: string[]; files: string[]; words: string[] }> {
  const paths = [...title.matchAll(/[\w.@+-]*[/.][\w./@+-]*\w/gu)].map((match) => match[0].replace(/^\.\//u, "")).filter((path) => path.includes("/") || /\.\w+$/u.test(path));
  const named = (file: string) => paths.some((path) => file === path || file.startsWith(`${path.replace(/\/$/u, "")}/`) || file.endsWith(`/${path}`));
  const terms = new Map(board.items.map((item) => [item.id, titleTerms(item.title)]));
  // The own view goes by files only: a word shared by a few titles named broad things more than the same work (12-02).
  const rare = options.words === false ? [] : [...titleTerms(title)].filter((term) => {
    const titles = [...terms.values()].filter((set) => set.has(term)).length;
    return titles > 0 && titles <= Math.max(2, Math.floor(board.items.length / 10));
  });
  return board.items
    .filter((item) => item.status !== "done" && item.title !== title && item.holder !== me && !item.helpers.includes(me ?? ""))
    .map((item) => ({ item, files: item.files.map((file) => file.path).filter(named), words: rare.filter((term) => terms.get(item.id)!.has(term)), inTitle: paths.some((path) => item.title.includes(path)) }))
    .filter((hit) => hit.files.length || hit.words.length || hit.inTitle)
    .sort((a, b) => b.files.length + b.words.length - (a.files.length + a.words.length))
    .slice(0, 3)
    .map(({ item, files, words }) => ({ item: `T${item.id}`, title: item.title, holder: item.holder, helpers: item.helpers, files: files.slice(0, 5), words }));
}

/** What the seat last saw of its items: who was on them, whether stalled, and how far their writes went. */
export interface BoardSeen { at: number; items: Record<string, { status: string; members: string[] }> }

/**
 * What changed since the seat last looked: the files it wrote that are another item's, with who is on that item (said first:
 * that is when it can still step aside or join), outside writes to its own items' files, who joined them, stalls.
 */
export function boardNews(board: BoardState, me: string, seen: BoardSeen | null, options: { collisionsOnly?: boolean } = {}): { news: string[]; seen: BoardSeen } {
  const mine = board.items.filter((item) => item.holder === me || item.helpers.includes(me));
  const members = (item: BoardItem) => [item.holder, ...item.helpers].filter((name): name is string => name !== null);
  const next: BoardSeen = { at: board.at, items: Object.fromEntries(mine.map((item) => [String(item.id), { status: item.status, members: members(item) }])) };
  if (!seen) return { news: [], seen: next };
  const theirs = board.items.filter((item) => !mine.includes(item) && item.status !== "done").flatMap((item) => {
    const wrote = [...new Set(item.others.filter((write) => write.seat === me && write.at > seen.at).map((write) => write.path))];
    const with_ = item.helpers.length ? `, ${item.helpers.length} helping` : "";
    return wrote.length ? [`you wrote ${wrote.join(", ")}, ${wrote.length === 1 ? "a file" : "files"} of T${item.id} ${JSON.stringify(item.title)} (${item.holder ?? "nobody"} holds it${with_})`] : [];
  });
  const news = theirs.concat(mine.flatMap((item) => {
    const before = seen.items[String(item.id)], lines: string[] = [];
    for (const write of item.others) if (write.at > seen.at) lines.push(`${write.seat} wrote ${write.path}, a file of your T${item.id}`);
    // The own view tells only of collisions: who joined and what stalled are the board's, not the seat's to act on.
    if (options.collisionsOnly) return lines;
    for (const name of members(item)) if (before && name !== me && !before.members.includes(name)) lines.push(`${name} joined your T${item.id}`);
    if (item.status === "stalled" && before?.status !== "stalled") lines.push(`your T${item.id} is stalled: nothing written, run or noted for 15 min`);
    return lines;
  }));
  return { news: news.slice(0, NEWS_AT_MOST), seen: next };
}
