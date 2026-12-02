// A link or junction on the way to a folder or file is refused before anything follows it:
// no stat, no real-path lookup and no git call on the requested place, and nothing created.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createApproval } from "../src/approvals.js";
import { audit } from "../src/audit-run.js";
import { firstLink } from "../src/link-walk.js";
import { git, makeRepo, put, setup, start, temp } from "./fixtures.js";

const WINDOWS = process.platform === "win32";
const NETWORK = WINDOWS ? "\\\\vladz-no-such-host.invalid\\share" : "//vladz-no-such-host.invalid/share";
const LINKED = /a part of its path is a link or junction|there is a symlink or junction on the way/;

/** How to make each kind of link: a function (target, at) that throws when the platform refuses. */
const KINDS = [
  { name: "a symlink to a network form", target: () => NETWORK, make: (t, at) => symlinkSync(t, at, "dir") },
  { name: "a symlink to a local folder outside", target: () => makeRepo(), make: (t, at) => symlinkSync(t, at, "dir") },
  {
    name: "a junction to a local folder outside",
    target: () => makeRepo(),
    make: (t, at) =>
      WINDOWS ? execFileSync("cmd", ["/c", "mklink", "/J", at, t], { stdio: "pipe" }) : symlinkSync(t, at, "junction"),
  },
];

/** The link, made inside `session` as `name`; null (and the test is shown as skipped) when the platform will not make one. */
function link(t, kind, session, name) {
  const target = kind.target();
  try {
    kind.make(target, path.join(session, name));
  } catch {
    t.skip("this platform will not make this kind of link here");
    return null;
  }
  return target;
}

/** Runs `fn` and counts the git calls it made. */
async function gitCalls(fn) {
  const file = path.join(temp(), "git-trace.txt");
  process.env.GIT_TRACE = file;
  let outcome;
  try {
    outcome = await fn().then(
      () => ({ ok: true }),
      (error) => ({ ok: false, error }),
    );
  } finally {
    delete process.env.GIT_TRACE;
  }
  const trace = existsSync(file) ? readFileSync(file, "utf8") : "";
  return { ...outcome, calls: trace.split("\n").filter((line) => /built-in: git |run_command: /.test(line)).length };
}

const ONLY_THE_SESSIONS = 1; // the one call on the trusted session folder, to learn its repo

/** The refusal, with no git call but the trusted one. */
async function assertRefused(fn, message = LINKED) {
  const { ok, error, calls } = await gitCalls(fn);
  assert.equal(ok, false, "must be refused");
  assert.match(error.message, message);
  assert.ok(calls <= ONLY_THE_SESSIONS, `${calls} git calls; only the trusted one is allowed`);
}

for (const kind of KINDS) {
  test(`status: a repo that is ${kind.name} is refused before any stat or git call on it`, async (t) => {
    const ctx = setup();
    const target = link(t, kind, ctx.repo, "vendor");
    if (!target) return;
    await assertRefused(() => Promise.resolve().then(() => ctx.jobs.status({ repo: "vendor" })));
    await assertRefused(() => Promise.resolve().then(() => ctx.jobs.status({ repo: path.join(ctx.repo, "vendor", "x") })));
  });

  test(`start_job: a repo that is ${kind.name} is refused, and nothing is created`, async (t) => {
    const ctx = setup();
    const target = link(t, kind, ctx.repo, "vendor");
    if (!target) return;
    const before = readdirSync(ctx.data).sort();
    const inTarget = target === NETWORK ? [] : readdirSync(target).sort();
    await assertRefused(() => ctx.jobs.startJob({ repo: "vendor", intent: "x", files: ["a.txt"] }));
    assert.deepEqual(readdirSync(ctx.data).sort(), before, "no job was written");
    if (target !== NETWORK) assert.deepEqual(readdirSync(target).sort(), inTarget, "nothing added to the target");
  });

  test(`plan_back_office: a repo that is ${kind.name} is refused before the question`, async (t) => {
    const ctx = setup();
    if (!link(t, kind, ctx.repo, "vendor")) return;
    let asked = 0;
    const ask = async () => {
      asked += 1;
      return true;
    };
    await assertRefused(() =>
      ctx.jobs.planBackOffice({ repo: "vendor", intent: "x", files: ["a.txt"], brief: "write a.txt" }, ask),
    );
    assert.equal(asked, 0);
    assert.equal(existsSync(path.join(ctx.data, "back-office")), false, "no approval was saved");
  });

  test(`start_approved_job: an approval whose repo is ${kind.name} is refused`, async (t) => {
    const ctx = setup();
    if (!link(t, kind, ctx.repo, "vendor")) return;
    let approval;
    try {
      approval = createApproval({
        dataDir: ctx.data,
        repo: path.join(ctx.repo, "vendor"),
        intent: "x",
        brief: "write a.txt",
        files: ["a.txt"],
        model: "sonnet",
        effort: "low",
      });
    } catch {
      return; // the approval itself refuses such a repo: nothing further to reach
    }
    await assertRefused(() => Promise.resolve().then(() => ctx.jobs.startApprovedJob({ plan: approval.plan })));
  });

  for (const tool of ["write_file", "edit_file"]) {
    test(`${tool}: a path through ${kind.name} is refused, and nothing is created`, async (t) => {
      const ctx = setup();
      put(ctx.repo, "keep.txt", "old\n");
      git(ctx.repo, "add", "keep.txt");
      git(ctx.repo, "commit", "-q", "-m", "keep");
      const job = await start(ctx, ["keep.txt", "vendor/a.txt"]);
      const target = link(t, kind, ctx.repo, "vendor");
      if (!target) return;
      const inTarget = target === NETWORK ? [] : readdirSync(target).sort();
      const call = () =>
        Promise.resolve().then(() =>
          tool === "write_file"
            ? ctx.jobs.writeFile({ job, path: "vendor/a.txt", content: "x\n" })
            : ctx.jobs.editFile({ job, path: "vendor/a.txt", old_text: "old", new_text: "new" }),
        );
      const { ok, error } = await gitCalls(call);
      assert.equal(ok, false);
      assert.match(error.message, /symlink or junction|is not in this job's plan/);
      if (target !== NETWORK) assert.deepEqual(readdirSync(target).sort(), inTarget, "nothing added to the target");
    });
  }

  test(`readiness_audit: a repo that is ${kind.name} is refused`, (t) => {
    const session = makeRepo();
    if (!link(t, kind, session, "vendor")) return;
    const result = audit(path.join(session, "vendor"), { sessionDir: session });
    assert.match(result.problem, /reached through a link/);
    assert.equal(audit(path.join(session, "vendor", "sub"), { sessionDir: session }).problem.length > 0, true);
  });
}

test("the session folder, the repo top above it and a plain subfolder still work", async () => {
  const repo = makeRepo();
  mkdirSync(path.join(repo, "sub", "deeper"), { recursive: true });
  put(repo, "sub/deeper/keep.txt", "keep\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "sub");
  const inside = setup({ repo, cwd: path.join(repo, "sub") });
  for (const arg of [".", "..", path.join(repo, "sub", "deeper"), repo]) {
    assert.equal(JSON.parse(inside.jobs.status({ repo: arg })).repo, repo, arg);
  }
  assert.equal(JSON.parse(setup({ repo }).jobs.status({ repo: "sub" })).repo, repo);
});

test("the walker stops at the first link and ends quietly at a name that is not there", () => {
  const session = temp();
  mkdirSync(path.join(session, "real"));
  assert.equal(firstLink(session, path.join(session, "real")), null);
  assert.equal(firstLink(session, path.join(session, "nope", "deeper")), null);
  assert.equal(firstLink(session, path.dirname(session)), "outside");
  try {
    symlinkSync(path.join(session, "real"), path.join(session, "alias"), "junction");
  } catch {
    return;
  }
  assert.equal(firstLink(session, path.join(session, "alias", "x")), "link");
});
