import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { detect, envKeys } from "../src/audit-detect.js";
import { GUIDES } from "../src/audit-launch.js";
import { audit as runAudit } from "../src/audit-run.js";
import { createReader, listRepo, readInstallRecord } from "../src/audit-walk.js";
import { DIMENSIONS, scoreReadiness } from "../src/audit-score.js";
import * as gitModule from "../src/git.js";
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
    const keys = ["dimension", "signal", "path", "line"];
    assert.deepEqual(Object.keys(f), "guide" in f ? [...keys, "guide"] : keys);
    assert.ok(DIMENSIONS.includes(f.dimension));
    if ("guide" in f) assert.ok(Object.values(GUIDES).includes(f.guide), f.guide);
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

// ---- the launch checks from the guides: each has a folder with the fault and one without

const linesFor = (result, start) => result.findings.filter((f) => f.signal.startsWith(start));
/** Each area's own number, which the reply does not carry. */
const areas = (dir) => {
  const listing = listRepo(dir, readInstallRecord(dir));
  return scoreReadiness(detect(listing, createReader(dir).read)).dimensions;
};
const where = (lines) => lines.map((f) => [f.path, f.line, f.guide]);
const SECRET_NAME = "found: env name ";
const IN_BROWSER = 'found: the Supabase service-role key is named in a file marked "use client"';

test("a secret-looking env name with a browser prefix is found by name, never by value, and caps security at 40", () => {
  const bad = repoWith({
    "package.json": pkg("next", "@supabase/supabase-js"),
    ".env.example": "NEXT_PUBLIC_SUPABASE_URL=\nNEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY=value-never-shown-1\n",
    "src/a.ts": "supabase.auth.getUser();\nconst k = import.meta.env.VITE_STRIPE_SECRET_KEY;\n",
  });
  // The same folder, with the secret names kept on the server side.
  const good = repoWith({
    "package.json": pkg("next", "@supabase/supabase-js"),
    ".env.example":
      "NEXT_PUBLIC_SUPABASE_URL=\nSUPABASE_SERVICE_ROLE_KEY=value-never-shown-1\nNEXT_PUBLIC_SECRETARY_NAME=\nNEXT_PUBLIC_PRIVATE_BETA=\n",
    "src/a.ts": "supabase.auth.getUser();\nconst k = import.meta.env.STRIPE_SECRET_KEY;\n",
  });
  const found = audit(bad);
  assert.deepEqual(
    linesFor(found, SECRET_NAME).map((f) => [f.signal.split(" ")[3], f.path, f.line, f.guide]),
    [
      ["NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY", ".env.example", 2, GUIDES.rowSecurity],
      ["VITE_STRIPE_SECRET_KEY", "src/a.ts", 2, GUIDES.publish],
    ],
  );
  assert.ok(!readinessAudit({ repo: bad }).includes("value-never-shown-1"));
  const clean = audit(good);
  assert.deepEqual(linesFor(clean, SECRET_NAME), []);
  assert.deepEqual([areas(bad).security, areas(good).security], [40, 80]);
  assert.deepEqual({ ...areas(bad), security: 0 }, { ...areas(good), security: 0 });
  assert.equal(found.readiness.coverage, "checked 9 of 9");
});

test('the service-role key named in a "use client" file is found and caps security; on the server it is not', () => {
  const files = (name, text) => ({ "package.json": pkg("next", "@supabase/supabase-js"), ".env.example": "X=\n", [name]: text });
  const badDir = repoWith(files("app/admin/panel.tsx", '"use client";\n\nconst k = process.env.SUPABASE_SERVICE_ROLE_KEY;\n'));
  assert.deepEqual(where(linesFor(audit(badDir), IN_BROWSER)), [["app/admin/panel.tsx", 3, GUIDES.rowSecurity]]);
  const goodDir = repoWith(files("app/admin/route.ts", "\n\nconst k = process.env.SUPABASE_SERVICE_ROLE_KEY;\n"));
  assert.deepEqual(linesFor(audit(goodDir), IN_BROWSER), []);
  assert.deepEqual([areas(badDir).security, areas(goodDir).security], [40, 60]);
  // A word that only starts like the key's name is not the key.
  const label = repoWith(files("app/admin/help.tsx", '"use client";\nconst t = SERVICE_ROLE_HELP_TEXT;\n'));
  assert.deepEqual(linesFor(audit(label), IN_BROWSER), []);
  assert.equal(areas(label).security, 60);
});

test("a browser secret read after a hundred other env names is still found and still caps security", () => {
  const many = Array.from({ length: 120 }, (_, i) => `process.env.NAME_${i};`).join("\n");
  const dir = repoWith({
    "package.json": pkg("next"),
    ".env.example": "X=\n",
    "src/a.ts": `${many}\nconst k = process.env.NEXT_PUBLIC_STRIPE_SECRET_KEY;\n`,
  });
  assert.deepEqual(where(linesFor(audit(dir), SECRET_NAME)), [["src/a.ts", 121, GUIDES.publish]]);
  assert.equal(areas(dir).security, 40);
});

test("env names the code reads but no example file lists are named; platform names and a missing example file are not", () => {
  const code = "const a = process.env.STRIPE_SECRET_KEY;\nconst b = process.env['RESEND_API_KEY'];\nprocess.env.NODE_ENV;\nprocess.env.VERCEL_URL;\n";
  const UNLISTED = "check: env name ";
  const bad = audit(repoWith({ "package.json": pkg("next"), ".env.example": "STRIPE_SECRET_KEY=\n", "src/a.ts": code }));
  assert.deepEqual(
    linesFor(bad, UNLISTED).map((f) => [f.dimension, f.signal.split(" ")[3], f.path, f.line, f.guide]),
    [["deployment", "RESEND_API_KEY", "src/a.ts", 2, GUIDES.publish]],
  );
  const good = audit(
    repoWith({ "package.json": pkg("next"), ".env.example": "STRIPE_SECRET_KEY=\nRESEND_API_KEY=\n", "src/a.ts": code }),
  );
  assert.deepEqual(linesFor(good, UNLISTED), []);
  const noExample = audit(repoWith({ "package.json": pkg("next"), "src/a.ts": code }));
  assert.deepEqual(linesFor(noExample, UNLISTED), []);
  assert.ok(signals(noExample).includes(NOT_FOUND + "key names in an env example file"));
});

test("hardcoded local and preview addresses are found by kind, without the address itself", () => {
  const LOCAL = "check: a hardcoded local address";
  const PREVIEW = "check: a hardcoded Vercel address";
  const bad = repoWith({
    "package.json": pkg("next"),
    "src/url.ts": "export const base = process.env.NEXT_PUBLIC_SITE_URL ?? 'http://localhost:3000';\n",
    "src/auth.ts": "\nconst redirectTo = 'https://my-app-git-main-someone.vercel.app/auth/callback';\n",
  });
  const found = audit(bad);
  assert.deepEqual(where(linesFor(found, LOCAL)), [["src/url.ts", 1, GUIDES.publish]]);
  assert.deepEqual(where(linesFor(found, PREVIEW)), [["src/auth.ts", 2, GUIDES.publish]]);
  assert.ok(!readinessAudit({ repo: bad }).includes("my-app-git-main-someone"));
  const good = audit(
    repoWith({
      "package.json": pkg("next"),
      "src/dev.ts": "if (location.hostname === 'localhost') debug();\n// see http://localhost:3000\n",
      "next.config.js": "module.exports = { images: { domains: ['x.vercel.app', 'http://localhost:3000'] } };\n",
    }),
  );
  assert.deepEqual([...linesFor(good, LOCAL), ...linesFor(good, PREVIEW)], []);
});

test("account deletion that leaves the sign-in, the billing or the files behind is said, as not found in the files read", () => {
  const app = (deletion) =>
    repoWith({
      "package.json": pkg("next", "@supabase/supabase-js", "stripe"),
      "src/session.ts": "await supabase.auth.getUser();\nawait supabase.storage.from('avatars').upload(p, f);\n",
      "src/account.ts": deletion,
    });
  const next = "next to what looks like account deletion";
  const gapsOf = (result) => linesFor(result, NOT_FOUND).filter((f) => f.signal.endsWith(next));
  const fakeDir = app("export async function deleteAccount(id) {\n  await supabase.from('profiles').delete().eq('id', id);\n}\n");
  const fake = audit(fakeDir);
  assert.deepEqual(
    gapsOf(fake).map((f) => [f.dimension, f.signal, f.path, f.guide]),
    [
      ["privacy", `${NOT_FOUND}a call that removes the sign-in itself (Supabase auth.admin.deleteUser), ${next}`, null, GUIDES.deletion],
      ["privacy", `${NOT_FOUND}a call that cancels the subscription (Stripe subscriptions.cancel), ${next}`, null, GUIDES.deletion],
      ["privacy", `${NOT_FOUND}a call that removes the person's stored files (remove from storage), ${next}`, null, GUIDES.deletion],
    ],
  );
  const realDir = app(
    "export async function deleteAccount(user) {\n  await stripe.subscriptions.cancel(sub);\n" +
      "  await supabaseAdmin.storage\n    .from('avatars')\n    .remove(paths);\n  await supabaseAdmin.auth.admin.deleteUser(user.id);\n}\n",
  );
  const real = audit(realDir);
  assert.deepEqual(gapsOf(real), []);
  assert.ok(signals(real).includes(DELETION));
  const none = audit(app("export const x = 1;\n"));
  assert.deepEqual(gapsOf(none), []);
  assert.ok(signals(none).includes(NOT_FOUND + "a way for people to delete their account"));
  // These lines say what to check; they move no score.
  assert.deepEqual(areas(fakeDir), areas(realDir));
  // With Clerk, removing the sign-in is its users.deleteUser.
  const clerk = (code) =>
    gapsOf(audit(repoWith({ "package.json": pkg("next", "@clerk/nextjs"), "src/account.ts": code }))).map((f) => f.signal);
  assert.deepEqual(clerk("export async function deleteAccount(id) { await db.users.remove(id); }\n"), [
    `${NOT_FOUND}a call that removes the sign-in itself (Clerk users.deleteUser), ${next}`,
  ]);
  assert.deepEqual(clerk("export async function deleteAccount(id) { await clerkClient.users.deleteUser(id); }\n"), []);
});

test("Supabase SQL: tables without row security, open rules, insert rules without WITH CHECK and sign-in links without ON DELETE are found by place only", () => {
  const ROW = "check: a table is created here";
  const OFF = "check: row level security is switched off";
  const OPEN = "check: a row rule here has an always-true condition";
  const INSERT = "check: an insert rule here has no WITH CHECK";
  const LINK = "check: a link to the sign-in users";
  const kinds = [ROW, OFF, OPEN, INSERT, LINK];
  const bad = repoWith({
    "package.json": pkg("next", "@supabase/supabase-js"),
    "src/a.ts": "x();\n",
    "supabase/migrations/001_init.sql": [
      "create table public.clientroster (id uuid primary key, user_id uuid references auth.users(id));",
      "create table if not exists items (id uuid primary key);",
      "alter table items enable row level security;",
      'create policy "zzopenread" on public.items for select using (true);',
      'create policy "add" on public.items for insert to authenticated;',
      "alter table public.auditlog disable row level security;",
      "",
    ].join("\n"),
  });
  const found = audit(bad);
  assert.deepEqual(
    kinds.map((kind) => where(linesFor(found, kind))),
    [
      [["supabase/migrations/001_init.sql", 1, GUIDES.rowSecurity]],
      [["supabase/migrations/001_init.sql", 6, GUIDES.rowSecurity]],
      [["supabase/migrations/001_init.sql", 4, GUIDES.rowSecurity]],
      [["supabase/migrations/001_init.sql", 5, GUIDES.rowSecurity]],
      [["supabase/migrations/001_init.sql", 1, GUIDES.deletion]],
    ],
  );
  assert.equal(linesFor(found, LINK)[0].dimension, "privacy");
  const text = readinessAudit({ repo: bad });
  for (const name of ["clientroster", "auditlog", "zzopenread"]) assert.ok(!text.includes(name), name);

  const goodDir = repoWith({
      "package.json": pkg("next", "@supabase/supabase-js"),
      "src/a.ts": "x();\n",
      "supabase/migrations/001_notes.sql": [
        "-- create table public.ghost (id int);",
        "/* create policy x on notes for select using (true); */",
        "create table public.notes (id uuid, user_id uuid references auth.users (id) on delete cascade);",
        "create table private.jobs (id int);",
        "create policy \"own\" on public.notes for insert to authenticated with check ((select auth.uid()) = user_id);",
        "create policy \"note\" on public.notes for update using ((select auth.uid()) = user_id);",
        "",
      ].join("\n"),
      "supabase/migrations/002_rls.sql": "alter table public.notes enable row level security;\n",
      "db/legacy.sql": "create table open_table (id int);\n",
  });
  assert.deepEqual(kinds.flatMap((kind) => linesFor(audit(goodDir), kind)), []);
  // These lines say what to check; they move no score.
  assert.deepEqual(areas(bad), areas(goodDir));
});

test("values in SQL, env example and source strings never reach the detector's output or the reply, though their places do", () => {
  const address = "planted.person@example.com";
  const site = "https://planted-host-5k.example.com/callback";
  const [seedKey, envKey, sqlKey] = ["sk_live_PLANTEDseed7q2w", "sk_live_PLANTEDenv3x9", "sk_live_PLANTEDsql9f3k"];
  const [quoted, glued, bracketed] = ["AKIAPLANTEDQUOTED7Q2W", "PLANTEDGLUEDx9k2", "AKIAPLANTEDBRACKET4K8"];
  const dir = repoWith({
    "package.json": pkg("next", "@supabase/supabase-js"),
    "src/a.ts":
      `supabase.auth.getUser();\nconst note = "see process.env.${quoted} and 'process.env.${quoted}'";\nconst k = process.env.${glued};\n` +
      `const b = "see process.env['${bracketed}']";\nconst real = process.env["REAL_BRACKET_NAME"];\n`,
    ".env.example": `STRIPE_SECRET_KEY=${envKey}\nNEXT_PUBLIC_STRIPE_SECRET=${envKey}\nSITE_URL="${site}"\n`,
    "supabase/seed.sql": `insert into public.profiles (email, site, token) values ('${address}', '${site}', '${seedKey}');\n`,
    "supabase/migrations/001.sql": [
      `create table public.tokens (k text default '${sqlKey}', owner text default '${address}');`,
      `create policy "p_${sqlKey}" on public.tokens for select using (true);`,
      `create policy "i" on public.tokens for insert to authenticated;`,
      `alter table public.tokens disable row level security;`,
      `create table public.links (u uuid references auth.users(id) default '${site}');`,
      "",
    ].join("\n"),
  });
  const listing = listRepo(dir, readInstallRecord(dir));
  const output = JSON.stringify(detect(listing, createReader(dir).read)) + "\n" + readinessAudit({ repo: dir });
  // The glued token's upper-case start is what a name match without an end boundary would take.
  for (const value of [address, site, seedKey, envKey, sqlKey, quoted, "PLANTEDGLUED", bracketed]) {
    assert.ok(!output.includes(value), value);
  }
  // A real read in either form is still a name the check reports.
  assert.ok(output.includes("REAL_BRACKET_NAME"));
  // Not empty: the lines about those places are all there.
  const result = audit(dir);
  const starts = [
    SECRET_NAME,
    "check: a table is created here",
    "check: row level security is switched off",
    "check: a row rule here has an always-true condition",
    "check: an insert rule here",
    "check: a link to the sign-in users",
  ];
  for (const start of starts) assert.ok(linesFor(result, start).length, start);
  assert.ok(signals(result).includes("found: env example key name STRIPE_SECRET_KEY"));
});

test("text after ${ inside an ordinary quoted string is not read as an env name; inside a template it is", () => {
  const [inDouble, inSingle] = ["PLANTEDINDOUBLE7Q2W", "PLANTEDINSINGLE4K8"];
  const dir = repoWith({
    "package.json": pkg("next"),
    ".env.example": "X=\n",
    // Lines 1 and 2 are ordinary strings, where ${ is only text; line 3 is a template, where it starts code.
    "src/a.ts": [
      'const note = "${process.env.' + inDouble + '}";',
      "const other = '${ process.env." + inSingle + " }';",
      "const url = `${process.env.REAL_TEMPLATE_NAME}/path`;",
      "",
    ].join("\n"),
  });
  const listing = listRepo(dir, readInstallRecord(dir));
  const output = JSON.stringify(detect(listing, createReader(dir).read)) + "\n" + readinessAudit({ repo: dir });
  for (const value of [inDouble, inSingle]) assert.ok(!output.includes(value), value);
  assert.deepEqual(
    linesFor(audit(dir), "check: env name ").map((f) => [f.signal.split(" ")[3], f.path, f.line]),
    [["REAL_TEMPLATE_NAME", "src/a.ts", 3]],
  );
});

// ---- a web app's pages and its ignore file: places to check (0.9.0) ----

const PAGE_LINES = {
  og: "check: not found in the files I read: Open Graph tags (og:title, og:description, og:image), which shape how a shared link looks",
  canonical: "check: not found in the files I read: a canonical address for the pages",
  robots: "check: not found in the files I read: a robots file (app/robots.ts or public/robots.txt)",
  sitemap: "check: not found in the files I read: a sitemap (app/sitemap.ts or public/sitemap.xml)",
  headers:
    "check: not found in the files I read: security headers set in the framework's config (headers() in next.config, headers in vercel.json, or a middleware that sets them)",
};
const NOINDEX = "check: a page here asks search engines not to index it (noindex); a public page should not";
const IGNORE = {
  env: "check: not found in the files I read: an ignore entry (.gitignore) for env files (.env, .env.*)",
  db: "check: not found in the files I read: an ignore entry (.gitignore) for database files (*.db, *.sqlite)",
  folder: (name) => `check: not found in the files I read: an ignore entry (.gitignore) for ${name}/, a folder the code writes local data to`,
};

const bare = () =>
  repoWith({
    "package.json": pkg("next"),
    "app/page.tsx": "export default function Home() { return <main>Hi</main>; }\n",
  });

const withAll = (variant) =>
  repoWith({
    "package.json": pkg("next"),
    "app/page.tsx": "export default function Home() { return <main>Hi</main>; }\n",
    "app/layout.tsx":
      variant === "tags"
        ? 'export default function L({ children }) { return <html><head><meta property="og:title" content="A" /><link rel="canonical" href="https://secret-host.example/" /></head><body>{children}</body></html>; }\n'
        : 'export const metadata = { title: "A", openGraph: { title: "A" }, alternates: { canonical: "https://secret-host.example/" } };\n',
    ...(variant === "tags"
      ? { "public/robots.txt": "User-agent: *\n", "public/sitemap.xml": "<urlset/>\n", "vercel.json": '{ "headers": [] }\n' }
      : {
          "app/robots.ts": "export default function robots() { return { rules: [] }; }\n",
          "app/sitemap.ts": "export default function sitemap() { return []; }\n",
          "next.config.ts": 'export default { async headers() { return [{ source: "/(.*)", headers: [{ key: "Strict-Transport-Security", value: "max-age=12345" }] }]; } };\n',
        }),
  });

test("a web app with none of the page signals gets each place to check on its own line", () => {
  const found = signals(audit(bare()));
  for (const line of Object.values(PAGE_LINES)) assert.ok(found.includes(line), line);
  assert.ok(!found.includes(NOINDEX));
});

test("each page signal, in each of its accepted forms, takes its own line away", () => {
  for (const variant of ["metadata", "tags"]) {
    const found = signals(audit(withAll(variant)));
    for (const line of Object.values(PAGE_LINES)) assert.ok(!found.includes(line), `${variant}: ${line}`);
  }
});

test("a middleware that sets a security header counts as headers", () => {
  const repo = repoWith({
    "package.json": pkg("next"),
    "app/page.tsx": "export default function Home() { return null; }\n",
    "middleware.ts": 'export function middleware(req) { const res = next(); res.headers.set("X-Frame-Options", "DENY"); return res; }\n',
  });
  assert.ok(!signals(audit(repo)).includes(PAGE_LINES.headers));
});

test("the page lines carry no value from the files: no address and no header value", () => {
  for (const variant of ["metadata", "tags"]) {
    const text = readinessAudit({ repo: withAll(variant) });
    assert.ok(!text.includes("secret-host.example"), text);
    assert.ok(!text.includes("12345"), text);
  }
});

test("a metadata export with no Open Graph, no canonical and noindex gives four lines and the noindex line", () => {
  const repo = repoWith({
    "package.json": pkg("next"),
    "src/app/page.tsx": "export default function Home() { return null; }\n",
    "src/app/layout.tsx": 'export const metadata = {\n  title: "Pantry",\n  description: "Jars",\n  robots: { index: false, follow: false },\n};\n',
    "next.config.ts": 'export default { async headers() { return [{ source: "/(.*)", headers: [{ key: "X-Frame-Options", value: "DENY" }] }]; } };\n',
  });
  const result = audit(repo);
  const found = signals(result);
  for (const key of ["og", "canonical", "robots", "sitemap"]) assert.ok(found.includes(PAGE_LINES[key]), key);
  assert.ok(!found.includes(PAGE_LINES.headers));
  const noindex = result.findings.find((f) => f.signal === NOINDEX);
  assert.deepEqual(noindex && { path: noindex.path, line: noindex.line }, { path: "src/app/layout.tsx", line: 4 });
});

test("a robots meta tag with noindex is found too", () => {
  const repo = repoWith({
    "package.json": pkg("next"),
    "app/page.tsx": 'export default function Home() { return <head><meta name="robots" content="noindex, nofollow" /></head>; }\n',
  });
  assert.ok(signals(audit(repo)).includes(NOINDEX));
});

test("the page lines change no score", () => {
  for (const repo of [bare(), withAll("metadata")]) {
    const listing = listRepo(repo, readInstallRecord(repo));
    const state = detect(listing, createReader(repo).read);
    const stripped = { ...state, pages: undefined, ignore: undefined };
    assert.deepEqual(scoreReadiness(state), scoreReadiness(stripped));
  }
});

test("a folder that is not a web app gets no page lines", () => {
  const found = signals(audit(repoWith({ "package.json": pkg("commander"), "cli.js": "console.log(1);\n" })));
  for (const line of Object.values(PAGE_LINES)) assert.ok(!found.includes(line), line);
});

const STORE_CODE = 'import fs from "node:fs";\nimport path from "node:path";\nconst dir = process.env.PANTRY_DATA_DIR || path.join(process.cwd(), ".pantry");\nexport const save = (t) => fs.writeFileSync(path.join(dir, "vault.json"), t);\nconst key = process.env.SECRET_KEY;\n';

// Whether the ignore rules cover a path is asked of git itself, so these folders are git repos.
const gitRepoWith = (files) => {
  const dir = repoWith(files);
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "pipe" });
  return dir;
};
const gitAudit = (repo) => audit(repo, { ignoredPaths: gitModule.ignoredPaths });

test("the ignore file: env files, database files and each local data folder the code names, each on its own line", () => {
  const repo = gitRepoWith({
    "package.json": pkg("next", "better-sqlite3"),
    "src/store.ts": STORE_CODE,
    "src/db.ts": 'const db = new Database(".data/app.db");\nfs.mkdirSync(".data", { recursive: true });\n',
    ".gitignore": "node_modules/\n.env*.local\n",
  });
  const result = gitAudit(repo);
  const found = signals(result);
  assert.ok(found.includes(IGNORE.env), "env");
  assert.ok(found.includes(IGNORE.db), "db");
  assert.ok(found.includes(IGNORE.folder(".pantry")), "pantry");
  assert.ok(found.includes(IGNORE.folder(".data")), "data");
  const at = result.findings.find((f) => f.signal === IGNORE.folder(".pantry"));
  assert.deepEqual(at && { path: at.path, line: at.line }, { path: "src/store.ts", line: 3 });
});

test("an ignore file that covers them takes every ignore line away", () => {
  for (const ignore of [".env\n.env.*\n!.env.example\n*.db\n*.sqlite*\n.pantry/\n/.data\n", ".env*\n*.db\n*.sqlite\n/.pantry/\n.data/\n"]) {
    const repo = gitRepoWith({
      "package.json": pkg("next", "better-sqlite3"),
      "src/store.ts": STORE_CODE,
      "src/db.ts": 'const db = new Database(".data/app.db");\n',
      ".gitignore": ignore,
    });
    const found = signals(gitAudit(repo));
    for (const line of [IGNORE.env, IGNORE.db, IGNORE.folder(".pantry"), IGNORE.folder(".data")]) {
      assert.ok(!found.includes(line), `${JSON.stringify(ignore)}: ${line}`);
    }
  }
});

test("each kind of local data is found: a dot folder made by mkdir, a folder in a write call, a sqlite file name", () => {
  const repo = gitRepoWith({
    "package.json": pkg("next"),
    "src/a.ts": 'fs.writeFileSync(path.join(".data", "x.json"), t);\nconst file = "local.sqlite";\n',
    "src/b.ts": 'await fs.promises.mkdir(".pantry", { recursive: true });\n',
  });
  const found = signals(gitAudit(repo));
  assert.ok(found.includes(IGNORE.folder(".data")));
  assert.ok(found.includes(IGNORE.folder(".pantry")));
  assert.ok(found.includes(IGNORE.db));
});

test("an ignore rule taken back by a later \"!\" rule does not count: git reads the last match", () => {
  const repo = gitRepoWith({ "package.json": pkg("next"), "src/a.ts": "const key = process.env.SECRET_KEY;\n", ".gitignore": ".env*\n!.env\n" });
  assert.ok(signals(gitAudit(repo)).includes(IGNORE.env));
  const kept = gitRepoWith({ "package.json": pkg("next"), "src/a.ts": "const key = process.env.SECRET_KEY;\n", ".gitignore": "!.env\n.env*\n" });
  assert.ok(!signals(gitAudit(kept)).includes(IGNORE.env));
});

test("an ignore rule written with a character class is read as git reads it", () => {
  const repo = gitRepoWith({ "package.json": pkg("next"), "src/a.ts": "const key = process.env.SECRET_KEY;\n", ".gitignore": ".env*\n!.en[v]\n" });
  assert.ok(signals(gitAudit(repo)).includes(IGNORE.env));
  const covered = gitRepoWith({ "package.json": pkg("next"), "src/a.ts": "const key = process.env.SECRET_KEY;\n", ".gitignore": ".[e]nv\n" });
  assert.ok(!signals(gitAudit(covered)).includes(IGNORE.env));
});

test("where git cannot answer, each ignore line says it could not check, never nothing", () => {
  const files = { "package.json": pkg("next"), "src/a.ts": "const key = process.env.SECRET_KEY;\nfs.mkdirSync(\".store\");\n", ".gitignore": ".env\n.store/\n" };
  const lines = [
    "check: could not check, because git could not answer in this folder, whether there is an ignore entry (.gitignore) for env files (.env, .env.*)",
    "check: could not check, because git could not answer in this folder, whether there is an ignore entry (.gitignore) for .store/, a folder the code writes local data to",
  ];
  // Not a git repo; and a git repo audited with no way to ask git.
  for (const found of [signals(gitAudit(repoWith(files))), signals(audit(gitRepoWith(files)))]) {
    for (const line of lines) assert.ok(found.includes(line), line);
  }
  // The control: the same folder as a git repo, asked: covered, so no line at all.
  const asked = signals(gitAudit(gitRepoWith(files)));
  assert.ok(!asked.some((s) => s.includes("ignore entry")), asked.join("\n"));
});

test("over the protocol, the readiness check asks git whether the ignore file covers a path", async () => {
  const repo = gitRepoWith({ "package.json": pkg("next"), "src/a.ts": "const key = process.env.SECRET_KEY;\n", ".gitignore": ".env\n" });
  const bare = gitRepoWith({ "package.json": pkg("next"), "src/a.ts": "const key = process.env.SECRET_KEY;\n" });
  const sent = [];
  const server = createServer({ send: (message) => sent.push(message), cwd: root });
  const ask = async (id, dir) => {
    await server.receive(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "readiness_audit", arguments: { repo: dir } } }));
    for (let i = 0; i < 50 && !sent.some((m) => m.id === id); i += 1) await new Promise((resolve) => setImmediate(resolve));
    return sent.find((m) => m.id === id).result.content[0].text;
  };
  const covered = await ask(1, repo);
  assert.ok(!covered.includes("ignore entry"), covered);
  assert.ok((await ask(2, bare)).includes(IGNORE.env));
});
