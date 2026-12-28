import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { localError } from "./errors.ts";
import { MemorySharedNetRepository } from "./server/memory-repository.ts";

/**
 * The local server's data in one SQLite file. The server works in memory, as it always has; this keeps a copy of that
 * memory on disk, and reads it back at the next start. A save writes the rows that have changed since the last one,
 * in one transaction. Messages are only ever added, so a post costs the same in a short Room and in a long one.
 */

/** The one account of a local server. */
const ACCOUNT = "local";
/** Raised when the tables below change; a file from a newer version is refused, not guessed at. */
const SCHEMA_VERSION = 1;
/** "SNET", in the file's own header: how a SharedNet file is told from any other SQLite file. */
const APPLICATION_ID = 0x534e4554;
const SCHEMA = `
  CREATE TABLE records (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, UNIQUE (kind, key));
  CREATE TABLE lines (kind TEXT NOT NULL, room TEXT NOT NULL, n INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY (kind, room, n));
  CREATE TABLE files (key TEXT PRIMARY KEY, bytes BLOB NOT NULL);
  CREATE VIEW rooms AS
    SELECT json_extract(value, '$.id') AS room, json_extract(value, '$.name') AS name, json_extract(value, '$.state') AS state,
      json_extract(value, '$.created_at') AS created, json_extract(value, '$.nextSequence') - 1 AS messages
    FROM records WHERE kind = 'rooms' ORDER BY id;
  CREATE VIEW messages AS
    SELECT line.room AS room, json_extract(line.value, '$.sequence') AS sequence, json_extract(line.value, '$.created_at') AS time,
      coalesce(json_extract(seat.value, '$.display_name'), CASE json_extract(seat.value, '$.runtime_kind') WHEN 'human' THEN 'owner' END, json_extract(line.value, '$.sender_instance_id')) AS sender,
      json_extract(line.value, '$.content') AS content
    FROM lines AS line LEFT JOIN records AS seat ON seat.kind = 'instances' AND seat.key = json_quote(json_extract(line.value, '$.sender_instance_id'))
    WHERE line.kind = 'messages' ORDER BY line.room, line.n;
  PRAGMA application_id = ${APPLICATION_ID};
  PRAGMA user_version = ${SCHEMA_VERSION};
`;

export interface LocalStore {
  repository: MemorySharedNetRepository;
  /** Resolves when everything that has happened so far is on disk. */
  save(): Promise<void>;
  /** Saves and lets go of the file. Done when it returns: a process may exit right after it. */
  close(): void;
}

/** The files SQLite and the lock keep beside the data while a server runs. */
export const filesOf = (file: string): string[] => ["", "-wal", "-shm", ".lock"].map((end) => `${file}${end}`);

/** Node's own SQLite. Node 22 says on stderr that it is experimental, which is nothing the person at the terminal can act on. */
function openDatabase(path: string): DatabaseSync {
  const { emitWarning } = process;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (!String(warning).includes("SQLite")) Reflect.apply(emitWarning, process, [warning, ...rest]);
  }) as typeof process.emitWarning;
  try {
    return new (process.getBuiltinModule("node:sqlite").DatabaseSync)(path);
  } finally {
    process.emitWarning = emitWarning;
  }
}

/** Made here, so that it is its owner's alone from the start; SQLite gives the files beside it the same mode. */
function createPrivately(path: string): void {
  // An existing file is not opened: closing it again would drop the locks this process may hold on it.
  if (!existsSync(path)) closeSync(openSync(path, "a", 0o600));
}

/**
 * One server per file: each works from its own memory, so two would overwrite each other. The lock is SQLite's own, on
 * a file beside the data, because the data itself stays open to readers. The system lets go of it however a process ends.
 */
function lockFor(file: string): DatabaseSync {
  createPrivately(`${file}.lock`);
  const lock = openDatabase(`${file}.lock`);
  try {
    lock.exec("PRAGMA journal_mode = OFF; BEGIN EXCLUSIVE");
    return lock;
  } catch {
    lock.close();
    throw localError("local_data_in_use", `${file} is in use by another SharedNet server on this machine. Stop that server or wait until its run has ended, or keep this one's data in another file.`);
  }
}

function openData(file: string): { db: DatabaseSync; isNew: boolean } {
  createPrivately(file);
  const db = openDatabase(file);
  try {
    const number = (sql: string) => Number(Object.values(db.prepare(sql).get()!)[0]);
    const isNew = number("SELECT count(*) FROM sqlite_schema") === 0;
    if (!isNew && number("PRAGMA application_id") !== APPLICATION_ID) throw localError("local_data_unreadable", `${file} is a database of something else, not SharedNet's; it was not changed.`);
    if (!isNew && number("PRAGMA user_version") !== SCHEMA_VERSION) throw localError("local_data_unreadable", `${file} was written by another version of sharednet; it was not changed. Update sharednet, or use another file.`);
    chmodSync(file, 0o600);
    // WAL, so that somebody may read the file while the server writes it; FULL, so that a commit has reached the disk.
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;");
    if (isNew) db.exec(`BEGIN; ${SCHEMA} COMMIT;`);
    return { db, isNew };
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 26) throw localError("local_data_unreadable", `${file} is not a SQLite file; it was not changed.`);
    throw error;
  }
}

/** The keys set in a map or taken out of it since they were last cleared: for a map too long to go through at every save. */
function touchedIn(map: Map<string, unknown>): Set<string> {
  const touched = new Set<string>();
  const { set, delete: remove } = map;
  map.set = (key, value) => (touched.add(key), set.call(map, key, value));
  map.delete = (key) => (touched.add(key), remove.call(map, key));
  return touched;
}

/**
 * What of a record is compared. Every request renews its seat's presence; that alone is not worth a write, or each read
 * would be one. It is written with the seat's next change, and when the server stops.
 */
function comparable(kind: string, value: unknown, json: string): string {
  return kind === "instances" ? JSON.stringify({ ...(value as object), last_seen_at: null, lease_expires_at: null }) : json;
}

/** The store of a local server whose account has this key: kept in the file, or in memory alone when there is none. */
export function openLocalStore(file: string | null, apiKey: string): LocalStore {
  const repository = new MemorySharedNetRepository({ accounts: [{ authUserId: ACCOUNT, apiKey }] });
  if (file === null) return { repository, save: async () => undefined, close: () => undefined };

  mkdirSync(dirname(file), { recursive: true });
  const lock = lockFor(file);
  let opened: ReturnType<typeof openData>;
  try {
    opened = openData(file);
  } catch (error) {
    lock.close();
    throw error;
  }
  const { db, isNew } = opened;
  const tables = repository.tables();
  const records = tables.records as unknown as Record<string, Map<string, unknown> | Set<string>>;
  const lines = tables.lines as unknown as Record<string, Map<string, unknown[]>>;
  const idempotency = tables.once.idempotency as Map<string, unknown>;
  const artifactBytes = tables.once.artifactBytes as Map<string, Uint8Array>;
  /** What the file holds: each record as it was last compared, and how many lines of each Room. */
  const saved = new Map(Object.keys(records).map((kind) => [kind, new Map<string, string>()]));
  const written = new Map(Object.keys(lines).map((kind) => [kind, new Map<string, number>()]));

  if (!isNew) {
    const { apiKeysByDigest, principalsByAccount, rooms } = tables.records;
    const [fresh] = apiKeysByDigest.keys();
    for (const table of Object.values(records)) table.clear();
    // In the order they were first written: a Map's order is what some answers list by.
    for (const row of db.prepare("SELECT kind, key, value FROM records ORDER BY id").iterate() as Iterable<{ kind: string; key: string; value: string }>) {
      const key = JSON.parse(row.key) as string, value = JSON.parse(row.value) as unknown;
      if (row.kind === "idempotency") {
        idempotency.set(key, value);
        continue;
      }
      const table = records[row.kind]!;
      if (table instanceof Set) table.add(key);
      else table.set(key, value);
      saved.get(row.kind)!.set(key, comparable(row.kind, value, row.value));
    }
    for (const room of rooms.keys()) tables.lines.messages.set(room, []);
    for (const row of db.prepare("SELECT kind, room, value FROM lines ORDER BY kind, room, n").iterate() as Iterable<{ kind: string; room: string; value: string }>) {
      const table = lines[row.kind]!;
      if (!table.has(row.room)) table.set(row.room, []);
      written.get(row.kind)!.set(row.room, table.get(row.room)!.push(JSON.parse(row.value)));
    }
    for (const row of db.prepare("SELECT key, bytes FROM files").iterate() as Iterable<{ key: string; bytes: Uint8Array }>) artifactBytes.set(row.key, row.bytes);
    // The same account under this start's key. The key's record keeps its id, because the seats that the account opened
    // name it as the key that let them in; the earlier key itself stops working.
    const account = principalsByAccount.get(ACCOUNT);
    const [earlier, record] = [...apiKeysByDigest].find(([, key]) => key.principalId === account && key.seatClientId === undefined)!;
    apiKeysByDigest.delete(earlier);
    apiKeysByDigest.set(fresh!, { ...record, digest: fresh! });
  }
  const touchedRequests = touchedIn(idempotency), touchedFiles = touchedIn(artifactBytes);

  const setRecord = db.prepare("INSERT INTO records (kind, key, value) VALUES (?, ?, ?) ON CONFLICT (kind, key) DO UPDATE SET value = excluded.value");
  const dropRecord = db.prepare("DELETE FROM records WHERE kind = ? AND key = ?");
  const addLine = db.prepare("INSERT INTO lines (kind, room, n, value) VALUES (?, ?, ?, ?)");
  const setFile = db.prepare("INSERT INTO files (key, bytes) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET bytes = excluded.bytes");
  const dropFile = db.prepare("DELETE FROM files WHERE key = ?");

  /** Everything that differs from the file, in one transaction. What the file holds is noted only after the commit, so a save that failed is made up for by the next. */
  const write = (presence: boolean) => {
    const changes: Array<() => unknown> = [], notes: Array<() => unknown> = [];
    for (const [kind, table] of Object.entries(records)) {
      const had = saved.get(kind)!;
      let present = 0;
      for (const [key, entry] of table.entries()) {
        const value = table instanceof Set ? true : entry;
        const json = JSON.stringify(value), now = comparable(kind, value, json), before = had.get(key);
        if (before !== undefined) present += 1;
        if (before === now && !(presence && kind === "instances")) continue;
        changes.push(() => setRecord.run(kind, JSON.stringify(key), json));
        notes.push(() => had.set(key, now));
      }
      if (present === had.size) continue;
      for (const key of had.keys()) {
        if (table.has(key)) continue;
        changes.push(() => dropRecord.run(kind, JSON.stringify(key)));
        notes.push(() => had.delete(key));
      }
    }
    for (const [kind, table] of Object.entries(lines)) {
      const had = written.get(kind)!;
      for (const [room, all] of table) {
        const from = had.get(room) ?? 0;
        if (all.length === from) continue;
        for (let n = from; n < all.length; n += 1) changes.push(() => addLine.run(kind, room, n, JSON.stringify(all[n])));
        notes.push(() => had.set(room, all.length));
      }
    }
    for (const key of touchedRequests) changes.push(() => (idempotency.has(key) ? setRecord.run("idempotency", JSON.stringify(key), JSON.stringify(idempotency.get(key))) : dropRecord.run("idempotency", JSON.stringify(key))));
    for (const key of touchedFiles) changes.push(() => (artifactBytes.has(key) ? setFile.run(key, artifactBytes.get(key)!) : dropFile.run(key)));
    if (changes.length === 0) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const change of changes) change();
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
    for (const note of notes) note();
    touchedRequests.clear();
    touchedFiles.clear();
  };

  let next: Promise<void> | null = null, closed = false;
  try {
    write(false);
  } catch (error) {
    db.close();
    lock.close();
    throw error;
  }
  return {
    repository,
    // One write for all the requests of this moment. It waits for the event loop's next turn: by then each of them is
    // done, as the store awaits nothing from outside, so no half of one is ever on disk.
    save: () => next ??= new Promise((resolve, reject) => {
      setImmediate(() => {
        next = null;
        try {
          if (!closed) write(false);
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    }),
    close: () => {
      if (closed) return;
      closed = true;
      try {
        write(true);
      } finally {
        db.close();
        lock.close();
      }
    },
  };
}
