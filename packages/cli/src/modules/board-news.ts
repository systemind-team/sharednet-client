/**
 * The seat's side of `--activity-view=board`: what its own `sharednet` reads from the board the runner writes
 * (board-view.ts, mounted at /run/sharednet/board.json). Items are named by number (`12` or `T12`); a claim is told who
 * else is on the same files, and never refused for it; and any command a seat runs mid-turn ends with what changed on
 * its items since it last looked, so news reaches it before its next wake.
 */
import { readFile } from "node:fs/promises";
import type { BoardItem, BoardState } from "./board-view.ts";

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

/** Items someone else is on whose files, or whose title, a new title names: the paths in it, such as `src/a.ts` or `src/`. */
export function overlapping(board: BoardState, title: string, me: string | null): Array<{ item: string; title: string; holder: string | null; helpers: string[]; files: string[] }> {
  const paths = [...title.matchAll(/[\w.@+-]*[/.][\w./@+-]*\w/gu)].map((match) => match[0].replace(/^\.\//u, "")).filter((path) => path.includes("/") || /\.\w+$/u.test(path));
  if (paths.length === 0) return [];
  const named = (file: string) => paths.some((path) => file === path || file.startsWith(`${path.replace(/\/$/u, "")}/`) || file.endsWith(`/${path}`));
  return board.items
    .filter((item) => (item.status === "held" || item.status === "stalled" || item.status === "open") && item.title !== title && item.holder !== me && !item.helpers.includes(me ?? ""))
    .flatMap((item) => {
      const files = item.files.map((file) => file.path).filter(named);
      return files.length || paths.some((path) => item.title.includes(path)) ? [{ item: `T${item.id}`, title: item.title, holder: item.holder, helpers: item.helpers, files: files.slice(0, 5) }] : [];
    })
    .slice(0, 3);
}

/** What the seat last saw of its items: who was on them, whether stalled, and how far their writes went. */
export interface BoardSeen { at: number; items: Record<string, { status: string; members: string[] }> }

/** What changed on the seat's items since it last looked: outside writes to their files, who joined or left, stalls. */
export function boardNews(board: BoardState, me: string, seen: BoardSeen | null): { news: string[]; seen: BoardSeen } {
  const mine = board.items.filter((item) => item.holder === me || item.helpers.includes(me));
  const members = (item: BoardItem) => [item.holder, ...item.helpers].filter((name): name is string => name !== null);
  const next: BoardSeen = { at: board.at, items: Object.fromEntries(mine.map((item) => [String(item.id), { status: item.status, members: members(item) }])) };
  if (!seen) return { news: [], seen: next };
  const news = mine.flatMap((item) => {
    const before = seen.items[String(item.id)], lines: string[] = [];
    for (const write of item.others) if (write.at > seen.at) lines.push(`${write.seat} wrote ${write.path}, a file of your T${item.id}`);
    for (const name of members(item)) if (before && name !== me && !before.members.includes(name)) lines.push(`${name} joined your T${item.id}`);
    if (item.status === "stalled" && before?.status !== "stalled") lines.push(`your T${item.id} is stalled: nothing written, run or noted for 15 min`);
    return lines;
  });
  return { news: news.slice(0, NEWS_AT_MOST), seen: next };
}
