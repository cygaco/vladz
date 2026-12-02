// The approvals for jobs that run in the background. The person says yes once,
// up front; that yes is saved as one file, which one later run may use once.
// This is the only module that names the folder or touches the files in it.

import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { generatePlanId, isPlanId } from "./ids.js";
import { Refusal } from "./refusal.js";

export const MODELS = Object.freeze(["opus", "sonnet", "haiku", "fable"]);
const MODEL_ID = /^claude-[a-z0-9.-]{1,60}$/;
export const EFFORTS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);
export const DEFAULT_MODEL = "opus";
export const DEFAULT_EFFORT = "high";
export const MAX_BRIEF = 4000;
export const VALID_MINUTES = 30;

const VALID_MS = VALID_MINUTES * 60_000;
const CLOCK_SLACK_MS = 2 * 60_000;
const MAX_FILES = 50;
export const MAX_APPROVAL_BYTES = 64 * 1024;
const MAX_RESULT_BYTES = 2 * 1024 * 1024;
const FIELDS = Object.freeze([
  "schema_version",
  "plan",
  "repo",
  "intent",
  "brief",
  "files",
  "model",
  "effort",
  "created_at",
  "expires_at",
  "digest",
]);
// Allowing a tool only approves it in advance; it does not limit the run. The
// denied list is what keeps a tool out of the run, whatever the person's own
// settings already allow.
export const RUN_ALLOWED_TOOLS = Object.freeze([
  "Read",
  "Grep",
  "Glob",
  "mcp__vladz__status",
  "mcp__vladz__start_approved_job",
  "mcp__vladz__write_file",
  "mcp__vladz__edit_file",
  "mcp__vladz__finish_job",
]);
export const RUN_DENIED_TOOLS = Object.freeze([
  "mcp__vladz__start_job",
  "mcp__vladz__plan_back_office",
  "mcp__vladz__undo_job",
]);
// A shell could read these as something other than part of a file name. The
// curly quotes are here because PowerShell treats them as quotes.
const UNSAFE_IN_COMMAND = /["'$`%!;&|<>\\\p{Cc}\p{Zl}\p{Zp}‘-‟]/u;

// Characters that could make the question show something other than what is
// saved and later followed. Line feeds and tabs are ordinary text.
const HIDDEN_IN_BRIEF = /(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}]/u;

export const isAllowedModel = (value) =>
  typeof value === "string" && (MODELS.includes(value) || MODEL_ID.test(value));
export const isAllowedEffort = (value) => EFFORTS.includes(value);

/** The brief, trimmed, if it is of an allowed length and plain text. */
export function checkBrief(value) {
  if (typeof value !== "string") throw new Refusal("brief must be a string");
  const brief = value.trim();
  if (!brief || brief.length > MAX_BRIEF) throw new Refusal(`brief must be 1 to ${MAX_BRIEF} characters`);
  if (HIDDEN_IN_BRIEF.test(brief)) {
    throw new Refusal("the brief has a control or invisible character; write it as plain text");
  }
  return brief;
}

/** What the job journal calls the approval of a job started from a plan. */
export const approvalLabel = (plan) => `back office plan ${plan}`;

function folderOf(dataDir, plan) {
  // The id ends up in a path, so its shape is checked first, always.
  if (!isPlanId(plan)) throw new Refusal("that is not a plan id");
  return path.join(dataDir, "back-office", plan);
}

/**
 * The command the person's own session runs in the background. It holds nothing
 * a person wrote: only the plan id, the two checked choices and the result path.
 */
export function buildCommand({ dataDir, plan, model, effort }) {
  if (!isAllowedModel(model)) {
    throw new Refusal(`model must be one of ${MODELS.join(", ")}, or a full id starting with claude-`);
  }
  if (!isAllowedEffort(effort)) throw new Refusal(`effort must be one of ${EFFORTS.join(", ")}`);
  const resultPath = path.join(folderOf(dataDir, plan), "result.json").split(path.sep).join("/");
  if (UNSAFE_IN_COMMAND.test(resultPath)) {
    throw new Refusal(
      "the data folder path has a character that is not safe in a command; " +
        "set VLADZ_DATA_DIR to a plain folder path",
    );
  }
  const command =
    `claude -p "Carry out back office plan ${plan}." --agent vladz --model ${model} --effort ${effort} ` +
    `--allowedTools "${RUN_ALLOWED_TOOLS.join(",")}" --disallowedTools "${RUN_DENIED_TOOLS.join(",")}" ` +
    `--output-format json > "${resultPath}"`;
  return { command, resultPath };
}

/**
 * The canonical form of a record: every field but the digest, keys sorted,
 * JSON.stringify of a fresh object built in that order, files kept in their
 * order.
 *
 * The digest catches a damaged or hand-edited file. Anything that can write the
 * data folder can recompute it, so it does not stop a forged approval.
 */
export function digestOf(record) {
  const keys = Object.keys(record)
    .filter((key) => key !== "digest")
    .sort();
  const canonical = JSON.stringify(Object.fromEntries(keys.map((key) => [key, record[key]])));
  return `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}

/**
 * Everything an approval would be, without writing it. Refuses one whose command
 * cannot be built or whose file would be too large to read back.
 */
export function draftApproval({ dataDir, repo, intent, brief, files, model, effort, now = Date.now() }) {
  const plan = generatePlanId();
  const { command, resultPath } = buildCommand({ dataDir, plan, model, effort });
  const record = {
    schema_version: 1,
    plan,
    repo,
    intent,
    brief,
    files: [...files],
    model,
    effort,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + VALID_MS).toISOString(),
  };
  record.digest = digestOf(record);
  const text = `${JSON.stringify(record, null, 2)}\n`;
  if (Buffer.byteLength(text, "utf8") > MAX_APPROVAL_BYTES) {
    throw new Refusal("the plan is too large to save; list fewer or shorter files, or write a shorter brief");
  }
  return { plan, command, resultPath, text };
}

/** Save one approval. Nothing is written if it cannot be drafted. */
export function createApproval(details) {
  const { plan, command, resultPath, text } = draftApproval(details);
  const dir = folderOf(details.dataDir, plan);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "approval.json"), text, { flag: "wx" });
  } catch (err) {
    throw new Refusal(`cannot save the approval (${err.code ?? err.message})`);
  }
  return { plan, dir, command, resultPath };
}

const isText = (value) => typeof value === "string" && value.length > 0;
const isTime = (value) =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

/** Parse a saved record and check everything about it but the clock. */
function parseRecord(bytes, plan) {
  const bad = (why) => {
    throw new Refusal(`the approval file is not valid: ${why}`);
  };
  let record;
  try {
    record = JSON.parse(bytes.toString("utf8"));
  } catch {
    bad("it is not JSON");
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) bad("it is not a record");
  if (Object.keys(record).length !== FIELDS.length || !FIELDS.every((field) => Object.hasOwn(record, field))) {
    bad("it does not have exactly the expected fields");
  }
  if (record.schema_version !== 1) bad("unknown schema version");
  if (record.plan !== plan) bad("it belongs to another plan");
  if (!isText(record.repo) || !isText(record.intent) || !isText(record.brief)) bad("a text field is wrong");
  // The saved brief must be exactly what the check would have saved.
  if (checkBrief(record.brief) !== record.brief) bad("the brief has space around it");
  const { files } = record;
  if (!Array.isArray(files) || files.length < 1 || files.length > MAX_FILES || !files.every(isText)) {
    bad("the file list is wrong");
  }
  if (!isAllowedModel(record.model) || !isAllowedEffort(record.effort)) bad("the model or effort is not allowed");
  if (!isTime(record.created_at) || !isTime(record.expires_at)) bad("a time is wrong");
  if (record.digest !== digestOf(record)) bad("its digest does not match its contents");
  return record;
}

function checkClock(record, now) {
  const created = Date.parse(record.created_at);
  const expires = Date.parse(record.expires_at);
  if (created > now + CLOCK_SLACK_MS) throw new Refusal("the approval is dated in the future");
  if (expires - created > VALID_MS) throw new Refusal(`the approval lasts longer than ${VALID_MINUTES} minutes`);
  if (!(expires > created)) throw new Refusal("the approval ends no later than it was made");
  if (!(now < expires)) throw new Refusal("the approval has expired; ask for a new one");
}

/** The bytes of an approval file. A link, a folder or a large file is refused. */
function approvalBytes(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > MAX_APPROVAL_BYTES) {
    throw new Refusal("the approval is not a plain file of at most 64 KB");
  }
  return readFileSync(file);
}

/**
 * Use an approval, once. The order matters: check the id, check the file, take
 * it by renaming it, then make sure what was taken is what was checked.
 */
export function claimApproval({ dataDir, plan, now = Date.now() }) {
  const dir = folderOf(dataDir, plan);
  const approval = path.join(dir, "approval.json");
  const claimed = path.join(dir, "claimed.json");

  let bytes;
  try {
    bytes = approvalBytes(approval);
  } catch (err) {
    if (err instanceof Refusal) throw err;
    throw new Refusal("no approval for this plan, or it was already used");
  }
  const record = parseRecord(bytes, plan);
  checkClock(record, now);

  let taken;
  try {
    renameSync(approval, claimed);
    taken = approvalBytes(claimed);
  } catch (err) {
    if (err instanceof Refusal) throw err;
    throw new Refusal(`the approval could not be taken (${err.code ?? err.message}); it may already be in use`);
  }
  if (!taken.equals(bytes)) throw new Refusal("the approval changed while it was being taken");
  return record;
}

/** The bytes of a plain file, or null when there is none. */
function bytesOrNull(file, limit = Infinity) {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile()) return null;
    if (stat.size > limit) throw new Refusal("the result file is over 2 MB; not reading it");
    return readFileSync(file);
  } catch (err) {
    if (err instanceof Refusal) throw err;
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    throw new Refusal(`cannot read the plan's files (${err.code ?? err.message})`);
  }
}

/** Windows PowerShell writes UTF-16LE when it redirects; other shells UTF-8. */
function decode(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString("utf16le");
  return bytes.toString("utf8").replace(/^﻿/, "");
}

/** The saved record, used or not; null if there is none that checks out. */
function savedRecord(dir, plan) {
  for (const [name, used] of [["claimed.json", true], ["approval.json", false]]) {
    try {
      const bytes = bytesOrNull(path.join(dir, name));
      if (bytes) return { used, record: parseRecord(bytes, plan) };
    } catch {
      return { used, record: null };
    }
  }
  return { used: false, record: null };
}

/** What the background run printed, and what had been asked for. Reads only. */
export function readResult({ dataDir, plan }) {
  const dir = folderOf(dataDir, plan);
  const bytes = bytesOrNull(path.join(dir, "result.json"), MAX_RESULT_BYTES);
  // The shell creates the file, empty, as soon as the run starts.
  if (!bytes?.length) {
    throw new Refusal("no result yet: the background run is still going, or it was not started");
  }
  let output = null;
  try {
    output = JSON.parse(decode(bytes));
  } catch {
    /* reported below */
  }
  if (!output || typeof output !== "object" || Array.isArray(output)) {
    throw new Refusal("the result file is not the run's JSON output");
  }
  return { output, ...savedRecord(dir, plan) };
}
