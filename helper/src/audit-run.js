// The readiness audit: look, detect, score. It only reads. It uses no model and
// no network, starts no program and runs none of the product's code.

import { detect } from "./audit-detect.js";
import { ignoreLines, launchLines, pageLines } from "./audit-launch.js";
import { DIMENSIONS, scoreReadiness } from "./audit-score.js";
import { FILE_CAP, createReader, listRepo, openRepo, readInstallRecord } from "./audit-walk.js";

const COMPARABILITY = "found in files, not proof it works";

/** What this audit never does, and how the person can check each in their own session. */
export const NOT_CHECKED = Object.freeze(
  [
    [
      "Tests pass",
      "Running tests would run your product's code.",
      "Run `npm test`, or the test script your package.json names.",
    ],
    ["The build works", "Building would run your product's code.", "Run `npm run build`."],
    ["Type check", "No compiler is run.", "For TypeScript, run `npx tsc --noEmit`."],
    ["Dependency advisories", "They need the network.", "Run `npm audit`."],
    [
      "Secrets in git history",
      "Only the files in the folder now are looked at, not past commits.",
      "Run `git log --all --oneline -- .env .env.local .env.production` to see commits that touched env files, then search the history for your key prefixes with `git log --all -p -S <prefix>`.",
    ],
    [
      "Whether configured keys hold real values",
      "It opens only files named as examples (such as .env.example) and reports key names, never values; a file named like an example can still hold real values.",
      "Run `npm run dev` with your own keys and try sign-in, payment and email.",
    ],
    [
      "Whether the code it found really works",
      "A library or a matching line is not a working feature.",
      "Run `npm run dev` and walk through each feature as a new user would.",
    ],
  ].map(([what, why, how_to_check]) => Object.freeze({ what, why, how_to_check })),
);

/** Everything that was positively seen, with where it was seen. */
function seen(s) {
  const out = [];
  const add = (dimension, signal, at) => {
    if (at) out.push({ dimension, signal, path: at.path, line: at.line });
  };
  const named = (dimension, label, at) => add(dimension, `found: ${label} (${at?.provider})`, at);
  named("technical", "app framework", s.framework);
  named("technical", "database or storage", s.persistence);
  add("technical", "found: a Prisma schema file", s.prismaSchema);
  named("security", "sign-in", s.auth);
  add("security", "found: a payment webhook signature check", s.webhook);
  for (const key of s.envKeys) add("security", `found: env example key name ${key.name}`, key);
  for (const item of s.sensitive) add("privacy", `found: words that suggest ${item.name} data`, item);
  add("privacy", "found: what looks like account deletion", s.deletion);
  add("privacy", "found: what looks like data export", s.dataExport);
  named("monetization", "payments", s.payments);
  add("funnel", "found: a landing or home page", s.landing);
  add("funnel", "found: a pricing page or a link to one", s.pricing);
  named("deployment", "deployment target", s.deploy);
  named("analytics", "analytics", s.analytics);
  named("support", "email sending", s.email);
  return out;
}

/**
 * @param {unknown} repo absolute path of the folder to audit
 * @param {{cap?: number, sessionDir?: string, ignoredPaths?: Function}} [opts] `cap` is the most files that
 *   will be read; `repo` must be `sessionDir` (default: the working folder) or inside it
 * @returns {{problem: string} | {readiness, findings, not_checked, scan}}
 */
export function audit(repo, { cap = FILE_CAP, sessionDir, ignoredPaths } = {}) {
  const opened = openRepo(repo, sessionDir);
  if (opened.problem) return { problem: opened.problem };

  const record = readInstallRecord(opened.root);
  const listing = listRepo(opened.root, record);
  const reader = createReader(opened.root, cap);
  // Whether the ignore rules cover a path is asked of git by the caller's function (this module starts no program).
  const ignored = typeof ignoredPaths === "function" ? (paths) => ignoredPaths(opened.root, paths) : null;
  const state = detect(listing, reader.read, { ignored });
  const { score, dimensions, excluded, gaps } = scoreReadiness(state, { capHit: reader.counts.cap_hit });

  const scored_count = Object.keys(dimensions).length;
  // A line with a guide carries its address last; the others keep their four fields.
  const gapLines = gaps.map(({ dimension, signal, guide }) =>
    guide ? { dimension, signal, path: null, line: null, guide } : { dimension, signal, path: null, line: null },
  );
  // A place to check that names no file is left out where its area is not scored, as a gap is.
  const unscored = new Set(excluded.map((entry) => entry.dimension_id));
  const places = [...pageLines(state), ...ignoreLines(state)].filter((f) => f.path !== null || !unscored.has(f.dimension));
  const findings = [...seen(state), ...launchLines(state), ...places, ...gapLines].sort(
    (a, b) => DIMENSIONS.indexOf(a.dimension) - DIMENSIONS.indexOf(b.dimension),
  );

  return {
    readiness: {
      score,
      coverage: `checked ${scored_count} of ${DIMENSIONS.length}`,
      scale: 100,
      scored_count,
      applicable_count: DIMENSIONS.length,
      excluded,
      comparability: COMPARABILITY,
    },
    findings,
    not_checked: NOT_CHECKED,
    scan: {
      files_scanned: reader.counts.files_scanned,
      files_skipped_framework: listing.counts.files_skipped_framework,
      files_skipped_tests: listing.counts.files_skipped_tests,
      files_skipped_large: reader.counts.files_skipped_large,
      dirs_skipped: listing.counts.dirs_skipped,
      links_skipped: listing.counts.links_skipped,
      cap: reader.counts.cap,
      cap_hit: reader.counts.cap_hit,
      install_record: record.state,
    },
  };
}
