import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { goalRunFlags, indexed, problems, readHead, readPages } from "./module-docs.mjs";

const docs = fileURLToPath(new URL("../docs", import.meta.url));

test("every option of goal run has one page, and every page names code and tests that exist", () => {
  assert.deepEqual(problems(readPages(), goalRunFlags()), []);
});

test("the index is what the pages say", () => {
  const text = readFileSync(join(docs, "modules/README.md"), "utf8");
  assert.equal(indexed(text, readPages()), text, "run node scripts/module-docs.mjs");
});

test("a page without its head, with a flag that is gone, or with a flag of another page is said by name", () => {
  const page = (path, head) => ({ path, head: { name: "a", module: "team", description: "d", flags: "--a", default: "off", code: "x", tests: "y", ...head } });
  assert.deepEqual(problems([page("team/a.md", {})], ["--a"], () => true), []);
  assert.match(problems([page("team/a.md", { description: "" })], ["--a"], () => true)[0], /team\/a\.md: its head has no description/);
  assert.match(problems([page("team/a.md", { flags: "--b" })], [], () => true)[0], /goal run has no --b/);
  assert.match(problems([page("team/a.md", {}), page("team/b.md", { name: "b" })], ["--a"], () => true)[0], /--a is on two pages/);
  assert.match(problems([], ["--new"], () => true)[0], /--new has no page/);
  assert.equal(readHead('---\nname: a\ndefault: "off: all \\"x\\""\n---\n').default, 'off: all "x"');
});

test("links between the pages lead to a file and to a heading in it", () => {
  const files = readdirSync(docs, { recursive: true }).filter((file) => /^(modules|recipes)\/.*\.md$|^README\.md$|^local-server\.md$/u.test(file)).map((file) => join(docs, file));
  const slug = (title) => title.toLowerCase().replace(/[`*]/gu, "").replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/\s/gu, "-");
  const lost = [];
  for (const file of [...files, join(docs, "../README.md")]) {
    const text = readFileSync(file, "utf8").replace(/```.*?```/gsu, "");
    for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/gu)) {
      if (/^[a-z]+:/u.test(target)) continue;
      const [path, anchor] = target.split("#"), there = path ? join(dirname(file), path) : file;
      if (!existsSync(there)) lost.push(`${file}: ${target}`);
      else if (anchor && there.endsWith(".md")) {
        const titles = [...readFileSync(there, "utf8").replace(/```.*?```/gsu, "").matchAll(/^#+ (.*)$/gmu)].map(([, title]) => slug(title));
        if (!titles.includes(anchor)) lost.push(`${file}: ${target}`);
      }
    }
  }
  assert.deepEqual(lost, []);
});
