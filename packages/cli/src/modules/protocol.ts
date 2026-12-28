/**
 * Module slot 3, protocol (organisation and management theory): what a message must contain.
 *
 *  - `free` (the default): any text, as before.
 *  - `sbar`: a message that asks something of a named teammate (it names someone with @name,
 *    other than @all) must carry the four parts of an SBAR handoff, the structure hospitals and
 *    the US Navy use so that a request survives a change of hands:
 *      S: situation      what is happening now
 *      B: background     what the reader needs to know to act on it (paths, commits, evidence)
 *      A: assessment     what the sender thinks is going on
 *      R: recommendation what the sender asks the reader to do
 *    `sharednet say` refuses a directed message without them and shows the template. Messages
 *    to nobody or to @all stay free. Each wake then lists what has been asked of the woken seat:
 *    the R: part of every directed message to it.
 *  - a file of your own (`./handoff.py`, see own.ts): asked with the team, it answers {"tell": "the form, for the agents"};
 *    asked about a message, before it is posted, it answers {} or {"refuse": "why, for the agent that wrote it"}. The
 *    agent's own `sharednet say` asks it, so nothing that it refuses is ever in the Room.
 */
import { readFileSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { localError } from "../errors.ts";
import { mentions } from "../triggers.ts";
import { askOwn, findOwn, isOwn, tellOf, wrong, type OwnModule, type Teammate } from "./own.ts";

export type MessageSchema = "free" | "sbar" | OwnSchema;
/** `code`: the file itself, which goes to each seat in its environment, as a seat's container has none of this machine's files. */
export interface OwnSchema extends OwnModule { code: string }
const CODE_LIMIT = 64 * 1024;

export function parseMessageSchema(raw: string | undefined): "free" | "sbar" {
  if (raw === undefined || raw === "free") return "free";
  if (raw === "sbar") return "sbar";
  throw localError("invalid_arguments", "--message-schema is free, sbar, or a file of your own, given by its path, as in ./handoff.py.");
}

const refusalOf = (own: OwnModule, answer: Record<string, unknown>): string | null => {
  if (answer.refuse === undefined || answer.refuse === null || answer.refuse === false) return null;
  if (typeof answer.refuse !== "string" || !answer.refuse.trim()) throw wrong(own, "refuse has to be text: why, and what to write instead.");
  return answer.refuse.trim();
};

/** `--message-schema`: a built-in name, or a file, which is asked what to tell the agents and tried on a message before the Room opens. */
export async function openMessageSchema(raw: string | undefined, team: readonly Teammate[], cwd: string): Promise<MessageSchema> {
  if (!isOwn(raw)) return parseMessageSchema(raw);
  const own = findOwn("--message-schema", raw, cwd), code = readFileSync(own.file);
  if (code.length > CODE_LIMIT) throw wrong(own, "it is longer than 64 KB, and it goes to every agent's container.");
  own.tell = tellOf(own, await askOwn(own, { team }));
  refusalOf(own, await askOwn(own, { team, message: { from: team[0]!.name, text: "Hello." } }));
  return { ...own, code: code.toString("base64") };
}

/** What a seat's own `sharednet say` needs to ask it. */
export const schemaForSeat = (own: OwnSchema, from: string, team: readonly Teammate[]): string =>
  JSON.stringify({ program: own.program, argument: own.argument, code: own.code, from, team: team.map(({ name, model }) => ({ name, model })) });

/** In a seat's container: why the message may not be posted, or null. A file that fails there refuses nothing, and says so. */
export async function refusedByOwn(raw: string, text: string, warn: (line: string) => void): Promise<string | null> {
  const given = JSON.parse(raw) as { program: string; argument: string | null; code: string; from: string; team: Teammate[] };
  const folder = await mkdtemp(join(tmpdir(), "sharednet-schema-"));
  try {
    const file = join(folder, basename(given.program));
    await writeFile(file, Buffer.from(given.code, "base64"));
    await chmod(file, 0o700);
    const own: OwnModule = { flag: "--message-schema", program: given.program, argument: given.argument, file, sha256: "", tell: null };
    return refusalOf(own, await askOwn(own, { team: given.team, message: { from: given.from, text } }));
  } catch (error) {
    warn(`The message was posted without its check: ${error instanceof Error ? error.message : "error"}\n`);
    return null;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

const PARTS = [
  ["S", "situation"],
  ["B", "background"],
  ["A", "assessment"],
  ["R", "recommendation"],
] as const;

const partPattern = (letter: string, word: string) => new RegExp(`(^|[\\n|;]|\\s)(${letter}|${word})\\s*:`, "iu");

/** Whether a message asks something of a named teammate: it names someone other than @all. */
export function isDirected(content: string): boolean {
  for (const match of content.matchAll(/(^|[^\p{L}\p{N}_-])@([\p{L}\p{N}_.-]+)/gu)) {
    if (match[2]!.toLowerCase() !== "all") return true;
  }
  return false;
}

/** The SBAR parts a message lacks, as letters. */
export function sbarMissing(content: string): string[] {
  return PARTS.filter(([letter, word]) => !partPattern(letter, word).test(content)).map(([letter]) => letter);
}

export const SBAR_TEMPLATE = '@<name> S: <what is happening> | B: <what they need to know: paths, commits, evidence> | A: <what you think is going on> | R: <what you ask them to do>';

export function sbarRefusal(missing: readonly string[]): string {
  return `Nothing was posted. A message that names a teammate is a handoff and needs all four SBAR parts; it lacks ${missing.join(", ")}. Write it as: ${SBAR_TEMPLATE}`;
}

export const SBAR_HELP = [
  "A message that names a teammate with @name is a handoff, and must have the four SBAR parts (sharednet say refuses it otherwise):",
  `  ${SBAR_TEMPLATE}`,
  "Messages to nobody or to @all are free text.",
].join("\n");

interface Message { sequence: number; content: string; sender?: { member_id?: string; name?: string | null } }

/** The R: part of a handoff, or the whole message when it has none. */
export function recommendationOf(content: string): string {
  const match = /(?:^|[\n|;]|\s)(?:R|recommendation)\s*:\s*([\s\S]*)$/iu.exec(content);
  const text = (match ? match[1]! : content).replace(/\s+/gu, " ").trim();
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

/** What has been asked of this seat in a wake: one line per directed message to it. */
export function requestsFor(messages: readonly Message[], seat: { name: string; member_id?: string | null }): string[] {
  return messages
    .filter((message) => message.sender?.name !== seat.name && mentions(message.content, { memberId: seat.member_id ?? "", name: seat.name }) && isDirected(message.content))
    .map((message) => `- #${message.sequence} ${message.sender?.name ?? message.sender?.member_id ?? "someone"} asks: ${recommendationOf(message.content)}`);
}

export function renderRequests(lines: readonly string[]): string {
  return lines.length === 0 ? "" : ["Asked of you (the R: part of each handoff to you):", ...lines].join("\n");
}
