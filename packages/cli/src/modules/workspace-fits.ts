/**
 * What a folder has to be for `--workspaces own`, asked before a Room is opened, of the person's own git on this
 * machine: a repository with a commit, and nothing in it that is neither committed nor ignored. In the containers git has neither the
 * person's settings nor what lies outside the folder: there a filter of theirs would silently not run, and a worktree or a part of a
 * repository would look like a folder without one. And it works there as the agents' user, who may not get at all that the person does.
 */
import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { join } from "node:path";

import { localError } from "../errors.ts";
import type { DockerRunner } from "../goal-run.ts";
import { SHARED_INSTEAD as SHARED, SeatWorkspaces, ELSEWHERE, type Shell } from "./workspaces.ts";

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const listed = (files: readonly string[], most = 6) => files.slice(0, most).join(", ") + (files.length > most ? ` and ${files.length - most} more` : "");

/** This machine's shell, in a folder: git there is the person's. */
export const shellIn = (cwd: string, env: Record<string, string | undefined>): Shell => (script) => new Promise((resolve) => {
  execFile("sh", ["-c", script], { cwd, env: env as NodeJS.ProcessEnv, maxBuffer: 256 * 1024 * 1024 }, (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr }));
});

/** Settings of the person's by which their git takes a file for unchanged that git without them does not. */
const SETTINGS = ["core.autocrlf", "core.eol", "core.fileMode", "core.symlinks"];
/** The same shell, with git as it is in the containers: it has the repository's own settings, and of the person's only their ignore file. */
const without = (sh: Shell, ignore: string | null): Shell => (script) => sh(`unset GIT_CONFIG_GLOBAL GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS; export HOME=/dev/null XDG_CONFIG_HOME=/dev/null GIT_CONFIG_NOSYSTEM=1${ignore === null ? "" : ` GIT_CONFIG_PARAMETERS=${quote(quote(`core.excludesfile=${ignore}`))}`}\n${script}`);

/** `ignore`: the person's own ignore file, null when they have none. `notes`: what they should hear before the run starts. */
export interface Fits { ignore: string | null; notes: string[] }

/** `sh` runs in the workspace. Throws with what to do when the folder does not fit. `outside`: what the run itself keeps there. */
export async function workspaceFits(workspace: string, sh: Shell, outside: readonly string[] = []): Promise<Fits> {
  const refuse = (what: string) => localError("workspace_failed", `--workspaces own ${what}`);
  const git = await lstat(join(workspace, ".git")).catch(() => null);
  if (git && !git.isDirectory()) throw localError("workspace_failed", ELSEWHERE);
  if (!git) {
    const around = await sh("git rev-parse --show-toplevel"), top = around.code === 0 ? around.stdout.trimEnd() : null;
    throw refuse(`starts from what is committed, so the workspace has to be a git repository with a commit${top ? `, and it is a folder inside one: run it in ${top}` : ". Make it one (git init, git add -A, git commit)"}, ${SHARED}.`);
  }
  if ((await sh("[ -s .git/objects/info/alternates ]")).code === 0) throw refuse(`needs the repository itself in the workspace, and part of what this one holds is in another, which .git/objects/info/alternates names, as after git clone --shared or --reference. Bring it in (git repack -a -d && rm .git/objects/info/alternates), ${SHARED}.`);
  const starts = (its: Shell, line?: boolean) => new SeatWorkspaces(its, { main: workspace, seats: "" }, { mergeCheck: null, now: Date.now, run: "", outside }).startsFrom(line);
  await starts(sh);
  // Triples: file, attribute, value.
  const values = (await sh("git ls-files -z | git check-attr -z --stdin filter")).stdout.split("\0").filter((_, at) => at % 3 === 2);
  const named = async (script: string) => (await sh(script)).stdout.split("\n").filter(Boolean);
  // What .gitattributes names for files that are not there yet, too.
  const coming = await named("git ls-files -z -- .gitattributes '**/.gitattributes' | xargs -0 -r cat -- | grep -v '^[[:space:]]*#' | tr -s '[:blank:]' '\\n' | sed -n 's/^filter=//p' | sort -u");
  const filters = [...new Set([...values, ...coming])].filter((value) => !["unspecified", "unset", "set"].includes(value));
  const runs = await Promise.all(filters.map(async (name) => name === "lfs" || (await sh(["clean", "process", "smudge"].map((what) => `git config --get ${quote(`filter.${name}.${what}`)}`).join(" || "))).code === 0));
  const used = filters.filter((_, at) => runs[at]);
  const now = used.filter((name) => values.includes(name));
  if (now.length) throw refuse(`commits the agents' work in a container that has none of your git filters, and files here go through one (${now.join(", ")}): they would be committed as they are, not as the filter leaves them. Use a clone without such files, ${SHARED}.`);
  const theirs = await sh('f=$(git config --type=path --get core.excludesFile) || f="${XDG_CONFIG_HOME:-$HOME/.config}/git/ignore"; [ -f "$f" ] && [ -r "$f" ] && realpath "$f"');
  const ignore = theirs.code === 0 ? theirs.stdout.replace(/\n$/u, "") : null, bare = without(sh, ignore);
  // Without the person's settings git may refuse a folder that is another user's: in the containers it is told not to.
  if ((await bare("git rev-parse --git-dir")).code === 0) await starts(bare, false).catch(async (error: Error) => {
    const has = async (its: Shell, name: string) => (await its(`git config --get ${name}`)).stdout.trim();
    const own = (await Promise.all(SETTINGS.map(async (name) => ({ name, value: await has(sh, name), there: await has(bare, name) })))).filter(({ value, there }) => value !== there);
    throw localError("workspace_failed", `${error.message} Git says so without your own settings, which the agents' containers do not have. ${own.length ? `Give the repository the one${own.length > 1 ? "s" : ""} it needs: ${own.map(({ name, value }) => `git config ${name} ${value}`).join("; ")}` : "What the repository needs of them belongs into its own (git config --local)"}.`);
  });
  return {
    ignore,
    notes: used.length ? [`.gitattributes sends some files through a git filter (${used.join(", ")}) that the agents' containers do not have: a file of that kind an agent adds is committed as it is, not as the filter would leave it`] : [],
  };
}

/** Said of each path that the one who runs this does not get at, NUL after it: "r" when it cannot be read, "w" when it is a folder nobody can put a file in. */
const OUT_OF_REACH = `find . ! -type l -exec sh -c 'for f; do if [ ! -r "$f" ] || { [ -d "$f" ] && [ ! -x "$f" ]; }; then printf "r%s\\0" "\${f#./}"; elif [ -d "$f" ] && [ ! -w "$f" ]; then printf "w%s\\0" "\${f#./}"; fi; done' sh {} + 2>/dev/null; true`;

/** `unreadable`: what the agents' user cannot read and git ignores, by its path in the workspace: no copy gets it. */
export interface Reach { unreadable: string[]; notes: string[] }

/**
 * What of the workspace the agents' user does not get at, in the image. The copies are made and the team's work is written into the workspace
 * as that user: so what is part of the work has to be theirs to read, and the repository theirs to write. A database's folder that another user owns
 * is neither, and git ignores it: it is left out, and the person hears of it.
 */
export async function agentsReach(workspace: string, agents: { image: string; user: string }, docker: DockerRunner, sh: Shell): Promise<Reach> {
  const looked = await docker(["run", "--rm", "--network", "none", "--user", agents.user, "--volume", `${workspace}:/workspace`, "--workdir", "/workspace", "--entrypoint", "sh", agents.image, "-c", OUT_OF_REACH]);
  if (looked.code !== 0) throw localError("container_failed", `Whether the agents can read the workspace could not be asked in ${agents.image}: ${looked.stderr.trim()}`);
  // Of a folder and all that is in it, the folder.
  const out = (what: "r" | "w") => {
    const all = new Set(looked.stdout.split("\0").flatMap((entry) => (entry.startsWith(what) ? [entry.slice(1)] : [])));
    return [...all].filter((path) => !path.split("/").some((_, at, parts) => at > 0 && all.has(parts.slice(0, at).join("/")))).sort();
  };
  const [closed, fixed] = [out("r"), out("w")], who = `the agents' user (${agents.user})`;
  if (!closed.length && !fixed.length) return { unreadable: [], notes: [] };
  const inGit = (path: string) => path === ".git" || path.startsWith(".git/"), its = [...closed, ...fixed].filter(inGit);
  if (its.length) throw localError("workspace_failed", `--workspaces own writes what the team did into the workspace's repository, and ${who} does not get at ${listed(its)}. Give it to them, as the rest is: sudo chown -R --reference=. .git; ${SHARED}.`);
  const ignored = new Set<string>(), asked = [...closed, ...fixed];
  // A command holds 128 KB.
  for (let at = 0; at < asked.length; at += 200) for (const path of (await sh(`printf '%s\\0' ${asked.slice(at, at + 200).map(quote).join(" ")} | git check-ignore -z --stdin`)).stdout.split("\0")) ignored.add(path);
  const work = closed.filter((path) => !ignored.has(path)), unreadable = closed.filter((path) => ignored.has(path)), kept = fixed.filter((path) => !ignored.has(path));
  if (work.length) throw localError("workspace_failed", `--workspaces own makes a copy of the workspace for each agent, and ${who} cannot read ${listed(work)}. Let them read it (chmod -R a+rX), or name it in .gitignore if it is no part of the work: then it is left out. Or name another user with --agent-user, ${SHARED}.`);
  return {
    unreadable,
    notes: [
      ...(unreadable.length ? [`${who} cannot read ${listed(unreadable)}, which git ignores: it is in none of their copies`] : []),
      ...(kept.length ? [`${who} cannot write in ${listed(kept)}: what they change there does not get into the workspace`] : []),
    ],
  };
}
