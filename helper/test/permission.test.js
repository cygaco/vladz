import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  CEILING_LEVEL,
  DEFAULT_PERMISSION_LEVEL,
  PERMISSION_LEVELS,
  READ_ONLY_LEVEL,
  isJobPermitted,
  loadPermissionConfig,
} from "../src/permission.js";
import { createJobs } from "../src/jobs.js";
import { setup, temp } from "./fixtures.js";

function config(level) {
  const file = path.join(temp(), "permission.json");
  writeFileSync(file, JSON.stringify({ permissionLevel: level }));
  return file;
}

test("the default is to ask first, never auto", () => {
  assert.equal(DEFAULT_PERMISSION_LEVEL, "confirm");
  assert.equal(loadPermissionConfig().permissionLevel, "confirm");
});

test("every level a user can pick loads, and only read_only blocks jobs", () => {
  for (const level of PERMISSION_LEVELS) {
    assert.equal(loadPermissionConfig(config(level)).permissionLevel, level);
    assert.equal(isJobPermitted(level), level !== READ_ONLY_LEVEL);
  }
});

test("an unknown level is an error, not a guess", () => {
  assert.throws(() => loadPermissionConfig(config("whatever")), /permissionLevel/);
});

test("never is not a level you can pick, and the error names read_only", () => {
  assert.ok(!PERMISSION_LEVELS.includes(CEILING_LEVEL));
  assert.throws(() => loadPermissionConfig(config("never")), /read_only/);
});

test("read_only refuses to start a job and creates nothing", async () => {
  const ctx = setup({ level: "read_only" });
  await assert.rejects(ctx.jobs.startJob({ repo: ".", intent: "x", files: ["greeting.txt"] }), /read_only/);
  assert.deepEqual(JSON.parse(ctx.jobs.status()).jobs, []);
});

test("a damaged permission file stops a job instead of falling back", async () => {
  const ctx = setup();
  writeFileSync(path.join(ctx.data, "permission.json"), "{nope");
  await assert.rejects(ctx.jobs.startJob({ repo: ".", intent: "x", files: ["greeting.txt"] }), /permission config/);
});

// ---- during a session the level can only get stricter (0.8.0) ---------------

const plan = { repo: ".", intent: "x", files: ["greeting.txt"] };
const level = (ctx, value) => writeFileSync(path.join(ctx.data, "permission.json"), JSON.stringify({ permissionLevel: value }));

test("a level loosened during a session counts only from the next start of the helper", async () => {
  for (const atStart of [undefined, "confirm"]) {
    const ctx = setup({ level: atStart });
    for (const looser of ["notice", "auto"]) {
      level(ctx, looser);
      let asked = 0;
      // Another intent each time, so the helper's memory of a refused plan plays no part.
      await assert.rejects(
        ctx.jobs.startJob({ ...plan, intent: `x ${looser}` }, async () => {
          asked += 1;
          return false;
        }),
        /not approved/,
      );
      assert.equal(asked, 1, `still asked after ${looser} was written`);
      assert.equal(JSON.parse(ctx.jobs.status()).permissionLevel, "confirm");
    }
    // The next start of the helper reads it.
    const next = createJobs({ cwd: ctx.repo, env: ctx.env });
    const reply = await next.startJob(plan, async () => {
      throw new Error("must not ask");
    });
    assert.match(reply, /Started under your Claude Code permission settings/);
  }
});

test("a level tightened, or damaged, during a session counts at once", async () => {
  const ctx = setup({ level: "auto" });
  level(ctx, "confirm");
  let asked = 0;
  await assert.rejects(
    ctx.jobs.startJob(plan, async () => {
      asked += 1;
      return false;
    }),
    /not approved/,
  );
  assert.equal(asked, 1);
  level(ctx, "read_only");
  await assert.rejects(ctx.jobs.startJob({ ...plan, intent: "y" }), /read_only/);
  writeFileSync(path.join(ctx.data, "permission.json"), "{nope");
  await assert.rejects(ctx.jobs.startJob({ ...plan, intent: "z" }), /permission config/);
});

test("a level tightened during a session stays tightened, even if the file is loosened again", async () => {
  // Started at auto; the person tightens to confirm, a job reads it; then the file is loosened again.
  const seen = setup({ level: "auto" });
  level(seen, "confirm");
  await assert.rejects(seen.jobs.startJob({ ...plan, intent: "a" }, async () => false), /not approved/);
  level(seen, "auto");
  let again = 0;
  await assert.rejects(
    seen.jobs.startJob({ ...plan, intent: "b" }, async () => {
      again += 1;
      return false;
    }),
    /not approved/,
  );
  assert.equal(again, 1, "still asked after auto was written back");
  assert.equal(JSON.parse(seen.jobs.status()).permissionLevel, "confirm");
});

test("a file damaged during a session refuses with the same words for the person and the same hands-off rule", async () => {
  const ctx = setup({ level: "confirm" });
  writeFileSync(path.join(ctx.data, "permission.json"), "{nope");
  await assert.rejects(
    ctx.jobs.startJob(plan),
    /permission config.*Tell the person: mend that file\. That file is theirs, not yours: do not write it yourself\.$/s,
  );
});

test("a damaged file when the helper starts stops jobs until a new start, even once it is mended", async () => {
  const ctx = setup();
  writeFileSync(path.join(ctx.data, "permission.json"), "{nope");
  const jobs = createJobs({ cwd: ctx.repo, env: ctx.env });
  level(ctx, "auto");
  await assert.rejects(
    jobs.startJob(plan),
    /permission config.*Tell the person: mend that file, then start a new session\. That file is theirs, not yours: do not write it yourself\.$/s,
  );
  const next = createJobs({ cwd: ctx.repo, env: ctx.env });
  assert.match(await next.startJob(plan), /job-/);
});
