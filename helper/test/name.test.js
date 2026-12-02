// The product has two names: one people type (lowercase) and one people read.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HANDLE, NAME } from "../src/name.js";
import { TOOLS } from "../src/mcp.js";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const sources = [
  "../server.js",
  "../../install/install.mjs",
  "../../agent/vladz.md",
  ...readdirSync(here("../src")).map((name) => `../src/${name}`),
];

test("the spoken name is VladZ and the handle is vladz", () => {
  assert.equal(NAME, "VladZ");
  assert.equal(HANDLE, "vladz");
});

test("the spoken name is written out in one file only", () => {
  const holders = sources.filter((path) => readFileSync(here(path), "utf8").includes("VladZ"));
  assert.deepEqual(holders, ["../src/name.js"]);
});

test("nothing is spelled Vladz, and the agent file uses the placeholder", () => {
  for (const path of sources) assert.ok(!readFileSync(here(path), "utf8").includes("Vladz"), path);
  assert.ok(readFileSync(here("../../agent/vladz.md"), "utf8").includes("{{NAME}}"));
});

test("the tool descriptions use the spoken name, never the handle in capitals or the old name", () => {
  const text = TOOLS.map((tool) => tool.description).join("\n");
  assert.ok(text.includes(NAME), text);
  assert.doesNotMatch(text, /Vladz|\bVlad\b/);
});
