// Shared test setup: throwaway git repos and data folders under the OS temp folder.

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import { createJobs } from "../src/jobs.js";

export const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "vladz-helper-test-")));
after(() => rmSync(root, { recursive: true, force: true }));

export const temp = () => mkdtempSync(path.join(root, "t-"));

// Keep the machine's own git settings (hooks, signing) out of the tests.
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = path.join(root, "no-such-gitconfig");

export const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

export function put(dir, rel, content) {
  const file = path.join(dir, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

export const get = (dir, rel) => readFileSync(path.join(dir, rel), "utf8");

export function makeRepo({ dir = temp(), branch = "main", autocrlf = "false" } = {}) {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", branch);
  git(dir, "config", "user.name", "Test Person");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "core.autocrlf", autocrlf);
  put(dir, "greeting.txt", "hello\n");
  put(dir, "other.txt", "other\n");
  put(dir, "third.txt", "third\n");
  git(dir, "add", "greeting.txt", "other.txt", "third.txt");
  git(dir, "commit", "-q", "-m", "first");
  return dir;
}

/** A repo, a data folder and the jobs object a session in that repo would use. */
export function setup({ level, repo = makeRepo(), cwd = repo } = {}) {
  const data = temp();
  const env = { ...process.env, VLADZ_DATA_DIR: data, CLAUDE_CONFIG_DIR: temp() };
  if (level) writeFileSync(path.join(data, "permission.json"), JSON.stringify({ permissionLevel: level }));
  return { repo, data, env, jobs: createJobs({ cwd, env }) };
}

export const jobIdIn = (reply) => /job-[0-9a-f-]{36}/.exec(reply)[0];

export const branch = (repo) => git(repo, "symbolic-ref", "--short", "HEAD");

export async function start(ctx, files, intent = "change the greeting") {
  return jobIdIn(await ctx.jobs.startJob({ repo: ".", intent, files }));
}

const serverFile = fileURLToPath(new URL("../server.js", import.meta.url));
const children = new Set();
after(() => children.forEach((child) => child.kill()));

/** A pretend MCP client talking to the real helper/server.js process. */
export function connect({
  elicitation = true,
  answer = { action: "accept", content: { approve: true } },
  repo = makeRepo(),
  data = temp(),
  env: extra = {},
} = {}) {
  const env = { ...process.env, VLADZ_DATA_DIR: data, CLAUDE_CONFIG_DIR: temp(), ...extra };
  const child = spawn(process.execPath, [serverFile], { cwd: repo, env, stdio: ["pipe", "pipe", "pipe"] });
  children.add(child);

  const waiting = new Map();
  const asked = [];
  const stdout = [];
  let stderr = "";
  let nextId = 1;
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);

  // One message per line feed, as the server writes them: a reply may hold the
  // Unicode line separators as they are, so they must not split it.
  let pending = "";
  const onLine = (line) => {
    stdout.push(line);
    const message = JSON.parse(line);
    if (message.method === "elicitation/create") {
      asked.push(message.params);
      if (answer) send({ jsonrpc: "2.0", id: message.id, ...(answer.error ? answer : { result: answer }) });
    } else if (!message.method) {
      waiting.get(message.id)?.(message);
    }
  };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop();
    lines.forEach(onLine);
  });

  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`no answer to ${method}: ${stderr}`)), 20_000);
      waiting.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      send({ jsonrpc: "2.0", id, method, params });
    });

  const call = async (name, args) => {
    const { result } = await request("tools/call", { name, arguments: args });
    return { text: result.content[0].text, isError: result.isError };
  };

  const initialize = async () => {
    const reply = await request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: elicitation ? { elicitation: { form: {} } } : {},
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return reply.result;
  };

  const stop = () =>
    new Promise((resolve) => {
      child.once("exit", resolve);
      child.stdin.end();
    });

  return { repo, data, request, call, initialize, send, asked, stdout, stop, errors: () => stderr };
}

/** Every file under a folder. */
export function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}
