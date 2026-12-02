// The readiness_audit tool: runs the audit, adds the receipt and writes the reply.

import { audit } from "./audit-run.js";
import { buildReceipt } from "./receipt.js";
import { Refusal } from "./refusal.js";

/** The first line of the reply. The score never appears without its coverage. */
export function summaryLine({ score, scale, coverage }) {
  const number = score === null ? "not scored" : `${score}/${scale}`;
  return `Readiness ${number}, ${coverage} · nothing changed · nothing to undo`;
}

// Indented JSON, except that the readiness object stays on one line, so the
// score and its coverage cannot be read apart.
function render(result) {
  const entries = Object.entries(result).map(([key, value]) => {
    const body = key === "readiness" ? JSON.stringify(value) : JSON.stringify(value, null, 2).replaceAll("\n", "\n  ");
    return `  ${JSON.stringify(key)}: ${body}`;
  });
  return `{\n${entries.join(",\n")}\n}`;
}

export function readinessAudit(args, options) {
  const result = audit(args?.repo, options);
  if (result.problem) throw new Refusal(result.problem);
  const receipt = buildReceipt({ changed: "nothing", undo: "nothing to undo" });
  return `${summaryLine(result.readiness)}\n${render({ receipt, ...result })}`;
}
