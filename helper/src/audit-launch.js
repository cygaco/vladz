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
