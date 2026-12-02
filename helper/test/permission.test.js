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
