// The one rule for any path that arrives in a tool call. It looks at the text
// only and imports nothing but node:path (which reads nothing), so it can run
// before anything touches the file system or git: merely looking at a network
// or device path on Windows can open a connection to another machine.

import path from "node:path";

// Windows device names, with or without an extension, in any case. The
// superscript digits are devices too.
const DEVICE = /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$)(?:[ ]*\..*|[ .]*)$/i;
const LOCAL_DRIVE_PATH = /^[A-Za-z]:\\/;

/**
 * True when the text is not allowed as a path. Everywhere: a NUL character.
 * On Windows the rule is an allow-list: after resolving against `base` (the
 * folder relative paths mean) and turning "/" into "\", the path must be a
 * local drive-letter path (X:\...) with no device name as any part. Judged on
 * the raw text first, whatever the spelling, these are refused: any path that
 * starts with a slash or backslash (network \\host\x, //host/x, \/host,
 * device and long forms \\?\x, \\.\x, //?/x, //./x, a rooted path with no
 * drive) and a drive letter with no slash after it (C:x).
 *
 * @param {unknown} input non-strings are left for the caller to refuse
 * @param {string} [base] the folder a relative path is relative to
 * @param {string} [platform] only tests pass this
 */
export function isUnsafePathText(input, base = process.cwd(), platform = process.platform) {
  if (typeof input !== "string") return false;
  if (input.includes("\0")) return true;
  if (platform !== "win32") return false;
  if (/^[\\/]/.test(input) || /^[A-Za-z]:(?![\\/])/.test(input)) return true;
  if (typeof base !== "string" || base.includes("\0")) return true;
  const resolved = path.win32.resolve(base, input).replaceAll("/", "\\");
  if (!LOCAL_DRIVE_PATH.test(resolved)) return true;
  return resolved.split("\\").some((part) => DEVICE.test(part));
}
