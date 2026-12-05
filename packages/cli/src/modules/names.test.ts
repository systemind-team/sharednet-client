import { describe, expect, it } from "vitest";
import { Tree, commandOf, covers, normal, pointedAt, resolve, runs } from "./names.ts";

/** The name tree (`--view names`): one rule for what a name covers, and how a claim's words and a command's paths are read. */
const tree = new Tree([
  "lib/system/io.nim", "lib/system/ansi_c.nim", "lib/pure/strutils.nim", "lib/pure/os.nim", "compiler/sem.nim",
  "config/config.go", "plumbing/format/config/decoder.go", "plumbing/format/config/encoder.go", "doc/intro.md", "tests/io/tio.nim", "lib/tests/t1.nim",
]);

describe("the name tree", () => {
  it("covers a path that holds the name as whole parts in a row, anywhere in it", () => {
    expect(covers("lib/system", "lib/system/io.nim")).toBe(true);
    expect(covers("bace", "data/bace/x.csv")).toBe(true);
    expect(covers("bace", "work/codex-3/bace/out.csv")).toBe(true);
    expect(covers("io", "lib/system/io.nim")).toBe(false);
    expect(covers("system/io.nim", "lib/system/io.nim")).toBe(true);
    expect(covers("lib/io.nim", "lib/system/io.nim")).toBe(false);
    expect(covers("", "lib")).toBe(false);
    expect(runs("a/b/c")).toEqual(["a", "a/b", "a/b/c", "b", "b/c", "c"]);
  });

  it("keeps names relative to the workspace, under any name it goes by; the whole tree is the empty name", () => {
    expect(normal("/workspace/lib/pure/os.nim:12")).toBe("lib/pure/os.nim");
    expect(normal("/go-git/config/", ["/workspace", "/go-git"])).toBe("config");
    expect(normal("./config/...")).toBe("config");
    expect(normal("`lib/pure/os.nim`.")).toBe("lib/pure/os.nim");
    expect([normal("."), normal("./..."), normal("/workspace")]).toEqual(["", "", ""]);
    expect(normal("/tmp/x")).toBeNull();
  });

  it("says where a name lands, with the files under each place", () => {
    expect(tree.places("config")).toEqual([{ place: "plumbing/format/config", files: 2 }, { place: "config", files: 1 }]);
    expect(tree.places("tests")).toEqual([{ place: "lib/tests", files: 1 }, { place: "tests", files: 1 }]);
    expect(tree.places("io")).toEqual([{ place: "tests/io", files: 1 }]);
    expect(tree.children("")).toEqual(["compiler", "config", "doc", "lib", "plumbing", "tests"]);
    expect(tree.children("lib")).toEqual(["lib/pure", "lib/system", "lib/tests"]);
  });

  it("reads a claim's first path in the tree as its name, or a plain word that is the whole claim; landing once, its whole path; the rest a note", () => {
    expect(resolve("Audit strutils.nim", tree)).toEqual({ name: "lib/pure/strutils.nim", places: [{ place: "lib/pure/strutils.nim", files: 1 }], note: "Audit" });
    // Two places: the word covers both, and the claim is told of each.
    expect(resolve("config", tree)).toMatchObject({ name: "config", note: "" });
    expect(resolve("config", tree).places).toHaveLength(2);
    expect(resolve("config/", tree)).toMatchObject({ name: "config" });
    // In a sentence a plain word is a word, not the directory of that name; a path is a path wherever it stands.
    expect(resolve("Audit the config package", tree)).toEqual({ name: "Audit the config package", places: [], note: "" });
    expect(resolve("config in plumbing/format", tree)).toMatchObject({ name: "plumbing/format", note: "config in" });
    // No word in the tree: a name of the agent's own.
    expect(resolve("Write the summary", tree)).toEqual({ name: "Write the summary", places: [], note: "" });
  });

  it("takes a command to open the paths it names, never a command over the whole tree", () => {
    expect(pointedAt("sed -n 1,80p lib/system/io.nim", tree)).toEqual(["lib/system/io.nim"]);
    expect(pointedAt("go test ./config/... && cat /workspace/doc/intro.md", tree)).toEqual(["config", "doc/intro.md"]);
    expect(pointedAt("grep -rn readLine .", tree)).toEqual([]);
    expect(pointedAt("go test ./...", tree)).toEqual([]);
    expect(pointedAt("cat /tmp/lib/pure/os.nim", tree)).toEqual([]);
    expect(pointedAt("rg config", tree)).toEqual(["config"]);
    // Saying or claiming a path is not looking at it.
    expect(pointedAt(`/bin/bash -lc 'sharednet say "lib/pure/os.nim is off" && cat doc/intro.md; sharednet task claim compiler/sem.nim'`, tree)).toEqual(["doc/intro.md"]);
    expect(commandOf(JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "bash -lc 'cat lib/pure/os.nim'" } }))).toBe("bash -lc 'cat lib/pure/os.nim'");
    expect(commandOf(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/workspace/doc/intro.md" } }, { type: "tool_use", name: "Edit", input: { file_path: "/workspace/x" } }] } }))).toBe("/workspace/doc/intro.md");
    expect(commandOf(JSON.stringify({ type: "item.completed", item: { type: "file_change", changes: [] } }))).toBeNull();
  });
});
