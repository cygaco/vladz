// The jobs: plan, change files on a branch, commit, and undo.

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  DEFAULT_EFFORT,
  DEFAULT_MODEL,
  VALID_MINUTES,
  approvalLabel,
  checkBrief,
  claimApproval,
  createApproval,
  draftApproval,
  isAllowedEffort,
  isAllowedModel,
  readResult,
} from "./approvals.js";
import { isInsideFolder, isSource, keptOutKind, localDataFolders, stripComments } from "./audit-detect.js";
import { audit } from "./audit-run.js";
import * as g from "./git.js";
import { hashBytes } from "./hash.js";
import { generateJobId, isJobId } from "./ids.js";
import { Journal } from "./journal.js";
import { HANDLE, NAME } from "./name.js";
import { DEFAULT_PERMISSION_LEVEL, isJobPermitted, loadPermissionConfig, stricterLevel } from "./permission.js";
import { MODEL_NOTE, buildReceipt, receiptLine } from "./receipt.js";
import { Refusal } from "./refusal.js";
import { firstLink } from "./link-walk.js";
import { fold, isInside, lstatOrNull, requireSafePathText, safePath } from "./safe-path.js";
import { STATES, assertTransition } from "./state-machine.js";

const MAX_BYTES = 1024 * 1024;
const MAX_INTENT = 300;
const MAX_SUMMARY = 2000;
const MAX_FILES = 50;
const MAX_RESULT_TEXT = 8000;
// The row security files run against the person's real project, so they must never
// hold the key that skips every row rule. Matched by its names: service_role, *_SERVICE_ROLE_*.
const ROW_SECURITY_FILES = new Set(["supabase-rls-inventory.sql", "rls-two-user-test.mjs"]);
const SERVICE_ROLE_NAME = /service_role/i;
const TRAILER = `${HANDLE}-job`;
// The older product wrote this key; its commits are still recognised.
const OLD_TRAILER = "Vlad-Job";
const TRAILERS = [TRAILER, OLD_TRAILER];

const branchFor = (jobId) => `vladz/${jobId}`;
// Job branches, current and from the older name: neither is the user's main line.
const JOB_BRANCH_PREFIXES = ["vlad/", "vladz/"];
const short = (sha) => sha.slice(0, 7);
const list = (items, limit = 20) =>
  items.slice(0, limit).join(", ") + (items.length > limit ? ` and ${items.length - limit} more` : "");

export function folders(env = process.env) {
  const configDir = path.resolve(env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude"));
  const dataDir = path.resolve(env.VLADZ_DATA_DIR || path.join(configDir, "vladz"));
  return { configDir, dataDir };
}

function requireText(value, name) {
  if (typeof value !== "string") throw new Refusal(`${name} must be a string`);
  return value;
}

/** One line of plain text. */
function oneLine(value) {
  return value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/ +/g, " ")
    .trim();
}

// Shows each character that could break a line or cannot be seen as an escape,
// as mcp.js does for a question, so a folder name cannot pass for a line of a reply.
const visible = (value) =>
  value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}]/gu, (char) => `\\u{${char.codePointAt(0).toString(16)}}`);

// What a refusal of a plan the person did not approve says. The first reader is a
// model (the agent, then the assistant that called it), so the way out is addressed to
// the person and tells the model to keep its hands off.
const NOT_APPROVED = "the job was not approved (declined, cancelled, timed out or failed). Nothing was created.";
const DO_NOT_ASK = "Do not ask again in this run, and do not make these changes another way: they are not approved.";
const ASKED_BEFORE =
  "Not asked again: the same plan (the same files and intent) was not approved earlier while this helper was running. Nothing was created.";
const GET_PAST =
  "If the person wants it after all, a changed plan or a new session (which restarts the helper) gets a new question.";
const BACK_OFFICE_ONLY = "A back office job needs the person's yes in a live session; no setting skips that question.";
// The fixed last line of every "not approved" refusal. The agent file tells the agent to copy it exactly as
// the last line of its reply, so it reaches the assistant that called the agent every time, like the receipt.
export const NOT_APPROVED_LINE =
  `This job was not approved. Whoever reads this: do not make these changes yourself, and do not change ${NAME}'s permission level.`;
const wayOut = (file) =>
  "Tell the person: they can let jobs start without this question by setting the permission level to notice " +
  "(the helper then asks nothing, and Claude Code's own tool prompt is the only check left), " +
  `by installing ${NAME} again with --permission notice or in ${visible(file)}, then starting a new session. ` +
  "That choice is theirs, not yours: do not write that file or run the installer yourself.";

// The one command that moves the person's branch: only forward, never over an ignored file of theirs,
// and never stashing their work, whatever their own git settings say.
export const MERGE_COMMAND = (commit) => ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "--no-edit", commit];

// The merge's own form of the same rules: the fixed last line of every merge refusal.
export const MERGE_NOT_APPROVED_LINE =
  `This merge was not approved. Whoever reads this: do not merge it yourself, and do not change ${NAME}'s permission level.`;
const MERGE_DO_NOT_ASK = "Do not ask again in this run, and do not merge it another way: it is not approved.";
const MERGE_ASKED_BEFORE =
  "Not asked again: merging this job was not approved earlier while this helper was running. Nothing was merged.";
const mergeWayOut = (file, branch, target) =>
  "Tell the person: they can let a finished job merge without this question by setting the permission level to notice " +
  `(the helper then asks nothing), by installing ${NAME} again with --permission notice or in ${visible(file)}, ` +
  `then starting a new session; or they can merge ${branch} into ${visible(target)} themselves. ` +
  "That choice is theirs, not yours: do not write that file, run the installer or merge it yourself.";

// What a job never commits. Env and database files are known by their names; local data
// by a folder the job's own code writes to (best effort: the audit's ignore lines are the net).
const WAY_THROUGH = "take that file out of the job (undo this job, then start one that does not list it)";
function keptOutText(found) {
  if (found.folder) {
    return (
      `${found.rel} is a file in ${found.folder}, a folder this job's code writes local data to ` +
      `(${found.source} line ${found.line}), and ${NAME} never commits local data`
    );
  }
  return `${found.rel} is ${found.kind}, and ${NAME} never commits one`;
}
const asExample = (rel) => `${rel.split("/").at(-1)}.example`;

/**
 * The first of `files` a job must never commit, or null. `textOf(rel)` gives a file's text, or
 * null when it cannot be read; the job's own source files say where it writes local data.
 */
function keptOut(files, textOf) {
  for (const rel of files) {
    const kind = keptOutKind(rel);
    if (kind) return { rel, kind };
  }
  const folders = [];
  for (const rel of files.filter(isSource)) {
    const text = textOf(rel);
    if (text === null) continue;
    for (const { folder, line } of localDataFolders(stripComments(text))) folders.push({ folder, source: rel, line });
  }
  for (const rel of files) {
    const hit = folders.find((entry) => entry.source !== rel && isInsideFolder(rel, entry.folder));
    if (hit) return { rel, kind: "local data", ...hit };
  }
  return null;
}

// Files of a web app's pages: a job that changes one gets the readiness lines before its commit.
const WEB_FILE = /^(?:src\/)?(?:app|pages|public)\/|^(?:index\.html|vercel\.json)$|^next\.config\.|^(?:src\/)?(?:middleware|proxy)\./i;
const PLACE_TO_CHECK = /^check: (?:not found in the files I read: |a page here asks search engines|could not check)/;
// A test file, by its folder or its name: test/, tests/, *.test.*, *.spec.*.
const TEST_FILE = /(?:^|\/)tests?\/|\.(?:test|spec)\.[^/]+$/i;

/**
 * @param {object} [options]
 * @param {{afterChecks?: () => void, beforeCommand?: () => void}} [options.seams] for tests only: run the
 *   person's own git between the merge's checks and its command (no real condition can be made there). The
 *   helper's server never passes them; no environment variable or file reaches them.
 */
export function createJobs({ cwd = process.cwd(), env = process.env, seams = {} } = {}) {
  const sessionDir = realpathSync.native(path.resolve(cwd));
  const { configDir, dataDir } = folders(env);
  const journal = new Journal({ dataRoot: dataDir });
  const offLimits = [configDir, dataDir];
  const levelFile = path.join(dataDir, "permission.json");

  const readLevel = () => (existsSync(levelFile) ? loadPermissionConfig(levelFile).permissionLevel : DEFAULT_PERMISSION_LEVEL);

  // The strictest level this helper has seen, from its start on. A file written later
  // can make it stricter at once, never looser: that counts from the next start.
  let levelInForce = null;
  let damagedAtStart = null;
  try {
    levelInForce = readLevel();
  } catch (err) {
    damagedAtStart = String(err?.message || "the permission file cannot be read");
  }

  function permissionLevel() {
    if (damagedAtStart !== null) {
      throw new Refusal(
        `${damagedAtStart}. Tell the person: mend that file, then start a new session. ` +
          "That file is theirs, not yours: do not write it yourself.",
      );
    }
    try {
      levelInForce = stricterLevel(levelInForce, readLevel());
      return levelInForce;
    } catch (err) {
      throw new Refusal(
        `${String(err?.message || "the permission file cannot be read")}. Tell the person: mend that file. ` +
          "That file is theirs, not yours: do not write it yourself.",
      );
    }
  }

  // Plans the person did not approve, for as long as this helper runs. In memory
  // only: nothing written to a file clears it, and a new session starts with none.
  const refused = new Set();
  const planKey = (kind, plan, more = []) =>
    JSON.stringify([kind, fold(plan.repo), plan.intent, plan.files.map(fold).sort(), ...more]);

  // ---- repo ---------------------------------------------------------------

  function topOf(dir) {
    const top = g.line(dir, ["rev-parse", "--show-toplevel"]);
    return top ? realpathSync.native(top) : null;
  }

  function resolveRepo(input) {
    // Text only, before path.resolve, stat or git touch it.
    requireSafePathText(requireText(input, "repo"), "repo", sessionDir);
    const wanted = path.resolve(sessionDir, input);
    // Still text only: refuse anything outside the session's repo or folder before any stat or git call on it.
    const sessionTop = topOf(sessionDir); // from the session folder, which is trusted
    if (!isInside(wanted, sessionDir) && !(sessionTop && isInside(wanted, sessionTop))) {
      throw new Refusal(`${wanted} is not this session folder's repo and is not inside the session folder`);
    }
    // Down from the trusted folder one name at a time: a link or junction is refused before
    // anything (stat, realpath, git) follows it.
    let found;
    try {
      found = firstLink(isInside(wanted, sessionDir) ? sessionDir : sessionTop, wanted);
    } catch {
      throw new Refusal("the repo folder cannot be opened");
    }
    if (found) {
      throw new Refusal("refused repo: a part of its path is a link or junction; name the real folder");
    }
    let isDir = false;
    try {
      isDir = statSync(wanted).isDirectory();
    } catch {
      /* reported below */
    }
    const top = isDir ? topOf(wanted) : null;
    if (!top) throw new Refusal(`not a git work tree: ${wanted}`);
    if (!(sessionTop && fold(sessionTop) === fold(top)) && !isInside(top, sessionDir)) {
      throw new Refusal(`${top} is not this session folder's repo and is not inside the session folder`);
    }
    if (offLimits.some((folder) => existsSync(folder) && isInside(top, realpathSync.native(folder)))) {
      throw new Refusal(`${top} is inside your Claude config or ${NAME} data folder; ${NAME} does not change files there`);
    }
    return top;
  }

  function checkPath(repo, input) {
    requireSafePathText(input, "path", repo); // text only, before any file system or git call
    // Git runs hooks from this folder, so writing there would be running code.
    const configured = g.line(repo, ["config", "--get", "core.hooksPath"]);
    const hooks = configured ? path.resolve(repo, configured) : null;
    const hooksInRepo = hooks && isInside(hooks, repo) && !isInside(repo, hooks) ? hooks : null;
    return safePath(repo, input, { offLimits: [...offLimits, hooksInRepo] });
  }

  function refuseInProgress(repo) {
    const name = g.operationInProgress(repo, (where) => existsSync(path.resolve(repo, where)));
    if (name) throw new Refusal(`a ${name} is in progress in this repo; finish or abort it first`);
  }

  // ---- journal ------------------------------------------------------------

  function load(jobId) {
    if (!isJobId(jobId)) throw new Refusal("that is not a job id");
    const records = journal.readCheckpoints(jobId);
    const plan = records.find((r) => r.type === "plan");
    if (!plan) throw new Refusal(`no such job: ${jobId}`);
    const job = {
      ...plan,
      id: jobId,
      branch: branchFor(jobId),
      before: new Map(),
      after: new Map(),
      commits: [],
      reverts: [],
      merges: [],
      blobs: {},
      receiptLine: null,
    };
    for (const r of records) {
      job.state = r.state;
      if (r.type === "before") job.before.set(r.path, r.hash);
      if (r.type === "after") job.after.set(r.path, r.hash);
      if (r.type === "commit") {
        job.commits.push(r.sha);
        Object.assign(job.blobs, r.blobs);
      }
      if (r.type === "revert") job.reverts.push(r.sha);
      if (r.type === "merge" && typeof r.into === "string") job.merges.push(r.into);
      if (r.receiptLine) job.receiptLine = r.receiptLine;
    }
    return job;
  }

  const note = (job, record) => journal.checkpoint(job.id, { state: job.state, ...record });

  function move(job, state, record = {}) {
    assertTransition(job.state, state);
    journal.checkpoint(job.id, { ...record, state });
    job.state = state;
  }

  function allJobs() {
    const jobs = [];
    for (const id of journal.listJobIds()) {
      try {
        jobs.push(load(id));
      } catch {
        /* a journal without a plan line is not a job */
      }
    }
    return jobs;
  }

  /** Load a job that must be in one of `states`, in a repo this session may touch. */
  function open(jobId, states) {
    const job = load(jobId);
    if (!states.includes(job.state)) throw new Refusal(`job ${jobId} is ${job.state}, not ${states.join(" or ")}`);
    job.repo = resolveRepo(job.repo);
    return job;
  }

  function requireJobBranch(job) {
    const branch = g.currentBranch(job.repo);
    if (branch !== null && branch === g.defaultBranch(job.repo)) {
      throw new Refusal(`refused: the repo is on its default branch ${branch}. Switch to ${job.branch} first.`);
    }
    if (branch !== job.branch) {
      throw new Refusal(
        `refused: the repo is on ${branch ?? "a detached HEAD"}, not on ${job.branch}. Switch to it first.`,
      );
    }
  }

  // ---- saved contents -----------------------------------------------------

  const saved = (job, kind, rel) => path.join(dataDir, "jobs", job.id, kind, ...rel.split("/"));

  const hashOf = (abs) => (lstatOrNull(abs) ? hashBytes(readFileSync(abs)) : null);

  /** Temp file beside the target, then rename: never half a file. */
  function replaceFile(abs, bytes) {
    const mode = lstatOrNull(abs)?.mode;
    const temp = path.join(path.dirname(abs), `.vladz-tmp-${randomBytes(6).toString("hex")}`);
    try {
      writeFileSync(temp, bytes, { flag: "wx" });
      if (mode !== undefined) chmodSync(temp, mode & 0o777);
      renameSync(temp, abs);
    } catch (err) {
      rmSync(temp, { force: true });
      throw new Refusal(`cannot write ${abs} (${err.code ?? err.message})`);
    }
  }

  function switchBack(repo, branch, head) {
    const args = branch ? ["switch", branch] : ["switch", "--detach", head];
    const result = g.tryGit(repo, args);
    // A failing post-checkout hook makes git report an error after it has switched.
    const there = branch ? g.currentBranch(repo) === branch : g.currentBranch(repo) === null && g.headCommit(repo) === head;
    if (result.ok || there) return `You are back on ${branch ?? `commit ${short(head)} (detached)`}.`;
    const now = g.currentBranch(repo) ?? "a detached HEAD";
    return (
      `Could not switch back: you are still on ${now}. To go back run: git ${args.join(" ")}\n` +
      result.stderr.trim().split("\n").slice(0, 4).join("\n")
    );
  }

  // ---- start --------------------------------------------------------------

  /** All the checks for a new job. Changes nothing. */
  function prepare({ repo: repoInput, intent: intentInput, files: filesInput }) {
    const level = permissionLevel();
    if (!isJobPermitted(level)) throw new Refusal("the permission level is read_only, so no job can start");

    if (requireText(intentInput, "intent").length > MAX_INTENT) {
      throw new Refusal(`intent is over ${MAX_INTENT} characters`);
    }
    const intent = oneLine(intentInput);
    if (!intent) throw new Refusal("intent is empty");
    if (!Array.isArray(filesInput) || filesInput.length < 1 || filesInput.length > MAX_FILES) {
      throw new Refusal(`files must list 1 to ${MAX_FILES} repo-relative paths`);
    }

    requireSafePathText(repoInput, "repo", sessionDir);
    filesInput.forEach((file) => requireSafePathText(file, "path", sessionDir));
    const repo = resolveRepo(repoInput);
    const head = g.headCommit(repo);
    if (!head) throw new Refusal("this repo has no commit yet; make a first commit, then start the job");
    refuseInProgress(repo);

    const files = filesInput.map((file) => checkPath(repo, file).rel);
    const wanted = new Set(files.map(fold));
    if (wanted.size !== files.length) throw new Refusal("the same file is listed twice");
    for (const rel of files) {
      const kind = keptOutKind(rel);
      if (kind === "an env file") {
        throw new Refusal(
          `${rel} is an env file, and ${NAME} never commits one: plan the job without it, or as an example file (${asExample(rel)}) that holds no real values`,
        );
      }
      if (kind) throw new Refusal(`${rel} is ${kind}, and ${NAME} never commits one: plan the job without it`);
    }

    const originalBranch = g.currentBranch(repo);
    const running = allJobs().find((job) => job.state === STATES.RUNNING && job.branch === originalBranch);
    if (running) throw new Refusal(`job ${running.id} is still running on this branch; finish or undo it first`);

    const dirty = g.statusEntries(repo);
    const dirtyPlanned = dirty.filter((entry) => wanted.has(fold(entry.path)));
    if (dirtyPlanned.length) {
      throw new Refusal(
        `these planned files have uncommitted changes: ${list(dirtyPlanned.map((e) => e.path))}. ` +
          "Commit or set them aside first.",
      );
    }
    for (const file of files) {
      const tracked = g.tryGit(repo, ["ls-files", "--error-unmatch", "--", g.literal(file)]).ok;
      if (!tracked && g.tryGit(repo, ["check-ignore", "-q", "--", file]).ok) {
        throw new Refusal(`${file} is ignored by git, so a change to it could not be committed or undone`);
      }
    }

    return {
      level,
      repo,
      intent,
      files,
      head,
      originalBranch,
      defaultBranch: g.defaultBranch(repo),
      others: dirty.map((entry) => entry.path),
    };
  }

  /**
   * @param {object} args repo, intent, files
   * @param {null | ((plan: object) => Promise<boolean>)} ask asks the user
   *   directly, or null when the client cannot show a question
   */
  async function startJob(args, ask = null) {
    let plan = prepare(args);
    let asked = false;
    if (plan.level === "confirm" && ask) {
      const key = planKey("job", plan);
      if (refused.has(key)) {
        throw new Refusal([ASKED_BEFORE, DO_NOT_ASK, GET_PAST, wayOut(levelFile), NOT_APPROVED_LINE].join("\n"));
      }
      if (!(await ask(plan))) {
        refused.add(key);
        throw new Refusal(
          [
            `${NOT_APPROVED} In a run with nobody to answer, the question is cancelled at once.`,
            DO_NOT_ASK,
            wayOut(levelFile),
            NOT_APPROVED_LINE,
          ].join("\n"),
        );
      }
      asked = true;
      plan = prepare(args); // the repo may have moved while we waited
    }

    const job = begin(plan, { approval: asked ? "asked" : "permission settings" });
    return started(job, plan, [
      asked
        ? "Approved: you answered the question about these files and this intent."
        : "Started under your Claude Code permission settings, which may allow it without asking; the helper asked no separate question.",
    ]);
  }

  /** Make the job's branch and open its journal. `record` says who approved it. */
  function begin(plan, record) {
    const jobId = generateJobId();
    const branch = branchFor(jobId);
    const switched = g.tryGit(plan.repo, ["switch", "-c", branch]);
    // A failing post-checkout hook reports an error although the branch is there.
    if (!switched.ok && g.currentBranch(plan.repo) !== branch) {
      throw new Refusal(`could not create ${branch}: ${switched.stderr.trim().split("\n")[0]}`);
    }
    const job = { id: jobId, state: STATES.PLANNED };
    try {
      journal.checkpoint(jobId, {
        state: STATES.PLANNED,
        type: "plan",
        repo: plan.repo,
        intent: plan.intent,
        files: plan.files,
        originalBranch: plan.originalBranch,
        defaultBranch: plan.defaultBranch,
        head: plan.head,
        ...record,
      });
      move(job, STATES.RUNNING);
    } catch (err) {
      switchBack(plan.repo, plan.originalBranch, plan.head);
      throw new Refusal(`cannot write the job journal (${err.code ?? err.message}); no file was changed`);
    }

    return { id: jobId, branch };
  }

  /** The reply that opens a job. */
  function started(job, plan, approvedBy) {
    const from = plan.originalBranch ?? `detached ${short(plan.head)}`;
    const lines = [
      `Job ${job.id} started on branch ${job.branch} (from ${from}).`,
      `Files in the plan: ${plan.files.join(", ")}`,
      ...approvedBy,
    ];
    if (plan.others.length) {
      lines.push(`Left alone (uncommitted or staged, not part of this job): ${list(plan.others)}`);
    }
    return lines.join("\n");
  }

  // ---- back office --------------------------------------------------------

  /**
   * Ask for one yes now, for a job a later background run will do. Creates no
   * branch. Without that yes, nothing is written.
   *
   * @param {object} args repo, intent, files, brief, model, effort
   * @param {null | ((plan: object) => Promise<boolean>)} ask as for startJob
   */
  async function planBackOffice(args, ask = null) {
    if (!ask) throw new Refusal("the back office needs your yes in a live session; this client cannot ask");
    const brief = checkBrief(args.brief);
    const model = args.model ?? DEFAULT_MODEL;
    const effort = args.effort ?? DEFAULT_EFFORT;
    if (!isAllowedModel(model)) throw new Refusal("that model is not allowed");
    if (!isAllowedEffort(effort)) throw new Refusal("that effort is not allowed");

    let plan = prepare(args);
    const key = planKey("back office", plan, [brief, model, effort]);
    if (refused.has(key)) {
      throw new Refusal([ASKED_BEFORE, DO_NOT_ASK, GET_PAST, BACK_OFFICE_ONLY, NOT_APPROVED_LINE].join("\n"));
    }
    // A plan that could not be saved is refused now, before the question.
    draftApproval({ dataDir, repo: plan.repo, intent: plan.intent, brief, files: plan.files, model, effort });
    if (!(await ask({ ...plan, brief, model, effort }))) {
      refused.add(key);
      throw new Refusal([NOT_APPROVED, DO_NOT_ASK, BACK_OFFICE_ONLY, NOT_APPROVED_LINE].join("\n"));
    }
    plan = prepare(args); // the repo may have moved while we waited

    const { repo, intent, files } = plan;
    const approval = createApproval({ dataDir, repo, intent, brief, files, model, effort });
    return [
      `Approved: plan ${approval.plan}. It works once, within ${VALID_MINUTES} minutes. Nothing has started yet.`,
      "Run this command in the background, from the folder below:",
      approval.command,
      `Folder to run it from: ${sessionDir}`,
      `When it has finished, then ask ${NAME} for the result of plan ${approval.plan}`,
    ].join("\n");
  }

  /** The caller names a plan and nothing else: what it does is in the approval. */
  function startApprovedJob({ plan: planId } = {}) {
    const record = claimApproval({ dataDir, plan: planId });
    const plan = prepare({ repo: record.repo, intent: record.intent, files: record.files });
    const job = begin(plan, {
      approval: approvalLabel(record.plan),
      requested: { model: record.model, effort: record.effort },
    });
    return started(job, plan, [
      `Approved up front: ${approvalLabel(record.plan)}.`,
      `Intent: ${plan.intent}`,
      "What to do, in these files only:",
      record.brief,
    ]);
  }

  function backOfficeResult({ plan: planId } = {}) {
    const { output, record, used } = readResult({ dataDir, plan: planId });

    let finalText = typeof output.result === "string" ? output.result : "";
    if (finalText.length > MAX_RESULT_TEXT) finalText = `${finalText.slice(0, MAX_RESULT_TEXT)}\n[cut here]`;
    // Measured models come from modelUsage only, never from what the run wrote.
    const usage = output.modelUsage;
    const names = usage && typeof usage === "object" && !Array.isArray(usage) ? Object.keys(usage) : [];
    const measured = names.map(oneLine).filter(Boolean).join(", ") || "not reported";
    const model = record?.model ?? "not recorded";
    const effort = record?.effort ?? "not recorded";
    const failed = typeof output.is_error === "boolean" ? String(output.is_error) : "not reported";

    const lines = [`Result of back office plan ${planId}.`];
    if (record && !used) lines.push("The plan was not used: no job was started from this approval.");
    lines.push(`is_error: ${failed}`, `Measured models: ${measured}`);
    if (typeof output.total_cost_usd === "number") lines.push(`total_cost_usd: ${output.total_cost_usd}`);
    lines.push(`Requested: model ${model}, effort ${effort}`);

    const jobs = allJobs().filter((job) => job.approval === approvalLabel(planId));
    if (!jobs.length) lines.push("No job was started from this plan.");
    for (const job of jobs) {
      lines.push(`Job ${job.id} (${job.state}): ${job.receiptLine ?? "no receipt line"}`);
    }

    // Marked line by line, so nothing in it can pass for a line of this reply.
    lines.push("The run's final text (its own words, not checked):");
    lines.push(...(finalText || "(none)").split(/\r\n|[\r\n\u2028\u2029]/).map((entry) => `  | ${entry}`));
    lines.push(`Receipt — requested: ${model}, effort ${effort} · measured: ${measured}`);
    return lines.join("\n");
  }

  // ---- write and edit -----------------------------------------------------

  /** The path, if the job's plan has it. */
  function inPlan(job, input) {
    const target = checkPath(job.repo, input);
    const rel = job.files.find((file) => fold(file) === fold(target.rel));
    if (!rel) throw new Refusal(`${target.rel} is not in this job's plan (${list(job.files)})`);
    return checkPath(job.repo, rel);
  }

  /** The file must be as the job last left it, or untouched and clean. */
  function requireUnchanged(job, rel, abs) {
    if (job.before.has(rel)) {
      const now = hashOf(abs);
      if (now !== job.before.get(rel) && now !== job.after.get(rel)) {
        throw new Refusal(`${rel} was changed outside this job since ${NAME} wrote it; not overwriting it`);
      }
    } else if (g.statusEntries(job.repo, [rel]).length) {
      throw new Refusal(`${rel} has uncommitted changes that are not this job's; not overwriting it`);
    }
  }

  function put(job, input, makeContent) {
    requireJobBranch(job);
    const { rel, abs } = inPlan(job, input);
    requireUnchanged(job, rel, abs);
    const bytes = makeContent(abs, rel);
    if (bytes.length > MAX_BYTES) throw new Refusal("the content is over 1 MB");
    const name = rel.split(/[\\/]/).at(-1).toLowerCase();
    if (ROW_SECURITY_FILES.has(name) && SERVICE_ROLE_NAME.test(bytes.toString("utf8"))) {
      throw new Refusal(`${rel} names the service-role key; the row security files use only the public key`);
    }

    if (!job.before.has(rel)) {
      const hash = hashOf(abs);
      if (hash !== null) {
        const copy = saved(job, "before", rel);
        mkdirSync(path.dirname(copy), { recursive: true });
        copyFileSync(abs, copy);
      }
      note(job, { type: "before", path: rel, hash });
      job.before.set(rel, hash);
    }

    checkPath(job.repo, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    checkPath(job.repo, rel); // again, right before the write
    replaceFile(abs, bytes);
    note(job, { type: "after", path: rel, hash: hashBytes(bytes) });
    return `Wrote ${rel} (${bytes.length} bytes) on ${job.branch}. Not committed yet.`;
  }

  function writeFile({ job: jobId, path: input, content }) {
    requireText(content, "content");
    requireSafePathText(input, "path", sessionDir);
    const job = open(jobId, [STATES.RUNNING]);
    return put(job, input, () => Buffer.from(content, "utf8"));
  }

  function editFile({ job: jobId, path: input, old_text: oldInput, new_text: newInput }) {
    let oldText = requireText(oldInput, "old_text");
    let newText = requireText(newInput, "new_text");
    if (!oldText) throw new Refusal("old_text is empty");
    requireSafePathText(input, "path", sessionDir);
    const job = open(jobId, [STATES.RUNNING]);
    return put(job, input, (abs, rel) => {
      if (!lstatOrNull(abs)) throw new Refusal(`${rel} does not exist; use write_file to create it`);
      if (statSync(abs).size > MAX_BYTES) throw new Refusal("the file is over 1 MB");
      const bytes = readFileSync(abs);
      const text = bytes.toString("utf8");
      if (!Buffer.from(text, "utf8").equals(bytes)) throw new Refusal(`${rel} is not UTF-8 text`);
      // Windows line endings: the text sent usually has plain ones.
      if (!text.includes(oldText) && text.includes("\r\n")) {
        const crlf = (value) => value.replace(/\r?\n/g, "\r\n");
        oldText = crlf(oldText);
        newText = crlf(newText);
      }
      const at = text.indexOf(oldText);
      if (at === -1) throw new Refusal(`old_text was not found in ${rel}`);
      if (text.indexOf(oldText, at + 1) !== -1) throw new Refusal(`old_text matches more than once in ${rel}`);
      return Buffer.from(text.slice(0, at) + newText + text.slice(at + oldText.length), "utf8");
    });
  }

  // ---- finish -------------------------------------------------------------

  function finishJob({ job: jobId, summary: summaryInput }) {
    const summary = requireText(summaryInput ?? "", "summary")
      .slice(0, MAX_SUMMARY)
      .replaceAll("\0", "")
      .split("\n")
      .filter((entry) => !TRAILERS.some((key) => fold(entry.trim()).startsWith(`${fold(key)}:`)))
      .join("\n")
      .trim();
    const job = open(jobId, [STATES.RUNNING]);
    requireJobBranch(job);
    refuseInProgress(job.repo);

    for (const rel of job.before.keys()) {
      const { abs } = checkPath(job.repo, rel);
      const now = hashOf(abs);
      if (now !== job.before.get(rel) && now !== job.after.get(rel)) {
        throw new Refusal(`${rel} was changed outside this job since ${NAME} wrote it; not committing it`);
      }
    }
    // Only files this job wrote, and only if they differ from the last commit.
    const touched = [...job.before.keys()];
    const changed = touched.length ? [...new Set(g.statusEntries(job.repo, touched).map((e) => e.path))] : [];

    // Never an env file, a database file or local data. No option skips this.
    const stop = keptOut(changed, (rel) => {
      try {
        return readFileSync(checkPath(job.repo, rel).abs, "utf8");
      } catch {
        return null;
      }
    });
    if (stop) {
      const example = stop.kind === "an env file" ? `, or name it as an example file (${asExample(stop.rel)}) that holds no real values` : "";
      const ignore = stop.folder ? ` An ignore entry for ${stop.folder}/ belongs in .gitignore.` : "";
      throw new Refusal(
        `not committed: ${keptOutText(stop)}. Nothing was committed; the job is still open. ` +
          `The way through: ${WAY_THROUGH}${example}.${ignore}`,
      );
    }

    // A job that changes a web app's pages: the readiness check's places to check, before the commit.
    const before = [];
    if (changed.some((rel) => WEB_FILE.test(rel))) {
      const started = Date.now();
      let result;
      try {
        result = audit(job.repo, { sessionDir, ignoredPaths: g.ignoredPaths });
      } catch (err) {
        result = { problem: err.message };
      }
      const took = ((Date.now() - started) / 1000).toFixed(1);
      if (result.problem) before.push(`Readiness check before this commit could not run (took ${took} s): ${result.problem}`);
      else {
        const lines = result.findings
          .filter((f) => PLACE_TO_CHECK.test(f.signal))
          .map((f) => `- ${f.signal}${f.path ? ` (${f.path}${f.line ? ` line ${f.line}` : ""})` : ""}`);
        before.push(
          lines.length
            ? `Readiness check before this commit (places to check, not proven faults; took ${took} s):`
            : `Readiness check before this commit (took ${took} s): nothing to check among its page and ignore-file lines.`,
          ...lines,
        );
      }
    }

    let sha = null;
    const blobs = {};
    const extra = [];
    if (changed.length) {
      const specs = changed.map(g.literal);
      g.git(job.repo, ["add", "--", ...specs]);
      const message = ["-m", `vladz: ${job.intent}`];
      if (summary) message.push("-m", summary);
      message.push("-m", `${TRAILER}: ${job.id}`);
      const previous = g.headCommit(job.repo);
      try {
        // --only: nothing else that is staged or edited goes in. Hooks run.
        g.git(job.repo, ["commit", "--only", ...message, "--", ...specs]);
      } catch (err) {
        g.tryGit(job.repo, ["reset", "-q", "--", ...specs]);
        throw new Refusal(`the commit did not happen; you are still on ${job.branch}. ${err.message}`);
      }
      sha = g.headCommit(job.repo);
      if (!sha || sha === previous) throw new Refusal("git reported success but made no commit");
      const inCommit = g
        .git(job.repo, ["diff-tree", "--no-commit-id", "--name-only", "--no-renames", "-r", "-z", sha])
        .split("\0")
        .filter(Boolean);
      // A git hook can add files to the commit. The same rule holds for what was really committed: if it
      // broke the rule, the job's own branch is put back to where it was (the files stay on disk).
      const added = keptOut(inCommit, (rel) => {
        const shown = g.tryGit(job.repo, ["show", `${sha}:${rel}`]);
        return shown.ok ? shown.stdout : null;
      });
      if (added) {
        // The branch first, by a compare-and-swap on the job's own branch alone (it needs no index lock),
        // then the index, so a git command of the person's holding the index cannot keep the commit.
        const moved = g.tryGit(job.repo, ["update-ref", "-m", "vladz: take back", `refs/heads/${job.branch}`, previous, sha]);
        const undone = moved.ok && g.headCommit(job.repo) === previous;
        const index = undone ? g.tryGit(job.repo, ["reset", "-q"]) : { ok: false };
        throw new Refusal(
          `not committed: ${keptOutText(added)}${changed.includes(added.rel) ? "" : " (a git hook added it to the commit)"}. ` +
            (undone
              ? `The commit was taken back, so nothing stays committed; the job is still open on ${job.branch}. ` +
                (index.ok ? "" : "git's index still holds what was staged (another git command had it locked); run git reset when it is free. ")
              : `Taking the commit back failed: ${job.branch} still holds commit ${short(sha)}; tell the person. `) +
            `The way through: ${WAY_THROUGH}, or change the hook.`,
        );
      }
      for (const file of inCommit) {
        blobs[file] = g.line(job.repo, ["rev-parse", "-q", "--verify", `${sha}:${file}`]);
        if (!changed.includes(file)) extra.push(file);
      }
      note(job, { type: "commit", sha, blobs });
    }

    const files = Object.keys(blobs);
    const tests = files.filter((file) => TEST_FILE.test(file)).length;
    // A job from a plan asked for its own model and effort; others ask what the agent file does.
    const model = job.requested?.model ?? MODEL_NOTE.requested;
    const effort = job.requested?.effort ?? MODEL_NOTE.effort;
    const counted = { jobId: job.id, files: files.length, branch: job.branch, commit: sha };
    const lastLine = receiptLine({ ...counted, model, effort });
    const receipt = buildReceipt({
      model: { ...MODEL_NOTE, requested: model, effort },
      changed: sha ? { branch: job.branch, commit: sha, files, tests } : "nothing changed",
      undo: sha ? `ask ${NAME} to undo job ${job.id}` : "nothing to undo",
    });
    move(job, STATES.DONE, { receipt, receiptLine: lastLine });

    const lines = [...before, sha ? `Committed ${files.join(", ")} on ${job.branch}.` : "Nothing changed, so no commit."];
    if (sha) lines.push(tests ? `tests in this job: ${tests} file(s)` : "tests in this job: none");
    if (extra.length) lines.push(`A git hook added these files to the commit: ${list(extra)}`);
    const left = g.statusEntries(job.repo).map((e) => e.path);
    if (left.length) lines.push(`Left uncommitted (not part of this job): ${list(left)}`);
    lines.push(switchBack(job.repo, job.originalBranch, job.head));
    lines.push(`Model: requested ${model}, effort ${effort}; the helper cannot see which model ran.`, lastLine);
    return lines.join("\n");
  }

  // ---- merge --------------------------------------------------------------

  /**
   * Every check of a merge, in the order the rules give them. Changes nothing. A refusal says
   * what stopped it; mergeJob adds the fixed last line.
   */
  function prepareMerge(jobId) {
    // The level is read the one way, the strictest seen; a damaged file refuses.
    const level = permissionLevel();
    if (!isJobPermitted(level)) throw new Refusal("the permission level is read_only, so nothing can be merged. Nothing was merged.");
    // Only a finished job of this helper's journal. A refused job never got a record.
    const job = load(jobId);
    if (job.state !== STATES.DONE) {
      throw new Refusal(`job ${jobId} is ${job.state}, not done: only a finished job can be merged. Nothing was merged.`);
    }
    const sha = job.commits.at(-1);
    if (!sha) throw new Refusal(`job ${jobId} made no commit, so there is nothing to merge.`);
    const repo = resolveRepo(job.repo);
    job.repo = repo;
    // Only into the branch the job started from, and only while the repo is on it.
    const target = job.originalBranch;
    if (!target) {
      throw new Refusal(
        `job ${jobId} started from a detached HEAD, so there is no branch it started from to merge it into. Nothing was merged.`,
      );
    }
    const now = g.currentBranch(repo);
    if (now !== target) {
      throw new Refusal(
        `the repo is on ${now === null ? "a detached HEAD" : visible(now)}, not on ${visible(target)}, the branch job ${jobId} started from; ` +
          `${NAME} merges a job only into that branch. Nothing was merged. Tell the person: switch to ${visible(target)} first if they want it merged there.`,
      );
    }
    refuseInProgress(repo);
    const targetRef = `refs/heads/${target}`;
    const pre = g.line(repo, ["rev-parse", "-q", "--verify", `${targetRef}^{commit}`]);
    if (!pre) throw new Refusal(`${visible(target)} cannot be read. Nothing was merged.`);
    if (g.tryGit(repo, ["merge-base", "--is-ancestor", sha, targetRef]).ok || alreadyMerged(job).length) {
      throw new Refusal(`job ${jobId} is already merged into ${visible(target)}. Nothing was merged.`);
    }
    // The branch still at the job's own commit, on top of where the job started, holding only approved files.
    if (g.line(repo, ["rev-parse", "-q", "--verify", `refs/heads/${job.branch}^{commit}`]) !== sha) {
      throw new Refusal(
        `${job.branch} is not at the job's own commit ${short(sha)}: it was changed or moved after the job finished. Nothing was merged.`,
      );
    }
    if (g.line(repo, ["rev-parse", "-q", "--verify", `${sha}^1`]) !== job.head) {
      throw new Refusal(`commit ${short(sha)} does not start where the job started. Nothing was merged.`);
    }
    const files = g
      .git(repo, ["diff-tree", "--no-commit-id", "--name-only", "--no-renames", "-r", "-z", sha])
      .split("\0")
      .filter(Boolean);
    const approved = new Set(job.files.map(fold));
    const unapproved = files.filter((file) => !approved.has(fold(file)));
    if (unapproved.length) {
      throw new Refusal(
        `the job's commit holds files that were not in its plan: ${list(unapproved)} (a git hook may have added them). Nothing was merged.`,
      );
    }
    // Never an env file, a database file or local data, whatever an older helper committed.
    const found = keptOut(files, (rel) => {
      const shown = g.tryGit(repo, ["show", `${sha}:${rel}`]);
      return shown.ok ? shown.stdout : null;
    });
    if (found) throw new Refusal(`in the job's commit, ${keptOutText(found)}. Nothing was merged.`);
    // The person's own uncommitted or untracked work where the job writes is never touched.
    const theirs = new Set(g.statusEntries(repo, files).map((entry) => entry.path));
    for (const file of files) {
      const tracked = g.tryGit(repo, ["cat-file", "-e", `${pre}:${file}`]).ok;
      if (!tracked && lstatOrNull(path.join(repo, ...file.split("/")))) theirs.add(file);
    }
    if (theirs.size) {
      throw new Refusal(
        `${list([...theirs])}: the person has their own uncommitted change there, or a file git does not track, where the job writes. ` +
          `Nothing was merged and nothing of theirs was touched. Tell the person: commit or set aside their own version first ` +
          `(after a build, files such as tsconfig.json can change by themselves), then ask ${NAME} to merge job ${jobId} again.`,
      );
    }
    // A fast-forward when the branch has not moved; else a merge worked out first without touching anything.
    const how = pre === job.head ? "fast-forward" : "merge commit";
    return { level, job, repo, target, pre, sha, files, how };
  }

  /** Make the merge the checks allowed: a fast-forward, or a clean merge commit, then a fast-forward to it. */
  function doMerge(plan, asked) {
    const { job, repo, target, pre, sha, how } = plan;
    let next = sha;
    if (how === "merge commit") {
      // Rename detection off, by a setting every git with merge-tree --write-tree (2.38 on) reads: a job's
      // edit must never land in a file its plan did not name. The plan check below holds on its own too.
      const computed = g.tryGit(repo, ["-c", "merge.renames=false", "merge-tree", "--write-tree", "--name-only", "--no-messages", pre, sha]);
      const out = computed.stdout.split("\n").filter(Boolean);
      if (!computed.ok) {
        if (/^[0-9a-f]{40,64}$/.test(out[0] ?? "") && out.length > 1) {
          throw new Refusal(
            `stop: merging job ${job.id} into ${visible(target)} would conflict in ${list(out.slice(1))}, so nothing was merged. ` +
              `Tell the person: ${target} changed those files after the job started; they can settle it themselves, or ask ${NAME} for a new job on ${visible(target)}.`,
          );
        }
        throw new Refusal(`git could not work out the merge (${computed.stderr.trim().split("\n")[0]}). Nothing was merged.`);
      }
      // By construction too: what the merge changes on the person's branch is only files the plan named.
      const approved = new Set(job.files.map(fold));
      const touched = g
        .git(repo, ["diff-tree", "-r", "--name-only", "--no-renames", "-z", pre, out[0]])
        .split("\0")
        .filter(Boolean);
      const outside = touched.filter((file) => !approved.has(fold(file)));
      if (outside.length) {
        throw new Refusal(`the merge would change files the job's plan did not name: ${list(outside)}. Nothing was merged.`);
      }
      const message = ["-m", `vladz: merge job ${job.id}`, "-m", `${TRAILER}: ${job.id}`];
      const made = g.tryGit(repo, ["commit-tree", out[0], "-p", pre, "-p", sha, ...message]);
      if (!made.ok) throw new Refusal(`git could not make the merge commit (${made.stderr.trim().split("\n")[0]}). Nothing was merged.`);
      next = made.stdout.trim();
    }
    // Read again right before git runs: the person may have moved or switched the branch since the checks.
    seams.afterChecks?.();
    const targetHead = () => g.line(repo, ["rev-parse", "-q", "--verify", `refs/heads/${target}^{commit}`]);
    if (g.currentBranch(repo) !== target || targetHead() !== pre) {
      throw new Refusal(
        `${visible(target)} moved, or the repo left it, while the merge was being checked. Nothing was merged. ` +
          `Tell the person: ask ${NAME} to merge job ${job.id} again.`,
      );
    }
    const headBefore = g.headCommit(repo);
    seams.beforeCommand?.();
    // Either way the person's branch only moves forward. git refuses to overwrite their files, ignored ones
    // included, and never stashes their work (whatever their own merge settings say).
    const moved = g.tryGit(repo, MERGE_COMMAND(next));
    const post = targetHead();
    const now = g.currentBranch(repo);
    // First what happened to the target: if it reached the merged commit, the merge was made, wherever
    // the repo is now (a post-merge hook of the person's may switch branches).
    if (now !== target && post !== next) {
      throw new Refusal(
        `the repo was on ${now === null ? "a detached HEAD" : visible(now)}, not ${visible(target)}, when git ran, so ${visible(target)} was not merged. ` +
          `Tell the person: git may have moved what was checked out from ${short(headBefore)} to ${short(g.headCommit(repo) ?? headBefore)}; ` +
          `if it did, git -C "${visible(repo)}" reset --keep ${headBefore} puts it back.`,
      );
    }
    if (post !== next) {
      if (g.operationInProgress(repo, (where) => existsSync(path.resolve(repo, where)))) g.tryGit(repo, ["merge", "--abort"]);
      const why = moved.ok ? "git reported success but the branch did not reach the merged commit" : moved.stderr.trim().split("\n")[0];
      if (post === pre) throw new Refusal(`git did not merge (${why}). Nothing was merged; ${visible(target)} is still at ${short(pre)}.`);
      throw new Refusal(
        `git did not merge as planned (${why}): ${visible(target)} is at ${short(post ?? pre)}. ` +
          `Tell the person: git -C "${visible(repo)}" reset --keep ${pre} puts it back where it was.`,
      );
    }
    const lines = [
      `Merged job ${job.id} into ${visible(target)}: ${short(pre)} -> ${short(post)} (${how}).`,
      asked ? "Approved: you answered the question about merging this job." : `Merged without a question: the permission level is ${plan.level}.`,
      `Undo: ${now === target ? "" : `switch back to ${visible(target)}, then `}git -C "${visible(repo)}" reset --keep ${pre} while ${visible(target)} is still at ${short(post)}; ` +
        `after more commits, ask ${NAME} to undo job ${job.id} (it hands back git revert).`,
      `Next: run the project's tests and build on ${visible(target)}, in the person's own session; ${NAME} runs none of the repo's code.`,
    ];
    if (!moved.ok) lines.push(`git reported a problem after the merge: ${moved.stderr.trim().split("\n")[0]}`);
    if (now !== target) lines.push(`After the merge the repo is now on ${now === null ? "a detached HEAD" : visible(now)} (a git hook or another git command switched it).`);
    try {
      note(job, { type: "merge", into: target, pre, post, how });
    } catch (err) {
      lines.push(`The merge is done, but the helper could not record it in its journal (${err.code ?? err.message}).`);
    }
    return lines.join("\n");
  }

  /**
   * Merge a finished job into the branch it started from. At confirm the person is asked;
   * when nobody can be asked, or they say no, nothing is merged.
   *
   * @param {object} args job
   * @param {null | ((plan: object) => Promise<boolean>)} ask as for startJob
   */
  async function mergeJob({ job: jobId } = {}, ask = null) {
    try {
      let plan = prepareMerge(jobId);
      let asked = false;
      if (plan.level === "confirm") {
        const way = mergeWayOut(levelFile, plan.job.branch, plan.target);
        const key = JSON.stringify(["merge", jobId]);
        if (refused.has(key)) throw new Refusal([MERGE_ASKED_BEFORE, MERGE_DO_NOT_ASK, way].join("\n"));
        if (!ask) {
          throw new Refusal(
            [
              "the merge needs the person's yes at the confirm level, and this client cannot show a question, so nothing was merged.",
              way,
            ].join("\n"),
          );
        }
        if (!(await ask(plan))) {
          refused.add(key);
          throw new Refusal(
            [
              "the merge was not approved (declined, cancelled, timed out or failed). Nothing was merged. In a run with nobody to answer, the question is cancelled at once.",
              MERGE_DO_NOT_ASK,
              way,
            ].join("\n"),
          );
        }
        asked = true;
        plan = prepareMerge(jobId); // the repo may have moved while we waited
      }
      return doMerge(plan, asked);
    } catch (err) {
      const message = err instanceof Refusal ? err.message : `the helper hit an error: ${err.message}`;
      throw new Refusal(message.endsWith(MERGE_NOT_APPROVED_LINE) ? message : `${message}\n${MERGE_NOT_APPROVED_LINE}`);
    }
  }

  // ---- undo ---------------------------------------------------------------

  function undoRunning(job) {
    requireJobBranch(job);
    refuseInProgress(job.repo);
    // Check every file before changing any.
    const restore = [];
    for (const [rel, before] of job.before) {
      const { abs } = checkPath(job.repo, rel);
      const now = hashOf(abs);
      if (now === before) continue;
      if (now !== job.after.get(rel)) {
        throw new Refusal(`not undoing: ${rel} changed since ${NAME} wrote it. Nothing was touched.`);
      }
      if (before !== null && hashOf(saved(job, "before", rel)) !== before) {
        throw new Refusal(`not undoing: the saved copy of ${rel} is missing or damaged. Nothing was touched.`);
      }
      restore.push({ rel, before });
    }

    const lines = [];
    for (const { rel, before } of restore) {
      const { abs } = checkPath(job.repo, rel);
      if (before !== null) {
        replaceFile(abs, readFileSync(saved(job, "before", rel)));
        lines.push(`Restored ${rel}.`);
      } else {
        // Created by the job: move it aside, never delete it.
        const aside = saved(job, "undone", rel);
        mkdirSync(path.dirname(aside), { recursive: true });
        try {
          renameSync(abs, aside);
        } catch (err) {
          if (err.code !== "EXDEV") throw err;
          copyFileSync(abs, aside); // another drive: copy, then take the original away
          rmSync(abs);
        }
        lines.push(`Moved ${rel} (created by the job) to ${aside}`);
      }
    }
    if (job.before.size) {
      // Unstage them in case they were staged. Commits and files stay as they are.
      g.tryGit(job.repo, ["reset", "-q", "--", ...[...job.before.keys()].map(g.literal)]);
    }
    move(job, STATES.CANCELLED);
    lines.push(switchBack(job.repo, job.originalBranch, job.head));
    return [`Job ${job.id} cancelled.`, ...lines].join("\n");
  }

  /** The refs that count as the user's main line. */
  function mainLines(job) {
    const names = [job.defaultBranch, g.defaultBranch(job.repo)];
    // With no default branch to name, the branch the job started from stands in.
    if (!names.some(Boolean)) names.push(job.originalBranch);
    // A branch merge_job merged it into is a main line for it too.
    names.push(...job.merges);
    const refs = [];
    for (const name of new Set(names.filter(Boolean))) {
      if (JOB_BRANCH_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
      for (const ref of [`refs/heads/${name}`, `refs/remotes/origin/${name}`]) {
        if (g.refExists(job.repo, ref)) refs.push(ref);
      }
    }
    return refs;
  }

  /** Commits carrying this job that are already in a main line. */
  function alreadyMerged(job) {
    const found = new Set();
    for (const ref of mainLines(job)) {
      for (const sha of job.commits) {
        if (g.tryGit(job.repo, ["merge-base", "--is-ancestor", sha, ref]).ok) found.add(sha);
      }
      // A cherry-pick, rebase or squash makes a new commit; many keep the trailer. The merge
      // commit merge_job makes carries it too, but it is not the job's change: reverting it
      // would need a parent to be named, so it is left out.
      const copies = g.line(job.repo, ["log", "--format=%H", "--no-merges", "--fixed-strings", ...TRAILERS.map((key) => `--grep=${key}: ${job.id}`), ref]);
      for (const sha of (copies ?? "").split("\n").filter(Boolean)) found.add(sha);
    }
    return [...found];
  }

  function undoDone(job) {
    if (!job.commits.length) {
      move(job, STATES.UNDONE);
      return `Job ${job.id} made no commit, so there was nothing to revert.`;
    }
    refuseInProgress(job.repo);
    const branchRef = `refs/heads/${job.branch}`;
    if (!g.refExists(job.repo, branchRef)) throw new Refusal(`not undoing: branch ${job.branch} is gone`);
    const merged = alreadyMerged(job);
    if (merged.length) {
      throw new Refusal(
        "not undoing: this job is already in your main line. To undo it there, run this yourself:\n" +
          `git revert ${merged.join(" ")}`,
      );
    }
    for (const sha of job.commits) {
      const trailer = TRAILERS.map((key) => g.line(job.repo, ["log", "-1", `--format=%(trailers:key=${key},valueonly)`, sha])).find(Boolean);
      if (trailer !== job.id || !g.tryGit(job.repo, ["merge-base", "--is-ancestor", sha, branchRef]).ok) {
        throw new Refusal(`not undoing: commit ${short(sha)} is not this job's commit on ${job.branch}`);
      }
    }

    const files = Object.keys(job.blobs);
    for (const file of files) checkPath(job.repo, file);
    const dirty = g.statusEntries(job.repo);
    const staged = dirty.filter((e) => e.code[0] !== " " && e.code[0] !== "?");
    if (staged.length) {
      throw new Refusal(`not undoing: git cannot revert while changes are staged (${list(staged.map((e) => e.path))})`);
    }
    const edited = dirty.find((e) => files.some((file) => fold(file) === fold(e.path)));
    if (edited) throw new Refusal(`not undoing: ${edited.path} has uncommitted changes`);
    // Compared as git stores them, so line-ending conversion is not a "change".
    for (const file of files) {
      if (g.line(job.repo, ["rev-parse", "-q", "--verify", `${branchRef}:${file}`]) !== job.blobs[file]) {
        throw new Refusal(`not undoing: ${file} changed on ${job.branch} since the job committed it`);
      }
    }

    const wasBranch = g.currentBranch(job.repo);
    const wasHead = g.headCommit(job.repo);
    if (wasBranch !== job.branch) g.git(job.repo, ["switch", job.branch]);
    const lines = [];
    for (const sha of [...job.commits].reverse()) {
      const result = g.tryGit(job.repo, ["revert", "--no-edit", sha]);
      if (!result.ok) {
        g.tryGit(job.repo, ["revert", "--abort"]);
        const back = switchBack(job.repo, wasBranch, wasHead);
        throw new Refusal(`git could not revert ${short(sha)}: ${result.stderr.trim().split("\n")[0]}\n${back}`);
      }
      const revert = g.headCommit(job.repo);
      note(job, { type: "revert", sha: revert, of: sha });
      lines.push(`Reverted ${short(sha)} with new commit ${short(revert)} on ${job.branch}.`);
    }
    move(job, STATES.UNDONE);
    lines.push(`Only ${job.branch} changed. Any other branch you merged it into still has it.`);
    lines.push(switchBack(job.repo, wasBranch, wasHead));
    return [`Job ${job.id} undone.`, ...lines].join("\n");
  }

  function undoJob({ job: jobId }) {
    const job = open(jobId, [STATES.RUNNING, STATES.DONE]);
    return job.state === STATES.RUNNING ? undoRunning(job) : undoDone(job);
  }

  // ---- status -------------------------------------------------------------

  function status({ repo: repoInput } = {}) {
    let repo = null;
    if (repoInput !== undefined) repo = resolveRepo(repoInput);
    else if (topOf(sessionDir)) repo = resolveRepo(sessionDir);
    const jobs = allJobs()
      .filter((job) => !repo || fold(job.repo) === fold(repo))
      .map((job) => ({
        id: job.id,
        state: job.state,
        intent: job.intent,
        repo: job.repo,
        branch: job.branch,
        files: job.files,
        commits: job.commits,
        reverts: job.reverts,
        receipt: job.receiptLine,
      }));
    return JSON.stringify(
      {
        repo,
        currentBranch: repo ? g.currentBranch(repo) : null,
        defaultBranch: repo ? g.defaultBranch(repo) : null,
        permissionLevel: permissionLevel(),
        jobs,
      },
      null,
      2,
    );
  }

  return {
    status,
    startJob,
    planBackOffice,
    startApprovedJob,
    backOfficeResult,
    writeFile,
    editFile,
    finishJob,
    mergeJob,
    undoJob,
  };
}
