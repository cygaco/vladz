// The launch checks taken from the guides on vladz.ai. Each line names the guide
// that says how to fix it. A line holds only fixed text, env key names, provider
// names, paths and line numbers.

export const GUIDES = Object.freeze({
  rowSecurity: "https://www.vladz.ai/guides/check-supabase-rls-before-launch",
  publish: "https://www.vladz.ai/guides/app-works-in-preview-but-breaks-after-publish",
  deletion: "https://www.vladz.ai/guides/delete-user-account-supabase-stripe-nextjs",
});

const LOCAL = "check: a hardcoded local address (localhost or 127.0.0.1); on the live site it points nowhere";
const PREVIEW = "check: a hardcoded Vercel address (.vercel.app); if it is a preview, the live site should use its own address";

/** The lines that point at a place in a file, as findings. */
export function launchLines(s) {
  const out = [];
  const add = (dimension, signal, at, guide) => out.push({ dimension, signal, path: at.path, line: at.line, guide });
  for (const item of s.browserSecrets) {
    const guide = item.name.includes("SERVICE_ROLE") ? GUIDES.rowSecurity : GUIDES.publish;
    add(
      "security",
      `found: env name ${item.name} looks like a secret but has a browser prefix; that prefix is for values browser code may read, and browser code that reads it ships the value to visitors`,
      item,
      guide,
    );
  }
  for (const at of s.serviceRoleInBrowser) {
    add("security", 'found: the Supabase service-role key is named in a file marked "use client", which runs in the browser', at, GUIDES.rowSecurity);
  }
  const sql = s.sql;
  for (const at of sql.noRowSecurity) {
    add("security", "check: a table is created here, and none of the SQL files I read switch on row level security for it", at, GUIDES.rowSecurity);
  }
  for (const at of sql.rowSecurityOff) add("security", "check: row level security is switched off for a table here", at, GUIDES.rowSecurity);
  for (const at of sql.openRules) {
    add(
      "security",
      "check: a row rule here has an always-true condition (USING (true) or WITH CHECK (true)), so on its own it passes every row for the roles it names; check that this is meant, or that a restrictive rule narrows it",
      at,
      GUIDES.rowSecurity,
    );
  }
  for (const at of sql.insertWithoutCheck) {
    add("security", "check: an insert rule here has no WITH CHECK part; make sure it stops one person saving a row as someone else", at, GUIDES.rowSecurity);
  }
  for (const at of sql.authUsersNoOnDelete) {
    add(
      "privacy",
      "check: a link to the sign-in users (auth.users) here has no ON DELETE CASCADE or SET NULL, so deleting an account can be refused",
      at,
      GUIDES.deletion,
    );
  }
  for (const item of s.unlistedEnv) {
    add(
      "deployment",
      `check: env name ${item.name} is read in the code but listed in no env example file I read; the live site needs it set as well`,
      item,
      GUIDES.publish,
    );
  }
  for (const item of s.previewAddresses) add("deployment", item.kind === "local" ? LOCAL : PREVIEW, item, GUIDES.publish);
  return out;
}

const NOT_SEEN = "check: not found in the files I read: ";

/**
 * A web app's pages, each signal on its own line: places to check, never a proven
 * fault, and no score changes. Only fixed text, paths and line numbers.
 */
export function pageLines(s) {
  const p = s.pages;
  if (!p) return [];
  const out = [];
  const missing = (dimension, what) => out.push({ dimension, signal: NOT_SEEN + what, path: null, line: null });
  if (!p.openGraph) missing("funnel", "Open Graph tags (og:title, og:description, og:image), which shape how a shared link looks");
  if (!p.canonical) missing("funnel", "a canonical address for the pages");
  if (!p.robots) missing("funnel", "a robots file (app/robots.ts or public/robots.txt)");
  if (!p.sitemap) missing("funnel", "a sitemap (app/sitemap.ts or public/sitemap.xml)");
  if (!p.headers) {
    missing(
      "security",
      "security headers set in the framework's config (headers() in next.config, headers in vercel.json, or a middleware that sets them)",
    );
  }
  if (p.noindex) {
    out.push({
      dimension: "funnel",
      signal: "check: a page here asks search engines not to index it (noindex); a public page should not",
      path: p.noindex.path,
      line: p.noindex.line,
    });
  }
  return out;
}

/** What the ignore file was not seen to cover: env files, database files, local data folders. */
export function ignoreLines(s) {
  const g = s.ignore;
  if (!g) return [];
  const out = [];
  const entry = "an ignore entry (.gitignore) for ";
  // Where git could not answer, the line says so: never silence.
  const lead = g.checked ? NOT_SEEN + entry : "check: could not check, because git could not answer in this folder, whether there is an ignore entry (.gitignore) for ";
  if (g.env === false || (g.env === null && !g.checked)) {
    out.push({ dimension: "security", signal: `${lead}env files (.env, .env.*)`, path: null, line: null });
  }
  if (g.database === false || (g.database === null && !g.checked)) {
    out.push({ dimension: "security", signal: `${lead}database files (*.db, *.sqlite)`, path: null, line: null });
  }
  for (const item of g.folders) {
    if (item.covered) continue;
    out.push({
      dimension: "security",
      signal: `${lead}${item.folder}/, a folder the code writes local data to`,
      path: item.path,
      line: item.line,
    });
  }
  return out;
}

/** What the account deletion was not seen doing, as texts for the privacy gaps. */
export function deletionGaps(s) {
  const covers = s.deletionCovers;
  if (!covers) return [];
  const texts = [];
  const unseen = (part, what) => {
    if (part && !part[1]) texts.push(`${what} (${part[0]}), next to what looks like account deletion`);
  };
  unseen(covers.signInDelete, "a call that removes the sign-in itself");
  unseen(covers.cancel, "a call that cancels the subscription");
  unseen(covers.fileRemoval, "a call that removes the person's stored files");
  return texts;
}
