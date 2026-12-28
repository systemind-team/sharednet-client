// @vitest-environment node

import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "./cli.ts";
import type { DockerRunner } from "./goal-run.ts";
import { containerHosts, startLocalServer } from "./local.ts";

/**
 * `goal run --local`: whole runs with a fake Docker, and nothing else faked. The run's own server is the real one, and
 * each seat's `sharednet join`, `wait` and `say` is this CLI, asking that server over HTTP.
 */

const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
const rows = (file: string, sql: string) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(sql).all().map((row) => ({ ...row })); } finally { db.close(); }
};

/** A machine that is signed in to a service of its own, and a folder to work in. */
async function machine() {
  const root = await mkdtemp(join(tmpdir(), "sharednet-goal-local-"));
  cleanup.push(root);
  const work = join(root, "work"), config = join(root, "config", "sharednet"), sessions = join(root, "state", "sharednet", "sessions");
  for (const folder of [work, config, sessions]) await mkdir(folder, { recursive: true, mode: 0o700 });
  await writeFile(join(root, "package.json"), "{}");
  await writeFile(join(work, "TASK.md"), "Do it.");
  // A login that would be refused if it were read: the test fails if --local looks at it.
  await writeFile(join(config, "credentials.json"), "synthetic, and no JSON", { mode: 0o600 });
  await writeFile(join(sessions, "i_saved00001.json"), "synthetic, and no JSON", { mode: 0o600 });
  const own = async () => Object.fromEntries(await Promise.all([config, sessions].map(async (folder) => [folder, await Promise.all((await readdir(folder)).map(async (name) => [name, await readFile(join(folder, name), "utf8")]))])));
  return { root, work, own, env: { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), SHAREDNET_BASE_URL: "http://127.0.0.1:1", SHAREDNET_API_KEY: "snk_not-this-one", SHAREDNET_SESSION: "i_saved00001", GEMINI_API_KEY: "synthetic" } };
}

type Seat = { seat: string; n: number; prompt: string; cli: (...argv: string[]) => Promise<string> };

/** `goal run TASK.md --local` with two seats. `turn` is what a seat does in its turn, with the CLI in its container. */
async function goalRun({ root, work, env }: Awaited<ReturnType<typeof machine>>, turn: (seat: Seat) => Promise<unknown>, extra: string[] = []) {
  const calls: string[][] = [], sent: string[] = [], stderr: string[] = [], stdout: string[] = [], turns = new Map<string, number>();
  let over = false, stop!: () => void;
  const stopped = new Promise<void>((resolve) => { stop = resolve; });
  // A CLI whose container has been stopped asks for nothing more.
  const inContainer = ((url: string, init?: RequestInit) => (over ? new Promise(() => undefined) : fetch(url, init))) as typeof fetch;
  const docker: DockerRunner = async (args, options = {}) => {
    calls.push([...args]);
    const answer = (out = "", code = 0) => ({ code, stdout: out, stderr: "" });
    if (args[0] === "stop") { over = true; stop(); }
    if (args[0] === "network") return answer("172.31.255.1 \n");
    const at = args.findIndex((arg) => arg.startsWith("sharednet-goal-"));
    const seat = /-(gemini-\d)$/u.exec(args[at] ?? "")?.[1], command = args.slice(at + 1);
    if (args[0] !== "exec" || !seat) return answer();
    const inside: Record<string, string> = { ...options.env };
    args.slice(0, at).forEach((arg, index) => { if (args[index - 1] === "-e" && arg.includes("=")) inside[arg.slice(0, arg.indexOf("="))] = arg.slice(arg.indexOf("=") + 1); });
    const cli = async (argv: string[]) => {
      const said: string[] = [], told: string[] = [];
      const code = await runCli(argv, { env: { ...inside, HOME: join(root, "containers", seat), SHAREDNET_WAKE: "off" }, fetch: inContainer, cwd: root, stdout: (line) => void said.push(line), stderr: (line) => void told.push(line) });
      return { code, stdout: said.join(""), stderr: told.join("") };
    };
    if (command[0] === "sharednet") return Promise.race([cli(command.slice(1)), stopped.then(() => answer("", 137))]);
    if (command.includes("gemini")) {
      const n = (turns.get(seat) ?? 0) + 1;
      turns.set(seat, n);
      await turn({ seat, n, prompt: options.input ?? "", cli: async (...argv) => (await cli([...argv, "--json"])).stdout });
      for (const line of [{ type: "init", session_id: "00000000-1234-4234-8234-123456789abc" }, { type: "result", status: "success", stats: { total_tokens: 16, input_tokens: 3, input: 1, cached: 2 } }]) options.onLine?.(JSON.stringify(line));
    }
    return answer();
  };
  const code = await runCli(["goal", "run", "TASK.md", "--local", "--agent", "gemini", "--agent", "gemini", "--until", "said: DONE", "--until", "after: 5m", ...extra], {
    cwd: work, env, docker, cliEntry: join(root, "main.js"),
    fetch: ((url: string | URL, init?: RequestInit) => { sent.push(new URL(String(url)).host); return fetch(url, init); }) as typeof fetch,
    stdout: (line) => void stdout.push(line), stderr: (line) => void stderr.push(line),
  });
  return { code, calls, sent: [...new Set(sent)], stderr: stderr.join(""), stdout: stdout.join(""), turns };
}

describe("goal run --local", () => {
  it("runs a goal with no account on a server of its own, keeps what was said beside the record, and takes the Room's next goal", async () => {
    const own = await machine(), db = join(own.work, "runs", "sharednet.db"), before = await own.own();
    let during: unknown[] = [];
    const first = await goalRun(own, async ({ seat, n, cli }) => {
      if (seat === "gemini-1" && n === 1) await cli("say", "I take the tests, @gemini-2 the rest");
      if (seat === "gemini-2" && n === 2) {
        // Somebody may look while the run goes on.
        during = rows(db, "SELECT sender, content FROM messages");
        await cli("say", "DONE");
      }
    });
    expect(first.code, first.stderr).toBe(0);
    const room = JSON.parse(first.stdout).room_id as string;
    const said = [{ sequence: 1, sender: "owner", content: "Do it." }, { sequence: 2, sender: "gemini-1", content: "I take the tests, @gemini-2 the rest" }];
    expect(during).toEqual(said.map(({ sender, content }) => ({ sender, content })));
    expect(rows(db, "SELECT sequence, sender, content FROM messages")).toEqual([...said, { sequence: 3, sender: "gemini-2", content: "DONE" }]);
    expect(rows(db, "SELECT room, name, state FROM rooms")).toEqual([{ room, name: "work", state: "closed" }]);
    // Only its own server was asked, and what this machine had saved is as it was.
    expect(first.sent).toEqual([expect.stringMatching(/^127\.0\.0\.1:\d+$/u)]);
    expect(first.sent).not.toEqual(["127.0.0.1:1"]);
    expect(await own.own()).toEqual(before);
    // Its server ended with it.
    await expect(fetch(`http://${first.sent[0]}/api/v1`)).rejects.toThrow();
    expect(await readdir(join(own.work, "runs"))).toEqual(expect.arrayContaining([room, "sharednet.db"]));
    expect(first.stderr).toContain(`goal: no account is used: this run has its own SharedNet server on this machine, and what is said is kept in ${db}\n`);
    expect(first.stderr.endsWith(
      `goal: read the messages again with\n  sqlite3 ${db} "SELECT sequence, sender, content FROM messages WHERE room = '${room}'"\n` +
      `goal: for the next goal in the same Room, add --room ${room} to goal run --local\n`,
    )).toBe(true);

    // A run that was stopped halfway leaves the Room open and its goal without an end.
    const stopped = await startLocalServer({ hosts: ["127.0.0.1"], port: 0, db, stderr: () => undefined });
    const ask = async (path: string, body?: object) => expect((await fetch(`${stopped.baseUrl}/api/v1/rooms/${room}/${path}`, { method: "POST", headers: { authorization: `Bearer ${stopped.apiKey}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) })).status).toBeLessThan(300);
    await ask("reopen");
    await ask("goal", { content: "Left halfway.", until: ["after 1h"] });
    await stopped.close();

    const second = await goalRun(own, async ({ seat, cli }) => { if (seat === "gemini-1") await cli("say", "DONE"); }, ["--room", room, "--resume-from", join("runs", room)]);
    expect(second.code, second.stderr).toBe(0);
    // Its seats are the members they were, in a Room that holds both goals.
    for (const name of ["gemini-1", "gemini-2"]) expect(second.stderr).toContain(`goal: ${name} takes up its earlier member i_`);
    expect(rows(db, "SELECT sender, content FROM messages").map(({ sender, content }) => `${sender}: ${content}`)).toEqual(["owner: Do it.", "gemini-1: I take the tests, @gemini-2 the rest", "gemini-2: DONE", "owner: Left halfway.", "owner: Do it.", "gemini-1: DONE"]);
    expect(rows(db, "SELECT count(*) AS n FROM rooms")).toEqual([{ n: 1 }]);
  }, 60_000);

  it("isolates its containers from everything but the run's gateway, which asks this machine for SharedNet", async () => {
    const own = await machine();
    await runCli(["goal", "run", "TASK.md", "--local", "--isolate", "--agent", "codex", "--until", "after: 5m"], {
      cwd: own.work, cliEntry: join(own.root, "main.js"), env: { ...own.env, OPENAI_API_KEY: "synthetic" }, stdout: () => undefined, stderr: () => undefined,
      docker: async (args, options = {}) => {
        const gateway = options.env?.GATEWAY_TEMPLATE;
        // Asked the way the gateway would, with this machine's own address for the name it has in a container.
        const upstream = /http:\/\/host\.docker\.internal:(\d+)/u.exec(gateway ?? "")?.[1];
        if (upstream) await writeFile(join(own.root, "answered"), String((await fetch(`http://127.0.0.1:${upstream}/api/v1`)).status));
        return { code: args.includes("join") ? 1 : 0, stdout: "", stderr: "" };
      },
    });
    expect(readFileSync(join(own.root, "answered"), "utf8")).toBe("200");
  });

  it("refuses a folder whose data another run has open, and a session of this machine's, before a container starts", async () => {
    const own = await machine(), db = join(own.work, "runs", "sharednet.db");
    const other = await startLocalServer({ hosts: ["127.0.0.1"], port: 0, db, stderr: () => undefined });
    try {
      const run = await goalRun(own, async () => undefined);
      expect(run.code).not.toBe(0);
      expect(run.stderr).toContain(`local_data_in_use: ${db} is in use by another SharedNet server on this machine.`);
      expect(run.calls.filter((args) => args[0] === "run" && args.includes("--detach"))).toEqual([]);
      expect(run.stderr).not.toContain("read the messages again");
    } finally {
      await other.close();
    }
    const named = await goalRun(own, async () => undefined, ["--session", "i_saved00001"]);
    expect(named.stderr).toContain("a --local run uses none, so leave it out");
    expect(named.calls).toEqual([]);
  });

  it("listens beside 127.0.0.1 only on an address of Docker's bridge that is this machine's", async () => {
    const bridge = (stdout: string, code = 0): DockerRunner => async () => ({ code, stdout, stderr: "" });
    expect(await containerHosts(bridge("172.17.0.1 \n"), ["127.0.0.1", "192.168.1.20", "172.17.0.1"])).toEqual(["127.0.0.1", "172.17.0.1"]);
    // Docker Desktop: the bridge is in its virtual machine.
    expect(await containerHosts(bridge("172.17.0.1 \n"), ["127.0.0.1", "192.168.1.20"])).toEqual(["127.0.0.1"]);
    expect(await containerHosts(bridge("", 1), ["127.0.0.1", "192.168.1.20"])).toEqual(["127.0.0.1"]);
  });
});
