// The back office: one yes up front, saved once, used once by a later run.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  EFFORTS,
  MAX_APPROVAL_BYTES,
  MAX_BRIEF,
  MODELS,
  RUN_ALLOWED_TOOLS,
  RUN_DENIED_TOOLS,
  buildCommand,
  claimApproval,
  createApproval,
  digestOf,
} from "../src/approvals.js";
import { generatePlanId, isPlanId } from "../src/ids.js";
import { createJobs } from "../src/jobs.js";
import { Journal } from "../src/journal.js";
import { TOOLS, createServer } from "../src/mcp.js";
import { branch, connect, git, jobIdIn, makeRepo, put, setup, temp, walk } from "./fixtures.js";

const WANTED = {
  repo: ".",
  intent: "add a note",
  files: ["note.txt"],
  brief: "Create note.txt containing the line: hello",
};
const FIELDS = [
  "brief",
  "created_at",
  "digest",
  "effort",
  "expires_at",
  "files",
  "intent",
  "model",
  "plan",
  "repo",
  "schema_version",
];

const yes = async () => true;
const dirOf = (data, plan) => path.join(data, "back-office", plan);
const approvalFile = (data, plan) => path.join(dirOf(data, plan), "approval.json");
const claimedFile = (data, plan) => path.join(dirOf(data, plan), "claimed.json");
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const planIdIn = (reply) => /bo-[0-9a-f]{24}/.exec(reply)[0];

/** A saved approval, made directly, for a repo and data folder. */
function approve(ctx, extra = {}) {
  return createApproval({
    dataDir: ctx.data,
    repo: ctx.repo,
    intent: WANTED.intent,
    brief: WANTED.brief,
    files: WANTED.files,
    model: "sonnet",
    effort: "low",
    ...extra,
  });
}

/** Change a saved approval. `reseal` gives it a digest that matches again. */
function tamper(ctx, plan, change, { reseal = true } = {}) {
  const file = approvalFile(ctx.data, plan);
  const record = readJson(file);
  change(record);
  if (reseal) record.digest = digestOf(record);
  writeFileSync(file, JSON.stringify(record));
}

const noBranch = (repo) => {
  assert.equal(git(repo, "branch", "--list", "vladz/*"), "");
  assert.equal(branch(repo), "main");
};

/** Starting is refused; no branch, no journal, and the approval is not taken. */
function refusedUntouched(ctx, plan, why) {
  assert.throws(() => ctx.jobs.startApprovedJob({ plan }), why);
  noBranch(ctx.repo);
  assert.ok(!existsSync(claimedFile(ctx.data, plan)));
  assert.ok(!existsSync(path.join(ctx.data, "journal")));
}

// This proves damage is caught, not forgery: the approval file is checked for
// damage only. Whoever can write the data folder can recompute the digest.
test("a digest that does not match the contents is refused", () => {
  const ctx = setup();
  const { plan } = approve(ctx);
  tamper(ctx, plan, (r) => (r.digest = `sha256:${"0".repeat(64)}`), { reseal: false });
  refusedUntouched(ctx, plan, /digest does not match/);
});

test("an intent edited after the yes is refused", () => {
  const ctx = setup();
  const { plan } = approve(ctx);
  tamper(ctx, plan, (r) => (r.intent = "something else"), { reseal: false });
  refusedUntouched(ctx, plan, /digest does not match/);
});

const damaged = {
  "an extra field": [(r) => (r.note = "x"), /exactly the expected fields/],
  "a missing field": [(r) => delete r.brief, /exactly the expected fields/],
  "another schema version": [(r) => (r.schema_version = 2), /schema version/],
  "another plan's id inside": [(r) => (r.plan = generatePlanId()), /another plan/],
  "a model that is not allowed": [(r) => (r.model = "gpt-x"), /model or effort/],
  "an effort that is not allowed": [(r) => (r.effort = "extreme"), /model or effort/],
  "an expiry equal to the creation time": [
    (r) => (r.expires_at = r.created_at),
    /ends no later than it was made/,
  ],
  "an expiry before the creation time": [
    (r) => (r.expires_at = new Date(Date.parse(r.created_at) - 1000).toISOString()),
    /ends no later than it was made/,
  ],
  "an expiry window over 30 minutes": [
    (r) => (r.expires_at = new Date(Date.parse(r.created_at) + 31 * 60_000).toISOString()),
    /longer than 30 minutes/,
  ],
};

for (const [name, [change, why]] of Object.entries(damaged)) {
  test(`${name} is refused, even with a matching digest`, () => {
    const ctx = setup();
    const { plan } = approve(ctx);
    tamper(ctx, plan, change);
    refusedUntouched(ctx, plan, why);
  });
}

test("an expired approval, or one dated over 2 minutes ahead, is refused", () => {
  const ctx = setup();
  const old = approve(ctx, { now: Date.now() - 31 * 60_000 });
  refusedUntouched(ctx, old.plan, /expired/);
  const early = approve(ctx, { now: Date.now() + 3 * 60_000 });
  refusedUntouched(ctx, early.plan, /dated in the future/);
});

test("an approval that is a symbolic link is refused", (t) => {
  const ctx = setup();
  const { plan } = approve(ctx);
  const aside = path.join(ctx.data, "aside.json");
  renameSync(approvalFile(ctx.data, plan), aside);
  try {
    symlinkSync(aside, approvalFile(ctx.data, plan), "file");
  } catch {
    t.skip("this account may not create symbolic links");
    return;
  }
  refusedUntouched(ctx, plan, /not a plain file/);
});

test("an approval that is a folder or over 64 KB is refused", () => {
  const ctx = setup();
  const large = approve(ctx);
  const file = approvalFile(ctx.data, large.plan);
  // Padding leaves the record and its digest valid: only the size is wrong.
  writeFileSync(file, readFileSync(file, "utf8") + " ".repeat(64 * 1024));
  refusedUntouched(ctx, large.plan, /at most 64 KB/);
  const folder = approve(ctx);
  renameSync(approvalFile(ctx.data, folder.plan), path.join(ctx.data, "aside.json"));
  mkdirSync(approvalFile(ctx.data, folder.plan));
  refusedUntouched(ctx, folder.plan, /not a plain file/);
});

test("a plan id of the wrong shape is refused before any path is built", () => {
  const ctx = setup();
  const { plan } = approve(ctx);
  assert.ok(isPlanId(plan));
  const bad = [
    `../${plan}`,
    `${plan}/..`,
    plan.toUpperCase(),
    `bo-${"A".repeat(24)}`,
    plan.slice(0, -1),
    `${plan}0`,
    "",
    undefined,
    7,
  ];
  for (const id of bad) {
    assert.throws(() => ctx.jobs.startApprovedJob({ plan: id }), /not a plan id/, String(id));
    assert.throws(() => ctx.jobs.backOfficeResult({ plan: id }), /not a plan id/, String(id));
  }
  noBranch(ctx.repo);
  assert.ok(existsSync(approvalFile(ctx.data, plan)));
});

test("a plan works once", () => {
  const ctx = setup();
  const { plan } = approve(ctx);
  const job = jobIdIn(ctx.jobs.startApprovedJob({ plan }));
  ctx.jobs.undoJob({ job });
  assert.throws(() => ctx.jobs.startApprovedJob({ plan }), /already used/);
  assert.equal(branch(ctx.repo), "main");
  assert.equal(git(ctx.repo, "branch", "--list", "vladz/*").split("\n").filter(Boolean).length, 1);
  assert.equal(readdirSync(path.join(ctx.data, "journal")).length, 1);
});

test("if the approval cannot be renamed, nothing starts", () => {
  const ctx = setup();
  const { plan } = approve(ctx);
  mkdirSync(claimedFile(ctx.data, plan)); // a folder in the way makes the rename fail
  assert.throws(() => ctx.jobs.startApprovedJob({ plan }), /could not be taken/);
  noBranch(ctx.repo);
  assert.ok(existsSync(approvalFile(ctx.data, plan)));
});

test("a run whose session folder is unrelated to the plan's repo cannot use it", async () => {
  const data = temp();
  const here = connect({ data });
  await here.initialize();
  const planned = await here.call("plan_back_office", WANTED);
  assert.equal(planned.isError, false, planned.text);
  const plan = planIdIn(planned.text);
  await here.stop();

  const elsewhere = connect({ data });
  await elsewhere.initialize();
  const reply = await elsewhere.call("start_approved_job", { plan });
  assert.equal(reply.isError, true);
  assert.match(reply.text, /not inside the session folder/);
  noBranch(here.repo);
  noBranch(elsewhere.repo);
  assert.ok(!existsSync(path.join(data, "journal")));
  assert.ok(existsSync(claimedFile(data, plan)), "the plan is used up");
  assert.ok(!existsSync(approvalFile(data, plan)));
  await elsewhere.stop();
});

const afterTheYes = {
  "became dirty": [(repo) => put(repo, "greeting.txt", "mine\n"), /uncommitted changes/],
  "became ignored": [(repo) => put(repo, ".git/info/exclude", "new.log\n"), /ignored by git/],
};

for (const [name, [change, why]] of Object.entries(afterTheYes)) {
  test(`a planned file that ${name} after the yes stops the job, and the plan stays used`, () => {
    const ctx = setup();
    const { plan } = approve(ctx, { files: ["greeting.txt", "new.log"] });
    change(ctx.repo);
    assert.throws(() => ctx.jobs.startApprovedJob({ plan }), why);
    noBranch(ctx.repo);
    assert.ok(existsSync(claimedFile(ctx.data, plan)));
    assert.throws(() => ctx.jobs.startApprovedJob({ plan }), /already used/);
  });
}

for (const file of [".git/config", ".mcp.json"]) {
  test(`an approval that lists ${file} is refused`, () => {
    const ctx = setup();
    const { plan } = approve(ctx, { files: [file] });
    assert.throws(() => ctx.jobs.startApprovedJob({ plan }), /off limits/);
    noBranch(ctx.repo);
    assert.ok(!existsSync(path.join(ctx.data, "journal")));
  });
}

const noes = {
  cancel: { action: "cancel" },
  decline: { action: "decline" },
  "approve as a string": { action: "accept", content: { approve: "yes" } },
  "approve missing": { action: "accept", content: {} },
  "approve false": { action: "accept", content: { approve: false } },
  error: { error: { code: -32603, message: "nope" } },
};

for (const [name, answer] of Object.entries(noes)) {
  test(`when the back office question ends in ${name}, no approval is written`, async () => {
    const c = connect({ answer });
    await c.initialize();
    const reply = await c.call("plan_back_office", WANTED);
    assert.equal(reply.isError, true);
    assert.match(reply.text, /not approved.*Nothing was created/);
    assert.equal(c.asked.length, 1);
    assert.deepEqual(walk(c.data), []);
    assert.deepEqual(readdirSync(c.data), []);
    noBranch(c.repo);
    await c.stop();
  });
}

test("an unanswered back office question times out as a no", async () => {
  const repo = makeRepo();
  const data = temp();
  const sent = [];
  const server = createServer({
    cwd: repo,
    env: { ...process.env, VLADZ_DATA_DIR: data, CLAUDE_CONFIG_DIR: temp() },
    approvalTimeoutMs: 50,
    send: (message) => sent.push(message),
  });
  server.receive(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { capabilities: { elicitation: {} } } }),
  );
  await server.receive(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "plan_back_office", arguments: WANTED },
    }),
  );
  assert.ok(sent.some((m) => m.method === "elicitation/create"));
  assert.equal(sent.find((m) => m.id === 2).result.isError, true);
  assert.deepEqual(readdirSync(data), []);
});

test("a client that cannot show a question gets no approval, at any permission level", async () => {
  for (const level of ["confirm", "notice", "auto"]) {
    const data = temp();
    put(data, "permission.json", JSON.stringify({ permissionLevel: level }));
    const c = connect({ elicitation: false, data });
    await c.initialize();
    const reply = await c.call("plan_back_office", WANTED);
    assert.equal(reply.isError, true);
    assert.match(reply.text, /needs your yes in a live session; this client cannot ask/);
    assert.equal(c.asked.length, 0);
    assert.deepEqual(readdirSync(data), ["permission.json"]);
    await c.stop();
  }
});

const briefs = {
  "several sentences and a line break":
    "Create note.txt. It holds one line: hello.\nChange nothing else. Then finish the job.",
  "exactly the longest allowed length": `${"Write the line. ".repeat(250).slice(0, 3999)}!`,
};

for (const [name, brief] of Object.entries(briefs)) {
  test(`the question shows the whole brief: ${name}`, async () => {
    if (name.startsWith("exactly")) assert.equal(brief.length, 4000);
    const c = connect({ answer: { action: "decline" } });
    await c.initialize();
    await c.call("plan_back_office", { ...WANTED, brief });
    assert.equal(c.asked.length, 1);
    assert.ok(c.asked[0].message.endsWith(`Instructions the background run will follow: ${brief}`));
    await c.stop();
  });
}

test("a wrong model, effort or brief is refused before the question", async () => {
  const c = connect();
  await c.initialize();
  for (const extra of [{ model: "opus; rm" }, { effort: "extreme" }, { brief: "  " }, { brief: "x".repeat(4001) }]) {
    const reply = await c.call("plan_back_office", { ...WANTED, ...extra });
    assert.equal(reply.isError, true, JSON.stringify(extra).slice(0, 80));
  }
  assert.equal(c.asked.length, 0);
  assert.deepEqual(readdirSync(c.data), []);
  await c.stop();
});

const hidden = {
  "a terminal escape sequence": "\u001b[2J",
  "a carriage return": "\r",
  "a right-to-left override": "‮",
  "a zero-width space": "​",
  "a line separator": " ",
  "a paragraph separator": " ",
  "a private use character": "",
  "half of a surrogate pair": "\ud800",
};

for (const [name, character] of Object.entries(hidden)) {
  test(`a brief holding ${name} gets no question and no approval`, async () => {
    const c = connect();
    await c.initialize();
    const reply = await c.call("plan_back_office", { ...WANTED, brief: `Write the line.${character}Then stop.` });
    assert.equal(reply.isError, true);
    assert.match(reply.text, /the brief has a control or invisible character; write it as plain text/);
    assert.equal(c.asked.length, 0);
    assert.deepEqual(readdirSync(c.data), []);
    noBranch(c.repo);
    await c.stop();
  });
}

test("a brief with line feeds and tabs is shown and saved exactly as written", async () => {
  const brief = "Create note.txt with:\n\n\thello\n\tworld\n\nChange nothing else.";
  const c = connect();
  await c.initialize();
  const reply = await c.call("plan_back_office", { ...WANTED, brief });
  assert.equal(reply.isError, false, reply.text);
  assert.ok(c.asked[0].message.endsWith(`Instructions the background run will follow: ${brief}`));
  assert.equal(readJson(approvalFile(c.data, planIdIn(reply.text))).brief, brief);
  await c.stop();
});

test("a saved brief with an invisible character is refused, even with a matching digest", () => {
  const ctx = setup();
  const { plan } = approve(ctx);
  tamper(ctx, plan, (r) => (r.brief = "Write the line.‮Then stop."));
  refusedUntouched(ctx, plan, /control or invisible character/);
});

test("a saved brief with space around it is refused, even with a matching digest", () => {
  const ctx = setup();
  const { plan } = approve(ctx);
  tamper(ctx, plan, (r) => (r.brief = `${r.brief}\r`));
  refusedUntouched(ctx, plan, /space around it/);
});

test("a plan too large to save gets no question and no approval", async () => {
  // Every part is within its own limit: only the saved file would be too large.
  const deep = Array(12).fill("d".repeat(100)).join("/");
  const files = Array.from({ length: 50 }, (_, i) => `${deep}/file-${i}.txt`);
  const brief = "€".repeat(MAX_BRIEF);
  assert.ok(Buffer.byteLength(JSON.stringify({ files, brief })) > MAX_APPROVAL_BYTES);
  const c = connect();
  await c.initialize();
  const reply = await c.call("plan_back_office", { ...WANTED, files, brief });
  assert.equal(reply.isError, true);
  assert.match(reply.text, /too large to save; list fewer or shorter files, or write a shorter brief/);
  assert.equal(c.asked.length, 0);
  assert.deepEqual(readdirSync(c.data), []);
  noBranch(c.repo);
  await c.stop();
});

test("the run's command denies starting, planning and undoing, and its two tool lists name real tools", () => {
  const { command } = buildCommand({ dataDir: temp(), plan: generatePlanId(), model: "opus", effort: "high" });
  const listAfter = (flag) => command.match(new RegExp(`${flag} "([^"]*)"`))[1].split(",");
  const allowed = listAfter("--allowedTools");
  const denied = listAfter("--disallowedTools");
  assert.deepEqual([allowed, denied], [[...RUN_ALLOWED_TOOLS], [...RUN_DENIED_TOOLS]]);
  assert.deepEqual(allowed.filter((name) => denied.includes(name)), []);
  const real = new Set(["Read", "Grep", "Glob", ...TOOLS.map((tool) => `mcp__vladz__${tool.name}`)]);
  assert.deepEqual([...allowed, ...denied].filter((name) => !real.has(name)), []);
  for (const name of ["start_job", "plan_back_office", "undo_job"]) {
    assert.ok(denied.includes(`mcp__vladz__${name}`), name);
  }
});

test("the command allows the listed models and efforts only", () => {
  const dataDir = temp();
  const build = (model, effort) => buildCommand({ dataDir, plan: generatePlanId(), model, effort });
  for (const model of [...MODELS, "claude-opus-5-5", "claude-haiku-4.5"]) {
    for (const effort of EFFORTS) assert.ok(build(model, effort).command.includes(`--model ${model} `));
  }
  for (const model of ["", "Opus", "gpt-x", "claude-", "claude-A", "claude-x y", `claude-${"a".repeat(61)}`, 3]) {
    assert.throws(() => build(model, "high"), /model must be/, String(model));
  }
  for (const effort of ["", "High", "extreme", 1]) {
    assert.throws(() => build("opus", effort), /effort must be/, String(effort));
  }
});

// On Windows a backslash separates folders and is turned into "/" first, so it
// can only be part of a folder name on other systems.
const unsafe = [...(path.sep === "/" ? ["\\"] : []), '"', "'", "$", "`", "%", "!", ";", "&", "|", "<", ">", "\n", "\r", "\t", "\u0001", "\u007f", "”"];

test("a data folder path that a shell could misread gets no command and no approval", () => {
  const repo = makeRepo();
  for (const character of unsafe) {
    const data = path.join(temp(), `a${character}b`);
    assert.throws(() => approve({ repo, data }), /set VLADZ_DATA_DIR to a plain folder path/, JSON.stringify(character));
    assert.ok(!existsSync(data), JSON.stringify(character));
  }
});

test("with such a data folder the person is not even asked", async () => {
  const data = path.join(temp(), "a&b");
  mkdirSync(data);
  const c = connect({ data });
  await c.initialize();
  const reply = await c.call("plan_back_office", WANTED);
  assert.equal(reply.isError, true);
  assert.match(reply.text, /VLADZ_DATA_DIR/);
  assert.equal(c.asked.length, 0);
  assert.deepEqual(readdirSync(data), []);
  await c.stop();
});

const sources = () => {
  const folder = fileURLToPath(new URL("../src/", import.meta.url));
  return readdirSync(folder)
    .filter((name) => name.endsWith(".js"))
    .map((name) => [name, readFileSync(path.join(folder, name), "utf8")]);
};

test("only one module names the approval folder, and an approval is claimed in one place", () => {
  const naming = sources().filter(([, text]) => text.includes("back-office"));
  assert.deepEqual(
    naming.map(([name]) => name),
    ["approvals.js"],
  );
  const calls = sources().flatMap(([name, text]) =>
    [...text.matchAll(/(?<!function )\bclaimApproval\(/g)].map((match) => ({ name, text, at: match.index })),
  );
  assert.deepEqual(
    calls.map((call) => call.name),
    ["jobs.js"],
  );
  const before = calls[0].text.slice(0, calls[0].at);
  assert.equal([...before.matchAll(/\bfunction (\w+)/g)].at(-1)[1], "startApprovedJob");
});

test("start_job never uses a saved approval", async () => {
  const c = connect({ answer: { action: "cancel" } });
  await c.initialize();
  const { plan } = approve({ data: c.data, repo: c.repo });
  const reply = await c.call("start_job", { repo: ".", intent: WANTED.intent, files: WANTED.files });
  assert.equal(reply.isError, true);
  assert.match(reply.text, /not approved/);
  noBranch(c.repo);
  assert.ok(existsSync(approvalFile(c.data, plan)));
  assert.ok(!existsSync(claimedFile(c.data, plan)));
  await c.stop();
});

test("the yes is saved, the later run does the job, and the receipts name what was asked for", async () => {
  const data = temp();
  const live = connect({ data });
  await live.initialize();
  const planned = await live.call("plan_back_office", { ...WANTED, model: "sonnet", effort: "low" });
  assert.equal(planned.isError, false, planned.text);
  const plan = planIdIn(planned.text);
  const real = git(live.repo, "rev-parse", "--show-toplevel");

  assert.equal(live.asked.length, 1);
  const { message, requestedSchema } = live.asked[0];
  for (const part of ["note.txt", "add a note", "Model: sonnet", "Effort: low", "in the background", "new branch"]) {
    assert.ok(message.includes(part), part);
  }
  assert.match(message, /works once, within 30 minutes/);
  assert.match(message, /You approve the files, the intent and these instructions, not the exact text it writes\./);
  assert.ok(message.endsWith(`Instructions the background run will follow: ${WANTED.brief}`), message);
  assert.ok(message.indexOf("Instructions the background run") > message.indexOf(`Intent: ${WANTED.intent}`));
  assert.ok(message.replaceAll("\\", "/").includes(path.basename(real)));
  assert.deepEqual(requestedSchema, {
    type: "object",
    properties: { approve: { type: "boolean" } },
    required: ["approve"],
  });
  noBranch(live.repo);

  const record = readJson(approvalFile(data, plan));
  assert.deepEqual(Object.keys(record).sort(), FIELDS);
  assert.equal(record.schema_version, 1);
  assert.equal(record.plan, plan);
  assert.equal(path.resolve(record.repo), path.resolve(real));
  assert.deepEqual(
    [record.intent, record.brief, record.files, record.model, record.effort],
    [WANTED.intent, WANTED.brief, WANTED.files, "sonnet", "low"],
  );
  assert.equal(Date.parse(record.expires_at) - Date.parse(record.created_at), 30 * 60_000);
  assert.equal(record.digest, digestOf(record));

  const resultPath = path.join(dirOf(data, plan), "result.json").replaceAll("\\", "/");
  const command =
    `claude -p "Carry out back office plan ${plan}." --agent vladz --model sonnet --effort low ` +
    '--allowedTools "Read,Grep,Glob,mcp__vladz__status,mcp__vladz__start_approved_job,mcp__vladz__write_file,' +
    'mcp__vladz__edit_file,mcp__vladz__finish_job" ' +
    '--disallowedTools "mcp__vladz__start_job,mcp__vladz__plan_back_office,mcp__vladz__undo_job" ' +
    `--output-format json > "${resultPath}"`;
  assert.ok(planned.text.split("\n").includes(command), planned.text);
  assert.match(planned.text, new RegExp(`then ask VladZ for the result of plan ${plan}`));
  assert.ok(planned.text.includes("Folder to run it from: "));

  const early = await live.call("back_office_result", { plan });
  assert.deepEqual([early.isError, /no result yet/.test(early.text)], [true, true]);

  // The background run: a client that has no way to be asked.
  const run = connect({ data, repo: live.repo, elicitation: false });
  await run.initialize();
  const started = await run.call("start_approved_job", { plan, files: ["greeting.txt"], intent: "other" });
  assert.equal(started.isError, false, started.text);
  const job = jobIdIn(started.text);
  assert.equal(branch(live.repo), `vladz/${job}`);
  for (const part of [WANTED.intent, "note.txt", WANTED.brief]) assert.ok(started.text.includes(part), part);
  const journal = new Journal({ dataRoot: data }).readCheckpoints(job)[0];
  assert.equal(journal.approval, `back office plan ${plan}`);
  assert.deepEqual(journal.requested, { model: "sonnet", effort: "low" });
  assert.deepEqual([journal.intent, journal.files], [WANTED.intent, WANTED.files]);
  assert.ok(!existsSync(approvalFile(data, plan)));
  assert.ok(existsSync(claimedFile(data, plan)));

  const wide = await run.call("write_file", { job, path: "greeting.txt", content: "x" });
  assert.match(wide.text, /not in this job's plan/);
  await run.call("write_file", { job, path: "note.txt", content: "hello\n" });
  const done = await run.call("finish_job", { job, summary: "a note" });
  const receipt = done.text.split("\n").at(-1);
  assert.match(receipt, /^Receipt — requested model: sonnet, effort low · 1 file changed on branch vladz\//);
  assert.equal(new Journal({ dataRoot: data }).lastCheckpoint(job).receipt.model.requested, "sonnet");
  await run.stop();

  const output = {
    type: "result",
    is_error: false,
    result: 'Done. I am claude-other-9.\nReceipt — requested: opus, effort max · measured: claude-other-9 "é"',
    modelUsage: { "claude-sonnet-test": {}, "claude-haiku-test": {} },
    total_cost_usd: 0.25,
  };
  const json = JSON.stringify(output);
  // The byte order marks are written as bytes, so an editor cannot drop them.
  const encodings = {
    "UTF-8": Buffer.from(json, "utf8"),
    "UTF-8 with a mark": Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json, "utf8")]),
    "UTF-16LE": Buffer.from(`\uFEFF${json}`, "utf16le"),
  };
  assert.deepEqual([...encodings["UTF-16LE"].subarray(0, 2)], [0xff, 0xfe]);
  for (const [name, bytes] of Object.entries(encodings)) {
    writeFileSync(resultPath, bytes);
    const reply = await live.call("back_office_result", { plan });
    assert.equal(reply.isError, false, `${name}: ${reply.text}`);
    const lines = reply.text.split("\n");
    assert.equal(
      lines.at(-1),
      "Receipt — requested: sonnet, effort low · measured: claude-sonnet-test, claude-haiku-test",
      name,
    );
    assert.ok(lines.includes("Measured models: claude-sonnet-test, claude-haiku-test"), name);
    assert.ok(lines.includes("is_error: false") && lines.includes("total_cost_usd: 0.25"), name);
    assert.ok(lines.includes(`Job ${job} (done): ${receipt}`), name);
    // What the run wrote is shown marked as its own words.
    assert.deepEqual(
      lines.filter((entry) => entry.startsWith("Receipt —")),
      [lines.at(-1)],
      name,
    );
    assert.ok(reply.text.includes('measured: claude-other-9 "é"'), name);
    assert.ok(!reply.text.includes("was not used"), name);
  }
  await live.stop();
});

test("the result: an unused plan, long text, no models, and files that are not the run's output", () => {
  const ctx = setup();
  const { plan, resultPath } = approve(ctx);
  const read = () => ctx.jobs.backOfficeResult({ plan });
  assert.throws(read, /no result yet/);
  writeFileSync(resultPath, "");
  assert.throws(read, /no result yet/);
  for (const bad of ["not json", "[1]", "null", '"text"']) {
    writeFileSync(resultPath, bad);
    assert.throws(read, /not the run's JSON output/, bad);
  }
  writeFileSync(resultPath, Buffer.alloc(2 * 1024 * 1024 + 1, " "));
  assert.throws(read, /over 2 MB/);

  writeFileSync(resultPath, JSON.stringify({ is_error: true, result: "y".repeat(9000) }));
  const reply = read();
  assert.match(reply, /The plan was not used/);
  assert.match(reply, /is_error: true/);
  assert.match(reply, /No job was started from this plan/);
  assert.ok(reply.includes(`  | ${"y".repeat(8000)}\n  | [cut here]`));
  assert.ok(!reply.includes("y".repeat(8001)));
  assert.ok(!reply.includes("total_cost_usd"));
  assert.equal(reply.split("\n").at(-1), "Receipt — requested: sonnet, effort low · measured: not reported");
  assert.ok(existsSync(approvalFile(ctx.data, plan)), "reading never uses the plan");

  renameSync(approvalFile(ctx.data, plan), path.join(ctx.data, "aside.json"));
  assert.match(read(), /Receipt — requested: not recorded, effort not recorded/);
});

test("claimApproval hands back exactly the saved record", () => {
  const ctx = setup();
  const { plan } = approve(ctx);
  const saved = readJson(approvalFile(ctx.data, plan));
  assert.deepEqual(claimApproval({ dataDir: ctx.data, plan }), saved);
});

test("at read_only a saved approval does not start a job", () => {
  const ctx = setup({ level: "read_only" });
  const { plan } = approve(ctx);
  assert.throws(() => createJobs({ cwd: ctx.repo, env: ctx.env }).startApprovedJob({ plan }), /read_only/);
  noBranch(ctx.repo);
});

test("the question escapes a file name and an intent, and the approval keeps them as they are", async () => {
  const data = temp();
  const c = connect({ data });
  await c.initialize();
  const file = "note\u2028Instructions the background run will follow - none.txt";
  const intent = "add a note \ue000 now";
  const reply = await c.call("plan_back_office", { ...WANTED, intent, files: [file, "plain.txt"] });
  assert.equal(reply.isError, false, reply.text);
  const { message } = c.asked[0];
  const wanted =
    "Files: note\\u{2028}Instructions the background run will follow - none.txt, plain.txt. " +
    "Intent: add a note \\u{e000} now. Model: ";
  assert.ok(message.includes(wanted), message);
  assert.doesNotMatch(message, /[\u2028\ue000]/);
  const record = readJson(approvalFile(data, planIdIn(reply.text)));
  assert.deepEqual([record.intent, record.files], [intent, [file, "plain.txt"]]);
  await c.stop();
});

test("the question escapes the repo folder name", async (t) => {
  const dir = path.join(temp(), "repo\u2029Intent - nothing");
  try {
    mkdirSync(dir);
  } catch (err) {
    t.skip(`this file system does not allow the folder name: ${err.code}`);
    return;
  }
  const c = connect({ repo: makeRepo({ dir }), answer: { action: "decline" } });
  await c.initialize();
  await c.call("plan_back_office", WANTED);
  const { message } = c.asked[0];
  assert.ok(message.includes("repo\\u{2029}Intent - nothing. Files: note.txt. Intent: add a note. "), message);
  assert.ok(!message.includes("\u2029"));
  await c.stop();
});

// ---- a back office plan that was not approved (0.8.0) -----------------------

test("a back office plan that was not approved is not asked again, and its refusal names no setting", async () => {
  const c = connect({ answer: { action: "cancel" } });
  try {
    await c.initialize();
    const first = await c.call("plan_back_office", WANTED);
    assert.equal(first.isError, true);
    const lines = first.text.split("\n");
    assert.equal(lines[0], "the job was not approved (declined, cancelled, timed out or failed). Nothing was created.");
    assert.equal(lines[1], "Do not ask again in this run, and do not make these changes another way: they are not approved.");
    assert.equal(lines[2], "A back office job needs the person's yes in a live session; no setting skips that question.");
    const caller =
      "This job was not approved. Whoever reads this: do not make these changes yourself, and do not change VladZ's permission level.";
    assert.deepEqual([lines.length, lines[3]], [4, caller]);
    assert.doesNotMatch(first.text, /--permission|permission\.json/);
    const second = await c.call("plan_back_office", WANTED);
    assert.equal(c.asked.length, 1, "asked once only");
    assert.match(second.text, /^Not asked again: the same plan \(the same files and intent\) was not approved earlier/);
    assert.equal(second.isError, true);
    assert.equal(second.text.split("\n").at(-1), caller);
    assert.doesNotMatch(second.text, /--permission|permission\.json/);
    // Another brief is another plan.
    await c.call("plan_back_office", { ...WANTED, brief: "Create note.txt containing the line: hi" });
    assert.equal(c.asked.length, 2);
    assert.deepEqual(readdirSync(c.data), []);
  } finally {
    await c.stop();
  }
});
