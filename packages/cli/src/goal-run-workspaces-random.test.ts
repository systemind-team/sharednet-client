// @vitest-environment node

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { access, appendFile, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ROOM, cleanUp, git, ownRun } from "./goal-run-workspaces.harness.ts";

/**
 * Whole runs at random. Two agents write, move, delete and take back files, commit or reset, break the check, break off in the middle of
 * a turn; they settle what they are told, or leave it. A person works in the folder meanwhile. Each of them leaves marks in the files that
 * exist only once, so at the end it is known where all that anyone did is: in the workspace, or where the run says.
 *
 * SHAREDNET_RANDOM_RUNS=<n> tries more of them than the few here; SHAREDNET_RANDOM_FROM=<seed> begins with another.
 */
const RUNS = Number(process.env.SHAREDNET_RANDOM_RUNS ?? 3), FROM = Number(process.env.SHAREDNET_RANDOM_FROM ?? 1);

type Random = () => number;
/** The same numbers for the same seed. */
const random = (seed: number): Random => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};
const pick = <T>(of: readonly T[], next: Random): T => of[Math.floor(next() * of.length)]!;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const marksIn = (text: string | null) => new Set((text ?? "").match(/\bT[0-9p]+x\d+z\b/gu) ?? []);
const MARKER = /^(?:<{7}|={7}|>{7}|\|{7})(?: .*)?$/u;
const read = (path: string) => readFile(path, "latin1").catch(() => null);
const run = (dir: string, ...args: string[]) => new Promise<{ code: number; stdout: string }>((resolve) => execFile("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "latin1", maxBuffer: 1 << 26 }, (error, stdout) => resolve({ code: error ? 1 : 0, stdout })));
/** The files of a commit, with what is in each. */
async function filesOf(dir: string, commit: string): Promise<Map<string, string>> {
  const names = (await run(dir, "ls-tree", "-r", "-z", "--name-only", commit)).stdout.split("\0").filter(Boolean);
  return new Map(await Promise.all(names.map(async (name) => [name, (await run(dir, "cat-file", "blob", `${commit}:${name}`)).stdout] as const)));
}
const marksOf = (files: Map<string, string>) => new Set([...files.values()].flatMap((text) => [...marksIn(text)]));

const TEXTS = ["a.txt", "notes.md", "src/c.py", "src/d.py", "table.csv", "log.ndjson"];
const start = async (workspace: string) => {
  await mkdir(join(workspace, "src"));
  await mkdir(join(workspace, "build"));
  for (const file of TEXTS) await writeFile(join(workspace, file), Array.from({ length: 9 }, (_, at) => (file.endsWith("ndjson") ? `{"row": ${at}}\n` : `${file} line ${at}\n`)).join(""));
  await writeFile(join(workspace, "data.json"), `${JSON.stringify({ first: 1, last: 2 }, null, 2)}\n`);
  await writeFile(join(workspace, "logo.bin"), "\0logo");
  await writeFile(join(workspace, ".gitignore"), "build/\n.env\n");
  git(workspace, "add", "-A");
  git(workspace, "commit", "-qm", "files");
  await writeFile(join(workspace, ".env"), "KEY=mine\n");
  await writeFile(join(workspace, "build", "tool"), "built\n");
};

interface Did { by: string; turn: number }

/** One run, by its seed; what of it is not as it should be. */
async function tries(seed: number): Promise<string[]> {
  const next = random(seed * 101), said: string[] = [];
  // What the run is like: does everyone settle what they are told, do turns break off or never end, does the person switch branches, is it stopped?
  const diligent = next() < 0.6, breaks = next() < 0.4, endless = !diligent && next() < 0.4, wanders = !diligent && next() < 0.3, stops = next() < 0.2;
  const checks = [next() < 0.6 ? "! git grep -q BROKEN" : undefined, next() < 0.3 ? "! git grep -q SLOWLY" : undefined, next() < 0.3 ? "commit" : undefined] as [string?, string?, string?];
  const most = 2 + Math.floor(next() * 4), begins = random(seed * 17 + 3)(), firstTurn = begins < 0.12 ? "alone" : begins < 0.24 ? "relay" : undefined;

  const did = new Map<string, Did>(), gone = new Set<string>();
  const turns: Record<string, Array<{ ended: "whole" | "broken" | "cut" | null; afterDone: boolean; settles: boolean }>> = { "codex-1": [], "codex-2": [] };
  let marks = 0, moved = 0, doneSaid = false, over = false, stopped = false;
  const mark = (by: string, turn: number) => {
    const name = `T${by === "person" ? "p" : by.slice(-1)}x${(marks += 1)}z`;
    did.set(name, { by, turn });
    return name;
  };
  // What happened, in its order: said when something is wrong.
  const began = Date.now(), story: string[] = [];
  const tell = (what: string) => void story.push(`  ${((Date.now() - began) / 1_000).toFixed(2)} ${what}`);
  /** Agents whose last turn never ends; and agents that took a commit back, perhaps the one with which they had settled what they were told. */
  const parked = new Set<string>(), tookBack = new Set<string>(), hasAdded = new Set<string>();
  const their: Record<string, Random> = { "codex-1": random(seed * 7 + 1), "codex-2": random(seed * 7 + 2) };

  // When all is quiet and nobody has said DONE, someone is asked.
  let speak: ((content: string) => void) | null = null, busy = 0, quiet = 0;
  const asking = setInterval(() => {
    quiet = busy || doneSaid ? 0 : quiet + 1;
    if (quiet > 0 && quiet % 8 === 0) for (const name of ["codex-1", "codex-2"]) speak?.(`@${name} how far are you?`);
  }, 250);

  const turn = async (name: string, copy: string, say: (content: string) => void, prompt: string) => {
    speak = say;
    busy += 1;
    try {
      await works(name, copy, say, prompt);
    } finally {
      busy -= 1;
    }
  };
  const works = async (name: string, copy: string, say: (content: string) => void, prompt: string) => {
    const next = their[name]!, its = turns[name]!, number = its.push({ ended: null, afterDone: doneSaid, settles: diligent || next() < 0.6 }), me = its[number - 1]!, other = name === "codex-1" ? "codex-2" : "codex-1";
    const path = (file: string) => join(copy, file);
    /** The file as this agent makes it: what it had read there, and leaves out, it means to take out. */
    const write = async (file: string, had: string | null, text: string | null) => {
      const stays = marksIn(text), had_ = marksIn(had), out = [...had_].filter((one) => !stays.has(one)), into = [...stays].filter((one) => !had_.has(one));
      for (const one of [...out, ...[...(sides.get(file) ?? [])].filter((mine) => !stays.has(mine))]) gone.add(one);
      tell(`${name} ${number} ${text === null ? "deletes" : "writes"} ${file}${into.length ? `, with ${into.join(" ")}` : ""}${out.length ? `, without ${out.join(" ")}` : ""}`);
      if (text === null) {
        takesAway(file);
        return rm(path(file), { force: true, recursive: true });
      }
      await mkdir(dirname(path(file)), { recursive: true });
      await writeFile(path(file), text, "latin1");
    };
    /** What was between the marks of a conflict as this turn began, it has seen: a file it then takes away goes with all that, also after `git checkout`. */
    const shown = new Map<string, Set<string>>();
    /** The sides of a file that git cannot mark, of which it was told: who writes it anew then, or adds it as it is, has chosen what stays. */
    const sides = new Map<string, Set<string>>();
    const takesAway = (file: string) => { for (const one of shown.get(file) ?? []) gone.add(one); };
    const files = async () => (await run(copy, "ls-files", "-z", "--cached", "--others", "--exclude-standard")).stdout.split("\0").filter((file) => file && existsSync(path(file)) && file !== ".gitignore" && !file.endsWith("/"));
    const settles = async (begins: boolean) => {
      // Commands it was told, as they stand there, once.
      if (begins && /no commit that holds it goes in|Take it out of git again/u.test(prompt)) for (const [, command] of prompt.matchAll(/`(git (?:reset|rm)[^`]+)`/gu)) await new Promise((resolve) => execFile("sh", ["-c", command === "git rm --cached" ? "git rm -q --cached .env" : command!], { cwd: copy }, resolve));
      for (const file of await files()) {
        const text = (await read(path(file))) ?? "";
        if (/^(?:<{7}|>{7})/mu.test(text)) {
          // Both sides, one below the other, or one of them.
          const how = next(), lines = text.split("\n");
          let side = "";
          await write(file, text, lines.filter((line) => {
            if (!MARKER.test(line)) return side === "" || how < 0.6 || (how < 0.8 ? side === "ours" : side === "theirs");
            side = line.startsWith("<") ? "ours" : line.startsWith("=") ? "theirs" : line.startsWith("|") ? "base" : "";
            return false;
          }).join("\n"));
        } else if (/BROKEN|SLOWLY/u.test(text)) await write(file, text, text.replaceAll(/.*(?:BROKEN|SLOWLY).*\n?/gu, ""));
      }
      for (const entry of (await run(copy, "status", "--porcelain", "-z")).stdout.split("\0").filter((one) => /^(?:U.|.U|AA|DD) /u.test(one))) {
        // What git cannot mark: the side that is there, or neither. Whoever chooses has seen both.
        const file = entry.slice(3);
        for (const stage of [1, 2, 3]) for (const one of marksIn((await run(copy, "show", `:${stage}:${file}`)).stdout)) if (!marksIn(await read(path(file))).has(one)) gone.add(one);
        if (existsSync(path(file)) && next() < 0.8) await run(copy, "add", "--", file);
        else {
          for (const one of marksIn(await read(path(file)))) gone.add(one);
          await run(copy, "rm", "-q", "-f", "--", file);
        }
      }
    };
    /** Takes files back to what git has: this agent's own marks it means to lose, and all in a file that it moved there. */
    const takesBack = async (...args: string[]) => {
      const had = new Map(await Promise.all((await files()).map(async (file) => [file, marksIn(await read(path(file)))] as const)));
      await run(copy, ...args);
      const there = new Set((await Promise.all((await files()).map(async (file) => [...marksIn(await read(path(file)))]))).flat());
      tell(`${name} ${number} git ${args.join(" ")}, without ${[...had.values()].flatMap((all) => [...all]).filter((one) => !there.has(one)).join(" ")}`);
      for (const [file, all] of had) for (const one of all) if (!there.has(one) && (did.get(one)!.by === name || /^moved\/.*-(codex-\d)\.txt$/u.exec(file)?.[1] === name)) gone.add(one);
    };
    const does: Array<[often: number, what: () => Promise<unknown>]> = [
      // A line of its own somewhere, or one of the lines changed; from what it has just read, or read a while ago.
      [8, async () => {
        const file = pick([...TEXTS, "src/new.py"], next), had = await read(path(file)), lines = (had ?? "").split("\n").slice(0, -1), at = Math.floor(next() * (lines.length + 1)), its = mark(name, number);
        const line = file.endsWith("ndjson") ? `{"it": "${its}"}` : `${its} by ${name}`;
        if (next() < 0.7 || at >= lines.length || file.endsWith("ndjson")) lines.splice(at, 0, line);
        else lines[at] = `${lines[at]} ${its}`;
        await sleep(next() * 120);
        await write(file, had, `${lines.join("\n")}\n`);
      }],
      [3, async () => {
        const file = pick(["log.ndjson", "notes.md"], next), its = mark(name, number);
        tell(`${name} ${number} adds ${its} to ${file}`);
        await appendFile(path(file), `{"it": "${its}"}\n`);
      }],
      [2, async () => {
        const had = await read(path("data.json"));
        if (had !== null && !/^[<>]{7}/mu.test(had)) await write("data.json", had, `${JSON.stringify({ [mark(name, number)]: 1, ...JSON.parse(had) as object }, null, 2)}\n`);
      }],
      [1, async () => {
        const had = await read(path("logo.bin"));
        await write("logo.bin", had, `${had ?? "\0"} ${mark(name, number)} `);
      }],
      [2, () => write(`${pick(["src", "docs", "x"], next)}/${name}-${number}-${marks}.txt`, null, `${mark(name, number)}\nmore\n`)],
      // Moved, or taken away.
      [1, async () => {
        const all = await files(), file = all.length ? pick(all, next) : null, to = `moved/${(moved += 1)}-${name}.txt`;
        if (!file) return;
        await mkdir(path("moved"), { recursive: true });
        takesAway(file);
        await rename(path(file), path(to)).catch(() => undefined);
        tell(`${name} ${number} moves ${file} to ${to}, with ${[...marksIn(await read(path(to)))].join(" ")}`);
      }],
      [1, async () => {
        const all = await files(), file = all.length ? pick(all, next) : null;
        if (file) await write(file, await read(path(file)), null);
      }],
      [2, () => writeFile(path("build/tool"), `built by ${name}\n`).catch(() => undefined)],
      [1, () => takesBack("checkout", "-q", "--", ".")],
      [1, async () => {
        const { code } = await run(copy, "stash", "-q");
        await sleep(next() * 100);
        tell(`${name} ${number} git stash (${code}), and stash pop (${(await run(copy, "stash", "pop", "-q")).code})`);
      }],
      [2, async () => {
        await run(copy, "add", "-A");
        for (const [file, all] of sides) for (const one of all) if (!marksIn(await read(path(file))).has(one)) gone.add(one);
        tell(`${name} ${number} git commit (${(await run(copy, "commit", "-qm", `by ${name}`)).code})`);
      }],
      [1, async () => {
        if ((await run(copy, "rev-parse", "-q", "--verify", "MERGE_HEAD")).code === 0) return;
        tookBack.add(name);
        await takesBack("reset", "-q", "--hard", "HEAD~1");
      }],
      [1, async () => write("src/b.py", await read(path("src/b.py")), `${(await read(path("src/b.py"))) ?? ""}${next() < 0.8 ? "BROKEN" : "SLOWLY"}\n`)],
      [0.5, async () => {
        // Once: who does it again as they have just been told not to has given their answer.
        if (hasAdded.has(name)) return;
        hasAdded.add(name);
        tell(`${name} ${number} adds .env to git`);
        await writeFile(path(".env"), "KEY=an example\n");
        await run(copy, "add", "-f", ".env");
      }],
    ];
    const total = does.reduce((sum, [often]) => sum + often, 0);

    tell(`${name} ${number} begins: ${prompt.replaceAll("\n", " ").slice(0, 160)}`);
    for (const file of await files()) {
      const text = await read(path(file));
      if (/^<{7}/mu.test(text ?? "")) shown.set(file, marksIn(text));
    }
    for (const entry of (await run(copy, "ls-files", "-z", "-u")).stdout.split("\0").filter(Boolean)) {
      const file = entry.slice(entry.indexOf("\t") + 1);
      sides.set(file, new Set([...(sides.get(file) ?? []), ...marksIn((await run(copy, "cat-file", "blob", entry.split(" ")[1]!)).stdout)]));
    }
    if (me.settles) await settles(true);
    for (let left = 1 + Math.floor(next() * 4); left > 0 && number <= most && !stopped; left -= 1) {
      let at = next() * total;
      await does.find(([often]) => (at -= often) < 0)![1]();
      await sleep(next() * 60);
    }
    if (me.settles) await settles(false);
    if (number < most && next() < 0.5) say(`@${other} have a look`);
    if (breaks && next() < 0.3) {
      me.ended = "broken";
      tell(`${name} ${number} breaks off`);
      throw Object.assign(new Error("the harness fails"), { exits: next() < 0.5 ? 1 : 137 });
    }
    if (endless && number === most && name === "codex-2") {
      me.ended = "cut";
      return void parked.add(name);
    }
    // Everyone has begun: what is said now speaks of the others' work too.
    if (!doneSaid && turns[other]!.length && (number >= most || next() < 0.2)) {
      doneSaid = true;
      tell(`${name} ${number} says DONE`);
      say("DONE: all of it");
      await sleep(next() * 100);
    }
    me.ended = "whole";
    tell(`${name} ${number} ends`);
    if (next() < 0.2) throw Object.assign(new Error("its time was up"), { exits: 124 });
  };

  const stop = new AbortController();
  const theirs = new Set<string>();
  const person = async (workspace: string) => {
    const next = random(seed * 13 + 5), path = (file: string) => join(workspace, file);
    const edits = async () => {
      const file = pick([...TEXTS, `mine/${marks}.txt`], next), had = await read(path(file));
      await mkdir(dirname(path(file)), { recursive: true });
      theirs.add(file);
      const its = mark("person", 0), lines = (had ?? "").split("\n").slice(0, -1);
      lines.splice(Math.floor(next() * (lines.length + 1)), 0, file.endsWith("ndjson") ? `{"it": "${its}"}` : `${its} by hand`);
      await writeFile(path(file), `${lines.join("\n")}\n`, "latin1");
      tell(`the person writes ${its} to ${file}`);
    };
    while (!over) {
      await sleep(80 + next() * 500);
      if (over) return;
      const what = next();
      if (what < 0.55) await edits();
      else if (what < 0.7) await run(workspace, "add", "--", ...(theirs.size ? [pick([...theirs], next)] : []));
      else if (what < 0.9) {
        const before = marksOf(await filesOf(workspace, "HEAD"));
        await run(workspace, "add", "-A");
        await run(workspace, "commit", "-qm", "by hand");
        const now = marksOf(await filesOf(workspace, "HEAD"));
        const out = [...before].filter((one) => !now.has(one));
        for (const one of out) gone.add(one);
        tell(`the person commits${out.length ? `, without ${out.join(" ")}` : ""}`);
      } else if (wanders && (await run(workspace, "checkout", "-q", "-b", `aside-${marks}`)).code === 0) {
        tell("the person is on another branch");
        await sleep(next() * 400);
        while ((await run(workspace, "checkout", "-q", "main")).code) await sleep(50);
      }
    }
  };

  // What a promise ends with and nobody waits for would end the program there.
  const nobodys = (error: unknown) => void said.push(`own, seed ${seed}: nobody waited for ${String(error)}`);
  process.on("unhandledRejection", nobodys);
  let hand: Promise<void> = Promise.resolve(), folder = "";
  if (stops) setTimeout(() => {
    stopped = true;
    stop.abort(new Error("the person stopped it"));
  }, 1_500 + next() * 3_000);
  const { workspace, out, log, merges, told, result, error } = await ownRun(turn, (name) => parked.has(name), () => false, checks, "literal", undefined, undefined, false, {
    said: "any", wakes: true, ...(firstTurn ? { firstTurn } : {}), signal: stop.signal, turnLimitMs: 1_200_000, ...(endless ? { clock: true } : {}),
    before: async (dir) => {
      folder = dir;
      await start(dir);
      hand = person(dir);
    },
  }).finally(() => {
    over = true;
    clearInterval(asking);
  });
  await hand;
  process.off("unhandledRejection", nobodys);
  // The person was quicker than the run's start, which says so: that is no run.
  if (String(error).includes("starts from what is committed") && !turns["codex-1"]!.length && !turns["codex-2"]!.length) return said;
  const wrong = (what: string) => void said.push(`own, seed ${seed}: ${what}`);

  if (stops && stopped) {
    if (error && !String(error).includes("the person stopped it")) wrong(`ended with ${String(error)}`);
  } else if (error || !/^said/u.test(result?.ended_by?.trigger ?? "") && !(endless && result?.ended_by?.trigger === "after 2h")) wrong(`ended with ${String(error ?? JSON.stringify(result?.ended_by))}`);
  const lines = log.join(""), head = await filesOf(workspace, "HEAD"), inHead = marksOf(head);
  const last = Object.fromEntries(await Promise.all(["codex-1", "codex-2"].map(async (name) => [name, await filesOf(workspace, `refs/seats/${ROOM}/${name}`)] as const)));
  // What an agent stashed, or left on a branch of its own, is kept beside its last state, and said.
  const besides = await Promise.all((await run(workspace, "for-each-ref", "--format=%(refname)", `refs/seats/${ROOM}`)).stdout.split("\n").filter((ref) => /\.(?:stash|branches)\//u.test(ref)).map(async (ref) => [ref, marksOf(await filesOf(workspace, ref))] as const));
  const notIn = result?.workspaces?.not_in ?? [];
  for (const [one, { by, turn: number }] of did) if (by !== "person" && !inHead.has(one) && !gone.has(one)) {
    const holds = [...last[by]!].filter(([, text]) => marksIn(text).has(one)).map(([file]) => file), its = turns[by]![number - 1]!;
    if (besides.some(([ref, all]) => all.has(one) && lines.includes(ref))) continue;
    // A stash that holds what git ignored goes into no commit of the person's: the copy it is in stays, and the run says so.
    if (!holds.length && lines.includes("their copies stay in") && lines.includes(`  ${by}: what it stashed holds .env,`) && (await run(join(`${workspace}.seats`, "sim", by), "stash", "list", "-p")).stdout.includes(one)) continue;
    if (!holds.length) wrong(`${one}, by ${by} in its turn ${number} (${its.ended}), is nowhere`);
    else if (result && !notIn.some(({ seat, files }) => seat === by && files.some((file) => holds.includes(file)))) wrong(`${one}, by ${by} in its turn ${number} (${its.ended}), is only in ${holds.join(", ")} of its last state, and the run names ${JSON.stringify(notIn)}`);
    else if (result && diligent && !breaks && !its.afterDone && !checks[1] && !tookBack.has(by)) wrong(`${one}, by ${by} in its turn ${number}, was under way when DONE was said, and is not in the workspace: ${JSON.stringify(notIn)}`);
  }
  // The person's: where they put it, or in what they committed, or kept and named.
  const kept = (await run(workspace, "for-each-ref", "--format=%(refname)", "refs/sharednet/changed")).stdout.split("\n").filter(Boolean);
  const aside = await Promise.all(kept.map(async (ref) => [ref, await filesOf(workspace, ref)] as const));
  const lies = new Set((await Promise.all([...theirs].map(async (file) => [...marksIn(await read(join(workspace, file)))]))).flat());
  // The file it names holds it, there or in a later version: a first try at a merge may have kept a file that the person then went on with.
  const named = new Set((await Promise.all([...lines.matchAll(/([^;]+) \(git show (\S+):<file>\)/gu)].map(async ([, files, at]) => {
    const has = await filesOf(workspace, at!);
    return files!.replace(/^.*they are kept: /su, "").split(",").flatMap((file) => [...marksIn(has.get(file.trim()) ?? null)]);
  }))).flat());
  for (const [one, { by }] of did) if (by === "person" && !lies.has(one) && !gone.has(one)) {
    const refs = aside.filter(([, files]) => marksOf(files).has(one)).map(([ref]) => ref);
    const committed = (await run(workspace, "log", "--format=%H", "-S", one, "HEAD")).stdout.split("\n").filter(Boolean);
    if (!refs.length && !committed.length) wrong(`${one}, by hand, is nowhere`);
    else if (!inHead.has(one) && !named.has(one)) wrong(`${one}, by hand, is only in ${[...refs, ...committed].join(", ")}, and the run does not say so`);
  }
  // Nothing of a merge or a landing half done, nothing the check fails on, nothing that git ignored.
  for (const [file, text] of head) if (/\.mine\d*$|^\.env$|^build\//u.test(file) || /^(?:<{7}|>{7})/mu.test(text)) wrong(`the workspace has ${file}: ${text.slice(0, 200)}`);
  if (checks[0] && [...head.values()].some((text) => text.includes("BROKEN"))) wrong("what the merge check fails on is in the workspace");
  if (result && checks[1] && result.workspaces!.hand_in !== "not_run" && [...head.values()].some((text) => text.includes("SLOWLY"))) wrong(`what the hand-in check fails on is in the workspace: ${JSON.stringify(result.workspaces)}`);
  if ((await read(join(workspace, ".env"))) !== "KEY=mine\n" || (await read(join(workspace, "build", "tool"))) !== "built\n") wrong("what git ignores in the workspace was changed");
  if ((await run(workspace, "log", "--all", "--format=%H", "--", ".env")).stdout) wrong("a commit has .env");
  const loose_ = (await run(workspace, "status", "--porcelain", "-z")).stdout.split("\0").filter(Boolean).map((entry) => entry.slice(3)).filter((file) => ![...theirs].some((mine) => mine === file || mine.startsWith(file)));
  if (loose_.length) wrong(`git status in the workspace names ${loose_.join(", ")}`);
  if (await access(`${workspace}.seats`).then(() => true, () => false) && !lines.includes("their copies stay in")) wrong(`${folder}.seats is still there: ${(await readdir(`${workspace}.seats`)).join(", ")}`);
  // What did not go in was said to its seat, unless the same had been said just before, or was with the next: two that end together are written down in one order and may be said in the other.
  const heard = (merge: typeof merges[number]) => told.some(({ content }) => content.startsWith(`@${merge.seat} your turn ${merge.turn} `));
  for (const seat of Object.keys(turns)) {
    const left = merges.filter((merge) => merge.seat === seat && ["conflict", "unresolved", "check_failed", "refused"].includes(merge.outcome) && !(merge as { cut?: true }).cut && !merge.commit);
    const news = left.map((merge) => JSON.stringify([merge.outcome, merge.files]));
    for (const [at, merge] of left.entries()) if (news[at - 1] !== news[at] && !heard(merge) && !(news[at + 1] === news[at] && heard(left[at + 1]!)) && merge.turn < turns[seat]!.length) wrong(`nobody told ${seat} of its turn ${merge.turn}: ${news[at]}`);
  }
  if (said.length) said.push(`  ${out} ${workspace}\n${story.join("\n")}\n${lines}${merges.map(({ seat, turn: number, outcome, files, output, dropped }) => `  ${seat} ${number} ${outcome} ${files.join(",")}${dropped ? ` (dropped: ${dropped.join(",")})` : ""} ${output.slice(0, 150)}`).join("\n")}\n${(await run(workspace, "log", "--all", "--graph", "--format=%h %D %an: %s", "--name-status")).stdout}`);
  return said;
}

afterEach(cleanUp);

describe("goal run --workspaces own, at random", () => {
  for (let seed = FROM; seed < FROM + RUNS; seed += 1) it(`loses nothing of what the agents and a person did, with --workspaces own, seed ${seed}`, async () => {
    expect((await tries(seed)).join("\n")).toBe("");
  }, 180_000);
});
