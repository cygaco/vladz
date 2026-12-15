#!/usr/bin/env node
// Installs (and updates) the agent file and its helper. Node 22+, no dependencies.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HANDLE, NAME } from "../helper/src/name.js";
import { CEILING_LEVEL, PERMISSION_LEVELS, READ_ONLY_LEVEL, isCeilingLevel, isValidPermissionLevel } from "../helper/src/permission.js";

const AGENT_FILE = "vladz.md";
const RECORD_FILE = ".vladz-install.json";
const SOURCE_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "agent", AGENT_FILE);
const SOURCE_LABEL = "vladz repo agent/vladz.md"; // relative on purpose: never record a local path
const HELPER_SOURCE = join(dirname(fileURLToPath(import.meta.url)), "..", "helper");
const HELPER_RECORD = ".install.json";
// The only names a helper record may name, so a damaged one cannot point elsewhere.
const HELPER_NAME = /^(server\.js|package\.json|src\/[a-z0-9-]+\.js)$/;
const SERVER_NAME = "vladz";
// The older install, which the installer cleans up.
const OLD_AGENT_FILE = "vlad.md";
const OLD_RECORD_FILE = ".vlad-install.json";
const OLD_SERVER_NAME = "vlad";

const USAGE = `Usage: node install/install.mjs [options]

Installs the ${NAME} agent and its helper, and registers the helper with
Claude Code (claude mcp add). Run it again to update.

  (no options)     install into your Claude config folder
                   (CLAUDE_CONFIG_DIR if set, else <home>/.claude)
  --project <dir>  install into <dir>/.claude instead, for that project only.
                   It also adds a short routing block to <dir>/CLAUDE.md,
                   between two marker lines, so Claude Code hands plain
                   requests about the product to ${NAME}; your own text in that
                   file is left as it is, and --uninstall takes the block out
  --no-routing     with --project: leave the routing block out (and take out
                   one added before); ${NAME} is then reached by name only
  --target <dir>   use <dir> as the config folder
  --uninstall      remove vladz.md, the helper and its registration; your undo
                   history stays. If vladz.md was edited, or is not ours, it
                   stops first and removes nothing: move that file out of the
                   agents folder, then run it again
  --permission <level>
                   set how much ${NAME}'s helper does without asking you:
                   confirm (the default: it asks you before each job),
                   notice or auto (it asks nothing: Claude Code's own tool
                   prompt, which "always allow" or auto mode skips, is the
                   only check left) or read_only (no jobs). Saved in
                   vladz/permission.json in your Claude config folder (or in
                   VLADZ_DATA_DIR), so it counts for every project of yours,
                   from your next session.
  --dry-run        show what would happen; write nothing
  --help           show this help

Exit codes: 0 ok, 1 refused or failed, 2 bad usage.`;

class UsageError extends Error {}
class Refusal extends Error {}

function parseArgs(argv) {
  const opts = { project: null, target: null, uninstall: false, dryRun: false, help: false, permission: null, noRouting: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--uninstall") opts.uninstall = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--no-routing") opts.noRouting = true;
    else if (arg === "--project" || arg === "--target") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new UsageError(`${arg} needs a folder`);
      opts[arg.slice(2)] = value;
    } else if (arg === "--permission") {
      const value = argv[++i];
      if (isCeilingLevel(value)) {
        throw new UsageError(`"${CEILING_LEVEL}" is not a level you can pick; to stop all jobs use ${READ_ONLY_LEVEL}`);
      }
      if (!isValidPermissionLevel(value)) throw new UsageError(`--permission must be one of ${PERMISSION_LEVELS.join(" | ")}`);
      opts.permission = value;
    } else throw new UsageError(`unknown option: ${arg}`);
  }
  if (opts.project && opts.target) throw new UsageError("use --project or --target, not both");
  if (opts.permission && opts.uninstall) throw new UsageError("--permission is for installing, not with --uninstall");
  if (opts.noRouting && !opts.project) throw new UsageError("--no-routing is for --project only");
  return opts;
}

/** lstat that returns null when nothing is there. Never follows a link. */
function look(path) {
  try {
    return lstatSync(path);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    throw err;
  }
}

function refuseSymlink(path) {
  if (look(path)?.isSymbolicLink()) {
    throw new Refusal(`${path} is a symlink; refusing to follow it. Remove the link and run again.`);
  }
}

function locate(opts) {
  let agentsDir;
  let base; // the folder that holds agents/ and vladz/
  let config = null;
  let project = null;
  if (opts.project) {
    project = resolve(opts.project);
    let isDir = false;
    try {
      isDir = statSync(project).isDirectory();
    } catch {
      /* reported below */
    }
    if (!isDir) throw new Refusal(`project folder not found: ${project}`);
    // A repo you cloned can carry a linked .claude that points anywhere.
    base = join(project, ".claude");
    refuseSymlink(base);
    refuseSymlink(join(project, ".mcp.json"));
    agentsDir = join(base, "agents");
  } else {
    config = resolve(opts.target || process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
    base = config;
    agentsDir = join(config, "agents");
  }
  const file = join(agentsDir, AGENT_FILE);
  const record = join(agentsDir, RECORD_FILE);
  for (const path of [agentsDir, file, record]) refuseSymlink(path);
  for (const path of [file, record]) {
    const stat = look(path);
    if (stat && !stat.isFile()) throw new Refusal(`${path} exists but is not a regular file`);
  }
  const helperDir = join(base, "vladz", "helper");
  // What the older install (named "vlad") left behind.
  const old = {
    file: join(agentsDir, OLD_AGENT_FILE),
    record: join(agentsDir, OLD_RECORD_FILE),
    base: join(base, "vlad"),
    helperDir: join(base, "vlad", "helper"),
  };
  for (const path of [join(base, "vladz"), helperDir, join(helperDir, "src"), join(helperDir, HELPER_RECORD)]) {
    refuseSymlink(path);
  }
  const userConfig = config ?? resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
  const dataDir = resolve(process.env.VLADZ_DATA_DIR || join(userConfig, "vladz"));
  old.dataDir = resolve(process.env.VLAD_DATA_DIR || join(userConfig, "vlad"));
  return { agentsDir, file, record, helperDir, dataDir, userConfig, old, config, project, targeted: Boolean(opts.target) };
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function readIfThere(path) {
  return look(path) ? readFileSync(path) : null;
}

function readRecord(path) {
  const bytes = readIfThere(path);
  if (!bytes) return null;
  try {
    const record = JSON.parse(bytes.toString("utf8"));
    return typeof record?.sha256 === "string" ? record : null;
  } catch {
    return null; // unreadable record = no record, so the user's file gets backed up
  }
}

// ---- routing: in a project, Claude Code hands plain requests to the agent --------------

const ROUTING_START = `<!-- ${HANDLE}:routing:start -->`;
const ROUTING_END = `<!-- ${HANDLE}:routing:end -->`;
// The installer's own text. What stands between the markers in a file is replaced as text,
// never read for instructions, kept or run.
const ROUTING_BLOCK = [
  ROUTING_START,
  `These lines apply when the ${HANDLE} agent is installed here; otherwise carry on as usual.`,
  `Hand plain-English requests to plan, build or change this product, or to check how ready it is to launch, to the ${HANDLE} agent on the first turn, and show its reply as it is.`,
  `After a ${NAME} job, ${NAME} merges it through its own merge step when its rules allow; then run this project's tests and build on the person's branch and say the result.`,
  `Never run git on its ${HANDLE}/ branches, never make its changes yourself, never answer its questions for the person, and never change its permission level.`,
  ROUTING_END,
].join("\n");
const ROUTING_RECORD = "routing.json";
const ROUTING_TAIL =
  `it asks Claude Code to hand plain requests to plan, build or change this product, or to check how ready it is to launch, to ${NAME}. ` +
  "To leave it out, install with --no-routing; to remove it, run the installer with --project and --uninstall, or delete those lines.";
// Only the agent file a project install writes carries this sentence: an agent file in the
// user's config folder is loaded in every project of theirs.
const DESCRIPTION_ANCHOR = `Use when the user says @${HANDLE} or asks for ${NAME}, to talk through their product, plan the next step, or have their repo read and explained.`;
const PROACTIVE =
  `Use PROACTIVELY, without the person typing its name, when they ask in plain words to plan, build or change their product, ` +
  `or how ready it is to launch: hand that request to ${NAME} on its first turn.`;

/** Where one balanced marker pair stands in `text`, null for none; a refusal for anything else. */
function markersIn(text, file) {
  const count = (marker) => text.split(marker).length - 1;
  const start = text.indexOf(ROUTING_START);
  const end = text.indexOf(ROUTING_END);
  if (count(ROUTING_START) === 0 && count(ROUTING_END) === 0) return null;
  if (count(ROUTING_START) !== 1 || count(ROUTING_END) !== 1 || end < start) {
    throw new Refusal(
      `${file} holds ${NAME}'s routing markers more than once, or a start without its end; nothing was changed. ` +
        "Leave one start and one end marker, or remove both, then run the installer again.",
    );
  }
  return { start, end: end + ROUTING_END.length };
}

/**
 * Works out the routing change, writing nothing: "add" puts the block in (or replaces it),
 * "remove" takes it out. Refuses a link, a non-file or broken markers before anything is changed.
 */
function planRouting(paths, mode) {
  const file = join(paths.project, "CLAUDE.md");
  const recordFile = join(paths.project, ".claude", HANDLE, ROUTING_RECORD);
  if (look(file)?.isSymbolicLink()) {
    throw new Refusal(`${file} is a link; the routing block is never written through a link. Nothing was changed.`);
  }
  const stat = look(file);
  if (stat && !stat.isFile()) throw new Refusal(`${file} is not a regular file. Nothing was changed.`);
  refuseSymlink(recordFile);
  const bytes = stat ? readFileSync(file) : null;
  const current = bytes ? bytes.toString("utf8") : null;
  // Only text that reads back to the same bytes is changed: the person's bytes outside the markers stay as they are.
  if (bytes && !Buffer.from(current, "utf8").equals(bytes)) {
    throw new Refusal(`${file} is not UTF-8 text, so the routing block is not written into it or taken out of it. Nothing was changed.`);
  }
  const at = current === null ? null : markersIn(current, file);
  let record = {};
  try {
    record = JSON.parse(readFileSync(recordFile, "utf8")) ?? {};
  } catch {
    /* no record: the file is the person's, and nothing was added to its last line */
  }
  if (mode === "add") {
    if (at) return { mode, file, recordFile, current, next: current.slice(0, at.start) + ROUTING_BLOCK + current.slice(at.end), record: null };
    if (current === null) return { mode, file, recordFile, current, next: `${ROUTING_BLOCK}\n`, record: { created: true, addedNewline: false } };
    const addedNewline = current !== "" && !current.endsWith("\n");
    return { mode, file, recordFile, current, next: `${current}${addedNewline ? "\n" : ""}${ROUTING_BLOCK}\n`, record: { created: false, addedNewline } };
  }
  if (!at) return { mode, file, recordFile, current, next: current, record: null, removeRecord: look(recordFile) !== null };
  let rest = current.slice(at.end);
  if (rest.startsWith("\r\n")) rest = rest.slice(2);
  else if (rest.startsWith("\n")) rest = rest.slice(1);
  let before = current.slice(0, at.start);
  if (record.addedNewline === true && rest === "" && before.endsWith("\n")) before = before.slice(0, -1);
  const next = before + rest;
  return { mode, file, recordFile, current, next, deleteFile: record.created === true && next === "", record: null, removeRecord: true };
}

/** Says what the routing change would do (dry run) or does it. */
function applyRouting(plan, dryRun, say) {
  const { mode, file, current, next } = plan;
  if (mode === "add") {
    if (dryRun) {
      say(`Would ${current?.includes(ROUTING_START) ? "replace the" : "add this"} routing block ${current?.includes(ROUTING_START) ? "in" : "to"} ${file}:\n${ROUTING_BLOCK}`);
      return;
    }
    if (next !== current) {
      writeAtomic(file, next);
      if (plan.record) {
        ensureWritableDir(dirname(plan.recordFile));
        writeAtomic(plan.recordFile, `${JSON.stringify(plan.record)}\n`);
      }
    }
    const verb = current === null || !current.includes(ROUTING_START) ? "Added the routing block to" : next === current ? "The routing block is already current in" : "Updated the routing block in";
    say(`${verb} ${file} (between ${ROUTING_START} and ${ROUTING_END}): ${ROUTING_TAIL}`);
    return;
  }
  if (next === current) {
    if (!dryRun && plan.removeRecord) rmSync(plan.recordFile, { force: true });
    return;
  }
  if (dryRun) {
    say(`Would remove the routing block from ${file}.`);
    return;
  }
  if (plan.deleteFile) rmSync(file);
  else writeAtomic(file, next);
  rmSync(plan.recordFile, { force: true });
  say(plan.deleteFile ? `Removed the routing block from ${file}, and the file, which the installer had made.` : `Removed the routing block from ${file}.`);
}

function readSource(routed = false) {
  let template;
  try {
    template = readFileSync(SOURCE_PATH);
  } catch {
    throw new Refusal("cannot read agent/vladz.md; run this from a complete copy of the repo");
  }
  // The agent file holds {{NAME}} where the spoken name goes. It is filled in here, so the
  // installed bytes, their hash and the install record all describe the filled-in file.
  // A copy made without this installer shows the placeholder.
  let text = template.toString("utf8").replaceAll("{{NAME}}", NAME);
  if (routed) {
    if (!text.includes(DESCRIPTION_ANCHOR)) throw new Refusal("agent/vladz.md has no description line to add the routing sentence to");
    text = text.replace(DESCRIPTION_ANCHOR, `${DESCRIPTION_ANCHOR} ${PROACTIVE}`);
  }
  const bytes = Buffer.from(text, "utf8");
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(bytes.toString("utf8"))?.[1] ?? "";
  const version = /^version:[ \t]*(\S+)[ \t]*\r?$/m.exec(frontmatter)?.[1];
  if (!version) throw new Refusal("agent/vladz.md has no version in its frontmatter");
  return { bytes, version, hash: sha256(bytes) };
}

function ensureWritableDir(dir) {
  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw new Refusal(`cannot create folder ${dir} (${err.code})`);
  }
  try {
    accessSync(dir, constants.W_OK);
  } catch {
    throw new Refusal(`folder is not writable: ${dir}`);
  }
}

/** Temp file in the same folder, then rename: readers never see half a file. */
function writeAtomic(path, data) {
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, data, { flag: "wx" });
    renameSync(temp, path);
  } catch (err) {
    rmSync(temp, { force: true });
    throw new Refusal(`cannot write ${path} (${err.code})`);
  }
}

/** A backup name that is free right now; the copy itself refuses to overwrite. */
function backupPath(file) {
  const stamp = new Date().toISOString().replace(/[-:.]/g, "");
  let path = `${file}.user-${stamp}.bak`;
  for (let n = 2; look(path); n++) path = `${file}.user-${stamp}-${n}.bak`;
  return path;
}

/** Save the user's version beside the file before it is replaced. */
function saveCopy(file, bytes, say) {
  const backup = backupPath(file);
  try {
    // Claim the name first (never overwrite), then fill it by temp + rename.
    writeFileSync(backup, "", { flag: "wx" });
    writeAtomic(backup, bytes);
  } catch (err) {
    throw new Refusal(`cannot back up your copy to ${backup} (${err.code ?? err.message}); nothing was replaced`);
  }
  say(`Your ${basename(file)} was not the one we installed. Your copy is here: ${backup}`);
}

function installAgent({ agentsDir, file, record }, source, dryRun, say) {
  const current = readIfThere(file);
  const previous = readRecord(record);
  const currentHash = current && sha256(current);
  const writeRecord = () =>
    writeAtomic(
      record,
      JSON.stringify(
        {
          version: source.version,
          sha256: source.hash,
          installedAt: new Date().toISOString(),
          source: SOURCE_LABEL,
        },
        null,
        2,
      ) + "\n",
    );

  // A vladz.md with no record is the user's file, even if it matches ours: it
  // falls through to the backup below.
  if (currentHash === source.hash && previous) {
    // Same bytes. Repair a stale record so uninstall and updates work.
    if (previous.sha256 !== source.hash || previous.version !== source.version) {
      if (dryRun) say(`Would refresh the install record: ${record}`);
      else {
        ensureWritableDir(agentsDir);
        writeRecord();
      }
    }
    say(`${NAME} ${source.version} is already current: ${file}`);
    return;
  }

  const keepCopy = current !== null && previous?.sha256 !== currentHash;
  const verb = current === null ? "install" : "update";
  if (dryRun) {
    if (keepCopy) say(`Would save your copy of ${AGENT_FILE} as a .bak file beside it.`);
    say(`Would ${verb} ${NAME} ${source.version}: ${file}`);
    return;
  }

  ensureWritableDir(agentsDir);
  if (keepCopy) saveCopy(file, current, say);
  writeAtomic(file, source.bytes);
  writeRecord();
  say(`${verb === "install" ? "Installed" : "Updated"} ${NAME} ${source.version}: ${file}`);
}

// The uninstall stops before it removes anything; say only that, nothing about what else is or is not there.
const NOTHING_REMOVED = (file) =>
  `Nothing was removed. ` +
  `Move ${file} out of the agents folder (or delete it), then run the uninstall again.`;

function uninstallAgent({ file, record }, dryRun, say) {
  const current = readIfThere(file);
  const previous = readRecord(record);

  if (current === null) {
    if (look(record)) {
      if (dryRun) say(`Would remove the leftover install record: ${record}`);
      else rmSync(record);
    }
    say(`Nothing to uninstall: ${file} does not exist.`);
    return;
  }
  if (!previous) {
    throw new Refusal(`not removing ${file}: there is no install record, so it may not be ours. ${NOTHING_REMOVED(file)}`);
  }
  if (previous.sha256 !== sha256(current)) {
    throw new Refusal(`not removing ${file}: it changed since we installed it (your edits?). ${NOTHING_REMOVED(file)}`);
  }
  if (dryRun) {
    say(`Would remove ${file} and its install record.`);
    return;
  }
  rmSync(file);
  rmSync(record);
  say(`Removed ${NAME}: ${file}`);
}

// ---- the helper -------------------------------------------------------------

function helperFileNames() {
  const modules = readdirSync(join(HELPER_SOURCE, "src"))
    .filter((name) => name.endsWith(".js"))
    .sort()
    .map((name) => `src/${name}`);
  return ["server.js", "package.json", ...modules];
}

/** Every repo file the installer copies, as paths from the repo root. */
export function shippedFiles() {
  return [`agent/${AGENT_FILE}`, ...helperFileNames().map((name) => `helper/${name}`)];
}

function readHelperSource() {
  try {
    return helperFileNames().map((name) => {
      const bytes = readFileSync(join(HELPER_SOURCE, name));
      return { name, bytes, hash: sha256(bytes) };
    });
  } catch {
    throw new Refusal("cannot read helper/; run this from a complete copy of the repo");
  }
}

function readHelperRecord(helperDir) {
  const bytes = readIfThere(join(helperDir, HELPER_RECORD));
  if (!bytes) return null;
  try {
    const record = JSON.parse(bytes.toString("utf8"));
    if (!record?.files || typeof record.files !== "object") return null;
    const files = Object.entries(record.files).filter(([name]) => HELPER_NAME.test(name));
    return { files: Object.fromEntries(files), registered: record.registered === true };
  } catch {
    return null; // unreadable record = no record, so existing files get backed up
  }
}

function writeHelperRecord(helperDir, files, registered) {
  const record = { installedAt: new Date().toISOString(), registered, files };
  writeAtomic(join(helperDir, HELPER_RECORD), JSON.stringify(record, null, 2) + "\n");
}

/** The claude program on PATH. Only absolute folders: never one the current folder could plant. */
function findClaude() {
  const path = process.env.PATH ?? process.env.Path ?? "";
  const names = process.platform === "win32" ? ["claude.exe", "claude.cmd"] : ["claude"];
  for (const folder of path.split(delimiter)) {
    if (!folder || !isAbsolute(folder)) continue;
    for (const name of names) {
      const candidate = join(folder, name);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

/** Where `claude mcp` runs and which config folder it sees. */
function claudeContext({ config, project, targeted }) {
  const env = { ...process.env };
  if (targeted) {
    // Setting the variable moves Claude's settings file, so leave it unset for the normal folder.
    if (config === resolve(join(homedir(), ".claude"))) delete env.CLAUDE_CONFIG_DIR;
    else env.CLAUDE_CONFIG_DIR = config;
  }
  return { cwd: project ?? process.cwd(), env };
}

function runClaude(args, paths, cwd) {
  const claude = findClaude();
  if (!claude) return { missing: true, ok: false, output: "" };
  const options = { ...claudeContext(paths), ...(cwd ? { cwd } : {}), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 };
  try {
    if (!claude.toLowerCase().endsWith(".cmd")) return { ok: true, output: execFileSync(claude, args, options) };
    // A .cmd file only runs through the command shell, so refuse what it would reinterpret.
    if ([claude, ...args].some((arg) => /["%\r\n]/.test(arg))) return { ok: false, output: "unsafe characters in a path" };
    const command = [claude, ...args].map((arg) => `"${arg}"`).join(" ");
    const shell = process.env.ComSpec || "cmd.exe";
    const shellArgs = ["/d", "/s", "/c", `"${command}"`];
    return { ok: true, output: execFileSync(shell, shellArgs, { ...options, windowsVerbatimArguments: true }) };
  } catch (err) {
    return { ok: false, output: String(err.stderr || err.stdout || err.message).trim() };
  }
}

const scopeOf = (paths) => (paths.project ? "project" : "user");
const addArgs = (paths) =>
  ["mcp", "add", "--scope", scopeOf(paths), SERVER_NAME, "--", "node", join(paths.helperDir, "server.js")];
const removeArgs = (paths) => ["mcp", "remove", "--scope", scopeOf(paths), SERVER_NAME];

/** The command as the user would type it. */
function shown(args, paths) {
  const text = ["claude", ...args].map((arg) => (/[\s"'&()]/.test(arg) ? `"${arg}"` : arg)).join(" ");
  if (paths.project) return `${text}   (run it inside ${paths.project})`;
  return paths.targeted ? `${text}   (with CLAUDE_CONFIG_DIR set to ${paths.config})` : text;
}

/**
 * The rule the agent file follows: no copy is saved when the record names the file and
 * it still matches, or the record names it and it already is the new version.
 */
function isUsersCopy(recorded, current, nextHash) {
  if (current === null) return false;
  const currentHash = sha256(current);
  return recorded === undefined || (recorded !== currentHash && currentHash !== nextHash);
}

/** Every file under a folder. Links are listed, never followed. */
function filesUnder(dir) {
  if (!look(dir)?.isDirectory()) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

/** Returns true when the helper is registered. */
function installHelper(paths, source, dryRun, say, complain) {
  const { helperDir } = paths;
  const previous = readHelperRecord(helperDir);
  const recorded = previous?.files ?? {};
  // Files an older version installed and this one no longer has.
  const dropped = Object.keys(recorded).filter((name) => !source.some((entry) => entry.name === name));
  for (const name of [...source.map((entry) => entry.name), ...dropped]) refuseSymlink(join(helperDir, name));

  if (dryRun) {
    for (const { name, hash } of source) {
      if (isUsersCopy(recorded[name], readIfThere(join(helperDir, name)), hash)) {
        say(`Would save your copy of ${name} as a .bak file beside it.`);
      }
    }
    say(`Would copy the helper (${source.length} files) to ${helperDir}`);
    say(`Would register it: ${shown(addArgs(paths), paths)}`);
    return true;
  }

  ensureWritableDir(join(helperDir, "src"));
  const files = {};
  for (const { name, bytes, hash } of source) {
    const target = join(helperDir, name);
    const current = readIfThere(target);
    if (isUsersCopy(recorded[name], current, hash)) saveCopy(target, current, say);
    if (current === null || sha256(current) !== hash) writeAtomic(target, bytes);
    files[name] = hash;
  }
  for (const name of dropped) {
    const target = join(helperDir, name);
    const current = readIfThere(target);
    if (current === null) continue;
    if (sha256(current) === recorded[name]) rmSync(target);
    else {
      files[name] = recorded[name]; // stays recorded, so a later run still knows about it
      say(`Kept ${target}: it changed since we installed it, and this version no longer uses it.`);
    }
  }
  const wasRegistered = previous?.registered === true;
  writeHelperRecord(helperDir, files, wasRegistered);
  say(`Helper files are in ${helperDir}`);

  // An update removes our old registration first; a first install never removes anything.
  if (wasRegistered) runClaude(removeArgs(paths), paths);
  const added = runClaude(addArgs(paths), paths);
  writeHelperRecord(helperDir, files, added.ok);

  if (!added.ok) {
    const why = added.missing
      ? "the claude command was not found on your PATH"
      : added.output.split("\n")[0] || "claude mcp add failed";
    complain(`Error: the helper is installed but NOT registered: ${why}.`);
    if (/already exists/i.test(added.output)) {
      complain(
        `A server named ${SERVER_NAME} that we did not add is there. To replace it, first run: ` +
          shown(removeArgs(paths), paths),
      );
    }
    complain(`Register it with: ${shown(addArgs(paths), paths)}`);
    return false;
  }
  say(`Registered the helper with Claude Code as "${SERVER_NAME}" (${scopeOf(paths)} scope).`);
  if (paths.project) say("It is in the project's .mcp.json: Claude Code asks you once to accept it.");
  return true;
}

/** Returns false when a registration we made could not be removed. */
function uninstallHelper(paths, dryRun, say, complain) {
  const { helperDir, dataDir } = paths;
  const record = readHelperRecord(helperDir);
  if (!record) {
    if (look(helperDir)) say(`Left alone: ${helperDir} has no install record, so it may not be ours.`);
    return true;
  }
  // Sort the files first: only what the record names and still matches is removed.
  const ours = [];
  const changed = {};
  for (const [name, hash] of Object.entries(record.files)) {
    const target = join(helperDir, name);
    refuseSymlink(target);
    const current = readIfThere(target);
    if (current === null) continue;
    if (sha256(current) === hash) ours.push(target);
    else changed[name] = hash;
  }
  const named = new Set([HELPER_RECORD, ...Object.keys(record.files)].map((name) => join(helperDir, name)));
  const sayKept = (verb) => {
    for (const name of Object.keys(changed)) {
      say(`${verb} ${join(helperDir, name)}: it changed since we installed it.`);
    }
    for (const path of filesUnder(helperDir)) {
      if (!named.has(path)) say(`${verb} ${path}: it is not in our install record.`);
    }
  };

  if (dryRun) {
    if (record.registered) say(`Would remove the registration: ${shown(removeArgs(paths), paths)}`);
    say(`Would remove the helper files we installed in ${helperDir}`);
    sayKept("Would keep");
    return true;
  }

  let unregistered = true;
  if (record.registered) {
    const removed = runClaude(removeArgs(paths), paths);
    unregistered = removed.ok || /no (\S+ )?mcp server|not found/i.test(removed.output);
    if (unregistered) say(`Removed the helper's registration (${scopeOf(paths)} scope).`);
    else complain(`Error: could not remove the helper's registration. Run: ${shown(removeArgs(paths), paths)}`);
  }

  for (const target of ours) rmSync(target);
  sayKept("Kept");
  // Like the agent file, a changed file stays recorded. The record also stays while the
  // registration is still there, so a later run can finish.
  if (unregistered && !Object.keys(changed).length) rmSync(join(helperDir, HELPER_RECORD));
  else writeHelperRecord(helperDir, changed, !unregistered);
  for (const folder of [join(helperDir, "src"), helperDir]) {
    try {
      rmdirSync(folder);
    } catch {
      /* not empty: something of yours is in it */
    }
  }
  say(`Removed the helper files we installed from ${helperDir}`);
  const history = ["journal", "jobs"].map((name) => join(dataDir, name)).filter((path) => look(path));
  if (history.length) say(`Your undo history stays: ${history.join(" and ")}`);
  // An empty folder of ours goes too; rmdir never removes anything with a file in it.
  for (const folder of [dirname(helperDir), dataDir]) {
    if (look(folder)?.isSymbolicLink()) continue;
    try {
      rmdirSync(folder);
    } catch {
      /* not empty, or not there */
    }
  }
  return unregistered;
}

// ---- the older install ------------------------------------------------------

const oldRemoveArgs = (paths) => ["mcp", "remove", "--scope", scopeOf(paths), OLD_SERVER_NAME];
const NO_SUCH_SERVER = /No MCP server named/i;
const firstLine = (text) => String(text).split("\n")[0];

/**
 * Test-only: VLADZ_TEST_FAULT names a step to fail on purpose ("move:<file name>",
 * "back:<file name>" or "staging"). Unset in every real run, where this does nothing.
 */
function testFault(kind, path) {
  const wanted = process.env.VLADZ_TEST_FAULT;
  if (!wanted) return;
  if (wanted.split(",").some((one) => one === kind || one === `${kind}:${basename(path)}`)) throw new Error(`${kind} failed on purpose`);
}

/** The same file, spelled the same way or not (case does not matter on Windows and macOS). */
function sameFile(a, b) {
  const [x, y] = [resolve(a), resolve(b)];
  return process.platform === "win32" || process.platform === "darwin" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * Asks what the "vlad" server is now. Answers { state }: "ours" (it runs the old helper,
 * in this scope), "gone", "theirs" (it runs something else, or is in another scope) or
 * "failed" (we could not tell). Changes nothing.
 */
function checkOldRegistration(paths, mustExist) {
  const server = join(paths.old.helperDir, "server.js");
  const runsOld = (command, args) =>
    command === "node" && Array.isArray(args) && args.length === 1 && typeof args[0] === "string" && sameFile(args[0], server);
  if (paths.project) {
    // `claude mcp get` would show the user's own server of that name, so read the file.
    const file = join(paths.project, ".mcp.json");
    const stat = look(file);
    if (!stat) return { state: "gone" };
    if (!stat.isFile()) return { state: "failed" };
    let entry;
    try {
      entry = JSON.parse(readFileSync(file, "utf8")).mcpServers?.[OLD_SERVER_NAME];
    } catch {
      return { state: "failed" };
    }
    if (entry === undefined) return { state: "gone" };
    if (!runsOld(entry?.command, entry?.args)) return { state: "theirs" };
    return { state: findClaude() ? "ours" : "failed" };
  }
  // Run in the old install's own folder: it holds no .mcp.json, so only the user's list answers.
  const got = runClaude(["mcp", "get", OLD_SERVER_NAME], paths, paths.old.base);
  if (got.missing) return { state: mustExist ? "failed" : "gone" };
  if (!got.ok) return { state: NO_SUCH_SERVER.test(got.output) ? "gone" : "failed" };
  const field = (name) => new RegExp(`^[ \\t]*${name}:[ \\t]*(.*?)[ \\t]*$`, "m").exec(got.output)?.[1];
  const [scope, command, args] = [field("Scope"), field("Command"), field("Args")];
  if (scope === undefined || command === undefined) return { state: "failed" };
  if (!/^User config/i.test(scope)) return { state: "theirs" };
  return { state: runsOld(command, args === undefined ? [] : [args]) ? "ours" : "theirs" };
}

/**
 * Removes the older install (named "vlad"), found by its records only. Two phases: the first
 * looks at everything and changes nothing; the second acts. Returns false when it stopped.
 */
function cleanUpOld(paths, dryRun, say, complain) {
  const { old } = paths;
  const server = OLD_SERVER_NAME;

  // ---- phase 1: look, change nothing ----
  for (const path of [old.file, old.record, old.base, old.helperDir, join(old.helperDir, "src"), join(old.helperDir, HELPER_RECORD)]) {
    refuseSymlink(path);
  }
  const agentBytes = readIfThere(old.file);
  const agentRecord = readRecord(old.record);
  const helperRecord = readHelperRecord(old.helperDir);
  const recorded = helperRecord ? Object.entries(helperRecord.files) : [];
  for (const [name] of recorded) refuseSymlink(join(old.helperDir, name));
  const ours = [];
  const kept = {};
  for (const [name, hash] of recorded) {
    const target = join(old.helperDir, name);
    const current = readIfThere(target);
    if (current === null) continue;
    if (sha256(current) === hash) ours.push(target);
    else kept[name] = hash;
  }
  const named = new Set([HELPER_RECORD, ...recorded.map(([name]) => name)].map((name) => join(old.helperDir, name)));
  const unrecorded = helperRecord ? filesUnder(old.helperDir).filter((path) => !named.has(path)) : [];

  let registration = { state: "none" };
  if (helperRecord) {
    registration = checkOldRegistration(paths, helperRecord.registered);
    if (registration.state === "failed") {
      complain(`Error: could not check or remove the old "${server}" registration, so nothing was changed and ${NAME} was not installed.`);
      complain(`Remove it with: ${shown(oldRemoveArgs(paths), paths)}`);
      return false;
    }
  }
  const leaveHelper = registration.state === "theirs";

  const dataKinds = ["journal", "jobs", "back-office"].filter((name) => look(join(old.dataDir, name)));
  const oldPermission = join(old.dataDir, "permission.json");
  const newPermission = join(paths.dataDir, "permission.json");
  // A level named with --permission wins over the older install's.
  const carryPermission =
    !paths.permission &&
    !sameFile(old.dataDir, paths.dataDir) &&
    look(oldPermission)?.isFile() === true &&
    !look(newPermission) &&
    !look(old.dataDir)?.isSymbolicLink() &&
    !look(paths.dataDir)?.isSymbolicLink();
  const userRecord = join(paths.userConfig, "agents", OLD_RECORD_FILE);
  const userHasOld = Boolean(paths.project) && look(userRecord)?.isFile() === true;

  // The full list of actions. `would` is the dry-run line; `done` is said after it ran.
  const actions = [];
  const act = (label, would, run, done, entry = null) => actions.push({ label, would, run, done, entry });
  const note = (would, done = would) => act(null, would, () => {}, done);
  // Part of the undoable removal in phase 2; only its dry-run line is kept here.
  const plan = (would) => actions.push({ would, txn: true });

  if (agentBytes !== null && !agentRecord) note(`Left alone: ${old.file} has no install record, so it is yours.`);
  if (!helperRecord && look(old.helperDir)) note(`Left alone: ${old.helperDir} has no install record, so it may not be ours.`);

  if (registration.state === "ours") {
    plan(`Would remove the old registration: ${shown(oldRemoveArgs(paths), paths)}`);
  } else if (registration.state === "gone") {
    note(`The old "${server}" registration was already gone.`);
  } else if (leaveHelper) {
    note(`Left alone: the "${server}" server registered now runs something else, so it is not the old install's.`);
    note(`Left alone: the old helper files in ${old.helperDir}, which that server may run.`);
  }

  if (helperRecord && !leaveHelper) {
    for (const target of ours) plan(`Would remove the old helper file ${target}`);
    for (const name of Object.keys(kept)) {
      const target = join(old.helperDir, name);
      note(`Would keep ${target}: it changed since we installed it.`, `Kept ${target}: it changed since we installed it.`);
    }
    for (const path of unrecorded) {
      note(`Would keep ${path}: it is not in our install record.`, `Kept ${path}: it is not in our install record.`);
    }
  }

  // The old agent file; its record goes later, with the other records.
  if (agentBytes !== null && agentRecord) {
    if (agentRecord.sha256 !== sha256(agentBytes)) plan(`Would rename your edited ${OLD_AGENT_FILE} to ${backupPath(old.file)}`);
    else plan(`Would remove the old ${OLD_AGENT_FILE} and its install record.`);
  } else if (agentBytes === null && agentRecord) {
    plan(`Would remove the leftover install record: ${old.record}`);
  }
  if (helperRecord && !leaveHelper && ours.length) {
    note(`Would remove the old helper files from ${old.helperDir}`, `Removed the old helper files from ${old.helperDir}`);
  }

  if (carryPermission) {
    act(
      "carrying over your permission level",
      `Would copy your permission level from ${oldPermission}`,
      () => {
        mkdirSync(paths.dataDir, { recursive: true });
        copyFileSync(oldPermission, newPermission, constants.COPYFILE_EXCL);
      },
      "Your permission level was carried over.",
      "carried over your permission level",
    );
  }
  if (process.env.VLAD_DATA_DIR) note(`VLAD_DATA_DIR is set, but ${NAME} now reads VLADZ_DATA_DIR.`);
  if (dataKinds.length) {
    note(`Your old job history is kept at ${old.dataDir}`);
    note(`An old job's commits stay on its ${server}/<id> branch. One you already merged is undone with git revert <commit> on your own branch. One that was never merged can stay or be deleted with git branch -d ${server}/<id>.`);
    note(`Files an unfinished old job saved are kept in ${join(old.dataDir, "jobs")}`);
  }
  if (userHasOld) {
    note(`An older ${server} is also installed for your user; run the installer without --project to replace it.`);
  }

  // ---- phase 2: act ----
  if (dryRun) {
    for (const action of actions) if (action.would) say(action.would);
    return true;
  }
  const completed = []; // one entry per thing that really happened and stays done
  const stop = (error, left) => {
    complain(`Error: stopped while removing the old ${server} install: ${error}`);
    complain(`Done: ${completed.length ? completed.join("; ") : "nothing"}.`);
    complain(`Left: ${left.length ? left.join("; ") : "nothing more"}.`);
    complain(`Run the installer again to finish the job. ${NAME} was not installed.`);
    return false;
  };

  // Step 1: move every old file aside, so a stop can put them all back.
  const staging = join(old.base, `.removing-${Date.now()}-${process.pid}`);
  const moves = [];
  if (helperRecord && !leaveHelper) {
    for (const target of ours) {
      moves.push({ from: target, to: join(staging, "helper", relative(old.helperDir, target)), entry: `removed ${target}`, said: null });
    }
  }
  if (agentBytes !== null && agentRecord) {
    if (agentRecord.sha256 !== sha256(agentBytes)) {
      const backup = backupPath(old.file);
      moves.push({
        from: old.file,
        to: backup,
        entry: `renamed your edited ${OLD_AGENT_FILE} to ${backup}`,
        said: `Your edited ${OLD_AGENT_FILE} was kept. It is here: ${backup}`,
      });
    } else {
      moves.push({
        from: old.file,
        to: join(staging, "agent", OLD_AGENT_FILE),
        entry: `removed ${old.file}`,
        said: `Removed the old ${OLD_AGENT_FILE}: ${old.file}`,
      });
    }
  }
  const createdBase = moves.length > 0 && !look(old.base);
  const moved = [];
  // Puts every moved file back, last first. Returns what could not be put back.
  const putBack = () => {
    const stuck = [];
    for (const move of moved.reverse()) {
      try {
        testFault("back", move.from);
        renameSync(move.to, move.from);
      } catch {
        stuck.push(move);
      }
    }
    if (!stuck.length) {
      try {
        rmSync(staging, { recursive: true, force: true }); // only empty folders are left in it
        if (createdBase) rmdirSync(old.base);
      } catch {
        /* an empty folder we could not remove is harmless */
      }
    }
    return stuck;
  };
  const abort = (reason, hint) => {
    const stuck = putBack();
    if (stuck.length) {
      complain(`Error: ${reason}, and some old files could not be put back, so the old install is only partly in place.`);
      for (const move of stuck) complain(`Not put back: ${move.to} belongs at ${move.from}`);
      complain(`Move them back by hand. ${NAME} was not installed.`);
    } else {
      complain(`Error: ${reason}, so nothing was changed and ${NAME} was not installed.`);
    }
    if (hint) complain(hint);
    return false;
  };
  for (const move of moves) {
    try {
      mkdirSync(dirname(move.to), { recursive: true });
      testFault("move", move.from);
      renameSync(move.from, move.to);
      moved.push(move);
    } catch (err) {
      return abort(`could not move ${move.from} aside (${firstLine(err.message)})`);
    }
  }

  // Step 2: only now remove the registration. If that fails, everything goes back.
  if (registration.state === "ours") {
    const removed = runClaude(oldRemoveArgs(paths), paths);
    if (!(removed.ok || NO_SUCH_SERVER.test(removed.output))) {
      return abort(`could not remove the old "${server}" registration`, `Remove it with: ${shown(oldRemoveArgs(paths), paths)}`);
    }
    completed.push(`removed the old "${server}" registration (${scopeOf(paths)} scope)`);
    say(`Removed the old "${server}" registration (${scopeOf(paths)} scope).`);
  }
  for (const move of moves) {
    completed.push(move.entry);
    if (move.said) say(move.said);
  }

  // Step 3: the registration is gone. Delete the moved files, then the records.
  if (moves.length) {
    try {
      testFault("staging", staging);
      rmSync(staging, { recursive: true, force: true });
    } catch {
      say(`The old files are removed, but the folder they were moved into could not be deleted. It is safe to delete: ${staging}`);
    }
  }
  const steps = [];
  if (agentRecord) {
    steps.push({ label: "the old install record", run: () => rmSync(old.record, { force: true }), entry: `removed ${old.record}` });
  }
  if (helperRecord && !leaveHelper) {
    const record = join(old.helperDir, HELPER_RECORD);
    steps.push({
      label: "the old helper install record",
      run: () => {
        if (Object.keys(kept).length) writeHelperRecord(old.helperDir, kept, false);
        else rmSync(record, { force: true });
      },
      entry: Object.keys(kept).length ? `updated ${record}` : `removed ${record}`,
    });
  }
  steps.push({
    label: "the empty folders",
    run: () => {
      for (const folder of [join(old.helperDir, "src"), old.helperDir, old.base]) {
        try {
          rmdirSync(folder);
        } catch {
          /* not empty, or not there */
        }
      }
    },
    entry: null,
  });
  for (const action of actions) {
    if (!action.txn) steps.push({ label: action.label, run: action.run, entry: action.entry, said: action.done });
  }
  for (const [index, step] of steps.entries()) {
    try {
      step.run();
    } catch (err) {
      return stop(firstLine(err.message), steps.slice(index).map((entry) => entry.label).filter(Boolean));
    }
    if (step.entry) completed.push(step.entry);
    if (step.said) say(step.said);
  }
  return true;
}

// ---- both -------------------------------------------------------------------

function sayHowToStart(paths, say) {
  const where = paths.project ? ` in ${paths.project}` : "";
  const folder = paths.project ?? "your project's folder";
  say(`Start a new Claude Code session${where} first. Then there are two ways to reach ${NAME}:`);
  say(
    `  1. Inside any session, type @ and pick ${HANDLE} (or type @agent-${HANDLE}). ` +
      `Your session's assistant passes your words to ${NAME} and relays its answer.`,
  );
  say(
    `  2. Talk to ${NAME} directly: in ${folder} start a window with \`claude --agent ${HANDLE}\`. ` +
      `Then ${NAME} is the one answering. That window has only ${NAME}'s own tools, ` +
      "so use your normal window for other work.",
  );
}

/**
 * Writes the level named with --permission into the person's data folder. Only then:
 * without the option the file is never touched. The folder is per user, so the level
 * counts for every project that uses it.
 */
function setPermission(paths, level, dryRun, say) {
  const file = join(paths.dataDir, "permission.json");
  if (dryRun) {
    say(`Would set the permission level to ${level} in ${file}`);
    return;
  }
  refuseSymlink(paths.dataDir);
  refuseSymlink(file);
  const stat = look(file);
  if (stat && !stat.isFile()) throw new Refusal(`${file} exists but is not a regular file`);
  ensureWritableDir(paths.dataDir);
  writeAtomic(file, `${JSON.stringify({ permissionLevel: level })}\n`);
  say(`Permission level set to ${level} in ${file}, for every project of yours, from your next session.`);
  if (level === "notice" || level === "auto") {
    say("At notice and auto the helper asks nothing; Claude Code's own tool prompt is the only check left.");
  }
}

function install(paths, dryRun, say, complain) {
  if (Number(process.versions.node.split(".")[0]) < 22) throw new Refusal(`${NAME} needs Node 22 or newer`);
  // Read everything first: an incomplete copy of the repo, or a CLAUDE.md the block cannot go
  // into, changes nothing.
  const routed = Boolean(paths.project) && !paths.noRouting;
  const agent = readSource(routed);
  const helper = readHelperSource();
  const routing = paths.project ? planRouting(paths, routed ? "add" : "remove") : null;
  if (!cleanUpOld(paths, dryRun, say, complain)) return false;
  installAgent(paths, agent, dryRun, say);
  const registered = installHelper(paths, helper, dryRun, say, complain);
  if (registered && paths.permission) setPermission(paths, paths.permission, dryRun, say);
  if (routing) {
    applyRouting(routing, dryRun, say);
    if (!routed) say(`Left out the routing block (--no-routing): ${NAME} is reached by name only.`);
  }
  if (dryRun) say("Dry run: nothing was written.");
  else if (registered) sayHowToStart(paths, say);
  return registered;
}

function uninstall(paths, dryRun, say, complain) {
  // Refuses first, changing nothing, if CLAUDE.md is a link or its markers are broken.
  const routing = paths.project ? planRouting(paths, "remove") : null;
  uninstallAgent(paths, dryRun, say); // refuses first if vladz.md is not safe to remove
  if (routing) applyRouting(routing, dryRun, say); // before the helper, so its folder can go when empty
  const clean = uninstallHelper(paths, dryRun, say, complain);
  if (dryRun) say("Dry run: nothing was written.");
  return clean;
}

function main(argv) {
  const say = (line) => console.log(line);
  try {
    const opts = parseArgs(argv);
    if (opts.help) {
      say(USAGE);
      return 0;
    }
    const paths = { ...locate(opts), permission: opts.permission, noRouting: opts.noRouting };
    const complain = (line) => console.error(line);
    return (opts.uninstall ? uninstall : install)(paths, opts.dryRun, say, complain) ? 0 : 1;
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`Error: ${err.message} (see --help)`);
      return 2;
    }
    // Always one line, also for file system errors we did not anticipate.
    console.error(`Error: ${String(err.message).split("\n")[0]}`);
    return 1;
  }
}

// Importing this file (for shippedFiles) must never install anything.
function isRunDirectly() {
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isRunDirectly()) process.exitCode = main(process.argv.slice(2));
