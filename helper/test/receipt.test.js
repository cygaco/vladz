import assert from "node:assert/strict";
import { test } from "node:test";
import { Journal } from "../src/journal.js";
import {
  RECEIPT_SCHEMA_VERSION,
  buildReceipt,
  isWellFormedReceiptEnvelope,
  receiptLine,
} from "../src/receipt.js";
import { setup, start } from "./fixtures.js";

test("a receipt is a version number and exactly three parts", () => {
  const receipt = buildReceipt({ changed: 1, undo: "two" });
  assert.equal(receipt.schema_version, RECEIPT_SCHEMA_VERSION);
  assert.deepEqual(Object.keys(receipt).sort(), ["changed", "model", "schema_version", "undo"]);
  assert.ok(isWellFormedReceiptEnvelope(receipt));
  assert.ok(!isWellFormedReceiptEnvelope({ ...receipt, extra: 1 }));
  assert.equal(receipt.model.requested, "opus");
  assert.equal(receipt.model.effort, "high");
});

test("the receipt line says which model and effort were requested, what changed and how to undo", () => {
  const line = receiptLine({ jobId: "job-x", files: 2, branch: "vladz/job-x", commit: "abcdef0123" });
  assert.equal(
    line,
    "Receipt — requested model: opus, effort high · 2 files changed on branch vladz/job-x (commit abcdef0) · " +
      "undo: ask VladZ to undo job job-x",
  );
  assert.equal(
    receiptLine({ commit: null }),
    "Receipt — requested model: opus, effort high · nothing changed · nothing to undo",
  );
  assert.match(
    receiptLine({ jobId: "job-x", files: 1, branch: "b", commit: "abcdef0123", model: "haiku", effort: "low" }),
    /^Receipt — requested model: haiku, effort low · 1 file changed on branch b/,
  );
});

test("a finished job keeps its receipt in the journal and shows it in status", async () => {
  const ctx = setup();
  const job = await start(ctx, ["greeting.txt"]);
  ctx.jobs.writeFile({ job, path: "greeting.txt", content: "hi\n" });
  const reply = ctx.jobs.finishJob({ job, summary: "hi" });

  const done = new Journal({ dataRoot: ctx.data }).lastCheckpoint(job);
  assert.equal(done.state, "done");
  assert.ok(isWellFormedReceiptEnvelope(done.receipt));
  assert.equal(reply.split("\n").at(-1), done.receiptLine);
  assert.equal(JSON.parse(ctx.jobs.status()).jobs[0].receipt, done.receiptLine);
});
