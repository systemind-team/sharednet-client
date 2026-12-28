// @vitest-environment node

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { startLocalServer, type LocalServer } from "./local.ts";
import { openLocalStore } from "./local-store.ts";
import { MemorySharedNetRepository } from "./server/memory-repository.ts";

/** The local server's data in its SQLite file: what is still there after a stop, a kill and a failed write, and what a post costs. */

const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const undo of cleanup.splice(0).reverse()) await undo(); });

async function temporary(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sharednet-store-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function serve(db: string | null, stderr: (line: string) => void = () => undefined): Promise<LocalServer> {
  const server = await startLocalServer({ hosts: ["127.0.0.1"], port: 0, db, stderr });
  cleanup.push(() => server.close().catch(() => undefined));
  return server;
}

/** One request; `answer` holds the body, whatever the status is. */
async function ask(server: Pick<LocalServer, "baseUrl">, method: string, path: string, token: string, body?: unknown): Promise<{ status: number; answer: any }> {
  const keyed = method === "POST" && /\/(rooms|join|messages)$/u.test(path);
  const response = await fetch(`${server.baseUrl}/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...(keyed && !token.startsWith("rit_") ? { "idempotency-key": crypto.randomUUID() } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, answer: await response.json() };
}
const ok = async (...args: Parameters<typeof ask>) => {
  const { status, answer } = await ask(...args);
  if (status >= 300) throw new Error(`${args[1]} ${args[2]} answered ${status}: ${JSON.stringify(answer)}`);
  return answer;
};

/** A Room of the server's account, the account's own seat in it, and a guest that came in by an invite. */
async function team(server: LocalServer) {
  const owner = (await ok(server, "POST", "/instances", server.apiKey, { runtime_kind: "custom", cli_version: "0" })).token as string;
  const room = (await ok(server, "POST", "/rooms", owner, { name: "Kept" })).room.id as string;
  const invite = (await ok(server, "POST", `/rooms/${room}/invites`, owner)).token as string;
  const guest = (await ok(server, "POST", `/rooms/${room}/join`, invite, { name: "guest" })).member_token as string;
  return { owner, room, invite, guest };
}
const contents = async (server: Pick<LocalServer, "baseUrl">, room: string, token: string) => (await ok(server, "GET", `/rooms/${room}/messages?after=0&limit=100`, token)).items.map((message: { content: string }) => message.content);
const rows = (file: string, sql: string) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(sql).all().map((row) => ({ ...row })); } finally { db.close(); }
};

describe("the local server's SQLite file", () => {
  it("knows of every collection the store has", () => {
    const store = new MemorySharedNetRepository();
    const { records, once, lines } = store.tables();
    const kept = Object.keys({ ...records, ...once, ...lines });
    const collections = Object.entries(store).filter(([, value]) => value instanceof Map || value instanceof Set || Array.isArray(value)).map(([name]) => name);
    // What is under way belongs to the process, and the contact principals come from its environment.
    expect(collections.sort()).toEqual([...kept, "idempotencyInFlight", "mentionActions", "contactPrincipals"].sort());
  });

  it("has everything again after a restart: Rooms, seats, invites, the goal, timers and what each seat has handled", async () => {
    const file = join(await temporary(), "data", "team.db");
    const first = await serve(file);
    const { owner, room, invite, guest } = await team(first);
    await ok(first, "POST", `/rooms/${room}/goal`, first.apiKey, { content: "Make it pass.", until: ["said DONE", "count 40"] });
    await ok(first, "POST", `/rooms/${room}/messages`, guest, { content: "hello, it's “quoted”\n🙂" });
    await ok(first, "POST", `/rooms/${room}/ack`, guest, { through: 1 });
    await ok(first, "POST", `/rooms/${room}/timers`, guest, { when: "after 1s", say: "time is up" });
    const before = { room: await ok(first, "GET", `/rooms/${room}`, guest), subscription: await ok(first, "GET", `/rooms/${room}/subscription`, guest) };
    await first.close();
    // Closed in order, it is one file.
    expect([existsSync(file), existsSync(`${file}-wal`), existsSync(`${file}-shm`)]).toEqual([true, false, false]);

    const second = await serve(file);
    const still = (view: any) => ({ goal: view.room.goal, members: view.memberships.map((member: any) => [member.member_id, member.name, member.state]) });
    const after = await ok(second, "GET", `/rooms/${room}`, guest);
    expect(still(after)).toEqual(still(before.room));
    expect(after.room.goal).toMatchObject({ until: ["said DONE", "count 40"], ended_by: null });
    expect(await ok(second, "GET", `/rooms/${room}/subscription`, guest)).toEqual(before.subscription);
    expect(before.subscription.subscription.acked_through).toBe(1);
    // The account's own seat goes on under the token it had, though the account's key is a new one.
    expect((await ok(second, "GET", "/rooms", owner)).items.map(({ id }: { id: string }) => id)).toEqual([room]);
    expect(second.apiKey).not.toBe(first.apiKey);
    expect((await ask(second, "POST", "/instances", first.apiKey, { runtime_kind: "custom", cli_version: "0" })).status).toBe(401);
    expect((await ok(second, "POST", `/rooms/${room}/owner-messages`, second.apiKey, { content: "I am still the owner", as: "owner" })).message.sequence).toBe(3);
    // The invite still lets a new seat in.
    expect((await ok(second, "POST", `/rooms/${room}/join`, invite, { name: "late" })).membership.name).toBe("late");
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(await contents(second, room, guest)).toEqual(["Make it pass.", "hello, it's “quoted”\n🙂", "I am still the owner", "time is up"]);
    await second.close();

    // And once more: what the second start read and wrote is what the third finds.
    const third = await serve(file);
    expect(await contents(third, room, guest)).toHaveLength(4);
    expect((await ok(third, "GET", `/rooms/${room}/timers`, guest)).items).toEqual([]);
  });

  it("answers a request that is sent again after a restart as it did the first time", async () => {
    const file = join(await temporary(), "team.db");
    const first = await serve(file);
    const { owner, room } = await team(first);
    const send = async (server: LocalServer) => {
      const response = await fetch(`${server.baseUrl}/api/v1/rooms/${room}/messages`, { method: "POST", headers: { authorization: `Bearer ${owner}`, "content-type": "application/json", "idempotency-key": "5a0f3d1e-6f0c-4d3a-9a41-0e6f1b7f2c11" }, body: JSON.stringify({ content: "once" }) });
      return (await response.json()).message.id as string;
    };
    const id = await send(first);
    await first.close();
    const second = await serve(file);
    expect(await send(second)).toBe(id);
    expect(await contents(second, room, owner)).toEqual(["once"]);
  });

  it("holds a file somebody handed to the Room, and forgets one that was taken away", async () => {
    const file = join(await temporary(), "team.db");
    const { repository, save, close } = openLocalStore(file, "snk_first");
    const auth = (await repository.authenticateApiKey("snk_first"))!;
    const upload = async (bytes: number[]) => (await repository.uploadArtifact(auth, { filename: "a.bin", content_type: "application/octet-stream", bytes: new Uint8Array(bytes), room_id: null })).artifact.id;
    const [kept, gone] = [await upload([0, 1, 255]), await upload([7])];
    await save();
    await repository.deleteArtifact(auth, gone);
    close();
    const again = openLocalStore(file, "snk_second");
    cleanup.push(() => again.close());
    const account = (await again.repository.authenticateApiKey("snk_second"))!;
    expect([...(await again.repository.readArtifact(account, kept)).bytes]).toEqual([0, 1, 255]);
    expect((await again.repository.listArtifacts(account, { room_id: null, before: null, limit: 10 })).items.map(({ id }) => id)).toEqual([kept]);
    expect(rows(file, "SELECT key FROM files")).toEqual([{ key: kept }]);
  });

  it("loses nothing it has acknowledged when the process is killed", async () => {
    const root = await temporary();
    const file = join(root, "team.db");
    let seat: { owner: string; room: string } | null = null;
    const told: string[] = [];
    let complaints = "";
    for (const round of [1, 2, 3]) {
      const child = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./main.ts", import.meta.url)), "local", "--port", "0", "--db", file, "--json"], { env: { PATH: process.env.PATH, HOME: root }, stdio: ["ignore", "pipe", "pipe"] });
      child.stderr.on("data", (data) => void (complaints += String(data)));
      cleanup.push(() => child.kill("SIGKILL"));
      const exited = new Promise((resolve) => child.once("exit", resolve));
      const info = JSON.parse(await new Promise<string>((resolve) => child.stdout.once("data", (data) => resolve(String(data)))));
      expect(info).toMatchObject({ storage: "sqlite", db: file });
      const server = { baseUrl: info.base_url as string, apiKey: /API_KEY=(\S+)/u.exec(await readFile(info.env_file, "utf8"))![1]! };
      seat ??= await team(server as LocalServer);
      // Several at once, and the kill comes with the answer to one of them: the others may or may not be there.
      await new Promise<void>((resolve) => {
        for (let n = 1; n <= 12; n += 1) {
          const content = `round ${round}, ${n}`;
          ok(server, "POST", `/rooms/${seat!.room}/messages`, seat!.owner, { content }).then(() => {
            told.push(content);
            if (n === 4 * round - 1) { child.kill("SIGKILL"); resolve(); }
          }, () => undefined);
        }
      });
      await exited;
      const kept = rows(file, "SELECT content FROM messages").map(({ content }) => content);
      for (const content of told) expect(kept).toContain(content);
    }
    const server = await serve(file);
    const kept = await contents(server, seat!.room, seat!.owner);
    for (const content of told) expect(kept.filter((one: string) => one === content)).toHaveLength(1);
    // Nor does Node's word that its SQLite is experimental reach the terminal.
    expect(complaints).toBe("");
  }, 60_000);

  it("is one server's at a time, and free again when that one stops", async () => {
    const file = join(await temporary(), "team.db");
    const first = await serve(file);
    await expect(serve(file)).rejects.toMatchObject({ code: "local_data_in_use", message: expect.stringContaining(`${file} is in use by another SharedNet server on this machine.`) });
    // The refusal left the first server's lock alone.
    await expect(serve(file)).rejects.toMatchObject({ code: "local_data_in_use" });
    const { room, guest } = await team(first);
    await first.close();
    expect(await contents(await serve(file), room, guest)).toEqual([]);
  });

  it("takes as long for a post in a Room of 20,000 messages as in a new one", async () => {
    const file = join(await temporary(), "team.db");
    const { repository, close } = openLocalStore(file, "snk_long");
    const principal = (await repository.authenticateApiKey("snk_long"))!;
    const seat = (await repository.authenticateInstance((await repository.startInstance(principal, { runtime_kind: "custom", cli_version: "0" })).token))!;
    const { room } = await repository.createRoom(seat, { name: "Long" });
    for (let n = 1; n <= 20_000; n += 1) {
      await repository.executeIdempotent({ principalId: seat.principalId, credentialClass: "instance", actorId: seat.actorId, operationId: "postMessage", key: String(n) }, "0", async () => ({ status: 201, body: JSON.stringify(await repository.postMessage(seat, room.id, { content: `message ${n} `.repeat(20) })) }));
    }
    close();
    const server = await serve(file);
    const { owner, room: short } = await team(server);
    const long = await repository.getRoom(seat, room.id);
    await ok(server, "POST", `/rooms/${long.room.id}/join`, owner);
    const time = async (id: string) => {
      const times: number[] = [];
      for (let n = 0; n < 40; n += 1) {
        const start = performance.now();
        await ok(server, "POST", `/rooms/${id}/messages`, owner, { content: "one more" });
        times.push(performance.now() - start);
      }
      return times.sort((a, b) => a - b)[20]!;
    };
    await time(short);
    const [inShort, inLong] = [await time(short), await time(long.room.id)];
    // About 4 ms each, most of it the disk's. Writing 20,000 lines again would take some hundred.
    expect(inLong, `${inShort.toFixed(1)} ms in a new Room`).toBeLessThan(3 * inShort + 20);
    expect(rows(file, `SELECT count(*) AS n FROM messages WHERE room = '${room.id}'`)).toEqual([{ n: 20_040 }]);
  }, 60_000);

  it("reads as two tables, also while the server runs, and is its owner's alone", async () => {
    const file = join(await temporary(), "team.db");
    const server = await serve(file);
    const { room, guest } = await team(server);
    await ok(server, "POST", `/rooms/${room}/goal`, server.apiKey, { content: "Do it.", until: ["said DONE", "after 1h"] });
    await ok(server, "POST", `/rooms/${room}/messages`, guest, { content: "DONE" });
    expect(rows(file, "SELECT room, name, state, messages FROM rooms")).toEqual([{ room, name: "Kept", state: "open", messages: 2 }]);
    expect(rows(file, "SELECT room, sequence, sender, content FROM messages")).toEqual([
      { room, sequence: 1, sender: "owner", content: "Do it." },
      { room, sequence: 2, sender: "guest", content: "DONE" },
    ]);
    expect(rows(file, "SELECT time FROM messages")[0]!.time).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/u);
    for (const end of ["", "-wal", "-shm", ".lock"]) expect([end, (await stat(`${file}${end}`)).mode & 0o777]).toEqual([end, 0o600]);
    // No token, invite or key is in it as it is, only its digest.
    const all = JSON.stringify([rows(file, "SELECT * FROM records"), rows(file, "SELECT * FROM lines")]);
    expect(all).not.toMatch(/(sni|snk|rit)_/u);
  });

  it("writes nothing for a request that only reads", async () => {
    const file = join(await temporary(), "team.db");
    const server = await serve(file);
    const { room, guest } = await team(server);
    const reader = new DatabaseSync(file, { readOnly: true });
    cleanup.push(() => reader.close());
    const version = () => Object.values(reader.prepare("PRAGMA data_version").get()!)[0];
    const before = version();
    await contents(server, room, guest);
    await ok(server, "GET", `/rooms/${room}`, guest);
    expect(version()).toBe(before);
    await ok(server, "POST", `/rooms/${room}/messages`, guest, { content: "now" });
    expect(version()).not.toBe(before);
  });

  it("does not acknowledge what it could not write, and makes up for it with the next request", async () => {
    const file = join(await temporary(), "team.db");
    const said: string[] = [];
    const server = await serve(file, (line) => said.push(line));
    const { room, guest } = await team(server);
    const other = new DatabaseSync(file);
    cleanup.push(() => other.close());
    other.exec("DROP VIEW messages; ALTER TABLE lines RENAME TO away");
    expect((await ask(server, "POST", `/rooms/${room}/messages`, guest, { content: "one" })).status).toBe(500);
    expect(said.join("")).toContain(`${file} could not be written`);
    other.exec("ALTER TABLE away RENAME TO lines");
    await ok(server, "POST", `/rooms/${room}/messages`, guest, { content: "two" });
    expect(rows(file, "SELECT json_extract(value, '$.content') AS content FROM lines").map(({ content }) => content)).toEqual(["one", "two"]);
  });

  it("leaves a file alone that is not its own, or is from a newer version", async () => {
    const root = await temporary();
    const [text, foreign, newer] = [join(root, "notes.txt"), join(root, "foreign.db"), join(root, "newer.db")];
    await writeFile(text, "not a database, but longer than the header of one, which is a hundred bytes: ".repeat(4));
    const other = new DatabaseSync(foreign);
    other.exec("CREATE TABLE mine (x)");
    other.close();
    openLocalStore(newer, "snk_a").close();
    const later = new DatabaseSync(newer);
    later.exec("PRAGMA user_version = 2");
    later.close();
    for (const [file, says] of [[text, "is not a SQLite file"], [foreign, "is a database of something else"], [newer, "was written by another version of sharednet"]] as const) {
      await chmod(file, 0o644);
      const before = await readFile(file);
      expect(() => openLocalStore(file, "snk_b")).toThrow(says);
      expect((await readFile(file)).equals(before)).toBe(true);
      expect((await stat(file)).mode & 0o777).toBe(0o644);
    }
  });
});
