import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { safePath } from "../src/safe-path.js";
import { branch, git, makeRepo, put, setup, temp } from "./fixtures.js";

const windowsOnly = { skip: process.platform === "win32" ? false : "a Windows-only file name rule" };

const refused = (repo, input, why = /refused path/) =>
  assert.throws(() => safePath(repo, input), why, JSON.stringify(input));

test("an ordinary path is accepted, new or existing", () => {
  const repo = makeRepo();
  assert.equal(safePath(repo, "greeting.txt").rel, "greeting.txt");
  assert.equal(safePath(repo, "new/folder/file.js").abs, path.join(repo, "new", "folder", "file.js"));
  assert.equal(safePath(repo, "app/[id]/page.js").rel, "app/[id]/page.js");
});

test("absolute paths and anything that is not a path are rejected", () => {
  const repo = makeRepo();
  for (const input of [path.join(repo, "greeting.txt"), "/etc/passwd", "C:\\x", "C:x", "\\\\host\\share\\x"]) {
    refused(repo, input);
  }
  for (const input of ["", null, 5]) refused(repo, input);
});

test("leaving the repo and dot segments are rejected", () => {
  const repo = makeRepo();
  for (const input of ["../x", "a/../../x", "a/../greeting.txt", "./greeting.txt", "a//b", ".", "..", "a/"]) {
    refused(repo, input);
  }
});

test(".git, .claude, .mcp.json and hook folders are rejected in any letter case", () => {
  const repo = makeRepo();
  for (const input of [
    ".git/config",
    ".GIT/hooks/pre-commit",
    "sub/.Git/x",
    ".claude/settings.json",
    "a/.CLAUDE/agents/x.md",
    ".mcp.json",
    "sub/.MCP.JSON",
    ".claude.json",
    ".husky/pre-commit",
    ".g\u200cit/config",
  ]) {
    refused(repo, input);
  }
});

test("a folder git runs hooks from is rejected", () => {
  const ctx = setup();
  git(ctx.repo, "config", "core.hooksPath", "tools/hooks");
  return assert.rejects(
    ctx.jobs.startJob({ repo: ".", intent: "x", files: ["tools/hooks/pre-commit"] }),
    /off limits/,
  );
});

test("a directory junction or symlink on the way is rejected, even one pointing inside", () => {
  const repo = makeRepo();
  const outside = temp();
  put(outside, "precious.txt", "precious\n");
  // "junction" needs no special rights on Windows; elsewhere the type is ignored.
  symlinkSync(outside, path.join(repo, "escape"), "junction");
  refused(repo, "escape/precious.txt", /symlink or junction/);
  refused(repo, "escape/new.txt", /symlink or junction/);
  refused(repo, "escape", /symlink or junction/);

  mkdirSync(path.join(repo, "real"));
  symlinkSync(path.join(repo, "real"), path.join(repo, "alias"), "junction");
  refused(repo, "alias/x.txt", /symlink or junction/);
});

test("a junction that appears after planning is caught at write time", async () => {
  const ctx = setup();
  const outside = temp();
  const job = /job-[0-9a-f-]{36}/.exec(
    await ctx.jobs.startJob({ repo: ".", intent: "x", files: ["later/file.txt"] }),
  )[0];
  symlinkSync(outside, path.join(ctx.repo, "later"), "junction");
  assert.throws(() => ctx.jobs.writeFile({ job, path: "later/file.txt", content: "x" }), /symlink or junction/);
});

test("folders, files used as folders and nested repositories are rejected", () => {
  const repo = makeRepo();
  mkdirSync(path.join(repo, "folder"));
  makeRepo({ dir: path.join(repo, "nested") });
  refused(repo, "folder", /not a regular file/);
  refused(repo, "greeting.txt/x", /parent of it is a file/);
  refused(repo, "nested/greeting.txt", /another repository/);
});

test("letter case follows what is on disk", { skip: process.platform === "linux" ? "case matters here" : false }, () => {
  const repo = makeRepo();
  assert.equal(safePath(repo, "GREETING.TXT").rel, "greeting.txt");
});

test("Windows: trailing dots or spaces, colons and short names are rejected", windowsOnly, () => {
  const repo = makeRepo();
  for (const input of ["greeting.txt.", "greeting.txt ", "dir./x", ".git./config", ".git /config"]) refused(repo, input);
  for (const input of ["greeting.txt:stream", "greeting.txt::$DATA", "a:b/c"]) refused(repo, input);
  for (const input of ["GIT~1/config", "git~1", "CLAUDE~1/x", "sub/LONGNA~2.TXT"]) refused(repo, input, /short name/);
  for (const input of ["con", "NUL.txt", "a/com1"]) refused(repo, input, /device name|network and device paths/);
});

test("a folder that is off limits is rejected", () => {
  const repo = makeRepo();
  assert.throws(
    () => safePath(repo, "data/journal/x", { offLimits: [path.join(repo, "data")] }),
    /off limits/,
  );
});

test("every planned path is checked, and a refused one creates nothing", async () => {
  const ctx = setup();
  for (const bad of ["../x", ".git/config", ".claude/x", ".mcp.json", path.join(ctx.repo, "greeting.txt")]) {
    await assert.rejects(ctx.jobs.startJob({ repo: ".", intent: "x", files: ["greeting.txt", bad] }), /refused path/);
  }
  assert.equal(branch(ctx.repo), "main");
  assert.equal(git(ctx.repo, "branch", "--list", "vladz/*"), "");
});
