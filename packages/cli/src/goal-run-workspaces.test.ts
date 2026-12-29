// @vitest-environment node

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_IMAGE, baseContainer, containerName, mergesContainer, openingPrompt, seatsThere } from "./goal-run.ts";
import { FLAGS, ROOM, UNTIL, cleanUp, cleanup, git, ownRun } from "./goal-run-workspaces.harness.ts";
import { DEFAULT_MODULES } from "./modules/index.ts";

vi.setConfig({ testTimeout: 60_000 });
afterEach(cleanUp);

describe("goal run --workspaces own", () => {
  it("mounts each seat's own copy, merges each turn into the workspace, tells a seat alone of a conflict, and keeps every seat's last state", async () => {
    // Each seat's first turn changes the same line of the same file in its own copy.
    const { workspace, seats, calls, merges, told, modules } = await ownRun((name, copy) => writeFile(join(copy, "f.txt"), `one\ntwo by ${name}\n`));
    // Each seat's workspace is an overlay volume over one base, and so is the copy in which turns are merged; that one's container also has the others and the workspace itself.
    const volume = (name: string) => `${containerName(ROOM, name)}-workspace`;
    expect(calls.filter((args) => args[0] === "volume" && args[1] === "create").map((args) => args.slice(2))).toEqual(["codex-1", "codex-2", ".merges"].map((name) => [
      "--driver", "local", "--opt", "type=overlay", "--opt", "device=overlay", "--opt", `o=lowerdir=${workspace}.seats/.base,upperdir=${workspace}.seats/${name}/upper,workdir=${workspace}.seats/${name}/work`, volume(name),
    ]));
    const runs = calls.filter((args) => args[0] === "run");
    // The base and the upper layers are the seats' user's before anything is copied into them.
    const handed = runs.findIndex((args) => args.includes("chown"));
    expect(runs[handed]!.slice(0, 4)).toEqual(["run", "--rm", "--user", "root"]);
    expect(runs[handed]!.slice(-4)).toEqual(["/seats/.base", "/seats/codex-1/upper", "/seats/codex-2/upper", "/seats/.merges/upper"]);
    expect(handed).toBeLessThan(runs.findIndex((args) => args.includes("cp")));
    expect(runs.find((args) => args.includes(containerName(ROOM, "codex-1")))).toContain(`${volume("codex-1")}:/workspace`);
    expect(runs.find((args) => args.includes(mergesContainer(ROOM)))).toEqual(["run", "--detach", "--name", mergesContainer(ROOM), ...[`${workspace}:/main`, `${volume("codex-1")}:/seats/codex-1`, `${volume("codex-2")}:/seats/codex-2`, `${volume(".merges")}:/workspace`].flatMap((one) => ["--volume", one]), DEFAULT_IMAGE, "sleep", "infinity"]);
    // The checks' is what it is without --workspaces.
    expect(runs.find((args) => args.includes(containerName(ROOM)))).toEqual(["run", "--detach", "--name", containerName(ROOM), "--volume", `${workspace}:/workspace`, DEFAULT_IMAGE, "sleep", "infinity"]);
    expect(calls.find((args) => args[0] === "volume" && args[1] === "rm")).toEqual(["volume", "rm", "--force", volume("codex-1"), volume("codex-2"), volume(".merges")]);
    // The layers hold files of the seats' user, and of overlay's own: root clears them away.
    expect(calls.filter((args) => args.at(-1)!.startsWith("find /seats ")).map((args) => args.slice(0, 6))).toEqual([["run", "--rm", "--user", "root", "--volume", `${workspace}.seats:/seats`]]);
    // One turn went in; the other conflicted, was undone, and was told to its seat alone, by name.
    const first = merges.slice(0, 2).sort((a, b) => a.outcome.localeCompare(b.outcome));
    expect(first.map((merge) => merge.outcome)).toEqual(["conflict", "merged"]);
    expect(first.every((merge) => merge.total_ms >= 0)).toBe(true);
    const [loser, winner] = [first[0]!.seat, first[1]!.seat];
    expect(await readFile(join(workspace, "f.txt"), "utf8")).toBe(`one\ntwo by ${winner}\n`);
    expect(told).toHaveLength(1);
    expect(told[0]!.as).toBe("runner");
    expect(told[0]!.content).toMatch(new RegExp(`^@${loser} your turn 1 was not merged into the team's workspace: it conflicts with what is there in f\\.txt`, "u"));
    // At the end every seat's last turn is merged once more (the loser's still conflicts), its last state is kept, the layers go.
    expect(merges.slice(2).map((merge) => [merge.seat, merge.outcome]).sort()).toEqual([[loser, "conflict"], [winner, "nothing"]].sort());
    expect(git(workspace, "show", `refs/seats/${ROOM}/${loser}:f.txt`)).toBe(`one\ntwo by ${loser}\n`);
    await expect(access(`${workspace}.seats`)).rejects.toThrow();
    // The checks' container and the one for the merges are stopped last, after the final merges.
    const stops = calls.filter((args) => args[0] === "stop");
    expect(stops.at(-1)).toEqual(["stop", "--time", "5", containerName(ROOM), mergesContainer(ROOM)]);
    expect(stops[0]).not.toContain(containerName(ROOM));
    // The opening says where a seat's changes go, and calls the folder what it is.
    const opening = (of: typeof modules) => openingPrompt({ seat: seats[0]!, seats, roomId: ROOM, goal: "g", goalSequence: 1, until: UNTIL, ...FLAGS, modules: of });
    expect(opening(modules)).toContain("Your /workspace is your own copy of the team's.");
    expect(opening(modules)).toContain("This directory (/workspace) is your own copy of the team's workspace");
    expect(opening(modules)).not.toContain("You share this directory");
    expect(opening(DEFAULT_MODULES)).toContain("You share this directory (/workspace) with the others, and only this one");
  }, 30_000);

  it("keeps every layer when the run breaks off while its seats work, and starts no other run on them", async () => {
    const { workspace, calls, error } = await ownRun(async () => undefined, undefined, (args) => {
      if (args[0] === "stop") throw new Error("the machine went away");
      return false;
    });
    expect(String(error)).toContain("the machine went away");
    expect(calls.some((args) => args.at(-1)!.startsWith("find "))).toBe(false);
    expect(calls.find((args) => args[0] === "volume" && args[1] === "rm")).toBeDefined();
    await access(join(`${workspace}.seats`, "codex-1", "upper"));
    const again = await ownRun(async () => undefined, undefined, undefined, [], "literal", undefined, workspace);
    expect(String(again.error)).toContain(`${workspace}.seats is still there from an earlier run`);
    await access(join(`${workspace}.seats`, "codex-1", "upper"));
  }, 30_000);

  it("does not tell a person to delete the copies of a run that is still going", async () => {
    let going = "";
    const { workspace, error } = await ownRun(async (_, copy) => { going = readFileSync(join(copy.replace(/\.seats\/.*$/u, ".seats"), ".room"), "utf8"); }, undefined, (args) => {
      if (args[0] === "stop") throw new Error("the machine went away");
      return false;
    });
    expect(String(error)).toContain("the machine went away");
    writeFileSync(join(`${workspace}.seats`, ".room"), going);
    const asked: string[][] = [];
    const again = await ownRun(async () => undefined, undefined, undefined, [], "literal", undefined, workspace, false, { answers: (args) => (args[0] === "inspect" ? (asked.push([...args]), "true\n") : undefined) });
    expect(asked).toEqual([["inspect", "--format", "{{.State.Running}}", containerName(ROOM)]]);
    expect(String(again.error)).toMatch(new RegExp(`Another run is working on this workspace, in Room ${ROOM}`, "u"));
    expect(String(again.error)).not.toMatch(/delete/);
  }, 30_000);

  it("does not tell a person to delete the copies of a run that is only making them, when no container of it is there to ask", async () => {
    let meanwhile: string | null = null;
    const { workspace, error } = await ownRun(async () => undefined, undefined, undefined, [], "literal", undefined, undefined, false, {
      before: async (dir) => { void (async () => { while (!meanwhile) { if (await access(join(`${dir}.seats`, ".base")).then(() => true, () => false)) meanwhile = await seatsThere(dir, (async () => ({ code: 1, stdout: "", stderr: "No such object" })) as never); await new Promise((resolve) => setTimeout(resolve, 1)); } })(); },
    });
    expect(error).toBeNull();
    expect(meanwhile).toMatch(new RegExp(`^Another run is working on this workspace, in Room ${ROOM}: its agents' copies are in ${workspace}\\.seats`, "u"));
  }, 30_000);

  it("wakes a seat once for a turn that does not go in, and reminds it when it is woken for something else", async () => {
    // codex-1 breaks the check in its first turn and does nothing about it; codex-2 has a word with it once it has heard.
    const turns: Record<string, number> = {};
    const { told, prompts, merges, error } = await ownRun(async (name, copy, say) => {
      turns[name] = (turns[name] ?? 0) + 1;
      if (turns[name]! > 6) throw new Error(`${name} is woken without end`);
      if (name === "codex-1") return turns[name] === 1 ? writeFile(join(copy, "broken"), "") : undefined;
      if (turns[name]! > 1) return;
      while ((turns["codex-1"] ?? 0) < 2) await new Promise((resolve) => setTimeout(resolve, 20));
      await new Promise((resolve) => setTimeout(resolve, 300));
      say("@codex-1 how far are you?");
    }, undefined, undefined, ["test ! -e broken"], "literal", undefined, undefined, false, { wakes: true, done: () => turns["codex-1"] === 3 });
    expect(error).toBeNull();
    expect(told.map(({ content }) => content.split(":")[0])).toEqual(["@codex-1 your turn 1 was not merged into the team's workspace"]);
    const its = prompts.filter(({ name }) => name === "codex-1").map(({ prompt }) => prompt);
    expect(its).toHaveLength(3);
    expect(its[1]).toContain("your turn 1 was not merged");
    expect(its[2]).toMatch(/^As you were told before: your turn 2 was not merged into the team's workspace: after it, `test ! -e broken` failed[^]*how far are you\?/u);
    expect(merges.filter(({ seat }) => seat === "codex-1").every(({ outcome }) => outcome === "check_failed")).toBe(true);
  }, 30_000);

  for (const refusals of [2, Infinity]) it(refusals === 2 ? "says a refusal again when the service did not take it" : "goes on when a refusal cannot be said, and the seat's next turn starts with it", async () => {
    let tries = 0;
    const turns: Record<string, number> = {};
    const { told, prompts, log, error } = await ownRun(async (name, copy, say) => {
      turns[name] = (turns[name] ?? 0) + 1;
      if (name === "codex-1") return turns[name] === 1 ? writeFile(join(copy, "broken"), "") : undefined;
      if (turns[name]! > 1 || refusals === 2) return;
      while (!tries) await new Promise((resolve) => setTimeout(resolve, 20));
      await new Promise((resolve) => setTimeout(resolve, 300));
      say("@codex-1 how far are you?");
    }, undefined, undefined, ["test ! -e broken"], "literal", undefined, undefined, false, { wakes: true, refuses: () => (tries += 1) <= refusals, done: () => (turns["codex-1"] ?? 0) >= 2 });
    expect(error).toBeNull();
    // Tried after 1, 2, 4, 8, 16 and 32 s, and then not any more.
    expect(tries).toBe(refusals === 2 ? 3 : 7);
    expect(new Set(told.map(({ content }) => content)).size).toBe(1);
    expect(prompts.filter(({ name }) => name === "codex-1")[1]!.prompt).toMatch(refusals === 2 ? /your turn 1 was not merged/u : /^As you were told before: your turn 1 was not merged[^]*how far are you\?/u);
    expect(log.join("").includes("goal: codex-1 was not told in the Room of its turn 1 (service_unavailable)\n")).toBe(refusals !== 2);
  }, 30_000);

  it("says at the end what a seat took out of its copy that has gone in, when it had no turn left to answer", async () => {
    const { workspace, log } = await ownRun(async (name, copy) => {
      if (name !== "codex-1") return;
      await writeFile(join(copy, "a.txt"), "a\n");
      git(copy, "add", "-A");
      git(copy, "commit", "-qm", "a");
      while (!git(copy.replace(/\.seats\/.*$/u, ""), "ls-files").includes("a.txt")) await new Promise((resolve) => setTimeout(resolve, 20));
      git(copy, "reset", "-q", "--hard", "HEAD~1");
      await writeFile(join(copy, "b.txt"), "b\n");
    }, undefined, undefined, [undefined, undefined, "commit"]);
    expect(git(workspace, "ls-files").trim().split("\n")).toEqual(["a.txt", "b.txt", "f.txt"]);
    expect(log.join("")).toContain("goal: codex-1's turn 1 took out of its own copy what had gone into the workspace before (its turn 1). That is still in the workspace\n");
  }, 30_000);

  it("wakes a seat no more than it needs for a conflict it does not settle", async () => {
    const turns: Record<string, number> = {};
    const { told, error } = await ownRun(async (name, copy) => {
      turns[name] = (turns[name] ?? 0) + 1;
      if (turns[name]! > 6) throw new Error(`${name} is woken without end`);
      if (turns[name] === 1) await writeFile(join(copy, "f.txt"), `one\ntwo by ${name}\n`);
    }, undefined, undefined, [], "literal", undefined, undefined, false, { wakes: true, done: () => Object.values(turns).includes(3) });
    expect(error).toBeNull();
    // That its turn conflicts; then, with both sides in its file, what it has to settle.
    expect(told.map(({ content }) => /conflicts with what is there|has a conflict that is not settled/u.exec(content)?.[0])).toEqual(["conflicts with what is there", "has a conflict that is not settled"]);
    expect(Object.values(turns).sort()).toEqual([1, 3]);
  }, 30_000);

  for (const until of [UNTIL, [...UNTIL, "check sleep 120"]]) it(`keeps what every seat has when the person stops a run${until === UNTIL ? "" : " while the goal is being checked"}`, async () => {
    // codex-1's turn has gone in, or is being checked, or waits until the goal has been; codex-2 is in the middle of its turn.
    const stop = new AbortController(), began = Date.now();
    const { workspace, calls, merges, log, requests, error } = await ownRun(async (name, copy) => {
      await writeFile(join(copy, `${name}.txt`), `${name}\n`);
      if (name === "codex-2") setTimeout(() => stop.abort(new Error("the person stopped it")), 1_500);
    }, (name) => name === "codex-2", undefined, ["sleep 120", "false"], "literal", [...until], undefined, false, { signal: stop.signal, done: () => false });
    expect(String(error)).toContain("the person stopped it");
    expect(Date.now() - began).toBeLessThan(60_000);
    expect(merges.at(-1)!.outcome).toBe("cut");
    for (const name of ["codex-1", "codex-2"]) expect(git(workspace, "show", `refs/seats/${ROOM}/${name}:${name}.txt`)).toBe(`${name}\n`);
    // Nothing that was not checked is in the workspace.
    expect(git(workspace, "ls-files").trim().split("\n")).toEqual(["f.txt"]);
    expect(git(workspace, "status", "--porcelain")).toBe("");
    expect(log.join("")).toContain(`refs/seats/${ROOM}/<agent>`);
    await expect(access(`${workspace}.seats`)).rejects.toThrow();
    // The Room stays open, and every container goes.
    expect(requests.filter((request) => request.includes("/close"))).toEqual([]);
    expect(calls.find((args) => args[0] === "rm")).toEqual(expect.arrayContaining([containerName(ROOM), containerName(ROOM, "codex-1"), containerName(ROOM, "codex-2"), mergesContainer(ROOM), baseContainer(ROOM)]));
  }, 60_000);

  it("stops at once while the workspace is still being copied for the agents, and leaves nothing beside it", async () => {
    const stop = new AbortController();
    let turns = 0;
    const { workspace, calls, requests, error } = await ownRun(async () => void (turns += 1), undefined, (args) => {
      if (args[0] === "run" && args.includes("cp")) stop.abort(new Error("the person stopped it"));
      return false;
    }, [], "literal", undefined, undefined, false, { signal: stop.signal });
    expect(String(error)).toContain("the person stopped it");
    // The one that copies is stopped by its name, and no other is started.
    const copying = calls.find((args) => args.includes("cp"))!;
    expect(copying.slice(0, 4)).toEqual(["run", "--rm", "--name", baseContainer(ROOM)]);
    expect(calls[calls.indexOf(copying) + 1]).toEqual(["rm", "--force", baseContainer(ROOM)]);
    expect(calls.some((args) => args[0] === "run" && args.includes("--detach"))).toBe(false);
    expect(turns).toBe(0);
    expect(requests.filter((request) => request.includes("/close"))).toEqual([]);
    await expect(access(`${workspace}.seats`)).rejects.toThrow();
  }, 30_000);

  it("leaves out what the agents' user cannot read, when it is said before that git ignores it, and stops at anything else", async () => {
    const denied = "cp: cannot access '/from/pgdata/base': Permission denied\n";
    for (const [unreadable, says] of [[["pgdata/base"], denied], [undefined, denied], [["pgdata/base"], `${denied}cp: error writing '/to/f.txt': No space left on device\n`]] as const) {
      const { workspace, merges, error } = await ownRun((name, copy) => writeFile(join(copy, `${name}.txt`), `${name}\n`), undefined, undefined, [], "literal", undefined, undefined, false, {
        ...(unreadable ? { unreadable: [...unreadable] } : {}),
        copies: says,
      });
      if (unreadable && says === denied) {
        expect(error).toBeNull();
        expect(merges.filter(({ outcome }) => outcome === "merged")).toHaveLength(2);
      } else expect(error).toMatchObject({ code: "container_failed", message: expect.stringMatching(/The seats' base could not be copied from the workspace: cp: cannot access/) });
      await expect(access(`${workspace}.seats`)).rejects.toThrow();
    }
  }, 60_000);

  for (const [what, checks] of [["merges", ["sleep 120"]], ["merges, with a hand-in check to come", ["sleep 120", "true"]], ["hand-in", [undefined, "sleep 120"]]] as const) it(`waits for no check any more when the person stops a run that is at its last ${what}`, async () => {
    // An error that nobody waits for ends the program, also when somebody does so a moment later.
    const nobodys: unknown[] = [], note = (error: unknown) => nobodys.push(error);
    process.on("unhandledRejection", note);
    const stop = new AbortController(), began = Date.now();
    const { workspace, merges, log, result, error } = await ownRun(async (name, copy) => {
      await writeFile(join(copy, `${name}.txt`), `${name}\n`);
    }, undefined, (args) => {
      // The seats are stopped: the goal has ended.
      if (args[0] === "stop") setTimeout(() => stop.abort(new Error("the person stopped it")), 1_500);
      return false;
    }, [...checks], "literal", undefined, undefined, false, { signal: stop.signal }).finally(() => process.off("unhandledRejection", note));
    expect(error).toBeNull();
    expect(nobodys).toEqual([]);
    expect(Date.now() - began).toBeLessThan(60_000);
    expect(result!.ended_by!.trigger).toBe("after 2h");
    for (const name of ["codex-1", "codex-2"]) expect(git(workspace, "show", `refs/seats/${ROOM}/${name}:${name}.txt`)).toBe(`${name}\n`);
    expect(git(workspace, "ls-files").trim().split("\n")).toEqual(checks[0] ? ["f.txt"] : ["codex-1.txt", "codex-2.txt", "f.txt"]);
    expect(git(workspace, "status", "--porcelain")).toBe("");
    expect(merges.some(({ outcome }) => outcome === (checks[0] ? "cut" : "merged"))).toBe(true);
    if (checks.length > 1) expect(log.join("")).toContain("goal: the hand-in check was not carried through (the run was stopped)");
    await expect(access(`${workspace}.seats`)).rejects.toThrow();
  }, 60_000);

  it("counts a seat's DONE once all the work is in the workspace that was under way when it said so, its own and the others'", async () => {
    // It says so in the middle of its turn, as agents do, and goes on for a moment; the other has said that its part is ready, and still works on it.
    let begun = false, said = false;
    const until = async (so: () => boolean) => {
      while (!so()) await new Promise((resolve) => setTimeout(resolve, 5));
    };
    const { workspace, merges, log, result } = await ownRun(async (name, copy, say) => {
      if (name === "codex-2") {
        begun = true;
        await until(() => said);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        return writeFile(join(copy, "part.txt"), "the other part\n");
      }
      await writeFile(join(copy, "work.txt"), "the work\n");
      await until(() => begun);
      say("DONE: it is all there");
      said = true;
      await new Promise((resolve) => setTimeout(resolve, 500));
      await writeFile(join(copy, "last.txt"), "the last of it\n");
    }, undefined, undefined, [], "literal", undefined, undefined, false, { said: "any" });
    expect(result!.ended_by).toMatchObject({ trigger: "said /^DONE\\b/", detail: "DONE: it is all there" });
    expect(merges.filter(({ turn, outcome }) => turn === 1 && outcome === "merged").map(({ seat }) => seat).sort()).toEqual(["codex-1", "codex-2"]);
    expect(git(workspace, "ls-files").trim().split("\n")).toEqual(["f.txt", "last.txt", "part.txt", "work.txt"]);
    expect(log.join("")).toContain("goal: #3 counts once the work of codex-1 and codex-2 is in the workspace\n");
    expect(result!.workspaces!.not_in).toEqual([]);
  }, 30_000);

  it("ends when the goal does, with all the work in the workspace, though a probe never ends", async () => {
    const began = Date.now();
    let probing = false;
    const { workspace, calls, merges, error } = await ownRun(async (name, copy) => {
      // Nothing goes into the workspace while the probe reads it, so this turn has to wait for it.
      while (name === "codex-2" && !probing) await new Promise((resolve) => setTimeout(resolve, 20));
      await writeFile(join(copy, `${name}.txt`), `${name}\n`);
    }, undefined, (args) => {
      probing ||= args.at(-1)!.includes("sleep 121");
      return false;
    }, [], "literal", undefined, undefined, false, { probe: "sleep 121" });
    expect(error).toBeNull();
    expect(Date.now() - began).toBeLessThan(60_000);
    expect(calls.filter((args) => args.at(-1)!.includes("sleep 121")).every((args) => /timeout -k 10 600 sh -c/u.test(args.at(-1)!))).toBe(true);
    expect(git(workspace, "ls-files").trim().split("\n")).toEqual(["codex-1.txt", "codex-2.txt", "f.txt"]);
    expect(merges.filter(({ outcome }) => outcome === "merged").map(({ seat }) => seat).sort()).toEqual(["codex-1", "codex-2"]);
  }, 60_000);

  it("does not wait without end for a turn that goes on and on after somebody's DONE, and says what of it is not in the workspace", async () => {
    // The clock goes on a second each time it is read: ten minutes are soon over.
    const { workspace, log, result } = await ownRun(async (name, copy, say) => {
      await writeFile(join(copy, `${name}.txt`), `${name}\n`);
      if (name === "codex-1") say("DONE");
    }, (name) => name === "codex-2", undefined, [], "literal", undefined, undefined, false, { said: "any", clock: true });
    expect(result!.ended_by).toMatchObject({ trigger: "said /^DONE\\b/", detail: "DONE" });
    expect(git(workspace, "ls-files").trim().split("\n")).toEqual(["codex-1.txt", "f.txt"]);
    expect(result!.workspaces!.not_in).toMatchObject([{ seat: "codex-2", turn: 1, outcome: "cut", files: ["codex-2.txt"] }]);
    expect(log.join("")).toContain("what codex-2 changed in codex-2.txt (the end of the run cut its last turn short)");
  });

  it("counts a seat's DONE once another has settled that its turn was refused, of which nobody but that one knows", async () => {
    // Both change the same line. codex-2 is told that its turn is not in; codex-1, which hears nothing of that, says DONE.
    const turns: Record<string, number> = {};
    let merged = false;
    const { workspace, told, log, result } = await ownRun(async (name, copy, say) => {
      const turn = (turns[name] = (turns[name] ?? 0) + 1);
      if (name === "codex-1") {
        if (turn === 1) await writeFile(join(copy, "f.txt"), "one\ntwo by codex-1\n");
        else say("DONE");
        return;
      }
      if (turn === 1) {
        while (!git(copy.replace(/\.seats\/.*$/u, ""), "log", "--format=%s").includes("codex-1: turn 1")) await new Promise((resolve) => setTimeout(resolve, 20));
        await writeFile(join(copy, "f.txt"), "one\ntwo by codex-2\n");
        merged = true;
        return;
      }
      // It is told, and wakes the other while it is at it.
      say("@codex-1 how is it?");
      while ((turns["codex-1"] ?? 0) < 2) await new Promise((resolve) => setTimeout(resolve, 20));
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await writeFile(join(copy, "f.txt"), "one\ntwo by both\n");
    }, undefined, undefined, [], "literal", undefined, undefined, false, { said: "any", wakes: true });
    expect(merged).toBe(true);
    expect(told.map(({ content }) => content.split(":")[0])).toEqual(["@codex-2 your turn 1 was not merged into the team's workspace"]);
    expect(result!.ended_by).toMatchObject({ detail: "DONE" });
    expect(log.join("")).toMatch(/goal: #\d+ counts once (?:codex-2's work|the work of codex-1 and codex-2) is in the workspace\n/u);
    expect(await readFile(join(workspace, "f.txt"), "utf8")).toBe("one\ntwo by both\n");
    expect(result!.workspaces!.not_in).toEqual([]);
  });

  it("merges no turn that broke off, but the whole of it once it was tried again and has ended", async () => {
    // The harness is killed halfway, by the machine say; the same prompt again, and it finishes.
    const seen: string[] = [];
    let turns = 0;
    const { workspace, merges, result } = await ownRun(async (name, copy) => {
      if (name === "codex-2") return;
      turns += 1;
      seen.push(git(copy.replace(/\.seats\/.*$/u, ""), "ls-files"));
      await writeFile(join(copy, turns === 1 ? "half.txt" : "whole.txt"), "x\n");
      if (turns === 1) throw Object.assign(new Error("killed"), { exits: 137 });
    }, undefined, undefined, [], "literal", undefined, undefined, false, { done: () => turns === 2 });
    expect(seen).toEqual(["f.txt\n", "f.txt\n"]);
    expect(merges.filter(({ seat, outcome }) => seat === "codex-1" && outcome === "merged").map(({ turn }) => turn)).toEqual([2]);
    expect(git(workspace, "ls-files").trim().split("\n")).toEqual(["f.txt", "half.txt", "whole.txt"]);
    expect(result!.workspaces!.not_in).toEqual([]);
  });

  it("keeps a turn that broke off and was not tried again with its seat, and says so", async () => {
    const { workspace, log, result } = await ownRun(async (name, copy) => {
      if (name === "codex-2") return;
      await writeFile(join(copy, "half.txt"), "x\n");
      throw Object.assign(new Error("killed"), { exits: 137 });
    }, undefined, undefined, [], "literal", undefined, undefined, false, { said: "any", done: () => false, clock: true, until: ["said /^DONE\\b/", "after 1m"] });
    expect(result!.ended_by!.trigger).toBe("after 1m");
    expect(git(workspace, "ls-files")).toBe("f.txt\n");
    expect(result!.workspaces!.not_in).toMatchObject([{ seat: "codex-1", outcome: "cut", files: ["half.txt"] }]);
    // On a busy machine the end comes while it is being tried again.
    expect(log.join("")).toMatch(/what codex-1 changed in half\.txt \((?:its last turn broke off|the end of the run cut its last turn short)\)/u);
  });

  it("merges a turn that --turn-limit ended, as that is how long a turn is, and says so in the record", async () => {
    let turns = 0;
    const { workspace, out, merges } = await ownRun(async (name, copy) => {
      if (name === "codex-2" || (turns += 1) > 1) return;
      await writeFile(join(copy, "so far.txt"), "x\n");
      throw Object.assign(new Error("its time is up"), { exits: 124 });
    }, undefined, undefined, [], "literal", undefined, undefined, false, { turnLimitMs: 60_000, done: () => turns === 1 });
    expect(merges.find(({ seat }) => seat === "codex-1")).toMatchObject({ turn: 1, outcome: "merged", limit: true, files: ["so far.txt"] });
    expect(git(workspace, "ls-files").trim().split("\n")).toEqual(["f.txt", "so far.txt"]);
    const wakes = (await readFile(join(out, "wakes.ndjson"), "utf8")).trim().split("\n").map((entry) => JSON.parse(entry) as { seat: string; exit_code: number });
    // Not a failure: the seat is not tried again with the same prompt, and the record says that the limit ended the turn.
    expect(wakes.filter(({ seat }) => seat === "codex-1")).toHaveLength(1);
    expect(wakes.find(({ seat }) => seat === "codex-1")).toMatchObject({ exit_code: 124, failed: false, turn_limit: true });
  });

  it("counts DONE of a seat whose work did not go in once it has settled that, and with --said-by all only when everyone's is in", async () => {
    // Both change the same line and say DONE in their first turn: the one that is told settles it, and says nothing more.
    const turns: Record<string, number> = {};
    const { workspace, told, result } = await ownRun(async (name, copy, say) => {
      turns[name] = (turns[name] ?? 0) + 1;
      if (turns[name] === 1) {
        await writeFile(join(copy, "f.txt"), `one\ntwo by ${name}\n`);
        say("DONE");
      } else await writeFile(join(copy, "f.txt"), "one\ntwo by both\n");
    }, undefined, undefined, [], "literal", undefined, undefined, false, { said: "all", wakes: true });
    expect(result!.ended_by!.trigger).toBe("said /^DONE\\b/");
    expect(told).toHaveLength(1);
    expect(Object.values(turns).sort()).toEqual([1, 2]);
    expect(await readFile(join(workspace, "f.txt"), "utf8")).toBe("one\ntwo by both\n");
    expect(result!.workspaces!.not_in).toEqual([]);
  }, 30_000);

  it("counts DONE of a turn that was held up behind the one before it once that turn is in too, not only the one before", async () => {
    // codex-1's second turn breaks the check and ends, with its DONE, while the first is still being checked.
    let turns = 0;
    const { workspace, told, result } = await ownRun(async (name, copy, say) => {
      if (name === "codex-2") return;
      turns += 1;
      if (turns === 1) {
        await writeFile(join(copy, "one.txt"), "1\n");
        say("@codex-1 and now the second part");
      } else if (turns === 2) {
        await writeFile(join(copy, "two.txt"), "2\n");
        await writeFile(join(copy, "broken"), "");
        say("DONE");
      } else await rm(join(copy, "broken"));
    }, undefined, undefined, ["sleep 1; test ! -e broken"], "literal", undefined, undefined, false, { said: "any", wakes: true });
    expect(result!.ended_by!.trigger).toBe("said /^DONE\\b/");
    expect(told.map(({ content }) => content.split(":")[0])).toEqual(["@codex-1 your turn 2 was not merged into the team's workspace"]);
    expect(turns).toBe(3);
    expect(git(workspace, "ls-files").trim().split("\n")).toEqual(["f.txt", "one.txt", "two.txt"]);
    expect(result!.workspaces).toEqual({ kind: "own", not_in: [] });
  });

  it("counts DONE of a seat that leaves a refusal as it is, and says at the end what is not in the workspace and where it is", async () => {
    let turns = 0;
    const { workspace, out, log, result } = await ownRun(async (name, copy, say) => {
      if (name === "codex-2") return;
      await writeFile(join(copy, "broken"), "");
      if ((turns += 1) === 1) say("DONE");
    }, undefined, undefined, ["test ! -e broken"], "literal", undefined, undefined, false, { said: "any", wakes: true });
    expect(turns).toBe(2);
    const kept = `refs/seats/${ROOM}/codex-1`, not_in = [{ seat: "codex-1", turn: 2, outcome: "check_failed", files: ["broken"], kept }];
    expect(result!.workspaces).toEqual({ kind: "own", not_in });
    expect((JSON.parse(await readFile(join(out, "episode.json"), "utf8")) as { workspaces: unknown }).workspaces).toEqual({ kind: "own", not_in });
    expect(log.join("")).toContain(`goal: not in the workspace: what codex-1 changed in broken (the merge check fails on its last turn). It is kept: git diff HEAD...${kept}\n`);
    expect(git(workspace, "diff", "--name-only", `HEAD...${kept}`)).toBe("broken\n");
  }, 30_000);

  it("does not take a turn that began without the news of a refusal for the seat's answer to it: DONE counts once a later one has settled that", async () => {
    // What wakes codex-1 for its second turn was said before its first was refused, so it hears of that a turn later.
    let turns = 0, refused = false;
    const { workspace, prompts, result } = await ownRun(async (name, copy, say) => {
      if (name === "codex-2") return;
      turns += 1;
      if (turns === 1) {
        await writeFile(join(copy, "work.txt"), "the work\n");
        await writeFile(join(copy, "broken"), "");
        say("@codex-1 go on");
      } else if (turns === 2) say("DONE");
      else await rm(join(copy, "broken"));
    }, undefined, undefined, ["test ! -e broken"], "literal", undefined, undefined, false, {
      said: "any", wakes: true, refuses: (content) => {
        refused ||= content.includes("your turn 1 was not merged");
        return false;
      },
      settles: async () => {
        while (!refused) await new Promise((resolve) => setTimeout(resolve, 10));
      },
    });
    expect(prompts.filter(({ name }) => name === "codex-1").map(({ prompt }) => prompt.includes("your turn 1 was not merged"))).toEqual([false, false, true]);
    expect(result!.ended_by).toMatchObject({ trigger: "said /^DONE\\b/", detail: "DONE" });
    expect(git(workspace, "ls-files").trim().split("\n")).toEqual(["f.txt", "work.txt"]);
    expect(result!.workspaces!.not_in).toEqual([]);
  });

  it("does not wait without end for a seat that is told its work is not in and hears nothing any more", async () => {
    // Its container is gone, say: it never takes another turn, in which it would settle that or leave it.
    let down = false, tries = 0;
    const { result } = await ownRun(async (name, copy, say) => {
      if (name === "codex-2") return;
      await writeFile(join(copy, "broken"), "");
      say("DONE");
      down = true;
    }, undefined, (args) => down && args.includes("wait") && args.includes(containerName(ROOM, "codex-1")) && (tries += 1) > 0, ["test ! -e broken"], "literal", undefined, undefined, false, { said: "any", wakes: true, clock: true });
    expect(result!.ended_by!.trigger).toBe("said /^DONE\\b/");
    expect(tries).toBeGreaterThan(1);
    expect(result!.workspaces!.not_in).toMatchObject([{ seat: "codex-1", outcome: "check_failed", files: ["broken"] }]);
  });

  it("wakes no other seat with what it tells one alone", async () => {
    // Every line wakes every seat here, as it does by default; what codex-1 is told of its turn is for codex-1.
    const turns: Record<string, number> = {};
    const { told, prompts } = await ownRun(async (name, copy) => {
      turns[name] = (turns[name] ?? 0) + 1;
      if (turns[name]! > 4) throw new Error(`${name} is woken without end`);
      if (name === "codex-1" && turns[name] === 1) await writeFile(join(copy, "broken"), "");
    }, undefined, undefined, ["test ! -e broken"], "literal", undefined, undefined, false, { wakes: true, everyone: true, done: () => turns["codex-1"] === 2 });
    expect(told).toHaveLength(1);
    expect(turns).toEqual({ "codex-1": 2, "codex-2": 1 });
    expect(prompts.filter(({ prompt }) => prompt.includes("your turn 1 was not merged")).map(({ name }) => name)).toEqual(["codex-1"]);
  }, 30_000);

  it("asks what programs in a seat's container still write to, and does not put another file in its place", async () => {
    const turns: Record<string, number> = { "codex-1": 0, "codex-2": 0 }, had: string[] = [];
    // What `ls -l` says of two open files: one read, one written.
    const link = (rights: string, fd: number) => `${rights} 1 agent agent 64 Dec 27 10:00 ${fd} -> /workspace/f.txt\n`;
    const { prompts, calls } = await ownRun(async (name, copy, say) => {
      const turn = (turns[name] = turns[name]! + 1);
      if (name === "codex-1") return void had.push(await readFile(join(copy, "f.txt"), "utf8"));
      if (turn > 1) {
        // Once its last turn is in. While git puts the new file in the place of the old one, there is none for a moment.
        const main = join(copy.slice(0, copy.indexOf(".seats")), "f.txt");
        while ((await readFile(main, "utf8").catch(() => null)) !== `one\ntwo ${turn - 1}\n`) await new Promise((wait) => setTimeout(wait, 10));
        say("@codex-1 look");
        while (turns["codex-1"]! < turn) await new Promise((wait) => setTimeout(wait, 10));
      }
      if (turn === 3) return;
      await writeFile(join(copy, "f.txt"), `one\ntwo ${turn}\n`);
      say("@codex-2 go on");
    }, undefined, undefined, [], "literal", undefined, undefined, false, {
      wakes: true, done: () => turns["codex-1"] === 3,
      answers: (args) => args.at(-1)!.startsWith("ls -l /proc/") ? link("lr-x------", 3) + (turns["codex-1"] === 2 ? link("l-wx------", 5) : "") : undefined,
    });
    expect(had).toEqual(["one\ntwo\n", "one\ntwo 1\n", "one\ntwo 1\n"]);
    const heard = prompts.filter(({ name }) => name === "codex-1").map(({ prompt }) => prompt.includes("is not in your workspace yet: they changed f.txt, which a program you left running still writes to"));
    expect(heard).toEqual([false, false, true]);
    const looks = calls.filter((args) => args.at(-1)!.startsWith("ls -l /proc/"));
    expect(looks.map((args) => [args.includes(containerName(ROOM, "codex-1")), args[args.indexOf("--user") + 1]])).toEqual(Array(2).fill([true, calls.find((args) => args.includes("codex") && args[0] === "exec")!.at(calls.find((args) => args.includes("codex") && args[0] === "exec")!.indexOf("--user") + 1)]));
  }, 30_000);

  it("moves what git ignores out of the copies into the record, but no .env and nothing a tool makes again", async () => {
    const { workspace, out, log, result } = await ownRun(async (name, copy) => {
      if (name === "codex-2") return;
      const upper = copy.replace("/sim/", "/").concat("/upper");
      // The fake's copies are no overlays: what a seat writes is put into its layer here.
      for (const dir of [copy, upper]) {
        for (const folder of ["checkpoints", "app/node_modules/left-pad", ".sharednet"]) await mkdir(join(dir, folder), { recursive: true });
        // What the CLI notes for its seat says itself that git is to ignore it.
        await writeFile(join(dir, ".sharednet", ".gitignore"), "*\n");
        await writeFile(join(dir, ".sharednet", "room.json"), "{}\n");
        await writeFile(join(dir, "checkpoints", "step 9.pt"), "weights\n");
        await writeFile(join(dir, "app", "node_modules", "left-pad", "index.js"), "");
        // As a build puts the key beside what it made.
        for (const name of [".env", ".env~", ".env.example"]) await writeFile(join(dir, "checkpoints", name), "KEY=1\n");
        await writeFile(join(dir, ".env"), "KEY=1\n");
        await writeFile(join(dir, "app", "code.js"), "//\n");
      }
    }, undefined, undefined, [], "literal", undefined, undefined, false, { before: async (dir) => {
      await writeFile(join(dir, ".gitignore"), "checkpoints/\nnode_modules/\n.env\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "ignores");
    } });
    const folder = join(out, "agents", "codex-1", "ignored");
    expect(await readFile(join(folder, "checkpoints", "step 9.pt"), "utf8")).toBe("weights\n");
    expect([await readdir(folder), (await readdir(join(folder, "checkpoints"))).sort()]).toEqual([["checkpoints"], [".env.example", "step 9.pt"]]);
    expect(result!.workspaces!.ignored).toEqual([{ seat: "codex-1", kb: expect.any(Number) as number, folder }]);
    expect(log.join("")).toContain(`(${result!.workspaces!.ignored![0]!.kb} KB: checkpoints) is in ${folder}\n`);
    expect(git(workspace, "ls-files").trim().split("\n")).toEqual([".gitignore", "app/code.js", "f.txt"]);
    await expect(access(`${workspace}.seats`)).rejects.toThrow();
  }, 30_000);

  it("starts with the goal's own file lying in the workspace, which is no work of the team's", async () => {
    const goal = await mkdtemp(join(tmpdir(), "sharednet-goal-workspaces-goal-"));
    cleanup.push(goal);
    const files: string[] = [];
    const { workspace, merges, error } = await ownRun((name, copy) => writeFile(join(copy, `${name}.txt`), `${name}\n`), undefined, undefined, [], "literal", undefined, undefined, false, {
      files,
      before: async (dir) => {
        await writeFile(join(dir, "goal.md"), "Find and fix the bugs.\n");
        files.push(join(dir, "goal.md"), join(goal, "elsewhere.md"));
      },
    });
    expect(error).toBeNull();
    expect(merges.slice(0, 2).map((merge) => merge.outcome)).toEqual(["merged", "merged"]);
    expect(git(workspace, "ls-files").trim().split("\n")).toEqual(["codex-1.txt", "codex-2.txt", "f.txt"]);
    expect(git(workspace, "status", "--porcelain")).toBe("?? goal.md\n");
  }, 30_000);

  it("tells a person of a run whose runner is gone while its containers still run how to stop those", async () => {
    let going = "";
    const { workspace } = await ownRun(async (_, copy) => { going = readFileSync(join(copy.replace(/\.seats\/.*$/u, ".seats"), ".room"), "utf8"); }, undefined, (args) => {
      if (args[0] === "stop") throw new Error("the machine went away");
      return false;
    });
    const file = join(`${workspace}.seats`, ".room"), [room, mark] = going.split("\n"), parts = mark!.split(" ");
    expect(room).toBe(ROOM);
    // This process, which is there; then one that started at another moment with the same id, and one of another boot; and what a run leaves there that has ended by itself.
    for (const [as, gone] of [[parts, false], [[...parts.slice(0, 3), "1"], true], [["another-boot", ...parts.slice(1)], true], [[readFileSync(file, "utf8").split("\n")[1]!], true]] as const) {
      writeFileSync(file, `${room}\n${as.join(" ")}\n`);
      const { error } = await ownRun(async () => undefined, undefined, undefined, [], "literal", undefined, workspace, false, { answers: (args) => (args[0] === "inspect" ? "true\n" : undefined) });
      expect(String(error)).toMatch(gone ? /broke off: its containers still run, and nothing watches them\. Stop them with\n {2}docker ps -aq --filter name=/u : /Another run is working on this workspace/u);
    }
  }, 30_000);

  it("gives the runner's git the person's own ignore file, and the records of earlier runs to nobody", async () => {
    const home = await mkdtemp(join(tmpdir(), "sharednet-goal-workspaces-home-"));
    cleanup.push(home);
    await writeFile(join(home, "ignore"), ".idea/\n");
    const seen: string[] = [];
    let handed = "";
    const { workspace, calls, merges, error } = await ownRun(async (name, copy) => {
      seen.push(...(await readdir(join(copy, "runs")).catch(() => [])).filter((entry) => existsSync(join(copy, "runs", entry, "room.ndjson"))));
      seen.push(...await readdir(join(copy, "earlier-rooms")));
      await writeFile(join(copy, `${name}.txt`), `${name}\n`);
    }, undefined, undefined, [], "literal", undefined, undefined, true, {
      gitIgnore: join(home, "ignore"),
      // One the person has committed is a folder like any other.
      before: async (dir) => {
        for (const record of ["rom_Committed1", "rom_Earlier001"]) {
          await mkdir(join(dir, "runs", record), { recursive: true });
          await writeFile(join(dir, "runs", record, "room.ndjson"), "{}\n");
        }
        git(dir, "add", "runs/rom_Committed1");
        git(dir, "commit", "-q", "-m", "a record");
        // What a resumed run wrote there for its seats to read.
        await mkdir(join(dir, "earlier-rooms"));
        await writeFile(join(dir, "earlier-rooms", "rom_Earlier001.md"), "what was said\n");
      },
      answers: (args, dir) => {
        if (args[0] === "run" && args.includes(mergesContainer(ROOM))) handed = readFileSync(join(`${dir}.seats`, ".ignore"), "utf8");
        return undefined;
      },
    });
    expect(error).toBeNull();
    expect(handed).toBe(".idea/\n");
    const gits = calls.find((args) => args[0] === "run" && args.includes(mergesContainer(ROOM)))!;
    expect(gits).toEqual(expect.arrayContaining([`${workspace}.seats/.ignore:/etc/sharednet-ignore:ro`, "GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=core.excludesFile", "GIT_CONFIG_VALUE_0=/etc/sharednet-ignore"]));
    expect([...new Set(seen)]).toEqual(["rom_Committed1", "rom_Earlier001.md"]);
    expect(merges.slice(0, 2).map((merge) => merge.outcome)).toEqual(["merged", "merged"]);
    await access(join(workspace, "runs", "rom_Earlier001", "room.ndjson"));
    expect(git(workspace, "ls-files", "runs", "earlier-rooms").trim()).toBe("runs/rom_Committed1/room.ndjson");
  }, 30_000);

  it("has git work in a folder that is another user's, and leaves nothing in its repository that its owner cannot write", async () => {
    const { workspace, calls } = await ownRun(async () => undefined);
    const container = mergesContainer(ROOM), asRoot = calls.filter((args) => args[0] === "exec" && args[2] === "root");
    const trusts = asRoot[0]!, gives = asRoot.find((args) => args.at(-3)?.startsWith("cd .git"))!;
    const trust = (where: string) => ["exec", "--user", "root", where, "git", "config", "--system", "--add", "safe.directory", "*"];
    expect(trusts).toEqual(trust(container));
    // The agents' own git, too: with own, they settle a conflict with it. And that of a check.
    for (const seat of ["codex-1", "codex-2", undefined]) expect(asRoot).toContainEqual(trust(containerName(ROOM, seat)));
    // Before the runner's git does anything there, and after it has done all.
    const gits = calls.flatMap((args, at) => (args[0] === "exec" && args.includes(container) && args.at(-1)!.includes("git ") && !asRoot.includes(args) ? [at] : []));
    expect(calls.indexOf(trusts)).toBeLessThan(gits[0]!);
    expect(calls.indexOf(gives)).toBeGreaterThan(gits.at(-1)!);
    expect(gives.slice(0, 7)).toEqual(["exec", "--user", "root", "--workdir", "/main", container, "sh"]);
    // What it runs, as one who may only give files to themselves: all is theirs already, and nothing is touched.
    const me = String(process.getuid!()), ran = spawnSync("sh", ["-c", gives[8]!, "sh", me], { cwd: workspace, encoding: "utf8" });
    expect([ran.status, ran.stdout, ran.stderr]).toEqual([0, "", ""]);
    expect(spawnSync("sh", ["-c", gives[8]!, "sh", me], { cwd: tmpdir() }).status).toBe(0);
  }, 30_000);

  it("goes on when one seat's last turn cannot be merged, and says so", async () => {
    // The checks' container answers nothing about codex-2's copy once its turns are over.
    let stopped = false;
    const { log, merges, error } = await ownRun((name, copy) => writeFile(join(copy, `${name}.txt`), `${name}\n`), undefined, (args) => {
      if (args[0] === "stop") stopped = true;
      if (stopped && args.at(-1)?.includes("codex-2") && args.at(-1)?.includes("grep -qE")) throw new Error("the shell went away");
      return false;
    });
    expect(error).toBeNull();
    expect(log.join("")).toContain("goal: codex-2's last turn was not merged (the shell went away)");
    expect(merges.filter(({ seat }) => seat === "codex-1")).toHaveLength(2);
  }, 30_000);

  it("runs with its record inside the workspace, as the CLI's own folders have it, and gives no seat a copy of that", async () => {
    const seen: string[] = [];
    const { workspace, merges, error } = await ownRun(async (name, copy) => {
      seen.push(...(await readdir(join(copy, "runs", ROOM)).catch(() => [])));
      await writeFile(join(copy, `${name}.txt`), `${name}\n`);
    }, undefined, undefined, ["test ! -e broken"], "literal", undefined, undefined, true);
    expect(error).toBeNull();
    expect(seen).toEqual([]);
    expect(merges.slice(0, 2).map((merge) => merge.outcome)).toEqual(["merged", "merged"]);
    expect(git(workspace, "ls-tree", "-r", "--name-only", "HEAD").trim().split("\n")).toEqual(["codex-1.txt", "codex-2.txt", "f.txt"]);
    await access(join(workspace, "runs", ROOM, "merges.ndjson"));
  }, 30_000);

  it("keeps the copies when a seat's work cannot be kept in the repository, and says why and where", async () => {
    const { workspace, log, merges, error, result } = await ownRun(async (name, copy) => {
      await writeFile(join(copy, `${name}.txt`), `${name}\n`);
      // A repository without a commit inside its copy: git takes nothing of the turn.
      if (name === "codex-2") git(copy, "init", "-q", "service");
      if (name === "codex-2") await writeFile(join(copy, "service", "server.js"), "the work\n");
    });
    expect(error).toBeNull();
    expect(merges.filter(({ seat }) => seat === "codex-2").every(({ outcome }) => outcome === "refused")).toBe(true);
    expect(await readFile(join(`${workspace}.seats`, "sim", "codex-2", "service", "server.js"), "utf8")).toBe("the work\n");
    expect(log.join("")).toMatch(new RegExp(`their copies stay in ${workspace}\\.seats[^]*codex-2: service is a git repository of its own inside the workspace`));
    expect(log.join("")).not.toContain("  codex-1:");
    // What it did beside that is named, and kept like any other.
    expect(result!.workspaces!.not_in).toMatchObject([{ seat: "codex-2", outcome: "refused", files: ["codex-2.txt", "service"], copy: join(`${workspace}.seats`, "codex-2", "upper") }]);
    expect(git(workspace, "show", `refs/seats/${ROOM}/codex-2:codex-2.txt`)).toBe("codex-2\n");
  }, 30_000);

  it("leaves nothing behind when it cannot start", async () => {
    const { workspace, calls, error } = await ownRun(async () => undefined, () => false, (args) => args[0] === "run" && args.includes(containerName(ROOM, "codex-2")));
    expect(String(error)).toContain("codex-2's container did not start");
    expect(calls.find((args) => args[0] === "volume" && args[1] === "rm")).toBeDefined();
    await expect(access(`${workspace}.seats`)).rejects.toThrow();
  }, 30_000);

  it("says what the copies need where Docker cannot mount them, as Docker Desktop cannot", async () => {
    const no = "docker: Error response from daemon: error while mounting volume '/var/lib/docker/volumes/x/_data': failed to mount local volume: mount overlay: no such file or directory";
    const { workspace, error } = await ownRun(async () => undefined, undefined, (args) => args[0] === "run" && args.includes("--detach") && args.some((arg) => arg.endsWith("-codex-1-workspace:/seats/codex-1")) ? no : false);
    expect(String(error)).toMatch(/The container in which turns are merged did not start: docker: .* no such file or directory\nEach seat's copy is an overlay .* needs Docker running on Linux itself/);
    await expect(access(`${workspace}.seats`)).rejects.toThrow();
  }, 30_000);

  it("under standing claims, the default, goes on until every turn is merged", async () => {
    // Both seats say DONE while their turns are still being checked.
    const { workspace, calls, merges, error } = await ownRun((name, copy) => writeFile(join(copy, `${name}.txt`), `${name}\n`), undefined, undefined, ["sleep 0.5"], "standing");
    expect(error).toBeNull();
    expect(merges.filter(({ turn, outcome }) => turn === 1 && outcome === "merged").map(({ seat }) => seat).sort()).toEqual(["codex-1", "codex-2"]);
    expect(git(workspace, "ls-tree", "--name-only", "HEAD").trim().split("\n")).toEqual(["codex-1.txt", "codex-2.txt", "f.txt"]);
    // Before the containers stop, main has moved past where it was marked at the start: a check has passed.
    const before = calls.slice(0, calls.findIndex((args) => args[0] === "stop"));
    expect(before.filter((args) => args.at(-1)!.includes("'update-ref' 'refs/sharednet/main'")).length).toBeGreaterThan(1);
  });

  it("keeps a turn the end of the run cuts short with its seat, and merges none of it", async () => {
    const { workspace, merges } = await ownRun((name, copy) => writeFile(join(copy, `${name}.txt`), `half of ${name}\n`), (name) => name === "codex-2");
    expect(merges.map((merge) => [merge.seat, merge.turn, merge.outcome])).toEqual([["codex-1", 1, "merged"], ["codex-1", 1, "nothing"], ["codex-2", 1, "cut"]]);
    expect(git(workspace, "diff", "--name-only", "HEAD~1")).toBe("codex-1.txt\n");
    expect(git(workspace, "show", `refs/seats/${ROOM}/codex-2:codex-2.txt`)).toBe("half of codex-2\n");
  }, 30_000);

  it("with a merge check, merges a turn the end cuts short too, and undoes at the end what the hand-in check fails on", async () => {
    // The check also writes into a file of git's; what it does there is looked at after it, not before.
    const { workspace, merges, log, result } = await ownRun((name, copy) => writeFile(join(copy, `${name}.txt`), `half of ${name}\n`), (name) => name === "codex-2", () => false, ["test ! -e broken", "echo checked >> f.txt; test ! -e codex-1.txt"]);
    expect(merges.map((merge) => [merge.seat, merge.turn, merge.outcome])).toEqual([["codex-1", 1, "merged"], ["codex-1", 1, "nothing"], ["codex-2", 1, "merged"], ["codex-1", 1, "undone"], ["runner", 0, "handed_in"]]);
    expect(git(workspace, "ls-files")).toBe("codex-2.txt\nf.txt\n");
    const kept = `refs/seats/${ROOM}/codex-1`, said = log.join("");
    expect(git(workspace, "show", `${kept}:codex-1.txt`)).toBe("half of codex-1\n");
    expect(result!.workspaces).toEqual({ kind: "own", hand_in: "undone", undone: [{ seat: "codex-1", turn: 1 }], not_in: [{ seat: "codex-1", turn: 1, outcome: "undone", files: ["codex-1.txt"], kept }] });
    expect(said).toMatch(/goal: `echo checked .*` failed on the workspace as the run ended, so a turn was taken out again until it passed: codex-1's turn 1\. As the run ended, the workspace is refs\/sharednet\/ended\n/u);
    expect(said).toContain(`goal: not in the workspace: what codex-1 changed in codex-1.txt (it was taken out again). It is kept: git diff HEAD...${kept}\n`);
    // It ran in the runner's own copy: the workspace hears nothing of that.
    expect([await readFile(join(workspace, "f.txt"), "utf8"), git(workspace, "status", "--short")]).toEqual(["one\ntwo\n", ""]);
    expect(said).not.toContain("refs/sharednet/changed");
  });

  it("says that the hand-in check never passed when it fails without the team's work too, and undoes nothing for it", async () => {
    const { workspace, merges, log, result } = await ownRun((name, copy) => writeFile(join(copy, `${name}.txt`), `${name}\n`), undefined, undefined, [undefined, "test -e never"]);
    expect(merges.at(-1)).toMatchObject({ seat: "runner", outcome: "never_passed" });
    expect(result!.workspaces).toEqual({ kind: "own", hand_in: "never_passed", not_in: [] });
    expect(log.join("")).toContain("goal: `test -e never` fails on the workspace as the run ended, and as it started, so no turn was undone for it\n");
    expect(git(workspace, "ls-files").trim().split("\n")).toEqual(["codex-1.txt", "codex-2.txt", "f.txt"]);
  });

  it("keeps the seats' last states of a Room's next goal beside those of the one before", async () => {
    const [first, next] = [`refs/seats/${ROOM}`, `refs/seats/${ROOM}-goal-9`];
    const { workspace } = await ownRun((name, copy) => writeFile(join(copy, `${name}.txt`), "of the first goal\n"));
    const again = await ownRun((name, copy) => writeFile(join(copy, `${name}.txt`), "of the next\n"), undefined, undefined, [], "literal", undefined, workspace, false, { goal: 9 });
    expect(again.error).toBeNull();
    expect(git(workspace, "for-each-ref", "--format=%(refname)", "refs/seats").trim().split("\n").sort()).toEqual([`${next}/codex-1`, `${next}/codex-2`, `${first}/codex-1`, `${first}/codex-2`]);
    expect([first, next].map((run) => git(workspace, "show", `${run}/codex-1:codex-1.txt`))).toEqual(["of the first goal\n", "of the next\n"]);
  });

  it("writes nothing into a branch the person has switched the workspace to, and says where the work is", async () => {
    const { workspace, log, result } = await ownRun(async (name, copy) => {
      if (name === "codex-2") return;
      git(copy.replace(/\.seats\/.*$/u, ""), "checkout", "-q", "-b", "mine");
      await writeFile(join(copy, "work.txt"), "the work\n");
    });
    expect([git(workspace, "log", "--format=%s", "-1", "mine"), git(workspace, "log", "--format=%s", "-1", "main"), git(workspace, "status", "--porcelain")]).toEqual(["base\n", "base\n", ""]);
    expect(git(workspace, "show", `refs/seats/${ROOM}/codex-1:work.txt`)).toBe("the work\n");
    const away = "the workspace is now on the branch mine, and the team's work goes to main";
    expect(log.join("")).toContain(away);
    expect(result!.workspaces!.not_in).toMatchObject([{ seat: "codex-1", outcome: "refused", files: ["work.txt"] }]);
    expect(log.join("")).toContain("what codex-1 changed in work.txt (its last turn could not go in)");
  });

  it("begins the next seat's turn of a relay once the one before has gone in, however long its check takes, and tells it nothing of a Room", async () => {
    const saw: Record<string, string[]> = {};
    const { workspace, prompts, merges, error } = await ownRun(async (name, copy) => {
      (saw[name] ??= []).push((await readdir(copy)).filter((file) => file.startsWith("codex-")).sort().join(","));
      await writeFile(join(copy, `${name}-${saw[name]!.length}.txt`), "found\n");
    }, undefined, undefined, ["sleep 0.5"], "literal", undefined, undefined, false, { firstTurn: "relay", done: () => saw["codex-1"]?.length === 2 && saw["codex-2"]?.length === 2 });
    expect(error).toBeNull();
    // Each its first turn apart, one after the other; then both, in the Room, with what both have found.
    expect(prompts.map(({ name, prompt }) => [name, prompt.includes("SharedNet Room")]).slice(0, 2)).toEqual([["codex-1", false], ["codex-2", false]]);
    expect(prompts.slice(2).every(({ prompt }) => prompt.includes("SharedNet Room") && prompt.includes("Your /workspace is your own copy of the team's"))).toBe(true);
    expect(saw).toEqual({ "codex-1": ["", "codex-1-1.txt,codex-2-1.txt"], "codex-2": ["codex-1-1.txt", "codex-1-1.txt,codex-2-1.txt"] });
    expect(merges.slice(0, 2).map(({ seat, turn, outcome }) => [seat, turn, outcome])).toEqual([["codex-1", 1, "merged"], ["codex-2", 1, "merged"]]);
    expect(git(workspace, "ls-files").trim().split("\n")).toEqual(["codex-1-1.txt", "codex-1-2.txt", "codex-2-1.txt", "codex-2-2.txt", "f.txt"]);
  }, 30_000);

  it("does not keep a seat waiting for its merge: it goes on while the check runs", async () => {
    // The merge check passes only once both seats have gone on to wait for messages.
    const flags = await mkdtemp(join(tmpdir(), "sharednet-goal-workspaces-flags-"));
    cleanup.push(flags);
    const waits = new Set<string>();
    const { merges } = await ownRun((name, copy) => writeFile(join(copy, `${name}.txt`), name), () => false, (args) => {
      if (args.includes("wait") && waits.add(args.find((arg) => arg.startsWith(`${containerName(ROOM)}-`))!).size === 2) writeFileSync(join(flags, "both"), "");
      return false;
    }, [`while [ ! -e '${flags}/both' ]; do sleep 0.02; done`]);
    expect(merges.slice(0, 2).map((merge) => merge.outcome)).toEqual(["merged", "merged"]);
  }, 30_000);

  it("with --merge-on commit, merges what a seat commits while its turn still runs", async () => {
    // codex-2 commits a piece and waits, in its first turn, until that piece is in the team's workspace; then the end cuts its turn short.
    const { merges } = await ownRun(async (name, copy) => {
      if (name === "codex-1") return;
      await writeFile(join(copy, "piece.txt"), "whole\n");
      git(copy, "add", "-A");
      git(copy, "commit", "-q", "-m", "piece");
      const team = copy.replace(/\.seats\/.*$/u, "");
      while (!git(team, "ls-files").includes("piece.txt")) await new Promise((resolve) => setTimeout(resolve, 20));
    }, (name) => name === "codex-2", () => false, [undefined, undefined, "commit"]);
    expect(merges.filter((merge) => merge.seat === "codex-2").map((merge) => [merge.turn, merge.outcome, merge.commit ?? false])).toEqual([[1, "merged", true], [1, "cut", false]]);
  }, 30_000);

  it("with --merge-on commit, looks for new commits while earlier ones are still being checked", async () => {
    const flags = await mkdtemp(join(tmpdir(), "sharednet-goal-workspaces-flags-"));
    cleanup.push(flags);
    const { merges } = await ownRun(async (name, copy) => {
      if (name === "codex-1") return;
      await writeFile(join(copy, "piece.txt"), "whole\n");
      git(copy, "add", "-A");
      git(copy, "commit", "-q", "-m", "piece");
      while (!existsSync(join(flags, "again"))) await new Promise((resolve) => setTimeout(resolve, 20));
    }, () => false, (args) => {
      // The check of the first commit passes only once the runner has looked again.
      if (args.at(-1)?.includes("rev-parse -q --verify HEAD || echo none") && existsSync(join(flags, "checking"))) writeFileSync(join(flags, "again"), "");
      return false;
    }, [`touch '${flags}/checking'; while [ ! -e '${flags}/again' ]; do sleep 0.02; done`, undefined, "commit"]);
    expect(merges.find((merge) => merge.commit)).toMatchObject({ seat: "codex-2", outcome: "merged" });
  }, 30_000);
});
