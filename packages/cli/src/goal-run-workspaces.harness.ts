import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ApiClient } from "./api-client.ts";
import { CliError } from "./errors.ts";
import { DEFAULT_IMAGE, containerName, mergesContainer, parseAgents, runGoal, type DockerRunner } from "./goal-run.ts";
import { DEFAULT_MODULES } from "./modules/index.ts";
import { parseWorkspaces } from "./modules/workspaces.ts";

/**
 * `--workspaces own` (modules/workspaces.ts) in a whole run, for the tests: a fake Docker, whose containers for the
 * merges and the checks run on this machine, and whose overlay volumes are plain copies of the base (sim/<seat>, and sim/.merges to merge in).
 */

export const ROOM = "rom_AbCdEfGhIj";
const AT = "2026-10-05T12:00:00.000Z";
export const UNTIL = ["said /^DONE\\b/", "after 2h"];
// The clock of these runs stands still, and a standing claim (the default) ends a run only once the team has been quiet for a while.
export const FLAGS = { loop: "self", restMs: 120_000, messageRouting: "mentions-only", mentionGate: true, saidBy: "all", claims: "literal" } as const;
const member = (name: string) => `i_Seat${name.replace(/[^a-z0-9]/g, "")}`;
const line = (sequence: number, name: string, content: string) => ({ sequence, content, sender: { member_id: member(name), name }, sender_instance_id: member(name), created_at: AT });
export const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });

export const cleanup: string[] = [];
/** For `afterEach`: what the test's runs left. */
export async function cleanUp(): Promise<void> {
  // A run that broke off may still write into its record.
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })));
}

/**
 * Two Codex seats with own workspaces against a fake Docker whose checks' container runs its git on this machine. `turn` is
 * what a seat's turn does in its copy; `parks` says whether that turn lasts until the run ends (and is cut short by it);
 * `earlier` is the workspace of a run before this one. `recordInside`: the record is in the workspace, as the CLI's own folders have it.
 * `more.wakes`: a line that begins with a seat's name wakes that seat, as in a Room, and with `everyone` the others too; `say` says one. `more.answers`: what Docker prints.
 * The run ends once both seats are idle or parked, and `more.done` says so: then for half a second, in which more may wake them. Under
 * literal claims its time is up then; under standing ones both seats say DONE. `more.said`: whose claim ends it, and then nothing else does:
 * a turn says it with `say`. `more.goal`: the number of the goal's message, 1 for the first goal of a Room. `more.clock`: the
 * clock goes on, a second each time it is read. A turn that throws an error with `exits` ends its harness with that code. `more.refuses`:
 * what is to be said in the Room, and the service does not take now; what is longer than it ever takes it never does. `more.copies`: what the
 * copying of the base says when it could not copy all. `more.firstTurn`: --first-turn. `more.settles`: how long after a line a seat is woken by it; a moment, unless said.
 */
export interface More { firstTurn?: "alone" | "relay"; copies?: string; settles?: (name: string) => Promise<unknown>; unreadable?: string[]; probe?: string; refuses?: (content: string) => boolean; goal?: number; clock?: true; turnLimitMs?: number; until?: string[]; wakes?: boolean; everyone?: true; said?: "any" | "all"; done?: () => boolean; signal?: AbortSignal; gitIgnore?: string; files?: string[]; before?: (workspace: string) => Promise<unknown>; answers?: (args: readonly string[], workspace: string) => string | undefined }
export async function ownRun(turn: (name: string, copy: string, say: (content: string) => void, prompt: string) => Promise<void>, parks: (name: string) => boolean = () => false, fails: (args: readonly string[]) => boolean | string = () => false, checks: [merge?: string, handIn?: string, on?: string] = [], claims: "literal" | "standing" = "literal", until: string[] = UNTIL, earlier?: string, recordInside = false, more: More = {}) {
  const workspace = earlier ?? await mkdtemp(join(tmpdir(), "sharednet-goal-workspaces-ws-"));
  const out = recordInside ? join(workspace, "runs", ROOM) : await mkdtemp(join(tmpdir(), "sharednet-goal-workspaces-"));
  cleanup.push(out, workspace, `${workspace}.seats`);
  const log: string[] = [];
  if (!earlier) {
    git(workspace, "init", "-q", "-b", "main");
    await writeFile(join(workspace, "f.txt"), "one\ntwo\n");
    git(workspace, "add", "-A");
    git(workspace, "commit", "-q", "-m", "base");
    await more.before?.(workspace);
  }
  const seats = parseAgents(["codex:gpt-5.6-luna", "codex:gpt-5.6-luna"]);
  until = more.until ?? until;
  let parked: Array<() => void> = [];
  /** What was said to a seat and has not woken it yet, and how its wait is ended by the next line. */
  const inbox: Record<string, string[]> = {};
  const waits: Record<string, () => void> = {};
  const prompts: Array<{ name: string; prompt: string }> = [];
  const lines: ReturnType<typeof line>[] = [];
  const goalSequence = more.goal ?? 1;
  let sequence = goalSequence + 1;
  const say = (content: string, by?: string) => {
    if (more.said && by) lines.push(line((sequence += 1), by, content));
    const name = /^@(codex-\d)\b/u.exec(content)?.[1];
    if (!more.wakes || !name) return;
    for (const one of more.everyone ? ["codex-1", "codex-2"] : [name]) {
      (inbox[one] ??= []).push(content);
      waits[one]?.();
    }
  };
  const calls: string[][] = [];
  const requests: string[] = [];
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const docker: DockerRunner = async (args, options = {}) => {
    calls.push([...args]);
    const fail = fails(args);
    if (fail) return { code: 1, stdout: "", stderr: fail === true ? "no room for it" : fail };
    const printed = more.answers?.(args, workspace);
    if (printed !== undefined) return ok(printed);
    const group = args[0] === "exec" ? args.find((arg) => arg.startsWith(containerName(ROOM))) ?? "?" : "runner";
    const machine = [containerName(ROOM), mergesContainer(ROOM)].includes(group);
    const name = seats.find((seat) => group === containerName(ROOM, seat.name))?.name ?? "";
    const command = args[0] === "exec" ? args.slice(args.indexOf(group) + 1) : [];
    if (args[0] === "stop") for (const go of parked.splice(0)) go();
    const local = (script: string) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => execFile("sh", ["-c", script], (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr })));
    const seatsDir = `${workspace}.seats`;
    // The base, copied once from the workspace; an overlay volume, a copy of the base; the layers removed at the end.
    // Over what --tmpfs names there is nothing to copy.
    const over = args.flatMap((arg, at) => (args[at - 1] === "--tmpfs" ? [arg.replace("/from", `${seatsDir}/.base`)] : []));
    if (args[0] === "run" && args.includes("--rm") && args.includes("cp")) return (async (copied) => (more.copies ? { ...await copied, code: 1, stderr: more.copies } : copied))(local(`cp -a '${workspace}'/. '${seatsDir}/.base'/${over.map((folder) => ` && find '${folder}' -mindepth 1 -maxdepth 1 -exec rm -rf {} +`).join("")}`));
    if (args[0] === "volume" && args[1] === "create") {
      const seat = args.at(-1)!.replace(`${containerName(ROOM)}-`, "").replace(/-workspace$/u, "");
      return local(`mkdir -p '${seatsDir}/sim/${seat}' && cp -a '${seatsDir}/.base'/. '${seatsDir}/sim/${seat}'/`);
    }
    if (args[0] === "run" && args.at(-1)!.startsWith("find /seats ")) return local(args.at(-1)!.replace("/seats", `'${seatsDir}'`));
    // What git ignores, taken out of the layers.
    if (args[0] === "run" && args.includes("--interactive")) {
      const ran = spawnSync("sh", ["-c", args.at(-3)!.replace("cd /seats ", `cd '${seatsDir}' `), "sh", args.at(-1)!], { input: options.input, encoding: "utf8" });
      return { code: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr };
    }
    // The checks' container, and the one for the merges: their folders are the test's directories.
    if (machine && command[0] === "sh") {
      const own = group === mergesContainer(ROOM) ? `${seatsDir}/sim/.merges` : workspace;
      return local(command[2]!.replaceAll(/'\/workspace(?=['/])/gu, `'${own}`).replaceAll(/'\/main(?=['/])/gu, `'${workspace}`).replaceAll("'/seats/", `'${seatsDir}/sim/`));
    }
    if (command[1] === "join") return ok(JSON.stringify({ member_id: member(name) }));
    if (command.includes("codex")) {
      prompts.push({ name, prompt: options.input ?? "" });
      try {
        await turn(name, join(`${workspace}.seats`, "sim", name), (content) => say(content, name), options.input ?? "");
      } catch (error) {
        // The harness ended with a code of its own, whatever that is.
        const { exits } = error as { exits?: number };
        if (exits === undefined) throw error;
        return { code: exits, stdout: "", stderr: "" };
      }
      options.onLine?.(JSON.stringify({ type: "thread.started", thread_id: `thread-${name}` }));
      if (parks(name)) {
        await new Promise<void>((resolve) => parked.push(resolve));
        return { code: 137, stdout: "", stderr: "" };
      }
      options.onLine?.(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1_000, cached_input_tokens: 800, output_tokens: 100 } }));
      return ok();
    }
    if (command[1] !== "wait") return ok();
    if (!inbox[name]?.length) await new Promise<void>((resolve) => {
      parked.push(resolve);
      waits[name] = () => {
        parked = parked.filter((one) => one !== resolve);
        resolve();
      };
    });
    const content = inbox[name]?.shift();
    if (content === undefined) return { code: 137, stdout: "", stderr: "" };
    // As --settle has it: a seat is not at work in the moment something is said to it.
    await (more.settles?.(name) ?? new Promise((resolve) => setTimeout(resolve, 50)));
    return ok(JSON.stringify({ wake_id: null, fired: ["message"], from: 1, through: 2, messages: [{ sequence: 2, content, sender: { member_id: "i_Runner", name: "runner" } }] }));
  };
  const goal = { message_id: "msg_goal000001", sequence: goalSequence, until, started_at: AT, ended_by: null };
  let said = false, idleSince = 0, closed = false;
  const over = () => {
    if (parked.length < 2 || !(more.done?.() ?? true)) idleSince = 0;
    else idleSince ||= Date.now();
    return idleSince > 0 && (!more.done || Date.now() - idleSince >= 500);
  };
  let tick = Date.parse(AT);
  const client = {
    async request(method: string, path: string, token: string, body?: unknown) {
      if (method !== "GET") requests.push(JSON.stringify([method, path, token, body ?? null]));
      if (path.endsWith("/owner-messages")) {
        const { content } = body as { content: string };
        if (Buffer.byteLength(content) > 32_768) throw new CliError("message_too_long", "The message is too long.", 1);
        if (more.refuses?.(content)) throw new CliError("service_unavailable", "The service does not answer.", 1);
        say(content);
      }
      if (method === "GET" && path === `/rooms/${ROOM}`) return { room: { id: ROOM, type: "board", state: closed ? "closed" : "open", goal: { ...goal, ...(closed ? { ended_by: { trigger: "after 2h", at: AT, detail: null } } : {}) } }, memberships: [] };
      if (method === "POST" && path === `/rooms/${ROOM}/close`) return { room: { state: "closed", goal: { ...goal, ended_by: { ...(body as object), at: AT } } } };
      if (!path.startsWith(`/rooms/${ROOM}/wait?`)) return { message: {} };
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (more.said) return { items: lines.splice(0) };
      if (claims === "literal" && over()) {
        closed = true;
        throw new CliError("room_closed", "The Room has ended.", 4);
      }
      return { items: said || !over() ? [] : (said = true) && [line(sequence + 1, "codex-1", "DONE"), line(sequence + 2, "codex-2", "DONE")] };
    },
  } as unknown as ApiClient;
  const modules = { ...DEFAULT_MODULES, workspaces: parseWorkspaces("own", ...checks), ...(more.probe ? { probe: { command: more.probe, everyMs: 5 } } : {}) };
  const ran = await runGoal(client, "sni_owner-seat", "snk_owner-key", {
    plan: { image: DEFAULT_IMAGE, agents: seats, workspace, cli: { root: "/opt/cli", entry: "src/main.ts" }, codexAuth: { kind: "login", file: "/Users/someone/.codex/auth.json" }, claudeAuth: null, ...(more.gitIgnore ? { gitIgnore: more.gitIgnore } : {}) },
    roomId: ROOM, inviteToken: "rit_invite", goal: "Find and fix the bugs.", goalSequence, until, baseUrl: "http://127.0.0.1:3117", out, checkEveryMs: 60_000, quietChecks: true, modules,
    codeProvenance: { clientCommit: "c".repeat(40), runnerCommit: "c".repeat(40), sourceWorktreeDirty: false, packageVersion: "0.1.17", packageManifestSha256: "1".repeat(64), entrySha256: "2".repeat(64), codeTreeSha256: "3".repeat(64) },
    ...FLAGS, claims, ...(more.said === "any" ? { saidBy: "any", claims: undefined } : {}), ...(more.everyone ? { loop: "wake", restMs: undefined, messageRouting: "broadcast", mentionGate: false } : {}), ...(more.files ? { files: more.files } : {}), ...(more.unreadable ? { unreadable: more.unreadable } : {}), ...(more.turnLimitMs ? { turnLimitMs: more.turnLimitMs } : {}), ...(more.firstTurn ? { firstTurn: more.firstTurn } : {}),
  }, { docker, now: () => (claims === "standing" || more.clock ? new Date((tick += 1_000)) : new Date(AT)), sleep: () => new Promise((resolve) => setTimeout(resolve, 1)), snapshot: null, stderr: (text: string) => void log.push(text), ...(more.signal ? { signal: more.signal } : {}) }).then((result) => ({ error: null, result }), (error: unknown) => ({ error, result: null }));
  const merges = (await readFile(join(out, "merges.ndjson"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((entry) => JSON.parse(entry) as { seat: string; turn: number; outcome: string; total_ms: number; commit?: true; limit?: true; files: string[]; output: string });
  const told = requests.filter((request) => request.includes("/owner-messages")).map((request) => (JSON.parse(request)[3] as { content: string; as: string }));
  return { workspace, out, seats, calls, merges, told, log, modules, prompts, requests, error: ran.error, result: ran.result };
}
