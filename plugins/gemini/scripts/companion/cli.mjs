// Command-line plumbing that the companion's subcommands share: usage text, option parsing, and output.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseArgs, splitRawArgumentString } from "../lib/args.mjs";
import { resolveWorkspaceRoot } from "../lib/workspace.mjs";

export const ROOT_DIR = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
// A foreground review or task runs in a detached worker and the command only follows it, for at
// most this long: below the 10-minute cap of Claude Code's Bash tool, so the command can hand back
// the job id itself instead of being cut off and losing the result.
const DEFAULT_WAIT_BUDGET_MS = 9 * 60 * 1000;
const WAIT_BUDGET_ENV = "GEMINI_COMPANION_WAIT_BUDGET_MS";
const USAGE = {
  setup:
    "node scripts/gemini-companion.mjs setup [--skip-check-on-change] [--enable-review-gate|--disable-review-gate] [--review-gate-model <model|default>] [--review-gate-effort <effort|default>] [--default-model <model|model:effort|:effort|default>] [--enable-sandbox|--disable-sandbox] [--enable-web|--disable-web] [--json]",
  review:
    "node scripts/gemini-companion.mjs review [<model>:<effort>|:<effort>] [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model|pro|flash>] [--effort <low|medium|high|xhigh|max>] [--wait-budget-ms <ms>]",
  "adversarial-review":
    "node scripts/gemini-companion.mjs adversarial-review [<model>:<effort>|:<effort>] [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model|pro|flash>] [--effort <level>] [--wait-budget-ms <ms>] [focus text]",
  task:
    "node scripts/gemini-companion.mjs task [<model>:<effort>|:<effort>] [--background] [--write] [--resume-last|--resume|--fresh] [--model <model|pro|flash>] [--effort <low|medium|high|xhigh|max>] [--wait-budget-ms <ms>] [prompt]",
  status: "node scripts/gemini-companion.mjs status [job-id] [--all] [--wait] [--timeout-ms <ms>] [--json]",
  result: "node scripts/gemini-companion.mjs result [job-id] [--wait] [--wait-budget-ms <ms>] [--json]",
  cancel: "node scripts/gemini-companion.mjs cancel [job-id] [--json]",
  "task-resume-candidate": "node scripts/gemini-companion.mjs task-resume-candidate [--json]"
};

export function printUsage(subcommand = null) {
  const lines = subcommand && USAGE[subcommand] ? [USAGE[subcommand]] : Object.entries(USAGE).filter(([name]) => name !== "task-resume-candidate").map(([, line]) => line);
  console.log(["Usage:", ...lines.map((line) => `  ${line}`)].join("\n"));
}

/**
 * Commands that take free text (review focus, task prompt) treat `--help` as a help request only
 * when it is all that is left after the options, so focus text that mentions `--help` still works.
 */
export function isHelpRequest(positionals) {
  return positionals.length === 1 && (positionals[0] === "--help" || positionals[0] === "-h");
}

export function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

export function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

export function normalizeArgv(argv) {
  if (argv.length === 1) {
    const [raw] = argv;
    if (!raw || !raw.trim()) {
      return [];
    }
    return splitRawArgumentString(raw);
  }
  return argv;
}

// No single-letter aliases: review focus and task text often contain `-m` or `-C` (as in
// `python -m pytest` or `make -C build`), and an alias would turn that text into an option.
export function parseCommandInput(argv, config = {}) {
  return parseArgs(normalizeArgv(argv), config);
}

export function resolveCommandCwd(options = {}) {
  if (!options.cwd) {
    return process.cwd();
  }
  const cwd = path.resolve(process.cwd(), options.cwd);
  let isDirectory = false;
  try {
    isDirectory = fs.statSync(cwd).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    // Otherwise the first child process fails with ENOENT and looks like a missing agy or git.
    throw new Error(`--cwd ${options.cwd} is not a directory.`);
  }
  return cwd;
}

export function resolveCommandWorkspace(options = {}) {
  return resolveWorkspaceRoot(resolveCommandCwd(options));
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseMilliseconds(option, value, defaultMs) {
  if (value == null || String(value).trim() === "") {
    return defaultMs;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${option} must be a number of milliseconds, not "${value}".`);
  }
  return parsed;
}

export function resolveWaitBudgetMs(value) {
  return parseMilliseconds("--wait-budget-ms", value ?? process.env[WAIT_BUDGET_ENV], DEFAULT_WAIT_BUDGET_MS);
}
