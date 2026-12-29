import { compiledPrompt, COMPILED_HELP, type CompiledState } from "./compiled.ts";
import { controlPaths, isTaskMessage, type Task } from "./board-controls.ts";
import { DEFAULT_MODULES, describeModules, seatEnvironment, type HarnessModules } from "./modules/index.ts";
import { PROBE_HELP, probeMessage } from "./modules/information.ts";
import { SBAR_HELP, renderRequests, requestsFor } from "./modules/protocol.ts";
import { RECRUIT_MARK, TEAM_MARK, Team, isStaffing, nextName, recruitHelp, recruitNote, staffingOf } from "./modules/recruit.ts";
import { RUNNER_VIEW_DIR, RUNNER_VIEW_EVERY_MS, RUNNER_VIEW_HELP, RoomLog, RunnerView, WORKSPACE_ALIASES } from "./modules/runner-view.ts";
import { BOARD_VIEW_EVERY_MS, BOARD_VIEW_HELP, BoardView } from "./modules/board-view.ts";
import { ACTIVITY_HELP, TASK_BOARD_HELP, TASK_JUDGE_HELP, renderActivity } from "./modules/state.ts";
import { apart, firstTurnNote, Relay, type FirstTurn } from "./modules/first-turn.ts";
import { ClaimBoard, missingNote, QUIET_MS, restingNote, STALL_LOOK_S, stalledNote, standingRule, type Claims } from "./modules/standing.ts";
import { seatLabel } from "./modules/team.ts";
import { OwnRouting } from "./modules/routing.ts";
import { reachable, topologyHelp } from "./modules/topology.ts";
import { UnderWay } from "./modules/under-way.ts";
import { COMMITS_EVERY_MS, MERGES, OVERLAY_NEEDS, SeatWorkspaces, layerPath, limited, marked, stopMarked, workspacesRule, type Merge, type MergeOutcome, type WorkspaceKind } from "./modules/workspaces.ts";
import { TASK_HELP, MENTION_HELP, TASK_PROFILE, TASK_HOOK, TASK_HOOK_SETTINGS } from "./task-guard.ts";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { appendFile, chmod, cp, mkdir, readdir, readFile, readlink, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

import type { ApiClient } from "./api-client.ts";
import { CliError, localError } from "./errors.ts";
import { claimsInWords, goalWatch, type GoalWatchResult } from "./goal.ts";
import { GEMINI_IMAGE, GEMINI_KEY, GEMINI_PACKAGE, GEMINI_SECRETS, geminiCommand, geminiEnvironment, geminiSetup, readGeminiEvent } from "./gemini.ts";
import { earlierRoomFile, earlierRoomMarkdown, newcomerNote, planMembers, planResume, resumePrompt, roomControls, usageSince, type FreshReason, type MemberTakeUp, type ResumeSource } from "./goal-resume.ts";
import { assertGoalRunHarnessAgentCount, type GoalRunHarnessResolution } from "./harness-modes.ts";
import { mentions, parseTrigger, saidIn } from "./triggers.ts";
import { TurnSlots } from "./turn-slots.ts";

/**
 * `goal run`: the goal Room, the Agents that work on it, and the runner that
 * ends it, in one command. Each Agent runs in its own Docker container, its
 * sandbox: its own processes, its own home, its own seat. The containers share
 * one thing, the workspace, mounted at /workspace in each. The checks run in
 * one more container, which has the workspace and nothing an Agent installed.
 * The owner's account key never enters any of them.
 * Isolated (`--isolate`), the containers sit on an internal network whose one
 * way out is a gateway the runner starts: it reaches SharedNet and the drivers'
 * model APIs, and holds the model keys itself, so no Agent can reach anything
 * else or read a key.
 * Each Agent works in turns. The runner holds every seat's wait, starts a
 * turn when the seat is woken, and resumes the same harness session, so every
 * Agent is woken by one policy and the record says when and by what.
 */

export type Driver = "codex" | "claude-code" | "gemini";

export interface AgentSpec {
  /** The seat's name in the Room: the driver and a number, `codex-1`, or the one it was given. */
  name: string;
  driver: Driver;
  model: string | null;
}

const DRIVERS: readonly Driver[] = ["codex", "claude-code", "gemini"];
/** A seat's name is also in the names of its container and its home, so it is held to what all of those take. */
const SEAT_NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;
/** Names that already mean something: `@all` is everyone, the runner posts as `runner`, and an isolated run's gateway has its container. */
const TAKEN_NAMES = ["all", "runner", "gateway"];

/**
 * `--agent codex`, `--agent codex:gpt-6-luna`, `--agent claude-code:claude-sonnet-5-5`; repeat it for more seats.
 * There is no upper limit on the number of seats: the machine that holds the containers is the limit.
 * A seat is named after its driver, in the order given (`codex-1`, `codex-2`, `claude-code-1`), unless `=<name>` names it
 * (`--agent codex:gpt-6-luna=lead`): the driver says what runs the seat, not always what the seat is. Naming one renames
 * no other.
 */
export function parseAgents(raws: readonly string[]): AgentSpec[] {
  if (raws.length === 0) {
    throw localError("invalid_arguments", "goal run needs at least one --agent: codex, claude-code or gemini, with :<model> to choose the model.");
  }
  const counts = new Map<Driver, number>();
  const names = new Set<string>();
  return raws.map((raw) => {
    const named = raw.indexOf("=");
    const spec = named === -1 ? raw : raw.slice(0, named);
    const given = named === -1 ? null : raw.slice(named + 1).trim();
    const separator = spec.indexOf(":");
    const driver = (separator === -1 ? spec : spec.slice(0, separator)).trim() as Driver;
    const model = separator === -1 ? null : spec.slice(separator + 1).trim() || null;
    if (!DRIVERS.includes(driver)) throw localError("invalid_arguments", `--agent ${raw}: the driver is codex, claude-code or gemini.`);
    // A model name may carry a router's variant after a colon of its own, as in qwen/qwen3.8-27b:nitro.
    if (model !== null && !/^[A-Za-z0-9._/-][A-Za-z0-9._/:-]{0,99}$/.test(model)) throw localError("invalid_arguments", `--agent ${raw}: that is not a model name.`);
    const number = (counts.get(driver) ?? 0) + 1;
    counts.set(driver, number);
    if (given !== null && !SEAT_NAME.test(given)) throw localError("invalid_arguments", `--agent ${raw}: a seat's name is lower-case letters, digits and hyphens, at most 48, as in deepseek-1.`);
    const name = given ?? `${driver}-${number}`;
    if (TAKEN_NAMES.includes(name) || names.has(name)) throw localError("invalid_arguments", `--agent ${raw}: the name ${name} is taken; every seat needs its own.`);
    names.add(name);
    return { name, driver, model };
  });
}

// ---- Docker ----

export interface DockerResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs `docker <args>`. `env` is added to the Docker client's own environment, which is how a
 * secret reaches a container (`-e NAME` with no value) without appearing in any argument list.
 * With `onLine`, stdout is handed over line by line as it comes and not kept.
 */
export type DockerRunner = (
  args: readonly string[],
  options?: { input?: string; env?: Record<string, string>; onLine?: (line: string) => void },
) => Promise<DockerResult>;

export function dockerRunner(baseEnv: Record<string, string | undefined>, detached = false): DockerRunner {
  // The owner's key has no business near Docker, not even in the client's own environment.
  const { SHAREDNET_API_KEY: _ownerKey, ...clientEnv } = baseEnv;
  return (args, options = {}) =>
    new Promise((resolveRun) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        // Detached, a Ctrl-C in the terminal reaches this process only, and what runs in a container is still heard to its end.
        child = spawn("docker", [...args], { env: { ...clientEnv, ...options.env } as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"], ...(detached ? { detached } : {}) });
      } catch (error) {
        // Node throws some failures to start a program instead of emitting them: a command line longer than the
        // system takes (E2BIG), or no memory to fork (ENOMEM). Thrown here, it rejected the seat's turn and the seat
        // stopped for good, with no failed turn on record and nothing said (2026-12-07: a seat of 32, woken with a
        // 150 KB prompt by a build that still put the prompt on the command line). It is a command that failed.
        resolveRun({ code: 127, stdout: "", stderr: `docker could not be started: ${error instanceof Error ? error.message : String(error)}` });
        return;
      }
      let stdout = "";
      let stderr = "";
      let partial = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (!options.onLine) {
          stdout += chunk;
          return;
        }
        partial += chunk;
        for (let index = partial.indexOf("\n"); index !== -1; index = partial.indexOf("\n")) {
          options.onLine(partial.slice(0, index));
          partial = partial.slice(index + 1);
        }
      });
      child.stderr.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-64_000);
      });
      child.on("error", () => resolveRun({ code: 127, stdout, stderr: "docker could not be started" }));
      child.on("close", (code) => {
        if (options.onLine && partial) options.onLine(partial);
        resolveRun({ code: code ?? 1, stdout, stderr });
      });
      // A docker that ends without reading its input (a container gone, a bad flag) breaks the pipe; unheard, that ended
      // the whole run. Its exit code says what happened.
      child.stdin.on("error", () => undefined);
      child.stdin.end(options.input ?? "");
    });
}

function git(args: readonly string[], cwd: string): Promise<{ code: number; stdout: string }> {
  return new Promise((resolveGit) => {
    execFile("git", [...args], { cwd, maxBuffer: 64 * 1024 }, (error, stdout) => {
      resolveGit({ code: error ? 1 : 0, stdout: String(stdout) });
    });
  });
}

/** Do not mistake a consuming application's repository for the installed CLI's source. */
async function repositoryIdentity(cwd: string): Promise<{ commit: string | null; dirty: boolean | null }> {
  const remote = await git(["config", "--get", "remote.origin.url"], cwd);
  if (remote.code !== 0 || !/(?:^|[/:])systemind-team\/sharednet-client(?:\.git)?$/.test(remote.stdout.trim())) {
    return { commit: null, dirty: null };
  }
  const head = await git(["rev-parse", "HEAD"], cwd);
  const commit = head.stdout.trim().toLowerCase();
  const status = await git(["status", "--porcelain", "--untracked-files=all"], cwd);
  if (head.code !== 0 || !/^[0-9a-f]{40,64}$/.test(commit) || status.code !== 0) return { commit: null, dirty: null };
  const dirty = status.stdout.length > 0;
  return { commit: dirty ? null : commit, dirty };
}

/** Package metadata survives npm installation even when the source repository and its commit do not. */
async function packageIdentity(root: string, entry: string): Promise<{
  packageVersion: string | null;
  packageManifestSha256: string | null;
  entrySha256: string | null;
}> {
  let packageVersion: string | null = null;
  let packageManifestSha256: string | null = null;
  let entrySha256: string | null = null;
  try {
    const manifest = await readFile(join(root, "package.json"), "utf8");
    const parsed = JSON.parse(manifest) as { version?: unknown };
    packageVersion = typeof parsed.version === "string" && parsed.version.length > 0 ? parsed.version : null;
    packageManifestSha256 = sha256(manifest);
  } catch {}
  try {
    entrySha256 = sha256(await readFile(join(root, entry), "utf8"));
  } catch {}
  return { packageVersion, packageManifestSha256, entrySha256 };
}

async function codeTreeSha256(root: string, entry: string): Promise<string | null> {
  const normalizedEntry = entry.replaceAll("\\", "/");
  const roots = normalizedEntry.startsWith("src/") ? ["src"] : normalizedEntry.startsWith("bin/") ? ["bin", "dist"] : [normalizedEntry];
  const files: string[] = [];
  const collect = async (relativePath: string): Promise<void> => {
    const absolutePath = join(root, relativePath);
    try {
      const entries = await readdir(absolutePath, { withFileTypes: true });
      for (const child of entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)) {
        const childPath = `${relativePath.replaceAll("\\", "/")}/${child.name}`;
        if (child.isDirectory()) await collect(childPath);
        else if (child.isFile()) files.push(childPath);
      }
    } catch {
      if (existsSync(absolutePath)) files.push(relativePath.replaceAll("\\", "/"));
    }
  };
  for (const candidate of roots) await collect(candidate);
  const runtimeFiles = files.filter((file) => !file.endsWith(".test.ts") && !file.endsWith(".test.js") && !file.endsWith(".map"));
  if (runtimeFiles.length === 0) return null;
  const digest = createHash("sha256");
  for (const file of runtimeFiles.sort()) {
    digest.update(file).update("\0").update(sha256(await readFile(join(root, file)))).update("\n");
  }
  return digest.digest("hex");
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export interface CodeProvenance {
  clientCommit: string | null;
  runnerCommit: string | null;
  sourceWorktreeDirty: boolean | null;
  packageVersion: string | null;
  packageManifestSha256: string | null;
  entrySha256: string | null;
  codeTreeSha256: string | null;
}

export async function discoverCodeProvenance(cli: { root: string; entry: string }): Promise<CodeProvenance> {
  const [repository, packageMetadata, codeTree] = await Promise.all([
    repositoryIdentity(cli.root),
    packageIdentity(cli.root, cli.entry),
    codeTreeSha256(cli.root, cli.entry),
  ]);
  return {
    clientCommit: repository.commit,
    runnerCommit: repository.commit,
    sourceWorktreeDirty: repository.dirty,
    ...packageMetadata,
    codeTreeSha256: codeTree,
  };
}

/** The image the Agents run in when no --image is given; built on first use. */
export const DEFAULT_IMAGE = "sharednet-goal-agents:1";
export const AGENT_DOCKERFILE = `FROM node:22-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends python3-pytest ripgrep && rm -rf /var/lib/apt/lists/*
RUN npm install -g @openai/codex @anthropic-ai/claude-code ${GEMINI_PACKAGE} && npm cache clean --force
RUN mkdir -p /home/agents /workspace && chown node:node /home/agents /workspace
USER node
WORKDIR /workspace
`;

export const AGENT_USER = "node";
/** `node` in the default image and in every official Node image. */
const AGENT_UID = 1000;
const AGENT_USER_PATTERN = /^(?:[a-z_][a-z0-9_-]{0,31}|[0-9]{1,10}(?::[0-9]{1,10})?)$/;
const CONTAINER_WORKSPACE = "/workspace";
/** Where the container of the runner's git (`--workspaces own`) sees the seats' own copies of the workspace. */
const SEATS_DIR = "/seats";
/** Where the container of the runner's git sees the workspace itself: at /workspace it has the copy in which turns are merged and checked. */
const MAIN_DIR = "/main";
/** Where that container sees the person's own ignore file. */
const CONTAINER_IGNORE = "/etc/sharednet-ignore";
/** What git wrote in the workspace's repository as the seats' user goes to the one it belongs to, or git refuses that person's next commit. */
const GIVE_BACK = 'cd .git 2>/dev/null || exit 0; from=$(id -u "$1" 2>/dev/null || echo "${1%%:*}"); to=$(stat -c %u:%g .); [ "$from" = "${to%%:*}" ] || find . -user "$from" -exec chown -h "$to" {} +';
/** The folder of a run's record, by the names `goal run` gives it. */
const RECORD_NAME = /^rom_[A-Za-z0-9]{6,40}(?:-goal-\d+)?$/;
/** With `--workspaces own`, in which nothing goes into the workspace while a probe reads it: how long one may take. */
const PROBE_LIMIT_S = 600;
/** How long the last merges and checks may take before the runner says that they are what it waits for. */
const FINISHING_NOTED_S = 20;
/** What the runner says to one seat, in characters: a Room takes a message of 32 KB, and a seat acts on less. */
const TOLD_MOST = 8_000;
/** When the service does not take a word to a seat it is said again after a second, then after twice as long each time, up to this. */
const TOLD_PAUSE_MOST_MS = 32_000;
/**
 * What of the files git ignores in a copy is not kept when the run ends: what a package manager or a tool puts there again by itself, and
 * what this CLI notes for its seat. An .env is not kept either: a record is made to be handed on.
 */
const MADE_AGAIN = /^(?:\.sharednet|node_modules|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.tox|\.venv|venv)$/u;
const SECRET = /^\.env(?!\.example$)(?:[.~].*)?$/u;
/**
 * Takes what seats made or changed where git ignores it out of their layers: `<seat>/<path>` with NUL between, from stdin, in the folder of
 * the layers, into .kept/<seat>/<path>, for the user \`$1\`, but no .env, also none that is in a folder such as
 * a build. A layer notes a file that was deleted as a character device: that is no file.
 */
const TAKE_IGNORED = `cd ${SEATS_DIR} && mkdir -p .kept && xargs -0 -r sh -c 'for f; do seat="\${f%%/*}" path="\${f#*/}"; from="$seat/upper/$path"; { [ -e "$from" ] || [ -h "$from" ]; } && [ ! -c "$from" ] || continue; mkdir -p "$(dirname "./.kept/$seat/$path")" && mv "$from" "./.kept/$seat/$path" || exit 255; done' sh && find .kept -type c -exec rm -f {} + && find .kept \\( -name .env -o -name ".env.*" -o -name ".env~*" \\) ! -name .env.example -prune -exec rm -rf {} + && find .kept -depth -type d -exec rmdir {} + 2>/dev/null; [ ! -d .kept ] || { chown -R "$1" .kept && cd .kept && du -sk *; }`;
const CONTAINER_HOMES = "/home/agents";
const CONTAINER_CLI = "/opt/sharednet";
const CONTAINER_CODEX_AUTH = "/run/codex/auth.json";
/**
 * A turn that fails did not happen: the seat keeps its prompt and its wake, rests, and tries again. It rests this
 * long after the first failure, twice as long after each further one in a row, and never longer than the cap.
 * No seat is retired: a provider that refuses connections for ten minutes used to leave a team of 64 with a
 * handful of seats, and `--said-by all` waiting for the rest. The same holds for a wait that fails.
 * docs/decisions/2026-11-29-goal-run-is-a-reliable-pipe.md, D1.
 */
const FAILED_TURN_REST_MS = 120_000;
const FAILED_TURN_REST_CAP_MS = 1_800_000;
/** The run's log says so once when a seat has failed this many times in a row, and once when it works again. */
const FAILED_TURNS_NOTED = 3;
/** How often what the seats said is looked through for a call for another agent. */
const STAFF_EVERY_MS = 2_000;
export const failedTurnRestMs = (failedInARow: number): number => Math.min(FAILED_TURN_REST_CAP_MS, FAILED_TURN_REST_MS * 2 ** Math.max(0, failedInARow - 1));

/** The gateway of an isolated run: the one container on its internal network that has a way out. */
export const GATEWAY_IMAGE = "nginx:1.27-alpine";
const GATEWAY_ALIAS = "gateway";
const GATEWAY_PORTS = { sharednet: 8081, openai: 8080, anthropic: 8082 } as const;
/** Where the gateway's image keeps the certificate authorities it checks a model API's certificate against. */
const GATEWAY_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";

/**
 * What an isolated Agent holds where its harness wants a key. It is made for one run and is a key
 * nowhere else: the gateway signs a request with the real key only when the request carries this
 * run's placeholder, so nothing outside the run's own containers can borrow the key.
 */
export type KeyPlaceholders = Record<"OPENAI_API_KEY" | "ANTHROPIC_API_KEY" | "CLAUDE_CODE_OAUTH_TOKEN", string>;

export function keyPlaceholders(secret: string = randomBytes(24).toString("hex")): KeyPlaceholders {
  // The placeholders are written into the gateway's configuration: hexadecimal only.
  if (!/^[0-9a-f]{32,}$/.test(secret)) throw localError("invalid_local_state", "A run's key placeholder is made of at least 32 hexadecimal digits.");
  return {
    OPENAI_API_KEY: `sk-isolated-${secret}`,
    ANTHROPIC_API_KEY: `sk-ant-api03-isolated-${secret}`,
    CLAUDE_CODE_OAUTH_TOKEN: `sk-ant-oat01-isolated-${secret}`,
  };
}

/** The internal network and the gateway of an isolated run, named for its Room. */
export function isolationNames(roomId: string): { network: string; gateway: string } {
  return { network: `sharednet-goal-${roomId}-net`, gateway: `sharednet-goal-${roomId}-gateway` };
}

/**
 * One server block of the gateway: a port, the upstream it forwards to, and what it adds. A `guard`
 * refuses a request before it is signed. An upstream reached over TLS must show a certificate
 * that is valid for its name: a key is sent only to the API the run names.
 */
function gatewayServer(port: number, upstream: string, log: string, headers: string[], readTimeout: string, guard: string | null = null): string {
  const url = new URL(upstream);
  const verify = url.protocol === "https:" ? [
    "    proxy_ssl_verify on;",
    "    proxy_ssl_verify_depth 4;",
    `    proxy_ssl_trusted_certificate ${GATEWAY_CA_BUNDLE};`,
    `    proxy_ssl_name ${url.hostname};`,
  ] : [];
  return [
    "server {",
    `  listen ${port};`,
    `  access_log /var/log/nginx/${log}.log trace;`,
    "  client_max_body_size 64m;",
    "  location / {",
    ...(guard === null ? [] : [`    ${guard}`]),
    `    proxy_pass ${upstream};`,
    `    proxy_set_header Host ${url.host};`,
    ...headers.map((header) => `    ${header}`),
    "    proxy_set_header Upgrade $http_upgrade;",
    "    proxy_set_header Connection $connection_upgrade;",
    "    proxy_ssl_server_name on;",
    ...verify,
    "    proxy_http_version 1.1;",
    "    proxy_buffering off;",
    `    proxy_read_timeout ${readTimeout};`,
    "  }",
    "}",
  ].join("\n");
}

/**
 * The gateway's nginx configuration, as a template the nginx image fills from its environment when
 * it starts: the keys are written into it there, inside the gateway, and appear in no argument.
 * A model request is signed only when it carries this run's placeholder; any other caller gets 403.
 * Every request is logged with the address of the container it came from.
 */
export function gatewayTemplate(input: { sharednet: string; isolation: Isolation; codex: boolean; claudeAuth: RunPlan["claudeAuth"]; placeholders: KeyPlaceholders }): string {
  const blocks = [
    "log_format trace escape=json '{\"time\":\"$time_iso8601\",\"client\":\"$remote_addr\",\"method\":\"$request_method\",'",
    "  '\"uri\":\"$request_uri\",\"status\":$status,\"request_time\":$request_time,\"bytes_sent\":$body_bytes_sent}';",
    "map $http_upgrade $connection_upgrade { default upgrade; '' ''; }",
    gatewayServer(GATEWAY_PORTS.sharednet, input.sharednet, "sharednet", [], "120s"),
  ];
  if (input.codex) {
    const guard = `if ($http_authorization != "Bearer ${input.placeholders.OPENAI_API_KEY}") { return 403; }`;
    blocks.push(gatewayServer(GATEWAY_PORTS.openai, input.isolation.openai, "openai", ['proxy_set_header Authorization "Bearer ${OPENAI_API_KEY}";'], "900s", guard));
  }
  if (input.claudeAuth !== null) {
    const header = input.claudeAuth === "ANTHROPIC_API_KEY"
      ? 'proxy_set_header x-api-key "${ANTHROPIC_API_KEY}";'
      : 'proxy_set_header Authorization "Bearer ${CLAUDE_CODE_OAUTH_TOKEN}";';
    const guard = input.claudeAuth === "ANTHROPIC_API_KEY"
      ? `if ($http_x_api_key != "${input.placeholders.ANTHROPIC_API_KEY}") { return 403; }`
      : `if ($http_authorization != "Bearer ${input.placeholders.CLAUDE_CODE_OAUTH_TOKEN}") { return 403; }`;
    blocks.push(gatewayServer(GATEWAY_PORTS.anthropic, input.isolation.anthropic, "anthropic", [header], "900s", guard));
  }
  return `${blocks.join("\n")}\n`;
}

/** One container of a run: an Agent's, named for its seat, or with no seat, the checks'. */
export function containerName(roomId: string, seat?: string): string {
  return seat === undefined ? `sharednet-goal-${roomId}` : `sharednet-goal-${roomId}-${seat}`;
}

/** `--workspaces own`: where the runner's git works, and what copies the workspace as the run starts: names no seat can have. */
export const mergesContainer = (roomId: string) => `${containerName(roomId)}${MERGES}`;
export const baseContainer = (roomId: string) => `${containerName(roomId)}.base`;

/** Every container one run starts, so that whatever stops the run can remove them all. */
export function runContainers(roomId: string, agents: readonly Pick<AgentSpec, "name">[], workspaces: WorkspaceKind = "shared"): string[] {
  const copies = workspaces === "shared" ? [] : [mergesContainer(roomId), baseContainer(roomId)];
  return [...agents.map((agent) => containerName(roomId, agent.name)), containerName(roomId), ...copies];
}

/** `--workspaces own`: beside the workspace, the base every copy is a layer over and each copy's own layer; and the overlay volumes of the two. */
export const seatsFolder = (workspace: string) => `${workspace}.seats`;
export const seatVolume = (roomId: string, seat: string) => `${containerName(roomId, seat)}-workspace`;
/** Whose copies a run has: its seats', and the one in which the runner makes what goes into the workspace. */
const copiesOf = (agents: readonly Pick<AgentSpec, "name">[]) => [...agents.map((agent) => agent.name), MERGES];
export const copyVolumes = (roomId: string, agents: readonly Pick<AgentSpec, "name">[], workspaces: WorkspaceKind) => workspaces === "shared" ? [] : copiesOf(agents).map((name) => seatVolume(roomId, name));

/**
 * A process as another one on this machine can look for it: which boot, which set of process ids, its id and when it started, as an id
 * is given out again. Null when it is not there.
 */
async function processMark(pid: number): Promise<string[] | null> {
  try {
    const [boot, stat] = await Promise.all(["/proc/sys/kernel/random/boot_id", `/proc/${pid}/stat`].map((file) => readFile(file, "utf8")));
    // The name, in brackets, may hold anything; the start is the 20th field after it.
    return [boot!.trim(), await readlink("/proc/self/ns/pid"), String(pid), stat!.slice(stat!.lastIndexOf(")") + 2).split(" ")[19]!];
  } catch {
    return null;
  }
}

const ENDED = "ended";
/** Whether the runner that left this mark is gone for sure (killed, or the machine started again since), or there for sure; or null. A run that has ended, and left its copies, writes ENDED there. */
async function runnerStands(mark: string): Promise<"gone" | "there" | null> {
  if (mark === ENDED) return "gone";
  const [boot, ids, pid, start] = mark.split(" ");
  const here = await processMark(process.pid);
  if (!here || !start) return null;
  if (boot !== here[0]) return "gone";
  return ids !== here[1] ? null : (await processMark(Number(pid)))?.[3] === start ? "there" : "gone";
}

/** Why the seats' copies cannot be made beside this workspace now, or null: those of another run are there. Its run may still be going. */
export async function seatsThere(workspace: string, docker: DockerRunner): Promise<string | null> {
  const folder = seatsFolder(workspace);
  if (!existsSync(folder)) return null;
  const [room = "", mark = ""] = (await readFile(join(folder, ".room"), "utf8").catch(() => "")).split("\n");
  const running = room && (await docker(["inspect", "--format", "{{.State.Running}}", containerName(room)])).stdout.trim() === "true";
  const work = `what its agents changed may be nowhere else, and is in ${folder}/<agent>/upper`;
  // The overlay's own working folders in it are root's.
  const away = `sudo rm -rf ${/^[\w./-]+$/u.test(folder) ? folder : `'${folder.replaceAll("'", `'\\''`)}'`}`;
  const runner = await runnerStands(mark);
  // While the copies are made there is no container yet to ask.
  if (runner === "there" || (running && runner !== "gone")) return `Another run is working on this workspace, in Room ${room}: its agents' copies are in ${folder}. Wait until it has ended, or give this run a copy of the workspace.`;
  return running
    ? `An earlier run on this workspace, in Room ${room}, broke off: its containers still run, and nothing watches them. Stop them with\n  docker ps -aq --filter name=${containerName(room)} | xargs -r docker rm -f\n  docker volume ls -q --filter name=${containerName(room)} | xargs -r docker volume rm\nThen look into the copies: ${work}. Move that folder away, or delete it (${away}), and this run can start.`
    : `${folder} is still there from an earlier run${room ? ` (Room ${room})` : ""}: ${work}. Move it away first, or delete it (${away}).`;
}

/**
 * What the runs themselves keep in the workspace, by its path there: the \`records\` of this run and of earlier ones (./runs by default); and
 * in \`all\` also the earlier messages a resumed run writes, and files that belong to the run, such as the goal's. With --workspaces own
 * it never travels between the copies, and need not be committed. What the person has committed of it is part of the repository like any other file.
 */
export async function runFiles(workspace: string, record: string, files: readonly string[] = []): Promise<{ records: string[]; all: string[] }> {
  const real = (path: string): string => {
    try {
      return realpathSync(path);
    } catch {
      return dirname(path) === path ? path : join(real(dirname(path)), basename(path));
    }
  };
  const inside = (path: string) => {
    const from = relative(real(workspace), real(path));
    return from && !isAbsolute(from) && from.split(sep)[0] !== ".." ? from : null;
  };
  const committed = async (path: string) => {
    const tracked = existsSync(join(workspace, ".git")) ? await git(["ls-files", "--", path], workspace) : { code: 0, stdout: "" };
    return tracked.code !== 0 || tracked.stdout !== "";
  };
  const own = inside(record);
  const leftIn = async (folder: string, name: RegExp) => {
    const left: string[] = [];
    for (const entry of await readdir(join(workspace, folder)).catch(() => [])) {
      const path = join(folder, entry);
      if (name.test(entry) && path !== own && !(await committed(path))) left.push(path);
    }
    return left;
  };
  const records = own ? [own, ...await leftIn(dirname(own), RECORD_NAME)] : [], named: string[] = [];
  for (const path of files.map(inside)) if (path && !(await committed(path))) named.push(path);
  return { records, all: [...records, ...await leftIn(dirname(earlierRoomFile(null)), /\.md$/u), ...named] };
}

/**
 * The port of a development service on this machine's loopback, the one plain-HTTP address the CLI
 * accepts. Inside a container that address is the container's own, so the runner forwards the
 * same port to this machine in each Agent's container; the Agents then use the address the runner uses.
 */
export function loopbackPort(baseUrl: string): number | null {
  const url = new URL(baseUrl);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") return null;
  return Number(url.port || 80);
}

const FORWARDER = `const net = require("node:net");
const port = Number(process.argv[1]);
const target = process.argv[2] || "host.docker.internal";
net.createServer((socket) => {
  const upstream = net.connect(port, target);
  socket.pipe(upstream).pipe(socket);
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
}).listen(port, "127.0.0.1");`;
const FORWARDER_PROBE = `require("node:net").connect(Number(process.argv[1]), "127.0.0.1").on("connect", () => process.exit(0)).on("error", () => process.exit(1));`;

/** Where an isolated run's gateway sends each driver's model requests. */
export interface Isolation {
  openai: string;
  anthropic: string;
}

/**
 * Codex's model API: OpenAI's own, or what `--model-api` names with its path, such as
 * https://openrouter.ai/api/v1. Any other host is a provider of Codex's own, reached over HTTP.
 * Nothing in the environment chooses it: a run that does not name an API uses OpenAI's.
 */
export interface CodexApi {
  origin: string;
  path: string;
  custom: boolean;
}

/** OpenAI's API stays Codex's built-in provider; any other is one the run names for it. */
export function codexApi(value: string | undefined): CodexApi {
  if (!value?.trim()) return { origin: OPENAI_ORIGIN, path: "/v1", custom: false };
  const url = modelUrl(value);
  return { origin: url.origin, path: url.pathname.replace(/\/+$/, "") || "/v1", custom: url.origin !== OPENAI_ORIGIN };
}

export interface RunPlan {
  image: string;
  /** The user the Agents and the checks run as in the image: `node` in the default image. */
  agentUser?: string;
  /** Set, the run is isolated: an internal network, and a gateway that holds the model keys. */
  isolation?: Isolation | null;
  agents: AgentSpec[];
  workspace: string;
  /** This CLI's own package on this machine, mounted into each Agent's container so the Agents run the same version. */
  cli: { root: string; entry: string };
  /** How the Codex seats sign in: an API key from this environment, or this machine's Codex login. */
  codexAuth: { kind: "api-key" } | { kind: "login"; file: string } | null;
  /** Where the Codex seats' model API is; OpenAI's own when it is left out. */
  codexApi?: CodexApi;
  /** The variable that signs the Claude Code seats in, passed through by name. */
  claudeAuth: "CLAUDE_CODE_OAUTH_TOKEN" | "ANTHROPIC_API_KEY" | null;
  /** With `--workspaces own`: the person's own ignore file (git's core.excludesFile), so that the runner's git leaves out what theirs does. */
  gitIgnore?: string | null;
}

/** The package root of the CLI that is running: the directory with its package.json. */
export function cliPackage(entry: string): { root: string; entry: string } {
  for (let directory = dirname(entry); directory !== dirname(directory); directory = dirname(directory)) {
    if (existsSync(join(directory, "package.json"))) return { root: directory, entry: relative(directory, entry) };
  }
  throw localError("invalid_local_state", "The SharedNet CLI's own package could not be found, so it cannot be handed to the Agents.");
}

type Owner = { uid: number; gid: number };
const ownerOf = (path: string): Promise<Owner | null> => stat(path).then(({ uid, gid }) => ({ uid, gid }), () => null);

/**
 * Who the Agents and the checks run as when nobody is named: the image's own user, unless it cannot write the
 * workspace. A mounted directory keeps its owner on Linux, so uid 1000 cannot write another user's, and the first
 * seat, which keeps its Room file there, could not even join. The Agents then run as the workspace's owner. Docker
 * says what can be written: Docker Desktop maps owners, and there every workspace can.
 */
async function workspaceUser(workspace: string, image: string, docker: DockerRunner, log: (line: string) => void, owner: Owner | null, ownCopies = false): Promise<string> {
  if (owner === null || owner.uid === AGENT_UID) return AGENT_USER;
  const writes = async (user: string) =>
    (await docker(["run", "--rm", "--network", "none", "--user", user, "--volume", `${workspace}:${CONTAINER_WORKSPACE}`, "--entrypoint", "test", image, "-w", CONTAINER_WORKSPACE])).code === 0;
  const user = `${owner.uid}:${owner.gid}`;
  // Where the run commits in the person's repository, git makes folders there that only their owner can write: the person could not commit meanwhile.
  const asOwner = ownCopies && owner.uid !== 0 && await writes(user);
  if (!asOwner && await writes(AGENT_USER)) return AGENT_USER;
  // Not as root: Claude Code refuses to work unattended as root, and root's files are rarely meant for a team.
  if (owner.uid === 0 || !(await writes(user))) {
    throw localError("workspace_not_writable", `The Agents run as ${AGENT_USER} (uid ${AGENT_UID}), who cannot write ${workspace}. Use a directory that belongs to you, or name another user with --agent-user.`);
  }
  log(`goal: ${asOwner ? `${workspace} is not the image's user's` : `the image's user cannot write ${workspace}`}, so the Agents run as its owner, ${user}\n`);
  return user;
}

/**
 * Everything goal run needs before it creates anything: Docker, the image, a workspace the Agents can
 * write, and a way for each driver to sign in. A run that would fail half-way is refused here instead.
 */
export async function prepareRun(
  input: { agents: AgentSpec[]; image: string | null; workspace: string; env: Record<string, string | undefined>; home: string; entry: string; agentUser?: string | null; isolate?: boolean; modelApi?: string | null; ownCopies?: boolean },
  docker: DockerRunner,
  log: (line: string) => void,
  pause: (ms: number) => Promise<void> = (ms) => new Promise((resolvePause) => setTimeout(resolvePause, ms)),
  owner: (path: string) => Promise<Owner | null> = ownerOf,
): Promise<RunPlan> {
  const gemini = input.agents.some((agent) => agent.driver === "gemini");
  if (gemini && input.isolate) throw localError("invalid_arguments", "A gemini Agent cannot be isolated yet: the run's gateway has no way to Google's model API.");
  if (gemini && !input.env[GEMINI_KEY]?.trim()) throw localError("agent_auth_missing", `A gemini Agent signs in with ${GEMINI_KEY}; set it.`);
  if ((await docker(["info", "--format", "{{.ServerVersion}}"])).code !== 0) {
    throw localError("docker_unavailable", "goal run starts the Agents in Docker containers; start Docker, then run it again.");
  }
  if (input.agentUser != null && !AGENT_USER_PATTERN.test(input.agentUser)) throw localError("invalid_arguments", `--agent-user ${input.agentUser}: that is not a user name or uid.`);
  const image = input.image ?? (gemini ? GEMINI_IMAGE : DEFAULT_IMAGE);
  // Docker Desktop waking from idle can answer `info` before it can see its images: ask again before building.
  let present = false;
  for (let attempt = 0; attempt < 5 && !present; attempt += 1) {
    if (attempt > 0) await pause(1_000);
    present = (await docker(["image", "inspect", image])).code === 0;
  }
  if (!present) {
    if (input.image !== null) throw localError("image_not_found", `The image ${image} is not on this machine.`);
    log(`goal: building the Agents' image ${image}, once; this takes a few minutes\n`);
    const built = await docker(["build", "-t", image, "-"], { input: AGENT_DOCKERFILE });
    if (built.code !== 0) throw localError("image_build_failed", `The Agents' image could not be built: ${built.stderr.trim().split("\n").slice(-3).join(" ")}`);
  }
  const agentUser = input.agentUser ?? (await workspaceUser(input.workspace, image, docker, log, await owner(input.workspace), input.ownCopies));
  // An image made before Gemini seats existed has no `gemini`, and each of its turns would fail: asked here, without a key or a network.
  if (gemini && (await docker(["run", "--rm", "--network", "none", "--entrypoint", "timeout", image, "15", "gemini", "--version"])).code !== 0) {
    throw localError("agent_runtime_missing", `The image ${image} has no working gemini command, which a gemini Agent needs (npm install -g ${GEMINI_PACKAGE}).`);
  }
  let codexAuth: RunPlan["codexAuth"] = null;
  const codex = codexApi(input.modelApi ?? undefined);
  if (input.agents.some((agent) => agent.driver === "codex")) {
    const login = join(input.home, ".codex", "auth.json");
    if (input.env.OPENAI_API_KEY) codexAuth = { kind: "api-key" };
    // A Codex login signs in to OpenAI alone.
    else if (codex.custom) throw localError("agent_auth_missing", `A codex Agent reaches ${codex.origin} with that API's key in OPENAI_API_KEY; set it.`);
    // The gateway signs an isolated seat's requests with a key; a login lives in the container that uses it.
    else if (input.isolate) throw localError("agent_auth_missing", "An isolated codex Agent reaches OpenAI through the run's gateway, which signs its requests with OPENAI_API_KEY; set it. A Codex login cannot be lent to the gateway.");
    // Mounted by its real path: Docker would otherwise mount the link, not the login.
    else if (existsSync(login)) codexAuth = { kind: "login", file: realpathSync(login) };
    else throw localError("agent_auth_missing", "A codex Agent signs in with OPENAI_API_KEY or this machine's Codex login (codex login); neither is here.");
  }
  let claudeAuth: RunPlan["claudeAuth"] = null;
  if (input.agents.some((agent) => agent.driver === "claude-code")) {
    if (input.env.CLAUDE_CODE_OAUTH_TOKEN) claudeAuth = "CLAUDE_CODE_OAUTH_TOKEN";
    else if (input.env.ANTHROPIC_API_KEY) claudeAuth = "ANTHROPIC_API_KEY";
    else {
      throw localError(
        "agent_auth_missing",
        "A claude-code Agent signs in with CLAUDE_CODE_OAUTH_TOKEN (run `claude setup-token` and export what it prints) or ANTHROPIC_API_KEY; neither is set.",
      );
    }
  }
  let isolation: Isolation | null = null;
  if (input.isolate) {
    if ((await docker(["image", "inspect", GATEWAY_IMAGE])).code !== 0) {
      log(`goal: pulling the gateway's image ${GATEWAY_IMAGE}, once\n`);
      const pulled = await docker(["pull", GATEWAY_IMAGE]);
      if (pulled.code !== 0) throw localError("image_not_found", `The gateway's image ${GATEWAY_IMAGE} could not be pulled: ${pulled.stderr.trim().split("\n").slice(-1).join(" ")}`);
    }
    isolation = { openai: codex.origin, anthropic: ANTHROPIC_ORIGIN };
  }
  return { image, agentUser, isolation, agents: input.agents, workspace: input.workspace, cli: cliPackage(input.entry), codexAuth, claudeAuth, ...(codex.custom ? { codexApi: codex } : {}) };
}

const OPENAI_ORIGIN = "https://api.openai.com";
const ANTHROPIC_ORIGIN = "https://api.anthropic.com";

function modelUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw localError("invalid_arguments", `${value} is not a URL a gateway can forward to.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw localError("invalid_arguments", `${value} is not a URL a gateway can forward to.`);
  // The address is written into the gateway's configuration and into Codex's: a plain host and path, nothing else.
  if (url.username || url.password || url.search || url.hash || !/^[a-z0-9.-]+$/.test(url.hostname) || !/^[A-Za-z0-9/._~-]*$/.test(url.pathname)) {
    throw localError("invalid_arguments", `${value} is not a model API's base URL: give a plain host and path, such as https://openrouter.ai/api/v1.`);
  }
  return url;
}

// ---- turns ----

export interface WakeShape {
  wake_id: string | null;
  fired: string[];
  messages: Array<{ sequence: number; content: string; sender?: { member_id?: string; name?: string | null } }>;
  events: Array<Record<string, unknown>>;
  from: number;
  through: number;
}

/** `own`: by a file of somebody's own (modules/routing.ts). */
export type MessageRouting = "broadcast" | "mentions" | "mentions-only" | "board" | "own";
/**
 * Routing chooses wake recipients, not board visibility. A message that names no known seat
 * wakes everyone under `mentions` and nobody under `mentions-only`; `@all` wakes everyone in both.
 * Under `board` (with `--activity-view=board`) a message wakes the seats it names and those it
 * `concerns`: whoever holds or helps an item it is about. `@all` wakes nobody; the board counts it.
 * Under `own` it wakes those it `concerns` by somebody's own file; what the runner or the owner says goes by `mentions`.
 */
export function routeWake(wake: WakeShape, seat: { name: string }, seats: Array<{ name: string; member_id?: string | null }>, mode: MessageRouting, concerns?: (message: WakeShape["messages"][number]) => boolean): WakeShape {
  if (mode === "broadcast") return wake;
  const me = seats.find(other => other.name === seat.name);
  // The runner's own @all lines (a probe, a check) are machinery, and reach everyone.
  const fromRunnerToAll = (message: WakeShape["messages"][number]) => message.sender?.name === "runner" && mentions(message.content, { memberId: "", name: "all" });
  const fromSeat = (message: WakeShape["messages"][number]) => seats.some(other => (message.sender?.member_id && other.member_id === message.sender.member_id) || other.name === message.sender?.name);
  if (mode === "own") return { ...wake, messages: wake.messages.filter(message => (fromSeat(message) ? concerns?.(message) ?? true : routeWake({ ...wake, messages: [message] }, seat, seats, "mentions").messages.length > 0)) };
  if (mode === "board") return { ...wake, messages: wake.messages.filter(message => mentions(message.content, { memberId: me?.member_id ?? "", name: seat.name }) || fromRunnerToAll(message) || (concerns?.(message) ?? false)) };
  return { ...wake, messages: wake.messages.filter(message => {
    if (mentions(message.content, { memberId: "", name: "all" })) return true;
    const recipients = seats.filter(other => mentions(message.content, { memberId: other.member_id ?? "", name: other.name }));
    return recipients.length === 0 ? mode === "mentions" : recipients.some(other => other.name === seat.name);
  }) };
}

/** Task claims and completions are state, not news: a wake drops them, and `task list` shows them. */
export function withoutTaskActs(wake: WakeShape): WakeShape {
  return { ...wake, messages: wake.messages.filter(message => !isTaskMessage(message.content)) };
}

export type TurnPolicy = "legacy" | "cooperative-v1";

/**
 * What starts a seat's next turn. `wake`: only something said that is routed to it, as it always
 * has been. `self`: that, or the end of a short rest, so every seat keeps working in its own loop
 * and the Room is where the loops meet, not what drives them.
 */
export type SeatLoop = "wake" | "self";
export const DEFAULT_REST_MS = 120_000;

/** `120_000` reads as `2m`, `90_000` as `90s`: the rest as a seat is told it and as `wait` takes it. */
export function restLabel(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  return seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`;
}

const selfLoopRule = (restMs: number) =>
  `You work in your own loop. When a turn ends, your next one starts after a rest of at most ${restLabel(restMs)}, whether or not anyone has spoken; a message the runner hands you starts it sooner. Nobody has to ask you for the next piece of work: choose it yourself, toward the goal. Before you choose, read the Room for what the others found, are doing and have ruled out, and say in the Room what you take on and what you find.`;

const COOPERATIVE_TURNS = [
  "## Cooperative turns",
  "",
  "The team goal spans multiple turns. Responsibilities are negotiated dynamically in the Room; you do not have a permanently assigned role. Your current assignment is one bounded unit of work toward the team goal, not the entire goal.",
  "",
  "At the start of each turn, review the delivered messages and read the Room for relevant updates. Coordinate ownership before starting work that may overlap with a teammate's assignment.",
  "",
  "Complete one coherent unit: a plan update, implementation increment, review of a published change, or test batch.",
  "",
  "After that unit, use sharednet say to publish actionable results: what changed, relevant files or test evidence, and any dependencies or requests. Then finish your response and end your turn.",
  "",
  "If blocked on a teammate, post the specific request, mentioning the responsible teammate when known, and end your turn immediately. Do not wait, sleep, poll, or repeatedly check for their response. Do not run sharednet wait or sharednet watch yourself.",
  "",
  "Ending a turn is a handoff, not a declaration of team completion. Only post DONE or another configured completion claim when the existing team-completion requirements are met. Do not post repeated \"nothing changed\" messages.",
].join("\n");

const COOPERATIVE_REMINDER = "Continue under the cooperative-turn policy: complete one bounded work unit, publish actionable results with sharednet say, then finish your response and end your turn. If blocked, request what you need and yield; do not poll or wait. A handoff is not DONE.";

/** What one Agent is told first: who it is, the goal, how the Room ends, and how to speak. */
export function openingPrompt(input: { seat: AgentSpec; seats: Array<AgentSpec & { member_id?: string | null }>; roomType?: "board" | "compiled"; roomId: string; goal: string; goalSequence: number; until: string[]; saidBy?: "any" | "all"; claims?: Claims; mentionGate?: boolean; taskGate?: boolean; messageRouting?: MessageRouting; turnPolicy?: TurnPolicy; modules?: HarnessModules; loop?: SeatLoop; restMs?: number; firstTurn?: FirstTurn }): string {
  const others = input.seats.filter((seat) => seat.name !== input.seat.name).map((seat) => input.roomType === "compiled" ? `${seat.name} (${seat.member_id ?? "not seated"})` : seatLabel(seat, input.modules?.roster));
  const single = input.seats.length === 1;
  // A pattern is put in words: shown as written, it gets posted as written (docs/decisions/2026-11-29-goal-run-is-a-reliable-pipe.md, D5).
  const claim = claimsInWords(input.until);
  return [
    ...(input.firstTurn === "alone" ? ["The Room is open to you now. The others began as you did, each alone with the whole goal, and come with what they have.", ""] : []),
    ...(input.firstTurn === "relay" ? ["The Room is open to you now. You took the goal one after another, each with what those before had found, and the last of you has just ended that turn.", ""] : []),
    single
      ? `You are ${input.seat.name}, the only agent working on one goal in SharedNet Room ${input.roomId}.`
      : `You are ${seatLabel(input.seat, input.modules?.roster)}, one of ${input.seats.length} agents working on one goal in SharedNet Room ${input.roomId}. The others: ${others.join(", ")}.`,
    "",
    ...(apart(input.firstTurn)
      ? [`The goal is the one you began with (message #${input.goalSequence}).`]
      : [`The goal (message #${input.goalSequence}):`, "<goal>", input.goal.trim(), "</goal>"]),
    "",
    `The Room ends when the first of these happens: ${claim.shown.join("; ")}.`,
    ...(claim.imperative !== null
      ? [input.saidBy === "all"
        ? input.claims === "standing" ? standingRule(claim.imperative) : `${claim.imperative} in the Room only when you believe the goal is met. The Room ends on it only when every agent has said it and stands by it: your claim stands until you say anything else in the Room, and saying it again renews it.`
        : `${claim.imperative} in the Room only when you believe the goal is met: saying it runs the check.`]
      : []),
    "",
    single
      ? `You work in this directory (${CONTAINER_WORKSPACE}) in your own container. Use the SharedNet Room to record concise progress and the final completion claim:`
      : (input.modules?.workspaces?.kind ?? "shared") === "shared"
        ? `You share this directory (${CONTAINER_WORKSPACE}) with the others, and only this one: each of you works in its own container, so what you install elsewhere is yours alone. Talk to them only through the Room, with the sharednet command:`
        : `This directory (${CONTAINER_WORKSPACE}) is your own copy of the team's workspace: how your changes reach the others is said below. Each of you works in its own container, so what you install elsewhere is yours alone. Talk to them only through the Room, with the sharednet command:`,
    "  sharednet read --last 30 --json    what has been said",
    "  sharednet say - --json <<'EOF'     say something; keep it short",
    "…",
    "EOF",
    "The message is the lines before EOF, posted as written. Use this form even for one line: inside quotes the shell would rewrite $ and backticks.",
    ...(input.roomType === "compiled" ? [COMPILED_HELP] : []),
    ...roomRules(input),
  ].join("\n");
}

/**
 * A seat's first turn under `--first-turn alone` or `relay`: the goal, and nothing of the Room. An agent that knows
 * of others at work on the same thing stops sooner than one that is alone with it, and N of them
 * then find what one would have. The whole opening, without the goal, follows when this turn has ended.
 */
export function alonePrompt(input: { goal: string; name: string; before?: number }): string {
  return ["The goal:", "<goal>", input.goal.trim(), "</goal>", "", firstTurnNote(CONTAINER_WORKSPACE, input.name, input.before)].join("\n");
}

/**
 * How a Room works, as the end of every opening states it: who a message wakes, how to take
 * turns, the gates and the modules. A seat taken up again from an earlier run is told these only
 * when they are not that run's (`--resume-from`).
 */
export function roomRules(input: { seat: AgentSpec; seats: readonly AgentSpec[]; mentionGate?: boolean; taskGate?: boolean; messageRouting?: MessageRouting; turnPolicy?: TurnPolicy; modules?: HarnessModules; loop?: SeatLoop; restMs?: number; firstTurn?: FirstTurn }): string[] {
  const modules = input.modules ?? DEFAULT_MODULES;
  const single = input.seats.length === 1;
  const self = input.loop === "self";
  return [
    ...(input.messageRouting === "mentions" ? [
      "Messages mentioning known teammates wake only those teammates. No mention, @all, or unknown-only names broadcast. Explicit board reads still show all messages. Use exact teammate names from the roster.",
      "Do not run `sharednet wait` or `sharednet watch`: end your turn when waiting; the runner supplies messages routed to you.",
    ] : input.messageRouting === "board" ? [
      "A message wakes the teammates it names with @name, and whoever holds an item it names by number (T12) or by one of its files; a holder's messages also wake those helping. Any other message, @all among them, wakes nobody: it stays on the board, and your next wake counts it.",
      "Do not run `sharednet wait` or `sharednet watch`: end your turn when waiting; the runner supplies what is addressed to you.",
    ] : input.messageRouting === "mentions-only" ? [
      "A message wakes only the teammates it names with @name, using the exact names from the roster; @all wakes everyone. A message that names nobody wakes nobody: it stays on the board for whoever reads it. When someone else must act on what you say, name them, or nobody will.",
      "Do not run `sharednet wait` or `sharednet watch`: end your turn when waiting; the runner supplies messages addressed to you.",
    ] : input.messageRouting === "own" ? [
      modules.routing?.tell ?? "A rule of this team's own decides whom a message wakes. A message that does not wake you is still in the Room: read it with `sharednet read`.",
      "Do not run `sharednet wait` or `sharednet watch`: end your turn when waiting; the runner supplies the messages that wake you.",
    ] : self
      ? ["Do not run `sharednet wait` or `sharednet watch`: when your turn ends, the runner brings you whatever is said next."]
      : ["Do not run `sharednet wait` or `sharednet watch`: when your turn ends, you are woken with whatever is said next."]),
    "Lines from `runner` are the goal's machinery, such as a check's result, not a person.",
    ...(self ? [selfLoopRule(input.restMs ?? DEFAULT_REST_MS)] : []),
    single
      ? self
        ? "Work through the goal. End each turn at a checkpoint: something built, measured or written down."
        : "Work through the goal and end your turn when there is nothing more to do now."
      : input.turnPolicy === "cooperative-v1"
        ? COOPERATIVE_TURNS
        : apart(input.firstTurn)
          ? `Everybody here has the whole goal; how you work together is up to you. ${self ? "End each turn at a checkpoint: something built, measured or written down." : "End your turn when there is nothing more to do now."}`
        : self
          ? "Agree in the Room who does what and do your part. End each turn at a checkpoint: something built, measured or written down."
          : "Agree in the Room who does what, do your part, and end your turn when there is nothing more to do now.",
    ...(input.mentionGate ? [MENTION_HELP] : []),
    ...(input.taskGate ? [TASK_HELP] : []),
    ...moduleHelp(input.seat.name, input.seats.map((seat) => seat.name), modules),
  ];
}

/** What the module slots add to a seat's first prompt; nothing when every slot is at its default. */
export function moduleHelp(seat: string, names: readonly string[], modules: HarnessModules): string[] {
  return [
    ...(modules.taskJudge !== "off" ? [TASK_JUDGE_HELP] : []),
    ...(modules.activityView === true ? [ACTIVITY_HELP] : modules.activityView === "runner" ? [RUNNER_VIEW_HELP] : modules.activityView === "board" ? [BOARD_VIEW_HELP] : []),
    ...(modules.taskBoard === "open" ? [TASK_BOARD_HELP] : []),
    ...topologyHelp(seat, names, modules.topology),
    ...(modules.recruit ? recruitHelp(modules.recruit, modules.recruitStart ?? names.length) : []),
    ...(modules.messageSchema === "sbar" ? [SBAR_HELP] : typeof modules.messageSchema === "object" && modules.messageSchema.tell ? [modules.messageSchema.tell] : []),
    ...(modules.probe ? [PROBE_HELP] : []),
    ...(modules.workspaces ? [workspacesRule(modules.workspaces)].filter((rule): rule is string => rule !== null) : []),
  ];
}

/** What a woken Agent is told: everything said since its last turn. */
export function wakePrompt(wake: WakeShape, turnPolicy: TurnPolicy = "legacy"): string {
  const lines = wake.messages.map((message) => `#${message.sequence} ${message.sender?.name ?? message.sender?.member_id ?? "someone"}: ${message.content}`);
  return [`New in the Room since your last turn (#${wake.from + 1} to #${wake.through}):`, ...lines, "", turnPolicy === "cooperative-v1" ? COOPERATIVE_REMINDER : "Carry on with the goal."].join("\n");
}

/**
 * What a seat in its own loop (`--loop self`) is told when its rest ends and nothing was handed to
 * it: where the Room stands, how much was said that it was not handed, and to choose its own next work.
 */
export function restPrompt(wake: WakeShape, unrouted: number): string {
  const said = unrouted === 0
    ? "Nothing was said in the Room since your last turn"
    : `${unrouted} ${unrouted === 1 ? "message was" : "messages were"} said in the Room since your last turn, none handed to you (the Room is at #${wake.through})`;
  return [
    `${said}. Your rest is over.`,
    ...(unrouted === 0 ? [] : [`\`sharednet read --last ${Math.min(unrouted, 30)} --json\` shows them.`]),
    "",
    "Carry on with the goal: choose your next piece of work yourself.",
  ].join("\n");
}

/**
 * Claude Code tools the seats may not use, from a comma-separated list of tool names
 * (`ScheduleWakeup,CronCreate`). A seat that calls ScheduleWakeup waits inside its own turn, and
 * the runner does not wake a seat that is in a turn, so what is said to it waits too.
 */
export function parseDisallowedTools(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const names = raw.split(",").map((name) => name.trim()).filter((name) => name.length > 0);
  if (names.length === 0 || names.some((name) => !/^[A-Za-z][A-Za-z0-9_]*$/.test(name))) {
    throw localError("invalid_arguments", "--disallow-tools is a comma-separated list of Claude Code tool names, such as ScheduleWakeup,CronCreate.");
  }
  return [...new Set(names)];
}

/** One turn: a fresh harness run, or the same session resumed, with nothing asked of a person. */
/** Whether the Agents may search the web: on by default, off for a benchmark that forbids it. */
export type WebSearch = "live" | "off";

/** The address a Codex turn calls its model at, and whether that is a provider other than OpenAI. */
export interface CodexBase {
  url: string;
  custom: boolean;
}

/** How hard a Codex seat's model reasons on each call: Codex passes it to the model API as `reasoning.effort`. */
export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
/**
 * `--claude-effort`: the effort level of every Claude Code seat, which Claude Code reads from its environment
 * (`CLAUDE_CODE_EFFORT_LEVEL`). Left out, Claude Code reasons at its own default, as it always has.
 */
export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ClaudeEffort = (typeof CLAUDE_EFFORTS)[number];

/**
 * What a run tells Codex about its seats' model, each passed to Codex as it is. Codex knows these for
 * OpenAI's models; for another provider's it does not, and without a context window it never
 * compacts a long history, so a turn ends once the history outgrows what the API accepts.
 */
export interface CodexModel {
  reasoningEffort?: ReasoningEffort;
  /** The model's context window in tokens: Codex's `model_context_window`. */
  contextWindow?: number;
  /** Compact the history once it reaches this many tokens: Codex's `model_auto_compact_token_limit`. */
  compactAt?: number;
}

/** The provider Codex is given for a model API other than OpenAI's: Responses over HTTP, keyed from OPENAI_API_KEY. */
const CODEX_PROVIDER = "goal_api";

/**
 * The command of one turn. The prompt is not in it: the caller writes it to the command's stdin, so that its length
 * is not bound by what one command-line argument may hold (128 KB on Linux; a busy Room's wake passes that).
 * A seat has the tools its harness comes with and no others: the connectors of the account it is signed in with
 * (mail, drives, a SharedNet connector that speaks as the account) are switched off, and so are its plugins, which
 * bring their own MCP servers.
 * docs/decisions/2026-11-29-goal-run-is-a-reliable-pipe.md, D2 and D3.
 */
export function turnCommand(seat: AgentSpec, sessionId: string | null, webSearch: WebSearch = "live", turnLimitSeconds: number | null = null, codexBase: CodexBase | null = null, model: CodexModel = {}, disallowedTools: readonly string[] = []): string[] {
  const limit = turnLimitSeconds === null ? [] : ["timeout", String(turnLimitSeconds)];
  if (seat.driver === "gemini") return [...limit, ...geminiCommand(seat.model, sessionId)];
  if (seat.driver === "codex") {
    // Live web search, which Claude Code has by default: a goal is as often research as code.
    const search = webSearch === "live" ? 'web_search="live"' : 'web_search="disabled"';
    // Codex takes its API's address from its config, not from OPENAI_BASE_URL. OpenAI's built-in provider
    // cannot be redefined, and talks to OpenAI over a WebSocket another API may not offer.
    const provider = `model_providers.${CODEX_PROVIDER}`;
    const base = codexBase === null ? [] : codexBase.custom ? [
      "-c", `model_provider="${CODEX_PROVIDER}"`,
      "-c", `${provider}.name="${CODEX_PROVIDER}"`,
      "-c", `${provider}.base_url="${codexBase.url}"`,
      "-c", `${provider}.env_key="OPENAI_API_KEY"`,
      "-c", `${provider}.wire_api="responses"`,
      "-c", `${provider}.supports_websockets=false`,
    ] : ["-c", `openai_base_url="${codexBase.url}"`];
    // Left unset, a model reasons as its API's default has it, which for some is as long as it may.
    const tuning = [
      ...(model.reasoningEffort === undefined ? [] : ["-c", `model_reasoning_effort="${model.reasoningEffort}"`]),
      ...(model.contextWindow === undefined ? [] : ["-c", `model_context_window=${model.contextWindow}`]),
      ...(model.compactAt === undefined ? [] : ["-c", `model_auto_compact_token_limit=${model.compactAt}`]),
    ];
    const flags = ["--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "-c", "features.apps=false", "-c", "features.plugins=false", "-c", search, ...base, ...tuning, ...(seat.model ? ["-m", seat.model] : [])];
    // "-" in the prompt's place: read it from stdin.
    return sessionId === null ? [...limit, "codex", "exec", ...flags, "-"] : [...limit, "codex", "exec", "resume", ...flags, sessionId, "-"];
  }
  return [
    ...limit,
    "claude",
    "-p",
    // Only the MCP servers a run names, and it names none: not the account's connectors, not a plugin's.
    "--strict-mcp-config",
    // A list option takes every argument up to the next flag, so it stands before the other flags.
    ...(webSearch === "off" || disallowedTools.length > 0 ? ["--disallowedTools", ...(webSearch === "off" ? ["WebSearch", "WebFetch"] : []), ...disallowedTools] : []),
    "--output-format",
    "stream-json",
    "--verbose",
    "--dangerously-skip-permissions",
    ...(seat.model ? ["--model", seat.model] : []),
    ...(sessionId === null ? [] : ["--resume", sessionId]),
  ];
}

/** Tokens as a harness reports them: read fresh, read again from the cache, and written. */
export interface Usage {
  input: number;
  cached: number;
  output: number;
}

/**
 * What a budget is judged on: tokens read fresh plus tokens written. The cached context a harness
 * reads again on every model call is most of the raw count (93% in the first real run) at a tenth
 * of the price, so it is recorded and not counted.
 */
export function freshTokens(usage: Usage | null): number {
  return usage ? usage.input + usage.output : 0;
}

function numberAt(record: Record<string, unknown> | null | undefined, key: string): number {
  return typeof record?.[key] === "number" ? (record[key] as number) : 0;
}

/** Codex counts cached input inside input_tokens. */
function codexUsage(raw: Record<string, unknown>): Usage {
  const cached = numberAt(raw, "cached_input_tokens");
  return { input: Math.max(0, numberAt(raw, "input_tokens") - cached), cached, output: numberAt(raw, "output_tokens") };
}

/** A Codex session file's own running total: exact, and it includes a turn that the end of the goal cut. */
export function codexSessionUsage(rollout: string): Usage | null {
  let last: Usage | null = null;
  for (const line of rollout.split("\n")) {
    if (!line.includes('"token_count"')) continue;
    try {
      const event = JSON.parse(line) as { type?: string; payload?: { type?: string; info?: { total_token_usage?: Record<string, unknown> } | null } };
      const total = event.payload?.info?.total_token_usage;
      if (event.type === "event_msg" && event.payload?.type === "token_count" && total) last = codexUsage(total);
    } catch {
      // A line cut off mid-write says nothing.
    }
  }
  return last;
}

export interface TurnReading {
  sessionId: string | null;
  /**
   * Codex: the session's running total as of this turn, since a resumed `codex exec` reports the
   * whole session's usage. Claude Code and Gemini: this run's own usage.
   */
  usage: Usage | null;
  failed: boolean;
}

/** Reads a harness's JSON stream for what the runner needs: the session to resume, and the spend. */
export class TurnReader {
  readonly reading: TurnReading = { sessionId: null, usage: null, failed: false };
  /**
   * Whether the harness took a session up in this turn: Codex says `thread.started`, Claude Code
   * `system init`, Gemini `init`. A harness that is asked to resume a session it cannot find says none of them.
   */
  started = false;
  private readonly driver: Driver;
  /** Codex: an `error` line may be a notice on the way ("Reconnecting... 2/5"); the turn failed only if it did not complete after it. */
  private codexErrors = 0;
  private codexCompleted = false;
  private codexTurnFailed = false;
  /** The last thing the harness said about a failure, for the seat's health record. */
  failureText: string | null = null;
  /** Calls to tools that reach the seat through an MCP server. A run gives its seats none: any here came from elsewhere. */
  readonly undeclaredTools: Record<string, number> = {};

  constructor(driver: Driver) {
    this.driver = driver;
    // Gemini ends a turn that worked by saying so: one that stops short of it did not.
    this.reading.failed = driver === "gemini";
  }

  line(text: string): void {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (this.driver === "gemini") {
      const { session, ended, error } = readGeminiEvent(event);
      if (session) this.reading.sessionId = session;
      if (session) this.started = true;
      if (ended) this.reading.usage = ended.usage;
      if (ended) this.reading.failed = !ended.ok;
      if (error) this.failureText = error;
      return;
    }
    const usage = (event.usage ?? null) as Record<string, unknown> | null;
    if (this.driver === "codex") {
      if (event.type === "thread.started" && typeof event.thread_id === "string") this.reading.sessionId = event.thread_id;
      if (event.type === "thread.started") this.started = true;
      if (event.type === "turn.completed" && usage) this.reading.usage = codexUsage(usage);
      if (event.type === "turn.completed") this.codexCompleted = true;
      if (event.type === "turn.failed") this.codexTurnFailed = true;
      if (event.type === "error") this.codexErrors += 1;
      if (event.type === "error" && typeof event.message === "string") this.failureText = event.message;
      if (event.type === "turn.failed" && typeof (event.error as { message?: unknown } | undefined)?.message === "string") this.failureText = (event.error as { message: string }).message;
      const item = (event.type === "item.completed" ? event.item : null) as { type?: unknown; server?: unknown; tool?: unknown } | null;
      if (item?.type === "mcp_tool_call") {
        const name = `${typeof item.server === "string" ? item.server : "?"}.${typeof item.tool === "string" ? item.tool : "?"}`;
        this.undeclaredTools[name] = (this.undeclaredTools[name] ?? 0) + 1;
      }
      // A turn that is tried again must be one that did not happen: a reconnection it survived is not a failure.
      this.reading.failed = this.codexTurnFailed || (this.codexErrors > 0 && !this.codexCompleted);
      return;
    }
    if (typeof event.session_id === "string") this.reading.sessionId = event.session_id;
    if (event.type === "system" && event.subtype === "init") this.started = true;
    if (event.type === "result") {
      if (usage) {
        this.reading.usage = {
          input: numberAt(usage, "input_tokens") + numberAt(usage, "cache_creation_input_tokens"),
          cached: numberAt(usage, "cache_read_input_tokens"),
          output: numberAt(usage, "output_tokens"),
        };
      }
      if (event.is_error === true) this.reading.failed = true;
      if (event.is_error === true) this.failureText = typeof event.result === "string" ? event.result : typeof event.subtype === "string" ? event.subtype : null;
    }
    if (event.type === "assistant") {
      const content = (event.message as { content?: unknown } | undefined)?.content;
      for (const part of Array.isArray(content) ? (content as Array<{ type?: unknown; name?: unknown }>) : []) {
        if (part.type === "tool_use" && typeof part.name === "string" && part.name.startsWith("mcp__")) this.undeclaredTools[part.name] = (this.undeclaredTools[part.name] ?? 0) + 1;
      }
    }
  }
}

/**
 * What went wrong in the pipe for one seat, written into `episode.json` so that a run says by itself that it was
 * degraded: a team of 64 with 10 working seats is not a team of 64, and nobody should have to read logs to learn it.
 * docs/decisions/2026-11-29-goal-run-is-a-reliable-pipe.md, D9.
 */
export interface SeatHealth {
  /** Failed turns by cause (see `failureCause`). */
  failures: Record<string, number>;
  /** Waits for the next wake that failed. */
  failed_waits: number;
  /** The most failures in a row, turns and waits together. */
  longest_failed_streak: number;
  /** Seconds from the first failure of a streak to the seat's next working turn, or to the end of the run, added up. */
  down_s: number;
  /** Calls to tools the run did not give the seat (an account's connector, a plugin's server), by name. Empty is what is expected. */
  undeclared_tools: Record<string, number>;
}

/** Why a turn failed, from its exit code and what the harness said: a few names a reader can count. */
export function failureCause(exitCode: number, text: string | null): string {
  if (exitCode === 124) return "turn_limit";
  const said = (text ?? "").toLowerCase();
  if (/refresh token|sign in again|log ?in again|unauthorized|\b401\b|invalid.{0,20}(api key|token)|api key not valid/u.test(said)) return "credentials";
  if (/\b403\b|forbidden/u.test(said)) return "provider_refused";
  if (/\b429\b|rate.?limit|usage limit|quota|too many requests/u.test(said)) return "limit";
  if (/cybersecurity|safety|policy|flagged|content filter/u.test(said)) return "provider_filter";
  if (/context (window|length)|too long|maximum context/u.test(said)) return "context";
  if (/\b5\d\d\b|overloaded|unavailable|timed? ?out|econn|network|stream (closed|disconnected)/u.test(said)) return "provider_unavailable";
  return "other";
}

// ---- the run ----

export interface SeatRecord {
  name: string;
  driver: Driver;
  model: string | null;
  member_id: string | null;
  session_id: string | null;
  turns: number;
  failed_turns: number;
  /** Fresh tokens: what a budget counts. */
  tokens: number;
  usage: Usage;
  health: SeatHealth;
  /** `--recruit`: who brought it in, for what, and when it came and left. */
  recruited_by?: string;
  task?: string;
  joined_at?: string;
  left_at?: string;
}

export interface GoalRunInput {
  plan: RunPlan;
  roomId: string;
  roomType?: "board" | "compiled";
  /** What a seat joins the Room with: the run's one invite for every seat, or (`--seats own`) what asks for an invite for one seat. */
  inviteToken: string | (() => Promise<string>);
  goal: string;
  goalSequence: number;
  until: string[];
  baseUrl: string;
  out: string;
  checkEveryMs: number;
  quietChecks: boolean;
  /** `off` takes web search away from every Agent; the default is `live`. */
  webSearch?: WebSearch;
  /** Claude Code tools the Claude Code seats may not use, such as ScheduleWakeup (a seat that waits inside its turn cannot be woken). */
  disallowedTools?: readonly string[];
  /** The longest one turn may run. Omitted, there is no per-turn time limit; Goal end conditions still apply. */
  turnLimitMs?: number;
  /** How many of the team's turns may run at once (turn-slots.ts). Omitted, all of them. */
  activeTurns?: number;
  /** Opt-in board controls. Mention gates default to targeted wakes unless overridden. */
  mentionGate?: boolean;
  taskGate?: boolean;
  messageRouting?: MessageRouting;
  turnPolicy?: TurnPolicy;
  /**
   * `--loop self [--rest 2m]`: each seat's next turn also starts when its rest ends, so it works
   * without waiting to be spoken to. Left out (`wake`), only what is said starts a turn, as before.
   */
  loop?: SeatLoop;
  /** Where a seat's first turn happens: in the Room with the others (left out), alone with the goal, or one after another (modules/first-turn.ts). */
  firstTurn?: FirstTurn;
  restMs?: number;
  /**
   * Whose claim ends the Goal. `any` (left out): the first seat to say a `said` trigger, as before.
   * `all`: only when every seat has said it and stands by it; how a seat withdraws is `claims`.
   */
  saidBy?: "any" | "all";
  /**
   * With `saidBy: "all"` (modules/standing.ts). `standing` (left out): a claim stands until taken back, and its seat rests
   * until named. `literal`: the rule before it, a claim stands only while it is its seat's latest line.
   */
  claims?: Claims;
  /** A canonical treatment selected by --harness-mode. Omission preserves legacy ad-hoc flags. */
  harnessMode?: GoalRunHarnessResolution;
  /** Tests and artifact builders may supply provenance; source runs discover repository and package identity. */
  codeProvenance?: CodeProvenance;
  /** What Codex is told about the Codex seats' model; Codex's own defaults when left out. */
  codexModel?: CodexModel;
  /** The Claude Code seats' effort level (`--claude-effort`); Claude Code's own default when left out. */
  claudeEffort?: ClaudeEffort;
  /** The module slots (modules/index.ts); left out, every slot keeps today's behaviour. */
  modules?: HarnessModules;
  /**
   * `--resume-from`: the earlier run whose seats this run takes up again (goal-resume.ts). Left
   * out, every seat starts a fresh session with the whole opening, as it always has.
   * `earlierRooms` names a file in the workspace that already holds what was said earlier; null,
   * goal run writes the earlier Room's messages into the workspace itself.
   */
  resume?: { source: ResumeSource; earlierRooms: string | null };
  /** Files that belong to the run and may lie in the workspace, such as the goal's: with `--workspaces own` they are no part of the team's work (`runFiles`). */
  files?: readonly string[];
  /** With --workspaces own: what the seats' user cannot read there and git ignores (see `unreadable`), by its path in it: no copy gets it. */
  unreadable?: readonly string[];
}

export interface GoalRunDependencies {
  docker: DockerRunner;
  now: () => Date;
  sleep?: (ms: number) => Promise<void>;
  stderr?: (line: string) => void;
  /**
   * With `--workspaces own`: the person stops the run. What each seat has is kept first, and then the run ends with the signal's
   * reason; when the goal had already ended, as a run does, but without waiting for the checks of its last merges.
   */
  signal?: AbortSignal;
}

export interface GoalRunResult extends GoalWatchResult {
  agents: SeatRecord[];
  tokens: number;
  /** Only for a run with `--resume-from`: which seats were taken up again, and why the others were not. */
  resume?: ResumeRecord;
  /** Only for a run with `--workspaces own`: what of the seats' work is not in the workspace, and where it is. */
  workspaces?: WorkspacesResult;
}

export interface WorkspacesResult {
  kind: WorkspaceKind;
  /** Files in which a seat's last state holds something the workspace does not; `kept`: the ref in its repository that has it. `outcome`: what came of the seat's last turn. `copy`: the seat's copy, which stays, as something of it could not be kept; that is among the files where it is known. */
  not_in: Array<{ seat: string; turn: number; outcome: MergeOutcome; files: string[]; kept: string; copy?: string }>;
  /** What came of `--hand-in-check`: `undone` when turns were taken out again until it passed; `never_passed` when it fails without them too. */
  hand_in?: "passed" | "undone" | "never_passed" | "not_run";
  undone?: Array<{ seat: string; turn: number }>;
  /** What git ignores and a seat made or changed, moved from its copy into the record. */
  ignored?: Array<{ seat: string; kb: number; folder: string }>;
}

/** What a resumed run's record says of each seat: its earlier session taken up, or a fresh one and why. */
export interface ResumeRecord {
  from: string;
  room_id: string | null;
  /** The file in the workspace that holds what was said earlier. */
  earlier_rooms: string | null;
  seats: Record<string, { resumed: true; session_id: string; baseline: Usage; prompt_sha256: string } | { resumed: false; reason: FreshReason }>;
  /**
   * Only for a run in the earlier run's own Room (`--room`): for each seat the record names a member
   * for, whether it took that member up or joined as a new one, and why.
   */
  members?: Record<string, MemberTakeUp>;
}

/** Creates nothing outside its containers and the record; the Room and its goal already exist. */
export async function runGoal(
  client: ApiClient,
  memberToken: string,
  apiKey: string,
  input: GoalRunInput,
  dependencies: GoalRunDependencies,
): Promise<GoalRunResult> {
  const { docker, plan } = { docker: dependencies.docker, plan: input.plan };
  const log = dependencies.stderr ?? (() => undefined);
  const sleep = dependencies.sleep ?? ((ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)));
  const checks = containerName(input.roomId);
  const containers = runContainers(input.roomId, plan.agents, input.modules?.workspaces?.kind);
  const team = input.modules?.recruit ? new Team(plan.agents.length, input.modules.recruit) : null;
  const seatsDir = seatsFolder(plan.workspace);
  const volumeOf = (name: string) => seatVolume(input.roomId, name);
  const turnLimitSeconds = input.turnLimitMs === undefined ? null : Math.round(input.turnLimitMs / 1000);
  const base = input.baseUrl;
  const user = plan.agentUser ?? AGENT_USER;
  const isolation = plan.isolation ?? null;
  const isolated = isolation !== null;
  const names = isolationNames(input.roomId);
  const placeholders = keyPlaceholders();
  // An isolated Agent reaches SharedNet only through the gateway, which its container forwards to
  // its own loopback: the one plain-HTTP address the CLI accepts.
  const seatBase = isolated ? `http://127.0.0.1:${GATEWAY_PORTS.sharednet}` : base;
  const addresses: Record<string, string> = {};
  const messageRouting = input.messageRouting ?? (input.mentionGate ? "mentions" : "broadcast");
  const mentionGate = input.mentionGate ?? false;
  const taskGate = input.taskGate ?? false;
  const turnPolicy = input.turnPolicy ?? "legacy";
  if (turnPolicy !== "legacy" && turnPolicy !== "cooperative-v1") throw localError("invalid_arguments", "--turn-policy is legacy or cooperative-v1.");
  const modules = input.modules ?? DEFAULT_MODULES;
  // Who is in a turn now: the activity view reads it, so it is the runner's record, not a seat's word.
  const busy = new Set<string>();
  // --task-gate or --task-board open: task acts are state, not news; a wake drops them and they start no turn.
  const boardActsAreState = (input.taskGate ?? false) || modules.taskBoard === "open";
  // --activity-view=runner (modules/runner-view.ts): the whole table goes to `live/` in the record, which every seat mounts read-only.
  const live = modules.activityView === "runner" || modules.activityView === "board" ? join(input.out, "live") : null;
  if (input.harnessMode && turnPolicy !== "legacy") throw localError("invalid_arguments", "--turn-policy cooperative-v1 cannot override a frozen --harness-mode.");
  if (turnPolicy === "cooperative-v1" && (plan.agents.length < 2 || input.roomType === "compiled")) throw localError("invalid_arguments", "--turn-policy cooperative-v1 requires a multi-agent board Room.");
  const loop = input.loop ?? "wake";
  if (loop !== "wake" && loop !== "self") throw localError("invalid_arguments", "--loop is wake or self.");
  if (loop === "wake" && input.restMs !== undefined) throw localError("invalid_arguments", "--rest is the rest between a seat's own turns: it needs --loop self.");
  if (loop === "self" && (input.harnessMode || input.roomType === "compiled" || turnPolicy !== "legacy")) throw localError("invalid_arguments", "--loop self is for plain board Rooms: not a frozen --harness-mode, a compiled Room or --turn-policy cooperative-v1.");
  const restMs = input.restMs ?? DEFAULT_REST_MS;
  // Whose claim ends the Goal: any one seat's (as always), or only every seat's together.
  const saidBy = input.saidBy ?? "any";
  if (saidBy === "all" && !input.until.some((trigger) => trigger.startsWith("said "))) throw localError("invalid_arguments", "--said-by all needs a claim to count: add --until \"said: DONE\".");
  const claims = input.claims ?? (saidBy === "all" ? "standing" : undefined);
  if (claims && saidBy !== "all") throw localError("invalid_arguments", "--claims needs --said-by all.");
  if (claims === "standing" && (input.harnessMode || input.roomType === "compiled")) throw localError("invalid_arguments", "--claims standing is for plain board Rooms: not a frozen --harness-mode or a compiled Room.");
  // What the prompts and the controls take: nothing at all for an ordinary run.
  const selfLoop = loop === "self" ? { loop, restMs } : {};
  if (
    input.harnessMode
    && (input.roomType !== input.harnessMode.profile.room_type
      || mentionGate !== input.harnessMode.profile.mention_gate
      || taskGate !== input.harnessMode.profile.task_gate
      || messageRouting !== input.harnessMode.profile.message_routing)
  ) {
    throw localError("harness_mode_mismatch", `${input.harnessMode.name} does not match the resolved Room, gate, and routing controls.`);
  }
  if (input.harnessMode && plan.agents.some((agent) => agent.model === null)) {
    throw localError("harness_model_required", "A frozen --harness-mode requires every Agent to pin its model.");
  }
  if (input.harnessMode) assertGoalRunHarnessAgentCount(input.harnessMode, plan.agents.length);
  if (input.roomType === "compiled" && (input.mentionGate || input.taskGate || messageRouting !== "broadcast")) throw localError("invalid_arguments", "The mention/task controls are for plain board Rooms.");
  const codeProvenance = input.codeProvenance ?? await discoverCodeProvenance(plan.cli);
  if (input.harnessMode && codeProvenance.sourceWorktreeDirty) {
    throw localError("dirty_harness_source", "A frozen --harness-mode cannot run from a dirty sharednet-client checkout; commit or stash the CLI changes first.");
  }
  const openingPromptHashes: Record<string, string> = {};
  await mkdir(input.out, { recursive: true });
  if (live) await mkdir(live, { recursive: true });
  const wakeLog = join(input.out, "wakes.ndjson");
  const copies = (modules.workspaces?.kind ?? "shared") !== "shared";
  /** No copy gets the records that are in the workspace; the rest it gets, and none of it travels. */
  const { records: recordFolders, all: outside } = copies ? await runFiles(plan.workspace, input.out, input.files) : { records: [], all: [] };

  // `--resume-from`: which seats are taken up again, and where what was said earlier can be read.
  // Without it, `resume` is null and nothing below this point is different from a run before the option.
  const resume = input.resume ? await planResume(input.resume.source, plan.agents, codexSessionUsage) : null;
  const resumeRecord: ResumeRecord | null = input.resume && resume
    ? { from: input.resume.source.record, room_id: input.resume.source.roomId, earlier_rooms: input.resume.earlierRooms, seats: Object.fromEntries([...resume.fresh].map(([name, reason]) => [name, { resumed: false as const, reason }])) }
    : null;
  if (input.resume && resumeRecord && input.resume.earlierRooms === null) {
    // The earlier Room has ended and these seats hold new seats in a new one: what was said there is kept as a file to search.
    const file = earlierRoomFile(input.resume.source.roomId);
    try {
      const said = earlierRoomMarkdown(input.resume.source.roomId, await readFile(join(input.resume.source.record, "room.ndjson"), "utf8"));
      await mkdir(join(plan.workspace, dirname(file)), { recursive: true });
      await writeFile(join(plan.workspace, file), said);
      // The Agents' user is the image's, not this machine's: readable whatever this process's umask is.
      await chmod(join(plan.workspace, dirname(file)), 0o755);
      await chmod(join(plan.workspace, file), 0o644);
      resumeRecord.earlier_rooms = file;
      outside.push(file);
    } catch {
      log(`goal: what was said in the earlier Room could not be written to ${file}; the resumed seats still have their own memory of it\n`);
    }
  }
  // In the earlier run's own Room, each seat of the same name and harness takes up the member it was
  // there, so the Room keeps one member per agent. Without `--room` this is empty and nothing changes.
  const earlierMembers = input.resume ? planMembers(input.resume.source, plan.agents, input.roomId) : new Map<string, string>();
  if (resumeRecord && input.resume?.source.roomId === input.roomId) resumeRecord.members = {};
  /** A seat that was to take up its earlier member joins as a new one after all; the record says why. */
  const joinsNew = (name: string, memberId: string, reason: string) => {
    earlierMembers.delete(name);
    if (resumeRecord?.members) resumeRecord.members[name] = { taken_up: false, member_id: memberId, reason };
    log(`goal: ${name} joins as a new member; its earlier member ${memberId} was not taken up (${reason})\n`);
  };
  /** A seat that was to be taken up again starts fresh after all; the record says why. */
  const startFresh = (seat: SeatRecord, reason: FreshReason) => {
    resume?.seats.delete(seat.name);
    if (resumeRecord) resumeRecord.seats[seat.name] = { resumed: false, reason };
    log(`goal: ${seat.name} starts a fresh session (${reason}); its earlier session was not resumed\n`);
  };

  /** An Agent's container: the shared workspace, this CLI, and a Codex seat's login; idle until a turn runs in it. */
  const startContainer = (seat: SeatRecord) => docker([
    "run",
    "--detach",
    "--name",
    containerName(input.roomId, seat.name),
    ...(isolated ? ["--network", names.network] : ["--add-host", "host.docker.internal:host-gateway"]),
    "--volume",
    `${seatWorkspaces ? volumeOf(seat.name) : plan.workspace}:${CONTAINER_WORKSPACE}`,
    "--volume",
    `${plan.cli.root}:${CONTAINER_CLI}:ro`,
    ...(live ? ["--volume", `${live}:${RUNNER_VIEW_DIR}:ro`] : []),
    ...(seat.driver === "codex" && plan.codexAuth?.kind === "login" ? ["--volume", `${plan.codexAuth.file}:${CONTAINER_CODEX_AUTH}:ro`] : []),
    plan.image,
    "sleep",
    "infinity",
  ]);
  /** What the container has in which the runner's git works: the workspace, every seat's copy, and the person's own ignore file. */
  const withCopies = (main: string, merges: string) => [
    "--volume", `${plan.workspace}:${main}`,
    ...records.flatMap((seat) => ["--volume", `${volumeOf(seat.name)}:${SEATS_DIR}/${seat.name}`]), "--volume", `${volumeOf(MERGES)}:${merges}`,
    ...(plan.gitIgnore ? ["--volume", `${join(seatsDir, ".ignore")}:${CONTAINER_IGNORE}:ro`, "--env", "GIT_CONFIG_COUNT=1", "--env", "GIT_CONFIG_KEY_0=core.excludesFile", "--env", `GIT_CONFIG_VALUE_0=${CONTAINER_IGNORE}`] : []),
  ];
  /** The checks' container: the image and the shared workspace, and nothing an Agent installed or holds. */
  const startChecks = () => docker(["run", "--detach", "--name", checks, ...(isolated ? ["--network", names.network] : []), "--volume", `${plan.workspace}:${CONTAINER_WORKSPACE}`, plan.image, "sleep", "infinity"]);
  /** --workspaces own: where turns are merged and checked, in a copy of the runner's own, before they go into the workspace. */
  const startMerges = () => docker(["run", "--detach", "--name", mergesContainer(input.roomId), ...(isolated ? ["--network", names.network] : []), ...withCopies(MAIN_DIR, CONTAINER_WORKSPACE), plan.image, "sleep", "infinity"]);
  /**
   * `--workspaces own`: the base, copied once from the workspace as it is now, by the seats' user, and not touched again; then each
   * copy's overlay volume over it. A layer holds only what was changed in its copy: what nobody changed (a build cache, a built compiler)
   * stays one copy on disk and in memory for all.
   */
  const forkWorkspaces = async () => {
    // A run that broke off, or could not keep all its seats did, leaves their work there, and this run's seats would start on it.
    const there = await seatsThere(plan.workspace, docker);
    if (there) throw localError("workspace_failed", there);
    // Of two runs that start at once, one makes the folder.
    await mkdir(seatsDir).catch(async (error: unknown) => {
      throw localError("workspace_failed", (await seatsThere(plan.workspace, docker)) ?? `The agents' copies go beside the workspace, and ${seatsDir} could not be made: ${error instanceof Error ? error.message : "error"}`);
    });
    layersMayGo = true;
    await writeFile(join(seatsDir, ".room"), `${input.roomId}\n${(await processMark(process.pid))?.join(" ") ?? ""}\n`);
    if (plan.gitIgnore) {
      await writeFile(join(seatsDir, ".ignore"), await readFile(plan.gitIgnore));
      // The seats' user is the image's, not this machine's.
      await chmod(join(seatsDir, ".ignore"), 0o644);
    }
    await mkdir(join(seatsDir, ".base"));
    const all = copiesOf(records);
    for (const name of all) for (const layer of ["upper", "work"]) await mkdir(join(seatsDir, name, layer), { recursive: true });
    // The seats' user writes the base, and owns each copy's top folder (an overlay's root is its upper layer's): on a Linux host
    // that user need not be this machine's, so the folders are handed to it, as the layers are removed, by root in a container.
    const handed = await docker(["run", "--rm", "--user", "root", "--volume", `${seatsDir}:${SEATS_DIR}`, plan.image, "chown", user, `${SEATS_DIR}/.base`, ...all.map((name) => `${SEATS_DIR}/${name}/upper`)]);
    if (handed.code !== 0) throw localError("container_failed", `The seats' folders could not be given to ${user}: ${handed.stderr.trim()}`);
    // The run's own record, where it is inside the workspace, is no seat's to see or to copy. A big folder takes a while: the person may stop the run meanwhile.
    const stopCopying = () => void docker(["rm", "--force", baseContainer(input.roomId)]);
    dependencies.signal?.addEventListener("abort", stopCopying, { once: true });
    const copied = await docker(["run", "--rm", "--name", baseContainer(input.roomId), "--user", user, "--volume", `${plan.workspace}:/from:ro`, ...recordFolders.flatMap((folder) => ["--tmpfs", `/from/${folder}`]), "--volume", `${join(seatsDir, ".base")}:/to`, plan.image, "cp", "-a", "/from/.", "/to/"]);
    dependencies.signal?.removeEventListener("abort", stopCopying);
    dependencies.signal?.throwIfAborted();
    // What the agents' user cannot read and git ignores (a database's folder) is left out: see `unreadable`.
    const known = (input.unreadable?.length ?? 0) > 0 && copied.stderr.split("\n").every((line) => !line.trim() || /permission denied/iu.test(line));
    if (copied.code !== 0 && !known) throw localError("container_failed", `The seats' base could not be copied from the workspace: ${copied.stderr.trim()}`);
    for (const name of all) {
      const layer = (part: string) => layerPath(join(seatsDir, name, part));
      const layers = `lowerdir=${layerPath(join(seatsDir, ".base"))},upperdir=${layer("upper")},workdir=${layer("work")}`;
      const made = await docker(["volume", "create", "--driver", "local", "--opt", "type=overlay", "--opt", "device=overlay", "--opt", `o=${layers}`, volumeOf(name)]);
      if (made.code !== 0) throw localError("container_failed", `${name === MERGES ? "The copy to merge in" : `${name}'s workspace`} could not be made: ${made.stderr.trim()}`);
    }
  };
  /** An isolated run's internal network and its gateway, the network's one way out; up before any Agent starts. */
  const startGateway = async () => {
    const created = await docker(["network", "create", "--internal", names.network]);
    if (created.code !== 0) throw localError("container_failed", `The run's internal network could not be made: ${created.stderr.trim()}`);
    const loopback = loopbackPort(base);
    const template = gatewayTemplate({
      sharednet: loopback === null ? base : `http://host.docker.internal:${loopback}`,
      isolation: isolation!,
      codex: plan.codexAuth !== null,
      claudeAuth: plan.claudeAuth,
      placeholders,
    });
    const keys = [...(plan.codexAuth !== null ? ["OPENAI_API_KEY"] : []), ...(plan.claudeAuth !== null ? [plan.claudeAuth] : [])];
    const started = await docker(
      [
        "run",
        "--detach",
        "--name",
        names.gateway,
        ...(loopback === null ? [] : ["--add-host", "host.docker.internal:host-gateway"]),
        "-e",
        "GATEWAY_TEMPLATE",
        ...keys.flatMap((key) => ["-e", key]),
        GATEWAY_IMAGE,
        "sh",
        "-c",
        'mkdir -p /etc/nginx/templates && printf "%s" "$GATEWAY_TEMPLATE" > /etc/nginx/templates/default.conf.template && exec /docker-entrypoint.sh nginx -g "daemon off;"',
      ],
      { env: { GATEWAY_TEMPLATE: template } },
    );
    if (started.code !== 0) throw localError("container_failed", `The run's gateway did not start: ${started.stderr.trim()}`);
    const joined = await docker(["network", "connect", "--alias", GATEWAY_ALIAS, names.network, names.gateway]);
    if (joined.code !== 0) throw localError("container_failed", `The gateway could not join the run's network: ${joined.stderr.trim()}`);
    // Listening once nginx has written its configuration from the template.
    const port = GATEWAY_PORTS.sharednet.toString(16).toUpperCase().padStart(4, "0");
    let listening = false;
    for (let attempt = 0; attempt < 40 && !listening; attempt += 1) {
      listening = (await docker(["exec", names.gateway, "sh", "-c", `grep -q ":${port} " /proc/net/tcp`])).code === 0;
      if (!listening) await sleep(250);
    }
    if (!listening) throw localError("container_failed", "The run's gateway did not start listening.");
  };

  let ended = false;
  /** `--recruit`: agents on their way in. */
  const hiring = new Set<Promise<void>>();
  const slots = new TurnSlots(input.activeTurns);
  const newSeat = (agent: AgentSpec): SeatRecord => ({
    ...agent,
    member_id: null,
    session_id: null,
    turns: 0,
    failed_turns: 0,
    tokens: 0,
    usage: { input: 0, cached: 0, output: 0 },
    health: { failures: {}, failed_waits: 0, longest_failed_streak: 0, down_s: 0, undeclared_tools: {} },
  });
  const records: SeatRecord[] = plan.agents.map(newSeat);
  /** A seat's usage: Codex reports the session's running total, Claude Code and Gemini each run's own. */
  const account = (seat: SeatRecord, usage: Usage | null, sessionTotal: boolean) => {
    if (!usage) return 0;
    const before = seat.tokens;
    // A session taken up from an earlier run had a total before this run began: only what comes after it is this run's.
    const earlier = resume?.seats.get(seat.name)?.baseline;
    seat.usage = sessionTotal
      ? earlier ? usageSince(usage, earlier) : usage
      : { input: seat.usage.input + usage.input, cached: seat.usage.cached + usage.cached, output: seat.usage.output + usage.output };
    seat.tokens = freshTokens(seat.usage);
    return seat.tokens - before;
  };
  const spend = () => records.reduce((sum, record) => sum + record.tokens, 0);
  /** The seats in a first turn of their own that others had theirs before. */
  const comesAfter = new Set<string>();
  const exec = (seat: SeatRecord | null, command: readonly string[], options: { input?: string; env?: Record<string, string>; onLine?: (line: string) => void; through?: number; container?: string } = {}) => {
    const home = seat ? `${CONTAINER_HOMES}/${seat.name}` : null;
    const controls = seat?.member_id && home ? controlPaths({ HOME: home }, { base_url: seatBase, room_id: input.roomId, member_id: seat.member_id }) : null;
    const environment = [
      ...(home ? ["-e", `HOME=${home}`] : []),
      ...(home && seat?.driver === "codex" ? ["-e", `CODEX_HOME=${home}/.codex`] : []),
      ...(home && seat?.driver === "gemini" ? geminiEnvironment(home) : []),
      // Only a run that names it tells Claude Code its effort level: every other run's commands are what they were.
      ...(seat?.driver === "claude-code" && input.claudeEffort !== undefined ? ["-e", `CLAUDE_CODE_EFFORT_LEVEL=${input.claudeEffort}`] : []),
      "-e",
      `SHAREDNET_BASE_URL=${seatBase}`,
      ...(seat?.member_id ? ["-e", `SHAREDNET_SEAT=${seat.member_id}`] : []),
      // This runner wakes its seats itself. Whatever a seat runs, its join or an agent's own
      // `sharednet join rom_…` in a turn, starts no wake service of its own.
      ...(seat ? ["-e", "SHAREDNET_WAKE=off"] : []),
      ...(seat && input.mentionGate ? ["-e", "SHAREDNET_MENTION_GATE=1"] : []),
      // For a tool of the goal's own: this seat is in a first turn apart, after others, and is to see what they found.
      ...(seat && comesAfter.has(seat.name) ? ["-e", "SHAREDNET_FIRST_TURN=relay"] : []),
      ...(seat && options.through !== undefined ? ["-e", `SHAREDNET_TURN_THROUGH=${options.through}`] : []),
      ...(seat ? seatEnvironment(modules, seat.name, records) : []),
      ...(controls && input.taskGate ? ["-e", "SHAREDNET_TASK_GATE=1", "-e", `SHAREDNET_TASK_FILE=${controls.tasks}`, "-e", `SHAREDNET_TASK_AUDIT=${join(controls.root, "shell-blocks.tsv")}`, "-e", "SHAREDNET_TASK_PROFILE=/etc/profile.d/sharednet-task.sh"] : []),
      // Isolated, a seat holds a placeholder where its harness wants a key, and its requests go to the gateway, which signs them.
      ...(seat?.driver === "claude-code" && plan.claudeAuth
        ? isolated
          ? ["-e", `${plan.claudeAuth}=${placeholders[plan.claudeAuth]}`, "-e", `ANTHROPIC_BASE_URL=http://${GATEWAY_ALIAS}:${GATEWAY_PORTS.anthropic}`]
          : ["-e", plan.claudeAuth]
        : []),
      ...(seat?.driver === "codex" && plan.codexAuth?.kind === "api-key"
        ? isolated
          ? ["-e", `OPENAI_API_KEY=${placeholders.OPENAI_API_KEY}`]
          : ["-e", "OPENAI_API_KEY"]
        : []),
      ...Object.keys(options.env ?? {}).flatMap((name) => ["-e", name]),
    ];
    return docker(["exec", ...(options.input === undefined ? [] : ["--interactive"]), "--user", user, "--workdir", CONTAINER_WORKSPACE, ...environment, seat ? containerName(input.roomId, seat.name) : options.container ?? checks, ...command], options);
  };

  /** In the environment of every check, by which those still running are found when the person stops the run. */
  const checkMark = `${input.roomId}-${randomBytes(6).toString("hex")}`;
  /** What the seats' last states are kept under. The next goal of a Room has a name of its own, as its record has, and leaves the earlier one's alone. */
  const runName = input.goalSequence > 1 ? `${input.roomId}-goal-${input.goalSequence}` : input.roomId;
  /** The files of its workspace that programs of a seat's have open for writing: a link in /proc/<pid>/fd has the rights its file was opened with. */
  const writing = async (name: string) => {
    const { stdout } = await exec(records.find((seat) => seat.name === name)!, ["sh", "-c", `ls -l /proc/[0-9]*/fd 2>/dev/null | grep -F ' -> ${CONTAINER_WORKSPACE}/'`]);
    return stdout.split("\n").flatMap((line) => (/^l.w/u.test(line) ? [line.slice(line.indexOf(" -> ") + ` -> ${CONTAINER_WORKSPACE}/`.length)] : []));
  };
  // --workspaces own: git runs in a container of its own, as the seats' user, on main (/main), every copy (/seats) and the one it merges in (/workspace).
  const ownWorkspaces = modules.workspaces?.kind === "own" ? modules.workspaces : null;
  const say = (line: string) => log(`goal: ${line}\n`);
  const ownRouting = modules.routing ? new OwnRouting(modules.routing, () => records, say) : null;
  const gitsContainer = mergesContainer(input.roomId);
  const seatWorkspaces = ownWorkspaces
    ? new SeatWorkspaces((script) => exec(null, ["sh", "-c", script], { container: gitsContainer }), { main: MAIN_DIR, seats: SEATS_DIR, merges: CONTAINER_WORKSPACE }, { mergeCheck: ownWorkspaces.mergeCheck, now: () => dependencies.now().getTime(), run: runName, outside, sleep, mark: checkMark, writing, say })
    : null;
  /** The workspace, and a copy of it, may be another user's than the one the seats run as, and then git works there only where the machine's settings say so. */
  const letGitWork = (container: string) => docker(["exec", "--user", "root", container, "git", "config", "--system", "--add", "safe.directory", "*"]);
  /** By which a probe that is still running is found when the goal ends. */
  const probeMark = `${checkMark}-probe`;
  /** A check's or a probe's command. With copies of their own, on what the team has, while nothing changes the workspace under it. */
  const onTeamsWork = async (command: string, probe = false): Promise<DockerResult> => {
    if (!seatWorkspaces) return exec(null, ["sh", "-c", command]);
    try {
      return await seatWorkspaces.onMain(async () => (probe && ended ? { code: 1, stdout: "", stderr: "" } : exec(null, ["sh", "-c", probe ? marked(limited(command, PROBE_LIMIT_S), probeMark) : marked(command, checkMark)])));
    } catch (error) {
      return { code: 1, stdout: "", stderr: error instanceof Error ? error.message : "the workspace could not be read" };
    }
  };
  /** Seats whose last turn is no whole one, and why: what it left is kept, not merged. */
  const cutShort = new Map<string, "the end of the run cut its last turn short" | "its last turn broke off">();
  /** What of the team's work is not in the workspace yet. */
  const underWay = new UnderWay(records.map((seat) => seat.name), () => dependencies.now().getTime());
  /** What came of each seat's last turn. */
  const lastMerge = new Map<string, Merge>();
  /** Not refused, but not in either: the workspace was on another branch, for example. */
  const didNotGoIn = (seat: string, turn: number, error: unknown) => void lastMerge.set(seat, { seat, turn, outcome: "refused", files: [], output: error instanceof Error ? error.message : "error", wait_ms: 0, check_ms: 0, total_ms: 0 });
  /** What was said to one seat alone, and to which: no other is woken by it. */
  const toldAlone = new Map<string, string>();
  /** Turns being merged. */
  const merging = new Set<Promise<void>>();
  const nowMerging = (work: Promise<void>) => {
    const tracked: Promise<void> = work.finally(() => merging.delete(tracked));
    merging.add(tracked);
    return tracked;
  };
  /** Whether the seats' layers may go: before any seat has worked, and once each seat's last state is kept as refs/seats/<seat>. */
  let layersMayGo = false;
  /** What each seat was last told did not go in, and what it is reminded of when its next turn starts: the same again, which wakes nobody. */
  const refusals = new Map<string, string>();
  const reminders = new Map<string, string>();
  /** The turns that took out what had gone in before, which stays: until their seats have had a turn to answer. */
  const tookOut = new Map<string, Merge>();
  /** A merge, in the record; what its seat has to answer to is said to it by name, so it hears it even while its DONE stands. */
  const merged = async (seat: SeatRecord | null, merge: Merge, tell: boolean) => {
    await appendFile(join(input.out, "merges.ndjson"), `${JSON.stringify({ at: dependencies.now().toISOString(), ...merge })}\n`);
    if (merge.dropped) tookOut.set(merge.seat, merge);
    else if (seat && underWay.knew(merge.seat, merge.turn)) tookOut.delete(merge.seat);
    if (seat) lastMerge.set(seat.name, merge);
    if (!tell) return;
    const said = seatWorkspaces?.told(merge) ?? null, told = said !== null && said.length > TOLD_MOST ? `${said.slice(0, TOLD_MOST).replace(/[\uD800-\uDBFF]$/u, "")}…` : said;
    /** Without the "@codex-1 " by which the Room's line goes to it. */
    const toIt = (told ?? "").slice(merge.seat.length + 2).trim();
    reminders.delete(merge.seat);
    const news = told === null ? "" : JSON.stringify([merge.outcome, merge.files, merge.of ?? merge.output, merge.dropped, merge.branches]);
    // Said each time, a refusal its seat leaves as it is would wake the seat, whose turn would end in the same refusal, without end.
    if (told !== null && refusals.get(merge.seat) === news) {
      // A copy with an open conflict is reminded of it by takeIn.
      if (merge.outcome !== "unresolved") reminders.set(merge.seat, toIt);
      return underWay.left(merge.seat, merge.turn);
    }
    refusals.set(merge.seat, news);
    if (told === null) return underWay.settled(merge.seat, merge.turn);
    underWay.told(merge.seat, toIt);
    toldAlone.set(told.trim(), merge.seat);
    for (let pause = 1_000; ; pause *= 2) {
      try {
        return void (await client.request("POST", `/rooms/${encodeURIComponent(input.roomId)}/owner-messages`, apiKey, { content: told, as: "runner" }));
      } catch (error) {
        if (ended || pause > TOLD_PAUSE_MOST_MS) {
          // Nobody answers to what was not said; the seat's next turn starts with it.
          reminders.set(merge.seat, toIt);
          underWay.settled(merge.seat, merge.turn);
          return log(`goal: ${merge.seat} was not told in the Room of its turn ${merge.turn} (${error instanceof CliError ? error.code : "error"})\n`);
        }
        await sleep(pause);
      }
    }
  };

  /** What is told of a run with copies of their own when it has ended. */
  const outcome: WorkspacesResult = { kind: modules.workspaces?.kind ?? "shared", not_in: [] };
  /**
   * What the seats made or changed where git ignores it went to nobody, and would go with their copies: a checkpoint, a build. It is moved
   * into the record, agents/<seat>/ignored, once no container has the copies. What cannot be moved keeps the copies there.
   */
  const keepIgnored = async (found: ReadonlyArray<{ name: string; paths: string[] }>, owner: Owner) => {
    // git names a folder it ignores with a / at its end, and what is in one that it does not ignore file by file.
    const paths = found.flatMap(({ name, paths: all }) => all.filter((path) => !path.split("/").some((part) => MADE_AGAIN.test(part) || SECRET.test(part))).map((path) => `${name}/${path.replace(/\/$/u, "")}`));
    if (!paths.length) return;
    const taken = await docker(["run", "--rm", "--interactive", "--user", "root", "--volume", `${seatsDir}:${SEATS_DIR}`, plan.image, "sh", "-c", TAKE_IGNORED, "sh", `${owner.uid}:${owner.gid}`], { input: paths.map((path) => `${path}\0`).join("") });
    try {
      if (taken.code !== 0) throw new Error(taken.stderr.trim());
      for (const line of taken.stdout.split("\n").filter(Boolean)) {
        const [kb, name] = line.split("\t") as [string, string], folder = join(input.out, "agents", name, "ignored");
        await rm(folder, { recursive: true, force: true });
        await mkdir(dirname(folder), { recursive: true });
        // Another disk: copied, and the copy in the layers goes with them.
        await rename(join(seatsDir, ".kept", name), folder).catch(() => cp(join(seatsDir, ".kept", name), folder, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true }));
        (outcome.ignored ??= []).push({ seat: name, kb: Number(kb), folder });
        const names = (await readdir(folder)).slice(0, 6).join(", ");
        log(`goal: what git ignores goes into no workspace but its agent's own. What ${name} made or changed of it (${Number(kb) < 1_024 ? `${kb} KB` : `${Math.round(Number(kb) / 1_024)} MB`}: ${names}) is in ${folder}\n`);
      }
    } catch (error) {
      layersMayGo = false;
      log(`goal: what git ignores in the agents' copies could not be moved into the record, so they stay in ${seatsDir} (what a seat changed is in <seat>/upper): ${error instanceof Error ? error.message : "error"}\n`);
    }
  };

  /** --merge-on commit: what seats commit while their turns run, merged then. One that does not go in is said when its turn ends. */
  const mergeCommits = async () => {
    while (!ended) {
      for (let waited = 0; waited < COMMITS_EVERY_MS && !ended; waited += 1_000) await sleep(1_000);
      const running = records.filter((seat) => busy.has(seat.name)).map((seat) => ({ seat: seat.name, turn: seat.turns }));
      // Not waited for: what is committed while these are checked is in the next batch.
      if (!ended && running.length) nowMerging(seatWorkspaces!.giveCommitted(running).then(async (merges) => {
        for (const merge of merges) await merged(null, merge, false);
      }).catch((error: unknown) => log(`goal: seats' commits were not merged before their turns ended (${error instanceof Error ? error.message : "error"})\n`)));
    }
  };

  /** One Agent's container, home, sign-in and seat in the Room. Made in `setUp`, which knows how a seat reaches the Room. */
  let seatUp: (seat: SeatRecord) => Promise<void>;
  /** The checks' container, then each Agent's container and seat; a start that fails closes the Room it opened. */
  const setUp = async () => {
    if (isolated) await startGateway();
    if (seatWorkspaces) await forkWorkspaces();
    const checker = await startChecks();
    if (checker.code !== 0) throw localError("container_failed", `The checks' container did not start: ${checker.stderr.trim()}`);
    if (seatWorkspaces) {
      // The first container that mounts the copies: what Docker says when it cannot.
      const { code, stderr } = await startMerges();
      if (code !== 0) throw localError("container_failed", `The container in which turns are merged did not start: ${stderr.trim()}${/mount/i.test(stderr) ? `\n${OVERLAY_NEEDS}` : ""}`);
      for (const container of [gitsContainer, checks]) await letGitWork(container);
      // --workspaces own: main's mark of what has merged and passed, which a seat's turn starts from.
      await seatWorkspaces.prepare();
    }
    // Isolated, each container forwards its loopback to the gateway; otherwise only a development service is forwarded, to this machine.
    const port = isolated ? GATEWAY_PORTS.sharednet : loopbackPort(base);
    const forwardTo = isolated ? [GATEWAY_ALIAS] : [];
    // The Agents' `sharednet` is this CLI, so they speak the version that started them.
    const entry = `${CONTAINER_CLI}/${plan.cli.entry}`;
    const wrapper = `#!/bin/sh\nexec node ${entry.endsWith(".ts") ? "--experimental-strip-types --no-warnings " : ""}${entry} "$@"\n`;
    const memberOf = (result: DockerResult) => {
      try {
        return (JSON.parse(result.stdout) as { member_id?: string }).member_id ?? null;
      } catch {
        return null;
      }
    };
    // The earlier members as the Room lists them now: a seat takes up only its own, under its own name.
    if (earlierMembers.size > 0) {
      const listed = await client
        .request<{ memberships?: Array<{ member_id?: string; name?: string | null; state?: string }> }>("GET", `/rooms/${encodeURIComponent(input.roomId)}`, memberToken)
        .then((view) => view?.memberships ?? [], () => null);
      for (const [name, memberId] of [...earlierMembers]) {
        if (listed?.some((member) => member.member_id === memberId && member.name === name && (member.state ?? "active") === "active")) continue;
        joinsNew(name, memberId, listed === null ? "room_unreadable" : "not_in_room");
      }
    }
    /**
     * The seat's earlier member, taken up: the owner's key has the service hand that member a new
     * token (the old one stops working), and the seat's own CLI enters the Room as it, the token
     * passed by environment as an invite is. Null when that cannot be done: the seat then joins as new.
     */
    const takeUp = async (seat: SeatRecord, memberId: string, marker: Record<string, string>): Promise<DockerResult | null> => {
      let token: string | null = null;
      let reason = "invalid_server_response";
      try {
        const handed = await client.request<{ membership?: { member_id?: string }; member_token?: string }>(
          "POST",
          `/rooms/${encodeURIComponent(input.roomId)}/members/${encodeURIComponent(memberId)}/token`,
          apiKey,
        );
        if (handed?.membership?.member_id === memberId && typeof handed.member_token === "string") token = handed.member_token;
      } catch (error) {
        // An older service has no such route (`route_not_found`); a seat that is not the run's own is `member_not_reissuable`.
        reason = error instanceof CliError ? error.code : "error";
      }
      if (token !== null) {
        const entered = await exec(seat, ["sharednet", "join", input.roomId, "--name", seat.name, "--json"], { env: { ...marker, SHAREDNET_MEMBER_TOKEN: token } });
        if (entered.code === 0 && memberOf(entered) === memberId) {
          if (resumeRecord?.members) resumeRecord.members[seat.name] = { taken_up: true, member_id: memberId };
          log(`goal: ${seat.name} takes up its earlier member ${memberId}\n`);
          return entered;
        }
        reason = "join_failed";
      }
      joinsNew(seat.name, memberId, reason);
      return null;
    };

    // Every seat: its own container, its own home, its own sign-in, its own seat in the Room.
    seatUp = async (seat) => {
      if (seatWorkspaces) dependencies.signal?.throwIfAborted();
      const container = containerName(input.roomId, seat.name);
      const started = await startContainer(seat);
      if (started.code !== 0) throw localError("container_failed", `${seat.name}'s container did not start: ${started.stderr.trim()}`);
      if (seatWorkspaces) await letGitWork(container);
      // An image other than the default one may have no home for the Agents: made here, as root, for the Agents' user.
      const homes = await docker(["exec", "--user", "root", container, "sh", "-c", `mkdir -p ${CONTAINER_HOMES} && chown ${user} ${CONTAINER_HOMES}`]);
      if (homes.code !== 0) throw localError("container_failed", `${seat.name}'s container has no place for homes: ${homes.stderr.trim()}`);
      if (isolated) {
        const address = await docker(["inspect", "--format", `{{(index .NetworkSettings.Networks "${names.network}").IPAddress}}`, container]);
        if (address.code === 0 && address.stdout.trim()) addresses[seat.name] = address.stdout.trim();
      }
      if (port !== null) {
        await docker(["exec", "--detach", "--user", user, container, "node", "-e", FORWARDER, String(port), ...forwardTo]);
        let listening = false;
        for (let attempt = 0; attempt < 20 && !listening; attempt += 1) {
          listening = (await docker(["exec", "--user", user, container, "node", "-e", FORWARDER_PROBE, String(port)])).code === 0;
          if (!listening) await sleep(250);
        }
        if (!listening) throw localError("container_failed", isolated ? `${seat.name}'s container could not reach the run's gateway.` : `${seat.name}'s container could not reach this machine's port ${port}.`);
      }
      const installed = await docker(["exec", "--user", "root", "--interactive", container, "sh", "-c", "cat > /usr/local/bin/sharednet && chmod 755 /usr/local/bin/sharednet"], { input: wrapper });
      if (installed.code !== 0) throw localError("container_failed", `The sharednet command could not be put in ${seat.name}'s container: ${installed.stderr.trim()}`);
      if (input.taskGate) {
        const guarded = await docker(["exec", "--user", "root", "--interactive", container, "sh", "-c", "mkdir -p /etc/profile.d && cat > /etc/profile.d/sharednet-task.sh && chmod 644 /etc/profile.d/sharednet-task.sh"], { input: TASK_PROFILE });
        if (guarded.code !== 0) throw localError("container_failed", "Could not install the task shell guard.");
        if (seat.driver === "claude-code") {
          const hook = await docker(["exec", "--user", "root", "--interactive", container, "sh", "-c", "mkdir -p /usr/local/lib && cat > /usr/local/lib/sharednet-task-hook.cjs && chmod 644 /usr/local/lib/sharednet-task-hook.cjs"], { input: TASK_HOOK });
          if (hook.code !== 0) throw localError("container_failed", "Could not install the Claude task hook.");
        }
      }
      const home = `${CONTAINER_HOMES}/${seat.name}`;
      const taken = resume?.seats.get(seat.name);
      if (taken) {
        // The seat's home as its earlier run left it: its sessions, its harness's settings, skills and MCP servers,
        // and what it installed for itself. The record took the sign-ins out; they are put back just below, as for a new seat.
        // Its contents (`/.`), so the home lands in place whether or not something has made the folder already.
        const restored = await docker(["cp", `${taken.home}/.`, `${container}:${home}`]);
        const owned = restored.code === 0 ? await docker(["exec", "--user", "root", container, "sh", "-c", `chown -R ${user} '${home}'`]) : restored;
        if (owned.code !== 0) {
          await docker(["exec", "--user", "root", container, "rm", "-rf", home]);
          startFresh(seat, "home_not_restored");
        }
      }
      const prepared = seat.driver === "codex" && plan.codexAuth?.kind === "login"
        ? await docker([
            "exec", "--user", "root", container, "sh", "-c",
            `mkdir -p '${home}/.codex' && cp ${CONTAINER_CODEX_AUTH} '${home}/.codex/auth.json' && chown -R ${user} '${home}' && chmod 600 '${home}/.codex/auth.json'`,
          ])
        : await exec(seat, seat.driver === "gemini" ? geminiSetup(home, (input.webSearch ?? "live") === "live") : [
            "sh", "-c",
            seat.driver === "codex"
              ? `mkdir -p ${home}/.codex && printf '{"OPENAI_API_KEY": "%s"}' "$OPENAI_API_KEY" > ${home}/.codex/auth.json && chmod 600 ${home}/.codex/auth.json`
              : `mkdir -p ${home}`,
          ]);
      if (prepared.code !== 0) throw localError("container_failed", `${seat.name}'s home could not be made: ${prepared.stderr.trim()}`);
      // The driver's own marker names the seat's runtime on the Web; the invite travels by environment.
      const marker: Record<string, string> = seat.driver === "codex" ? { CODEX_SESSION_ID: `goal-${seat.name}` } : seat.driver === "gemini" ? { GEMINI_CLI: "1" } : { CLAUDECODE: "1" };
      const earlier = earlierMembers.get(seat.name);
      const joined = (earlier === undefined ? null : await takeUp(seat, earlier, marker)) ?? await exec(seat, ["sharednet", "join", input.roomId, "--name", seat.name, "--json"], {
        env: { ...marker, SHAREDNET_INVITE_TOKEN: typeof input.inviteToken === "string" ? input.inviteToken : await input.inviteToken() },
      });
      const memberId = memberOf(joined);
      if (joined.code !== 0 || !memberId) throw localError("join_failed", `${seat.name} could not join the Room: ${(joined.stdout + joined.stderr).trim().slice(0, 400)}`);
      seat.member_id = memberId;
      if (input.taskGate) {
        const paths = controlPaths({ HOME: home }, { base_url: seatBase, room_id: input.roomId, member_id: memberId });
        const made = await exec(seat, ["mkdir", "-p", paths.root]);
        if (made.code !== 0) throw localError("container_failed", "Could not create local task state.");
      }
    };
    for (const seat of records) await seatUp(seat);
    log(`goal: ${records.map((seat) => `${seat.name} (${seat.member_id})`).join(", ")} joined ${input.roomId}\n`);
  };

  try {
    try {
      await setUp();
    } catch (error) {
      const reason = error instanceof Error ? error.message : "error";
      // A person who stops a run leaves its Room open, whenever that is.
      if (!dependencies.signal?.aborted) await client
        .request("POST", `/rooms/${encodeURIComponent(input.roomId)}/close`, apiKey, { detail: `goal run could not start: ${reason}`.slice(0, 2_000) })
        .catch(() => undefined);
      throw error;
    }
    layersMayGo = false;
    // A fresh wake log only for a run that started: one that could not leaves the last run's in --out as it was.
    await writeFile(wakeLog, "");

    // An isolated seat calls its model at the gateway, with the API's own path; one that is not calls another API itself.
    const api = plan.codexApi ?? codexApi(undefined);
    const codexBase: CodexBase | null = isolated
      ? { url: `http://${GATEWAY_ALIAS}:${GATEWAY_PORTS.openai}${api.path}`, custom: api.custom }
      : api.custom ? { url: `${api.origin}${api.path}`, custom: true } : null;

    const runTurn = async (seat: SeatRecord, prompt: string, wake: WakeShape | null) => {
      if (input.roomType === "compiled") {
        // The CLI inside the seat's container holds its own credential; the owner cannot render its obligations.
        const opened = await exec(seat, ["sharednet", "open", "--json"]);
        if (opened.code !== 0) throw localError("state_unavailable", "Could not read this seat's compiled Room state.");
        let state: CompiledState;
        try { state = JSON.parse(opened.stdout) as CompiledState; }
        catch { throw localError("invalid_server_response", "The compiled Room state was not JSON."); }
        if (typeof state.obligations !== "string") throw localError("invalid_server_response", "The compiled Room state has no personal obligations.");
        prompt += `\n\n${compiledPrompt(state, false)}`;
      }
      seat.turns += 1;
      underWay.starts(seat.name, seat.turns, prompt);
      const number = String(seat.turns).padStart(3, "0");
      const directory = join(input.out, "agents", seat.name);
      await mkdir(directory, { recursive: true });
      const stream = join(directory, `turn-${number}.jsonl`);
      await writeFile(stream, "");
      const reader = new TurnReader(seat.driver);
      const startedAt = dependencies.now().toISOString();
      let writes = Promise.resolve();
      const command = turnCommand(seat, seat.session_id, input.webSearch ?? "live", turnLimitSeconds, codexBase, input.codexModel ?? {}, input.disallowedTools ?? []);
      if (input.taskGate && seat.driver === "claude-code") command.push("--settings", TASK_HOOK_SETTINGS);
      if (view) void feed(() => view.turn(seat.name, true));
      const result = await exec(seat, command, {
        input: prompt,
        through: wake?.through ?? input.goalSequence,
        onLine: (line) => {
          reader.line(line);
          underWay.seen(seat.name);
          // After the Room's log up to now, so that a claim made just before a write is known when the write comes in.
          if (view) void feed(() => view.harness(seat.name, line));
          writes = writes.then(() => appendFile(stream, `${line}\n`));
        },
      });
      await writes;
      if (view) void feed(() => view.turn(seat.name, false));
      if (result.stderr.trim()) await writeFile(join(directory, `turn-${number}.stderr.txt`), result.stderr);
      const reading = reader.reading;
      for (const [tool, calls] of Object.entries(reader.undeclaredTools)) seat.health.undeclared_tools[tool] = (seat.health.undeclared_tools[tool] ?? 0) + calls;
      seat.session_id = reading.sessionId ?? seat.session_id;
      const spent = account(seat, reading.usage, seat.driver === "codex");
      // A turn the end of the goal stopped did not fail; its spend is lost with it, as the harness reports at a turn's end.
      const cut = ended && result.code !== 0;
      // `timeout` stopped it, as --turn-limit has it: that is how long a turn is, so what it did is a turn's work,
      // and the seat goes on as after any turn: its wake is acknowledged and it does not rest as after a failure.
      const limit = !cut && turnLimitSeconds !== null && result.code === 124;
      const failed = !cut && (reading.failed || (result.code !== 0 && !limit));
      if (failed) seat.failed_turns += 1;
      if (failed) {
        const cause = failureCause(result.code, reader.failureText ?? result.stderr.slice(-2_000));
        seat.health.failures[cause] = (seat.health.failures[cause] ?? 0) + 1;
      }
      await appendFile(
        wakeLog,
        `${JSON.stringify({
          seat: seat.name,
          turn: seat.turns,
          wake_id: wake?.wake_id ?? null,
          fired: wake?.fired ?? ["goal"],
          from: wake?.from ?? null,
          through: wake?.through ?? null,
          messages: wake?.messages.length ?? 0,
          started_at: startedAt,
          ended_at: dependencies.now().toISOString(),
          exit_code: result.code,
          failed,
          session_id: seat.session_id,
          tokens: spent,
          cut_by_end: cut,
          // Only when the limit ended the turn, so that a record without such a turn is what it was.
          ...(limit ? { turn_limit: true } : {}),
        })}\n`,
      );
      return { failed, started: reader.started, cut, limit };
    };

    /** What the module slots add to a wake: what has been asked of the seat, and who is doing what. */
    const wakeContext = async (seat: SeatRecord, wake: WakeShape, passed: WakeShape["messages"] = []): Promise<string[]> => {
      const parts: string[] = team?.news(seat.name) ?? [];
      if (modules.messageSchema === "sbar") {
        const asked = renderRequests(requestsFor(wake.messages, seat));
        if (asked) parts.push(asked);
      }
      if (modules.activityView === true) {
        let tasks: Task[] = [];
        const listed = await exec(seat, ["sharednet", "task", "list", "--json"]);
        try { tasks = (JSON.parse(listed.stdout) as { tasks?: Task[] }).tasks ?? []; } catch { /* the view goes out without tasks */ }
        parts.push(renderActivity(records.map((record) => ({ name: record.name, member_id: record.member_id ?? null, busy: busy.has(record.name), turns: record.turns })), tasks, seat.name));
      }
      if (boardView) {
        await follow();
        parts.push(boardView.digest(seat.name, passed));
      } else if (view) {
        await follow();
        parts.push(view.digest(seat.name));
      }
      return parts;
    };

    // The information slot: a probe on a fixed clock, in the checks container, posted as the runner.
    const probeLoop = async () => {
      const probe = modules.probe;
      if (!probe) return;
      const probeLog = join(input.out, "probe.ndjson");
      while (!ended) {
        // Short sleeps, so that the end of the goal does not wait out a whole probe interval.
        for (let waited = 0; waited < probe.everyMs && !ended; waited += 5_000) await sleep(Math.min(5_000, probe.everyMs - waited));
        if (ended) break;
        const startedAt = dependencies.now().toISOString();
        const result = await onTeamsWork(probe.command, true);
        if (seatWorkspaces && result.code === 124 && !ended) log(`goal: the probe had not ended after ${PROBE_LIMIT_S / 60} min, and was stopped, as nothing goes into the workspace while it runs\n`);
        const content = probeMessage(result.stdout);
        let posted = false;
        if (content && !ended) {
          try {
            await client.request("POST", `/rooms/${encodeURIComponent(input.roomId)}/owner-messages`, apiKey, { content, as: "runner" });
            posted = true;
          } catch (error) {
            log(`goal: a probe result was not posted (${error instanceof CliError ? error.code : "error"})\n`);
          }
        }
        await appendFile(probeLog, `${JSON.stringify({ at: startedAt, exit_code: result.code, chars: result.stdout.length, posted })}\n`);
      }
    };

    // --claims standing: whose claim stands (kept by the watcher), when the last turn ended, and wakes not taken per seat.
    const board = claims === "standing" ? new ClaimBoard(records) : null;
    const { imperative } = claimsInWords(input.until);
    /** Nobody has worked for a while, and no turn is on its way into the workspace. */
    const quiet = () => busy.size === 0 && merging.size === 0 && dependencies.now().getTime() - idleSince >= QUIET_MS;
    let idleSince = 0;
    const heldWakes: Record<string, number> = {};

    // --activity-view=runner: what the runner saw each seat do, from the seats' own streams and the Room's log.
    const saidTriggers = input.until.flatMap((raw) => {
      const trigger = raw.startsWith("said ") ? parseTrigger(raw, 0) : null;
      return trigger?.kind === "said" ? [trigger] : [];
    });
    const isClaim = (content: string) => saidTriggers.some((trigger) => saidIn(content, trigger));
    // Asked once, of the checks' container (the seats' image): the other names the workspace goes by.
    const aliases = live ? (await exec(null, ["sh", "-c", WORKSPACE_ALIASES])).stdout.split("\n").filter((name) => name.startsWith("/")) : [];
    const viewOptions = { now: () => dependencies.now().getTime(), isClaim, ...(board ? { stands: (name: string) => board.stands(name) } : {}), roster: modules.roster ?? "names", workspaces: [CONTAINER_WORKSPACE, ...aliases] };
    const boardView = live && modules.activityView === "board" ? new BoardView(records, viewOptions) : null;
    const view = boardView ?? (live ? new RunnerView(records, viewOptions) : null);
    // A seat that holds or helps nothing rests until named: while its claim stands and, with the board view, while no open
    // item is left over for it. One that holds or helps an item works on, though its claim stands.
    const rests = (name: string) => !(boardView?.holds(name) ?? false) && ((board?.stands(name) ?? false) || (boardView !== null && boardView.wanted() <= 0));
    const roomLog = view ? new RoomLog(join(input.out, "room.ndjson")) : null;
    let following = Promise.resolve();
    /**
     * Hands the view what the watcher has added to the Room's log since, then one more thing (a turn starting or ending, a line of
     * a seat's stream), one at a time and in order: a claim is known before the writes that follow it.
     */
    const feed = (then: () => void = () => undefined) => (following = following.then(async () => {
      for (const line of (await roomLog?.read()) ?? []) view?.room(line);
      then();
    }));
    const follow = () => feed();

    // Every seat starts once. Subsequent wakes follow the configured routing policy.
    /** When each seat that is failing now first failed; closed into `health.down_s` when it works again or the run ends. */
    const downSince = new Map<string, number>();
    const upAgain = (seat: SeatRecord) => {
      const since = downSince.get(seat.name);
      if (since === undefined) return;
      downSince.delete(seat.name);
      seat.health.down_s += Math.max(0, Math.round((dependencies.now().getTime() - since) / 1_000));
    };
    const relay = input.firstTurn === "relay" && !resume ? new Relay(records.map((seat) => seat.name)) : null;
    /** `--recruit`: an agent that has left. Its home is copied out at the end like everyone's: a stopped container still has it. */
    const departs = async (seat: SeatRecord) => {
      if (seat.left_at !== undefined) return;
      seat.left_at = dependencies.now().toISOString();
      log(`goal: ${seat.name} has left\n`);
      await docker(["stop", "--time", "1", containerName(input.roomId, seat.name)]);
    };
    const seatLoop = async (seat: SeatRecord) => {
      const alone = apart(input.firstTurn) && records.length > 1 && !resume;
      // How many had the goal before this seat: those before it in a relay.
      const before = relay?.before(seat.name) ?? 0;
      let prompt = openingPrompt({ seat, seats: team ? records.filter(({ name }) => !team.hasLeft(name)) : records, roomType: input.roomType, roomId: input.roomId, goal: input.goal, goalSequence: input.goalSequence, until: input.until, mentionGate: input.mentionGate, taskGate: input.taskGate, messageRouting, turnPolicy, modules, ...selfLoop, ...(saidBy === "all" ? { saidBy } : {}), ...(board ? { claims } : {}), ...(alone ? { firstTurn: input.firstTurn } : {}) });
      // `--first-turn alone`: the Room's opening waits until the seat has taken the goal by itself.
      let entering: string | null = null;
      if (alone) [entering, prompt] = [prompt, alonePrompt({ goal: input.goal, name: seat.name, before })];
      // A seat taken up again resumes its own session with the new goal and what has changed; a seat
      // that starts fresh in such a run gets the whole opening, and is told the swarm has worked before.
      let taken = resume?.seats.get(seat.name) ?? null;
      // The whole opening, kept for a seat whose session turns out not to be resumable.
      let freshOpening: string | null = null;
      if (input.resume && resume && resumeRecord) {
        const names = records.map((record) => record.name);
        const earlier = { earlierRoomId: input.resume.source.roomId, earlierRooms: resumeRecord.earlier_rooms, workspace: CONTAINER_WORKSPACE };
        // In the same Room, a seat that took up its earlier member speaks from the seat it had.
        const sameSeat = resumeRecord.members?.[seat.name]?.taken_up === true ? { sameSeat: true } : {};
        const opening = `${prompt}\n\n${newcomerNote({ seat: seat.name, seats: names, resumed: new Set(resume.seats.keys()), ...earlier, roomId: input.roomId, goalSequence: input.goalSequence, ...sameSeat })}`;
        if (taken) {
          const controls = roomControls({ mentionGate, taskGate, messageRouting, turnPolicy, modules: describeModules(modules), seats: names, ...selfLoop });
          const again = resumePrompt({
            seat: seat.name, seats: names, resumed: new Set(resume.seats.keys()), roomId: input.roomId, ...earlier,
            goal: input.goal, goalSequence: input.goalSequence, until: input.until, today: dependencies.now().toISOString().slice(0, 10),
            rules: controls === input.resume.source.controls ? null : roomRules({ seat, seats: records, mentionGate: input.mentionGate, taskGate: input.taskGate, messageRouting, turnPolicy, modules, ...selfLoop }),
            ...sameSeat,
            ...(board ? { claims } : {}),
          });
          seat.session_id = taken.sessionId;
          resumeRecord.seats[seat.name] = { resumed: true, session_id: taken.sessionId, baseline: taken.baseline, prompt_sha256: sha256(again) };
          freshOpening = opening;
          prompt = again;
        } else prompt = opening;
      }
      if (seat.recruited_by !== undefined) prompt = `${prompt}\n\n${recruitNote(seat.recruited_by, seat.task ?? "")}`;
      if (!taken) openingPromptHashes[seat.name] = sha256(prompt);
      let wake: WakeShape | null = null;
      /** The seat's prompt is the whole opening, and no turn has worked yet. */
      let unopened = !taken;
      let failedInARow = 0;
      /** The seat's last turn on its way into the workspace. In a relay the next seat begins with it there. */
      let goingIn: Promise<void> = Promise.resolve();
      const passOn = () => void goingIn.then(() => relay?.pass(seat.name));
      /** A rest the end of the run cuts short. */
      const restUnlessEnded = async (ms: number) => {
        for (let left = ms; left > 0 && !ended; left -= 1_000) await sleep(Math.min(1_000, left));
      };
      /** Counts a failure of the seat's turn or wait, notes a streak once, and rests before the next try. */
      const restAfterFailure = async (what: string) => {
        // The clock is read only on this path: a run in which nothing fails reads it exactly as often as before.
        if (!downSince.has(seat.name)) downSince.set(seat.name, dependencies.now().getTime());
        underWay.down(seat.name, true);
        failedInARow += 1;
        if (what === "wait") seat.health.failed_waits += 1;
        seat.health.longest_failed_streak = Math.max(seat.health.longest_failed_streak, failedInARow);
        if (failedInARow === FAILED_TURNS_NOTED) log(`goal: ${seat.name} has failed ${FAILED_TURNS_NOTED} times in a row (${what}); it keeps trying, with longer rests between tries; see agents/${seat.name}/\n`);
        await restUnlessEnded(failedTurnRestMs(failedInARow));
      };
      const worksAgain = () => {
        if (failedInARow >= FAILED_TURNS_NOTED) log(`goal: ${seat.name} works again after ${failedInARow} failures in a row\n`);
        failedInARow = 0;
        upAgain(seat);
        underWay.down(seat.name, false);
      };
      await relay?.turn(seat.name);
      if (alone && before > 0) comesAfter.add(seat.name);
      while (!ended) {
        await slots.take();
        if (ended) {
          // Its session was never asked for, so it is still the seat's, for the goal after this one.
          if (taken) startFresh(seat, "ended_first");
          break;
        }
        const asked = seat.session_id;
        // --workspaces own: a turn starts from what the others have merged, and what it changed is merged when it ends.
        const takenIn = seatWorkspaces ? await seatWorkspaces.takeIn(seat.name) : null;
        const reminder = reminders.get(seat.name);
        const first = [takenIn, reminder ? `As you were told before: ${reminder}` : null].filter(Boolean);
        busy.add(seat.name);
        const { failed, started, cut, limit } = await runTurn(seat, first.length ? [...first, prompt].join("\n\n") : prompt, wake).finally(() => {
          busy.delete(seat.name);
          slots.give();
          if (board) idleSince = dependencies.now().getTime();
        });
        // One that broke off is tried again, and goes in whole when that has ended.
        const whole = !cut && (!failed || limit);
        if (whole) cutShort.delete(seat.name);
        else cutShort.set(seat.name, cut ? "the end of the run cut its last turn short" : "its last turn broke off");
        // Not waited for: the seat's next turn may start while this one is being checked. One that fails here is given again at the end.
        if (seatWorkspaces && whole && !ended) {
          const turn = seat.turns;
          goingIn = nowMerging(underWay.merging(seat.name, seatWorkspaces.give(seat.name, turn).then((merge) => merged(seat, limit ? { ...merge, limit: true } : merge, true)))
            .catch((error: unknown) => {
              underWay.settled(seat.name, turn);
              didNotGoIn(seat.name, turn, error);
              log(`goal: ${seat.name}'s turn was not merged (${error instanceof Error ? error.message : "error"})\n`);
            })
            .finally(() => {
              // The seat may just have been told of it: the team is quiet from here on, not from when the turn ended.
              if (board) idleSince = dependencies.now().getTime();
            }));
        }
        // A wake is acknowledged when its turn has happened: a failed turn keeps it, with its prompt, for the next try.
        if (!failed && wake?.wake_id) await exec(seat, ["sharednet", "ack", wake.wake_id, "--json"]);
        if (taken) {
          // The first turn shows whether the harness took the session up. Codex and Gemini name the session they run:
          // any other than the one asked for is a new one, which has not had the opening. A harness that
          // names none refused. Either way the seat starts again, fresh, with the whole opening.
          const took = started && (seat.driver === "claude-code" || seat.session_id === taken.sessionId);
          taken = null;
          if (!took) {
            startFresh(seat, ended ? "ended_first" : "harness_refused");
            seat.session_id = null;
            if (ended || freshOpening === null) break;
            prompt = freshOpening;
            openingPromptHashes[seat.name] = sha256(prompt);
            unopened = true;
            failedInARow = 0;
            continue;
          }
        }
        if (ended) break;
        // A harness may keep no session of an opening turn that the provider refused (Gemini does not), and then
        // cannot resume it, however often it is asked. Nothing is lost by a new session: it gets the same opening.
        if (unopened && !started && asked !== null) {
          seat.session_id = null;
          continue;
        }
        if (failed) {
          await restAfterFailure("turn");
          // A seat that cannot work does not keep the others from theirs.
          if (failedInARow >= FAILED_TURNS_NOTED) passOn();
          continue;
        }
        unopened = false;
        worksAgain();
        if (team) {
          // What it said in this very turn may be that it leaves.
          await staff();
          if (team.hasLeft(seat.name)) return departs(seat);
        }
        if (entering !== null) {
          comesAfter.delete(seat.name);
          passOn();
          // The Room opens to all of them at once: what is done together would only be in the way of who still looks.
          await relay?.over();
          if (ended) break;
          [prompt, entering] = [entering, null];
          continue;
        }
        // A seat in its own loop rests once after a turn, however many waits that takes: what is said
        // and not handed to it must not start the rest again, or a busy Room would keep it resting.
        const restUntil = loop === "self" ? dependencies.now().getTime() + restMs : null;
        // Said since the last turn and not handed to this seat: its rest prompt counts them.
        let unrouted = 0;
        // While the seat's claim stands: where its first passed-over wake began, and how many lines it was not handed.
        let heldFrom: number | null = null;
        let heldSaid = 0;
        // Said since the last turn, within the seat's reach (`--topology`) and not handed to it: the board counts them by item.
        const passed: WakeShape["messages"] = [];
        let stalled = false;
        const unreached = (raw: WakeShape, handed: WakeShape) => reachable(raw, seat, records, modules.topology).messages.filter((message) => !handed.messages.includes(message) && !isTaskMessage(message.content));
        while (!ended) {
          const rest = restUntil === null || rests(seat.name) ? [] : ["--on", `after ${Math.max(1, Math.ceil((restUntil - dependencies.now().getTime()) / 1000))}s`];
          // Without a rest of its own, a seat whose claim is missing would sleep for ever once nobody is left to name it: the runner looks after it.
          const looks = board !== null && imperative !== null && restUntil === null && !rests(seat.name) ? ["--on", `after ${STALL_LOOK_S}s`] : [];
          const waited = await exec(seat, ["sharednet", "wait", "--on", "message", "--on", "closed", ...rest, ...looks, "--settle", "2s", "--ack", "manual", "--json"]);
          if (ended) return;
          if (team?.hasLeft(seat.name)) return departs(seat);
          // A wait that fails (the service out of reach, an answer cut short) is tried again like a turn that fails.
          let raw: WakeShape | null = null;
          if (waited.code === 0) try { raw = JSON.parse(waited.stdout) as WakeShape; } catch { raw = null; }
          if (!raw || !Array.isArray(raw.fired) || !Array.isArray(raw.messages)) {
            await restAfterFailure("wait");
            continue;
          }
          if (raw.fired.includes("closed")) return;
          const mine = raw.messages.filter((message) => (toldAlone.get(message.content.trim()) ?? seat.name) === seat.name && !(team && isStaffing(message.content)));
          if (mine.length < raw.messages.length) {
            // What the runner said to another seat alone.
            raw = { ...raw, messages: mine };
            if (mine.length === 0 && !raw.fired.some((label) => label.startsWith("after "))) {
              if (raw.wake_id) await exec(seat, ["sharednet", "ack", raw.wake_id, "--json"]);
              continue;
            }
          }
          if (looks.length > 0 && raw.messages.length === 0 && raw.fired.some((label) => label.startsWith("after "))) {
            if (!board!.stands(seat.name) && quiet()) {
              wake = raw;
              stalled = true;
              break;
            }
            if (raw.wake_id) await exec(seat, ["sharednet", "ack", raw.wake_id, "--json"]);
            continue;
          }
          let concerns = boardView ? (message: WakeShape["messages"][number]) => boardView.concerns(seat.name, message) : undefined;
          if (ownRouting) {
            const mine = new Set<number>();
            for (const message of raw.messages) if (records.some(({ name }) => name === message.sender?.name) && ((await ownRouting.wakes(message))?.includes(seat.name) ?? true)) mine.add(message.sequence);
            concerns = (message) => mine.has(message.sequence);
          }
          wake = reachable(routeWake(raw, seat, records, messageRouting, concerns), seat, records, modules.topology);
          if (boardActsAreState) wake = withoutTaskActs(wake);
          if (rests(seat.name)) {
            const named = wake.messages.filter((message) => mentions(message.content, { memberId: seat.member_id ?? "", name: seat.name }));
            heldFrom ??= raw.from;
            heldSaid += raw.messages.length - named.length;
            if (boardView) passed.push(...wake.messages.filter((message) => !named.includes(message) && !isTaskMessage(message.content)), ...unreached(raw, wake));
            await appendFile(join(input.out, "routing.ndjson"), `${JSON.stringify({ at: dependencies.now().toISOString(), seat: seat.name, wake_id: raw.wake_id, from: raw.from, through: raw.through, delivered: named.map((message) => message.sequence), model_wake: named.length > 0, claim_stands: board?.stands(seat.name) ?? false })}\n`);
            if (named.length > 0) {
              wake = { ...wake, from: heldFrom, messages: named };
              break;
            }
            heldWakes[seat.name] = (heldWakes[seat.name] ?? 0) + 1;
            if (raw.wake_id) await exec(seat, ["sharednet", "ack", raw.wake_id, "--json"]);
            continue;
          }
          const delivered = wake.messages.map(message => message.sequence);
          const rested = restUntil !== null && raw.fired.some(label => label.startsWith("after "));
          const goes = delivered.length > 0 || rested || (messageRouting === "broadcast" && !boardActsAreState && modules.topology.kind === "all");
          // Counted as in a turn before anything awaits: the next seat whose rest ends sees one open item fewer.
          if (goes) boardView?.wakes(seat.name);
          unrouted += raw.messages.length - delivered.length;
          if (boardView) passed.push(...unreached(raw, wake));
          if (messageRouting !== "broadcast" || boardActsAreState || modules.topology.kind !== "all") await appendFile(join(input.out, "routing.ndjson"), `${JSON.stringify({ at: dependencies.now().toISOString(), seat: seat.name, wake_id: raw.wake_id, from: raw.from, through: raw.through, delivered, skipped: raw.messages.filter(m => !delivered.includes(m.sequence)).map(m => m.sequence), model_wake: delivered.length > 0 || rested, ...(rested ? { rested: true } : {}) })}\n`);
          if (goes) break;
          if (raw.wake_id) await exec(seat, ["sharednet", "ack", raw.wake_id, "--json"]);
        }
        if (ended || !wake) return;
        const resting = heldFrom !== null && (board?.stands(seat.name) ?? false) ? [restingNote(heldSaid)] : [];
        const missing = board && imperative !== null && !stalled && !board.stands(seat.name) && board.count * 2 >= board.of ? [missingNote(imperative, board.count, board.of)] : [];
        const context = await wakeContext(seat, wake, passed);
        // The board view's wake starts with the board; the posts handed to the seat follow it.
        const told = [stalled ? stalledNote(imperative!, board!.count, board!.of) : loop === "self" && wake.messages.length === 0 ? restPrompt(wake, unrouted) : wakePrompt(wake, turnPolicy), ...resting, ...missing];
        prompt = (boardView ? [...context, ...told] : [...told, ...context]).join("\n\n");
      }
    };
    const works = (seat: SeatRecord) =>
      seatLoop(seat).catch((error: unknown) => {
        log(`goal: ${seat.name} stopped (${error instanceof Error ? error.message : "error"})\n`);
      }).finally(() => {
        relay?.pass(seat.name);
        upAgain(seat);
        underWay.gone(seat.name);
      });

    // --recruit: what the Room's log says of the team, taken up in the order it was said.
    const teamLog = team ? new RoomLog(join(input.out, "room.ndjson")) : null;
    const noted = (event: Record<string, unknown>) => appendFile(join(input.out, "team.ndjson"), `${JSON.stringify({ at: dependencies.now().toISOString(), ...event })}\n`);
    /** Said for the record, and to one member when it has to do something about it. What fails to be said is only not said. */
    const tellTeam = async (content: string, to?: string) => {
      if (to) toldAlone.set(content, to);
      await client.request("POST", `/rooms/${encodeURIComponent(input.roomId)}/owner-messages`, apiKey, { content, as: "runner" }).catch(() => undefined);
    };
    const bringIn = async (by: SeatRecord, task: string, sequence: number, name: string) => {
      const seat: SeatRecord = { ...newSeat({ name, driver: by.driver, model: by.model }), recruited_by: by.name, task };
      try {
        await seatUp(seat);
      } catch (error) {
        const why = error instanceof Error ? error.message : "error";
        team!.had -= 1;
        await docker(["rm", "--force", containerName(input.roomId, name)]);
        await noted({ event: "not_started", seat: name, by: by.name, sequence, why });
        log(`goal: ${name}, asked for by ${by.name}, did not start: ${why}\n`);
        return ended ? undefined : tellTeam(`@${by.name} nobody could be brought in for your message #${sequence}: the machine did not start another agent. Do it yourself, or ask again later.`, by.name);
      }
      if (ended) return;
      seat.joined_at = dependencies.now().toISOString();
      underWay.joins(name);
      records.push(seat);
      team!.joined(name, by.name, task);
      seats.push(works(seat));
      await noted({ event: "joined", seat: name, by: by.name, sequence, member_id: seat.member_id });
      log(`goal: ${name} (${seat.member_id}) joined, brought in by ${by.name}\n`);
      await tellTeam(`${TEAM_MARK} ${name} has joined, for ${by.name}'s message #${sequence}. ${team!.left} more can be brought in.`);
    };
    const takeStaffing = async () => {
      for (const line of (await teamLog?.read()) ?? []) {
        const asked = line.sequence > input.goalSequence ? staffingOf(line.content) : null;
        const by = asked && records.find((seat) => seat.member_id !== null && seat.member_id === line.sender_instance_id);
        if (!asked || !by || ended) continue;
        const refuse = async (why: string, said: string) => {
          await noted({ event: "refused", act: asked.act, by: by.name, sequence: line.sequence, why });
          await tellTeam(`@${by.name} ${said}`, by.name);
        };
        if (asked.act === "retire") {
          if (team!.hasLeft(by.name)) continue;
          const here = () => records.filter((seat) => !team!.hasLeft(seat.name)).length;
          // Somebody on the way in may still fail to start, and then nobody would be left: the last one here goes once they have come.
          if (here() <= 1) await Promise.all(hiring);
          if (ended) return;
          if (here() <= 1) await refuse("last", "you are the last member and cannot leave. If the goal is met, say so; if not, carry on.");
          else {
            team!.leaves(by.name, asked.text);
            await noted({ event: "leaves", seat: by.name, sequence: line.sequence });
            // The Room's log may bring its message only when its turn is over and it waits: nothing would end that wait. In a turn, it leaves at the turn's end.
            if (!busy.has(by.name)) await departs(by);
          }
        } else if (!asked.text) await refuse("no_task", `nobody was brought in: write after ${RECRUIT_MARK} what the new agent is to do.`);
        else if (team!.left <= 0) await refuse("full", `nobody was brought in for your message #${line.sequence}: the team has had its ${team!.most} members. Do it yourself, or name a teammate who is free.`);
        else {
          team!.had += 1;
          const name = nextName(by.driver, [...plan.agents.map((agent) => agent.name)]);
          // Known by name before it is started, to whatever stops the run: Ctrl-C removes the containers of `plan.agents`.
          plan.agents.push({ name, driver: by.driver, model: by.model });
          containers.push(containerName(input.roomId, name));
          const coming = bringIn(by, asked.text, line.sequence, name).catch((error: unknown) => log(`goal: ${name} could not be brought in (${error instanceof Error ? error.message : "error"})\n`)).finally(() => hiring.delete(coming));
          hiring.add(coming);
        }
      }
    };
    let staffing = Promise.resolve();
    /** One at a time, so that a message is taken up once. */
    const staff = () => (staffing = staffing.then(takeStaffing).catch((error: unknown) => log(`goal: the team's changes were not read (${error instanceof Error ? error.message : "error"})\n`)));
    const staffLoop = async () => {
      while (team && !ended) {
        await staff();
        if (!ended) await sleep(STAFF_EVERY_MS);
      }
    };
    const seats = records.map(works);
    const recruiting = staffLoop();
    const committing = ownWorkspaces?.mergeOn === "commit" ? mergeCommits() : null;
    const probing = probeLoop().catch((error: unknown) => {
      log(`goal: the probe stopped (${error instanceof Error ? error.message : "error"})\n`);
    });
    // --activity-view=runner: the whole table, rewritten every minute while the Goal runs, for any seat to read.
    // --activity-view=board: the board as data and as text every few seconds.
    const tableLoop = async () => {
      let written = "";
      while (view && live && !ended) {
        await follow();
        if (boardView) {
          const { at: _at, ...state } = boardView.json();
          // Written whole and then renamed into place: a seat's `sharednet` never reads half a board.
          if (JSON.stringify(state) !== written) {
            written = JSON.stringify(state);
            for (const [name, text] of [["board.json", JSON.stringify(boardView.json())], ["board.md", boardView.table()]] as const) {
              await writeFile(join(live, `${name}.tmp`), text);
              await rename(join(live, `${name}.tmp`), join(live, name));
            }
          }
        } else await writeFile(join(live, "activity.md"), view.table());
        const every = boardView ? BOARD_VIEW_EVERY_MS : RUNNER_VIEW_EVERY_MS;
        for (let waited = 0; waited < every && !ended; waited += 5_000) await sleep(Math.min(5_000, every - waited));
      }
    };
    const tabling = tableLoop().catch((error: unknown) => {
      log(`goal: the runner's table stopped (${error instanceof Error ? error.message : "error"})\n`);
    });

    const watching = goalWatch(
      client,
      memberToken,
      apiKey,
      // Under mentions-only an unaddressed line wakes nobody, so a failing check is said to the seat that claimed.
      {
        roomId: input.roomId, workspace: plan.workspace, out: input.out, checkEveryMs: input.checkEveryMs, quietChecks: input.quietChecks,
        ...(messageRouting === "mentions-only" || messageRouting === "board" ? { feedbackToClaimant: true } : {}),
        // Every seat that joined has to stand by the claim; a seat that never joined cannot say it.
        ...(saidBy === "all" ? { claimsByAll: records.flatMap((seat) => (seat.member_id ? [seat.member_id] : [])) } : {}),
        ...(board ? { standing: { board, quiet } } : {}),
      },
      {
        now: dependencies.now,
        ...(dependencies.sleep ? { sleep: dependencies.sleep } : {}),
        ...(seatWorkspaces && dependencies.signal ? { signal: dependencies.signal } : {}),
        ...(seatWorkspaces ? { workOut: () => underWay.out() } : {}),
        stderr: log,
        // A check runs in its own container, on the shared workspace: what one Agent installed for itself does not count.
        check: async (command) => {
          const result = await onTeamsWork(command);
          return { exitCode: result.code, output: `${result.stdout}${result.stderr}` };
        },
        spend,
      },
    );
    // With copies of their own, what the seats have done is kept also when the watch ends without the goal's end: the person has
    // stopped the run, or the service is gone.
    let broken: { error: unknown } | null = null;
    const watched = seatWorkspaces
      ? await Promise.race([watching, stoppedBy(dependencies.signal)]).catch((error: unknown) => {
          broken = { error };
          watching.catch(() => undefined);
          return null;
        })
      : await watching;
    ended = true;
    slots.open();
    /** The run was stopped, during the watch or since: no check is waited for any more, and what one has not passed is not merged. */
    const stopped = () => broken !== null || (seatWorkspaces !== null && dependencies.signal?.aborted === true);
    const stopChecks = async () => {
      if (!stopped()) return;
      seatWorkspaces!.halt();
      await stopRunning(checkMark);
    };
    /** Stops what still runs of the checks and probes with this mark, wherever they run. */
    const stopRunning = async (mark: string) => {
      for (const container of ownWorkspaces ? [checks, gitsContainer] : [checks]) await exec(null, ["sh", "-c", stopMarked(mark)], { container });
    };
    /** Waits for work that a check may hold up. */
    let waited = 0;
    const finishing = async <T>(work: Promise<T>): Promise<T> => {
      // An error it ends with while the checks are being stopped is taken up below; until then it is not nobody's, which would end the program.
      work.catch(() => undefined);
      for (let done = !seatWorkspaces; !done; ) {
        await stopChecks();
        done = await Promise.race([work.then(() => true), sleep(1_000).then(() => false)]);
        if (!done && (waited += 1) === FINISHING_NOTED_S && !stopped()) log(`goal: the goal has ended; what the last turns did is still being merged${ownWorkspaces?.mergeCheck || ownWorkspaces?.handInCheck ? " and checked" : ""}. Ctrl-C ends that, and keeps what each agent has done\n`);
      }
      return work;
    };
    await stopChecks();
    if (seatWorkspaces) await stopRunning(probeMark);
    // Stopping the containers ends every turn and every wait still running; with copies of their own, that of the runner's git stays for the last merges.
    // Nobody comes any more; whoever was on the way in is waited for, so that nothing is started behind the clean-up.
    await recruiting;
    await staffing;
    await Promise.all(hiring);
    const seatsOnly = records.map((seat) => containerName(input.roomId, seat.name));
    await docker(["stop", "--time", broken ? "1" : "5", ...(seatWorkspaces ? seatsOnly : containers)]);
    await finishing(Promise.all(seats));
    await finishing(probing);
    await tabling;
    await finishing(Promise.resolve(committing));
    if (seatWorkspaces) {
      const why = (error: unknown) => (error instanceof Error ? error.message : "error");
      const last = (of: readonly SeatRecord[], merge: (seat: SeatRecord) => Promise<Merge>) => finishing(Promise.all(of.map((seat) =>
        merge(seat).then((one) => merged(seat, one, false)).catch((error: unknown) => {
          didNotGoIn(seat.name, seat.turns, error);
          log(`goal: ${seat.name}'s last turn was not merged (${why(error)})\n`);
        }))));
      await finishing(Promise.all(merging));
      await seatWorkspaces.unlock(records.map((seat) => seat.name));
      if (broken) await last(records, (seat) => seatWorkspaces.keep(seat.name, seat.turns));
      else {
        // A last turn that ended by itself is merged like any other. Then those that the end cut short, or that broke off: half done, so only
        // with a merge check to say which may go in. Then each seat's last state is kept as refs/seats/<seat>, and the hand-in check is run.
        await last(records.filter((seat) => !cutShort.has(seat.name)), (seat) => seatWorkspaces.give(seat.name, seat.turns));
        await last(records.filter((seat) => cutShort.has(seat.name)), (seat) => ownWorkspaces?.mergeCheck ? seatWorkspaces.give(seat.name, seat.turns, true) : seatWorkspaces.keep(seat.name, seat.turns));
      }
      const names = records.map((seat) => seat.name);
      const unsaved = await finishing(seatWorkspaces.finish(names));
      if (ownWorkspaces?.handInCheck && !broken) {
        await finishing(seatWorkspaces.handIn(ownWorkspaces.handInCheck)).then(async (merges) => {
          for (const merge of merges) await merged(null, merge, false);
          const undone = merges.filter((merge) => merge.outcome === "undone").map(({ seat, turn }) => ({ seat, turn }));
          outcome.hand_in = merges.some((merge) => merge.outcome === "never_passed") ? "never_passed" : merges.some((merge) => merge.outcome === "refused") ? "not_run" : undone.length ? "undone" : "passed";
          if (undone.length) outcome.undone = undone;
          if (outcome.hand_in === "never_passed") log(`goal: \`${ownWorkspaces.handInCheck}\` fails on the workspace as the run ended, and as it started, so no turn was undone for it\n`);
          else if (undone.length) log(`goal: \`${ownWorkspaces.handInCheck}\` failed on the workspace as the run ended, so ${undone.length === 1 ? "a turn was" : "turns were"} taken out again until it passed: ${[...new Set(undone.map(({ seat, turn }) => `${seat}'s turn ${turn}`))].join(", ")}. As the run ended, the workspace is refs/sharednet/ended\n`);
        }).catch((error: unknown) => {
          outcome.hand_in = "not_run";
          log(`goal: the hand-in check was not carried through (${why(error)})\n`);
        });
      }
      for (const note of await finishing(seatWorkspaces.notes())) log(`goal: ${note}\n`);
      for (const { turn, seat, dropped } of tookOut.values()) log(`goal: ${seat}'s turn ${turn} took out of its own copy what had gone into the workspace before (its turn${dropped!.length > 1 ? "s" : ""} ${dropped!.join(", ")}). That is still in the workspace\n`);
      for (const { name, turns } of records) {
        const files = await finishing(seatWorkspaces.left(name)).catch(() => [] as string[]);
        const more = seatWorkspaces.notKept.get(name);
        if (!files.length && !more) continue;
        const last = lastMerge.get(name), kept = `refs/seats/${runName}/${name}`, came = outcome.undone?.some(({ seat }) => seat === name) ? "undone" : last?.outcome ?? "cut";
        outcome.not_in.push({ seat: name, turn: last?.turn ?? turns, outcome: came, files: [...new Set([...files, ...more ?? []])], kept, ...(more ? { copy: join(seatsDir, name, "upper") } : {}) });
        if (!files.length) continue;
        const after = "it was written after its last turn had gone in";
        const said: Partial<Record<MergeOutcome, string>> = { merged: after, nothing: after, undone: "it was taken out again", cut: cutShort.get(name) ?? "it was not merged", conflict: "its last turn conflicts with what others did", unresolved: "a conflict in its copy is not settled", check_failed: "the merge check fails on its last turn", refused: "its last turn could not go in" };
        log(`goal: not in the workspace: what ${name} changed in ${files.slice(0, 6).join(", ")}${files.length > 6 ? ` and ${files.length - 6} more` : ""} (${said[came]}). It is kept: git diff HEAD...${kept}\n`);
      }
      layersMayGo = unsaved.length === 0;
      if (!layersMayGo) log(`goal: not all the seats did is in the workspace's repository, so their copies stay in ${seatsDir} (what a seat changed is in <seat>/upper):\n${unsaved.map((one) => `  ${one}\n`).join("")}`);
      else if (stopped()) log(`goal: the workspace has what was merged, and each agent's last state is in its repository: refs/seats/${runName}/<agent>\n`);
      const ignored = layersMayGo ? await Promise.all(names.map(async (name) => ({ name, paths: await seatWorkspaces.ignored(name).catch(() => [] as string[]) }))) : [];
      await docker(["exec", "--user", "root", "--workdir", MAIN_DIR, gitsContainer, "sh", "-c", GIVE_BACK, "sh", user]);
      const owner = await stat(input.out);
      await docker(["stop", "--time", stopped() ? "1" : "5", checks, gitsContainer]);
      await keepIgnored(ignored, owner);
    }
    if (broken || !watched) throw (broken as { error: unknown } | null)?.error;

    // Each Agent's own trace is its home: Codex keeps sessions in ~/.codex, Claude Code in ~/.claude, Gemini in ~/.gemini.
    for (const seat of records) {
      const target = join(input.out, "agents", seat.name, "home");
      await mkdir(dirname(target), { recursive: true });
      await rm(target, { recursive: true, force: true });
      const copied = await docker(["cp", `${containerName(input.roomId, seat.name)}:${CONTAINER_HOMES}/${seat.name}`, target]);
      if (copied.code !== 0) log(`goal: ${seat.name}'s home could not be copied out: ${copied.stderr.trim()}\n`);
      await scrubHome(target);
      // The record's numbers come from the session's own file when there is one: it saw every turn, a cut one included.
      if (seat.driver === "codex" && seat.session_id) {
        const usage = await sessionFileUsage(join(target, ".codex", "sessions"), seat.session_id);
        if (usage) account(seat, usage, true);
      }
    }
    // An isolated run's gateway saw every request that left a container: its log is part of the record.
    // Its own logs only: the image's access.log and error.log are links to the console, read with `docker logs`.
    if (isolated) {
      const target = join(input.out, "gateway");
      await rm(target, { recursive: true, force: true });
      await mkdir(target, { recursive: true });
      const logs = ["sharednet", ...(plan.codexAuth !== null ? ["openai"] : []), ...(plan.claudeAuth !== null ? ["anthropic"] : [])];
      for (const name of logs) {
        const copied = await docker(["cp", `${names.gateway}:/var/log/nginx/${name}.log`, join(target, `${name}.log`)]);
        if (copied.code !== 0) log(`goal: the gateway's ${name} log could not be copied out: ${copied.stderr.trim()}\n`);
      }
      const printed = await docker(["logs", names.gateway]);
      await writeFile(join(target, "nginx.log"), `${printed.stdout}${printed.stderr}`);
    }
    const episodePath = join(input.out, "episode.json");
    const episode = JSON.parse(await readFile(episodePath, "utf8")) as Record<string, unknown>;
    const adHocProfile = {
      command: "goal run",
      room_type: input.roomType ?? "board",
      delivery: "runner-owned-turn-loop",
      initial_wake: "all-seats",
      mention_gate: mentionGate,
      task_gate: taskGate,
      message_routing: messageRouting,
    };
    const profile = input.harnessMode?.profile ?? adHocProfile;
    await writeFile(
      episodePath,
      `${JSON.stringify(
        {
          ...episode,
          image: plan.image,
          agent_user: user,
          isolated,
          ...(isolated ? { addresses } : {}),
          web_search: input.webSearch ?? "live",
          ...(input.disallowedTools?.length ? { disallowed_tools: input.disallowedTools } : {}),
          // Where the Codex seats' model was: a run's numbers are read with the model and its provider.
          // Recorded when the run names an API: a Codex login's own endpoint is Codex's business, not the run's.
          ...(plan.codexApi ? { model_api: `${api.origin}${api.path}` } : {}),
          ...(plan.codexAuth !== null ? {
            reasoning_effort: input.codexModel?.reasoningEffort ?? null,
            context_window: input.codexModel?.contextWindow ?? null,
            compact_at: input.codexModel?.compactAt ?? null,
          } : {}),
          turn_limit_s: turnLimitSeconds,
          // Only a run that holds its turns, or whose seats are its owner's own, says so.
          ...(input.activeTurns === undefined ? {} : { active_turns: input.activeTurns }),
          ...(input.claudeEffort === undefined ? {} : { claude_effort: input.claudeEffort }),
          ...(typeof input.inviteToken === "string" ? {} : { seats: "own" }),
          turn_policy: turnPolicy,
          // Only a run whose seats loop on their own says so: an ordinary run's record is what it was.
          ...(loop === "self" ? { loop, rest_s: Math.round(restMs / 1000) } : {}),
          ...(saidBy === "all" ? { said_by: saidBy } : {}),
          ...(apart(input.firstTurn) ? { first_turn: input.firstTurn } : {}),
          ...(board ? { claims, held_wakes: heldWakes } : {}),
          mention_gate: input.mentionGate ?? false,
          task_gate: input.taskGate ?? false,
          message_routing: messageRouting,
          modules: describeModules(modules),
          harness: {
            mode: input.harnessMode?.name ?? null,
            spec_sha256: input.harnessMode?.specSha256 ?? null,
            resolved_profile: {
              ...profile,
              web_search: input.webSearch ?? "live",
              turn_limit_s: turnLimitSeconds,
              turn_policy: turnPolicy,
              // Explicit inputs a named mode leaves open, written down when the run sets them.
              ...(plan.codexApi ? { model_api: `${api.origin}${api.path}` } : {}),
              ...(input.codexModel?.reasoningEffort === undefined ? {} : { reasoning_effort: input.codexModel.reasoningEffort }),
              ...(input.codexModel?.contextWindow === undefined ? {} : { context_window: input.codexModel.contextWindow }),
              ...(input.codexModel?.compactAt === undefined ? {} : { compact_at: input.codexModel.compactAt }),
              ...(isolated ? { isolated: true } : {}),
              ...(user === AGENT_USER ? {} : { agent_user: user }),
              until: input.until,
            },
            client_commit: codeProvenance.clientCommit,
            runner_commit: codeProvenance.runnerCommit,
            source_worktree_dirty: codeProvenance.sourceWorktreeDirty,
            package_version: codeProvenance.packageVersion,
            package_manifest_sha256: codeProvenance.packageManifestSha256,
            entry_sha256: codeProvenance.entrySha256,
            code_tree_sha256: codeProvenance.codeTreeSha256,
            image: plan.image,
            models: records.map((seat) => ({ seat: seat.name, driver: seat.driver, model: seat.model })),
            goal_sha256: sha256(input.goal),
            opening_prompt_sha256: Object.fromEntries(records.map((seat) => [seat.name, openingPromptHashes[seat.name] ?? null])),
          },
          agents: records,
          totals: { ...(episode.totals as object), tokens: spend(), cached_tokens: records.reduce((sum, seat) => sum + seat.usage.cached, 0) },
          // Only a run that was asked to resume a swarm says so: which seats were taken up again, and why the others were not.
          ...(resumeRecord ? { resume: resumeRecord } : {}),
          ...(seatWorkspaces ? { workspaces: outcome } : {}),
        },
        null,
        2,
      )}\n`,
    );
    return { ...watched, agents: records, tokens: spend(), ...(resumeRecord ? { resume: resumeRecord } : {}), ...(seatWorkspaces ? { workspaces: outcome } : {}) };
  } finally {
    ended = true;
    slots.open();
    await Promise.all(hiring);
    await docker(["rm", "--force", ...containers]);
    if (isolated) {
      await docker(["rm", "--force", names.gateway]);
      await docker(["network", "rm", names.network]);
    }
    if (seatWorkspaces) {
      await docker(["volume", "rm", "--force", ...copyVolumes(input.roomId, records, modules.workspaces!.kind)]);
      // The layers hold the seats' files and overlay's own: removed as root. A run that broke off while its seats worked keeps them.
      if (layersMayGo) {
        await docker(["run", "--rm", "--user", "root", "--volume", `${seatsDir}:${SEATS_DIR}`, plan.image, "sh", "-c", `find ${SEATS_DIR} -mindepth 1 -maxdepth 1 -exec rm -rf {} +`]);
        await rm(seatsDir, { recursive: true, force: true }).catch(() => undefined);
      } else if ((await readFile(join(seatsDir, ".room"), "utf8").catch(() => "")).startsWith(`${input.roomId}\n`)) {
        // They stay, and nobody works on them any more.
        await writeFile(join(seatsDir, ".room"), `${input.roomId}\n${ENDED}\n`).catch(() => undefined);
      }
    }
  }
}

/** Rejects with the signal's reason when it is given; never settles otherwise. */
function stoppedBy(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_, reject) => {
    if (signal?.aborted) reject(signal.reason);
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/** The usage in a Codex home's session file for one session, read after the run. */
async function sessionFileUsage(sessions: string, sessionId: string): Promise<Usage | null> {
  const files = await readdir(sessions, { recursive: true }).catch(() => [] as string[]);
  const file = files.find((name) => name.endsWith(`${sessionId}.jsonl`));
  return file ? codexSessionUsage(await readFile(join(sessions, file), "utf8")) : null;
}

/** A record is made to be handed on: the seat's token and the harness's sign-in leave it. */
export async function scrubHome(home: string): Promise<void> {
  for (const secret of [".config/sharednet", ".codex/auth.json", ".claude/.credentials.json", ...GEMINI_SECRETS]) {
    await rm(join(home, secret), { recursive: true, force: true });
  }
}
