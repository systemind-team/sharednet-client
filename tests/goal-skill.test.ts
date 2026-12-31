import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "../packages/cli/src/cli.ts";
import { startLocalServer } from "../packages/cli/src/local.ts";

/**
 * The goal Skill's own commands, taken from its pages and run as they are written there. The server is the one the
 * client carries; only the ids, the invite and the file are filled in.
 */
const root = new URL("../", import.meta.url);
const page = (name: string) => readFile(new URL(name, root), "utf8");
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const undo of cleanup.splice(0).reverse()) await undo(); });

/** Every `npx -y sharednet@latest …` of a page, in its order: in a block, over several lines, or inside a sentence. */
const commandsOf = (text: string): string[] =>
  [...text.replace(/ *\\\n\s*/gu, " ").matchAll(/npx -y sharednet@latest ([^`\n]+)/gu)].map((match) => match[1]!.replace(/\s+#\s.*$/u, "").trim());
/** The words a shell makes of a command: what is in quotes is one word. */
const wordsOf = (command: string): string[] => [...command.matchAll(/'([^']*)'|(\S+)/gu)].map((match) => match[1] ?? match[2]!);

async function team() {
  const folder = await mkdtemp(join(tmpdir(), "sharednet-goal-skill-"));
  cleanup.push(() => rm(folder, { recursive: true, force: true }));
  const server = await startLocalServer({ hosts: ["127.0.0.1"], port: 0, db: null, stderr: () => undefined });
  cleanup.push(() => server.close());
  const goal = join(folder, "my-goal"), other = join(folder, "other");
  for (const each of [goal, other]) await mkdir(each);
  await writeFile(join(goal, "TASK.md"), "# Check table 2\n");
  await writeFile(join(goal, "check.py"), "import os, sys\nsys.exit(0 if os.path.exists('table-2.csv') else 1)\n");
  await writeFile(join(other, "table-2.csv"), "a,b\n");
  // The person's own account is in the goal's folder. An agent let in by its invite has none.
  const home = (name: string) => ({ PATH: process.env.PATH, HOME: join(folder, name), XDG_CONFIG_HOME: join(folder, name, "config"), XDG_STATE_HOME: join(folder, name, "state") });
  const env = { goal: { ...home("person"), SHAREDNET_BASE_URL: server.baseUrl, SHAREDNET_API_KEY: server.apiKey }, other: home("agent") };
  const run = async (where: "goal" | "other", command: string): Promise<string> => {
    const out: string[] = [], err: string[] = [];
    const exit = await runCli(wordsOf(command), {
      cwd: where === "goal" ? goal : other, env: env[where], stdout: (text) => out.push(text), stderr: (text) => err.push(text),
      docker: async () => ({ code: 1, stdout: "", stderr: "no Docker here" }),
    });
    expect(exit, `${command}\n${out.join("")}${err.join("")}`).toBe(0);
    return out.join("");
  };
  return { goal, run };
}

describe("the goal Skill", () => {
  it("opens a Room with a goal, lets an agent in, splits the work and ends on the check, by the commands of its page", async () => {
    const { goal, run } = await team();
    const commands = commandsOf(await page("skills/sharednet-goal/references/agents-already-open.md"));
    const take = (start: string): string => {
      const at = commands.findIndex((command) => command.startsWith(start));
      expect(at, start).toBeGreaterThanOrEqual(0);
      return commands.splice(at, 1)[0]!;
    };

    await run("goal", take("whoami"));
    const { session_id: session } = JSON.parse(await run("goal", take("session start"))) as { session_id: string };
    const { room } = JSON.parse(await run("goal", take("goal start").replace("i_…", session))) as { room: { id: string; goal: { until: string[] } } };
    expect(room.goal.until).toEqual(["check python3 check.py", "said /^DONE$/", "after 2h"]);
    const invite = JSON.parse(await run("goal", take("room invite").replace("rom_…", room.id).replace("i_…", session))) as { for_agents: string; link: string };
    expect(invite.link).toContain("/join/");

    await run("other", take("join").replace("<the line>", invite.for_agents));
    expect(await run("other", take("read"))).toContain("Check table 2");
    // The one who opened the Room hands out the part with its own session, and it reaches the agent it names.
    await run("goal", take("room post").replace("rom_…", room.id).replace("i_…", session));
    expect(await run("other", `${take("wait")} --json`)).toContain("check table 2 against its sources");
    await run("other", take("task claim"));
    await run("other", take("task done"));
    await run("other", take("say"));
    expect(JSON.parse(await run("other", take("task list")))).toMatchObject({ tasks: [{ title: "table 2", owner_name: "reviewer", status: "done" }] });
    expect(await run("other", take("upload").replace("<file>", "table-2.csv"))).toContain("table-2.csv");

    await writeFile(join(goal, "table-2.csv"), "a,b\n");
    expect(JSON.parse(await run("goal", `${take("goal watch").replace("rom_…", room.id).replace("i_…", session)} --json`))).toMatchObject({ ended_by: { trigger: "check python3 check.py" } });
    expect((await readdir(join(goal, "runs", room.id))).sort()).toEqual(["checks.ndjson", "episode.json", "room.ndjson", "workspace.git"]);
    // Every command of the page has been run.
    expect(commands).toEqual([]);
  }, 30_000);

  it("starts a team by a command the client takes, up to the Docker it needs", async () => {
    const { run } = await team();
    const commands = commandsOf(await page("skills/sharednet-goal/references/start-a-team.md"));
    const { session_id: session } = JSON.parse(await run("goal", commands.find((command) => command.startsWith("session start"))!)) as { session_id: string };
    const start = commands.find((command) => command.startsWith("goal run"))!.replace("i_…", session);
    // It is refused for the missing Docker, after its words have been read, and for nothing in them.
    await expect(run("goal", `${start} --active-turns 8 --json`)).rejects.toThrow(/docker_unavailable/u);
    await expect(run("goal", `${start.replace(`--session ${session}`, "--local")} --json`)).rejects.toThrow(/docker_unavailable/u);
  });
});

describe("the plugin", () => {
  it("is one plugin of one marketplace, with the three Skills under the names its installers are told", async () => {
    const marketplace = JSON.parse(await page(".claude-plugin/marketplace.json")) as { name: string; plugins: Array<{ name: string; source: string }> };
    const plugin = JSON.parse(await page(".claude-plugin/plugin.json")) as { name: string; version?: string };
    // `claude plugin install sharednet@sharednet`.
    expect([marketplace.name, marketplace.plugins.map((each) => [each.name, each.source])]).toEqual(["sharednet", [["sharednet", "./"]]]);
    expect(plugin.name).toBe("sharednet");
    // Without a version, Claude Code takes each commit as one, so a Skill that changed here is offered as an update.
    expect(plugin).not.toHaveProperty("version");

    const skills = (await readdir(new URL("skills/", root))).sort();
    expect(skills).toEqual(["sharednet-goal", "sharednet-room", "sharednet-swarm"]);
    for (const skill of skills) expect(await page(`skills/${skill}/SKILL.md`)).toMatch(new RegExp(`^---\nname: ${skill}\ndescription: .+\n---\n`, "u"));
  });
});
