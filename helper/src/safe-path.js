// The one gate every file path goes through, when a job is planned and again
// right before each write.

import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { isUnsafePathText } from "./path-text.js";
import { Refusal } from "./refusal.js";

const WINDOWS = process.platform === "win32";
const FORBIDDEN = new Set([".git", ".claude", ".mcp.json", ".claude.json", ".husky"]);
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;
const SHORT_NAME = /^[^.]{1,8}~[0-9]+(\.[^.]{0,3})?$/;

export const fold = (value) => value.normalize("NFC").toLowerCase();

const BAD_FORM = "network and device paths are not allowed";

/** Throws a Refusal for such text. `what` names the value, e.g. "repo". */
export function requireSafePathText(input, what, base) {
  if (isUnsafePathText(input, base)) {
    throw new Refusal(`refused ${what}: ${BAD_FORM}, and so is any text with a NUL character`);
  }
}

/** True when `child` is `parent` or inside it, ignoring letter case. */
export function isInside(child, parent) {
  const rest = path.relative(fold(path.resolve(parent)), fold(path.resolve(child)));
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${path.sep}`) && !path.isAbsolute(rest));
}

export function lstatOrNull(target) {
  try {
    return lstatSync(target);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    throw err;
  }
}

/** The real path of something that may not exist yet. */
export function realish(target) {
  const resolved = path.resolve(target);
  try {
    return realpathSync.native(resolved);
  } catch {
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(realish(parent), path.basename(resolved));
  }
}

function checkSegment(segment, refuse) {
  if (segment === "" || segment === "." || segment === "..") refuse('empty, "." and ".." parts are not allowed');
  // Control and invisible characters can disguise a name.
  if (/[\p{Cc}\p{Cf}]/u.test(segment)) refuse("it has control or invisible characters");
  if (FORBIDDEN.has(fold(segment))) refuse(`"${segment}" is off limits`);
  if (WINDOWS) {
    if (/[. ]$/.test(segment)) refuse("a part ends with a dot or a space");
    if (segment.includes(":")) refuse('":" is not allowed');
    if (/[<>"|?*]/.test(segment)) refuse("it has a character Windows does not allow");
    if (SHORT_NAME.test(segment)) refuse("it looks like a Windows short name");
    if (WINDOWS_DEVICE.test(segment)) refuse("it is a Windows device name");
  }
}

/**
 * Check a repo-relative path. Returns {rel, abs}: `rel` uses "/" and the letter
 * case already on disk. Throws a Refusal for anything else.
 *
 * @param {string} repoTop the repo's top folder
 * @param {string} input
 * @param {{offLimits?: string[]}} [opts] folders that may never be written
 */
export function safePath(repoTop, input, { offLimits = [] } = {}) {
  if (typeof input !== "string" || !input) throw new Refusal("refused path: it must be a non-empty string");
  const refuse = (why) => {
    throw new Refusal(`refused path ${JSON.stringify(input)}: ${why}`);
  };
  if (isUnsafePathText(input, repoTop)) refuse(BAD_FORM);
  if (path.isAbsolute(input) || path.win32.isAbsolute(input) || /^[A-Za-z]:/.test(input)) {
    refuse("it must be relative to the repo");
  }
  if (!WINDOWS && input.includes("\\")) refuse('use "/" between folders');
  const segments = (WINDOWS ? input.replaceAll("\\", "/") : input).split("/");
  for (const segment of segments) checkSegment(segment, refuse);

  const root = realpathSync.native(repoTop);
  const wanted = path.resolve(root, ...segments);
  if (!isInside(wanted, root) || fold(wanted) === fold(root)) refuse("it leaves the repo");

  // Walk what already exists: no links, no other repos, nothing odd.
  let current = root;
  let existing = 0;
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]);
    const stat = lstatOrNull(current);
    if (!stat) break;
    if (stat.isSymbolicLink()) refuse("there is a symlink or junction on the way");
    const last = i === segments.length - 1;
    if (!last && !stat.isDirectory()) refuse("a parent of it is a file");
    if (!last && lstatOrNull(path.join(current, ".git"))) refuse("it is inside another repository");
    if (last && !stat.isFile()) refuse("it is not a regular file");
    existing = i + 1;
  }

  // The real path of the existing part must be the same place we asked for.
  let onDisk = [];
  if (existing) {
    const real = realpathSync.native(path.join(root, ...segments.slice(0, existing)));
    if (!isInside(real, root)) refuse("its real location is outside the repo");
    onDisk = path.relative(root, real).split(path.sep);
    if (fold(onDisk.join("/")) !== fold(segments.slice(0, existing).join("/"))) {
      refuse("it is another name for a different path");
    }
    for (const segment of onDisk) checkSegment(segment, refuse);
  }

  const parts = [...onDisk, ...segments.slice(existing)];
  const abs = path.join(root, ...parts);
  if (offLimits.some((folder) => folder && isInside(abs, realish(folder)))) {
    refuse("it is inside a folder that is off limits");
  }
  return { rel: parts.join("/"), abs };
}
