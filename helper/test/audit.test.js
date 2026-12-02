import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { envKeys } from "../src/audit-detect.js";
import { audit as runAudit } from "../src/audit-run.js";
import { createReader, listRepo, readInstallRecord } from "../src/audit-walk.js";
import { DIMENSIONS } from "../src/audit-score.js";
import { createServer } from "../src/mcp.js";
import { readinessAudit as runTool, summaryLine } from "../src/readiness.js";
import { isWellFormedReceiptEnvelope, MODEL_NOTE } from "../src/receipt.js";
import { Refusal } from "../src/refusal.js";
import { put, root, temp, walk } from "./fixtures.js";

// Every folder made here is inside `root`, which stands in as the session folder.
const audit = (repo, options) => runAudit(repo, { sessionDir: root, ...options });
const readinessAudit = (args, options) => runTool(args, { sessionDir: root, ...options });

function repoWith(files) {
  const dir = temp();
  for (const [rel, content] of Object.entries(files)) put(dir, rel, content);
  return dir;
}

const pkg = (...deps) => JSON.stringify({ dependencies: Object.fromEntries(deps.map((d) => [d, "1.0.0"])) }, null, 2);

const full = () =>
  repoWith({
    "package.json": pkg("next", "@supabase/supabase-js", "stripe", "posthog-js", "resend"),
    "vercel.json": "{}",
    "app/page.tsx": "export default function Home() { return <a href='/pricing'>Plans</a>; }\n",
    "src/account.ts": "// nothing here\nawait supabase.auth.signOut();\nawait deleteUser(id);\n",
    "src/hooks.ts": "stripe.webhooks.constructEvent(body, sig, secret);\n",
    ".env.example": "STRIPE_SECRET_KEY=\n",
  });

const BAD_FORM = "repo must be a full local folder path; network and device paths are not allowed";
const OUTSIDE =
  "repo must be the session folder or a folder inside it; to check another folder, start a session there";
const THROUGH_LINK = "the folder is reached through a link; name the real folder";

const bodyOf = (text) => JSON.parse(text.slice(text.indexOf("\n") + 1));
const signals = (result) => result.findings.map((f) => f.signal);

test("the same folder audited twice gives identical JSON", () => {
  const repo = full();
  assert.equal(readinessAudit({ repo }), readinessAudit({ repo }));
});

test("the reply holds the receipt, one score with its coverage, findings, limits and scan counts", () => {
  const text = readinessAudit({ repo: full() });
  const body = bodyOf(text);
  assert.deepEqual(Object.keys(body), ["receipt", "readiness", "findings", "not_checked", "scan"]);
  assert.ok(isWellFormedReceiptEnvelope(body.receipt));
  assert.deepEqual(body.receipt, { schema_version: 1, changed: "nothing", undo: "nothing to undo", model: MODEL_NOTE });
  assert.equal(body.readiness.scale, 100);
  assert.equal(body.readiness.scored_count, 9);
  assert.equal(body.readiness.applicable_count, 9);
  assert.equal(body.readiness.comparability, "found in files, not proof it works");
  assert.match(text.split("\n")[0], /^Readiness \d+\/100, checked 9 of 9 · nothing changed · nothing to undo$/);
  assert.equal(body.not_checked.length, 7);
  for (const item of body.not_checked) assert.ok(item.what && item.why && item.how_to_check.includes("`"), item.what);
  assert.deepEqual(Object.keys(body.scan), [
    "files_scanned",
    "files_skipped_framework",
    "files_skipped_tests",
    "files_skipped_large",
    "dirs_skipped",
    "links_skipped",
    "cap",
    "cap_hit",
    "install_record",
  ]);
  for (const f of body.findings) {
    assert.deepEqual(Object.keys(f), ["dimension", "signal", "path", "line"]);
    assert.ok(DIMENSIONS.includes(f.dimension));
  }
  const deletion = body.findings.find((f) => f.signal === "found: what looks like account deletion");
  assert.deepEqual([deletion.path, deletion.line], ["src/account.ts", 3]);
});

test("auditing writes nothing into the folder", () => {
  const repo = full();
  const snapshot = () => walk(repo).sort().map((file) => [file, readFileSync(file, "utf8")]);
  const before = snapshot();
  readinessAudit({ repo });
  assert.deepEqual(snapshot(), before);
});

test("a mention in a comment does not count", () => {
  const repo = repoWith({
    "package.json": pkg("stripe"),
    "a.js": "/* stripe.webhooks.constructEvent(\n deleteUser( */\n// deleteUser(x)\nconst url = 'https://x';\n",
  });
  const found = signals(audit(repo));
  assert.ok(!found.includes("found: a payment webhook signature check"));
  assert.ok(!found.includes("found: what looks like account deletion"));
});

test("an excluded dimension is explained, left out of the count, and never scored as zero or a pass", () => {
  // No package.json: only what plain files can show is scored.
  const repo = repoWith({ "src/a.js": "deleteUser(1);\ndownloadMyData();\n", "vercel.json": "{}" });
  const { readiness, findings } = audit(repo);
  const ids = readiness.excluded.map((e) => e.dimension_id);
  assert.deepEqual(ids, ["product", "technical", "security", "monetization", "funnel", "analytics", "support"]);
  for (const entry of readiness.excluded) {
    assert.deepEqual(Object.keys(entry), ["dimension_id", "reason_code", "cause_text", "action_text"]);
    for (const value of Object.values(entry)) assert.ok(typeof value === "string" && value);
  }
  assert.equal(readiness.scored_count, 2);
  assert.equal(readiness.applicable_count - readiness.scored_count, ids.length);
  // Privacy scores 80 and deployment 100. Counting the others as 0 or 100 would move the average.
  assert.equal(readiness.score, 90);
  assert.ok(findings.every((f) => f.path !== null || !ids.includes(f.dimension)), "no gap is claimed for them");
});

test("a package.json that cannot be parsed is said to be unreadable", () => {
  const { readiness } = audit(repoWith({ "package.json": "{ nope", "a.js": "x();\n" }));
  assert.equal(readiness.excluded[0].reason_code, "package_json_unreadable");
});

test("wherever the score appears, the coverage is on the same line, even with everything excluded", () => {
  const partial = repoWith({ "src/a.js": "x();\n", "vercel.json": "{}" });
  for (const [repo, checked] of [[full(), 9], [partial, 2], [temp(), 0]]) {
    const text = readinessAudit({ repo });
    const { readiness } = bodyOf(text);
    assert.equal(readiness.scored_count, checked);
    const lines = text.split("\n");
    const withScore = lines.filter((line) => /"score"|Readiness |\/100/.test(line));
    assert.equal(withScore.length, 2, "the summary line and the readiness object");
    for (const line of withScore) assert.ok(line.includes(`checked ${checked} of 9`), line);
    if (checked) {
      assert.ok(lines[0].startsWith(`Readiness ${readiness.score}/100,`));
    } else {
      assert.equal(readiness.score, null);
      assert.equal(readiness.excluded.length, 9);
      assert.equal(lines[0], "Readiness not scored, checked 0 of 9 · nothing changed · nothing to undo");
    }
  }
  assert.match(summaryLine({ score: 0, scale: 100, coverage: "checked 1 of 9" }), /^Readiness 0\/100, checked 1 of 9 /);
});

test("only env example files are opened, and only their key names come out", () => {
  const files = { "package.json": pkg("next"), "a.js": "x();\n" };
  const secrets = [];
  for (const name of [".env", ".env.local", ".env.production", ".env.staging", ".env.other.js"]) {
    const value = `fake-value-${secrets.length}-kq7x`;
    secrets.push(value);
    files[name] = `ONLY_IN_${secrets.length}=${value}\n// deleteUser(\n`;
  }
  secrets.push("fake-example-value-zz81", "FAKEPEMLINE=", "FAKEQUOTEDLINE");
  files[".env.example"] =
    'SHOWN_KEY=fake-example-value-zz81\nPEM_KEY="-----BEGIN KEY-----\nFAKEPEMLINE=\n-----END KEY-----"\n' +
    "QUOTED_KEY='first\nFAKEQUOTEDLINE=\n'\nAFTER_KEY=\n";
  const text = readinessAudit({ repo: repoWith(files) });
  for (const secret of secrets) assert.ok(!text.includes(secret.replace(/=$/, "")), secret);
  assert.ok(!text.includes("ONLY_IN_"));
  const keys = signals(bodyOf(text)).filter((s) => s.startsWith("found: env example key name "));
  assert.deepEqual(keys.map((s) => s.split(" ").at(-1)), ["SHOWN_KEY", "PEM_KEY", "QUOTED_KEY", "AFTER_KEY"]);
  assert.deepEqual(envKeys("A=1\n# B=2\nC=\"x\"\nD=3"), [
    { name: "A", line: 1 },
    { name: "C", line: 3 },
    { name: "D", line: 4 },
  ]);
});

test("an escaped quote never closes a quoted value, and no line inside one is read as a key", () => {
  const names = (text) => envKeys(text).map((key) => key.name);
  assert.deepEqual(names('A="x \\" y\nSECRET_PART=abc\nz"\nB=1'), ["A", "B"]);
  assert.deepEqual(names("A='x \\' y\nSECRET_PART=abc\nz'\nB=1"), ["A", "B"]);
  assert.deepEqual(names('A="first\nKEY=value\nlast"\nB=1'), ["A", "B"]);
  assert.deepEqual(names("A='first\nKEY=value\nlast'\nB=1"), ["A", "B"]);
  assert.deepEqual(names('A="one \\\\"\nB=1'), ["A", "B"]); // an escaped backslash does not escape the quote
  assert.deepEqual(names('A="x \\" y\nSECRET_PART=abc'), ["A"]);
});

/** A folder outside the audited one, holding a signal in a file with a unique name. */
function outside() {
  const marker = "outside-marker-5f1c9";
  const dir = repoWith({ [`${marker}.js`]: `deleteUser("${marker}");\n`, "vercel.json": "{}" });
  return { dir, marker };
}

function assertNotFollowed(repo, marker, links) {
  const text = readinessAudit({ repo });
  const body = bodyOf(text);
  assert.ok(!text.includes(marker), "something outside the folder was read");
  assert.ok(!signals(body).includes("found: what looks like account deletion"));
  assert.equal(body.scan.links_skipped, links);
}

test("symbolic links are not followed", (t) => {
  const { dir, marker } = outside();
  const repo = repoWith({ "package.json": pkg("next"), "src/a.js": "x();\n" });
  try {
    symlinkSync(dir, path.join(repo, "linked-dir"), "dir");
    symlinkSync(path.join(dir, `${marker}.js`), path.join(repo, "src", "linked.js"), "file");
  } catch (err) {
    if (err.code !== "EPERM") throw err;
    t.skip("this account may not create symbolic links");
    return;
  }
  assertNotFollowed(repo, marker, 2);
});

test("a Windows junction is not followed", { skip: process.platform !== "win32" && "junctions exist only on Windows" }, () => {
  const { dir, marker } = outside();
  const repo = repoWith({ "package.json": pkg("next"), "src/a.js": "x();\n" });
  execFileSync("cmd", ["/c", "mklink", "/J", path.join(repo, "src", "joined"), dir], { stdio: "pipe" });
  // The junction does lead to the marker; only the audit declines to go there.
  assert.ok(readdirSync(path.join(repo, "src", "joined")).includes(`${marker}.js`));
  assertNotFollowed(repo, marker, 1);
});

test("a junction or link where the install record folder should be is not read", () => {
  const record = repoWith({ "framework-installed.json": '{"assets":[{"dest":"a.js","owner":"framework"}]}' });
  const repo = repoWith({ "a.js": "x();\n" });
  symlinkSync(record, path.join(repo, ".claude"), "junction");
  const { scan } = audit(repo);
  assert.deepEqual([scan.install_record, scan.files_skipped_framework, scan.files_scanned], ["unreadable", 0, 1]);
});

test("a repo path that is relative, missing, a file or not a string is refused", () => {
  const repo = repoWith({ "a.txt": "x" });
  for (const bad of [".", "some/folder", path.join(repo, "missing"), path.join(repo, "a.txt"), "", 7, null, undefined]) {
    assert.throws(() => readinessAudit({ repo: bad }), Refusal, String(bad));
  }
  assert.throws(() => readinessAudit(null), Refusal);
});

test("over the protocol the tool is read-only, answers in text and refuses bad input", async () => {
  const sent = [];
  const server = createServer({ cwd: root, env: { VLADZ_DATA_DIR: temp() }, send: (m) => sent.push(m) });
  const ask = (id, method, params) => server.receive(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  await ask(1, "tools/list");
  await ask(2, "tools/call", { name: "readiness_audit", arguments: { repo: full() } });
  await ask(3, "tools/call", { name: "readiness_audit", arguments: { repo: "relative" } });
  await new Promise((resolve) => setImmediate(resolve));
  const result = (id) => sent.find((m) => m.id === id).result;
  const tool = result(1).tools.find((t) => t.name === "readiness_audit");
  assert.deepEqual(tool.annotations, { readOnlyHint: true, destructiveHint: false });
  assert.deepEqual(tool.inputSchema.required, ["repo"]);
  assert.equal(result(2).isError, false);
  assert.match(result(2).content[0].text, /^Readiness \d+\/100, checked 9 of 9 /);
  assert.deepEqual([result(3).isError, result(3).content[0].text], [true, BAD_FORM]);
  assert.ok(!sent.some((m) => m.method === "elicitation/create"), "no approval question");
});

test("with an install record, installed files are skipped and counted and the project's own are read", () => {
  // The record spells one path differently where the file system ignores letter case.
  const made = process.platform === "win32" ? "Tools/Made.js" : "tools/Made.js";
  const assets = [
    { dest: "tools/installed.js", owner: "framework" },
    { dest: made, owner: "generated" },
    { dest: "src/mine.js", owner: "project" },
  ];
  const repo = repoWith({
    ".claude/framework-installed.json": JSON.stringify({ assets }),
    "tools/installed.js": "deleteUser(1);\n",
    "tools/Made.js": "deleteUser(1);\n",
    "src/mine.js": "downloadMyData();\n",
    "runtime/log.js": "deleteUser(1);\n",
    "runtime/deep/log.js": "deleteUser(1);\n",
  });
  const result = audit(repo);
  assert.equal(result.scan.install_record, "used");
  assert.equal(result.scan.files_skipped_framework, 4);
  assert.equal(result.scan.files_scanned, 1);
  assert.ok(signals(result).includes("found: what looks like data export"));
  assert.ok(!signals(result).includes("found: what looks like account deletion"));
});

test("a broken install record is noted and the audit carries on; without one, runtime/ is read", () => {
  const broken = audit(repoWith({ ".claude/framework-installed.json": "{ nope", "a.js": "x();\n" }));
  assert.deepEqual([broken.scan.install_record, broken.scan.files_scanned], ["unreadable", 1]);
  const none = audit(repoWith({ "runtime/a.js": "x();\n" }));
  assert.deepEqual([none.scan.install_record, none.scan.files_scanned], ["absent", 1]);
});

test("fixed folders are skipped, and large files are counted but not read", () => {
  const files = { "big.js": `deleteUser(1);\n${"x".repeat(512 * 1024)}`, "src/.claude/kept.js": "x();\n" };
  for (const dir of ["node_modules", ".git", ".next", "dist", "build", "coverage", ".claude", "_mc", ".mc", "a/dist", "out", ".vercel", ".turbo", "a/.cache"]) {
    files[`${dir}/skipped.js`] = "deleteUser(1);\n";
  }
  const { scan, findings } = audit(repoWith(files));
  assert.deepEqual([scan.files_scanned, scan.files_skipped_large, scan.dirs_skipped], [1, 1, 14]);
  assert.ok(!findings.some((f) => f.path !== null));
});

test("reaching the file limit is reported, and unread areas are not scored as missing", () => {
  const repo = repoWith({ "package.json": pkg("next"), "a.js": "x();\n", "b.js": "x();\n", "c.js": "deleteUser(1);\n" });
  const { scan, readiness } = bodyOf(readinessAudit({ repo }, { cap: 2 }));
  assert.deepEqual([scan.cap, scan.cap_hit, scan.files_scanned], [2, true, 2]);
  const cut = readiness.excluded.filter((e) => e.reason_code === "file_limit_reached").map((e) => e.dimension_id);
  assert.deepEqual(cut, ["product", "security", "privacy", "funnel", "support"]);
  const whole = audit(repo);
  assert.deepEqual([whole.scan.cap, whole.scan.cap_hit, whole.readiness.excluded.length], [5000, false, 0]);
});

const PAGE = "export default function Page() { return null; }\n";
const HOME = "found: a landing or home page";
const PRICES = "found: a pricing page or a link to one";
const DELETION = "found: what looks like account deletion";
const NOT_FOUND = "not found in the files I read: ";
const pathOf = (result, signal) => result.findings.find((f) => f.signal === signal)?.path;

test("home and pricing pages are found in all four usual places", () => {
  for (const [home, prices] of [
    ["app/page.js", "app/plans/page.mdx"],
    ["src/app/page.tsx", "src/app/pricing/page.tsx"],
    ["src/app/(marketing)/page.jsx", "src/app/(marketing)/pricing/page.ts"],
    ["pages/index.js", "pages/pricing.tsx"],
    ["src/pages/index.tsx", "src/pages/plans/index.jsx"],
  ]) {
    const result = audit(repoWith({ "package.json": pkg("next"), [home]: PAGE, [prices]: PAGE }));
    assert.deepEqual([pathOf(result, HOME), pathOf(result, PRICES)], [home, prices]);
  }
});

test("a file that serves no page is neither a home page nor a pricing page", () => {
  const result = audit(
    repoWith({
      "package.json": pkg("next"),
      "src/app/api/plans/route.ts": PAGE,
      "src/app/pricing/helpers.ts": PAGE,
      "src/app/about/page.tsx": PAGE,
      "pages/api/pricing.ts": PAGE,
      "src/components/page.tsx": PAGE,
    }),
  );
  assert.deepEqual([pathOf(result, HOME), pathOf(result, PRICES)], [undefined, undefined]);
});

test("every line about something missing says it is about the files read", () => {
  const bare = repoWith({ "package.json": pkg("left-pad"), "a.js": "x();\n" });
  const paying = repoWith({ "package.json": pkg("stripe"), "a.js": "x();\n" });
  const results = [audit(bare), audit(paying)];
  const findings = results.flatMap((result) => result.findings);
  for (const f of findings) {
    if (f.path === null || /not found/i.test(f.signal)) assert.ok(f.signal.startsWith(NOT_FOUND), f.signal);
  }
  const lines = findings.map((f) => f.signal);
  assert.ok(lines.includes(NOT_FOUND + "a landing or home page"));
  assert.ok(lines.includes(NOT_FOUND + "verified payment webhooks"));
});

test("test and sample files are no evidence of a feature, and are counted", () => {
  const evidence =
    "deleteUser(id);\ndownloadMyData();\nstripe.webhooks.constructEvent(a);\nimport 'bcrypt';\nconst diagnosis = 1;\n";
  const files = { "package.json": pkg("stripe"), "src/a.js": "x();\n" };
  const hidden = [
    "test/a.js",
    "tests/a.js",
    "src/deep/__tests__/a.js",
    "fixtures/a.js",
    "e2e/a.js",
    "cypress/a.js",
    "src/playwright/a.js",
    "src/account.test.ts",
    "src/account.spec.js",
    "tests/app/page.tsx",
    "src/app/pricing/page.test.tsx",
    "src/pages/index.spec.tsx",
  ];
  for (const rel of hidden) files[rel] = evidence;
  const result = audit(repoWith(files));
  assert.equal(result.scan.files_skipped_tests, hidden.length);
  assert.equal(result.scan.files_scanned, 2);
  assert.ok(signals(result).includes(NOT_FOUND + "a way for people to delete their account"));
  assert.ok(!signals(result).includes(DELETION));
  assert.deepEqual(
    [...new Set(result.findings.filter((f) => f.path !== null).map((f) => f.path))],
    ["package.json"],
  );
});

const sensitive = (result) => signals(result).filter((s) => s.includes("words that suggest"));

test("sensitive-data words match whole words only, and not in settings files", () => {
  const clean = repoWith({
    "package.json": pkg("next"),
    "src/a.js": "const t = 'philosophy diagnostics diagnostic each teaches seamless kycx lassn flat longer';\n",
    "next.config.ts": "const header = 'geolocation=()';\n",
    "src/security.config.js": "const header = 'geolocation=()';\n",
    "package-lock.json": '{"geolocation": "patient"}',
  });
  assert.deepEqual(sensitive(audit(clean)), []);
  for (const [code, kind] of [
    ["const diagnosis = 1;", "health"],
    ["const Diagnosed = 1;", "health"],
    ["row.patient_id = 1;", "health"],
    ["navigator.geolocation.watchPosition(f);", "location"],
  ]) {
    const found = audit(repoWith({ "package.json": pkg("next"), "src/a.js": code + "\n" }));
    assert.ok(sensitive(found).includes("found: words that suggest " + kind + " data"), code);
  }
});

// ---- which folder may be checked, and which env files are opened ------------

const refusedWith = (repo, message, options) =>
  assert.throws(
    () => readinessAudit({ repo }, options),
    (err) => err instanceof Refusal && err.message === message,
    String(repo),
  );

// A session folder that does not exist: only a check made on the text alone can answer.
const NO_SESSION = { sessionDir: path.join(root, "no-such-session") };

test("a relative path or one holding a NUL character is refused on its text alone", () => {
  for (const bad of ["some/folder", path.join(root, "a") + "\0b"]) refusedWith(bad, BAD_FORM, NO_SESSION);
  for (const bad of ["", 7]) refusedWith(bad, "repo must be a string holding a folder path", NO_SESSION);
});

test(
  "network, device and drive-relative paths are refused on their text alone",
  { skip: process.platform !== "win32" && "these path forms mean something only on Windows" },
  () => {
    for (const bad of [
      "\\\\example.invalid\\share",
      "//example.invalid/share",
      "\\\\?\\C:\\x",
      "\\\\.\\pipe\\x",
      "\\\\?\\UNC\\example.invalid\\share\\x",
      "\\/example.invalid/share",
      "//?/C:/x",
      "//./pipe/x",
      "C:folder",
      "\\folder",
      "C:\\work\\nul",
      "C:/work/Con.txt",
      "C:\\work\\LPT\u00b9",
    ]) {
      refusedWith(bad, BAD_FORM, NO_SESSION);
    }
  },
);

test("only the session folder or a folder inside it can be checked", () => {
  const session = repoWith({ "app/a.js": "x();\n" });
  const inside = path.join(session, "app");
  const options = { sessionDir: session };
  for (const repo of [session, inside]) assert.equal(audit(repo, options).scan.files_scanned, 1);
  const above = [inside, "..", ".."].join(path.sep);
  for (const repo of [root, temp(), session + "-beside", above]) refusedWith(repo, OUTSIDE, options);
  if (process.platform === "win32") assert.equal(audit(inside.toUpperCase(), options).scan.files_scanned, 1);
});

test("without a session folder given, the working folder is the session folder", () => {
  assert.deepEqual(runAudit(temp()), { problem: OUTSIDE });
});

/** A session folder with links in it, made by \`link(target, at)\`: one leads out, one stays in. */
function assertLinksRefused(link) {
  const session = repoWith({ "real/sub/a.js": "x();\n" });
  const away = repoWith({ "sub/a.js": "x();\n" });
  link(away, path.join(session, "out"));
  link(path.join(session, "real"), path.join(session, "in"));
  for (const rel of ["out", "out/sub", "in", "in/sub"]) {
    const repo = path.join(session, rel);
    assert.ok(readdirSync(repo).length, "the link does lead somewhere");
    refusedWith(repo, THROUGH_LINK, { sessionDir: session });
  }
  assert.equal(audit(path.join(session, "real"), { sessionDir: session }).scan.files_scanned, 1);
}

test("a folder reached through a link is refused", () => {
  assertLinksRefused((target, at) => symlinkSync(target, at, "junction"));
});

test(
  "a folder reached through a Windows junction is refused",
  { skip: process.platform !== "win32" && "junctions exist only on Windows" },
  () => {
    assertLinksRefused((target, at) => execFileSync("cmd", ["/c", "mklink", "/J", at, target], { stdio: "pipe" }));
  },
);

test("the reader itself opens no env file but the example ones", () => {
  const shut = [".env", ".env.local", ".env.production", "app/.env", ".ENV.staging"];
  const open = [".env.example", ".env.sample", ".env.template", ".env.local.example", "app/.env.example"];
  const files = {};
  for (const rel of [...shut, ...open]) files[rel] = "A=1\n";
  const dir = repoWith(files);
  const reader = createReader(dir);
  for (const rel of shut) assert.equal(reader.read(rel), null, rel);
  assert.equal(reader.counts.files_scanned, 0);
  for (const rel of open) assert.equal(reader.read(rel), "A=1\n", rel);
  const listed = listRepo(dir, readInstallRecord(dir)).files;
  assert.deepEqual(listed.filter((rel) => shut.includes(rel)), []);
});

// ---- what the audit's source may use ----------------------------------------

const FS_NAMES = new Set(["readFileSync", "readdirSync", "lstatSync", "realpathSync", "statSync"]);
const AUDIT_FILE = /^\.\/audit-[a-z0-9-]+\.js$/;

/** Every way a source text goes outside the allowed list; none when it is fine. */
function outsideTheList(source) {
  const problems = [];
  for (const word of ["import(", "require", "createRequire", "fs.promises", "getBuiltinModule", "process.binding"]) {
    if (source.includes(word)) problems.push(`uses ${word}`);
  }
  const named = /^import\s*\{([^{}]*)\}\s*from\s*"([^"]+)";/;
  const whole = /^import\s+path\s+from\s*"node:path";/;
  for (const match of source.matchAll(/\bimport\b/g)) {
    const statement = source.slice(match.index);
    if (whole.test(statement)) continue;
    const parts = named.exec(statement);
    if (!parts) {
      problems.push(`import not in an allowed form: ${statement.split("\n")[0]}`);
      continue;
    }
    const [, names, from] = parts;
    if (from === "node:fs") {
      for (const name of names.split(",").map((n) => n.trim().split(/\s+as\s+/)[0]).filter(Boolean)) {
        if (!FS_NAMES.has(name)) problems.push(`${name} from node:fs`);
      }
    } else if (from !== "node:path" && from !== "./path-text.js" && from !== "./link-walk.js" && !AUDIT_FILE.test(from)) {
      problems.push(`imports ${from}`);
    }
  }
  for (const [statement] of source.matchAll(/^\s*export\s*(\*|\{)[^;]*?\bfrom\b[^;]*;/gm)) {
    problems.push(`passes on another module: ${statement.trim()}`);
  }
  return problems;
}

const sources = fileURLToPath(new URL("../src/", import.meta.url));

test("the audit's source files use only the allowed imports", () => {
  const files = readdirSync(sources).filter((name) => /^audit-.*\.js$/.test(name));
  assert.ok(files.length >= 4, files.join(", "));
  for (const name of files) assert.deepEqual(outsideTheList(readFileSync(path.join(sources, name), "utf8")), [], name);
});

test("the tool's own file reaches only the audit, the receipt and the refusal", () => {
  const source = readFileSync(path.join(sources, "readiness.js"), "utf8");
  const from = [...source.matchAll(/\bfrom\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(from, ["./audit-run.js", "./receipt.js", "./refusal.js"]);
  assert.equal([...source.matchAll(/\bimport\b/g)].length, from.length);
});

test("the import check does speak up", () => {
  for (const bad of [
    'import { writeFileSync } from "node:fs";',
    'import { readFileSync, rmSync as readdirSync } from "node:fs";',
    'import * as fs from "node:fs";',
    'import fs from "node:fs";',
    'import fs, { statSync } from "node:fs";',
    'import { readFile } from "node:fs/promises";',
    'import { execFileSync } from "node:child_process";',
    'import "node:child_process";',
    'import { Refusal } from "./refusal.js";',
    'import { x } from "./audit-a/../jobs.js";',
    'const cp = await import("node:child_process");',
    'const cp = require("node:child_process");',
    'import { createRequire } from "node:module";',
    "fs.promises.writeFile(a, b);",
    'export * from "node:fs";',
    'export { writeFileSync } from "node:fs";',
    'process.getBuiltinModule("node:fs");',
  ]) {
    assert.ok(outsideTheList(bad).length, bad);
  }
  const good =
    'import { readFileSync, statSync } from "node:fs";\nimport path from "node:path";\nimport { a } from "./audit-walk.js";';
  assert.deepEqual(outsideTheList(good), []);
});

test("the signal the link tests look for is one the audit does find", () => {
  assert.ok(signals(audit(outside().dir)).includes("found: what looks like account deletion"));
});
