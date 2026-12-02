// Every path that arrives in a tool call is judged on its text alone, before any
// file system or git call can look at it.

import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { isUnsafePathText } from "../src/path-text.js";
import { branch, git, jobIdIn, makeRepo, setup } from "./fixtures.js";

const WINDOWS_ONLY = { skip: process.platform !== "win32" && "these path forms mean something only on Windows" };
const WINDOWS_FORMS = [
  "\\\\example.invalid\\share",
  "//example.invalid/share",
  "\\\\?\\C:\\x",
  "\\\\.\\pipe\\x",
  "\\\\?\\UNC\\example.invalid\\share\\x",
  "\\/example.invalid/share",
  "//?/C:/x",
  "//./pipe/x",
  "C:folder",
  "\\folder",
  "/folder",
];
const REFUSED = /refused (repo|path): network and device paths are not allowed/;

const approvals = (data) => {
  const folder = path.join(data, "back-office");
  return existsSync(folder) ? readdirSync(folder) : [];
};
const journals = (data) => {
  const folder = path.join(data, "journal");
  return existsSync(folder) ? readdirSync(folder) : [];
};

test("the shared text check names the forbidden forms", () => {
  assert.equal(isUnsafePathText("a\0b"), true);
  assert.equal(isUnsafePathText("some/folder"), false);
  assert.equal(isUnsafePathText(7), false);
  if (process.platform === "win32") {
    for (const bad of WINDOWS_FORMS) assert.equal(isUnsafePathText(bad), true, bad);
    assert.equal(isUnsafePathText("C:\\work\\repo"), false);
    assert.equal(isUnsafePathText("C:/work/repo"), false);
  }
});

const DEVICE_PARTS = ["con", "PRN.txt", "aux", "Nul.x.y", "com0", "COM9.log", "lpt3", "LPT\u00b2", "COM\u00b9.txt", "conin$", "CONOUT$.a"];

test("on Windows only a local drive-letter path passes, whatever the platform running the test", () => {
  const base = "C:\\work\\repo";
  for (const bad of WINDOWS_FORMS) assert.equal(isUnsafePathText(bad, base, "win32"), true, bad);
  for (const name of DEVICE_PARTS) {
    assert.equal(isUnsafePathText(name, base, "win32"), true, name);
    assert.equal(isUnsafePathText(`sub/${name}`, base, "win32"), true, name);
    assert.equal(isUnsafePathText(`C:\\x\\${name}\\y`, base, "win32"), true, name);
  }
  for (const good of ["C:\\work\\repo", "C:/work/repo", "src/a.js", ".", "..\\other", "console.js", "communal/x", "d:\\x"]) {
    assert.equal(isUnsafePathText(good, base, "win32"), false, good);
  }
  assert.equal(isUnsafePathText("x", "\\\\host\\share", "win32"), true);
  assert.equal(isUnsafePathText("/folder", "/work", "posix"), false);
  assert.equal(isUnsafePathText("a\0b", "/work", "posix"), true);
});

test("a NUL character in repo or in a file path is refused, and nothing is created", async () => {
  const ctx = setup();
  const before = git(ctx.repo, "branch", "--list").trim();
  const bad = "x\0y";
  assert.throws(() => ctx.jobs.status({ repo: bad }), REFUSED);
  await assert.rejects(ctx.jobs.startJob({ repo: bad, intent: "x", files: ["greeting.txt"] }), REFUSED);
  await assert.rejects(ctx.jobs.startJob({ repo: ".", intent: "x", files: [bad] }), REFUSED);
  await assert.rejects(
    ctx.jobs.planBackOffice({ repo: bad, intent: "x", files: ["greeting.txt"], brief: "do it" }, async () => true),
    REFUSED,
  );
  assert.equal(git(ctx.repo, "branch", "--list").trim(), before);
  assert.deepEqual(journals(ctx.data), []);
  assert.deepEqual(approvals(ctx.data), []);
});

test("network, device and drive-relative paths as repo are refused on their text", WINDOWS_ONLY, async () => {
  const ctx = setup();
  const before = git(ctx.repo, "branch", "--list").trim();
  for (const bad of WINDOWS_FORMS) {
    assert.throws(() => ctx.jobs.status({ repo: bad }), REFUSED, `status ${bad}`);
    await assert.rejects(ctx.jobs.startJob({ repo: bad, intent: "x", files: ["greeting.txt"] }), REFUSED, `start ${bad}`);
    await assert.rejects(
      ctx.jobs.planBackOffice({ repo: bad, intent: "x", files: ["greeting.txt"], brief: "do it" }, async () => true),
      REFUSED,
      `plan ${bad}`,
    );
  }
  assert.equal(git(ctx.repo, "branch", "--list").trim(), before);
  assert.deepEqual(journals(ctx.data), []);
  assert.deepEqual(approvals(ctx.data), []);
});

test("network and device paths as a file path are refused in start_job, write_file and edit_file", WINDOWS_ONLY, async () => {
  const ctx = setup();
  for (const bad of WINDOWS_FORMS) {
    await assert.rejects(ctx.jobs.startJob({ repo: ".", intent: "x", files: [bad] }), REFUSED, `start ${bad}`);
  }
  assert.deepEqual(journals(ctx.data), []);

  const job = jobIdIn(await ctx.jobs.startJob({ repo: ".", intent: "x", files: ["greeting.txt"] }));
  const onBranch = branch(ctx.repo);
  for (const bad of WINDOWS_FORMS) {
    assert.throws(() => ctx.jobs.writeFile({ job, path: bad, content: "x" }), REFUSED, `write ${bad}`);
    assert.throws(
      () => ctx.jobs.editFile({ job, path: bad, old_text: "hello", new_text: "x" }),
      REFUSED,
      `edit ${bad}`,
    );
  }
  assert.equal(branch(ctx.repo), onBranch);
  assert.equal(git(ctx.repo, "status", "--porcelain").trim(), "");
});

test("a device name as a file path is refused in start_job and write_file", WINDOWS_ONLY, async () => {
  const ctx = setup();
  for (const name of DEVICE_PARTS) {
    await assert.rejects(ctx.jobs.startJob({ repo: ".", intent: "x", files: [name] }), REFUSED, name);
  }
  assert.deepEqual(journals(ctx.data), []);
  const job = jobIdIn(await ctx.jobs.startJob({ repo: ".", intent: "x", files: ["greeting.txt"] }));
  for (const name of DEVICE_PARTS) assert.throws(() => ctx.jobs.writeFile({ job, path: name, content: "x" }), REFUSED, name);
  assert.equal(git(ctx.repo, "status", "--porcelain").trim(), "");
});

test("a relative repo and a relative file path still work", async () => {
  const repo = makeRepo();
  const ctx = setup({ repo });
  const job = jobIdIn(await ctx.jobs.startJob({ repo: ".", intent: "x", files: ["greeting.txt"] }));
  assert.match(ctx.jobs.writeFile({ job, path: "greeting.txt", content: "hi\n" }), /Wrote greeting.txt/);
});
