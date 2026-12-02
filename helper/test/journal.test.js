import assert from "node:assert/strict";
import { appendFileSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { generateJobId, isJobId } from "../src/ids.js";
import { Journal } from "../src/journal.js";
import { STATES } from "../src/state-machine.js";
import { temp } from "./fixtures.js";

test("a half-written last line is skipped, and the job still reads as unfinished", () => {
  const dataRoot = temp();
  const journal = new Journal({ dataRoot });
  const id = generateJobId();
  journal.checkpoint(id, { state: STATES.PLANNED });
  journal.checkpoint(id, { state: STATES.RUNNING });
  appendFileSync(path.join(dataRoot, "journal", `${id}.jsonl`), '{"ts":"x","state":"done","meta":{"ph');

  assert.equal(journal.readCheckpoints(id).length, 2);
  assert.equal(journal.lastCheckpoint(id).state, STATES.RUNNING);
  assert.deepEqual(journal.findInterrupted().map((j) => j.jobId), [id]);
});

test("a record written after a half-written line is still readable", () => {
  const dataRoot = temp();
  const journal = new Journal({ dataRoot });
  const id = generateJobId();
  journal.checkpoint(id, { state: STATES.RUNNING });
  appendFileSync(path.join(dataRoot, "journal", `${id}.jsonl`), '{"torn');
  journal.checkpoint(id, { state: STATES.DONE });
  assert.equal(journal.lastCheckpoint(id).state, STATES.DONE);
  assert.deepEqual(journal.findInterrupted(), []);
});

test("the journal writes only inside <data>/journal", () => {
  const dataRoot = temp();
  new Journal({ dataRoot }).checkpoint(generateJobId(), { state: STATES.PLANNED });
  assert.deepEqual(readdirSync(dataRoot), ["journal"]);
});

test("the journal refuses anything that is not a job id before touching a path", () => {
  const dataRoot = temp();
  const journal = new Journal({ dataRoot });
  for (const bad of ["../x", "job-../../x", "", undefined]) {
    assert.throws(() => journal.checkpoint(bad, { state: STATES.PLANNED }), /not a job id/);
    assert.throws(() => journal.readCheckpoints(bad), /not a job id/);
  }
  assert.ok(!existsSync(path.join(dataRoot, "journal")));
});

test("generated job ids pass the check and look-alikes do not", () => {
  const id = generateJobId();
  assert.ok(isJobId(id));
  for (const bad of [`${id}/..`, `../${id}`, `${id}\n`, id.toUpperCase(), "job-1"]) assert.ok(!isJobId(bad), bad);
});
