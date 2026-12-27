// @vitest-environment node

import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "./cli.ts";
import { getStoragePaths, writeSession } from "./storage.ts";

const BASE = "http://127.0.0.1:3001";
const ROOM = "rom_Synthetic01";
const AT = "2026-12-26T12:00:00.000Z";
const LATER = "2099-01-01T00:00:00.000Z";

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const instance = (id: string) => ({ id, principal_id: "p_synthetic", agent_id: null, runtime_kind: "custom", cli_version: "0.1.18", status: "online", started_at: AT, lease_expires_at: LATER, token_expires_at: LATER, ended_at: null, revoked_at: null });

/**
 * `goal run` on a machine with these sessions saved, against a service that still knows `known`. Docker takes
 * everything but the join, so the run stops once its Room, its goal and its invite exist.
 */
async function goalRun(saved: string[], { known = saved, lease = LATER, argv = [], env = {} }: { known?: string[]; lease?: string; argv?: string[]; env?: Record<string, string> } = {}) {
  const root = await mkdtemp(join(tmpdir(), "sharednet-runner-session-"));
  cleanup.push(root);
  await writeFile(join(root, "package.json"), "{}");
  await writeFile(join(root, "TASK.md"), "Do it.");
  const machine = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), SHAREDNET_BASE_URL: BASE, SHAREDNET_API_KEY: "snk_synthetic", GEMINI_API_KEY: "synthetic", ...env };
  const paths = getStoragePaths(machine);
  for (const id of saved) {
    await writeSession(paths, { schema_version: 1, base_url: BASE, principal_id: "p_synthetic", agent_id: null, instance_id: id, local_instance_key: null, instance_token: `sni_${id}`, created_at: AT, lease_expires_at: lease, expires_at: null });
  }
  const sent: Array<{ path: string; as: string; body: any }> = [];
  const stderr: string[] = [];
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  await runCli(["goal", "run", "TASK.md", "--agent", "gemini", "--until", "after: 1h", "--out", "record", ...argv], {
    cwd: root,
    cliEntry: join(root, "main.js"),
    env: machine,
    docker: async (args) => ({ code: args.includes("join") ? 1 : 0, stdout: "", stderr: "" }),
    fetch: (async (url: string | URL, init: RequestInit = {}) => {
      const path = new URL(String(url)).pathname.replace(/^\/api\/v1/, "");
      const as = new Headers(init.headers).get("authorization")!.replace(/^Bearer /, "");
      sent.push({ path, as, body: init.body ? JSON.parse(String(init.body)) : null });
      if (path === "/instances") return answer(201, { instance: instance("i_own00001"), token: "sni_i_own00001", heartbeat_after_seconds: 30 });
      const seat = as.replace(/^sni_/, "");
      if (as.startsWith("sni_") && ![...known, "i_own00001"].includes(seat)) return answer(401, { error: { code: "invalid_credentials", message: "The credential is not valid." } });
      if (path.endsWith("/heartbeat")) return answer(200, { instance: instance(seat), heartbeat_after_seconds: 30 });
      if (path.endsWith("/invites")) return answer(200, { token: "rit_synthetic" });
      return answer(200, { room: { id: ROOM, state: "open", goal: { until: ["after 1h"], ended_by: null, started_at: AT } }, message: { id: "msg_goal000001", sequence: 1 } });
    }) as unknown as typeof globalThis.fetch,
    stdout: () => undefined,
    stderr: (line) => stderr.push(line),
  });
  return {
    stderr: stderr.join(""),
    registered: sent.filter(({ path }) => path === "/instances").map(({ body }) => body),
    /** Whose session made the Room, which is the session the run speaks under. */
    runner: sent.find(({ path }) => path === "/rooms")?.as ?? null,
    saved: (await readdir(paths.sessionsDir)).map((file) => file.replace(/\.json$/, "")).sort(),
  };
}

describe("the session a goal run works under", () => {
  it("is its own on a machine that has only signed in", async () => {
    const run = await goalRun([]);
    expect(run.registered).toHaveLength(1);
    expect(run.registered[0]).toMatchObject({ runtime_kind: "custom" });
    // A new one each time it is needed, never this chat's.
    expect(run.registered[0]).not.toHaveProperty("local_instance_key");
    expect(run.runner).toBe("sni_i_own00001");
    expect(run.stderr).toContain("this run has its own, i_own00001");
    expect(run.saved).toEqual(["i_own00001"]);
  });

  it("is its own where several are saved and none is named, and leaves those as they are", async () => {
    const run = await goalRun(["i_chat00001", "i_chat00002"]);
    expect(run.registered).toHaveLength(1);
    expect(run.runner).toBe("sni_i_own00001");
    expect(run.saved).toEqual(["i_chat00001", "i_chat00002", "i_own00001"]);
  });

  it("is the only one saved, as before", async () => {
    for (const lease of [LATER, AT]) {
      const run = await goalRun(["i_chat00001"], { lease });
      expect(run.registered).toEqual([]);
      expect(run.runner).toBe("sni_i_chat00001");
      expect(run.stderr).not.toContain("no session was named");
      expect(run.saved).toEqual(["i_chat00001"]);
    }
  });

  it("is its own when the service has forgotten the only one saved, as after a restart of sharednet local", async () => {
    const run = await goalRun(["i_chat00001"], { known: [], lease: AT });
    expect(run.registered).toHaveLength(1);
    expect(run.runner).toBe("sni_i_own00001");
    expect(run.saved).toEqual(["i_own00001"]);
  });

  it("is the one that is named, and a name nobody saved is refused, not replaced", async () => {
    for (const named of [{ argv: ["--session", "i_chat00002"] }, { env: { SHAREDNET_SESSION: "i_chat00002" } }]) {
      const run = await goalRun(["i_chat00001", "i_chat00002"], named);
      expect(run.registered).toEqual([]);
      expect(run.runner).toBe("sni_i_chat00002");
    }
    const unknown = await goalRun(["i_chat00001"], { argv: ["--session", "i_nobody0001"] });
    expect(unknown.registered).toEqual([]);
    expect(unknown.runner).toBeNull();
    expect(unknown.stderr).toContain("session_not_found");
  });
});
