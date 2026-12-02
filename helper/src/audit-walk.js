// Looks through a repo folder without ever leaving it: lists what is there, and
// reads single files on request. Links and junctions are never followed.

import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { firstLink } from "./link-walk.js";
import { isUnsafePathText } from "./path-text.js";

export const FILE_CAP = 5000;
export const MAX_FILE_BYTES = 512 * 1024;
// The install record lists every installed file, so it may be larger than a source file.
const MAX_RECORD_BYTES = 16 * 1024 * 1024;
const RECORD = ".claude/framework-installed.json";
// The only env files that are ever opened. Any other ".env..." name stays shut.
export const ENV_EXAMPLES = [".env.example", ".env.sample", ".env.template", ".env.local.example"];

const isShutName = (name) => name.toLowerCase().startsWith(".env") && !ENV_EXAMPLES.includes(name);

const SKIP_ANYWHERE = new Set(["node_modules", ".git", ".next", "dist", "build", "coverage", "out", ".vercel", ".turbo", ".cache"]);
const SKIP_AT_TOP = new Set([".claude", "_mc", ".mc"]);

// Tests and their sample data show what is tried out, not what the product does.
const TEST_FOLDERS = new Set(["test", "tests", "__tests__", "fixtures", "e2e", "cypress", "playwright"]);
const TEST_FILE = /\.(test|spec)\./i;

function isTestFile(rel) {
  const parts = rel.split("/");
  const name = parts.pop();
  return TEST_FILE.test(name) || parts.some((part) => TEST_FOLDERS.has(part.toLowerCase()));
}

const WINDOWS = process.platform === "win32";
const fold = (value) => (WINDOWS ? value.toLowerCase() : value);
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// On Windows only a plain drive path will do. The text rule shared with every
// other tool (safe-path.js) refuses network and device forms first.
const DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const BAD_FORM = "repo must be a full local folder path; network and device paths are not allowed";
const OUTSIDE =
  "repo must be the session folder or a folder inside it; to check another folder, start a session there";
const THROUGH_LINK = "the folder is reached through a link; name the real folder";

/**
 * The real folder to audit, or {problem} saying why the input is not usable. It
 * must be the session folder or a folder inside it, reached without any link.
 */
export function openRepo(input, sessionDir = process.cwd()) {
  // These two checks look only at the text, before the file system is touched.
  if (typeof input !== "string" || !input) return { problem: "repo must be a string holding a folder path" };
  if (isUnsafePathText(input, sessionDir) || !(WINDOWS ? DRIVE_PATH.test(input) : path.isAbsolute(input))) {
    return { problem: BAD_FORM };
  }
  try {
    const session = realpathSync.native(path.resolve(sessionDir));
    // Still only text: nothing outside the session folder is ever looked at.
    const wanted = path.resolve(input);
    const rest = path.relative(fold(session), fold(wanted));
    if (rest === ".." || rest.startsWith(`..${path.sep}`) || path.isAbsolute(rest)) return { problem: OUTSIDE };

    // Down from the session folder one step at a time, so no link is passed through.
    const found = firstLink(session, wanted, { exact: true });
    if (found === "outside") return { problem: OUTSIDE };
    if (found) return { problem: THROUGH_LINK };
    const current = path.join(session, path.relative(session, wanted));
    if (!statSync(current).isDirectory()) return { problem: "repo is not a folder" };
    return { root: realpathSync.native(current) };
  } catch {
    return { problem: "repo folder not found or cannot be opened" };
  }
}

function lstatOrNull(target) {
  try {
    return lstatSync(target);
  } catch {
    return null;
  }
}

function realOrNull(target) {
  try {
    return realpathSync.native(target);
  } catch {
    return null;
  }
}

const joined = (root, rel) => path.join(root, ...rel.split("/"));

/** True when the folder is really where its name says it is, not a way to somewhere else. */
function isOwnFolder(root, rel) {
  const real = realOrNull(joined(root, rel));
  return real !== null && fold(real) === fold(joined(root, rel));
}

function isInsideRoot(root, target) {
  const real = realOrNull(target);
  if (real === null) return false;
  const rest = path.relative(fold(root), fold(real));
  return rest !== "" && rest !== ".." && !rest.startsWith(`..${path.sep}`) && !path.isAbsolute(rest);
}

/** Whether the name asked for, or the name on disk, is an env file that stays shut. */
function isShut(target) {
  const real = realOrNull(target);
  return isShutName(path.basename(target)) || (real !== null && isShutName(path.basename(real)));
}

/** The text of a regular file inside the root, or null. */
function textInside(root, rel, maxBytes) {
  const target = joined(root, rel);
  const stat = lstatOrNull(target);
  if (!stat?.isFile() || stat.size > maxBytes || !isInsideRoot(root, target) || isShut(target)) return null;
  try {
    return readFileSync(target, "utf8").replace(/^﻿/, "");
  } catch {
    return null;
  }
}

/**
 * Which files the install record marks as not written by the project's owner.
 * Returns {state: "used" | "absent" | "unreadable", owned: Set of folded paths}.
 */
export function readInstallRecord(root) {
  const none = (state) => ({ state, owned: new Set() });
  const folder = lstatOrNull(joined(root, ".claude"));
  if (!folder) return none("absent");
  if (!folder.isDirectory() || !isOwnFolder(root, ".claude")) return none("unreadable");
  if (!lstatOrNull(joined(root, RECORD))) return none("absent");
  let assets;
  try {
    assets = JSON.parse(textInside(root, RECORD, MAX_RECORD_BYTES)).assets;
  } catch {
    return none("unreadable");
  }
  if (!Array.isArray(assets)) return none("unreadable");
  const owned = new Set(
    assets
      .filter((asset) => (asset?.owner === "framework" || asset?.owner === "generated") && typeof asset.dest === "string")
      .map((asset) => fold(asset.dest.replace(/^\.\//, ""))),
  );
  return { state: "used", owned };
}

/**
 * List the repo. Returns {files, dirs, counts}; paths are relative with "/", in a
 * fixed order. Nothing is read here.
 */
export function listRepo(root, record) {
  const files = [];
  const dirs = new Set();
  const counts = { files_skipped_framework: 0, files_skipped_tests: 0, dirs_skipped: 0, links_skipped: 0 };
  // `theirs` marks a folder whose files are only counted.
  const stack = [{ rel: "", theirs: false }];

  while (stack.length) {
    const { rel, theirs } = stack.pop();
    let names;
    try {
      names = readdirSync(rel ? joined(root, rel) : root).sort(byName);
    } catch {
      counts.dirs_skipped++;
      continue;
    }
    const children = [];
    for (const name of names) {
      const childRel = rel ? `${rel}/${name}` : name;
      const stat = lstatOrNull(joined(root, childRel));
      if (!stat) continue;
      if (stat.isSymbolicLink()) {
        counts.links_skipped++;
      } else if (stat.isDirectory()) {
        const folded = fold(name);
        // A folder named like an env file is treated like one: never opened.
        if (SKIP_ANYWHERE.has(folded) || (!rel && SKIP_AT_TOP.has(folded)) || folded.startsWith(".env")) {
          counts.dirs_skipped++;
        } else if (!isOwnFolder(root, childRel)) {
          counts.links_skipped++;
        } else {
          const runtime = !rel && folded === "runtime" && record.state === "used";
          if (!theirs && !runtime) dirs.add(childRel);
          children.push({ rel: childRel, theirs: theirs || runtime });
        }
      } else if (stat.isFile()) {
        if (theirs || record.owned.has(fold(childRel))) counts.files_skipped_framework++;
        else if (isTestFile(childRel)) counts.files_skipped_tests++;
        else if (!isShutName(name)) files.push(childRel);
      }
    }
    // Last in, first out: push backwards so folders are visited in name order.
    stack.push(...children.reverse());
  }
  files.sort(byName);
  return { files, dirs, counts };
}

/** Reads files one at a time, within the file cap and the size limit. */
export function createReader(root, cap = FILE_CAP) {
  const counts = { files_scanned: 0, files_skipped_large: 0, cap, cap_hit: false };
  function read(rel) {
    const target = joined(root, rel);
    const stat = lstatOrNull(target);
    if (!stat?.isFile() || !isInsideRoot(root, target) || isShut(target)) return null;
    if (stat.size > MAX_FILE_BYTES) {
      counts.files_skipped_large++;
      return null;
    }
    if (counts.files_scanned >= cap) {
      counts.cap_hit = true;
      return null;
    }
    const content = textInside(root, rel, MAX_FILE_BYTES);
    if (content !== null) counts.files_scanned++;
    return content;
  }
  return { read, counts };
}
