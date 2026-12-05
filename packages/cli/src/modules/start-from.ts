/**
 * Module slot: start, `--start-from <name>=<patch>[,...] [--start-check <command>]`. The team starts from earlier work on
 * the same goal, not from the plain workspace: each earlier result, a patch on the workspace as it is, becomes a branch of
 * the workspace's repository, and the workspace takes, result by result in the order given (the order they finished),
 * every file that result changed and no earlier one did. A file more than one changed keeps the first one's version. With
 * `--start-check`, a result whose files leave the command failing is left out of the tree and stays a branch. The opening
 * says where the workspace starts: which results are in, which files more than one changed, and the branch names; what to
 * do with the rest is the agents' call. Off by default: the workspace and the opening as before.
 *
 * Why (analysis/arch-search, SWE-sweep): three teams of four fixed 38 hidden bugs between them, about 25 each; git alone
 * could not put their work together (every hunk merge failed the visible tests), file by file with the check it got 28-29,
 * and a team of four started this way got back exactly the three teams' union on go-git (in 28 minutes) and jerryscript,
 * where the same team started from one team's result fixed nothing more in 45 minutes.
 *
 * It is git and the task's own command, nothing that reads what the files say, so it is the same for any goal.
 */
import { localError } from "../errors.ts";

export interface StartFrom {
  results: Array<{ name: string; patch: string }>;
  check: string | null;
}

export interface StartOutcome { name: string; files: string[]; took: string[]; in: boolean; output: string }

export function parseStartFrom(raw: string | undefined, check: string | undefined, read: (path: string) => string): StartFrom | null {
  if (raw === undefined) {
    if (check !== undefined) throw localError("invalid_arguments", "--start-check checks earlier results: add --start-from.");
    return null;
  }
  const pairs = raw.split(",").map((pair) => /^([A-Za-z0-9][A-Za-z0-9._-]*)=(.+)$/u.exec(pair.trim()));
  if (pairs.some((match) => !match)) throw localError("invalid_arguments", "--start-from is <name>=<patch file>[,<name>=<patch file>...], names of letters, digits, '.', '_' and '-'.");
  const names = pairs.map((match) => match![1]!);
  if (new Set(names).size !== names.length) throw localError("invalid_arguments", "--start-from names each result once.");
  if (check !== undefined && !check.trim()) throw localError("invalid_arguments", "--start-check needs a command.");
  return { results: pairs.map((match) => ({ name: match![1]!, patch: read(match![2]!) })), check: check ?? null };
}

/**
 * One result, its patch on stdin: a branch `name` off the workspace's commit at the start, and its files that nothing earlier
 * took put in the tree (never staged); with a check, they are taken back if it fails. Prints `file`, `took`, and `out` + the
 * check's last words.
 */
export function startScript(workspace: string, name: string): string {
  return `set -e
cd '${workspace}'
git rev-parse -q --verify refs/sharednet/start >/dev/null || git update-ref refs/sharednet/start HEAD
base=$(git rev-parse refs/sharednet/start); t=$(mktemp)
GIT_INDEX_FILE=$t git read-tree "$base"
GIT_INDEX_FILE=$t git apply --cached --binary --whitespace=nowarn
c=$(git -c user.name=sharednet -c user.email=runner@sharednet.invalid commit-tree "$(GIT_INDEX_FILE=$t git write-tree)" -p "$base" -m '${name}')
git update-ref 'refs/heads/${name}' "$c"
{ git diff --name-only "$base"; git ls-files --others --exclude-standard; } | sort -u > "$t.taken"
git diff --name-only --no-renames "$base" "$c" > "$t.mine"; : > "$t.put"
while IFS= read -r f; do
  echo "file $f"; grep -qxF -- "$f" "$t.taken" && continue
  if git cat-file -e "$c:$f" 2>/dev/null; then git checkout -q "$c" -- "$f"; git reset -q -- "$f"; else rm -f -- "$f"; fi
  echo "$f" >> "$t.put"
done < "$t.mine"
if [ -n "$START_CHECK" ] && [ -s "$t.put" ] && ! sh -c "$START_CHECK" > "$t.out" 2>&1; then
  while IFS= read -r f; do if git cat-file -e "$base:$f" 2>/dev/null; then git checkout -q "$base" -- "$f"; git reset -q -- "$f"; else rm -f -- "$f"; fi; done < "$t.put"
  echo out; tail -c 1500 "$t.out"
else sed 's/^/took /' "$t.put"; fi
rm -f "$t" "$t".*`;
}

export function startOutcome(name: string, stdout: string): StartOutcome {
  const lines = stdout.split("\n"), out = lines.indexOf("out");
  const field = (key: string) => lines.filter((line) => line.startsWith(`${key} `)).map((line) => line.slice(key.length + 1));
  return { name, files: field("file"), took: field("took"), in: out === -1, output: out === -1 ? "" : lines.slice(out + 1).join("\n").trim() };
}

const LISTED = 100;

/** What the opening says about where the workspace starts. */
export function startNote(outcomes: readonly StartOutcome[], check: string | null): string {
  const changed = new Map<string, number>();
  for (const outcome of outcomes) for (const file of outcome.files) changed.set(file, (changed.get(file) ?? 0) + 1);
  const shared = [...changed].filter(([, count]) => count > 1).map(([file]) => file).sort();
  const results = outcomes.map((outcome) => outcome.in ? outcome.name : `${outcome.name} (left out of the tree: with its files, \`${check}\` failed)`);
  return [
    "Where the workspace starts: not from the plain repository. The runner put earlier work on this same goal together, from these results, in the order they finished: " + results.join(", ") + ".",
    `Each result is a branch of the workspace's repository (\`git diff HEAD ${outcomes[1]?.name ?? outcomes[0]!.name} -- <file>\` shows what it did to a file). A file only one of them changed is here as that one left it.`,
    ...(shared.length ? [`${shared.length} files were changed by more than one; each holds the version of the first among them that is in the tree: ${shared.slice(0, LISTED).join(", ")}${shared.length > LISTED ? ` and ${shared.length - LISTED} more` : ""}.`] : []),
  ].join("\n");
}
