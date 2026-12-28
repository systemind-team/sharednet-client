import { randomBytes } from "node:crypto";
import { unlink } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";

import { ApiClient } from "./api-client.ts";
import { localError } from "./errors.ts";
import type { DockerRunner } from "./goal-run.ts";
import { filesOf, openLocalStore } from "./local-store.ts";
import { createSharedNetDevServer } from "./server/dev-server.ts";
import { CLI_VERSION, storedSessionFromStart, type InstanceStartPayload } from "./session.ts";
import { ensureSecureDirectory, getStoragePaths, localServerDataFile, localServerEnvFile, writeLocalServerEnv, type StoredSession } from "./storage.ts";

type Environment = Record<string, string | undefined>;

export interface LocalServerOptions {
  /** 127.0.0.1 keeps the server to this machine; 0.0.0.0 also lets `goal run` containers reach it. */
  host: "127.0.0.1" | "0.0.0.0";
  /** 0 picks a free port. */
  port: number;
  /** The file that keeps the server's data. Left out, it is the one beside the env file, or none on a free port, whose number would not be found again. */
  db?: string;
  /** Nothing is kept: the Rooms end with the process. */
  memory: boolean;
  json: boolean;
}

export interface LocalServerDependencies {
  env: Environment;
  stdout: (value: string) => void;
  stderr: (value: string) => void;
  /** Stops the server when aborted; without it, SIGINT or SIGTERM does. */
  signal?: AbortSignal;
}

export const DEFAULT_LOCAL_PORT = 3001;

export function parseLocalHost(value: string | undefined): LocalServerOptions["host"] {
  if (value === undefined || value === "127.0.0.1") return "127.0.0.1";
  if (value === "0.0.0.0") return "0.0.0.0";
  // The CLI speaks plain HTTP only to 127.0.0.1, so any other address would serve no SharedNet client.
  throw localError("invalid_option", "--host is 127.0.0.1 (this machine) or 0.0.0.0 (also containers and the network).");
}

export function parseLocalPort(value: string | undefined): number {
  if (value === undefined) return DEFAULT_LOCAL_PORT;
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(port) || port > 65_535) {
    throw localError("invalid_option", "--port is an integer from 0 to 65535 (0 picks a free port).");
  }
  return port;
}

function stopped(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal) {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
      return;
    }
    const stop = () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
}

export interface LocalServer {
  baseUrl: string;
  apiKey: string;
  port: number;
  /** Saves and closes. The data is safe as soon as it is called, for a process that exits right after. */
  close(): Promise<void>;
}

/** One local server on each of these addresses of this machine, all with the same port, its data in `db` or in memory alone. */
export async function startLocalServer(options: { hosts: readonly string[]; port: number; db: string | null; stderr: (value: string) => void }): Promise<LocalServer> {
  const apiKey = `snk_${randomBytes(32).toString("base64url")}`;
  const store = openLocalStore(options.db, apiKey);
  const saved = () => store.save().catch((error: unknown) => {
    options.stderr(`local: ${options.db} could not be written (${error instanceof Error ? error.message : "error"}); the request was answered with an error\n`);
    throw error;
  });
  let servers: Array<ReturnType<typeof createSharedNetDevServer>> = [];
  const stop = () => Promise.all(servers.map((server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
    // A `wait` holds its request open; end those too instead of waiting them out.
    server.closeAllConnections();
  })));
  const listen = async (): Promise<number> => {
    let port = options.port;
    for (const host of options.hosts) {
      const server = createSharedNetDevServer(store.repository, {}, saved);
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, host, resolve));
      servers.push(server);
      port = (server.address() as AddressInfo).port;
    }
    return port;
  };
  try {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const port = await listen();
        return { baseUrl: `http://127.0.0.1:${port}`, apiKey, port, close: async () => {
          const stopped = stop();
          store.close();
          await stopped;
        } };
      } catch (error) {
        await stop();
        servers = [];
        if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
        if (options.port !== 0) throw localError("local_port_in_use", `Port ${options.port} is in use. Choose another with --port, or 0 for a free one.`);
        // A port that is free on the first address may be taken on the next: another is tried.
        if (attempt === 20) throw error;
      }
    }
  } catch (error) {
    store.close();
    throw error;
  }
}

/**
 * `sharednet local`: the SharedNet API on this machine, for one account whose key is made fresh on
 * every start. The key goes to an owner-only env file, never to the terminal.
 */
export async function runLocalServer(
  options: LocalServerOptions,
  dependencies: LocalServerDependencies,
): Promise<{ stopped: true; base_url: string }> {
  const paths = getStoragePaths(dependencies.env);
  const db = options.memory ? null : options.db ?? (options.port === 0 ? null : localServerDataFile(paths, options.port));
  if (db !== null && options.db === undefined) await ensureSecureDirectory(dirname(db));
  const { baseUrl, apiKey, port, close } = await startLocalServer({ hosts: [options.host], port: options.port, db, stderr: dependencies.stderr });
  const envFile = localServerEnvFile(paths, port);
  try {
    await writeLocalServerEnv(
      envFile,
      `# SharedNet local server (pid ${process.pid}); removed when it stops.\n` +
        `export SHAREDNET_BASE_URL=${baseUrl}\n` +
        `export SHAREDNET_API_KEY=${apiKey}\n`,
    );
  } catch (error) {
    await close();
    throw error;
  }

  if (options.json) {
    dependencies.stdout(`${JSON.stringify({ base_url: baseUrl, env_file: envFile, storage: db === null ? "memory" : "sqlite", ...(db === null ? {} : { db }), host: options.host })}\n`);
  } else {
    dependencies.stderr(
      `SharedNet local server on ${baseUrl}${db === null ? ", in memory: its Rooms end when this process stops." : `. Its Rooms are kept in ${db} and are there again at the next start.`}\n` +
        `Address and key: ${envFile} (owner-only).\n\n` +
        `In another shell:\n` +
        `  source ${envFile}\n` +
        `  sharednet session start --new\n` +
        `  sharednet room create --name 'My team'\n` +
        `  sharednet room invite <rom_…>\n\n` +
        `Give each agent the join command that \`room invite\` prints; it already names this server.\n` +
        `Ctrl-C stops the server.\n`,
    );
  }

  await stopped(dependencies.signal);
  await unlink(envFile).catch(() => undefined);
  await close();
  return { stopped: true, base_url: baseUrl };
}

/**
 * Where the server of a `goal run --local` listens. The runner is on this machine; the containers come through
 * `host.docker.internal`. On a Linux host that is the address of Docker's own bridge, which is no address of
 * this machine on its network. Docker Desktop has the bridge in a virtual machine of its own and leads the name to
 * 127.0.0.1 here.
 */
export async function containerHosts(docker: DockerRunner, own = Object.values(networkInterfaces()).flatMap((list) => list ?? []).map(({ address }) => address)): Promise<string[]> {
  const { stdout } = await docker(["network", "inspect", "bridge", "--format", "{{range .IPAM.Config}}{{.Gateway}} {{end}}"]);
  return ["127.0.0.1", ...stdout.split(/\s+/u).filter((address) => address !== "127.0.0.1" && own.includes(address))];
}

const shellWord = (word: string) => (/^[\w@%+=:,./-]+$/u.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

/** The server that a `goal run --local` has to itself, from just before its Room is opened until the run has ended. */
export class LocalRun {
  /** Beside the run records, in the workspace. */
  readonly db: string;
  /** The run's Room, once there is one: what is said at the end names it. */
  roomId: string | null = null;
  private server: LocalServer | null = null;
  private readonly stderr: (value: string) => void;

  constructor(workspace: string, stderr: (value: string) => void) {
    this.db = join(workspace, "runs", "sharednet.db");
    this.stderr = stderr;
  }

  /** The run's own files in the workspace, no part of the team's work. */
  get files(): string[] {
    return filesOf(this.db);
  }

  async start(docker: DockerRunner): Promise<LocalServer> {
    this.server = await startLocalServer({ hosts: await containerHosts(docker), port: 0, db: this.db, stderr: this.stderr });
    this.stderr(`goal: no account is used: this run has its own SharedNet server on this machine, and what is said is kept in ${this.db}\n`);
    return this.server;
  }

  /** The runner's own session with the server. It ends with the run, so nothing of it is saved among this machine's sessions. */
  async asRunner<T>(fetch: typeof globalThis.fetch, run: (client: ApiClient, session: StoredSession) => Promise<T>): Promise<T> {
    const { baseUrl, apiKey } = this.server!;
    const client = new ApiClient(baseUrl, fetch);
    const started = await client.request<InstanceStartPayload>("POST", "/instances", apiKey, { runtime_kind: "custom", cli_version: CLI_VERSION });
    return run(client, storedSessionFromStart(baseUrl, null, started));
  }

  /** Closes the server and says how to read the messages again; a second call does nothing. All but the wait for its sockets is done at once. */
  async end(): Promise<void> {
    const { server } = this;
    if (server === null) return;
    this.server = null;
    // The run is over and its result stands, whatever becomes of the last write.
    const closed = server.close().catch((error: unknown) => this.stderr(`goal: ${this.db} could not be closed in order (${error instanceof Error ? error.message : "error"})\n`));
    if (this.roomId !== null) {
      this.stderr(
        `goal: read the messages again with\n  sqlite3 ${shellWord(this.db)} "SELECT sequence, sender, content FROM messages WHERE room = '${this.roomId}'"\n` +
          `goal: for the next goal in the same Room, add --room ${this.roomId} to goal run --local\n`,
      );
    }
    await closed;
  }
}
