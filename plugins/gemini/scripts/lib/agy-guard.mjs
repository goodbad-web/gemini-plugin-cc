/**
 * Per-run tool guard for agy.
 *
 * agy has no per-run permission policy, but it runs PreToolUse hooks from a `.agents/hooks.json`
 * in every workspace folder, before its own permission checks. For each run the plugin writes
 * such a file into a folder of its own, where sandboxed commands cannot change it (see
 * chooseGuardParent), and passes that folder with --add-dir. The hook calls
 * `agy-guard-hook.mjs`, which denies the tool call or stays silent:
 *
 * - read-only runs may only view files inside the repository. Everything
 *   else, including web and MCP tools, is denied with a reason, so Gemini keeps working
 *   instead of ending the run on agy's headless auto-deny.
 * - write runs may not run `git commit` or `git push`, use file tools to edit files outside the
 *   repository and temporary folders or inside `.git`, take commands out of agy's sandbox when it
 *   is on, or start subagents, which report back only after a headless run has ended.
 *
 * Because agy also runs the repository's own `.agents/hooks.json`, runs refuse to start in a
 * repository that has one (see agy.mjs), write runs cannot edit it, and the guard blocks every tool
 * call once it differs from when the run started.
 *
 * A silent hook leaves the decision to agy. A hook that fails prints a deny decision instead.
 * A PreInvocation hook marks the guard as loaded, so the companion can stop a run in which agy
 * did not load it.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { PLUGIN_DATA_ENV } from "./state.mjs";

const PLUGIN_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
export const GUARD_HOOK_SCRIPT = path.join(PLUGIN_ROOT, "scripts", "agy-guard-hook.mjs");
export const GUARD_HOOK_NAME = "gemini-plugin-cc-guard";
// agy sorts workspace folders by path and treats the first one as the current directory, so the
// guard folder name sorts late to keep the repository first when both share a parent.
export const GUARD_DIR_PREFIX = "zz-gemini-guard-";
// "write-offline" is a write run with web, browser, and MCP tools turned off for the repository.
export const GUARD_MODES = Object.freeze(["read-only", "write", "write-offline"]);
// Tells agy-runner.mjs which guard folder to remove if the companion dies before it can.
export const GUARD_DIR_ENV = "GEMINI_COMPANION_GUARD_DIR";
const GUARD_HOOK_TIMEOUT_SECONDS = 15;
// The hook appends every denial here, because agy's stream omits the reason for some steps.
const DENIAL_LOG = "denials.jsonl";
// A PreInvocation hook touches this file before every model call, so its absence at the first
// tool call means agy did not load the guard. SessionStart would miss resumed conversations.
const LIVENESS_MARKER = "invoked";
// The PreToolUse hook touches this file for every call it decides.
const CHECKED_MARKER = "checked";
// Larger than any real hooks file; a bigger one is not read.
const MAX_HOOKS_FILE_BYTES = 4 * 1024 * 1024;
const STALE_GUARD_AGE_MS = 24 * 60 * 60 * 1000;
// agy runs the hooks in `.agents/hooks.json` of every workspace folder, the repository's included,
// outside the plugin's control and outside agy's sandbox. See findWorkspaceHooks.
export const WORKSPACE_HOOKS_FILE = path.join(".agents", "hooks.json");
// Lets runs start in a repository that has its own agy hooks, for users who wrote those hooks.
export const ALLOW_WORKSPACE_HOOKS_ENV = "GEMINI_COMPANION_ALLOW_WORKSPACE_HOOKS";
// Claude Code's project files that configure commands it runs: hooks and MCP servers. A write run
// that edits them would run code outside agy's sandbox the next time Claude Code loads them.
const CLAUDE_CODE_EXECUTABLE_CONFIG = Object.freeze([
  path.join(".claude", "settings.json"),
  path.join(".claude", "settings.local.json"),
  ".mcp.json"
]);
// Repository files that other tools run or load on their own, outside agy's sandbox: Claude Code's
// settings and instructions, agy's own folder, editor and dev-container tasks, git hooks managers,
// CI, and package-manager scripts and settings.
const AUTO_RUN_PATTERNS = Object.freeze([
  /^\.claude\//,
  /^\.mcp\.json$/,
  /(?:^|\/)CLAUDE(?:\.local)?\.md$/,
  /^\.agents\//,
  /^\.envrc$/,
  /^\.vscode\//,
  /^\.idea\//,
  /^\.devcontainer\//,
  /^\.github\/workflows\//,
  /^\.husky\//,
  /^\.githooks\//,
  /^\.pre-commit-config\.ya?ml$/,
  /^\.gitattributes$/,
  /(?:^|\/)\.gitmodules$/,
  /(?:^|\/)\.npmrc$/,
  /(?:^|\/)\.yarnrc(?:\.yml)?$/,
  /(?:^|\/)package\.json$/,
  /(?:^|\/)(?:GNU)?[Mm]akefile$/
]);

/**
 * Returns the changed files, relative to the repository root, that other tools run or load on
 * their own, so a write run can point them out for review.
 */
export function findAutoRunFiles(relativePaths) {
  return (Array.isArray(relativePaths) ? relativePaths : [])
    .map((file) => String(file).split(path.sep).join("/"))
    .filter((file) => AUTO_RUN_PATTERNS.some((pattern) => pattern.test(file)));
}

// Package caches that sandboxed commands may write to, outside the repository (see agy.mjs).
export const WRITABLE_CACHES = Object.freeze({ darwin: [".npm", "Library/Caches"], linux: [".npm", ".cache"] });

// agy 1.5 gives Gemini 4 models read_file, write_file, and edit_file. agy 1.3 used view_file,
// write_to_file, and the other names. Keep both.
const READ_ONLY_TOOLS = new Set(["read_file", "view_file", "list_dir", "find_by_name", "grep_search", "finish", "wait", "wait_5_seconds", "list_permissions", "update_steps"]);
const NETWORK_TOOLS = new Set(["read_url_content", "search_web", "open_browser_url", "read_browser_page", "list_browser_pages", "call_mcp_tool", "read_resource", "list_resources", "search_marketplace", "list_plugin_accounts"]);
const EDIT_TOOLS = new Set(["write_file", "edit_file", "write_to_file", "replace_file_content", "multi_replace_file_content", "sed_file", "notebook_edit"]);
// manage_task can send input to a command that is still running; command_status reads its output.
const COMMAND_TOOLS = new Set(["run_command", "send_command_input", "command_status", "manage_task", "notebook_execution"]);
// Arguments that describe a command in prose and must not be read as shell.
const DESCRIPTIVE_ARGS = new Set(["toolSummary"]);
const SUBAGENT_TOOLS = new Set(["define_subagent", "invoke_subagent", "manage_subagents", "browser_subagent", "run_workflow", "swarm"]);
// Known tools that read no repository files. Read-only runs block them, and the review loses
// nothing by it.
const NON_READING_TOOLS = new Set(["ask_question", "ask_permission", "ask_custom_permission", "generate_image", "schedule", "send_message", "manage_inbox", "delete_knowledge"]);
// Subcommands that create commits, move branches to them, or publish them. Plain `git commit` and
// `git push` are the common ones; the others reach the same result.
const GUARDED_GIT_SUBCOMMANDS = new Set([
  "commit",
  "commit-tree",
  "merge",
  "cherry-pick",
  "revert",
  "rebase",
  "am",
  "pull",
  "update-ref",
  "filter-branch",
  "filter-repo",
  "push",
  "send-pack"
]);
// A word that defines a git alias, as in `-c alias.c=commit`, `git config alias.c commit`, or
// GIT_CONFIG_KEY_0=alias.c: the alias could then run any of the subcommands above.
const GIT_ALIAS_DEFINITION = /(?:^|=)alias\./i;
// Global git options that take their value as the next argument.
const GIT_OPTIONS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix", "--attr-source"]);
// Case-insensitive, so `path` or `file_path` count too if agy renames its arguments again.
const PATH_ARG_PATTERN = /(?:path|file|directory|dir|cwd)$/i;
const PATH_LIST_ARG_PATTERN = /(?:paths|files)$/i;
// Tools that always name the file or folder they read. Without a path the guard cannot check one,
// so read-only runs block them rather than let agy decide.
const PATH_READ_TOOLS = new Set(["read_file", "view_file", "list_dir", "find_by_name", "grep_search"]);
// Queues agent work for later, outside this run and its guard.
const DEFERRED_WORK_TOOLS = new Set(["schedule"]);
// Without case and separators, so the check survives a renamed argument.
const BYPASS_SANDBOX_ARG_PATTERN = /^bypass[_-]?sandbox$/i;
// Job state outside a Claude Code session lies in a folder with this prefix in the temp folder
// (see resolveFallbackStateRoot in state.mjs).
const FALLBACK_STATE_PREFIX = "gemini-companion";

export const GUARD_FAILURE_DECISION = Object.freeze({
  decision: "deny",
  reason: "The Gemini plugin's tool guard failed, so this tool call was blocked."
});

/** Resolves symlinks in the longest existing prefix of `target`; the rest may not exist yet. */
export function realpathLoose(target) {
  let current = path.resolve(target);
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return path.resolve(target);
      }
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * isInside for checks that deny: on file systems that ignore case by default (macOS and Windows),
 * `.GIT` and `.git` are the same folder, so the comparison ignores case too.
 */
function isInsideAnyCase(root, target, platform = process.platform) {
  if (platform !== "darwin" && platform !== "win32") {
    return isInside(root, target);
  }
  return isInside(root.toLowerCase(), target.toLowerCase());
}

export function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function resolveToolPath(value, workspaceRoot) {
  if (value === "~" || value.startsWith("~/")) {
    return realpathLoose(path.join(os.homedir(), value.slice(1)));
  }
  return realpathLoose(path.isAbsolute(value) ? value : path.join(workspaceRoot, value));
}

/** The path arguments of a tool call, as given. */
function toolPathValues(args) {
  const values = [];
  for (const [key, value] of Object.entries(args ?? {})) {
    if (typeof value === "string" && value.trim() && PATH_ARG_PATTERN.test(key)) {
      values.push(value.trim());
    } else if (Array.isArray(value) && PATH_LIST_ARG_PATTERN.test(key)) {
      values.push(...value.filter((entry) => typeof entry === "string" && entry.trim()).map((entry) => entry.trim()));
    }
  }
  return values;
}

function toolPaths(args, workspaceRoot) {
  return toolPathValues(args).map((value) => resolveToolPath(value, workspaceRoot));
}

function shellWords(segment) {
  return segment
    .trim()
    .split(/\s+/)
    // The shell removes quotes and backslashes, so `g\\it com''mit` still runs git commit.
    .map((word) => word.replace(/["'\\]/g, ""))
    .filter(Boolean);
}

/**
 * Returns the guarded git command (`git commit`, `git push`, `git merge`, ...) that the command line
 * runs, or `git config alias.*` when it defines a git alias, else null. The shell is approximated:
 * commands are split on control operators and quotes and backslashes are removed, so a nested
 * `sh -c "git push"` is caught too. Existing aliases, scripts, and commands built at run time
 * (`eval`, variables) are not, so this is a guardrail.
 */
export function findGuardedGitCommand(commandLine) {
  const segments = String(commandLine ?? "").split(/\|\||&&|\$\(|[;|&\n()`{}]/);
  for (const segment of segments) {
    const words = shellWords(segment);
    if (words.some((word) => path.basename(word) === "git") && words.some((word) => GIT_ALIAS_DEFINITION.test(word))) {
      return "git config alias.*";
    }
    for (let index = 0; index < words.length; index += 1) {
      if (path.basename(words[index]) !== "git") {
        continue;
      }
      let cursor = index + 1;
      while (cursor < words.length && words[cursor].startsWith("-")) {
        cursor += GIT_OPTIONS_WITH_VALUE.has(words[cursor]) ? 2 : 1;
      }
      const subcommand = words[cursor];
      if (subcommand && GUARDED_GIT_SUBCOMMANDS.has(subcommand)) {
        return `git ${subcommand}`;
      }
    }
  }
  return null;
}

const UNIDENTIFIED_CALL_REASON = "The tool guard could not identify the tool call, so it was blocked.";
const MISSING_PATH_REASON_PREFIX = "The tool guard could not find which file";
export const WORKSPACE_HOOKS_CHANGED_REASON =
  "The repository's .agents/hooks.json changed during this run. agy runs those hooks outside the plugin's guard and sandbox, so every further tool call is blocked.";

function missingPathReason(toolName) {
  return `${MISSING_PATH_REASON_PREFIX} ${toolName} uses, so it was blocked.`;
}

/**
 * Reads a small regular file. Throws for anything else: reading a FIFO that a sandboxed command put
 * there would block forever, in the hook as in the companion.
 */
function readRegularFile(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_HOOKS_FILE_BYTES) {
      throw new Error(`${file} is not a regular file of a usual size.`);
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Fingerprints the repository's own agy hooks file: "none" when there is none, else a hash of its
 * content. A file that exists but cannot be read still counts as present.
 */
export function workspaceHooksDigest(workspaceRoot) {
  const file = path.join(workspaceRoot, WORKSPACE_HOOKS_FILE);
  try {
    return `sha256:${createHash("sha256").update(readRegularFile(file)).digest("hex")}`;
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      try {
        // A dangling symlink can be pointed at a file later.
        return fs.lstatSync(file) ? "unreadable" : "none";
      } catch {
        return "none";
      }
    }
    return "unreadable";
  }
}

/** Returns the path of the repository's own agy hooks file, or null when it has none. */
export function findWorkspaceHooks(workspaceRoot) {
  return workspaceHooksDigest(realpathLoose(workspaceRoot)) === "none" ? null : path.join(realpathLoose(workspaceRoot), WORKSPACE_HOOKS_FILE);
}

function isGuardFolderPath(target, platform = process.platform) {
  const prefix = platform === "darwin" || platform === "win32" ? GUARD_DIR_PREFIX.toLowerCase() : GUARD_DIR_PREFIX;
  return target.split(path.sep).some((part) => (prefix === GUARD_DIR_PREFIX ? part : part.toLowerCase()).startsWith(prefix));
}

function unknownToolReason(toolName) {
  return `${toolName} is not available in this read-only run.`;
}

function unknownWriteToolReason(toolName) {
  return `${toolName} is not a tool the Gemini plugin's guard knows, so it was blocked.`;
}

function deny(reason) {
  return { decision: "deny", reason };
}

/** True when an existing file has another name, which may lie outside the repository. */
function hasOtherHardLinks(target) {
  try {
    const stat = fs.lstatSync(target);
    return stat.isFile() && stat.nlink > 1;
  } catch {
    return false;
  }
}

function isInsideFallbackState(temporaryRoot, target, platform) {
  if (!isInsideAnyCase(temporaryRoot, target, platform)) {
    return false;
  }
  const [first] = path.relative(temporaryRoot, target).split(path.sep);
  return first.toLowerCase() === FALLBACK_STATE_PREFIX || first.toLowerCase().startsWith(`${FALLBACK_STATE_PREFIX}-`);
}

export function temporaryRoots() {
  return [...new Set([os.tmpdir(), "/tmp"].map((directory) => realpathLoose(directory)))];
}

// agy 1.5 declares each MCP tool under its own mcp_<server>_<tool> name.
function isNetworkTool(toolName) {
  // agy puts "browser" first or second: browser_input, click_browser_pixel, execute_browser_javascript.
  return NETWORK_TOOLS.has(toolName) || /(?:^|_)browser_/.test(toolName) || toolName.startsWith("mcp_");
}

function insideArtifactDir(context, target) {
  return Boolean(context.artifactDir) && isInside(context.artifactDir, target);
}

function decideReadOnly(toolName, args, context) {
  const readHint = `Read files inside ${context.workspaceRoot} with your file-reading tool (read_file or view_file), and answer from what you can read.`;
  if (!READ_ONLY_TOOLS.has(toolName)) {
    if (isNetworkTool(toolName)) {
      return deny(`Network and MCP tools are disabled in this read-only run. ${readHint}`);
    }
    if (EDIT_TOOLS.has(toolName) || COMMAND_TOOLS.has(toolName)) {
      return deny(`This is a read-only run: file edits and shell commands are disabled. ${readHint}`);
    }
    return deny(`${unknownToolReason(toolName)} ${readHint}`);
  }
  const targets = toolPaths(args, context.workspaceRoot);
  if (targets.length === 0 && PATH_READ_TOOLS.has(toolName)) {
    return deny(`${missingPathReason(toolName)} ${readHint}`);
  }
  const outside = targets.find(
    (target) => isInside(context.guardDir, target) || !(isInside(context.workspaceRoot, target) || insideArtifactDir(context, target))
  );
  if (outside) {
    return deny(`Reading outside the repository is disabled in this read-only run (${outside}). ${readHint}`);
  }
  return null;
}

function decideWrite(toolName, args, context) {
  if (context.offline && isNetworkTool(toolName)) {
    return deny(
      "Web, browser, and MCP tools are turned off for write runs in this repository; `/gemini:setup --enable-web` turns them back on. Work from the repository's files."
    );
  }
  if (SUBAGENT_TOOLS.has(toolName)) {
    return deny("Subagents are disabled in Gemini plugin runs: they report back after this headless run has ended. Do the work directly.");
  }
  if (COMMAND_TOOLS.has(toolName)) {
    // agy runs the command outside the sandbox, or ends the run without an answer, when the model
    // sets this argument. Denying it here lets Gemini continue inside the sandbox.
    if (context.sandbox && Object.entries(args).some(([key, value]) => BYPASS_SANDBOX_ARG_PATTERN.test(key) && String(value).toLowerCase() === "true")) {
      return deny("Commands cannot leave the sandbox in this run. Run the command without BypassSandbox, or report that it needs access the sandbox blocks.");
    }
    const commandText = Object.entries(args ?? {})
      .filter(([key, value]) => typeof value === "string" && !DESCRIPTIVE_ARGS.has(key))
      .map(([, value]) => value)
      .join("\n");
    if (toolName === "run_command" && !commandText.trim()) {
      return deny(UNIDENTIFIED_CALL_REASON);
    }
    const cwd = typeof args?.Cwd === "string" && args.Cwd.trim() ? resolveToolPath(args.Cwd.trim(), context.workspaceRoot) : null;
    if (cwd && isInside(context.guardDir, cwd)) {
      return deny(`That folder only holds the plugin's settings. Run commands from the repository root, ${context.workspaceRoot}.`);
    }
    if (commandText.includes(GUARD_DIR_PREFIX) || commandText.includes(context.guardDir)) {
      return deny(`Commands cannot touch the Gemini plugin's settings folders. Work in the repository, ${context.workspaceRoot}.`);
    }
    const guarded = findGuardedGitCommand(commandText);
    if (guarded) {
      return deny(`The Gemini plugin blocks \`${guarded}\`. Leave your changes uncommitted; Claude Code reviews them in the working tree.`);
    }
    return null;
  }
  if (DEFERRED_WORK_TOOLS.has(toolName)) {
    return deny("Scheduling work is disabled in Gemini plugin runs: it would run after this headless run has ended. Do the work directly.");
  }
  // agy's file tools run outside its sandbox, so a new tool that edits files must not slip through.
  const editsFiles = EDIT_TOOLS.has(toolName);
  if (!editsFiles && !NON_READING_TOOLS.has(toolName)) {
    return READ_ONLY_TOOLS.has(toolName) || isNetworkTool(toolName) ? null : deny(`${unknownWriteToolReason(toolName)} Use the file and command tools instead.`);
  }
  const gitDir = path.join(context.workspaceRoot, ".git");
  const hooksFile = path.join(context.workspaceRoot, WORKSPACE_HOOKS_FILE);
  const values = toolPathValues(args);
  if (values.length === 0) {
    return editsFiles ? deny(missingPathReason(toolName)) : null;
  }
  for (const value of values) {
    const target = resolveToolPath(value, context.workspaceRoot);
    if (isInsideAnyCase(context.guardDir, target, context.platform) || isGuardFolderPath(target, context.platform)) {
      return deny(`That folder only holds the plugin's settings. Edit files under the repository root, ${context.workspaceRoot}.`);
    }
    if (isInsideAnyCase(gitDir, target, context.platform)) {
      return deny("Edits inside .git are blocked in Gemini plugin runs.");
    }
    if (isInsideAnyCase(hooksFile, target, context.platform)) {
      return deny("Edits to .agents/hooks.json are blocked in Gemini plugin runs: agy would run those hooks outside the sandbox.");
    }
    const toolConfig = CLAUDE_CODE_EXECUTABLE_CONFIG.find((file) => isInsideAnyCase(path.join(context.workspaceRoot, file), target, context.platform));
    if (toolConfig) {
      return deny(
        `Edits to ${toolConfig} are blocked in Gemini plugin runs: Claude Code runs the hooks and servers it configures outside agy's sandbox. Describe the change you would make in your answer instead.`
      );
    }
    if (!isInside(context.workspaceRoot, target) && context.temporaryRoots.some((root) => isInsideFallbackState(root, target, context.platform))) {
      return deny("That folder holds the Gemini plugin's job state, which this run may not change.");
    }
    const allowed =
      isInside(context.workspaceRoot, target) ||
      insideArtifactDir(context, target) ||
      context.temporaryRoots.some((root) => isInside(root, target));
    if (!allowed) {
      return deny(`Edits outside the repository are blocked in Gemini plugin runs (${target}). Edit files under ${context.workspaceRoot}.`);
    }
    if (hasOtherHardLinks(target)) {
      return deny(`${target} has more than one hard link, so an edit could change a file outside the repository. Replace it with a copy first, or describe the change in your answer.`);
    }
    // agy resolves relative paths against its first workspace folder, which is then the guard's.
    if (!context.workspaceFirst && !path.isAbsolute(value) && !value.startsWith("~")) {
      return deny(`Use an absolute path under ${context.workspaceRoot} for file edits; relative paths do not start at the repository in this run.`);
    }
  }
  return null;
}

/**
 * Decides one PreToolUse call. Returns a hook decision object, or null to leave the call to agy.
 * `artifactDir` is agy's folder for the current conversation, where it keeps plans and notes.
 * `workspaceHooks` is the digest of the repository's `.agents/hooks.json` when the run started.
 * @param {{ mode: string, workspaceRoot: string, guardDir: string, sandbox?: boolean, artifactDir?: string | null, workspaceHooks?: string | null, platform?: string, toolCall: { name?: string, args?: Record<string, unknown> } | null | undefined }} input
 */
export function decideToolCall({ mode, workspaceRoot, guardDir, sandbox = false, artifactDir = null, workspaceHooks = null, platform = process.platform, toolCall }) {
  // The baseline is the hooks file's digest when the run started; a change means a hook the guard
  // did not see may now run with every tool call.
  if (workspaceHooks && workspaceHooksDigest(realpathLoose(workspaceRoot)) !== workspaceHooks) {
    return deny(WORKSPACE_HOOKS_CHANGED_REASON);
  }
  const toolName = String(toolCall?.name ?? "").trim();
  if (!toolName) {
    return deny(UNIDENTIFIED_CALL_REASON);
  }
  const args = toolCall?.args && typeof toolCall.args === "object" ? toolCall.args : {};
  const context = {
    offline: mode === "write-offline",
    sandbox,
    platform,
    workspaceRoot: realpathLoose(workspaceRoot),
    guardDir: realpathLoose(guardDir),
    workspaceFirst: comparePaths(realpathLoose(guardDir), realpathLoose(workspaceRoot)) > 0,
    artifactDir: typeof artifactDir === "string" && path.isAbsolute(artifactDir) ? realpathLoose(artifactDir) : null,
    temporaryRoots: temporaryRoots()
  };
  return mode === "read-only" ? decideReadOnly(toolName, args, context) : decideWrite(toolName, args, context);
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** Compares paths the way agy orders workspace folders: by their UTF-8 bytes. */
function comparePaths(left, right) {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

export function recordDenial(guardDir, toolName, reason) {
  fs.appendFileSync(path.join(guardDir, DENIAL_LOG), `${JSON.stringify({ toolName, reason })}\n`, "utf8");
}

/** Notes that the hook was asked about a tool call, see `hasChecked` in createAgyGuard. */
export function recordCheck(guardDir) {
  fs.writeFileSync(path.join(guardDir, CHECKED_MARKER), "");
}

/** True for tools whose calls agy must put to the guard: they touch files or run commands. */
export function isGuardedTool(toolName) {
  return PATH_READ_TOOLS.has(toolName) || EDIT_TOOLS.has(toolName) || COMMAND_TOOLS.has(toolName);
}

/** Returns the denials the hook logged, or null when it logged none. */
export function readDenials(guardDir) {
  let text = "";
  try {
    text = fs.readFileSync(path.join(guardDir, DENIAL_LOG), "utf8");
  } catch {
    return null;
  }
  const denials = [];
  for (const line of text.split("\n")) {
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry.toolName === "string") {
        denials.push({ toolName: entry.toolName, reason: String(entry.reason ?? "") });
      }
    } catch {
      // Skip a partial line.
    }
  }
  return denials;
}

/**
 * Explains why a run is incomplete, or returns null. Blocks the guard is meant to make, such as
 * shell or web calls in a read-only run, are normal. A crashed guard, a payload it cannot read, or
 * a tool name it does not know means the plugin itself failed, and Gemini may have answered
 * without reading what it asked for.
 */
export function describeIncompleteRun(blockedToolCalls) {
  const calls = Array.isArray(blockedToolCalls) ? blockedToolCalls : [];
  const failures = calls.filter((call) => isGuardFailure(call)).length;
  const unidentified = calls.filter((call) => call?.reason === UNIDENTIFIED_CALL_REASON).length;
  const missingPaths = calls.filter((call) => String(call?.reason ?? "").startsWith(MISSING_PATH_REASON_PREFIX)).length;
  const hooksChanged = calls.some((call) => call?.reason === WORKSPACE_HOOKS_CHANGED_REASON);
  const unknownTools = [
    ...new Set(calls.filter((call) => isUnknownToolDenial(call)).map((call) => call.toolName))
  ];
  const problems = [
    ...(failures > 0 ? [`the plugin's tool guard failed on ${failures} tool call${failures > 1 ? "s" : ""}`] : []),
    ...(unidentified > 0 ? [`the guard could not identify ${unidentified} tool call${unidentified > 1 ? "s" : ""}`] : []),
    ...(missingPaths > 0 ? [`the guard could not find the path of ${missingPaths} file tool call${missingPaths > 1 ? "s" : ""}, so agy may have renamed its arguments`] : []),
    ...(hooksChanged ? ["the repository's .agents/hooks.json changed during the run"] : []),
    ...(unknownTools.length > 0 ? [`the guard does not know these tools and blocked them: ${unknownTools.join(", ")}`] : [])
  ];
  return problems.length > 0 ? `Gemini could not use every tool it asked for: ${problems.join("; ")}.` : null;
}

export function isGuardFailure(call) {
  return String(call?.reason ?? "").includes(GUARD_FAILURE_DECISION.reason);
}

function isUnknownToolDenial(call) {
  const known = SUBAGENT_TOOLS.has(call?.toolName) || NON_READING_TOOLS.has(call?.toolName);
  const reason = String(call?.reason ?? "");
  return !known && (reason.startsWith(unknownToolReason(call?.toolName)) || reason.startsWith(unknownWriteToolReason(call?.toolName)));
}

/** Removes a guard folder, refusing anything that does not look like one. */
export function removeGuardDirectory(directory) {
  if (!directory || !path.basename(directory).startsWith(GUARD_DIR_PREFIX)) {
    return false;
  }
  if (!fs.existsSync(path.join(directory, ".agents", "hooks.json"))) {
    return false;
  }
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  return true;
}

function removeStaleGuards(parent) {
  let entries = [];
  try {
    entries = fs.readdirSync(parent, { withFileTypes: true });
  } catch {
    return;
  }
  const cutoff = Date.now() - STALE_GUARD_AGE_MS;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(GUARD_DIR_PREFIX)) {
      continue;
    }
    const directory = path.join(parent, entry.name);
    try {
      if (fs.statSync(directory).mtimeMs < cutoff) {
        removeGuardDirectory(directory);
      }
    } catch {
      // Another run may be removing it.
    }
  }
}

/**
 * True when sandboxed commands and the guard's own file-tool rules cannot write to `directory`:
 * it lies outside the temp folders and package caches that sandboxed write runs may change, and
 * outside the repository except for its `.git` folder.
 * @param {string} directory
 * @param {string} workspaceRoot
 * @param {{ home?: string, platform?: string, tmpdir?: string }} [options]
 */
export function isGuardLocationProtected(directory, workspaceRoot, { home = os.homedir(), platform = process.platform, tmpdir = undefined } = {}) {
  const target = realpathLoose(directory);
  const root = realpathLoose(workspaceRoot);
  // agy's sandbox keeps commands out of the repository's .git wherever the repository is, and the
  // guard denies file-tool edits there.
  if (isInside(path.join(root, ".git"), target)) {
    return true;
  }
  const writable = [
    ...temporaryRoots(),
    ...(tmpdir ? [realpathLoose(tmpdir)] : []),
    ...(WRITABLE_CACHES[platform] ?? []).map((cache) => realpathLoose(path.join(home, cache)))
  ];
  if (writable.some((writableRoot) => isInside(writableRoot, target))) {
    return false;
  }
  return !isInside(root, target);
}

/** The git folder of a linked worktree, whose `.git` is a file that points to it. */
function linkedGitDir(root) {
  try {
    const pointer = fs.readFileSync(path.join(root, ".git"), "utf8").match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
    if (!pointer) {
      return null;
    }
    const gitDir = path.resolve(root, pointer);
    let commonDir = gitDir;
    try {
      commonDir = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim());
    } catch {
      // A submodule's git folder has no commondir file.
    }
    return fs.statSync(commonDir).isDirectory() ? realpathLoose(commonDir) : null;
  } catch {
    return null;
  }
}

/**
 * Picks the parent folder of the guard. Sandboxed write runs may write to the repository and the
 * temp folders, so the guard goes where they cannot: the repository's git folder, else the
 * plugin's data folder. The temp folder is the last resort. Among the folders the run cannot
 * change, the first whose guard path sorts after the workspace root wins, because agy treats the
 * first workspace folder as the current directory.
 * @param {string} workspaceRoot
 * @param {{ tmpdir?: string, dataDir?: string | null, home?: string, platform?: string }} [options]
 */
export function chooseGuardParent(workspaceRoot, options = {}) {
  const root = realpathLoose(workspaceRoot);
  const tempParent = realpathLoose(options.tmpdir ?? os.tmpdir());
  const sortsAfterRoot = (parent) => comparePaths(path.join(parent, GUARD_DIR_PREFIX), root) > 0;
  const candidates = [];
  const gitDir = path.join(root, ".git");
  try {
    if (fs.statSync(gitDir).isDirectory()) {
      candidates.push(gitDir);
    }
  } catch {
    // Not a repository.
  }
  const linked = linkedGitDir(root);
  if (linked) {
    candidates.push(linked);
  }
  const dataDir = options.dataDir === undefined ? process.env[PLUGIN_DATA_ENV] || null : options.dataDir;
  if (dataDir) {
    candidates.push(path.join(realpathLoose(dataDir), "guards"));
  }
  const safe = candidates.filter((parent) => isGuardLocationProtected(parent, root, options));
  const preferred = safe.find(sortsAfterRoot) ?? safe[0];
  if (preferred) {
    return { parent: preferred, workspaceFirst: sortsAfterRoot(preferred), protected: true };
  }
  return { parent: tempParent, workspaceFirst: sortsAfterRoot(tempParent), protected: false };
}

/**
 * Writes the guard folder for one run. Returns null where hooks cannot be quoted for the shell
 * agy uses (Windows), or when the folder cannot be created.
 * `workspaceHooks` is the digest of the repository's `.agents/hooks.json` to hold the run to;
 * by default, its digest now.
 * @param {{ mode: string, workspaceRoot: string, sandbox?: boolean, nodePath?: string, platform?: string, tmpdir?: string, dataDir?: string | null, workspaceHooks?: string }} options
 */
export function createAgyGuard({ mode, workspaceRoot, sandbox = false, nodePath = process.execPath, platform = process.platform, tmpdir, dataDir, workspaceHooks }) {
  if (!GUARD_MODES.includes(mode)) {
    throw new Error(`Unknown guard mode: ${mode}`);
  }
  if (platform === "win32") {
    return null;
  }

  const root = realpathLoose(workspaceRoot);
  const hooksBaseline = workspaceHooks ?? workspaceHooksDigest(root);
  let choice = chooseGuardParent(root, { tmpdir, dataDir });
  let directory;
  try {
    fs.mkdirSync(choice.parent, { recursive: true, mode: 0o700 });
    directory = fs.mkdtempSync(path.join(choice.parent, GUARD_DIR_PREFIX));
  } catch {
    const fallback = realpathLoose(tmpdir ?? os.tmpdir());
    if (fallback === choice.parent) {
      return null;
    }
    try {
      directory = fs.mkdtempSync(path.join(fallback, GUARD_DIR_PREFIX));
      choice = { parent: fallback, workspaceFirst: comparePaths(path.join(fallback, GUARD_DIR_PREFIX), root) > 0, protected: false };
    } catch {
      return null;
    }
  }
  removeStaleGuards(choice.parent);

  const command = `${[nodePath, GUARD_HOOK_SCRIPT, mode, root, directory, sandbox ? "sandbox" : "no-sandbox", hooksBaseline].map(shellQuote).join(" ")} || printf '%s\\n' ${shellQuote(JSON.stringify(GUARD_FAILURE_DECISION))}`;
  const markerPath = path.join(directory, LIVENESS_MARKER);
  // PreInvocation hooks must print JSON; `{}` means "nothing to inject". The hook reads its
  // payload first: exiting before agy has written it would hand agy an EPIPE.
  const livenessCommand = `cat > /dev/null; touch ${shellQuote(markerPath)} && printf '%s\\n' '{}'`;
  const hooks = {
    [GUARD_HOOK_NAME]: {
      PreInvocation: [{ type: "command", command: livenessCommand, timeout: GUARD_HOOK_TIMEOUT_SECONDS }],
      PreToolUse: [
        {
          matcher: "*",
          hooks: [{ type: "command", command, timeout: GUARD_HOOK_TIMEOUT_SECONDS }]
        }
      ]
    }
  };
  const hooksPath = path.join(directory, ".agents", "hooks.json");
  const hooksText = `${JSON.stringify(hooks, null, 2)}\n`;
  fs.mkdirSync(path.join(directory, ".agents"));
  fs.writeFileSync(hooksPath, hooksText, "utf8");

  return {
    mode,
    directory,
    workspaceRoot: root,
    workspaceFirst: choice.workspaceFirst,
    /** False when the folder lies where sandboxed commands can write, such as the temp folder. */
    protected: choice.protected,
    readDenials() {
      return readDenials(directory);
    },
    /** True once agy has run the guard's hooks in this run. */
    isLoaded() {
      return fs.existsSync(markerPath);
    },
    /** True once agy has asked the guard about a tool call. */
    hasChecked() {
      return fs.existsSync(path.join(directory, CHECKED_MARKER));
    },
    /** False when the guard's hooks file was changed or removed during the run. */
    isIntact() {
      try {
        return readRegularFile(hooksPath).toString("utf8") === hooksText;
      } catch {
        return false;
      }
    },
    /** True when the repository's own `.agents/hooks.json` differs from when the run started. */
    workspaceHooksChanged() {
      return workspaceHooksDigest(root) !== hooksBaseline;
    },
    cleanup() {
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  };
}

export function describeGuard(platform = process.platform) {
  return platform === "win32"
    ? {
        enabled: false,
        label: "unavailable on Windows",
        detail: "Read-only runs rely on agy's headless permission checks, which still allow web tools."
      }
    : {
        enabled: true,
        label: "on",
        detail:
          "Read-only runs may only read files inside the repository. Write runs cannot run git commands that commit, merge, rebase, or push, edit files outside the repository and temp folders or Claude Code's hook and MCP settings with file tools, take commands out of agy's sandbox, or start subagents."
      };
}

/** Prompt note for runs where the guard folder sorts before the repository. */
export function guardWorkspaceNote(guard) {
  if (!guard || guard.workspaceFirst) {
    return "";
  }
  return [
    "<workspace_note>",
    `The repository root is ${guard.workspaceRoot}. Resolve relative paths and run commands from there.`,
    `Ignore the workspace folder ${guard.directory}; it only holds the plugin's settings.`,
    "</workspace_note>"
  ].join("\n");
}
