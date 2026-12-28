/**
 * The indexes of docs/modules and docs/recipes are made from the head of each page, so that a page is all there is to write.
 *
 *   node scripts/module-docs.mjs           writes both
 *   node scripts/module-docs.mjs --check   says what is wrong and exits 1
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = new URL("../", import.meta.url);
const PAGES = new URL("docs/modules/", ROOT);
const RECIPES = new URL("docs/recipes/", ROOT);
const [START, END] = ["<!-- index: made by scripts/module-docs.mjs -->", "<!-- end of index -->"];

/** The seven modules in the order of a run, each with the decision it is, and what every run has. */
export const MODULES = {
  team: "Who is on the team?",
  start: "How does the goal reach the team?",
  activation: "What wakes an agent, and when does its turn end?",
  delivery: "What does an agent read when it wakes?",
  board: "What is a post, and what may an agent post?",
  stop: "When does the run end?",
  workspace: "Where does the work land?",
  core: "What does every run have?",
};
const FIELDS = ["name", "module", "description", "flags", "default", "code", "tests"];
const RECIPE_FIELDS = ["name", "description", "flags", "good_for", "tried", "by"];

export function readHead(text) {
  const head = /^---\n(.*?)\n---\n/su.exec(text)?.[1] ?? "";
  return Object.fromEntries(head.split("\n").filter(Boolean).map((line) => {
    const at = line.indexOf(": "), value = line.slice(at + 2);
    return [line.slice(0, at), value.startsWith('"') ? JSON.parse(value) : value];
  }));
}

const list = (value) => (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);

export function readPages() {
  return Object.keys(MODULES).flatMap((module) => {
    const folder = new URL(`${module}/`, PAGES);
    return existsSync(folder) ? readdirSync(folder).filter((file) => file.endsWith(".md")).sort().map((file) => ({ path: `${module}/${file}`, head: readHead(readFileSync(new URL(file, folder), "utf8")) })) : [];
  });
}

export function makeIndex(pages) {
  return Object.entries(MODULES).map(([module, decides]) => {
    const rows = pages.filter(({ path }) => path.startsWith(`${module}/`)).map(({ path, head }) => {
      const code = list(head.code).map((file) => `[${file.split("/").filter(Boolean).at(-1)}](../../${file})`).join(", ");
      return `| [${head.name}](${path})${head.since ? ` (${head.since})` : ""} | ${head.description} | ${list(head.flags).map((flag) => `\`${flag}\``).join(" ")} | ${code} |`;
    });
    return [`### ${module[0].toUpperCase()}${module.slice(1)}: ${decides[0].toLowerCase()}${decides.slice(1)}`, "", "| Page | What it changes | Flags | Code |", "| --- | --- | --- | --- |", ...rows].join("\n");
  }).join("\n\n");
}

export function readRecipes() {
  return readdirSync(RECIPES).filter((file) => file.endsWith(".md") && !["README.md", "TEMPLATE.md"].includes(file)).sort().map((file) => ({ path: file, head: readHead(readFileSync(new URL(file, RECIPES), "utf8")) }));
}

export function makeRecipeIndex(recipes) {
  return ["| Recipe | How the team works | Good for | Tried on | By |", "| --- | --- | --- | --- | --- |", ...recipes.map(({ path, head }) => `| [${head.name}](${path}) | ${head.description} | ${head.good_for} | ${head.tried} | ${head.by} |`)].join("\n");
}

export function recipeProblems(recipes, flags) {
  return recipes.flatMap(({ path, head }) => [
    ...RECIPE_FIELDS.filter((field) => !head[field]).map((field) => `recipes/${path}: its head has no ${field}`),
    ...(`${head.name}.md` === path ? [] : [`recipes/${path}: its head names ${head.name}`]),
    ...list(head.flags).filter((flag) => !flags.includes(flag)).map((flag) => `recipes/${path}: goal run has no ${flag}`),
  ]);
}

/** Every option that `goal run` takes, as its own code lists them. */
export function goalRunFlags() {
  const source = readFileSync(new URL("packages/cli/src/cli.ts", ROOT), "utf8");
  const taken = /async function goalRunCommand\(.*?assertOnlyOptions\(parsed, \[(.*?)\]\)/su.exec(source)[1];
  return [...taken.matchAll(/"([a-z-]+)"/gu)].map(([, name]) => `--${name}`);
}

/** What is wrong with the pages, in words; empty when all is well. */
export function problems(pages, flags, exists = (file) => existsSync(new URL(file, ROOT))) {
  const found = [], pageOf = new Map();
  for (const { path, head } of pages) {
    for (const field of FIELDS) if (!head[field]) found.push(`${path}: its head has no ${field}`);
    if (`${head.module}/${head.name}.md` !== path) found.push(`${path}: its head names ${head.module}/${head.name}`);
    for (const file of [...list(head.code), ...list(head.tests)]) if (!exists(file)) found.push(`${path}: there is no ${file}`);
    for (const flag of list(head.flags)) {
      if (!flags.includes(flag)) found.push(`${path}: goal run has no ${flag}`);
      if (pageOf.has(flag)) found.push(`${flag} is on two pages: ${pageOf.get(flag)} and ${path}`);
      pageOf.set(flag, path);
    }
  }
  for (const flag of flags) if (!pageOf.has(flag)) found.push(`${flag} has no page: add docs/modules/<module>/<name>.md, from docs/modules/TEMPLATE.md`);
  return found;
}

/** The index file with its table made anew. */
export function indexed(text, index) {
  const from = text.indexOf(START), to = text.indexOf(END);
  if (from === -1 || to < from) throw new Error(`an index has lost its marks: ${START} and ${END}`);
  return `${text.slice(0, from + START.length)}\n\n${index}\n\n${text.slice(to)}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pages = readPages(), recipes = readRecipes(), flags = goalRunFlags();
  const found = [...problems(pages, flags), ...recipeProblems(recipes, flags)];
  for (const [folder, index] of [[PAGES, makeIndex(pages)], [RECIPES, makeRecipeIndex(recipes)]]) {
    const file = fileURLToPath(new URL("README.md", folder)), text = readFileSync(file, "utf8"), next = indexed(text, index);
    if (!process.argv.includes("--check")) writeFileSync(file, next);
    else if (next !== text) found.push(`${file} is not up to date: run node scripts/module-docs.mjs`);
  }
  for (const line of found) console.error(line);
  if (found.length) process.exitCode = 1;
  else console.log(`${pages.length} pages, every option of goal run on one of them; ${recipes.length} recipes.`);
}
