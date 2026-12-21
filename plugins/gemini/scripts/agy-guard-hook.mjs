#!/usr/bin/env node
// agy PreToolUse hook written by lib/agy-guard.mjs for each plugin run.
// Usage: node agy-guard-hook.mjs <read-only|write|write-offline> <workspace-root> <guard-dir> [sandbox|no-sandbox] [workspace-hooks-digest]
// Reads the hook payload on stdin and prints a deny decision, or nothing to leave the call to
// agy. Any failure exits non-zero, and the hook command then prints a deny decision instead.
import process from "node:process";

import { decideToolCall, GUARD_MODES, recordCheck, recordDenial } from "./lib/agy-guard.mjs";
import { readStdin } from "./lib/fs.mjs";

const [mode, workspaceRoot, guardDir, sandbox, workspaceHooks] = process.argv.slice(2);
if (!GUARD_MODES.includes(mode) || !workspaceRoot || !guardDir) {
  process.stderr.write("Usage: agy-guard-hook.mjs <read-only|write|write-offline> <workspace-root> <guard-dir> [sandbox|no-sandbox] [workspace-hooks-digest]\n");
  process.exit(2);
}

const payload = JSON.parse((await readStdin()) || "{}");
try {
  recordCheck(guardDir);
} catch {
  // The decision below still applies; the companion then reports that the guard was not asked.
}
const decision = decideToolCall({
  mode,
  workspaceRoot,
  guardDir,
  sandbox: sandbox === "sandbox",
  artifactDir: payload.artifactDirectoryPath ?? null,
  workspaceHooks: workspaceHooks || null,
  toolCall: payload.toolCall
});
if (decision) {
  try {
    recordDenial(guardDir, String(payload.toolCall?.name ?? "unknown"), decision.reason);
  } catch {
    // The denial still applies; only the report misses it.
  }
  process.stdout.write(`${JSON.stringify(decision)}\n`);
}
