// Walks down from a folder we trust to a folder someone asked for, one name at a
// time, looking only at the names (lstat). It stops at the first link or
// junction, before anything has followed it. The audit and the job tools share it.

import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

const fold = (value) => (process.platform === "win32" ? value.toLowerCase() : value);

/**
 * @param {string} start a real folder we trust
 * @param {string} wanted an absolute path that should be `start` or inside it
 * @param {{exact?: boolean}} [opts] `exact` also refuses a name that is not spelled
 *   as it is on disk (another letter case, a short name)
 * @returns {null | "link" | "outside"} null when no link is on the way. The walk
 *   ends quietly at the first name that does not exist.
 */
export function firstLink(start, wanted, { exact = false } = {}) {
  const rest = path.relative(start, wanted);
  if (rest === ".." || rest.startsWith(`..${path.sep}`) || path.isAbsolute(rest)) return "outside";
  let current = start;
  for (const part of rest.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (err) {
      if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
      throw err;
    }
    if (stat.isSymbolicLink()) return "link";
    if (exact && fold(realpathSync.native(current)) !== fold(current)) return "link";
  }
  return null;
}
