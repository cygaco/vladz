// Turns what was detected into one readiness number from 0 to 100: the plain
// average of the dimensions that could be scored. A dimension that could not be
// scored is left out and explained; it is never counted as zero or as a pass.

import { GUIDES, deletionGaps } from "./audit-launch.js";

export const DIMENSIONS = [
  "product",
  "technical",
  "security",
  "privacy",
  "monetization",
  "funnel",
  "deployment",
  "analytics",
  "support",
];

// A gap is only ever about what was read, never a claim about the product.
const missing = (what) => `not found in the files I read: ${what}`;

const clamp = (n) => Math.max(0, Math.min(100, Math.round(n)));
const sensitiveNames = (s) => s.sensitive.map((item) => item.name).join(", ");

const SCORERS = {
  product(s, gap) {
    let v = 30;
    if (s.framework) v += 25;
    if (s.persistence) v += 25;
    else gap(missing("a database or storage library"));
    if (s.landing) v += 10;
    if (s.deletion) v += 10;
    return v;
  },
  technical(s, gap) {
    let v = 20;
    if (s.framework) v += 25;
    if (s.persistence) v += 25;
    else gap(missing("a database or storage library"));
    if (s.deploy) v += 20;
    else gap(missing("deployment settings"));
    // Only reached when package.json could be read.
    return v + 10;
  },
  security(s, gap) {
    let v = 40;
    if (s.auth) v += 20;
    else gap(missing("a sign-in system"));
    if (!s.payments) v += 10;
    else if (s.webhook) v += 20;
    else gap(missing("a signature check on payment webhooks (only Stripe and Paddle checks are recognised)"));
    if (s.envKeys.length) v += 10;
    else gap(missing("key names in an env example file"));
    // A secret that reaches the browser is found, not guessed: the lines saying
    // where are among the findings.
    if (s.browserSecrets.length || s.serviceRoleInBrowser.length) v = Math.min(v, 40);
    if (s.sensitive.length) {
      v = Math.min(v, 40);
      gap(`words that suggest sensitive data (${sensitiveNames(s)}): get a security review before launch`);
    }
    return v;
  },
  privacy(s, gap) {
    let v = 30;
    if (s.deletion) v += 30;
    else gap(missing("a way for people to delete their account"));
    for (const text of deletionGaps(s)) gap(missing(text), GUIDES.deletion);
    if (s.dataExport) v += 20;
    else gap(missing("a way for people to export their data"));
    if (s.envKeys.length) v += 20;
    if (s.sensitive.length) {
      v = Math.min(v, 40);
      gap(`words that suggest sensitive data (${sensitiveNames(s)}): get a legal review before launch`);
    }
    return v;
  },
  monetization(s, gap) {
    let v = 10;
    if (!s.payments) {
      gap(missing("a payment provider"));
      return v;
    }
    v += 50;
    if (s.webhook) v += 25;
    else gap(missing("verified payment webhooks"));
    if (s.pricing) v += 15;
    else gap(missing("a pricing page leading to checkout"));
    return v;
  },
  funnel(s, gap) {
    let v = 10;
    if (s.landing) v += 45;
    else gap(missing("a landing or home page"));
    if (s.pricing) v += 30;
    else gap(missing("a pricing page"));
    if (s.analytics) v += 15;
    return v;
  },
  deployment(s, gap) {
    let v = 15;
    if (s.deploy) v += 60;
    else gap(missing("a hosting or deployment target"));
    if (s.platform !== "unknown") v += 25;
    return v;
  },
  analytics(s, gap) {
    let v = 20;
    if (s.analytics) v += 70;
    else gap(missing("an analytics library"));
    return v;
  },
  support(s, gap) {
    let v = 25;
    if (s.email) v += 45;
    else gap(missing("an email sending library"));
    if (s.deletion) v += 15;
    if (s.landing) v += 15;
    return v;
  },
};

const NEEDS_PACKAGE = new Set(["product", "technical", "security", "monetization", "funnel", "analytics", "support"]);
const NEEDS_SOURCE = new Set(["security", "privacy"]);

// When not every file was read, "not found" proves nothing for these.
const UNSURE_WHEN_CUT_SHORT = {
  security: () => true,
  privacy: () => true,
  product: (s) => !s.deletion,
  support: (s) => !s.deletion,
  funnel: (s) => !s.pricing,
  monetization: (s) => Boolean(s.payments) && !(s.webhook && s.pricing),
};

/** Why a dimension cannot be scored, as [reason_code, cause_text, action_text]; null if it can. */
function whyNot(dimension, s, capHit) {
  const noPackage = s.packageState !== "ok";
  if (noPackage && (NEEDS_PACKAGE.has(dimension) || (dimension === "deployment" && !s.deploy))) {
    return s.packageState === "absent"
      ? [
          "no_package_json",
          "There is no package.json at the top of this folder, and this check reads libraries from it.",
          "Run the check on the folder that holds package.json. For a product that is not built with Node, review this area by hand.",
        ]
      : [
          "package_json_unreadable",
          "package.json is there but could not be read as JSON, or is too large.",
          "Fix package.json, then run the check again.",
        ];
  }
  if (NEEDS_SOURCE.has(dimension) && s.sourceCount === 0) {
    return [
      "no_source_files",
      "No JavaScript or TypeScript source file was read, so there was nothing to search.",
      "Run the check on the folder that holds the code. For code in another language, review this area by hand.",
    ];
  }
  if (capHit && UNSURE_WHEN_CUT_SHORT[dimension]?.(s)) {
    return [
      "file_limit_reached",
      "The file limit was reached before every file was read, so something missing here may only be unread.",
      "Run the check on a smaller folder, such as the app itself, or review this area by hand.",
    ];
  }
  return null;
}

/**
 * Returns {score, dimensions, excluded, gaps}. `dimensions` holds only the scored
 * ones; `score` is null when there are none.
 */
export function scoreReadiness(state, { capHit = false } = {}) {
  const dimensions = {};
  const excluded = [];
  const gaps = [];
  for (const dimension of DIMENSIONS) {
    const reason = whyNot(dimension, state, capHit);
    if (reason) {
      const [reason_code, cause_text, action_text] = reason;
      excluded.push({ dimension_id: dimension, reason_code, cause_text, action_text });
      continue;
    }
    const gap = (signal, guide) => gaps.push(guide ? { dimension, signal, guide } : { dimension, signal });
    dimensions[dimension] = clamp(SCORERS[dimension](state, gap));
  }
  const values = Object.values(dimensions);
  const score = values.length ? clamp(values.reduce((sum, v) => sum + v, 0) / values.length) : null;
  return { score, dimensions, excluded, gaps };
}
