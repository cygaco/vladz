// How much the user lets the helper do on its own.
//
// The user can pick: auto, notice, confirm (the default) or read_only.
//   read_only     no job can be started.
//   confirm       the helper asks the user directly before a job, when the
//                 client can show the question.
//   notice, auto  the helper asks nothing; the only check is the client's own
//                 tool prompt, which "always allow" or auto mode skips.
// The helper reads the level when it starts. During a session the level can only
// get stricter: a change that asks less counts from the next start.
// "never" is not a level anyone can pick: it names things that are not allowed
// at all. Someone who writes it most likely means read_only, so we say so.

import { readFileSync } from "node:fs";

export const PERMISSION_LEVELS = Object.freeze(["auto", "notice", "confirm", "read_only"]);
export const CEILING_LEVEL = "never";
export const DEFAULT_PERMISSION_LEVEL = "confirm";
export const READ_ONLY_LEVEL = "read_only";

export function isValidPermissionLevel(level) {
  return PERMISSION_LEVELS.includes(level);
}

export function isCeilingLevel(level) {
  return level === CEILING_LEVEL;
}

export function isJobPermitted(level) {
  return level !== READ_ONLY_LEVEL;
}

// How much each level holds back: read_only most, then confirm; notice and auto
// ask nothing alike.
const HOLDS_BACK = Object.freeze({ auto: 0, notice: 0, confirm: 1, read_only: 2 });

/** The level that holds back more; on a tie, `now`. */
export function stricterLevel(atStart, now) {
  return HOLDS_BACK[atStart] > HOLDS_BACK[now] ? atStart : now;
}

/**
 * Read a permission file: {"permissionLevel": "..."}. With no path, the default
 * applies. An unreadable file or a bad value throws; it is never guessed at.
 */
export function loadPermissionConfig(configPath) {
  if (!configPath) return { permissionLevel: DEFAULT_PERMISSION_LEVEL };

  let parsed;
  try {
    // Some Windows editors put a byte order mark first.
    parsed = JSON.parse(readFileSync(configPath, "utf8").replace(/^﻿/, ""));
  } catch (err) {
    throw new Error(`permission config: cannot read "${configPath}" as JSON: ${err.message}`);
  }

  const level = parsed?.permissionLevel;
  if (isCeilingLevel(level)) {
    throw new Error(
      `permission config: "${CEILING_LEVEL}" is not a level you can pick. To stop all jobs use ` +
        `"${READ_ONLY_LEVEL}". Levels: ${PERMISSION_LEVELS.join(" | ")}`,
    );
  }
  if (!isValidPermissionLevel(level)) {
    throw new Error(`permission config: permissionLevel must be one of ${PERMISSION_LEVELS.join(" | ")}`);
  }
  return { permissionLevel: level };
}
