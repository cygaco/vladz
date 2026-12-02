import assert from "node:assert/strict";
import { test } from "node:test";
import { Journal } from "../src/journal.js";
import { STATES, TRANSITIONS, assertTransition, canTransition, isOpen, isTerminal } from "../src/state-machine.js";
import { setup, start } from "./fixtures.js";

test("the table lists every state and allows exactly the job's life", () => {
  assert.deepEqual(Object.keys(TRANSITIONS).sort(), Object.values(STATES).sort());
  const allowed = [
    "planned>running",
    "running>done",
    "running>cancelled",
    "done>undone",
  ];
  for (const from of Object.values(STATES)) {
    for (const to of Object.values(STATES)) {
      assert.equal(canTransition(from, to), allowed.includes(`${from}>${to}`), `${from} -> ${to}`);
    }
  }
  assert.throws(() => assertTransition("cancelled", "running"), /cannot go/);
  assert.equal(canTransition("constructor", "done"), false);
});

test("cancelled and undone are the end; planned and running are unfinished", () => {
  assert.deepEqual(Object.values(STATES).filter(isTerminal), ["cancelled", "undone"]);
  assert.deepEqual(Object.values(STATES).filter(isOpen), ["planned", "running"]);
});

test("the journal records the whole path of a job, ending once", async () => {
  const ctx = setup();
  const job = await start(ctx, ["greeting.txt"]);
  ctx.jobs.writeFile({ job, path: "greeting.txt", content: "hi\n" });
  ctx.jobs.finishJob({ job, summary: "hi" });
  ctx.jobs.undoJob({ job });
  const states = new Journal({ dataRoot: ctx.data }).readCheckpoints(job).map((r) => r.state);
  assert.deepEqual([...new Set(states)], ["planned", "running", "done", "undone"]);
  assert.equal(states.filter((s) => s === "undone").length, 1);
});

test("a finished, cancelled or undone job refuses further work", async () => {
  const ctx = setup();
  const job = await start(ctx, ["greeting.txt"]);
  ctx.jobs.undoJob({ job });
  assert.throws(() => ctx.jobs.writeFile({ job, path: "greeting.txt", content: "x" }), /is cancelled/);
  assert.throws(() => ctx.jobs.finishJob({ job, summary: "" }), /is cancelled/);
  assert.throws(() => ctx.jobs.undoJob({ job }), /is cancelled/);
});
