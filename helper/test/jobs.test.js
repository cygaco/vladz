import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { hashBytes } from "../src/hash.js";
import { Journal } from "../src/journal.js";
import { branch, get, git, jobIdIn, makeRepo, put, setup, start, temp } from "./fixtures.js";

const lastLine = (text) => text.split("\n").at(-1);
const filesIn = (repo, ref) => git(repo, "show", "--name-only", "--format=", ref).split("\n").filter(Boolean);

async function finished(ctx, files = ["greeting.txt"]) {
  const job = await start(ctx, files);
  for (const file of files) ctx.jobs.writeFile({ job, path: file, content: `new ${file}\n` });
  ctx.jobs.finishJob({ job, summary: "Changed it." });
  return job;
}

test("a whole job lands on its own branch and puts you back", async () => {
  const ctx = setup();
  const reply = await ctx.jobs.startJob({ repo: ".", intent: "say hi", files: ["greeting.txt"] });
  const job = jobIdIn(reply);
  assert.match(reply, /Started under your Claude Code permission settings, which may allow it without asking/);
  assert.equal(branch(ctx.repo), `vladz/${job}`);

  ctx.jobs.editFile({ job, path: "greeting.txt", old_text: "hello", new_text: "hi" });
  const done = ctx.jobs.finishJob({ job, summary: "hello became hi" });

  assert.equal(branch(ctx.repo), "main");
  assert.equal(get(ctx.repo, "greeting.txt"), "hello\n");
  assert.equal(git(ctx.repo, "show", `vladz/${job}:greeting.txt`), "hi");
  assert.equal(git(ctx.repo, "rev-list", "--count", `main..vladz/${job}`), "1");
  const message = git(ctx.repo, "log", "-1", "--format=%B", `vladz/${job}`);
  assert.equal(message, `vladz: say hi\n\nhello became hi\n\nvladz-job: ${job}`);
  const sha = git(ctx.repo, "rev-parse", `vladz/${job}`).slice(0, 7);
  assert.equal(
    lastLine(done),
    `Receipt — requested model: opus, effort high · 1 file changed on branch vladz/${job} (commit ${sha}) · ` +
      `undo: ask VladZ to undo job ${job}`,
  );

  const status = JSON.parse(ctx.jobs.status({ repo: "." }));
  assert.equal(status.currentBranch, "main");
  assert.equal(status.defaultBranch, "main");
  assert.deepEqual(
    [status.jobs[0].state, status.jobs[0].intent, status.jobs[0].files, status.jobs[0].commits.length],
    ["done", "say hi", ["greeting.txt"], 1],
  );
});

test("finish commits only the job's files; your staged and unstaged work stays uncommitted and is named", async () => {
  const ctx = setup();
  put(ctx.repo, "other.txt", "staged by me\n");
  git(ctx.repo, "add", "other.txt");
  put(ctx.repo, "third.txt", "edited by me, not staged\n");

  const reply = await ctx.jobs.startJob({ repo: ".", intent: "say hi", files: ["greeting.txt", "new.txt"] });
  assert.match(reply, /Left alone.*other\.txt.*third\.txt/);
  const job = jobIdIn(reply);
  ctx.jobs.writeFile({ job, path: "greeting.txt", content: "hi\n" });
  ctx.jobs.writeFile({ job, path: "new.txt", content: "new\n" });
  const done = ctx.jobs.finishJob({ job, summary: "" });

  assert.deepEqual(filesIn(ctx.repo, `vladz/${job}`).sort(), ["greeting.txt", "new.txt"]);
  assert.match(done, /Left uncommitted.*other\.txt.*third\.txt/);
  assert.equal(branch(ctx.repo), "main");
  assert.equal(git(ctx.repo, "diff", "--cached", "--name-only"), "other.txt");
  assert.equal(git(ctx.repo, "diff", "--name-only"), "third.txt");
  assert.equal(get(ctx.repo, "third.txt"), "edited by me, not staged\n");
});

test("you get your original branch back, and a detached HEAD too", async () => {
  const ctx = setup();
  git(ctx.repo, "switch", "-q", "-c", "feature");
  await finished(ctx);
  assert.equal(branch(ctx.repo), "feature");

  const head = git(ctx.repo, "rev-parse", "HEAD");
  git(ctx.repo, "switch", "-q", "--detach", head);
  await finished(ctx, ["other.txt"]);
  assert.equal(git(ctx.repo, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
  assert.equal(git(ctx.repo, "rev-parse", "HEAD"), head);
});

test("a job with no change makes no commit and says so", async () => {
  const ctx = setup();
  const job = await start(ctx, ["greeting.txt"]);
  ctx.jobs.writeFile({ job, path: "greeting.txt", content: "hello\n" });
  const reply = ctx.jobs.finishJob({ job, summary: "" });
  assert.equal(lastLine(reply), "Receipt — requested model: opus, effort high · nothing changed · nothing to undo");
  assert.equal(git(ctx.repo, "rev-parse", `vladz/${job}`), git(ctx.repo, "rev-parse", "main"));
  assert.equal(branch(ctx.repo), "main");
  assert.match(ctx.jobs.undoJob({ job }), /nothing to revert/);
});

test("writing outside the plan is refused", async () => {
  const ctx = setup();
  const job = await start(ctx, ["greeting.txt"]);
  assert.throws(() => ctx.jobs.writeFile({ job, path: "other.txt", content: "x" }), /not in this job's plan/);
  assert.throws(() => ctx.jobs.writeFile({ job, path: "../x", content: "x" }), /refused path/);
  assert.equal(get(ctx.repo, "other.txt"), "other\n");
});

test("writing is refused after you switch back to the default branch mid-job", async () => {
  const ctx = setup();
  const job = await start(ctx, ["greeting.txt"]);
  git(ctx.repo, "switch", "-q", "main");
  assert.throws(() => ctx.jobs.writeFile({ job, path: "greeting.txt", content: "x" }), /default branch main/);
  assert.throws(
    () => ctx.jobs.editFile({ job, path: "greeting.txt", old_text: "hello", new_text: "x" }),
    /default branch/,
  );
  assert.throws(() => ctx.jobs.finishJob({ job, summary: "" }), /default branch/);
  assert.throws(() => ctx.jobs.undoJob({ job }), /default branch/);
  assert.equal(get(ctx.repo, "greeting.txt"), "hello\n");
});

test("a bad job id never reaches the file system", async () => {
  const ctx = setup();
  for (const job of ["../x", "job-../../etc", "", 7, undefined]) {
    for (const call of [
      () => ctx.jobs.writeFile({ job, path: "greeting.txt", content: "x" }),
      () => ctx.jobs.editFile({ job, path: "greeting.txt", old_text: "h", new_text: "x" }),
      () => ctx.jobs.finishJob({ job, summary: "" }),
      () => ctx.jobs.undoJob({ job }),
    ]) {
      assert.throws(call, /not a job id/);
    }
  }
  assert.ok(!existsSync(path.join(ctx.data, "journal")));
});

test("the row security files are refused if they name the service-role key, written or edited; other files are not", async () => {
  const ctx = setup();
  const files = ["supabase-rls-inventory.sql", "checks/RLS-Two-User-Test.mjs", "notes.md"];
  const job = await start(ctx, files, "write the row security check files");
  const write = (file, content) => ctx.jobs.writeFile({ job, path: file, content });
  const NAMES_IT = /names the service-role key; the row security files use only the public key/;
  assert.throws(() => write(files[0], "select 1; -- set role service_role;\n"), NAMES_IT);
  assert.throws(() => write(files[1], "const key = process.env.SUPABASE_SERVICE_ROLE_KEY;\n"), NAMES_IT);
  assert.ok(!existsSync(path.join(ctx.repo, files[0])));
  const script = "// Uses only the public (anon) key and two throwaway accounts.\nconst key = process.env.SUPABASE_ANON_KEY;\n";
  write(files[1], script);
  assert.throws(
    () => ctx.jobs.editFile({ job, path: files[1], old_text: "SUPABASE_ANON_KEY", new_text: "SUPABASE_SERVICE_ROLE_KEY" }),
    NAMES_IT,
  );
  assert.equal(get(ctx.repo, files[1]), script);
  write(files[2], "The admin key is SUPABASE_SERVICE_ROLE_KEY; keep it on the server.\n");
});

test("editing needs exactly one match, keeps Windows line endings, and content is capped at 1 MB", async () => {
  const ctx = setup();
  put(ctx.repo, "crlf.txt", "one\r\ntwo\r\naa\r\naa\r\n");
  git(ctx.repo, "add", "crlf.txt");
  git(ctx.repo, "commit", "-q", "-m", "crlf");
  const job = await start(ctx, ["crlf.txt"]);
  const edit = (old_text, new_text) => ctx.jobs.editFile({ job, path: "crlf.txt", old_text, new_text });

  assert.throws(() => edit("missing", "x"), /not found/);
  assert.throws(() => edit("aa", "x"), /more than once/);
  assert.throws(() => edit("", "x"), /empty/);
  edit("one\ntwo", "1\n$& two");
  assert.equal(get(ctx.repo, "crlf.txt"), "1\r\n$& two\r\naa\r\naa\r\n");
  assert.throws(() => ctx.jobs.writeFile({ job, path: "crlf.txt", content: "x".repeat(1024 * 1024 + 1) }), /1 MB/);
  assert.throws(() => edit("1\r\n", "y".repeat(1024 * 1024)), /1 MB/);
});

test("a file you changed during the job is not overwritten or committed", async () => {
  const ctx = setup();
  const job = await start(ctx, ["greeting.txt", "other.txt"]);
  put(ctx.repo, "other.txt", "mine, before VladZ touched it\n");
  assert.throws(() => ctx.jobs.writeFile({ job, path: "other.txt", content: "x" }), /not this job's/);

  ctx.jobs.writeFile({ job, path: "greeting.txt", content: "hi\n" });
  put(ctx.repo, "greeting.txt", "mine, after VladZ wrote\n");
  assert.throws(() => ctx.jobs.writeFile({ job, path: "greeting.txt", content: "x" }), /changed outside this job/);
  assert.throws(() => ctx.jobs.finishJob({ job, summary: "" }), /changed outside this job/);

  put(ctx.repo, "greeting.txt", "hi\n");
  ctx.jobs.finishJob({ job, summary: "" });
  assert.deepEqual(filesIn(ctx.repo, `vladz/${job}`), ["greeting.txt"]);
  assert.equal(get(ctx.repo, "other.txt"), "mine, before VladZ touched it\n");
});

test("starting is refused for uncommitted planned files, ignored files and a merge in progress", async () => {
  const ctx = setup();
  const go = (files) => ctx.jobs.startJob({ repo: ".", intent: "x", files });
  put(ctx.repo, "greeting.txt", "dirty\n");
  await assert.rejects(go(["greeting.txt"]), /uncommitted changes: greeting\.txt/);
  put(ctx.repo, "fresh.txt", "untracked\n");
  await assert.rejects(go(["fresh.txt"]), /uncommitted changes/);

  put(ctx.repo, ".gitignore", "secret.env\n");
  await assert.rejects(go(["secret.env"]), /ignored by git/);

  writeFileSync(path.join(ctx.repo, ".git", "MERGE_HEAD"), `${git(ctx.repo, "rev-parse", "HEAD")}\n`);
  await assert.rejects(go(["other.txt"]), /merge is in progress/);
  assert.equal(git(ctx.repo, "branch", "--list", "vladz/*"), "");
});

test("starting is refused on bad input", async () => {
  const ctx = setup();
  const go = (args) => ctx.jobs.startJob({ repo: ".", intent: "x", files: ["greeting.txt"], ...args });
  await assert.rejects(go({ intent: "x".repeat(301) }), /over 300/);
  await assert.rejects(go({ intent: " \n " }), /intent is empty/);
  await assert.rejects(go({ files: [] }), /1 to 50/);
  await assert.rejects(go({ files: Array.from({ length: 51 }, (_, i) => `f${i}`) }), /1 to 50/);
  await assert.rejects(go({ files: ["greeting.txt", "greeting.txt"] }), /listed twice/);
  assert.equal(branch(ctx.repo), "main");
});

test("only the session folder's repo, or one inside the session folder, can be used", async () => {
  const ctx = setup();
  const elsewhere = makeRepo();
  await assert.rejects(
    ctx.jobs.startJob({ repo: elsewhere, intent: "x", files: ["greeting.txt"] }),
    /not this session folder's repo/,
  );
  await assert.rejects(ctx.jobs.startJob({ repo: temp(), intent: "x", files: ["a"] }), /not this session folder's repo/);

  const workspace = temp();
  makeRepo({ dir: path.join(workspace, "app") });
  const inside = setup({ repo: path.join(workspace, "app"), cwd: workspace });
  const reply = await inside.jobs.startJob({ repo: "app", intent: "x", files: ["greeting.txt"] });
  assert.match(reply, /started on branch vladz\//);
});

test("a second job cannot start on top of a running one", async () => {
  const ctx = setup();
  const job = await start(ctx, ["greeting.txt"]);
  await assert.rejects(ctx.jobs.startJob({ repo: ".", intent: "x", files: ["other.txt"] }), new RegExp(job));
});

test("undo before finish restores your files and moves created ones aside", async () => {
  const ctx = setup();
  const job = await start(ctx, ["greeting.txt", "made/new.txt", "other.txt"]);
  ctx.jobs.writeFile({ job, path: "greeting.txt", content: "hi\n" });
  ctx.jobs.writeFile({ job, path: "greeting.txt", content: "hi again\n" });
  ctx.jobs.writeFile({ job, path: "made/new.txt", content: "created\n" });
  const reply = ctx.jobs.undoJob({ job });

  assert.match(reply, /cancelled/);
  assert.equal(branch(ctx.repo), "main");
  assert.equal(get(ctx.repo, "greeting.txt"), "hello\n");
  assert.ok(!existsSync(path.join(ctx.repo, "made", "new.txt")));
  assert.equal(get(ctx.data, `jobs/${job}/undone/made/new.txt`), "created\n");
  assert.equal(git(ctx.repo, "status", "--porcelain"), "");
});

test("undo before finish is refused, touching nothing, if a file changed since", async () => {
  const ctx = setup();
  const job = await start(ctx, ["greeting.txt", "other.txt"]);
  ctx.jobs.writeFile({ job, path: "greeting.txt", content: "hi\n" });
  ctx.jobs.writeFile({ job, path: "other.txt", content: "vladz\n" });
  put(ctx.repo, "other.txt", "then me\n");
  assert.throws(() => ctx.jobs.undoJob({ job }), /other\.txt changed since/);
  assert.equal(get(ctx.repo, "greeting.txt"), "hi\n");
  assert.equal(get(ctx.repo, "other.txt"), "then me\n");
});

for (const autocrlf of ["false", "true"]) {
  test(`undo after finish reverts exactly the job's commit (autocrlf ${autocrlf})`, async () => {
    const ctx = setup({ repo: makeRepo({ autocrlf }) });
    const job = await finished(ctx, ["greeting.txt", "new.txt"]);
    const commit = git(ctx.repo, "rev-parse", `vladz/${job}`);
    const reply = ctx.jobs.undoJob({ job });

    assert.match(reply, /undone/);
    assert.equal(branch(ctx.repo), "main");
    assert.equal(git(ctx.repo, "rev-parse", `vladz/${job}~1`), commit, "history is added to, not rewritten");
    assert.equal(git(ctx.repo, "rev-list", "--count", `${commit}..vladz/${job}`), "1");
    assert.equal(git(ctx.repo, "diff", "main", `vladz/${job}`), "");
    assert.equal(JSON.parse(ctx.jobs.status()).jobs[0].state, "undone");
  });
}

test("undo after finish is refused if a file changed on the job branch since", async () => {
  const ctx = setup();
  const job = await finished(ctx);
  git(ctx.repo, "switch", "-q", `vladz/${job}`);
  put(ctx.repo, "greeting.txt", "my follow-up\n");
  assert.throws(() => ctx.jobs.undoJob({ job }), /greeting\.txt has uncommitted changes/);
  git(ctx.repo, "commit", "-q", "-am", "follow-up");
  git(ctx.repo, "switch", "-q", "main");
  assert.throws(() => ctx.jobs.undoJob({ job }), /greeting\.txt changed on/);
  assert.equal(branch(ctx.repo), "main");
});

for (const how of ["merge", "cherry-pick"]) {
  test(`undo is refused once the job reached main by ${how}, and hands you the command`, async () => {
    const ctx = setup();
    const job = await finished(ctx);
    if (how === "merge") git(ctx.repo, "merge", "-q", `vladz/${job}`);
    else {
      put(ctx.repo, "third.txt", "moved on\n");
      git(ctx.repo, "commit", "-q", "-am", "moved on");
      git(ctx.repo, "cherry-pick", `vladz/${job}`);
    }
    const head = git(ctx.repo, "rev-parse", "main");
    assert.throws(
      () => ctx.jobs.undoJob({ job }),
      (err) => err.message.includes("in your main line") && err.message.includes(`git revert ${head}`),
    );
    assert.equal(git(ctx.repo, "rev-parse", "main"), head);
  });
}

test("a failing post-checkout hook does not strand the job or your branch", async () => {
  const ctx = setup();
  put(ctx.repo, ".git/hooks/post-checkout", "#!/bin/sh\nexit 1\n");
  chmodSync(path.join(ctx.repo, ".git", "hooks", "post-checkout"), 0o755);
  const job = await start(ctx, ["greeting.txt"]);
  assert.equal(branch(ctx.repo), `vladz/${job}`);
  ctx.jobs.writeFile({ job, path: "greeting.txt", content: "hi\n" });
  assert.match(ctx.jobs.finishJob({ job, summary: "" }), /You are back on main/);
  assert.equal(branch(ctx.repo), "main");
});

test("your git hooks still run: a refusing hook means no commit", async () => {
  const ctx = setup();
  const hook = path.join(ctx.repo, ".git", "hooks", "pre-commit");
  put(ctx.repo, ".git/hooks/pre-commit", "#!/bin/sh\necho hook says no >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  const job = await start(ctx, ["greeting.txt", "new.txt"]);
  ctx.jobs.writeFile({ job, path: "greeting.txt", content: "hi\n" });
  ctx.jobs.writeFile({ job, path: "new.txt", content: "new\n" });
  assert.throws(() => ctx.jobs.finishJob({ job, summary: "" }), /commit did not happen[\s\S]*hook says no/);
  assert.equal(git(ctx.repo, "rev-parse", "HEAD"), git(ctx.repo, "rev-parse", "main"));
  assert.equal(git(ctx.repo, "diff", "--cached", "--name-only"), "");
  assert.equal(JSON.parse(ctx.jobs.status()).jobs[0].state, "running");
});

const OUTSIDE = /is not this session folder's repo and is not inside the session folder/;
const startIn = (ctx, repo) => ctx.jobs.startJob({ repo, intent: "say hi", files: ["greeting.txt"] });

test("a repo outside the session folder is refused on its text, before any stat or git call", async () => {
  const ctx = setup();
  const sibling = path.join(path.dirname(ctx.repo), "no-such-sibling");
  // These folders do not exist: a stat or git call would say "not a git work tree" instead.
  await assert.rejects(startIn(ctx, sibling), OUTSIDE);
  await assert.rejects(startIn(ctx, path.join("..", "no-such-sibling")), OUTSIDE);
  if (process.platform === "win32") {
    const here = path.parse(ctx.repo).root[0].toUpperCase();
    const other = here === "Z" ? "Y" : "Z";
    await assert.rejects(startIn(ctx, `${other}:\\x`), OUTSIDE);
  }
  // A real repo next to the session folder is refused too.
  await assert.rejects(startIn(ctx, makeRepo({ dir: sibling })), OUTSIDE);
});

test("a subfolder of the session folder, and the repo top above it, are still allowed", async () => {
  const repo = makeRepo();
  put(repo, "sub/keep.txt", "keep\n");
  git(repo, "add", "sub/keep.txt");
  git(repo, "commit", "-q", "-m", "sub");
  const ctx = setup({ repo, cwd: path.join(repo, "sub") });
  assert.match(await ctx.jobs.startJob({ repo: "..", intent: "say hi", files: ["greeting.txt"] }), /job-/);
  const inside = setup({ repo: makeRepo() });
  put(inside.repo, "deeper/x.txt", "x\n");
  assert.match(await startIn(inside, "."), /job-/);
});

// ---- what VladZ never commits: env files, database files, local data (0.9.0) ----

/** A running job as an older helper left it: its plan lists these files and they are written on its branch. */
function plantRunning(ctx, files) {
  const id = `job-${randomUUID()}`;
  const head = git(ctx.repo, "rev-parse", "main");
  const journal = new Journal({ dataRoot: ctx.data });
  const plan = { repo: ctx.repo, intent: "an older job", files: Object.keys(files), originalBranch: "main", defaultBranch: "main", head };
  journal.checkpoint(id, { state: "planned", type: "plan", ...plan, approval: "permission settings" });
  journal.checkpoint(id, { state: "running" });
  git(ctx.repo, "switch", "-q", "-c", `vladz/${id}`);
  for (const [file, content] of Object.entries(files)) {
    put(ctx.repo, file, content);
    journal.checkpoint(id, { state: "running", type: "before", path: file, hash: null });
    journal.checkpoint(id, { state: "running", type: "after", path: file, hash: hashBytes(Buffer.from(content)) });
  }
  return id;
}

const stateOf = (ctx, job) => JSON.parse(ctx.jobs.status()).jobs.find((entry) => entry.id === job)?.state;
const commitsOn = (ctx, job) => git(ctx.repo, "rev-list", "--count", `main..vladz/${job}`);

for (const [file, kind] of [
  [".env", "an env file"],
  [".env.production", "an env file"],
  ["data/app.sqlite", "a database file"],
  ["x.db-wal", "a database file"],
]) {
  test(`finish_job commits nothing when the job holds ${file} (${kind}), and the job stays open`, () => {
    const ctx = setup();
    const job = plantRunning(ctx, { [file]: "SECRET_KEY=value\n", "greeting.txt": "hi\n" });
    assert.throws(() => ctx.jobs.finishJob({ job, summary: "" }), (err) => {
      assert.ok(err.message.includes(`${file} is ${kind}`), err.message);
      assert.match(err.message, /Nothing was committed; the job is still open\./);
      return true;
    });
    assert.equal(commitsOn(ctx, job), "0");
    assert.equal(stateOf(ctx, job), "running");
    assert.equal(git(ctx.repo, "diff", "--cached", "--name-only"), "");
  });
}

test("an env file stop names the way through: out of the job, or as an example file", () => {
  const ctx = setup();
  const job = plantRunning(ctx, { ".env": "KEY=1\n" });
  assert.throws(() => ctx.jobs.finishJob({ job, summary: "" }), /undo this job, then start one that does not list it[\s\S]*\.env\.example/);
});

const STORE = 'import fs from "node:fs";\nimport path from "node:path";\nexport const save = (t) => fs.writeFileSync(path.join(".store", "notes.json"), t);\n';
const VAULT = 'export const DATA_DIR = process.env.X_DATA_DIR ?? ".vault";\n';

for (const [name, files, named, source] of [
  ["a folder named in a file-writing call", { "src/store.js": STORE, ".store/seed.json": "{}\n" }, ".store/seed.json", "src/store.js"],
  ["the default of a *_DATA_DIR setting", { "src/config.js": VAULT, ".vault/a.json": "{}\n" }, ".vault/a.json", "src/config.js"],
]) {
  test(`finish_job commits nothing when a job file sits in ${name}`, async () => {
    const ctx = setup({ level: "notice" });
    const job = await start(ctx, Object.keys(files));
    for (const [file, content] of Object.entries(files)) ctx.jobs.writeFile({ job, path: file, content });
    assert.throws(() => ctx.jobs.finishJob({ job, summary: "" }), (err) => {
      assert.ok(err.message.includes(named), err.message);
      assert.ok(err.message.includes(source), err.message);
      assert.match(err.message, /local data/);
      return true;
    });
    assert.equal(commitsOn(ctx, job), "0");
    assert.equal(stateOf(ctx, job), "running");
  });
}

test("a false stop (a placeholder in a folder the code also writes to) names the way through, and undo still works", async () => {
  const ctx = setup({ level: "notice" });
  const job = await start(ctx, ["src/store.js", ".store/.gitkeep"]);
  ctx.jobs.writeFile({ job, path: "src/store.js", content: STORE });
  ctx.jobs.writeFile({ job, path: ".store/.gitkeep", content: "" });
  assert.throws(() => ctx.jobs.finishJob({ job, summary: "" }), /\.store\/\.gitkeep[\s\S]*undo this job, then start one that does not list it/);
  assert.match(ctx.jobs.undoJob({ job }), /cancelled/);
  assert.equal(branch(ctx.repo), "main");
  assert.equal(existsSync(path.join(ctx.repo, ".store", ".gitkeep")), false);
});

test("example env files are committed as usual", async () => {
  const ctx = setup({ level: "notice" });
  const job = await start(ctx, [".env.example", ".env.local.template"]);
  ctx.jobs.writeFile({ job, path: ".env.example", content: "KEY=\n" });
  ctx.jobs.writeFile({ job, path: ".env.local.template", content: "KEY=\n" });
  assert.match(ctx.jobs.finishJob({ job, summary: "" }), /Committed/);
  assert.equal(commitsOn(ctx, job), "1");
});

test("start_job refuses an env file and a database file by name, and starts nothing", async () => {
  for (const [file, kind] of [[".env", "an env file"], ["a.db", "a database file"]]) {
    const ctx = setup({ level: "notice" });
    await assert.rejects(ctx.jobs.startJob({ repo: ".", intent: "keep settings", files: ["greeting.txt", file] }), (err) => {
      assert.ok(err.message.includes(`${file} is ${kind}`), err.message);
      return true;
    });
    assert.equal(branch(ctx.repo), "main");
    assert.deepEqual(JSON.parse(ctx.jobs.status()).jobs, []);
  }
});

// ---- the readiness lines before a web job is committed, and the tests count (0.9.0) ----

function webRepo() {
  const repo = makeRepo();
  put(repo, "package.json", JSON.stringify({ dependencies: { next: "16.0.0" } }, null, 2));
  git(repo, "add", "package.json");
  git(repo, "commit", "-q", "-m", "a web app");
  return repo;
}

test("finish_job of a job that wrote a page runs the readiness check first and lists its places to check", async () => {
  const ctx = setup({ level: "notice", repo: webRepo() });
  const job = await start(ctx, ["app/page.tsx"]);
  ctx.jobs.writeFile({ job, path: "app/page.tsx", content: "export default function Home() { return <main>Hi</main>; }\n" });
  const reply = ctx.jobs.finishJob({ job, summary: "" });
  const check = reply.indexOf("Readiness check before this commit");
  assert.ok(check >= 0, reply);
  assert.ok(check < reply.indexOf("Committed "), reply);
  assert.match(reply, /Readiness check before this commit \(places to check, not proven faults; took \d+(\.\d+)? s\)/);
  for (const words of ["Open Graph", "a canonical address", "a robots file", "a sitemap", "security headers"]) {
    assert.ok(reply.includes(`not found in the files I read: ${words}`), `${words}\n${reply}`);
  }
});

test("finish_job of a job with no web file runs no readiness check", async () => {
  const ctx = setup({ level: "notice", repo: webRepo() });
  const job = await start(ctx, ["README.md"]);
  ctx.jobs.writeFile({ job, path: "README.md", content: "# Hi\n" });
  assert.doesNotMatch(ctx.jobs.finishJob({ job, summary: "" }), /Readiness check|not found in the files I read/);
});

test("the finish reply counts the test files in the job's commit", async () => {
  for (const [files, line] of [
    [["tests/x.test.js"], "tests in this job: 1 file(s)"],
    [["greeting.txt"], "tests in this job: none"],
    [["test/a.js", "tests/b.js", "src/c.test.ts", "src/d.spec.js", "src/latest.js", "docs/contest.md"], "tests in this job: 4 file(s)"],
  ]) {
    const ctx = setup({ level: "notice" });
    const job = await start(ctx, files);
    for (const file of files) ctx.jobs.writeFile({ job, path: file, content: `// ${file}\n` });
    const reply = ctx.jobs.finishJob({ job, summary: "" });
    assert.ok(reply.split("\n").includes(line), `${line}\n${reply}`);
    assert.match(reply.split("\n").at(-1), /^Receipt — /);
  }
});

test("a git hook that stages an env file into the job's commit: the commit is taken back and the job stays open", async () => {
  const repo = makeRepo();
  put(repo, ".git/hooks/pre-commit", "#!/bin/sh\necho SECRET_KEY=from-a-hook > .env\ngit add .env\n");
  chmodSync(path.join(repo, ".git", "hooks", "pre-commit"), 0o755);
  const ctx = setup({ level: "notice", repo });
  const job = await start(ctx, ["greeting.txt"]);
  ctx.jobs.writeFile({ job, path: "greeting.txt", content: "hi\n" });
  assert.throws(() => ctx.jobs.finishJob({ job, summary: "" }), (err) => {
    assert.ok(err.message.includes(".env is an env file"), err.message);
    assert.match(err.message, /a git hook added it to the commit/);
    assert.match(err.message, /nothing stays committed/);
    // The reply says where the person is left: on the job's own branch, the job still open.
    assert.ok(err.message.includes(`the job is still open on vladz/${job}`), err.message);
    return true;
  });
  assert.equal(branch(repo), `vladz/${job}`);
  assert.equal(commitsOn(ctx, job), "0");
  assert.equal(stateOf(ctx, job), "running");
  assert.equal(get(repo, "greeting.txt"), "hi\n");
  assert.ok(!git(repo, "ls-tree", "-r", "--name-only", `vladz/${job}`).split("\n").includes(".env"));
});

test("the take-back of a hook-filled commit holds even while another git command holds the index", async () => {
  const repo = makeRepo();
  put(repo, ".git/hooks/pre-commit", "#!/bin/sh\necho SECRET_KEY=from-a-hook > .env\ngit add .env\n");
  // A REAL lock: right after the commit, before VladZ takes it back, the index is held as another git command would hold it.
  put(repo, ".git/hooks/post-commit", "#!/bin/sh\n: > \"$(git rev-parse --git-dir)/index.lock\"\n");
  chmodSync(path.join(repo, ".git", "hooks", "pre-commit"), 0o755);
  chmodSync(path.join(repo, ".git", "hooks", "post-commit"), 0o755);
  const ctx = setup({ level: "notice", repo });
  const lock = path.join(repo, ".git", "index.lock");
  const job = await start(ctx, ["greeting.txt"]);
  ctx.jobs.writeFile({ job, path: "greeting.txt", content: "hi\n" });
  try {
    assert.throws(() => ctx.jobs.finishJob({ job, summary: "" }), (err) => {
      assert.ok(err.message.includes(".env is an env file"), err.message);
      assert.match(err.message, /nothing stays committed/);
      return true;
    });
    assert.ok(existsSync(lock), "the lock was really held while the commit was taken back");
    assert.equal(git(repo, "rev-list", "--count", `main..vladz/${job}`), "0");
  } finally {
    rmSync(lock, { force: true });
  }
});

test("finish_job's readiness check asks git whether the ignore file covers env files", async () => {
  const repo = webRepo();
  put(repo, ".gitignore", ".env\n");
  git(repo, "add", ".gitignore");
  git(repo, "commit", "-q", "-m", "ignore env files");
  const ctx = setup({ level: "notice", repo });
  const job = await start(ctx, ["app/page.tsx"]);
  ctx.jobs.writeFile({ job, path: "app/page.tsx", content: "export default function Home() { return <main>{process.env.SECRET_KEY}</main>; }\n" });
  const reply = ctx.jobs.finishJob({ job, summary: "" });
  assert.ok(reply.includes("Readiness check before this commit"), reply);
  assert.doesNotMatch(reply, /ignore entry/);
});

test("finish_job says so when git cannot answer whether the ignore file covers a folder the code writes to", async () => {
  const ctx = setup({ level: "notice", repo: webRepo() });
  const job = await start(ctx, ["app/page.tsx"]);
  // A folder name that git reads as a pathspec it cannot take, so its ignore check gives no answer.
  ctx.jobs.writeFile({ job, path: "app/page.tsx", content: 'import fs from "node:fs";\nexport const save = (body) => fs.writeFileSync(":(glob)cache/data.json", body);\n' });
  const reply = ctx.jobs.finishJob({ job, summary: "" });
  assert.ok(
    reply.includes("check: could not check, because git could not answer in this folder, whether there is an ignore entry (.gitignore) for :(glob)cache/"),
    reply,
  );
});
