/**
 * The name tree (`--view names`). Everything on the board is called by a name, with `/` between its parts. Names come from
 * two places only: the workspace's own directories and files, listed as the run starts, and the names agents give what they
 * claim. One rule matches them: a name covers every path that contains it as whole parts, in a row and anywhere. `lib/system`
 * covers `lib/system/io.nim`; `bace` covers `data/bace/x.csv` and `work/codex-3/bace/out.csv`; `io` does not cover `io.nim`.
 * Nothing here knows what kind of task the workspace holds: a code tree, a data set's folders and a document's files are all
 * names the same way.
 */

const parts = (name: string) => name.split("/").filter(Boolean);

/**
 * A name or path as the tree keeps it: relative to the workspace (under any name the workspace goes by), without `./`, a
 * trailing `/` or `/...`, a `:line` or quotes. The empty string is the whole workspace; null is a path outside it.
 */
export function normal(raw: string, roots: readonly string[] = ["/workspace"]): string | null {
  let name = raw.trim().replace(/^["'`([{]+|["'`,;:.!?)\]}]+$/gu, "");
  if (name.startsWith("/")) {
    const root = roots.find((path) => name === path || name.startsWith(`${path}/`));
    if (!root) return null;
    name = name.slice(root.length);
  }
  name = name.replace(/^\/+/u, "").replace(/^(\.\/)+/u, "").replace(/:\d+(:\d+)?$/u, "").replace(/(\/\.\.\.|\/)+$/u, "");
  return name === "." ? "" : name;
}

/** Every run of a path's parts, in a row: the names that cover it. */
export function runs(path: string): string[] {
  const p = parts(path), out: string[] = [];
  for (let from = 0; from < p.length; from += 1) for (let to = from + 1; to <= p.length; to += 1) out.push(p.slice(from, to).join("/"));
  return out;
}

/** Whether `name` covers `path`: the name's parts appear in the path, whole and in a row. */
export function covers(name: string, path: string): boolean {
  const n = parts(name), p = parts(path);
  if (!n.length) return false;
  for (let at = 0; at + n.length <= p.length; at += 1) if (n.every((part, i) => p[at + i] === part)) return true;
  return false;
}

/** The workspace's files and directories, as listed when the run starts and as seats write new ones. */
export class Tree {
  readonly files = new Set<string>();
  readonly dirs = new Set<string>();
  private readonly kids = new Map<string, Set<string>>();
  private readonly landed = new Map<string, Array<{ place: string; files: number }>>();

  constructor(files: Iterable<string> = []) {
    for (const file of files) this.add(file);
  }

  add(file: string): void {
    const path = normal(file);
    if (!path || this.files.has(path)) return;
    this.files.add(path);
    this.landed.clear();
    const p = parts(path);
    for (let end = 1; end <= p.length; end += 1) {
      const node = p.slice(0, end).join("/"), parent = p.slice(0, end - 1).join("/");
      if (end < p.length) this.dirs.add(node);
      this.kids.set(parent, (this.kids.get(parent) ?? new Set()).add(node));
    }
  }

  has(path: string): boolean {
    return this.files.has(path) || this.dirs.has(path);
  }

  /** The directories and files right under `dir` ("" is the top). */
  children(dir: string): string[] {
    return [...(this.kids.get(dir) ?? [])].sort();
  }

  /** Where a name lands: each place is a path up to and including the name's last part, with how many files are under it. */
  places(name: string): Array<{ place: string; files: number }> {
    const known = this.landed.get(name);
    if (known) return known;
    const n = parts(name), counts = new Map<string, number>();
    if (!n.length) return [];
    for (const file of this.files) {
      const p = parts(file);
      for (let at = 0; at + n.length <= p.length; at += 1) {
        if (!n.every((part, i) => p[at + i] === part)) continue;
        const place = p.slice(0, at + n.length).join("/");
        counts.set(place, (counts.get(place) ?? 0) + 1);
      }
    }
    const landed = [...counts].map(([place, files]) => ({ place, files })).sort((a, b) => b.files - a.files || a.place.localeCompare(b.place));
    this.landed.set(name, landed);
    return landed;
  }
}

/**
 * What a claim names: the first word of its text that reads as a path (a `/` or a `.ext`) and lands in the tree, or a plain word
 * that is the whole claim (`bace`, `config`): in a sentence, a plain word is a word ("compile", "compiler") more often than the
 * directory of that name. Landing in one place, the name is that place's whole path; in several, the word itself, which covers
 * them all. The other words are a note. A text with no such word is a name of the agent's own.
 */
export function resolve(text: string, tree: Tree): { name: string; places: Array<{ place: string; files: number }>; note: string } {
  const words = text.trim().split(/\s+/u).filter(Boolean);
  const pathLike = (word: string) => /\/|\.\w/u.test(normal(word) ?? "");
  for (const word of words.length === 1 ? words : words.filter(pathLike)) {
    const name = normal(word);
    const places = name ? tree.places(name) : [];
    if (!places.length) continue;
    const at = words.indexOf(word);
    return { name: places.length === 1 ? places[0]!.place : name!, places, note: [...words.slice(0, at), ...words.slice(at + 1)].join(" ") };
  }
  return { name: text.trim(), places: [], note: "" };
}

/**
 * The paths a command points at: each word of it that is a file or directory of the tree. A command over the whole tree
 * (`grep -r x .`, `go test ./...`) points at nothing, and neither does a path outside the workspace. What a seat says or
 * claims (`sharednet say "… lib/x.go …"`) is not looking at a file: that part of a command is passed over.
 */
export function pointedAt(command: string, tree: Tree, roots: readonly string[] = ["/workspace"]): string[] {
  const paths = new Set<string>();
  for (const part of command.split(/&&|\|\||[;|\n]/u)) {
    const words = part.split(/[\s&<>()=]+/u).filter(Boolean);
    if (words.slice(0, 3).some((word) => word.replace(/^["'`]+/u, "") === "sharednet")) continue;
    for (const word of words) {
      const path = normal(word, roots);
      if (path && tree.has(path)) paths.add(path);
    }
  }
  return [...paths];
}

/**
 * What one line of a harness stream says a seat looked at: the command it ran (Codex's `command_execution`, Claude Code's
 * Bash) or the path its tool read (Claude Code's Read, Grep, Glob).
 */
export function commandOf(line: string): string | null {
  let event: { type?: string; item?: { type?: string; command?: unknown }; message?: { content?: Array<{ type?: string; name?: string; input?: Record<string, unknown> }> } };
  try { event = JSON.parse(line); } catch { return null; }
  if (event?.type === "item.started" && event.item?.type === "command_execution" && typeof event.item.command === "string") return event.item.command;
  if (event?.type !== "assistant") return null;
  const said = (event.message?.content ?? []).filter((part) => part?.type === "tool_use" && LOOKS.has(part.name ?? ""))
    .flatMap((part) => [part.input?.command, part.input?.file_path, part.input?.path].filter((value): value is string => typeof value === "string"));
  return said.length ? said.join(" ") : null;
}
const LOOKS = new Set(["Bash", "Read", "Grep", "Glob", "LS"]);
