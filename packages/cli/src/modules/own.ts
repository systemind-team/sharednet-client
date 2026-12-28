/**
 * A module of somebody's own. Where an option takes the name of a built-in way, it also takes a file: `--topology ./tree.py`,
 * `--message-routing ./route.py`, `--message-schema ./handoff.py`. One rule holds for all of them:
 *
 *  - The file is in any language. It reads one question from standard input and prints one answer, both JSON.
 *  - Before the Room opens it is asked once, with the team: `{"team": [{"name": "codex-1", "model": "gpt-6-luna"}, …]}`. What it
 *    answers under `tell` is told to every agent in its first prompt.
 *  - A module that decides about messages is then asked about each: `{"team": […], "message": {"from": "codex-1", "text": "…"}}`.
 *
 * What the answer holds is the slot's: `reaches` (topology.ts), `wake` (routing.ts), `refuse` (protocol.ts).
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";

import { localError } from "../errors.ts";

export interface OwnModule {
  /** The option that names it, for what is said about it. */
  flag: string;
  /** As it was given, without its argument. */
  program: string;
  /** What followed the last colon of `./tree.py:3`. */
  argument: string | null;
  /** Where it is on this machine. */
  file: string;
  sha256: string;
  /** What every agent is told about it. */
  tell: string | null;
}
export interface Teammate { name: string; model: string | null }
export interface OwnQuestion { team: readonly Teammate[]; message?: { from: string; text: string } }
export type OwnAnswer = Record<string, unknown>;

/** A path has a slash in it, so a name that we may add later is never taken for somebody's file. */
export const isOwn = (raw: string | undefined): raw is string => raw !== undefined && raw.includes("/");

/** What a file starts with when nobody has made it executable. */
const RUN_BY: Record<string, string> = { ".py": "python3", ".js": "node", ".mjs": "node", ".ts": "node", ".sh": "sh" };
const LIMIT_MS = 10_000;

export const wrong = (own: Pick<OwnModule, "flag" | "program">, what: string) => localError("invalid_module", `${own.flag} ${own.program}: ${what}`);

/** Finds the file that an option names. Nothing is run yet. */
export function findOwn(flag: string, given: string, cwd: string): OwnModule {
  const colon = given.lastIndexOf(":");
  const [program, argument] = existsSync(resolve(cwd, given)) || colon < 0 ? [given, null] : [given.slice(0, colon), given.slice(colon + 1)];
  const file = resolve(cwd, program);
  if (!existsSync(file) || !statSync(file).isFile()) throw wrong({ flag, program }, "there is no such file.");
  return { flag, program, argument, file, sha256: createHash("sha256").update(readFileSync(file)).digest("hex"), tell: null };
}

/** Asks it one question, in the folder it lies in. Whatever is wrong with the answer is said in one line that names the file. */
export async function askOwn(own: OwnModule, question: OwnQuestion): Promise<OwnAnswer> {
  let runs = true;
  try { accessSync(own.file, constants.X_OK); } catch { runs = false; }
  const by = RUN_BY[extname(own.file)];
  if (!runs && !by) throw wrong(own, `it is not executable (chmod +x), and only ${Object.keys(RUN_BY).join(", ")} run without that.`);
  // It is somebody's program: it gets what it needs to start, and none of the keys in this environment.
  const env = Object.fromEntries(["PATH", "HOME", "LANG", "TMPDIR"].flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]!]])));
  const said = await new Promise<{ code: number | null; out: string; err: string }>((done) => {
    const child = spawn(by ?? own.file, [...(by ? [own.file] : []), ...(own.argument === null ? [] : [own.argument])], { cwd: dirname(own.file), env, timeout: LIMIT_MS, killSignal: "SIGKILL" });
    let out = "", err = "";
    child.stdout.on("data", (part) => (out += part));
    child.stderr.on("data", (part) => (err += part));
    child.on("error", (error) => done({ code: null, out, err: error.message }));
    child.on("close", (code) => done({ code, out, err: code === null && !err ? `it did not end within ${LIMIT_MS / 1000} seconds` : err }));
    child.stdin.on("error", () => undefined); // It need not read the question.
    child.stdin.end(JSON.stringify({ team: question.team.map(({ name, model }) => ({ name, model })), ...(question.message ? { message: question.message } : {}) }));
  });
  if (said.code !== 0) throw wrong(own, `it failed: ${said.err.trim().split("\n").at(-1) || `exit ${said.code}`}`);
  let answer: unknown;
  try { answer = JSON.parse(said.out); } catch { answer = null; }
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) throw wrong(own, `it has to print a JSON object, and printed: ${said.out.trim().slice(0, 200) || "nothing"}`);
  return answer as OwnAnswer;
}

/** What it wants the agents to know. */
export function tellOf(own: OwnModule, answer: OwnAnswer): string | null {
  if (answer.tell === undefined || answer.tell === null) return null;
  if (typeof answer.tell !== "string") throw wrong(own, "tell has to be text.");
  return answer.tell.trim() || null;
}

/** A file may change after the run, so the record has which version of it took part, and what it told the agents. */
export const describeOwn = (own: OwnModule): Record<string, unknown> => ({ program: own.argument === null ? own.program : `${own.program}:${own.argument}`, sha256: own.sha256, ...(own.tell === null ? {} : { tell: own.tell }) });
