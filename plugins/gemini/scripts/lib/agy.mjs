/**
 * Antigravity CLI (`agy`) adapter.
 *
 * Gemini CLI stopped serving personal Google accounts in June 2026, so the plugin drives
 * Google's Antigravity CLI instead. Every run is one headless `agy` process: the prompt goes
 * to stdin as a stream-json user message and the CLI streams NDJSON events back.
 *
 * Read-only runs omit --dangerously-skip-permissions, so headless agy auto-denies every tool
 * that needs approval (file edits, shell commands) and reports it in `denied_actions`. agy 1.5.7
 * and later default to an Auto mode that approves workspace edits and vetted commands without
 * asking, so read-only runs also pass READ_ONLY_SETTINGS when agy offers `--settings`.
 * Write-capable runs pass sandboxedWriteSettings, which approves commands only inside agy's
 * sandbox, or --dangerously-skip-permissions when the sandbox is off or agy is older than 1.5.22.
 * Both kinds of run also get the plugin's tool guard (see agy-guard.mjs), which agy consults
 * before its own checks.
 *
 * @typedef {((update: string | {
 *   message: string,
 *   phase?: string | null,
 *   threadId?: string | null,
 *   childPid?: number | null,
 *   stderrMessage?: string | null,
 *   logTitle?: string | null,
 *   logBody?: string | null
 * }) => void)} ProgressReporter
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  ALLOW_WORKSPACE_HOOKS_ENV,
  createAgyGuard,
  findWorkspaceHooks,
  GUARD_DIR_ENV,
  guardWorkspaceNote,
  isGuardedTool,
  isGuardFailure,
  isInside,
  realpathLoose,
  temporaryRoots,
  WRITABLE_CACHES
} from "./agy-guard.mjs";
import { readJsonFile } from "./fs.mjs";
import { binaryAvailable, LAUNCHER_PID_ENV, runCommand, terminateProcessTree } from "./process.mjs";
import {
  clearQuotaRecord,
  describeReset,
  exhaustedGroups,
  findQuotaBlock,
  groupsWithQuota,
  modelFamilyName,
  parseResetDelay,
  parseUsageReport,
  recordQuotaBlocks,
  releaseQuotaBlocks
} from "./quota.mjs";

const PLUGIN_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const RUNNER_SCRIPT = path.join(PLUGIN_ROOT, "scripts", "agy-runner.mjs");

export const AGY_PATH_ENV = "GEMINI_COMPANION_AGY_PATH";
// Where agy lives when it is not on the PATH: the Gemini app bundle, or ~/.local/bin, where the
// standalone installer from antigravity.google puts it.
export const AGY_APP_PATHS = [
  "/Applications/Gemini.app/Contents/Helpers/agy",
  "/Applications/Antigravity.app/Contents/Helpers/agy",
  path.join(os.homedir(), "Applications", "Gemini.app", "Contents", "Helpers", "agy"),
  path.join(os.homedir(), ".local", "bin", "agy")
];
export const AGY_INSTALL_HINT =
  "Install the Antigravity CLI `agy`: Google's Gemini desktop app bundles it (on macOS at /Applications/Gemini.app/Contents/Helpers/agy), or install it on its own from https://antigravity.google/download. If the plugin still cannot find it, point GEMINI_COMPANION_AGY_PATH at the binary.";
export const AGY_LOGIN_HINT =
  "Open a terminal, run `agy`, type `/login`, and sign in with a personal Google account that can use Antigravity. Then quit with Ctrl+C twice.";
export const DEFAULT_CONTINUE_PROMPT =
  "Continue from the current conversation state. Pick the next highest-value step and follow through until the task is resolved.";
export const VALID_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);
// agy versions that passed `npm run test:live` with this plugin version. The plugin relies on
// undocumented agy behavior (hook discovery, event shapes), so setup flags any other version.
export const VERIFIED_AGY_VERSIONS = Object.freeze(["1.3.5", "1.5.30", "1.6.1"]);
export const WRITE_TASK_CONSTRAINTS = [
  "<operating_constraints>",
  "Claude Code started this task and reviews your changes afterwards.",
  "Leave your changes uncommitted: do not run git commit, git push, or any command that publishes or rewrites history.",
  "</operating_constraints>"
].join("\n");

const QUOTA_HINT = "Models in the same agy model group share one limit; run `agy usage` to see which groups have quota left and when each limit resets.";
// `agy usage` and `agy models` ask the server, which takes a few seconds.
const USAGE_TIMEOUT_MS = 20 * 1000;
const MODELS_TIMEOUT_MS = 60 * 1000;
// `agy --version` and `agy --help` answer at once, except for the first start after an update.
const INFO_TIMEOUT_MS = 30 * 1000;
// agy's "Resets in" and `agy usage` are read a few seconds apart; a larger gap means another limit.
const RESET_MATCH_MS = 15 * 60 * 1000;
const AUTH_PROBE_PROMPT = "Reply with exactly the word OK and nothing else.";
const AUTH_PROBE_TIMEOUT_MS = 2 * 60 * 1000;
const REQUIRED_HELP_FLAGS = [
  "--add-dir",
  "--input-format",
  "--output-format",
  "--json-schema",
  "--conversation",
  "--dangerously-skip-permissions",
  "--print-timeout",
  "--disable-slash-commands"
];
// Session settings for read-only runs on an agy with `--settings` (1.4.10 and later): no agent
// mode, so 1.5.7's default Auto mode cannot approve edits or commands; tools ask for review, which
// headless agy denies; no access outside the workspace even if the user's settings allow it; and
// writes and commands always ask, even where an account's policy would allow workspace writes.
export const READ_ONLY_SETTINGS = Object.freeze({
  agentMode: "",
  allowNonWorkspaceAccess: false,
  toolPermission: "request-review",
  permissions: { allow: [], ask: ["write_file(*)", "command(*)"] }
});
// Before this version, sandboxed commands did not start when a file rule had a relative path, such
// as write_file(.).
const MIN_WRITE_SETTINGS_VERSION = "1.5.22";
const MAX_STDERR_CHARS = 64 * 1024;
const MAX_NON_JSON_LINES = 40;
const TERMINATE_GRACE_MS = 2000;
// Gemini 4 models on agy 1.5 use read_file, write_file, and edit_file; agy 1.3 used the other names.
const READ_TOOLS = new Set(["read_file", "view_file", "list_dir", "find_by_name", "grep_search", "read_resource", "list_resources"]);
const WEB_TOOLS = new Set(["search_web", "read_url_content", "open_browser_url", "read_browser_page"]);
const EDIT_TOOLS = new Set(["write_file", "edit_file", "write_to_file", "replace_file_content", "multi_replace_file_content", "sed_file", "notebook_edit"]);
const COMMAND_TOOLS = new Set(["run_command", "send_command_input"]);
// Control steps that say nothing useful in progress output.
const QUIET_TOOLS = new Set(["finish", "wait", "wait_5_seconds", "update_steps"]);
// Actions whose allow rules let a run change files or reach outside the repository.
const RISKY_ALLOW_ACTIONS = ["write_file", "command", "unsandboxed", "execute_url", "mcp"];

const GUARD_DENIAL_PATTERN = /^.*?denied by pre-tool hook:\s*/i;

const availabilityCache = new Map();
const modelListCache = new Map();

function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function looksLikeVerificationCommand(command) {
  return /\b(test|tests|lint|build|typecheck|type-check|check|verify|validate|pytest|jest|vitest|cargo test|npm test|pnpm test|yarn test|go test|mvn test|gradle test|tsc|eslint|ruff)\b/i.test(
    command
  );
}

/**
 * @param {ProgressReporter | null | undefined} onProgress
 * @param {string | null | undefined} message
 * @param {string | null} [phase]
 */
function emitProgress(onProgress, message, phase = null, extra = {}) {
  if (!onProgress || !message) {
    return;
  }
  if (!phase && Object.keys(extra).length === 0) {
    onProgress(message);
    return;
  }
  onProgress({ message, phase, ...extra });
}

function emitLogEvent(onProgress, options = {}) {
  if (!onProgress) {
    return;
  }
  onProgress({
    message: options.message ?? "",
    phase: options.phase ?? null,
    stderrMessage: options.stderrMessage ?? null,
    logTitle: options.logTitle ?? null,
    logBody: options.logBody ?? null
  });
}

export function parseAgyVersion(text) {
  const match = String(text ?? "").match(/(?<![\d.])(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)\b/);
  return match ? match[1] : null;
}

/**
 * Compares a version with a release. A prerelease of `minimum` is older than `minimum`. A version
 * that cannot be read counts as new enough: every agy the plugin knows reports x.y.z, so an unknown
 * format is a later one, and guessing "old" would drop the sandbox rules without a word.
 */
export function versionAtLeast(version, minimum) {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?(-)?/.exec(String(version ?? ""));
  if (!match) {
    return true;
  }
  const required = minimum.split(".").map(Number);
  for (let index = 0; index < required.length; index += 1) {
    const part = Number(match[index + 1] ?? 0);
    if (part !== required[index]) {
      return part > required[index];
    }
  }
  return !match[4];
}

function isExecutableFile(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** Finds the agy binary: explicit override, then PATH, then the Gemini app bundle. */
export function resolveAgyBinary(env = process.env, options = {}) {
  const override = env[AGY_PATH_ENV];
  if (override) {
    return isExecutableFile(override) ? path.resolve(override) : null;
  }
  for (const directory of String(env.PATH ?? "").split(path.delimiter)) {
    if (!directory) {
      continue;
    }
    const candidate = path.join(directory, process.platform === "win32" ? "agy.exe" : "agy");
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  for (const candidate of options.appPaths ?? AGY_APP_PATHS) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Checks that agy is installed and exposes the headless flags the plugin depends on.
 * The result is cached per resolved binary because every command path asks for it.
 */
export function getAgyAvailability(cwd, options = {}) {
  const env = options.env ?? process.env;
  const binary = resolveAgyBinary(env, options);
  if (!binary) {
    return { available: false, version: null, path: null, detail: "agy not found" };
  }
  if (!options.refresh && availabilityCache.has(binary)) {
    return availabilityCache.get(binary);
  }

  let result;
  const versionStatus = binaryAvailable(binary, ["--version"], { cwd, env, timeout: INFO_TIMEOUT_MS });
  if (!versionStatus.available) {
    result = { available: false, version: null, path: binary, detail: versionStatus.detail };
  } else {
    const version = parseAgyVersion(versionStatus.detail) ?? versionStatus.detail;
    const help = runCommand(binary, ["--help"], { cwd, env, timeout: INFO_TIMEOUT_MS });
    const helpText = `${help.stdout}\n${help.stderr}`;
    const missingFlags = REQUIRED_HELP_FLAGS.filter((flag) => !helpText.includes(flag));
    if (help.error) {
      result = { available: false, version, path: binary, detail: `agy ${version}; \`agy --help\` failed: ${shorten(help.error.message, 160)}` };
    } else if (missingFlags.length > 0) {
      result = {
        available: false,
        version,
        path: binary,
        tooOld: true,
        detail: `agy ${version}; missing ${missingFlags.join(", ")}. Update it with \`agy update\`.`
      };
    } else {
      const supportsSettings = /(^|\s)--settings\b/m.test(helpText);
      result = {
        available: true,
        version,
        path: binary,
        supportsSettings,
        supportsWriteSettings: supportsSettings && versionAtLeast(version, MIN_WRITE_SETTINGS_VERSION),
        detail: `agy ${version} at ${binary}`
      };
    }
  }

  availabilityCache.set(binary, result);
  return result;
}

export function agyUnavailableMessage(availability) {
  if (availability?.tooOld) {
    return `The Antigravity CLI is too old for this plugin (${availability.detail}). Run \`agy update\`, then rerun \`/gemini:setup\`.`;
  }
  return `The Antigravity CLI (agy) is not available${availability?.detail ? ` (${availability.detail})` : ""}. ${AGY_INSTALL_HINT} Then rerun \`/gemini:setup\`.`;
}

export function ensureAgyAvailable(cwd, options = {}) {
  const availability = getAgyAvailability(cwd, options);
  if (!availability.available) {
    throw Object.assign(new Error(agyUnavailableMessage(availability)), { failureKind: "agy-unavailable" });
  }
  return availability;
}

function readJsonIfPresent(filePath) {
  try {
    return fs.existsSync(filePath) ? readJsonFile(filePath) : null;
  } catch {
    return null;
  }
}

export function agySettingsPath(env = process.env) {
  return path.join(env.HOME || os.homedir(), ".gemini", "antigravity-cli", "settings.json");
}

/**
 * Lists allow rules in the user's agy settings that would let a headless read-only run
 * edit files, run commands, or call MCP tools without asking.
 */
export function findRiskyAllowRules(env = process.env) {
  const settings = readJsonIfPresent(agySettingsPath(env));
  const allow = Array.isArray(settings?.permissions?.allow) ? settings.permissions.allow : [];
  return allow.filter(
    (rule) => typeof rule === "string" && RISKY_ALLOW_ACTIONS.some((action) => rule.trim().startsWith(`${action}(`))
  );
}

export function defaultSandboxEnabled(platform = process.platform) {
  return platform === "darwin" || platform === "linux";
}

export function describeSandbox(config = {}, platform = process.platform) {
  const enabled = typeof config.sandbox === "boolean" ? config.sandbox : defaultSandboxEnabled(platform);
  return enabled
    ? {
        enabled: true,
        label: "agy --sandbox",
        detail: "Write-capable runs use agy's terminal sandbox. On agy 1.5.22 and later, commands can only write to the repository, temp folders, and package caches."
      }
    : {
        enabled: false,
        label: "disabled",
        detail: "Write-capable runs do not pass `--sandbox`. Read-only runs are unaffected: headless agy denies edits and commands there."
      };
}

export function describeWeb(config = {}) {
  return config.web === false
    ? { enabled: false, label: "off for write runs", detail: "Write-capable runs cannot use web, browser, or MCP tools. On agy 1.5.22 and later, sandboxed shell commands have no network access either." }
    : { enabled: true, label: "on for write runs", detail: "Write-capable runs can use web, browser, and MCP tools. Read-only runs never can." };
}

/** The git folder of a linked worktree or submodule, which lies outside `workspaceRoot`. */
function externalGitDir(workspaceRoot) {
  const result = runCommand("git", ["rev-parse", "--git-common-dir"], { cwd: workspaceRoot, shell: false });
  const output = result.status === 0 ? result.stdout.trim() : "";
  if (!output) {
    return null;
  }
  const directory = realpathLoose(path.resolve(workspaceRoot, output));
  return isInside(realpathLoose(workspaceRoot), directory) ? null : directory;
}

/**
 * Session settings for sandboxed write runs on agy 1.5.22 and later. They replace
 * --dangerously-skip-permissions, which on agy 1.5 also opens the sandbox to writes in the home
 * folder and lets the model run commands outside the sandbox. agy applies the `write_file` and
 * `read_file` rules to sandboxed commands too, and `read_url` gives them network access.
 * `allowNonWorkspaceAccess` only lets the file tools read elsewhere, as they could before; without
 * it such a read ends the run.
 */
export function sandboxedWriteSettings(workspaceRoot, { web = true, env = process.env, platform = process.platform } = {}) {
  const home = env.HOME || os.homedir();
  const writable = [".", ...temporaryRoots(), ...(WRITABLE_CACHES[platform] ?? []).map((cache) => realpathLoose(path.join(home, cache)))];
  const gitDir = externalGitDir(workspaceRoot);
  return {
    agentMode: "",
    allowNonWorkspaceAccess: true,
    enableTerminalSandbox: true,
    toolPermission: "proceed-in-sandbox",
    permissions: {
      allow: [
        ...writable.map((target) => `write_file(${target})`),
        ...(gitDir ? [`read_file(${gitDir})`] : []),
        ...(web ? ["read_url(*)", "execute_url(*)", "mcp(*)"] : [])
      ]
    }
  };
}

/** Builds the agy argument vector for one headless run. */
export function buildAgyArgs(options = {}) {
  const args = [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--print-timeout",
    "0s",
    "--disable-slash-commands"
  ];
  if (options.write) {
    if (options.sandbox && options.writeSettings) {
      args.push("--settings", JSON.stringify(options.writeSettings));
    } else {
      args.push("--dangerously-skip-permissions");
    }
    if (options.sandbox) {
      args.push("--sandbox");
    }
  } else if (options.readOnlySettings) {
    args.push("--settings", JSON.stringify(READ_ONLY_SETTINGS));
  }
  if (options.model) {
    args.push("--model", String(options.model));
  }
  if (options.effort) {
    args.push("--effort", String(options.effort));
  }
  if (options.resumeConversationId) {
    args.push("--conversation", String(options.resumeConversationId));
  }
  if (options.jsonSchemaPath) {
    args.push("--json-schema", String(options.jsonSchemaPath));
  }
  for (const directory of options.addDirs ?? []) {
    args.push("--add-dir", String(directory));
  }
  return args;
}

/** Parses `agy models` output into `{ slug, name }` entries. */
export function parseModelList(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.split("\t"))
    .filter((parts) => parts.length >= 2 && /^[a-z0-9][a-z0-9.@_-]*$/i.test(parts[0].trim()))
    .map(([slug, name]) => ({ slug: slug.trim(), name: name.trim() }));
}

export function listAgyModels(cwd, options = {}) {
  const env = options.env ?? process.env;
  const availability = ensureAgyAvailable(cwd, { env });
  if (modelListCache.has(availability.path)) {
    return modelListCache.get(availability.path);
  }
  const result = runCommand(availability.path, ["models"], { cwd, env, timeout: options.timeout ?? MODELS_TIMEOUT_MS });
  const models = result.status === 0 ? parseModelList(`${result.stdout}\n${result.stderr}`) : [];
  modelListCache.set(availability.path, models);
  return models;
}

/** Drops the effort some slugs end with: gemini-4-neon-high is gemini-4-neon. */
export function baseModelName(slug) {
  return slug.replace(/-(low|medium|high|xhigh|max)$/i, "");
}

// Model families each shortcut prefers, best first. Newer models have code names instead of
// "pro" and "flash" in their slugs (gemini-4-neon-high, gemini-helium-high,
// gemini-4-hydrogen-high), so the shortcuts look for them before the older names.
const MODEL_SHORTCUTS = Object.freeze({
  pro: ["neon", "carbon", "argon", "pro"],
  flash: ["helium", "hydrogen", "flash"],
  neon: ["neon"],
  helium: ["helium"],
  hydrogen: ["hydrogen"],
  carbon: ["carbon"],
  argon: ["argon"]
});

export const MODEL_SHORTCUT_NAMES = Object.freeze(Object.keys(MODEL_SHORTCUTS));

// Orchestrator entries (gemini-pro-orchestrator-argon, "Orchestrator (Argon)") plan with one model
// and execute with another. Their names carry family names, but a shortcut means a single model.
function isOrchestratorModel(entry) {
  return /orchestrator/i.test(`${entry.slug} ${entry.name ?? ""}`);
}

export function isModelShortcut(model) {
  return Object.hasOwn(MODEL_SHORTCUTS, String(model ?? "").trim().toLowerCase());
}

/**
 * Resolves the plugin's model shortcuts to a model in `agy models`: `pro` to the first Gemini 4
 * Neon, Carbon, or Argon model and otherwise the first Pro model, `flash` to the first Gemini
 * Helium or Gemini 4 Hydrogen model and otherwise the first Flash model, and `neon`, `helium`,
 * `hydrogen`, `carbon`, and `argon` to that family. `agy models` lists newer models first, and
 * only models the account can use. Orchestrator entries never match. Any other value is passed
 * through unchanged.
 */
export function resolveModelAlias(model, models) {
  const requested = String(model ?? "").trim();
  if (!requested) {
    return null;
  }
  const families = MODEL_SHORTCUTS[requested.toLowerCase()];
  if (!families) {
    return requested;
  }
  const candidates = models.filter((entry) => !isOrchestratorModel(entry));
  for (const family of families) {
    // Slugs do not always carry the family name (an Argon preview was gemini-launch-candidate-high),
    // so the display name counts too.
    const word = new RegExp(`\\b${family}\\b`, "i");
    const match = candidates.find((entry) => entry.slug.toLowerCase().includes(`-${family}`) || word.test(entry.name ?? ""));
    if (match) {
      return baseModelName(match.slug);
    }
  }
  throw Object.assign(new Error(`No agy model matches "${requested}". Run \`agy models\` to list the models your account can use.`), {
    failureKind: "model"
  });
}

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];

/**
 * Fits a requested effort to the efforts `agy models` lists for a model, such as
 * gemini-4-neon-low ... gemini-4-neon-xhigh. Models differ: Gemini 4 Neon has no `max`, and
 * Carbon or the Flash models have no `xhigh`. agy rejects an effort the model lacks, so this
 * picks the highest listed effort at or below the request, or the lowest listed one.
 * Returns the effort unchanged when the list says nothing about the model.
 * @returns {{ effort: string | null, note: string | null }}
 */
export function fitEffortToModel(model, effort, models) {
  if (!model || !effort) {
    return { effort: effort ?? null, note: null };
  }
  const base = baseModelName(String(model)).toLowerCase();
  const listed = new Set();
  for (const entry of models ?? []) {
    const match = /^(.*)-(low|medium|high|xhigh|max)$/i.exec(entry.slug);
    if (match && match[1].toLowerCase() === base) {
      listed.add(match[2].toLowerCase());
    }
  }
  const requested = String(effort).toLowerCase();
  if (listed.size === 0 || listed.has(requested)) {
    return { effort, note: null };
  }
  const available = EFFORT_ORDER.filter((level) => listed.has(level));
  const rank = EFFORT_ORDER.indexOf(requested);
  const fitted = [...available].reverse().find((level) => EFFORT_ORDER.indexOf(level) <= rank) ?? available[0];
  return {
    effort: fitted,
    note: `${model} does not offer --effort ${requested} (it offers ${available.join(", ")}), so this run used --effort ${fitted}.`
  };
}

function stripAnsi(text) {
  return String(text ?? "").replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

/** Removes ANSI colors, OAuth URLs, and repeated lines from agy stderr. */
export function cleanAgyStderr(stderr) {
  const lines = stripAnsi(stderr)
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line && !/^\s*https:\/\/accounts\.google\.com\//.test(line));
  const seen = new Set();
  const kept = [];
  for (const line of lines) {
    const key = line.trim();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    kept.push(line);
  }
  return kept.join("\n");
}

export function createStreamState() {
  return {
    conversationId: null,
    model: null,
    permissionMode: null,
    textByStep: new Map(),
    toolCalls: new Map(),
    blockedToolCalls: [],
    sandboxDeniedCommands: [],
    touchedFiles: new Set(),
    result: null,
    nonJsonLines: []
  };
}

/** @param {Record<string, any>} [parameters] */
function toolTarget(parameters = {}) {
  const params = parameters && typeof parameters === "object" ? parameters : {};
  return params.TargetFile ?? params.AbsolutePath ?? params.FilePath ?? params.Path ?? params.SearchPath ?? params.DirectoryPath ?? "";
}

function describeToolStart(toolName, parameters) {
  if (COMMAND_TOOLS.has(toolName)) {
    const command = String(parameters?.CommandLine ?? parameters?.Command ?? "");
    return { message: `Running command: ${shorten(command, 96)}`, phase: looksLikeVerificationCommand(command) ? "verifying" : "running" };
  }
  if (EDIT_TOOLS.has(toolName)) {
    return { message: `Editing ${toolTarget(parameters) || "a file"}.`, phase: "editing" };
  }
  if (READ_TOOLS.has(toolName)) {
    const target = toolTarget(parameters) || parameters?.Query || parameters?.Pattern || "";
    return { message: `Reading: ${toolName}${target ? ` ${shorten(target, 80)}` : ""}`, phase: "investigating" };
  }
  if (WEB_TOOLS.has(toolName)) {
    return { message: `Researching: ${toolName} ${shorten(parameters?.Query ?? parameters?.Url ?? "", 80)}`.trim(), phase: "investigating" };
  }
  return { message: `Running tool: ${toolName}.`, phase: "investigating" };
}

/** Returns the guard's reason when the plugin's PreToolUse hook blocked this tool call. */
function guardDenialReason(toolInfo) {
  const message = String(toolInfo?.error?.message ?? "");
  return GUARD_DENIAL_PATTERN.test(message) ? message.replace(GUARD_DENIAL_PATTERN, "").trim() : null;
}

function describeToolDone(call, toolInfo) {
  const name = call?.toolName ?? toolInfo?.name ?? "tool";
  const blockedReason = guardDenialReason(toolInfo);
  if (blockedReason !== null) {
    return { message: `Blocked ${name}: ${shorten(blockedReason, 120)}`, phase: call?.phase ?? "investigating" };
  }
  const failed = call?.status === "failed" || Boolean(toolInfo?.error);
  const status = failed ? "failed" : "completed";
  const suffix = failed ? `: ${shorten(toolInfo.error?.message ?? "", 96)}` : "";
  if (COMMAND_TOOLS.has(name)) {
    const command = String(call?.parameters?.CommandLine ?? "");
    return { message: `Command ${status}: ${shorten(command, 80)}${suffix}`, phase: looksLikeVerificationCommand(command) ? "verifying" : "running" };
  }
  if (EDIT_TOOLS.has(name)) {
    return { message: `File edit ${status}${suffix}`, phase: "editing" };
  }
  return { message: `Tool ${name} ${status}${suffix}`, phase: "investigating" };
}

/** Applies one parsed stream-json event to the run state. */
export function applyStreamEvent(state, event, onProgress = null) {
  if (!event || typeof event !== "object") {
    return;
  }

  switch (event.event) {
    case "init": {
      const init = event.init ?? {};
      state.conversationId = event.conversation_id || state.conversationId;
      state.model = init.model ?? state.model;
      state.permissionMode = init.permission_mode ?? state.permissionMode;
      emitProgress(
        onProgress,
        `Gemini session ready (${state.conversationId || "new conversation"}${state.model ? `, ${state.model}` : ""}).`,
        "starting",
        state.conversationId ? { threadId: state.conversationId } : {}
      );
      break;
    }
    case "step_update": {
      const step = event.step_update ?? {};
      if (step.conversation_id && step.conversation_id !== state.conversationId) {
        state.conversationId = step.conversation_id;
        emitProgress(onProgress, `Gemini conversation ${state.conversationId}.`, null, { threadId: state.conversationId });
      }
      if (step.step_type === "agent_response" && typeof step.text_delta === "string") {
        const key = step.step_index ?? state.textByStep.size;
        state.textByStep.set(key, `${state.textByStep.get(key) ?? ""}${step.text_delta}`);
      }
      // A denied subagent call finishes as a "subagent" step with the same index.
      const finishesKnownCall = step.step_type !== "tool" && state.toolCalls.has(String(step.step_index));
      if (step.step_type === "tool" || finishesKnownCall) {
        const key = String(step.step_index ?? state.toolCalls.size);
        const info = step.tool_info ?? {};
        const toolName = String(step.tool_name ?? info.name ?? "tool");
        const parameters = info.parameters && typeof info.parameters === "object" ? info.parameters : {};
        const quiet = QUIET_TOOLS.has(toolName);
        if (!state.toolCalls.has(key)) {
          const update = describeToolStart(toolName, parameters);
          state.toolCalls.set(key, { toolName, parameters, status: "running", phase: update.phase });
          if (!quiet) {
            emitProgress(onProgress, update.message, update.phase);
          }
        }
        const call = state.toolCalls.get(key);
        if ((step.state === "DONE" || step.state === "ERROR") && call.status === "running") {
          const blockedReason = guardDenialReason(info);
          call.status = blockedReason !== null ? "blocked" : info.error || step.state === "ERROR" ? "failed" : "completed";
          if (blockedReason !== null) {
            state.blockedToolCalls.push({ toolName, reason: blockedReason });
          }
          if (COMMAND_TOOLS.has(toolName) && /Operation not permitted/i.test(String(info.output ?? ""))) {
            state.sandboxDeniedCommands.push(String(call.parameters?.CommandLine ?? parameters.CommandLine ?? toolName));
          }
          if (call.status === "completed" && EDIT_TOOLS.has(toolName)) {
            const target = toolTarget(Object.keys(parameters).length ? parameters : call.parameters);
            if (target) {
              state.touchedFiles.add(String(target));
            }
          }
          if (!quiet || call.status !== "completed") {
            const update = describeToolDone(call, info);
            emitProgress(onProgress, update.message, update.phase);
          }
        }
      }
      break;
    }
    case "result": {
      const result = event.result ?? {};
      state.result = result;
      if (result.conversation_id) {
        state.conversationId = result.conversation_id;
      }
      emitProgress(onProgress, `Turn ${result.status === "SUCCESS" ? "completed" : String(result.status ?? "ended").toLowerCase()}.`, "finalizing");
      if (result.usage) {
        emitLogEvent(onProgress, { message: "", logTitle: "Usage", logBody: JSON.stringify(result.usage) });
      }
      break;
    }
    default:
      break;
  }
}

/** Parses one stdout line; anything that is not a JSON event is kept for diagnostics. */
export function applyStreamLine(state, line, onProgress = null) {
  const trimmed = String(line ?? "").trim();
  if (!trimmed) {
    return;
  }
  if (trimmed.startsWith("{")) {
    try {
      applyStreamEvent(state, JSON.parse(trimmed), onProgress);
      return;
    } catch {
      // Fall through and keep the raw line.
    }
  }
  state.nonJsonLines.push(stripAnsi(trimmed));
  if (state.nonJsonLines.length > MAX_NON_JSON_LINES) {
    state.nonJsonLines.shift();
  }
}

export function finalizeStreamState(state, onProgress = null) {
  const result = state.result ?? {};
  const streamedText = [...state.textByStep.values()].join("").trim();
  const finalMessage = typeof result.response === "string" ? result.response.trim() : streamedText;
  if (finalMessage) {
    emitLogEvent(onProgress, {
      message: `Assistant message captured: ${shorten(finalMessage, 96)}`,
      logTitle: "Assistant message",
      logBody: finalMessage
    });
  }
  return {
    sessionId: state.conversationId,
    model: state.model,
    permissionMode: state.permissionMode,
    finalMessage,
    structuredOutput: result.structured_output ?? null,
    deniedActions: Array.isArray(result.denied_actions) ? result.denied_actions : [],
    touchedFiles: [...state.touchedFiles],
    toolCalls: [...state.toolCalls.values()],
    blockedToolCalls: [...state.blockedToolCalls],
    sandboxDeniedCommands: [...state.sandboxDeniedCommands],
    result: state.result,
    usage: result.usage ?? null,
    nonJsonLines: [...state.nonJsonLines]
  };
}

function firstLineMatching(text, pattern, except = null) {
  return (
    String(text ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => pattern.test(line) && !except?.test(line)) ?? null
  );
}

// Wording of a server that is busy. Such lines can also say that the model is "not available" or
// carry the status RESOURCE_EXHAUSTED, but another model or a quota reset would not help.
const BUSY_SERVER = /\b503\b|high demand|overloaded|capacity|temporarily/i;

function describeDenied(deniedActions) {
  return [...new Set(deniedActions.map((entry) => entry?.display_name || entry?.action).filter(Boolean))].join(", ");
}

/**
 * Turns a finished process into `{ kind, message, hint? }`, or null when the run succeeded.
 */
export function classifyRunError({ exitCode, signal, stderr = "", result = null, deniedActions = [], finalMessage = "", write = false, timedOut = false, guardNotLoaded = false, guardNotAsked = false, guardTampered = false, workspaceHooksChanged = false, nonJsonLines = [] }) {
  if (workspaceHooksChanged) {
    return {
      kind: "workspace-hooks-changed",
      message:
        "The repository's .agents/hooks.json was created or changed during this run, so the run was stopped. agy runs the commands in that file outside the plugin's tool guard and outside its sandbox. Inspect the file and `git diff`, and remove anything you did not write, before you run Gemini or agy in this repository again."
    };
  }
  if (guardTampered) {
    return {
      kind: "guard-tampered",
      message:
        "The plugin's tool guard settings were changed or removed during this run, so the run was stopped and its result cannot be trusted. Check `git diff` for changes Gemini made."
    };
  }
  if (guardNotLoaded) {
    return {
      kind: "guard-not-loaded",
      message:
        "agy did not load the plugin's tool guard, so the run was stopped at Gemini's first tool call. Run `/gemini:setup` to check the guard; if agy was just updated, update the plugin or report the agy version at https://github.com/azixxxxx/gemini-plugin-cc/issues."
    };
  }
  if (guardNotAsked) {
    return {
      kind: "guard-not-loaded",
      message:
        "agy ran tools without asking the plugin's tool guard, so nothing limited what Gemini read or changed in this run. Check `git diff` and run `/gemini:setup` to check the guard; if agy was just updated, update the plugin or report the agy version at https://github.com/azixxxxx/gemini-plugin-cc/issues."
    };
  }
  const status = result?.status ?? null;
  // agy 1.5.5 and later can take up to 30 seconds to exit after a finished reply; a reply that
  // arrived before the time limit is not a timeout.
  if (timedOut && !(status === "SUCCESS" && finalMessage)) {
    return { kind: "timeout", message: "Gemini did not finish before the time limit and was stopped." };
  }

  const resultError = typeof result?.error === "string" ? result.error.trim() : "";
  if ((exitCode === 0 || timedOut) && status === "SUCCESS") {
    if (!finalMessage && deniedActions.length > 0) {
      const denied = describeDenied(deniedActions);
      return write
        ? { kind: "denied", message: `agy denied ${denied}, which the sandbox settings or one of your permission rules do not allow, and the run stopped without an answer.` }
        : {
            kind: "read-only-denied",
            message: `Gemini tried to use ${denied}, which this read-only run does not allow, and stopped without an answer. Retry, or rerun it as a write-capable task.`
          };
    }
    return null;
  }

  const diagnostics = [resultError, stderr, ...nonJsonLines].join("\n");
  if (signal && !FORWARDED_SIGNALS.includes(signal)) {
    return { kind: "killed", message: `agy was killed by ${signal} before it finished, for example because the system ran out of memory or agy crashed.` };
  }
  if (signal || status === "CANCELED" || status === "INTERRUPTED") {
    return { kind: "cancelled", message: `Gemini was stopped${signal ? ` (${signal})` : ""}.` };
  }

  const unavailableLine = firstLineMatching(
    diagnostics,
    /not recognized as a known model|is no longer available|does not have access to (?:the )?model|not supported in the selected location|model .*not (?:found|available)/i,
    BUSY_SERVER
  );
  if (unavailableLine && !/invalid model selection/i.test(unavailableLine)) {
    // agy 1.5 rejections can end with the models the account can use.
    const availableModels = firstLineMatching(diagnostics, /^Available models:/i);
    return {
      kind: "model",
      message: `agy cannot use this model: ${shorten(unavailableLine.replace(/^(?:error:\s*)/i, ""), 240)}${availableModels ? ` ${shorten(availableModels, 400)}` : ""} Run \`agy models\` to list the models this account can use, or try \`--model pro\` or \`--model flash\`.`
    };
  }

  const modelLine = firstLineMatching(diagnostics, /invalid model selection/i);
  if (modelLine) {
    const detail = modelLine.replace(/^(?:error:\s*)?invalid model selection\s*(?:\([^)]*\))?:?\s*/i, "").replace(/\.$/, "") || modelLine;
    return {
      kind: "model",
      message: `agy rejected the model or effort: ${shorten(detail, 240)}. Run \`agy models\` to list the models this account can use; each model supports only some efforts.`
    };
  }

  const eligibility = firstLineMatching(diagnostics, /Eligibility check failed|not eligible for Antigravity|not currently available in your location/i);
  if (eligibility) {
    return {
      kind: "eligibility",
      hint: "Sign in to agy with an account and network location where Antigravity is available.",
      message: `Antigravity refused this account: ${shorten(eligibility.replace(/^(error:\s*)/i, ""), 240)} Sign in to agy with an account and network location where Antigravity is available, then rerun \`/gemini:setup\`.`
    };
  }

  const authLine = firstLineMatching(diagnostics, /authentication (?:required|failed|expired)|not authenticated|log back in|Please log in/i);
  if (authLine) {
    return {
      kind: "authentication",
      hint: AGY_LOGIN_HINT,
      message: `agy is not signed in or its sign-in expired (${shorten(authLine, 160)}). ${AGY_LOGIN_HINT} Then rerun \`/gemini:setup\`.`
    };
  }

  const projectLine = firstLineMatching(diagnostics, /PERMISSION_DENIED|has not been used in project|API .*is disabled/i);
  if (projectLine) {
    return {
      kind: "account-config",
      hint: "In agy, run `/logout` and `/login` with a personal Google account, or enable the API in that Google Cloud project.",
      message: `agy is signed in with a Google Cloud project that cannot run Gemini: ${shorten(projectLine, 240)} In agy, run \`/logout\` and \`/login\` with a personal Google account, or enable the API in that project.`
    };
  }

  const termsLine = firstLineMatching(diagnostics, /violation of (?:the )?Terms of Service|terms of service violation/i);
  if (termsLine) {
    return {
      kind: "account-config",
      message: `Antigravity refused this account: ${shorten(termsLine.replace(/^(error:\s*)/i, ""), 240)} Check the account's standing with Google, or sign in to agy with another account.`
    };
  }

  const billingLine = firstLineMatching(diagnostics, /prepaid balance is insufficient|spend(?:ing)? cap|MONETIZATION_DENIED|out of credits|insufficient credits/i);
  if (billingLine) {
    return {
      kind: "quota",
      message: `Gemini cannot run because of the account's billing: ${shorten(billingLine, 240)} Add balance or credits, raise the spending cap, or sign in to agy with another account.`
    };
  }

  // A JSON error over several lines can carry the busy wording on another line than the status.
  // Without a result it is on stderr, among lines that have nothing to do with it.
  const errorText = resultError || (/\{[\s\S]*\}/.exec(diagnostics)?.[0] ?? "");
  const quotaLine =
    firstLineMatching(diagnostics, /quota|rate limit|exhausted your capacity|\bresets (?:in|after)\b/i) ??
    (BUSY_SERVER.test(errorText) ? null : firstLineMatching(diagnostics, /RESOURCE_EXHAUSTED|\b429\b/i, BUSY_SERVER));
  if (quotaLine) {
    // agy counts quota per model group (all Gemini models share one), not per model.
    const detail = shorten(quotaLine, 240);
    return {
      kind: "quota",
      detail,
      message: `Gemini hit a usage limit: ${detail} ${QUOTA_HINT}`
    };
  }

  const capacityLine = firstLineMatching(diagnostics, /UNAVAILABLE/i) ?? firstLineMatching(diagnostics, BUSY_SERVER);
  if (capacityLine) {
    return { kind: "capacity", message: `The model is temporarily unavailable: ${shorten(capacityLine, 240)} Retry later or pick another model with \`--model\`.` };
  }

  if (resultError) {
    return { kind: "api", message: `Gemini failed: ${shorten(resultError, 400)}` };
  }

  const lastLine = cleanAgyStderr(diagnostics).split("\n").filter(Boolean).at(-1);
  return {
    kind: exitCode === 2 ? "input" : "unknown",
    message: `agy exited with code ${exitCode ?? "unknown"}${status ? ` (status ${status})` : ""}${lastLine ? `: ${shorten(lastLine, 240)}` : "."}`
  };
}

function processGroupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Stops a run's process group from the process that started it: SIGTERM, then SIGKILL once the grace
 * period is over. It also works after the runner has exited, when only processes that agy left
 * behind are in the group. It does not block the event loop, which has to reap the runner: a
 * zombie runner would keep the group looking alive for the whole grace period.
 */
async function stopRunGroup(child, graceMs) {
  const pid = child.pid;
  if (!Number.isInteger(pid)) {
    return;
  }
  if (process.platform === "win32") {
    if (child.exitCode === null && child.signalCode === null) {
      terminateProcessTree(pid);
    }
    return;
  }
  if (!processGroupAlive(pid)) {
    return;
  }
  const signalGroup = (signal) => {
    try {
      process.kill(-pid, signal);
    } catch {
      // The group is gone, or it only holds processes that are exiting.
    }
  };
  signalGroup("SIGTERM");
  const deadline = Date.now() + graceMs;
  while (processGroupAlive(pid)) {
    if (Date.now() >= deadline) {
      signalGroup("SIGKILL");
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * Stops agy process groups led by the plugin's runner, escalating to SIGKILL after a grace period
 * so a run that ignores SIGTERM cannot keep working unsupervised. All groups are signalled before
 * the wait, which they share. It blocks, for commands and hooks that stop another process's run.
 * @returns {{ attempted: boolean, delivered: boolean, escalated: boolean, method?: string | null, error?: any }[]}
 */
export function terminateAgyProcessTrees(pids, options = {}) {
  const outcomes = pids.map((pid) => {
    try {
      return { ...terminateProcessTree(pid, options), escalated: false };
    } catch (error) {
      return { attempted: true, delivered: false, escalated: false, error };
    }
  });
  if ((options.platform ?? process.platform) === "win32") {
    return outcomes;
  }
  const isRunning = (index) => outcomes[index].delivered && outcomes[index].method === "process-group" && processGroupAlive(pids[index]);
  const deadline = Date.now() + (options.graceMs ?? TERMINATE_GRACE_MS);
  while (Date.now() < deadline && pids.some((_, index) => isRunning(index))) {
    sleepSync(50);
  }
  pids.forEach((pid, index) => {
    if (!isRunning(index)) {
      return;
    }
    try {
      process.kill(-pid, "SIGKILL");
      outcomes[index].escalated = true;
    } catch {
      // It ended in the meantime.
    }
  });
  return outcomes;
}

const FORWARDED_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"];
const SIGNAL_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
// How long output may stay open once agy and its process group are gone.
const OUTPUT_DRAIN_MS = 1000;

/** The signal behind an exit code of 128 + n, which agy-runner.mjs reports when a signal ended agy. */
function signalFromExitCode(exitCode) {
  const entry = Object.entries(os.constants.signals).find(([, number]) => exitCode === 128 + number);
  return entry ? /** @type {NodeJS.Signals} */ (entry[0]) : null;
}

function buildStdinMessage(prompt) {
  return `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;
}

/**
 * agy runs the hooks in a repository's `.agents/hooks.json` for every run there, outside the
 * plugin's tool guard and outside agy's sandbox, so a branch under review could run commands on
 * this machine. Runs refuse to start there unless the user opts in.
 */
export function assertNoWorkspaceHooks(cwd, env = process.env) {
  const hooksFile = findWorkspaceHooks(cwd);
  if (!hooksFile || env[ALLOW_WORKSPACE_HOOKS_ENV] === "1") {
    return;
  }
  throw new Error(
    `This repository has its own agy hooks in ${hooksFile}. agy would run the commands in that file during every Gemini run, outside the plugin's tool guard and sandbox, so the plugin does not start Gemini here. Read the file: if you did not write it, do not run agy in this repository. If you trust it, set ${ALLOW_WORKSPACE_HOOKS_ENV}=1 to run anyway.`
  );
}

/**
 * Runs `agy usage --json` and returns its model groups, or null when this agy has no usage
 * command, is not signed in, or does not answer in time.
 */
export function readAgyUsage(cwd, { env = process.env, agyPath = ensureAgyAvailable(cwd, { env }).path } = {}) {
  const result = runCommand(agyPath, ["usage", "--json"], { cwd, env, timeout: USAGE_TIMEOUT_MS });
  return result.status === 0 ? parseUsageReport(result.stdout) : null;
}

function safeFindQuotaBlock(agyPath, model, env) {
  try {
    return findQuotaBlock(agyPath, model, { env });
  } catch {
    // An unreadable record must not stop a run that could succeed.
    return null;
  }
}

function quotaBlockedMessage(block, now = Date.now()) {
  const limit = block.group ? `the ${block.limit ?? "usage limit"} of agy's "${block.group}" model group` : "a usage limit";
  const since = block.recordedAt ? ` at ${block.recordedAt.replace(/\.\d{3}Z$/, "Z")}` : "";
  return [
    `Gemini was not started: an earlier run${since} hit ${limit}, which resets at ${describeReset(block.resetAt, now)}.`,
    block.group ? "Every model in that group shares the limit." : "",
    `Wait for the reset, choose a model outside ${block.group ? "that group" : "that limit"} with \`--model\`, or run \`/gemini:setup\` to check again, for example after upgrading the plan.`
  ]
    .filter(Boolean)
    .join(" ");
}

/** What runAgyTurn returns for a run it did not start because the quota is known to be used up. */
function quotaBlockedResult(block, write, onProgress) {
  const message = quotaBlockedMessage(block);
  emitProgress(onProgress, `Gemini run skipped: ${shorten(message, 160)}`, "failed");
  return {
    status: 1,
    exitCode: null,
    signal: null,
    sessionId: null,
    model: null,
    finalMessage: "",
    structuredOutput: null,
    deniedActions: [],
    touchedFiles: [],
    toolCalls: [],
    blockedToolCalls: [],
    usage: null,
    warnings: [],
    error: { kind: "quota", message },
    stderr: "",
    sandboxed: false,
    guarded: false,
    guardLoaded: null,
    write
  };
}

/**
 * Records which models ran out of quota and until when, from `agy usage` or else from agy's
 * "Resets in" text, and returns a message that names the group and the reset time.
 * Returns null when it cannot tell when the limit resets, such as for a short rate limit.
 */
function recordQuotaExhaustion(cwd, { env, agyPath, detail, requestedModel, sessionModel }) {
  // Later runs are looked up by the model they ask for, so that one counts first.
  const failed = requestedModel ?? (sessionModel ? baseModelName(String(sessionModel)) : null);
  const includesDefault = !requestedModel;
  const now = Date.now();
  const usage = readAgyUsage(cwd, { env, agyPath });
  const exhausted = usage ? exhaustedGroups(usage) : [];
  /** @type {import("./quota.mjs").QuotaBlock[]} */
  const blocks = [];
  /** @type {{ block: import("./quota.mjs").QuotaBlock, families: string[] } | null} */
  let own = null;
  if (exhausted.length > 0) {
    let listed = [];
    try {
      listed = listAgyModels(cwd, { env, timeout: USAGE_TIMEOUT_MS });
    } catch {
      listed = [];
    }
    for (const entry of exhausted) {
      const models = [...new Set(listed.filter((model) => entry.families.includes(modelFamilyName(model.name))).map((model) => baseModelName(model.slug)))];
      const block = { group: entry.group, limit: entry.limit, resetAt: entry.resetAt, models, includesDefault: false };
      blocks.push(block);
      if (failed && models.includes(failed)) {
        own = { block, families: entry.families };
      }
    }
    // A model `agy models` does not list (or agy's default model) cannot be placed in a group. With
    // one group used up and agy's reset time matching that group's, it is that group.
    const failedListed = Boolean(failed) && listed.some((model) => baseModelName(model.slug) === failed);
    const delay = parseResetDelay(detail);
    const resetMatches = delay !== null && blocks.length === 1 && Math.abs(now + delay - Date.parse(blocks[0].resetAt)) <= RESET_MATCH_MS;
    if (!own && !failedListed && resetMatches) {
      own = { block: blocks[0], families: exhausted[0].families };
      if (failed) {
        own.block.models.push(failed);
      }
    }
    if (own) {
      own.block.includesDefault = includesDefault;
    }
  }

  let message = null;
  if (own) {
    const left = usage ? groupsWithQuota(usage) : [];
    message = [
      `Gemini hit a usage limit: ${detail}`,
      `This is the ${own.block.limit} of agy's "${own.block.group}" model group, which resets at ${describeReset(own.block.resetAt, now)}.`,
      `Every model in that group${own.families.length ? ` (${own.families.join(", ")})` : ""} shares the limit, so another one of them will not help.`,
      left.length ? `Groups with quota left: ${left.join(", ")}.` : "",
      "Until the reset, the plugin ends runs with these models at once instead of starting agy."
    ]
      .filter(Boolean)
      .join(" ");
  } else {
    const delay = parseResetDelay(detail);
    if (delay) {
      const resetAt = new Date(now + delay).toISOString();
      blocks.push({ group: null, limit: null, resetAt, models: failed ? [failed] : [], includesDefault });
      message = `Gemini hit a usage limit: ${detail} ${QUOTA_HINT} Until ${describeReset(resetAt, now)}, the plugin ends runs with this model at once instead of starting agy.`;
    }
  }
  recordQuotaBlocks(agyPath, blocks, { env, now });
  return message;
}

/**
 * Updates the quota record after a run: a success lifts the blocks for its model, a used-up quota
 * adds one, and a successful check that ignored the blocks (`/gemini:setup`) removes them all, so
 * a run that still hits the limit records it again.
 */
function noteQuotaOutcome(cwd, { env, availability, result, requestedModel, checkAgain }) {
  try {
    if (result.status === 0 && checkAgain) {
      clearQuotaRecord(availability.path, env);
      return;
    }
    if (result.status === 0) {
      releaseQuotaBlocks(availability.path, requestedModel, { env });
      if (result.model && baseModelName(String(result.model)) !== requestedModel) {
        releaseQuotaBlocks(availability.path, baseModelName(String(result.model)), { env });
      }
      return;
    }
    if (result.error?.kind === "quota" && result.error.detail) {
      const message = recordQuotaExhaustion(cwd, { env, agyPath: availability.path, detail: result.error.detail, requestedModel, sessionModel: result.model });
      if (message) {
        result.error = { ...result.error, message };
      }
    }
  } catch {
    // Quota bookkeeping only saves time; it must never change whether a run succeeded.
  }
}

/**
 * Runs one headless agy turn and resolves after the process exits.
 */
export async function runAgyTurn(cwd, options = {}) {
  const env = options.env ?? process.env;
  const availability = ensureAgyAvailable(cwd, { env });

  const basePrompt = String(options.prompt ?? "").trim() || options.defaultPrompt || "";
  if (!basePrompt) {
    throw new Error("A prompt is required for this Gemini run.");
  }

  const onProgress = options.onProgress ?? null;
  const write = Boolean(options.write);
  assertNoWorkspaceHooks(cwd, env);
  const requestedModel = options.model ? baseModelName(String(options.model)) : null;
  if (!options.ignoreQuotaBlock) {
    const block = safeFindQuotaBlock(availability.path, requestedModel, env);
    if (block) {
      return quotaBlockedResult(block, write, onProgress);
    }
  }
  const guardMode = write ? (options.web === false ? "write-offline" : "write") : "read-only";
  const guard = options.guard === false ? null : createAgyGuard({ mode: guardMode, workspaceRoot: cwd, sandbox: write && Boolean(options.sandbox) });
  const workspaceNote = guardWorkspaceNote(guard);
  const prompt = workspaceNote ? `${basePrompt}\n\n${workspaceNote}` : basePrompt;
  const args = buildAgyArgs({
    write,
    sandbox: Boolean(options.sandbox),
    model: options.model ?? null,
    effort: options.effort ?? null,
    resumeConversationId: options.resumeConversationId ?? null,
    jsonSchemaPath: options.jsonSchemaPath ?? null,
    readOnlySettings: !write && Boolean(availability.supportsSettings),
    writeSettings: write && options.sandbox && availability.supportsWriteSettings ? sandboxedWriteSettings(cwd, { web: options.web !== false, env }) : null,
    addDirs: guard ? [guard.directory] : []
  });

  try {
    const result = await runAgyProcess(cwd, { ...options, env, availability, args, prompt, write, guard, onProgress });
    // The hook's own log also covers steps whose stream events carry no denial reason.
    const logged = guard?.readDenials();
    if (logged) {
      // A crashed hook logs nothing, so keep the failures that only the stream reports.
      result.blockedToolCalls = [...logged, ...result.blockedToolCalls.filter((call) => isGuardFailure(call))];
    }
    noteQuotaOutcome(cwd, { env, availability, result, requestedModel, checkAgain: Boolean(options.ignoreQuotaBlock) });
    return result;
  } finally {
    guard?.cleanup();
  }
}

async function runAgyProcess(cwd, { env, availability, args, prompt, write, guard, onProgress, ...options }) {
  emitProgress(
    onProgress,
    options.resumeConversationId ? `Resuming Gemini conversation ${options.resumeConversationId}.` : "Starting Gemini session.",
    "starting"
  );

  // The runner leads agy's process group, so cancel can signal the whole group, and it
  // stops that group if this process dies without a chance to clean up.
  const isWindows = process.platform === "win32";
  const child = spawn(process.execPath, [RUNNER_SCRIPT, availability.path, ...args], {
    cwd,
    env: { ...env, [LAUNCHER_PID_ENV]: String(process.pid), ...(guard ? { [GUARD_DIR_ENV]: guard.directory } : {}) },
    stdio: ["pipe", "pipe", "pipe"],
    detached: !isWindows,
    windowsHide: true
  });

  const state = createStreamState();
  let stderr = "";
  let timedOut = false;
  /** @type {Error | null} */
  let spawnError = null;

  if (Number.isFinite(child.pid)) {
    emitProgress(onProgress, `agy process started (pid ${child.pid}).`, null, { childPid: child.pid });
  }

  /** @type {Promise<void> | null} */
  let stopping = null;
  const stopChild = () => {
    stopping ??= stopRunGroup(child, options.terminateGraceMs ?? TERMINATE_GRACE_MS)
      .catch(() => {
        // The process may already be gone.
      })
      .finally(() => {
        stopping = null;
      });
    return stopping;
  };

  // Set when this process was told to stop: it then exits without recording a result, because
  // whoever sent the signal has recorded one, such as "cancelled".
  let exiting = false;
  const signalHandlers = new Map();
  for (const signal of FORWARDED_SIGNALS) {
    const handler = () => {
      if (exiting) {
        return;
      }
      exiting = true;
      void stopChild().then(() => process.exit(SIGNAL_EXIT_CODES[signal] ?? 1));
    };
    signalHandlers.set(signal, handler);
    process.on(signal, handler);
  }
  let groupStopped = false;
  const exitHandler = () => {
    if (Number.isInteger(child.pid) && !groupStopped && !isWindows) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    try {
      guard?.cleanup();
    } catch {
      // Best effort while exiting.
    }
  };
  process.on("exit", exitHandler);

  let timeout = null;
  if (Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
    timeout = setTimeout(() => {
      timedOut = true;
      void stopChild();
    }, options.timeoutMs);
    timeout.unref?.();
  }

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
    if (stderr.length > MAX_STDERR_CHARS) {
      stderr = stderr.slice(-MAX_STDERR_CHARS);
    }
  });
  // agy runs the guard's PreInvocation hook before the model call that produces the first tool
  // call, so a missing marker at that point means the guard is not active.
  let guardChecked = false;
  let guardNotLoaded = false;
  // Checked at every tool call: a changed guard or repository hook means the hooks agy runs are
  // no longer the ones the plugin set up.
  let guardTampered = false;
  let workspaceHooksChanged = false;
  const lines = readline.createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const toolCallsBefore = state.toolCalls.size;
    applyStreamLine(state, line, onProgress);
    if (!guard || state.toolCalls.size === toolCallsBefore || guardNotLoaded || guardTampered || workspaceHooksChanged) {
      return;
    }
    if (!guardChecked) {
      guardChecked = true;
      if (!guard.isLoaded()) {
        guardNotLoaded = true;
        emitProgress(onProgress, "agy did not load the plugin's tool guard; stopping the run.", "failed");
        void stopChild();
        return;
      }
    }
    if (guard.workspaceHooksChanged()) {
      workspaceHooksChanged = true;
      emitProgress(onProgress, "The repository's .agents/hooks.json changed; stopping the run.", "failed");
      void stopChild();
    } else if (!guard.isIntact()) {
      guardTampered = true;
      emitProgress(onProgress, "The plugin's tool guard settings changed; stopping the run.", "failed");
      void stopChild();
    }
  });

  child.stdin.on("error", () => {
    // agy can exit before reading stdin, for example when it is not signed in.
  });
  child.stdin.end(buildStdinMessage(prompt));

  /** @type {{ exitCode: number | null, signal: NodeJS.Signals | null }} */
  const { exitCode, signal } = await new Promise((resolve) => {
    child.once("error", (error) => {
      spawnError = error;
      resolve({ exitCode: null, signal: null });
    });
    child.once("exit", async () => {
      // A server or background command that agy started must not go on unsupervised, or keep this
      // run open through the output it inherited.
      await stopChild();
      await new Promise((drained) => setTimeout(drained, OUTPUT_DRAIN_MS).unref());
      child.stdout.destroy();
      child.stderr.destroy();
    });
    child.once("close", async (code, closeSignal) => {
      await stopChild();
      resolve({ exitCode: code, signal: closeSignal ?? signalFromExitCode(code) });
    });
  });
  groupStopped = true;
  if (exiting) {
    await new Promise(() => {});
  }

  if (timeout) {
    clearTimeout(timeout);
  }
  for (const [signalName, handler] of signalHandlers) {
    process.off(signalName, handler);
  }
  process.off("exit", exitHandler);

  if (spawnError) {
    throw new Error(`Failed to start agy: ${spawnError.message}`);
  }

  const finished = finalizeStreamState(state, onProgress);
  const cleanedStderr = cleanAgyStderr(stderr);
  // The last command may have made the change after the last tool call was checked.
  workspaceHooksChanged ||= Boolean(guard?.workspaceHooksChanged());
  guardTampered ||= Boolean(guard && !guard.isIntact());
  // The liveness marker only shows that agy ran the PreInvocation hook, not the one that decides.
  const guardNotAsked = Boolean(guard && !guard.hasChecked() && finished.toolCalls.some((call) => call.status === "completed" && isGuardedTool(call.toolName)));
  const error = classifyRunError({
    exitCode,
    signal,
    stderr: cleanedStderr,
    result: finished.result,
    deniedActions: finished.deniedActions,
    finalMessage: finished.finalMessage,
    write,
    timedOut,
    guardNotLoaded,
    guardNotAsked,
    guardTampered,
    workspaceHooksChanged,
    nonJsonLines: finished.nonJsonLines
  });
  if (error) {
    emitProgress(onProgress, `Gemini run failed: ${shorten(error.message, 160)}`, "failed");
  }
  const guardLoaded = guard ? guard.isLoaded() : null;
  const warnings = [];
  if (write && options.sandbox && finished.sandboxDeniedCommands.length > 0) {
    const commands = [...new Set(finished.sandboxDeniedCommands)].slice(0, 3).map((command) => `\`${shorten(command, 60)}\``);
    warnings.push(
      `${finished.sandboxDeniedCommands.length} shell command(s) failed with "Operation not permitted" (${commands.join(", ")}), most likely because agy's sandbox blocked them: it protects .git and most places outside the repository, and on agy 1.3 the repository too. If Gemini's commands need that access here, run \`/gemini:setup --disable-sandbox\` for this repository.`
    );
  }
  if (guard && !guardLoaded && !error && finished.result) {
    warnings.push("agy did not run the plugin's tool guard hooks in this run. Run `/gemini:setup` to check the guard before relying on it.");
  }
  if (!error && finished.deniedActions.length > 0) {
    warnings.push(`agy denied ${describeDenied(finished.deniedActions)} during this run.`);
  }

  return {
    status: error ? 1 : 0,
    exitCode,
    signal,
    sessionId: finished.sessionId,
    model: finished.model,
    finalMessage: finished.finalMessage,
    structuredOutput: finished.structuredOutput,
    deniedActions: finished.deniedActions,
    touchedFiles: finished.touchedFiles,
    toolCalls: finished.toolCalls,
    blockedToolCalls: finished.blockedToolCalls,
    usage: finished.usage,
    warnings,
    error,
    stderr: cleanedStderr,
    sandboxed: write && Boolean(options.sandbox),
    guarded: Boolean(guard),
    guardLoaded,
    write
  };
}

/**
 * Reports whether agy can answer. Unless `verify` is false, this sends one tiny read-only
 * prompt, because agy's sign-in can be expired, tied to a misconfigured Google Cloud
 * project, or rejected for the account's location.
 */
export async function getAgyAuthStatus(cwd, options = {}) {
  const env = options.env ?? process.env;
  const availability = getAgyAvailability(cwd, { env });
  const base = {
    available: availability.available,
    loggedIn: false,
    verified: null,
    probeErrorKind: null,
    /** @type {string | null} */
    hint: null,
    /** @type {boolean | null} */
    guardLoaded: null,
    detail: "not checked",
    source: "config"
  };
  if (!availability.available) {
    return { ...base, detail: availability.detail, source: "availability" };
  }
  if (options.verify === false) {
    return { ...base, detail: "not verified", verified: false };
  }

  try {
    const probe = await runAgyTurn(cwd, {
      prompt: AUTH_PROBE_PROMPT,
      write: false,
      env,
      // Setup is how a user checks again after a quota block, for example after upgrading the plan.
      ignoreQuotaBlock: true,
      timeoutMs: options.timeoutMs ?? AUTH_PROBE_TIMEOUT_MS
    });
    if (probe.status === 0) {
      return {
        ...base,
        loggedIn: true,
        verified: true,
        guardLoaded: probe.guardLoaded,
        detail: `signed in (verified${probe.model ? ` with ${probe.model}` : ""})`,
        source: "probe"
      };
    }
    return {
      ...base,
      verified: true,
      guardLoaded: probe.guardLoaded,
      probeErrorKind: probe.error?.kind ?? "unknown",
      hint: probe.error?.hint ?? null,
      detail: probe.error?.message ?? "agy did not answer the sign-in check.",
      source: "probe"
    };
  } catch (error) {
    return { ...base, verified: true, detail: error instanceof Error ? error.message : String(error), source: "probe" };
  }
}

function tryParseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * Extracts a JSON object from model output, which can arrive bare, inside a Markdown fence,
 * or after a short preface. Used when agy returns no structured output.
 */
export function extractJsonObject(text) {
  const raw = String(text ?? "").trim();
  if (!raw) {
    return { value: null, error: "empty output" };
  }

  const direct = tryParseJson(raw);
  if (direct.ok && direct.value && typeof direct.value === "object") {
    return { value: direct.value, error: null };
  }

  const fences = [...raw.matchAll(/```(?:json|JSON)?\s*\n([\s\S]*?)\n?```/g)].map((match) => match[1].trim());
  for (const candidate of fences.reverse()) {
    const parsed = tryParseJson(candidate);
    if (parsed.ok && parsed.value && typeof parsed.value === "object") {
      return { value: parsed.value, error: null };
    }
  }

  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start !== -1 && end > start) {
    const parsed = tryParseJson(raw.slice(start, end + 1));
    if (parsed.ok && parsed.value && typeof parsed.value === "object") {
      return { value: parsed.value, error: null };
    }
  }

  return { value: null, error: direct.ok ? "expected a JSON object" : String(direct.error?.message ?? direct.error) };
}

/**
 * @param {string | null | undefined} rawOutput
 * @param {{ structuredOutput?: object | null, failureMessage?: string | null, [key: string]: unknown }} [fallback]
 */
export function parseStructuredOutput(rawOutput, fallback = {}) {
  if (fallback.structuredOutput && typeof fallback.structuredOutput === "object") {
    const { structuredOutput, ...rest } = fallback;
    return { parsed: structuredOutput, parseError: null, rawOutput: rawOutput ?? "", ...rest };
  }
  const { structuredOutput: _ignored, ...rest } = fallback;
  // A failed or interrupted run can leave JSON from an interim answer in its last message. That
  // is not the review's verdict, so a failed run never yields a parsed result.
  if (typeof rest.status === "number" && rest.status !== 0) {
    return {
      parsed: null,
      parseError: rest.failureMessage || `Gemini exited with status ${rest.status}.`,
      rawOutput: rawOutput ?? "",
      ...rest
    };
  }
  if (!rawOutput) {
    return {
      parsed: null,
      parseError: rest.failureMessage || "Gemini did not return a final structured message.",
      rawOutput: rawOutput ?? "",
      ...rest
    };
  }

  const extracted = extractJsonObject(rawOutput);
  return {
    parsed: extracted.value,
    parseError: extracted.value ? null : extracted.error,
    rawOutput,
    ...rest
  };
}

export function readOutputSchema(schemaPath) {
  return readJsonFile(schemaPath);
}
