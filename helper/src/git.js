// Every git call goes through here: an argument list, never a shell.

import { execFileSync } from "node:child_process";
import { Refusal } from "./refusal.js";

// These would point git somewhere other than the folder it is run in.
const REDIRECTS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_NAMESPACE",
];

function gitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const name of REDIRECTS) delete env[name];
  return env;
}

/** Run git and return the result without throwing on a non-zero exit. `input` is ours, never the protocol stream. */
export function tryGit(cwd, args, input = "") {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      env: gitEnv(),
      encoding: "utf8",
      input, // never let git or a hook read the protocol stream
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000,
      windowsHide: true,
    });
    return { ok: true, stdout, stderr: "", status: 0 };
  } catch (err) {
    return { ok: false, stdout: String(err.stdout ?? ""), stderr: String(err.stderr || err.message), status: err.status ?? null };
  }
}

/**
 * Which of these path names (from `root`) the repo's ignore rules cover, as git itself answers
 * (check-ignore; the paths need not exist). A Set, or null when git cannot answer here.
 */
export function ignoredPaths(root, paths) {
  if (!paths.length) return new Set();
  const result = tryGit(root, ["check-ignore", "--no-index", "-z", "--stdin"], `${paths.join("\0")}\0`);
  if (result.ok) return new Set(result.stdout.split("\0").filter(Boolean));
  return result.status === 1 && !result.stdout ? new Set() : null; // 1: none of them; else git could not answer
}

/** Run git; a failure becomes a plain refusal. */
export function git(cwd, args) {
  const result = tryGit(cwd, args);
  if (!result.ok) {
    const why = `${result.stderr}\n${result.stdout}`.trim().split("\n").slice(0, 6).join("\n");
    throw new Refusal(`git ${args[0]} failed: ${why}`);
  }
  return result.stdout;
}

/** A path git must take as written, so "[id]" or "*" is not a pattern. */
export const literal = (rel) => `:(literal)${rel}`;

/** The trimmed output, or null if git said no. */
export function line(cwd, args) {
  const result = tryGit(cwd, args);
  return result.ok ? result.stdout.trim() : null;
}

export const currentBranch = (repo) => line(repo, ["symbolic-ref", "-q", "--short", "HEAD"]);

export const headCommit = (repo) => line(repo, ["rev-parse", "-q", "--verify", "HEAD^{commit}"]);

export const refExists = (repo, ref) => tryGit(repo, ["show-ref", "--verify", "--quiet", ref]).ok;

/** origin's default branch if known, else main or master if there is one. */
export function defaultBranch(repo) {
  const origin = line(repo, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]);
  if (origin) return origin.replace(/^refs\/remotes\/origin\//, "");
  return ["main", "master"].find((name) => refExists(repo, `refs/heads/${name}`)) ?? null;
}

/** Changed, staged and untracked files: [{code, path}]. */
export function statusEntries(repo, paths = []) {
  const args = ["status", "--porcelain=v1", "-z", "--untracked-files=all"];
  if (paths.length) args.push("--", ...paths.map(literal));
  const fields = git(repo, args).split("\0");
  const entries = [];
  for (let i = 0; i < fields.length; i++) {
    if (!fields[i]) continue;
    const code = fields[i].slice(0, 2);
    entries.push({ code, path: fields[i].slice(3) });
    // A rename or copy is followed by the old path.
    if (/[RC]/.test(code)) entries.push({ code, path: fields[++i] });
  }
  return entries;
}

/** The name of a merge, rebase, cherry-pick or revert that is under way, or null. */
export function operationInProgress(repo, exists) {
  const marks = [
    ["MERGE_HEAD", "merge"],
    ["rebase-merge", "rebase"],
    ["rebase-apply", "rebase"],
    ["CHERRY_PICK_HEAD", "cherry-pick"],
    ["REVERT_HEAD", "revert"],
    ["sequencer", "cherry-pick or revert"],
  ];
  const found = marks.find(([mark]) => {
    const where = line(repo, ["rev-parse", "--git-path", mark]);
    return where && exists(where);
  });
  return found ? found[1] : null;
}
