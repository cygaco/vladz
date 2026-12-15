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

export function createJobs({ cwd = process.cwd(), env = process.env } = {}) {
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
      for (const file of inCommit) {
        blobs[file] = g.line(job.repo, ["rev-parse", "-q", "--verify", `${sha}:${file}`]);
        if (!changed.includes(file)) extra.push(file);
      }
      note(job, { type: "commit", sha, blobs });
    }

    const files = Object.keys(blobs);
    // A job from a plan asked for its own model and effort; others ask what the agent file does.
    const model = job.requested?.model ?? MODEL_NOTE.requested;
    const effort = job.requested?.effort ?? MODEL_NOTE.effort;
    const counted = { jobId: job.id, files: files.length, branch: job.branch, commit: sha };
    const lastLine = receiptLine({ ...counted, model, effort });
    const receipt = buildReceipt({
      model: { ...MODEL_NOTE, requested: model, effort },
      changed: sha ? { branch: job.branch, commit: sha, files } : "nothing changed",
      undo: sha ? `ask ${NAME} to undo job ${job.id}` : "nothing to undo",
    });
    move(job, STATES.DONE, { receipt, receiptLine: lastLine });

    const lines = [sha ? `Committed ${files.join(", ")} on ${job.branch}.` : "Nothing changed, so no commit."];
    if (extra.length) lines.push(`A git hook added these files to the commit: ${list(extra)}`);
    const left = g.statusEntries(job.repo).map((e) => e.path);
    if (left.length) lines.push(`Left uncommitted (not part of this job): ${list(left)}`);
    lines.push(switchBack(job.repo, job.originalBranch, job.head));
    lines.push(`Model: requested ${model}, effort ${effort}; the helper cannot see which model ran.`, lastLine);
    return lines.join("\n");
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
      // A cherry-pick, rebase or squash makes a new commit; many keep the trailer.
      const copies = g.line(job.repo, ["log", "--format=%H", "--fixed-strings", ...TRAILERS.map((key) => `--grep=${key}: ${job.id}`), ref]);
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
    undoJob,
  };
}
