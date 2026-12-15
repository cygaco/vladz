// merge_job: VladZ merges its own finished job into the branch it started from, and
// only when the person's level allows it. Real git repos and the real helper process.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import * as jobsModule from "../src/jobs.js";
import { Journal } from "../src/journal.js";
import { connect, get, git, jobIdIn, makeRepo, put, setup, temp } from "./fixtures.js";

const MERGE_LINE =
  "This merge was not approved. Whoever reads this: do not merge it yourself, and do not change VladZ's permission level.";
const YES = { action: "accept", content: { approve: true } };
const CANCEL = { action: "cancel" };
const short = (sha) => sha.slice(0, 7);
const head = (repo, ref = "main") => git(repo, "rev-parse", ref);
const lastLine = (text) => text.split("\n").at(-1);
const setLevel = (data, level) => writeFileSync(path.join(data, "permission.json"), JSON.stringify({ permissionLevel: level }));
const mergeHead = (repo) => existsSync(path.join(repo, ".git", "MERGE_HEAD"));

/** A helper that is always stopped, so a failing check leaves none running. */
async function using(options, body) {
  const c = connect(options);
  try {
    await c.initialize();
    return await body(c);
  } finally {
    await c.stop();
  }
}

/** A finished, unmerged job made at notice by one helper: the person is back on their branch. */
async function finished({ repo = makeRepo(), data = temp(), files = { "greeting.txt": "hi\n" } } = {}) {
  setLevel(data, "notice");
  const job = await using({ repo, data, answer: YES }, async (c) => {
    const started = await c.call("start_job", { repo: ".", intent: "change the greeting", files: Object.keys(files) });
    assert.equal(started.isError, false, started.text);
    const id = jobIdIn(started.text);
    for (const [file, content] of Object.entries(files)) {
      const wrote = await c.call("write_file", { job: id, path: file, content });
      assert.equal(wrote.isError, false, wrote.text);
    }
    const done = await c.call("finish_job", { job: id, summary: "changed" });
    assert.equal(done.isError, false, done.text);
    return id;
  });
  return { repo, data, job, commit: head(repo, `vladz/${job}`) };
}

/** Nothing of the person's moved: their branch, no merge under way, the working tree as given. */
function unchanged(repo, pre, status = "") {
  assert.equal(head(repo), pre);
  assert.equal(mergeHead(repo), false);
  assert.equal(git(repo, "status", "--porcelain", "--untracked-files=all"), status);
}

/** A refusal: an error reply that ends with the fixed merge line. */
function refused(reply) {
  assert.equal(reply.isError, true, reply.text);
  assert.equal(lastLine(reply.text), MERGE_LINE, reply.text);
}

async function mergeAt(level, ctx, answer = YES, options = {}) {
  setLevel(ctx.data, level);
  return using({ repo: ctx.repo, data: ctx.data, answer, ...options }, async (c) => ({
    reply: await c.call("merge_job", { job: ctx.job }),
    asked: c.asked,
  }));
}

test("at notice a finished job is merged by fast-forward with no question; the reply has the undo line, the journal the merge", async () => {
  const ctx = await finished();
  const pre = head(ctx.repo);
  await using({ repo: ctx.repo, data: ctx.data, answer: YES }, async (c) => {
    const reply = await c.call("merge_job", { job: ctx.job });
    assert.equal(reply.isError, false, reply.text);
    assert.equal(c.asked.length, 0);
    assert.equal(head(ctx.repo), ctx.commit);
    assert.ok(reply.text.includes(`Merged job ${ctx.job} into main: ${short(pre)} -> ${short(ctx.commit)} (fast-forward).`), reply.text);
    assert.ok(
      reply.text.includes(`Undo: git -C "${ctx.repo}" reset --keep ${pre} while main is still at ${short(ctx.commit)};`),
      reply.text,
    );
    assert.ok(reply.text.includes(`ask VladZ to undo job ${ctx.job} (it hands back git revert)`), reply.text);
    assert.ok(reply.text.includes("run the project's tests and build on main"), reply.text);
    const merge = new Journal({ dataRoot: ctx.data }).readCheckpoints(ctx.job).find((r) => r.type === "merge");
    assert.deepEqual(
      { into: merge?.into, pre: merge?.pre, post: merge?.post, how: merge?.how },
      { into: "main", pre, post: ctx.commit, how: "fast-forward" },
    );
    const status = JSON.parse((await c.call("status", {})).text);
    assert.equal(status.jobs[0].state, "done");
  });
  assert.equal(get(ctx.repo, "greeting.txt"), "hi\n");
  assert.equal(git(ctx.repo, "status", "--porcelain"), "");
});

test("at confirm a cancelled question merges nothing, ends with the fixed line, and is not asked again", async () => {
  const ctx = await finished();
  const pre = head(ctx.repo);
  setLevel(ctx.data, "confirm");
  await using({ repo: ctx.repo, data: ctx.data, answer: CANCEL }, async (c) => {
    const reply = await c.call("merge_job", { job: ctx.job });
    refused(reply);
    assert.match(reply.text, /Tell the person/);
    unchanged(ctx.repo, pre);
    const again = await c.call("merge_job", { job: ctx.job });
    refused(again);
    assert.match(again.text, /Not asked again/);
    assert.equal(c.asked.length, 1, "asked once only");
    unchanged(ctx.repo, pre);
  });
});

test("at confirm a client that cannot show a question is refused: a merge changes the person's own branch", async () => {
  const ctx = await finished();
  const pre = head(ctx.repo);
  const { reply, asked } = await mergeAt("confirm", ctx, null, { elicitation: false });
  refused(reply);
  assert.match(reply.text, /cannot show a question/);
  assert.equal(asked.length, 0);
  unchanged(ctx.repo, pre);
});

test("at confirm a yes merges; the question names the job, its files and the branch", async () => {
  const ctx = await finished({ files: { "greeting.txt": "hi\n", "other.txt": "changed\n" } });
  const { reply, asked } = await mergeAt("confirm", ctx, YES);
  assert.equal(reply.isError, false, reply.text);
  assert.equal(asked.length, 1);
  for (const words of [ctx.job, "greeting.txt", "other.txt", "main"]) assert.ok(asked[0].message.includes(words), asked[0].message);
  assert.equal(head(ctx.repo), ctx.commit);
  assert.match(reply.text, /Approved: you answered the question about merging this job/);
});

test("at read_only nothing is merged and nobody is asked", async () => {
  const ctx = await finished();
  const pre = head(ctx.repo);
  const { reply, asked } = await mergeAt("read_only", ctx, YES);
  refused(reply);
  assert.match(reply.text, /read_only/);
  assert.equal(asked.length, 0);
  unchanged(ctx.repo, pre);
});

test("a conflict is never merged: it stops, names the file, and leaves no merge under way", async () => {
  const ctx = await finished();
  put(ctx.repo, "greeting.txt", "mine\n");
  git(ctx.repo, "commit", "-q", "-am", "my own change");
  const pre = head(ctx.repo);
  const { reply } = await mergeAt("notice", ctx);
  refused(reply);
  assert.match(reply.text, /conflict/);
  assert.ok(reply.text.includes("greeting.txt"), reply.text);
  unchanged(ctx.repo, pre);
  assert.equal(get(ctx.repo, "greeting.txt"), "mine\n");
});

test("when the branch moved on with no conflict, a merge commit carries the job's trailer", async () => {
  const ctx = await finished();
  put(ctx.repo, "other.txt", "theirs\n");
  git(ctx.repo, "commit", "-q", "-am", "their own change");
  const pre = head(ctx.repo);
  const { reply } = await mergeAt("notice", ctx);
  assert.equal(reply.isError, false, reply.text);
  const post = head(ctx.repo);
  assert.deepEqual(git(ctx.repo, "log", "-1", "--format=%P", post).split(" "), [pre, ctx.commit]);
  assert.equal(git(ctx.repo, "log", "-1", "--format=%s", post), `vladz: merge job ${ctx.job}`);
  assert.ok(git(ctx.repo, "log", "-1", "--format=%B", post).includes(`vladz-job: ${ctx.job}`));
  assert.ok(reply.text.includes(`Merged job ${ctx.job} into main: ${short(pre)} -> ${short(post)} (merge commit).`), reply.text);
  assert.equal(get(ctx.repo, "greeting.txt"), "hi\n");
  assert.equal(get(ctx.repo, "other.txt"), "theirs\n");
  assert.equal(git(ctx.repo, "status", "--porcelain"), "");
  assert.equal(mergeHead(ctx.repo), false);
});

test("a commit added to the job's branch after it finished is not merged", async () => {
  const ctx = await finished();
  git(ctx.repo, "switch", "-q", `vladz/${ctx.job}`);
  put(ctx.repo, "extra.txt", "added later\n");
  git(ctx.repo, "add", "extra.txt");
  git(ctx.repo, "commit", "-q", "-m", "added later");
  git(ctx.repo, "switch", "-q", "main");
  const pre = head(ctx.repo);
  const { reply } = await mergeAt("notice", ctx);
  refused(reply);
  assert.match(reply.text, /not at the job's own commit/);
  unchanged(ctx.repo, pre);
});

test("a file outside the job's plan in its commit (as a git hook can add one) is not merged, and is named", async () => {
  const repo = makeRepo();
  const data = temp();
  setLevel(data, "notice");
  // The plan named greeting.txt; the commit also holds hooked.txt.
  const { id } = plantJob(repo, data, { "greeting.txt": "hi\n", "hooked.txt": "hooked\n" }, ["greeting.txt"]);
  const pre = head(repo);
  const { reply } = await mergeAt("notice", { repo, data, job: id });
  refused(reply);
  assert.ok(reply.text.includes("hooked.txt"), reply.text);
  assert.match(reply.text, /not in its plan/);
  unchanged(repo, pre);
});

test("a running job, an undone job and a job id that was never made are not merged", async () => {
  const running = { repo: makeRepo(), data: temp() };
  setLevel(running.data, "notice");
  running.job = await using({ repo: running.repo, data: running.data }, async (c) =>
    jobIdIn((await c.call("start_job", { repo: ".", intent: "keep going", files: ["greeting.txt"] })).text),
  );
  const runningPre = head(running.repo);
  const first = await mergeAt("notice", running);
  refused(first.reply);
  assert.match(first.reply.text, /running/);
  assert.equal(head(running.repo), runningPre);

  const undone = await finished();
  await using({ repo: undone.repo, data: undone.data }, async (c) => {
    const reply = await c.call("undo_job", { job: undone.job });
    assert.equal(reply.isError, false, reply.text);
  });
  const undonePre = head(undone.repo);
  const second = await mergeAt("notice", undone);
  refused(second.reply);
  assert.match(second.reply.text, /undone/);
  unchanged(undone.repo, undonePre);

  const never = await finished();
  const neverPre = head(never.repo);
  const third = await mergeAt("notice", { ...never, job: `job-${randomUUID()}` });
  refused(third.reply);
  assert.match(third.reply.text, /no such job/);
  unchanged(never.repo, neverPre);
});

test("a repo on another branch than the job's start, or a job started from a detached HEAD, is not merged", async () => {
  const ctx = await finished();
  git(ctx.repo, "switch", "-q", "-c", "elsewhere");
  const pre = head(ctx.repo);
  const { reply } = await mergeAt("notice", ctx);
  refused(reply);
  assert.match(reply.text, /elsewhere/);
  assert.match(reply.text, /main/);
  assert.equal(head(ctx.repo, "elsewhere"), pre);
  assert.equal(head(ctx.repo), pre);

  const repo = makeRepo();
  git(repo, "switch", "-q", "--detach");
  const detached = await finished({ repo });
  const detachedPre = head(repo, "HEAD");
  const second = await mergeAt("notice", detached);
  refused(second.reply);
  assert.match(second.reply.text, /detached/);
  assert.equal(head(repo, "HEAD"), detachedPre);
  assert.equal(head(repo), detachedPre);
});

test("an uncommitted change of the person's to a file the job changed refuses the merge before git runs", async () => {
  const ctx = await finished();
  put(ctx.repo, "greeting.txt", "my own edit\n");
  const pre = head(ctx.repo);
  const { reply } = await mergeAt("notice", ctx);
  refused(reply);
  assert.ok(reply.text.includes("greeting.txt"), reply.text);
  assert.match(reply.text, /Tell the person/);
  unchanged(ctx.repo, pre, "M greeting.txt");
  assert.equal(get(ctx.repo, "greeting.txt"), "my own edit\n");
});

test("an untracked file of the person's at a path the job adds refuses as a merge refusal, and the file is untouched", async () => {
  const ctx = await finished({ files: { "new.txt": "from the job\n" } });
  put(ctx.repo, "new.txt", "the person's own\n");
  const pre = head(ctx.repo);
  const { reply } = await mergeAt("notice", ctx);
  refused(reply);
  assert.ok(reply.text.includes("new.txt"), reply.text);
  assert.match(reply.text, /Tell the person/);
  assert.doesNotMatch(reply.text, /would be overwritten|error:/);
  unchanged(ctx.repo, pre, "?? new.txt");
  assert.equal(get(ctx.repo, "new.txt"), "the person's own\n");
});

test("a level file written looser during the session still asks: the strictest level seen holds", async () => {
  const ctx = await finished();
  const pre = head(ctx.repo);
  setLevel(ctx.data, "confirm");
  await using({ repo: ctx.repo, data: ctx.data, answer: CANCEL }, async (c) => {
    setLevel(ctx.data, "auto");
    const reply = await c.call("merge_job", { job: ctx.job });
    refused(reply);
    assert.equal(c.asked.length, 1);
    unchanged(ctx.repo, pre);
  });
});

test("after a merge, undo hands back git revert and changes nothing itself", async () => {
  const ctx = await finished();
  const { reply } = await mergeAt("notice", ctx);
  assert.equal(reply.isError, false, reply.text);
  await using({ repo: ctx.repo, data: ctx.data }, async (c) => {
    const undo = await c.call("undo_job", { job: ctx.job });
    assert.equal(undo.isError, true, undo.text);
    assert.ok(undo.text.includes(`git revert ${ctx.commit}`), undo.text);
  });
  assert.equal(head(ctx.repo), ctx.commit);
  assert.equal(git(ctx.repo, "status", "--porcelain"), "");
});

test("a level file damaged at the start refuses the merge with the person-addressed line", async () => {
  const ctx = await finished();
  const pre = head(ctx.repo);
  writeFileSync(path.join(ctx.data, "permission.json"), "{");
  const reply = await using({ repo: ctx.repo, data: ctx.data }, (c) => c.call("merge_job", { job: ctx.job }));
  refused(reply);
  assert.match(reply.text, /Tell the person: mend that file/);
  unchanged(ctx.repo, pre);
});

test("a job merged once is refused the second time as already merged", async () => {
  const ctx = await finished();
  setLevel(ctx.data, "notice");
  await using({ repo: ctx.repo, data: ctx.data }, async (c) => {
    assert.equal((await c.call("merge_job", { job: ctx.job })).isError, false);
    const again = await c.call("merge_job", { job: ctx.job });
    refused(again);
    assert.match(again.text, /already merged/);
  });
  assert.equal(head(ctx.repo), ctx.commit);
});

/** A finished job as an older helper left it, whose commit holds these files. */
function plantJob(repo, data, files, planned = Object.keys(files)) {
  const id = `job-${randomUUID()}`;
  const start = head(repo);
  git(repo, "switch", "-q", "-c", `vladz/${id}`);
  for (const [file, content] of Object.entries(files)) put(repo, file, content);
  git(repo, "add", "--", ...Object.keys(files));
  git(repo, "commit", "-q", "-m", "vladz: an older job", "-m", `vladz-job: ${id}`);
  const sha = head(repo, "HEAD");
  git(repo, "switch", "-q", "main");
  const journal = new Journal({ dataRoot: data });
  const plan = { repo, intent: "an older job", files: planned, originalBranch: "main", defaultBranch: "main", head: start };
  journal.checkpoint(id, { state: "planned", type: "plan", ...plan, approval: "permission settings" });
  journal.checkpoint(id, { state: "running" });
  journal.checkpoint(id, { state: "running", type: "commit", sha, blobs: {} });
  journal.checkpoint(id, { state: "done" });
  return { id, sha };
}

for (const [kind, files, named] of [
  ["an env file", { ".env": "KEY=1\n" }, ".env"],
  ["a database file", { "data/app.db": "x" }, "data/app.db"],
  [
    "a file in a folder the job's code writes local data to",
    {
      "src/store.js": 'import fs from "node:fs";\nexport const save = (t) => fs.writeFileSync(".store/notes.json", t);\n',
      ".store/notes.json": "{}\n",
    },
    ".store/notes.json",
  ],
]) {
  test(`a job commit holding ${kind} is never merged`, async () => {
    const repo = makeRepo();
    const data = temp();
    setLevel(data, "notice");
    const { id } = plantJob(repo, data, files);
    const pre = head(repo);
    const { reply } = await mergeAt("notice", { repo, data, job: id });
    refused(reply);
    assert.ok(reply.text.includes(named), reply.text);
    unchanged(repo, pre);
  });
}

test("a job commit that does not sit on where the job started is not merged: it would carry another commit's change", async () => {
  const repo = makeRepo();
  const data = temp();
  setLevel(data, "notice");
  const start = head(repo);
  const id = `job-${randomUUID()}`;
  git(repo, "switch", "-q", "-c", `vladz/${id}`);
  put(repo, "other.txt", "slipped in\n");
  git(repo, "commit", "-q", "-am", "not the job's");
  put(repo, "greeting.txt", "hi\n");
  git(repo, "commit", "-q", "-am", "vladz: the job", "-m", `vladz-job: ${id}`);
  const sha = head(repo, "HEAD");
  git(repo, "switch", "-q", "main");
  const journal = new Journal({ dataRoot: data });
  journal.checkpoint(id, { state: "planned", type: "plan", repo, intent: "x", files: ["greeting.txt"], originalBranch: "main", defaultBranch: "main", head: start, approval: "permission settings" });
  journal.checkpoint(id, { state: "running" });
  journal.checkpoint(id, { state: "running", type: "commit", sha, blobs: {} });
  journal.checkpoint(id, { state: "done" });
  const { reply } = await mergeAt("notice", { repo, data, job: id });
  refused(reply);
  assert.match(reply.text, /does not start where the job started/);
  unchanged(repo, start);
  assert.equal(get(repo, "other.txt"), "other\n");
});

test("an ignored file of the person's at a path the job adds is never overwritten", async () => {
  const ctx = await finished({ files: { "notes.txt": "from the job\n" } });
  put(ctx.repo, ".gitignore", "notes.txt\n");
  git(ctx.repo, "add", ".gitignore");
  git(ctx.repo, "commit", "-q", "-m", "ignore my notes");
  put(ctx.repo, "notes.txt", "the person's own, ignored\n");
  const pre = head(ctx.repo);
  const { reply } = await mergeAt("notice", ctx);
  // Two guards hold this, each alone: the check before git runs, and git's own --no-overwrite-ignore.
  refused(reply);
  unchanged(ctx.repo, pre);
  assert.equal(get(ctx.repo, "notes.txt"), "the person's own, ignored\n");
});

// ---- merges that change nothing of the person's beyond the plan ----

test("a rename on the person's branch never carries the job's edit into a file the plan did not name", async () => {
  const ctx = await finished();
  git(ctx.repo, "mv", "greeting.txt", "hello.txt");
  git(ctx.repo, "commit", "-q", "-m", "renamed by the person");
  const pre = head(ctx.repo);
  const { reply } = await mergeAt("notice", ctx);
  refused(reply);
  unchanged(ctx.repo, pre);
  assert.equal(get(ctx.repo, "hello.txt"), "hello\n");
});

test("the person's own merge.autostash setting never stashes and re-applies their work: a staged change stays staged", async () => {
  const ctx = await finished();
  git(ctx.repo, "config", "merge.autostash", "true");
  put(ctx.repo, "other.txt", "staged by the person\n");
  git(ctx.repo, "add", "other.txt");
  const { reply } = await mergeAt("notice", ctx);
  assert.equal(reply.isError, false, reply.text);
  assert.equal(head(ctx.repo), ctx.commit);
  assert.equal(git(ctx.repo, "diff", "--cached", "--name-only"), "other.txt");
  assert.equal(git(ctx.repo, "diff", "--name-only"), "");
  assert.equal(git(ctx.repo, "stash", "list"), "");
});

test("the merge command moves the branch only forward, never over an ignored file, and never stashes", () => {
  assert.deepEqual(jobsModule.MERGE_COMMAND?.("abc"), ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "--no-edit", "abc"]);
});

test("two merge calls at once for the same job ask one question: changes are queued one after another", async () => {
  const ctx = await finished();
  const pre = head(ctx.repo);
  setLevel(ctx.data, "confirm");
  await using({ repo: ctx.repo, data: ctx.data, answer: CANCEL }, async (c) => {
    const [first, second] = await Promise.all([c.call("merge_job", { job: ctx.job }), c.call("merge_job", { job: ctx.job })]);
    refused(first);
    refused(second);
    assert.equal(c.asked.length, 1);
  });
  unchanged(ctx.repo, pre);
});

test("after a merge into a branch that is not the default one, undo still hands back git revert", async () => {
  const repo = makeRepo();
  git(repo, "switch", "-q", "-c", "feature");
  const ctx = await finished({ repo });
  const { reply } = await mergeAt("notice", ctx);
  assert.equal(reply.isError, false, reply.text);
  assert.equal(head(repo, "feature"), ctx.commit);
  await using({ repo, data: ctx.data }, async (c) => {
    const undo = await c.call("undo_job", { job: ctx.job });
    assert.equal(undo.isError, true, undo.text);
    assert.ok(undo.text.includes(`git revert ${ctx.commit}`), undo.text);
  });
  assert.equal(head(repo, "feature"), ctx.commit);
});

// ---- the person's own git between the merge's checks and its command ----

async function finishedHere() {
  const ctx = setup({ level: "notice" });
  const job = jobIdIn(await ctx.jobs.startJob({ repo: ".", intent: "change the greeting", files: ["greeting.txt"] }));
  ctx.jobs.writeFile({ job, path: "greeting.txt", content: "hi\n" });
  ctx.jobs.finishJob({ job, summary: "" });
  return { ...ctx, job, pre: head(ctx.repo), commit: head(ctx.repo, `vladz/${job}`) };
}
const withSeams = (ctx, seams) => jobsModule.createJobs({ cwd: ctx.repo, env: ctx.env, seams });
const mergeRecords = (ctx) => new Journal({ dataRoot: ctx.data }).readCheckpoints(ctx.job).filter((r) => r.type === "merge");
const refusedHere = (pattern) => (err) => {
  assert.match(err.message, pattern);
  assert.ok(err.message.endsWith(MERGE_LINE), err.message);
  return true;
};

test("the person fast-forwards the branch to the job themselves after the checks: nothing is recorded as VladZ's merge", async () => {
  const ctx = await finishedHere();
  const jobs = withSeams(ctx, { afterChecks: () => git(ctx.repo, "merge", "-q", "--ff-only", `vladz/${ctx.job}`) });
  await assert.rejects(jobs.mergeJob({ job: ctx.job }), refusedHere(/moved, or the repo left it/));
  assert.equal(mergeRecords(ctx).length, 0);
  assert.equal(head(ctx.repo), ctx.commit, "the person's own merge stands");
});

test("the person switches branch after the checks: refused before git runs, nothing moved", async () => {
  const ctx = await finishedHere();
  const jobs = withSeams(ctx, { afterChecks: () => git(ctx.repo, "switch", "-q", "-c", "elsewhere") });
  await assert.rejects(jobs.mergeJob({ job: ctx.job }), refusedHere(/moved, or the repo left it/));
  assert.equal(head(ctx.repo), ctx.pre);
  assert.equal(head(ctx.repo, "elsewhere"), ctx.pre);
  assert.equal(mergeRecords(ctx).length, 0);
});

test("the person switches branch right before git runs: the reply says which branch moved and how to put it back", async () => {
  const ctx = await finishedHere();
  const jobs = withSeams(ctx, { beforeCommand: () => git(ctx.repo, "switch", "-q", "-c", "elsewhere") });
  await assert.rejects(jobs.mergeJob({ job: ctx.job }), (err) => {
    refusedHere(/the repo was on elsewhere, not main, when git ran/)(err);
    assert.ok(err.message.includes(`reset --keep ${ctx.pre}`), err.message);
    return true;
  });
  assert.equal(head(ctx.repo), ctx.pre, "main did not move");
  assert.equal(mergeRecords(ctx).length, 0);
});

// ---- a post-merge hook that switches branch ----

test("a post-merge hook that switches branch: the merge that landed is reported as made, and where the repo is now", async () => {
  const repo = makeRepo();
  put(repo, ".git/hooks/post-merge", "#!/bin/sh\ngit switch -q -c elsewhere\n");
  chmodSync(path.join(repo, ".git", "hooks", "post-merge"), 0o755);
  const ctx = await finished({ repo });
  const { reply } = await mergeAt("notice", ctx);
  assert.equal(reply.isError, false, reply.text);
  assert.ok(reply.text.includes(`Merged job ${ctx.job} into main:`), reply.text);
  assert.match(reply.text, /the repo is now on elsewhere/);
  assert.equal(head(repo), ctx.commit);
  assert.equal(mergeRecords(ctx).length, 1);
});
