// Reads Supabase SQL files (supabase/**/*.sql) for row security and for links to
// the sign-in users. SQL text never leaves this module: only paths and line
// numbers do, so not even a table name is passed on.

const MAX_PER_KIND = 20;

export const isSupabaseSql = (rel) => /^supabase\/.+\.sql$/i.test(rel);

// Comments are blanked; line breaks stay, so line numbers stay true. Text inside
// single quotes is kept as it is, so a "--" in a string does not cut a line.
function stripSqlComments(sql) {
  let out = "";
  let at = 0;
  while (at < sql.length) {
    const char = sql[at];
    if (char === "'") {
      const close = sql.indexOf("'", at + 1);
      const end = close < 0 ? sql.length : close + 1;
      out += sql.slice(at, end);
      at = end;
    } else if (char === "-" && sql[at + 1] === "-") {
      const close = sql.indexOf("\n", at);
      at = close < 0 ? sql.length : close;
    } else if (char === "/" && sql[at + 1] === "*") {
      const close = sql.indexOf("*/", at + 2);
      const end = close < 0 ? sql.length : close + 2;
      out += sql.slice(at, end).replace(/[^\n]/g, "");
      at = end;
    } else {
      out += char;
      at += 1;
    }
  }
  return out;
}

const lineAt = (text, index) => text.slice(0, index).split("\n").length;

// One name, optionally with its schema: public.notes, "Notes", notes.
const NAME = String.raw`((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][\w$]*))?)`;

/** The table a written name points at, as a key; null for a schema other than public. */
function tableKey(written) {
  const parts = written.split(".").map((part) => part.trim().replace(/^"|"$/g, ""));
  if (parts.length === 2) return parts[0].toLowerCase() === "public" ? parts[1].toLowerCase() : null;
  return parts[0].toLowerCase();
}

const CREATE_TABLE = new RegExp(String.raw`\bcreate\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?` + NAME, "gi");
const ROW_SECURITY = new RegExp(
  String.raw`\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?` + NAME + String.raw`\s+(enable|disable)\s+row\s+level\s+security`,
  "gi",
);
const POLICY = /\bcreate\s+policy\b[^;]*/gi;
const OPEN = /\b(?:using|with\s+check)\s*\(\s*true\s*\)/i;
const FOR_INSERT = /\bfor\s+insert\b/i;
const WITH_CHECK = /\bwith\s+check\b/i;
const AUTH_USERS = /\breferences\s+(?:"?auth"?\s*\.\s*"?users"?)\s*(?:\(\s*"?id"?\s*\))?([^,;)]*)/gi;
const ON_DELETE_KEEPS_DELETION = /\bon\s+delete\s+(?:cascade|set\s+null|set\s+default)\b/i;

/**
 * @param {string[]} files listed paths
 * @param {(rel: string) => string | null} read
 * @returns {{sqlFiles: number, noRowSecurity: object[], rowSecurityOff: object[], openRules: object[],
 *   insertWithoutCheck: object[], authUsersNoOnDelete: object[]}} each item is {path, line}
 */
export function readSupabaseSql(files, read) {
  const out = { sqlFiles: 0, noRowSecurity: [], rowSecurityOff: [], openRules: [], insertWithoutCheck: [], authUsersNoOnDelete: [] };
  const add = (list, item) => {
    if (list.length < MAX_PER_KIND) list.push(item);
  };
  const created = [];
  const secured = new Set();
  for (const rel of files.filter(isSupabaseSql)) {
    const raw = read(rel);
    if (raw === null) continue;
    out.sqlFiles++;
    const sql = stripSqlComments(raw);
    const at = (index) => ({ path: rel, line: lineAt(sql, index) });
    for (const match of sql.matchAll(CREATE_TABLE)) {
      const key = tableKey(match[1]);
      if (key !== null) created.push({ key, ...at(match.index) });
    }
    for (const match of sql.matchAll(ROW_SECURITY)) {
      const key = tableKey(match[1]);
      if (key === null) continue;
      if (match[2].toLowerCase() === "enable") secured.add(key);
      else add(out.rowSecurityOff, at(match.index));
    }
    for (const match of sql.matchAll(POLICY)) {
      if (OPEN.test(match[0])) add(out.openRules, at(match.index));
      if (FOR_INSERT.test(match[0]) && !WITH_CHECK.test(match[0])) add(out.insertWithoutCheck, at(match.index));
    }
    for (const match of sql.matchAll(AUTH_USERS)) {
      if (!ON_DELETE_KEEPS_DELETION.test(match[1])) add(out.authUsersNoOnDelete, at(match.index));
    }
  }
  for (const table of created) {
    if (!secured.has(table.key)) add(out.noRowSecurity, { path: table.path, line: table.line });
  }
  return out;
}
