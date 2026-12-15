// The MCP side: newline-delimited JSON-RPC 2.0. The caller supplies how lines
// arrive and how messages leave.

import { readFileSync } from "node:fs";
import { EFFORTS, MAX_BRIEF, MODELS, VALID_MINUTES } from "./approvals.js";
import { createJobs } from "./jobs.js";
import { NAME } from "./name.js";
import { ignoredPaths } from "./git.js";
import { readinessAudit } from "./readiness.js";
import { Refusal } from "./refusal.js";

export const APPROVAL_TIMEOUT_MS = 120_000;

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const text = (description, extra = {}) => ({ type: "string", description, ...extra });
const object = (properties, required) => ({ type: "object", properties, required, additionalProperties: false });
const JOB = text("Job id returned by start_job");
const FILE = text("Repo-relative path that is in the job's plan");
const PLAN = text("Plan id returned by plan_back_office");
const REPO = text('Repo folder, "." for the session folder');
const INTENT = text("What the change is for, one sentence", { maxLength: 300 });
const FILES = {
  type: "array",
  items: { type: "string" },
  minItems: 1,
  maxItems: 50,
  description: "Every repo-relative path the job may change",
};

export const TOOLS = [
  {
    name: "status",
    description: `List ${NAME}'s jobs and the repo's current and default branch. Read-only.`,
    inputSchema: object({ repo: text("Repo folder (default: the session folder)") }, []),
    annotations: { readOnlyHint: true },
  },
  {
    name: "readiness_audit",
    description: "Check how ready a product is to launch by reading its files. Changes nothing.",
    inputSchema: object({ repo: text("Full path of the session folder or a folder inside it") }, ["repo"]),
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "start_job",
    description:
      "Start a job that changes files: say the intent and the exact files. Creates and switches to branch vladz/<id>.",
    inputSchema: object({ repo: REPO, intent: INTENT, files: FILES }, ["repo", "intent", "files"]),
  },
  {
    name: "write_file",
    description: "Create or replace a planned file in a running job.",
    inputSchema: object({ job: JOB, path: FILE, content: text("The whole new content") }, ["job", "path", "content"]),
  },
  {
    name: "edit_file",
    description: "Replace one exact piece of text (it must match once) in a planned file of a running job.",
    inputSchema: object(
      { job: JOB, path: FILE, old_text: text("Text to replace"), new_text: text("Replacement") },
      ["job", "path", "old_text", "new_text"],
    ),
  },
  {
    name: "finish_job",
    description: "Commit the job's changed files on its branch, switch back, and return the receipt line.",
    inputSchema: object({ job: JOB, summary: text("Short summary of what changed") }, ["job", "summary"]),
  },
  {
    name: "merge_job",
    description:
      "Merge a finished job into the branch it started from, when the person's permission level allows it: " +
      "a fast-forward or a clean merge, never one with a conflict. Returns the undo line.",
    inputSchema: object({ job: JOB }, ["job"]),
  },
  {
    name: "undo_job",
    description: "Undo a running job (restore its files) or a finished one (revert its commit on its branch).",
    inputSchema: object({ job: JOB }, ["job"]),
  },
  {
    name: "plan_back_office",
    description:
      "In a live session: ask the person, once and up front, to approve a job that will run in the background. " +
      "Returns the command their own session runs.",
    inputSchema: object(
      {
        repo: REPO,
        intent: INTENT,
        files: FILES,
        brief: text("Everything the background run needs to do the job", { maxLength: MAX_BRIEF }),
        model: text(`${MODELS.join(", ")} or a full claude- model id (default opus)`),
        effort: text("Effort (default high)", { enum: [...EFFORTS] }),
      },
      ["repo", "intent", "files", "brief"],
    ),
  },
  {
    name: "start_approved_job",
    description: "In a back office run: start the job the person approved up front.",
    inputSchema: object({ plan: PLAN }, ["plan"]),
  },
  {
    name: "back_office_result",
    description: "Read what a background run reported: its final text, the models it used and its jobs. Read-only.",
    inputSchema: object({ plan: PLAN }, ["plan"]),
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
];

// These only read, so they never wait behind a change.
const READS = new Set(["status", "readiness_audit", "back_office_result"]);

// A name or an intent may hold characters that break a line or cannot be seen.
// A form shows each one as an escape, so that no value can pass for a line of it.
export const shown = (value) =>
  value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}]/gu, (char) => `\\u{${char.codePointAt(0).toString(16)}}`);

const startQuestion = (plan) =>
  `${NAME} wants to change these files on a new branch in ${shown(plan.repo)}: ${plan.files.map(shown).join(", ")}. ` +
  `Intent: ${shown(plan.intent)}. You approve the files and the intent, not the exact text.`;

const mergeQuestion = (plan) =>
  `${NAME} wants to merge job ${plan.job.id} into ${shown(plan.target)} in ${shown(plan.repo)}` +
  ` (${plan.how === "fast-forward" ? "a fast-forward" : "a merge commit"}). Files: ${plan.files.map(shown).join(", ")}. ` +
  "You approve merging the job's commit as it is into that branch.";

// The brief comes last, whole, so that nothing in it can pass for the lines above.
const backOfficeQuestion = (plan) =>
  `${NAME} wants to run a job in the background, on a new branch in ${shown(plan.repo)}. ` +
  `Files: ${plan.files.map(shown).join(", ")}. Intent: ${shown(plan.intent)}. Model: ${plan.model}. Effort: ${plan.effort}. ` +
  `Your yes works once, within ${VALID_MINUTES} minutes. ` +
  "You approve the files, the intent and these instructions, not the exact text it writes.\n\n" +
  `Instructions the background run will follow: ${plan.brief}`;

// A git hook or an error may echo the environment. Keep such values out of replies.
function redact(message, env) {
  let out = message;
  for (const [name, value] of Object.entries(env)) {
    if (value && value.length >= 8 && /TOKEN|KEY|SECRET|PASSWORD|AUTHORIZATION|CREDENTIAL/i.test(name)) {
      out = out.split(value).join("[hidden]");
    }
  }
  return out;
}

export function createServer({ send, cwd, env = process.env, approvalTimeoutMs = APPROVAL_TIMEOUT_MS }) {
  const jobs = createJobs({ cwd, env });
  const waiting = new Map(); // our requests to the client: id -> settle
  const asking = new Map(); // client request id -> our request id
  const cancelled = new Set(); // client requests the client gave up on
  let canAsk = false;
  let nextId = 1;
  let queue = Promise.resolve(); // changes run one at a time

  const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

  /** Ask the user. Anything but a clear yes is a no. */
  function ask(requestId, message) {
    const id = `vladz-ask-${nextId++}`;
    return new Promise((resolve) => {
      let timer = null;
      const settle = (answer) => {
        clearTimeout(timer);
        waiting.delete(id);
        asking.delete(requestId);
        resolve(!cancelled.has(requestId) && answer?.action === "accept" && answer?.content?.approve === true);
      };
      timer = setTimeout(() => {
        send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "timed out" } });
        settle(null);
      }, approvalTimeoutMs);
      waiting.set(id, settle);
      asking.set(requestId, id);
      send({
        jsonrpc: "2.0",
        id,
        method: "elicitation/create",
        params: {
          message,
          requestedSchema: {
            type: "object",
            properties: { approve: { type: "boolean" } },
            required: ["approve"],
          },
        },
      });
    });
  }

  /** How to ask about a plan, or null when the client cannot show a question. */
  const asker = (requestId, question) => (canAsk ? (plan) => ask(requestId, question(plan)) : null);

  const handlers = {
    status: (args) => jobs.status(args),
    readiness_audit: (args) => readinessAudit(args, { sessionDir: cwd, ignoredPaths }),
    start_job: (args, requestId) => jobs.startJob(args, asker(requestId, startQuestion)),
    plan_back_office: (args, requestId) => jobs.planBackOffice(args, asker(requestId, backOfficeQuestion)),
    start_approved_job: (args) => jobs.startApprovedJob(args),
    back_office_result: (args) => jobs.backOfficeResult(args),
    write_file: (args) => jobs.writeFile(args),
    edit_file: (args) => jobs.editFile(args),
    finish_job: (args) => jobs.finishJob(args),
    merge_job: (args, requestId) => jobs.mergeJob(args, asker(requestId, mergeQuestion)),
    undo_job: (args) => jobs.undoJob(args),
  };

  async function callTool(id, params) {
    const name = params?.name;
    if (!Object.hasOwn(handlers, name)) {
      fail(id, -32602, "unknown tool");
      return;
    }
    if (cancelled.delete(id)) return;
    let result;
    let isError = false;
    try {
      result = await handlers[name](params.arguments ?? {}, id);
    } catch (err) {
      isError = true;
      result = err instanceof Refusal ? err.message : `The helper hit an error: ${err.message}`;
    }
    if (!cancelled.delete(id)) reply(id, { content: [{ type: "text", text: redact(result, env) }], isError });
  }

  /** Handle one line. The returned promise settles when queued changes are done. */
  function receive(raw) {
    if (!raw.trim()) return queue;
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      fail(null, -32700, "parse error");
      return queue;
    }
    if (!message || typeof message !== "object") {
      fail(null, -32600, "invalid request");
      return queue;
    }
    const { id, method, params } = message;

    if (method === undefined) {
      // The answer to something we asked.
      waiting.get(id)?.(message.error ? null : message.result);
    } else if (id === undefined || id === null) {
      if (method === "notifications/cancelled" && params?.requestId !== undefined) {
        cancelled.add(params.requestId);
        waiting.get(asking.get(params.requestId))?.(null);
      }
    } else if (method === "initialize") {
      canAsk = Boolean(params?.capabilities?.elicitation);
      reply(id, {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "vladz", version },
      });
    } else if (method === "ping") {
      reply(id, {});
    } else if (method === "tools/list") {
      reply(id, { tools: TOOLS });
    } else if (method === "tools/call") {
      // Reading never waits; changes queue behind each other.
      if (READS.has(params?.name)) callTool(id, params);
      else queue = queue.then(() => callTool(id, params));
    } else {
      fail(id, -32601, "method not found");
    }
    return queue;
  }

  /** The client is gone: every open question is a no. */
  function close() {
    for (const settle of [...waiting.values()]) settle(null);
  }

  return { receive, close };
}
