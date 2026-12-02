// The receipt for a job: a version number and three parts (what changed, how to
// undo it, which model). The helper cannot see which model ran, so a receipt
// only ever says which model and effort were requested.

import { NAME } from "./name.js";

export const RECEIPT_SCHEMA_VERSION = 1;
export const RECEIPT_PARTS = Object.freeze(["changed", "undo", "model"]);

export const MODEL_NOTE = Object.freeze({
  requested: "opus",
  effort: "high",
  note: "the helper cannot see which model ran",
});

export function buildReceipt({ changed = null, undo = null, model = MODEL_NOTE } = {}) {
  return { schema_version: RECEIPT_SCHEMA_VERSION, changed, undo, model };
}

/** Checks the version and the part names, not what is inside them. */
export function isWellFormedReceiptEnvelope(receipt) {
  if (!receipt || typeof receipt !== "object") return false;
  const expected = ["schema_version", ...RECEIPT_PARTS].sort();
  const keys = Object.keys(receipt).sort();
  return (
    keys.length === expected.length &&
    keys.every((key, i) => key === expected[i]) &&
    receipt.schema_version === RECEIPT_SCHEMA_VERSION
  );
}

/**
 * The one line a finished job ends with. `model` and `effort` are what was
 * requested; without them, what the agent file asks for.
 */
export function receiptLine({ jobId, files, branch, commit, model = MODEL_NOTE.requested, effort = MODEL_NOTE.effort }) {
  const requested = `Receipt — requested model: ${model}, effort ${effort}`;
  if (!commit) return `${requested} · nothing changed · nothing to undo`;
  return (
    `${requested} · ${files} ${files === 1 ? "file" : "files"} changed on branch ${branch} ` +
    `(commit ${commit.slice(0, 7)}) · undo: ask ${NAME} to undo job ${jobId}`
  );
}
