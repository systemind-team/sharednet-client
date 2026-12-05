/**
 * The seat's side of `--view names`, in its own `sharednet`. A claim's words are looked up in the workspace's tree, listed in
 * the seat's own container: the same files it can read, nothing hidden from it. `check` runs a command in the seat's own
 * workspace and keeps what it printed, with a snapshot of the workspace as it was then (`refs/checks/`), taken without
 * touching the workspace or its index. Whether the command's result is good is not judged here.
 */
import { readFile } from "node:fs/promises";
import { Tree, covers, resolve } from "./names.ts";
import { LIST_TREE, NAMES_JSON, describeName, type NamesBoard } from "./names-view.ts";

type Exec = (command: string, input: string, env: Record<string, string>) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
type Places = Array<{ place: string; files: number }>;

/** What a check keeps of the command's output: its last lines. */
const TAIL_LINES = 10;
const TAIL_CHARS = 1_500;
/** What a check hands back to the seat that ran it. */
const OUTPUT_CHARS = 6_000;
const MOST = 8;

/**
 * A commit of the workspace as it is, tracked and untracked files alike (not what git ignores), through an index of its own so
 * that neither the files nor the seat's index move; kept as refs/checks/<commit>. Prints the commit, or nothing outside git.
 */
export const SNAPSHOT = [
  "git rev-parse -q --verify HEAD >/dev/null 2>&1 || exit 0",
  'i=$(mktemp) && cp "$(git rev-parse --git-path index)" "$i" 2>/dev/null',
  'GIT_INDEX_FILE="$i" git add -A >/dev/null 2>&1 && t=$(GIT_INDEX_FILE="$i" git write-tree) && c=$(git -c user.name=sharednet -c user.email=check@sharednet commit-tree "$t" -p HEAD -m "sharednet check") && git update-ref "refs/checks/$c" "$c" && echo "$c"',
  'rm -f "$i"',
].join("\n");

export async function readNames(path = NAMES_JSON): Promise<NamesBoard | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as NamesBoard;
  } catch {
    return null;
  }
}

export async function listTree(exec: Exec): Promise<Tree> {
  return new Tree((await exec(LIST_TREE, "", {})).stdout.split("\n").map((line) => line.trim()).filter(Boolean));
}

/** The name a reference stands for: a number on the board (12, T12), or its words looked up in the tree. Null for a number that is no name. */
export function nameOf(reference: string, board: NamesBoard | null, tree: Tree): { name: string; places: Places; note: string } | null {
  const number = /^T?(\d+)$/iu.exec(reference.trim())?.[1];
  if (number === undefined) return resolve(reference, tree);
  const row = board?.names.find((name) => name.id === Number(number));
  return row ? { name: row.name, places: tree.places(row.name), note: "" } : null;
}

/**
 * What a claim is told of its name: where it lands when that is more than one place, how it stands (who is on it, its last
 * change and check, its note, whether it stalled), and, with others on it, the parts under it nobody has opened or written.
 */
export function progress(board: NamesBoard | null, name: string, places: Places, tree: Tree, me: string | null): Record<string, unknown> {
  const row = board?.names.find((candidate) => candidate.name === name);
  const out: Record<string, unknown> = {};
  if (places.length > 1) {
    out.places = places.slice(0, MOST).map((place) => `${place.place} (${place.files} files)`).concat(places.length > MOST ? [`and ${places.length - MOST} more`] : []);
    out.places_note = "The name covers every place it lands in. For one of them, claim its longer name.";
  }
  if (row && board) out.progress = describeName(row, board.at);
  if (row?.on.some((on) => on.seat !== me)) {
    const touched = board!.touched;
    const parts = (places.length ? places.map((place) => place.place) : [name]).flatMap((place) => tree.children(place));
    const untouched = parts.filter((part) => !touched.some((path) => covers(part, path)));
    if (untouched.length) out.untouched = untouched.slice(0, MOST).concat(untouched.length > MOST ? [`and ${untouched.length - MOST} more`] : []);
  }
  return out;
}

/** Runs a check's command in the seat's workspace, then snapshots the workspace. */
export async function runCheck(exec: Exec, command: string): Promise<{ exit_code: number; output: string; tail: string; snapshot: string | null }> {
  const ran = await exec(command, "", {});
  const said = `${ran.stdout}${ran.stderr}`.trimEnd();
  const tail = said.split("\n").slice(-TAIL_LINES).join("\n");
  const snapshot = (await exec(SNAPSHOT, "", {})).stdout.trim();
  return {
    exit_code: ran.exitCode,
    output: said.length > OUTPUT_CHARS ? `…${said.slice(-OUTPUT_CHARS)}` : said,
    tail: tail.length > TAIL_CHARS ? `…${tail.slice(-TAIL_CHARS)}` : tail,
    snapshot: /^[0-9a-f]{40,64}$/u.test(snapshot) ? snapshot : null,
  };
}
