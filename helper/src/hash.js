// Content hashes, used to tell whether a file still holds what the helper wrote.

import { createHash } from "node:crypto";

/** @returns {string} `sha256:<hex>` of the exact bytes */
export function hashBytes(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}
