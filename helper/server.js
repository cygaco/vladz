#!/usr/bin/env node
// The helper: a small MCP server on stdin and stdout, no dependencies.
// Only protocol messages go to stdout. Nothing about the environment is logged.

import { createServer } from "./src/mcp.js";

const server = createServer({
  send: (message) => process.stdout.write(`${JSON.stringify(message)}\n`),
});
// One message per line feed, and nothing else: JSON may hold the Unicode line and
// paragraph separators as they are, so they must not split a message.
let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  const lines = (pending + chunk).split("\n");
  pending = lines.pop();
  for (const line of lines) server.receive(line);
});
process.stdin.on("end", () => {
  if (pending) server.receive(pending);
  server.close();
});
