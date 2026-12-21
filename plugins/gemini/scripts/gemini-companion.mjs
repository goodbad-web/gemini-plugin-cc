#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseArgs, splitRawArgumentString } from "./lib/args.mjs";
import {
  AGY_INSTALL_HINT,
  AGY_LOGIN_HINT,
  agySettingsPath,
  DEFAULT_CONTINUE_PROMPT,
  describeSandbox,
  describeWeb,
  ensureAgyAvailable,
  baseModelName,
  findRiskyAllowRules,
  fitEffortToModel,
  getAgyAuthStatus,
  getAgyAvailability,
  isModelShortcut,
  listAgyModels,
  parseStructuredOutput,
  readOutputSchema,
  resolveModelAlias,
  runAgyTurn,
  VALID_EFFORTS,
  VERIFIED_AGY_VERSIONS,
  WRITE_TASK_CONSTRAINTS
} from "./lib/agy.mjs";
import { describeGuard, describeIncompleteRun, findAutoRunFiles } from "./lib/agy-guard.mjs";
import { readStdinIfPiped } from "./lib/fs.mjs";
import { parseModelSpec, takeModelShorthand } from "./lib/model-spec.mjs";
import {
  collectReviewContext,
  describeChangedPaths,
  describeRefChanges,
  describeWorkingTreeChanges,
  ensureGitRepository,
  formatFileListing,
  listChangedFiles,
  listRepositoryFiles,
  resolveReviewTarget,
  snapshotChangedPaths,
  snapshotRefs,
  snapshotWorkingTree
} from "./lib/git.mjs";
import { binaryAvailable, processAlive, processIdentity } from "./lib/process.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import {
  GATE_JOB_CLASS,
  generateJobId,
  getConfig,
  getDefaultModel,
  isActiveJob,
  listJobs,
  setConfig,
  setDefaultModel,
  sortJobsNewestFirst,
  transitionJob,
  upsertJob,
  writeJobFile
} from "./lib/state.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  filterJobsForCurrentSession,
  getCurrentSessionId,
  readStoredJob,
  reconcileStaleJobs,
  resolveCancelableJob,
  resolveOnlyActiveJob,
  resolveResultJob,
  resolveWaitableResultJob,
  stopJobProcesses
} from "./lib/job-control.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  nowIso,
  runTrackedJob
} from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import {
  renderReviewResult,
  renderStoredJobResult,
  renderCancelReport,
  renderJobStatusReport,
  renderSetupReport,
  renderStatusReport,
  renderTaskResult
} from "./lib/render.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const REVIEW_SCHEMA = path.join(ROOT_DIR, "schemas", "review-output.schema.json");
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
// A foreground review or task runs in a detached worker and the command only follows it, for at
// most this long: below the 10-minute cap of Claude Code's Bash tool, so the command can hand back
// the job id itself instead of being cut off and losing the result.
const DEFAULT_WAIT_BUDGET_MS = 9 * 60 * 1000;
const WAIT_BUDGET_ENV = "GEMINI_COMPANION_WAIT_BUDGET_MS";
const FOLLOW_POLL_INTERVAL_MS = 250;
const RESULT_WAIT_POLL_INTERVAL_MS = 1000;
const JOB_WATCH_INTERVAL_MS = 1000;
const LOG_LINE_PATTERN = /^\[\d{4}-\d{2}-\d{2}T[^\]]*Z\] (.*)$/;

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

function printUsage(subcommand = null) {
  const lines = subcommand && USAGE[subcommand] ? [USAGE[subcommand]] : Object.entries(USAGE).filter(([name]) => name !== "task-resume-candidate").map(([, line]) => line);
  console.log(["Usage:", ...lines.map((line) => `  ${line}`)].join("\n"));
}

/**
 * Commands that take free text (review focus, task prompt) treat `--help` as a help request only
 * when it is all that is left after the options, so focus text that mentions `--help` still works.
 */
function isHelpRequest(positionals) {
  return positionals.length === 1 && (positionals[0] === "--help" || positionals[0] === "-h");
}

function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

/**
 * Picks the model and effort of a run. The command's own choice wins, as a leading `neon:high`, as
 * `--model`, or as `--effort`. The saved default is one choice: a command that names a model ignores
 * its effort too, because models differ in the efforts they accept, and a command that names only
 * an effort keeps the default model.
 */
function resolveModelChoice(cwd, options, shorthand) {
  const named = parseModelSpec(options.model);
  const models = [shorthand?.model, named.model].filter(Boolean);
  const efforts = [shorthand?.effort, named.effort, normalizeReasoningEffort(options.effort)].filter(Boolean);
  if (models.length > 1) {
    throw new Error(`Choose one model: the command names both ${models.join(" and ")}.`);
  }
  if (efforts.length > 1) {
    throw new Error(`Choose one effort: the command names both ${efforts.join(" and ")}.`);
  }

  let model = models[0] ?? null;
  let effort = efforts[0] ?? null;
  const usesDefault = !model;
  if (usesDefault) {
    const saved = getDefaultModel();
    effort ??= saved.effort;
    model = saved.model;
  }
  if (model && effort) {
    // agy rejects an effort next to a name that already ends in one.
    model = baseModelName(model);
  }
  if (model && isModelShortcut(model)) {
    const available = listAgyModels(cwd);
    if (available.length === 0) {
      throw Object.assign(
        new Error(`agy did not list any models, so "${model}" could not be matched to one. Run \`/gemini:setup\` to check the sign-in and the connection.`),
        { failureKind: "models-unavailable" }
      );
    }
    try {
      model = resolveModelAlias(model, available);
    } catch (error) {
      throw usesDefault
        ? Object.assign(new Error(`${error.message} It is the saved default; change it with \`/gemini:setup --default-model <model|default>\`.`), { failureKind: "model" })
        : error;
    }
  }
  return { model, ...fitRequestedEffort(cwd, model, effort) };
}

/**
 * Fits `--effort` to what the chosen model offers, as `agy models` lists it, and returns a note
 * for the run's output when it had to change.
 */
function fitRequestedEffort(cwd, model, effort) {
  if (!model || !effort) {
    return { effort, notes: [] };
  }
  let models = [];
  try {
    models = listAgyModels(cwd);
  } catch {
    models = [];
  }
  const fitted = fitEffortToModel(model, effort, models);
  return { effort: fitted.effort, notes: fitted.note ? [fitted.note] : [] };
}

function normalizeReasoningEffort(effort) {
  if (effort == null || !String(effort).trim()) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!VALID_EFFORTS.includes(normalized)) {
    throw new Error(`Unsupported reasoning effort "${effort}". Use one of: ${VALID_EFFORTS.join(", ")}.`);
  }
  return normalized;
}

/**
 * Puts the read-only limits and the repository's files in front of a task prompt. agy's model
 * cannot list folders or search, and without the list it guesses file names.
 */
function buildReadOnlyTaskPrompt(workspaceRoot, prompt) {
  const listing = formatFileListing(listRepositoryFiles(workspaceRoot, { priorityFiles: listChangedFiles(workspaceRoot) }));
  return [
    "<read_only_run>",
    `This run is read-only. You can read files inside ${workspaceRoot} with read_file or view_file. You cannot list folders, search file contents, run shell commands, edit files, use the web, or start subagents.`,
    ...(listing ? ["", "Files in the repository:", listing] : []),
    "</read_only_run>",
    "",
    prompt
  ].join("\n");
}

/**
 * Runs a write-capable Gemini job, lists the files git sees changed during it (not the files
 * Gemini says it changed), and reports git history or remote refs that changed.
 */
async function runWriteGuarded(cwd, run) {
  const before = snapshotRefs(cwd);
  const pathsBefore = snapshotChangedPaths(cwd);
  const result = await run();
  result.changedFiles = describeChangedPaths(pathsBefore, snapshotChangedPaths(cwd));
  // agy's sandbox ends with the run, but these files are run or loaded later by Claude Code, git,
  // editors, CI, and package managers, with the user's own permissions.
  const autoRun = findAutoRunFiles(result.changedFiles);
  if (autoRun.length > 0) {
    result.warnings = [
      ...(result.warnings ?? []),
      `Gemini changed files that other tools run or load on their own, outside agy's sandbox: ${autoRun.join(", ")}. Read these changes before you run Claude Code, npm, make, git, or your editor's tasks in this repository again.`
    ];
  }
  const changes = describeRefChanges(before, snapshotRefs(cwd));
  if (changes) {
    const warnings = [...(result.warnings ?? [])];
    const local = [...(changes.headMoved ? ["HEAD"] : []), ...changes.localRefs];
    if (local.length > 0) {
      warnings.push(
        `Git refs changed during this write run: ${local.join(", ")}. The plugin blocks git commit, merge, rebase, and similar commands; check git log and git reflog for commits or checkouts made another way.`
      );
    }
    if (changes.remoteRefs.length > 0) {
      warnings.push(
        `Remote-tracking refs changed during this write run: ${changes.remoteRefs.join(", ")}. Gemini may have run git push or git fetch; check the remote.`
      );
    }
    result.warnings = warnings;
  }
  return result;
}

/** Runs a read-only Gemini job and reports files that changed while it was active. */
async function runReadOnlyGuarded(cwd, run) {
  const before = snapshotWorkingTree(cwd);
  const result = await run();
  const changes = describeWorkingTreeChanges(before, snapshotWorkingTree(cwd));
  if (changes) {
    result.warnings = [
      ...(result.warnings ?? []),
      `Files changed while this read-only Gemini run was active: ${changes.paths.join(", ")}${changes.headMoved ? " (HEAD moved)" : ""}. The plugin blocks edits in read-only runs, so another process most likely changed them; Gemini's answer may not match the current files. If nothing else was running, check the allow rules and hooks in ${path.dirname(agySettingsPath())}.`
    ];
  }
  return result;
}

function normalizeArgv(argv) {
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
function parseCommandInput(argv, config = {}) {
  return parseArgs(normalizeArgv(argv), config);
}

function resolveCommandCwd(options = {}) {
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

function resolveCommandWorkspace(options = {}) {
  return resolveWorkspaceRoot(resolveCommandCwd(options));
}

function resolveSandbox(workspaceRoot) {
  return describeSandbox(getConfig(workspaceRoot)).enabled;
}

function resolveWeb(workspaceRoot) {
  return describeWeb(getConfig(workspaceRoot)).enabled;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

function firstMeaningfulLine(text, fallback) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ?? fallback;
}

/**
 * @param {{ verify?: boolean }} [options] `verify: false` skips the sign-in check, which sends
 * Gemini a prompt; setup skips it when a call only changes settings.
 */
async function buildSetupReport(cwd, actionsTaken = [], options = {}) {
  const verify = options.verify !== false;
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const nodeStatus = binaryAvailable("node", ["--version"], { cwd });
  const agyStatus = getAgyAvailability(cwd, { refresh: true });
  const config = getConfig(workspaceRoot);
  const sandbox = describeSandbox(config);
  const web = describeWeb(config);
  const authStatus = await getAgyAuthStatus(cwd, { verify });
  if (!verify && authStatus.available) {
    authStatus.detail = "not checked, because this call only changed settings; run `/gemini:setup` without options to check it";
  }
  // The sign-in check is a guarded run, so it also shows whether agy loaded the tool guard.
  const guard = { ...describeGuard(), loaded: authStatus.guardLoaded ?? null };

  const warnings = [];
  if (process.platform === "win32") {
    warnings.push(
      "Windows is not supported: the plugin's tool guard is off there, so read-only runs rely on agy's own permission checks and write runs have no commit or push guard."
    );
  }
  if (agyStatus.available && !VERIFIED_AGY_VERSIONS.includes(agyStatus.version)) {
    warnings.push(
      `agy ${agyStatus.version} has not been verified with this plugin version (verified: ${VERIFIED_AGY_VERSIONS.join(", ")}). It will probably work; if a command misbehaves, report it at https://github.com/azixxxxx/gemini-plugin-cc/issues.`
    );
  }
  if (guard.enabled && guard.loaded === false) {
    warnings.push(
      "agy did not load the plugin's tool guard during the sign-in check, so Gemini runs will stop at their first tool call. Update the plugin, or report your agy version at https://github.com/azixxxxx/gemini-plugin-cc/issues."
    );
  }
  const riskyRules = guard.enabled ? [] : findRiskyAllowRules();
  if (riskyRules.length > 0) {
    warnings.push(
      `${agySettingsPath()} allows ${riskyRules.join(", ")} without asking. Without the plugin's tool guard, headless agy applies these rules to read-only runs too, so reviews may edit files or run commands they cover; the plugin reports any file it sees changing.`
    );
  }

  let listedModels = [];
  // Listing models sends no prompt, so it also runs when the sign-in check was skipped.
  if (agyStatus.available && (authStatus.loggedIn || authStatus.verified === false)) {
    try {
      listedModels = listAgyModels(cwd);
    } catch {
      listedModels = [];
    }
  }
  const models = listedModels.map((model) => model.slug);

  const defaults = getDefaultModel();
  if (defaults.model && models.length > 0 && !isListedModel(defaults.model, listedModels)) {
    warnings.push(
      `agy does not list the default model "${defaults.model}" for this account, so runs that name no model will fail. Change it with \`/gemini:setup --default-model <model|default>\`.`
    );
  }

  if (models.length > 0 && !models.some((slug) => /^gemini-(?:4|helium)-/i.test(slug))) {
    warnings.push(
      "agy lists no Gemini 4 model (such as Neon, Helium, or Hydrogen) for this account, so `--model pro` and `--model flash` use older Pro and Flash models. Gemini 4 and Helium need a recent agy (`agy update`) and an account or plan that offers them."
    );
  }

  const nextSteps = [];
  if (!agyStatus.available) {
    nextSteps.push(agyStatus.tooOld ? "Update the Antigravity CLI with `agy update`." : AGY_INSTALL_HINT);
  } else if (!authStatus.loggedIn && authStatus.verified !== false) {
    nextSteps.push(authStatus.hint ?? AGY_LOGIN_HINT);
  }
  if (!config.stopReviewGate) {
    nextSteps.push("Optional: run `/gemini:setup --enable-review-gate` to require a fresh Gemini review before stop.");
  }

  return {
    ready: nodeStatus.available && agyStatus.available && authStatus.loggedIn && guard.loaded !== false,
    node: nodeStatus,
    agy: agyStatus,
    auth: authStatus,
    sandbox,
    web,
    guard,
    models,
    defaultModel: defaults.model,
    defaultEffort: defaults.effort,
    reviewGateEnabled: Boolean(config.stopReviewGate),
    reviewGateModel: config.reviewGateModel ?? null,
    reviewGateEffort: config.reviewGateEffort ?? null,
    warnings,
    actionsTaken,
    nextSteps
  };
}

/** True when a shortcut resolves, or when agy lists the name with or without its effort. */
function isListedModel(model, listedModels) {
  if (!isModelShortcut(model)) {
    return listedModels.some(({ slug }) => [slug, baseModelName(slug)].some((name) => name.toLowerCase() === model.toLowerCase()));
  }
  try {
    return Boolean(resolveModelAlias(model, listedModels));
  } catch {
    return false;
  }
}

async function handleSetup(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "default-model", "review-gate-model", "review-gate-effort"],
    booleanOptions: ["json", "skip-check-on-change", "enable-review-gate", "disable-review-gate", "enable-sandbox", "disable-sandbox", "enable-web", "disable-web"]
  });

  if (options["enable-review-gate"] && options["disable-review-gate"]) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }
  if (options["enable-sandbox"] && options["disable-sandbox"]) {
    throw new Error("Choose either --enable-sandbox or --disable-sandbox.");
  }
  if (options["enable-web"] && options["disable-web"]) {
    throw new Error("Choose either --enable-web or --disable-web.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const actionsTaken = [];

  if (options["default-model"] !== undefined) {
    const raw = String(options["default-model"]).trim();
    const value = parseModelSpec(raw === "default" ? "" : raw);
    setDefaultModel(value);
    const flags = [...(value.model ? [`--model ${value.model}`] : []), ...(value.effort ? [`--effort ${value.effort}`] : [])];
    actionsTaken.push(
      flags.length > 0
        ? `Runs that name no model now use ${flags.join(" ")} in every repository.`
        : "Runs that name no model use agy's own default model in every repository."
    );
  }

  if (options["enable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", true);
    actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
  } else if (options["disable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", false);
    actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
  }

  if (options["enable-sandbox"]) {
    setConfig(workspaceRoot, "sandbox", true);
    actionsTaken.push(`Enabled the Gemini sandbox for ${workspaceRoot}.`);
  } else if (options["disable-sandbox"]) {
    setConfig(workspaceRoot, "sandbox", false);
    actionsTaken.push(`Disabled the Gemini sandbox for ${workspaceRoot}.`);
  }

  if (options["review-gate-model"] !== undefined) {
    const raw = String(options["review-gate-model"]).trim();
    const { model, effort } = parseModelSpec(raw === "default" ? "" : raw);
    setConfig(workspaceRoot, "reviewGateModel", model);
    actionsTaken.push(model ? `The review gate now uses --model ${model} in ${workspaceRoot}.` : `The review gate uses the default model in ${workspaceRoot}.`);
    // `flash:low` sets both, and a new model drops the old one's effort, which it may not accept. A
    // separate --review-gate-effort still wins.
    if (effort || getConfig(workspaceRoot).reviewGateEffort) {
      options["review-gate-effort"] ??= effort ?? "default";
    }
  }
  if (options["review-gate-effort"] !== undefined) {
    const raw = String(options["review-gate-effort"]).trim();
    const value = !raw || raw === "default" ? null : normalizeReasoningEffort(raw);
    setConfig(workspaceRoot, "reviewGateEffort", value);
    actionsTaken.push(value ? `The review gate now uses --effort ${value} in ${workspaceRoot}.` : `The review gate uses the default effort in ${workspaceRoot}.`);
  }

  if (options["enable-web"]) {
    setConfig(workspaceRoot, "web", true);
    actionsTaken.push(`Turned on web, browser, and MCP tools for write runs in ${workspaceRoot}.`);
  } else if (options["disable-web"]) {
    setConfig(workspaceRoot, "web", false);
    actionsTaken.push(`Turned off web, browser, and MCP tools for write runs in ${workspaceRoot}.`);
  }

  // `/gemini:setup` passes --skip-check-on-change. Without it the check always runs, so `ready` in
  // the --json output keeps its meaning for scripts.
  const verify = !(options["skip-check-on-change"] && actionsTaken.length > 0);
  const finalReport = await buildSetupReport(cwd, actionsTaken, { verify });
  outputResult(options.json ? finalReport : renderSetupReport(finalReport), options.json);
}

function buildReviewPrompt(templateName, context, focusText) {
  const template = loadPromptTemplate(ROOT_DIR, templateName);
  return interpolateTemplate(template, {
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    REVIEW_INPUT: context.content,
    OUTPUT_SCHEMA: JSON.stringify(readOutputSchema(REVIEW_SCHEMA), null, 2)
  });
}

/**
 * Quotes a value so the slash command's argument splitter (`splitRawArgumentString`) reads it back
 * unchanged. Quotes there take no escapes, so a value with both quote characters gets backslashes.
 */
function quoteCommandArgument(value) {
  if (value === "") {
    return '""';
  }
  if (!/[\s'"\\]/.test(value)) {
    return value;
  }
  if (!value.includes('"')) {
    return `"${value}"`;
  }
  if (!value.includes("'")) {
    return `'${value}'`;
  }
  return value.replace(/['"\\ \t]/g, "\\$&");
}

/**
 * The `/gemini:adversarial-review` command that repeats a `/gemini:review` with focus text, with
 * the model, target, and `--wait` the user gave, so it can be run as it stands.
 */
function buildAdversarialRetryCommand(options, shorthand, focusTokens) {
  const parts = ["/gemini:adversarial-review"];
  if (shorthand) {
    parts.push(shorthand);
  }
  for (const key of ["base", "scope", "model", "effort"]) {
    if (options[key] != null) {
      parts.push(`--${key}`, quoteCommandArgument(String(options[key])));
    }
  }
  if (options.wait) {
    parts.push("--wait");
  }
  // Quote each focus word as the user grouped it; `--` keeps a word such as "--wait now" text.
  if (focusTokens.some((token) => token.startsWith("-"))) {
    parts.push("--");
  }
  parts.push(...focusTokens.map(quoteCommandArgument));
  return parts.join(" ");
}

function validateNativeReviewRequest(target, focusText, retryCommand = `/gemini:adversarial-review ${focusText.trim()}`) {
  if (focusText.trim()) {
    throw new Error(
      `\`/gemini:review\` runs the standard review and does not take custom focus text. Retry with \`${retryCommand}\` for focused review instructions.`
    );
  }
  if (target.mode !== "working-tree" && target.mode !== "branch") {
    throw new Error("This `/gemini:review` target is not supported. Retry with `/gemini:adversarial-review` for custom targeting.");
  }
}

function renderStatusPayload(report, asJson) {
  return asJson ? report : renderStatusReport(report);
}

function findLatestResumableTaskJob(jobs) {
  return (
    jobs.find(
      (job) =>
        job.jobClass === "task" &&
        job.threadId &&
        !isActiveJob(job)
    ) ?? null
  );
}

async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const timeoutMs = parseMilliseconds("--timeout-ms", options.timeoutMs, DEFAULT_STATUS_WAIT_TIMEOUT_MS);
  const pollIntervalMs = Math.max(100, parseMilliseconds("--poll-interval-ms", options.pollIntervalMs, DEFAULT_STATUS_POLL_INTERVAL_MS));
  const deadline = Date.now() + timeoutMs;
  let snapshot = buildSingleJobSnapshot(cwd, reference);

  while (isActiveJob(snapshot.job) && Date.now() < deadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    snapshot = buildSingleJobSnapshot(cwd, reference);
  }

  return {
    ...snapshot,
    waitTimedOut: isActiveJob(snapshot.job),
    timeoutMs
  };
}

function resolveLatestTrackedTaskSession(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  reconcileStaleJobs(workspaceRoot);
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot)).filter((job) => job.id !== options.excludeJobId);
  const visibleJobs = filterJobsForCurrentSession(jobs);
  const activeTask = visibleJobs.find((job) => job.jobClass === "task" && isActiveJob(job));
  if (activeTask) {
    throw new Error(`Task ${activeTask.id} is still running. Wait for it with /gemini:result ${activeTask.id} --wait before continuing it.`);
  }
  return findLatestResumableTaskJob(visibleJobs);
}

function reviewFailureMessage(result) {
  return result.error?.message || String(result.stderr ?? "").trim() || `Gemini exited with status ${result.status}.`;
}

/**
 * Says why a review cannot be relied on, in a form scripts can branch on: `kind` names the cause
 * (`quota`, `capacity`, `authentication`, `timeout`, ..., or `incomplete` when the plugin blocked
 * Gemini by mistake) and `message` explains it. `null` for a complete review, whatever its verdict.
 *
 * @param {{ status: number, error?: { kind?: string, message?: string } | null, stderr?: string }} result
 * @param {string | null} incomplete
 * @returns {{ kind: string, message: string } | null}
 */
function describeReviewFailure(result, incomplete) {
  if (result.status !== 0) {
    return { kind: result.error?.kind ?? "unknown", message: reviewFailureMessage(result) };
  }
  if (incomplete) {
    return { kind: "incomplete", message: incomplete };
  }
  return null;
}

async function executeReviewRun(request) {
  ensureAgyAvailable(request.cwd);
  ensureGitRepository(request.cwd);

  const target = resolveReviewTarget(request.cwd, {
    base: request.base,
    scope: request.scope
  });
  const focusText = request.focusText?.trim() ?? "";
  const reviewName = request.reviewName ?? "Review";
  if (reviewName === "Review") {
    validateNativeReviewRequest(target, focusText);
  }

  const context = collectReviewContext(request.cwd, target);
  const prompt = buildReviewPrompt(reviewName === "Review" ? "review" : "adversarial-review", context, focusText);
  const result = await runReadOnlyGuarded(context.repoRoot, () =>
    runAgyTurn(context.repoRoot, {
      prompt,
      model: request.model,
      effort: request.effort,
      write: false,
      jsonSchemaPath: REVIEW_SCHEMA,
      onProgress: request.onProgress
    })
  );
  result.warnings = [...(request.notes ?? []), ...(result.warnings ?? [])];
  const parsed = parseStructuredOutput(result.finalMessage, {
    structuredOutput: result.status === 0 ? result.structuredOutput : null,
    status: result.status,
    failureMessage: result.status === 0 ? null : reviewFailureMessage(result)
  });
  const incomplete = result.status === 0 ? describeIncompleteRun(result.blockedToolCalls) : null;
  const payload = {
    review: reviewName,
    target,
    failure: describeReviewFailure(result, incomplete),
    incomplete,
    threadId: result.sessionId,
    sandboxed: result.sandboxed,
    context: {
      repoRoot: context.repoRoot,
      branch: context.branch,
      summary: context.summary,
      inputMode: context.inputMode,
      omittedFiles: context.omittedFiles
    },
    gemini: {
      status: result.status,
      model: result.model,
      stderr: result.stderr,
      stdout: result.finalMessage,
      deniedActions: result.deniedActions,
      blockedToolCalls: result.blockedToolCalls,
      usage: result.usage,
      warnings: result.warnings,
      error: result.error
    },
    result: parsed.parsed,
    rawOutput: parsed.rawOutput,
    parseError: parsed.parseError
  };

  return {
    // An incomplete review fails, so its job status and exit code cannot pass for a clean review.
    exitStatus: incomplete ? 1 : result.status,
    threadId: result.sessionId,
    sandboxed: result.sandboxed,
    payload,
    rendered: renderReviewResult(parsed, {
      incomplete,
      reviewLabel: reviewName,
      targetLabel: context.target.label,
      warnings: result.warnings,
      blockedToolCalls: result.blockedToolCalls,
      usage: result.usage,
      failureMessage: result.status === 0 ? null : reviewFailureMessage(result)
    }),
    summary:
      incomplete ??
      (result.status === 0
        ? parsed.parsed?.summary ?? parsed.parseError ?? firstMeaningfulLine(result.finalMessage, `${reviewName} finished.`)
        : firstMeaningfulLine(reviewFailureMessage(result), `${reviewName} failed.`)),
    errorMessage: incomplete ?? (result.status === 0 ? null : result.error?.message ?? null),
    jobTitle: `Gemini ${reviewName}`,
    jobClass: "review",
    targetLabel: context.target.label
  };
}

async function executeTaskRun(request) {
  const workspaceRoot = resolveWorkspaceRoot(request.cwd);
  ensureAgyAvailable(request.cwd);

  const taskMetadata = buildTaskRunMetadata({
    prompt: request.prompt,
    resumeLast: request.resumeLast
  });

  let resumeConversationId = null;
  if (request.resumeLast) {
    const latestTask = resolveLatestTrackedTaskSession(workspaceRoot, {
      excludeJobId: request.jobId
    });
    if (!latestTask) {
      throw new Error("No previous Gemini task conversation was found for this repository.");
    }
    resumeConversationId = latestTask.threadId;
  }

  if (!request.prompt && !resumeConversationId) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }

  const write = Boolean(request.write);
  const basePrompt = String(request.prompt ?? "").trim() || (resumeConversationId ? DEFAULT_CONTINUE_PROMPT : "");
  const run = () =>
    runAgyTurn(workspaceRoot, {
      resumeConversationId,
      prompt: write ? `${basePrompt}\n\n${WRITE_TASK_CONSTRAINTS}` : buildReadOnlyTaskPrompt(workspaceRoot, basePrompt),
      model: request.model,
      effort: request.effort,
      write,
      sandbox: Boolean(request.sandbox),
      web: request.web !== false,
      onProgress: request.onProgress
    });
  const result = write ? await runWriteGuarded(workspaceRoot, run) : await runReadOnlyGuarded(workspaceRoot, run);
  result.warnings = [...(request.notes ?? []), ...(result.warnings ?? [])];

  const rawOutput = typeof result.finalMessage === "string" ? result.finalMessage : "";
  const failureMessage = result.status === 0 ? "" : result.error?.message ?? result.stderr ?? "";
  // A task may already have changed files and its answer may still help, so it is flagged, not failed.
  const incomplete = result.status === 0 ? describeIncompleteRun(result.blockedToolCalls) : null;
  const rendered = renderTaskResult(
    {
      rawOutput,
      failureMessage
    },
    {
      title: taskMetadata.title,
      jobId: request.jobId ?? null,
      write,
      incomplete,
      warnings: result.warnings,
      changedFiles: result.changedFiles,
      blockedToolCalls: result.blockedToolCalls,
      usage: result.usage
    }
  );
  const payload = {
    status: result.status,
    incomplete,
    threadId: result.sessionId,
    sandboxed: result.sandboxed,
    model: result.model,
    rawOutput,
    touchedFiles: result.touchedFiles,
    changedFiles: result.changedFiles ?? [],
    deniedActions: result.deniedActions,
    blockedToolCalls: result.blockedToolCalls,
    usage: result.usage,
    warnings: result.warnings,
    error: result.error
  };

  return {
    exitStatus: result.status,
    threadId: result.sessionId,
    sandboxed: result.sandboxed,
    payload,
    rendered,
    // A failed run's partial output can start with anything, such as "{"; the error says more.
    summary:
      result.status === 0
        ? `${incomplete ? "Incomplete: " : ""}${firstMeaningfulLine(rawOutput, `${taskMetadata.title} finished.`)}`
        : firstMeaningfulLine(failureMessage, firstMeaningfulLine(rawOutput, `${taskMetadata.title} failed.`)),
    errorMessage: result.status === 0 ? null : result.error?.message ?? null,
    jobTitle: taskMetadata.title,
    jobClass: "task",
    write: Boolean(request.write)
  };
}

function buildReviewJobMetadata(reviewName, target) {
  return {
    kind: reviewName === "Adversarial Review" ? "adversarial-review" : "review",
    title: reviewName === "Review" ? "Gemini Review" : `Gemini ${reviewName}`,
    summary: `${reviewName} ${target.label}`
  };
}

function buildTaskRunMetadata({ prompt, resumeLast = false, stopGate = false }) {
  if (stopGate) {
    return {
      title: "Gemini Stop Gate Review",
      summary: "Stop-gate review of previous Claude turn"
    };
  }

  const title = resumeLast ? "Gemini Resume" : "Gemini Task";
  const fallbackSummary = resumeLast ? DEFAULT_CONTINUE_PROMPT : "Task";
  return {
    title,
    summary: shorten(prompt || fallbackSummary)
  };
}

function renderQueuedTaskLaunch(payload) {
  return `${payload.title} started in the background as ${payload.jobId}. Check /gemini:status ${payload.jobId} for progress.\n`;
}

function getJobKindLabel(kind, jobClass) {
  if (kind === "adversarial-review") {
    return "adversarial-review";
  }
  if (jobClass === GATE_JOB_CLASS) {
    return "review-gate";
  }
  return jobClass === "review" ? "review" : "rescue";
}

function createCompanionJob({ prefix, kind, title, workspaceRoot, jobClass, summary, write = false }) {
  return createJobRecord({
    id: generateJobId(prefix),
    kind,
    kindLabel: getJobKindLabel(kind, jobClass),
    title,
    workspaceRoot,
    jobClass,
    summary,
    write
  });
}

function createTrackedProgress(job, options = {}) {
  const logFile = options.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  return {
    logFile,
    progress: createProgressReporter({
      stderr: Boolean(options.stderr),
      logFile,
      onEvent: createJobProgressUpdater(job.workspaceRoot, job.id)
    })
  };
}

function buildTaskJob(workspaceRoot, taskMetadata, { write = false, stopGate = false } = {}) {
  return createCompanionJob({
    prefix: stopGate ? "gate" : "task",
    kind: stopGate ? "stop-gate" : "task",
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: stopGate ? GATE_JOB_CLASS : "task",
    summary: taskMetadata.summary,
    write
  });
}

function buildTaskRequest({ cwd, model, effort, notes = [], prompt, write, sandbox, web, resumeLast, jobId }) {
  return {
    cwd,
    model,
    effort,
    notes,
    prompt,
    write,
    sandbox,
    web,
    resumeLast,
    jobId
  };
}

async function readTaskPrompt(cwd, options, positionals) {
  if (options["prompt-file"]) {
    return fs.readFileSync(path.resolve(cwd, options["prompt-file"]), "utf8");
  }

  const positionalPrompt = positionals.join(" ");
  return positionalPrompt || readStdinIfPiped();
}

function requireTaskRequest(prompt, resumeLast) {
  if (!prompt && !resumeLast) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }
}

async function runForegroundCommand(job, runner, options = {}) {
  const { logFile, progress } = createTrackedProgress(job, {
    logFile: options.logFile,
    stderr: !options.json
  });
  const execution = await runTrackedJob(job, () => runner(progress), { logFile });
  outputResult(options.json ? execution.payload : execution.rendered, options.json);
  if (execution.exitStatus !== 0) {
    process.exitCode = execution.exitStatus;
  }
  return execution;
}

/** Resolves to the worker's pid once it runs, and rejects when it could not be started. */
function spawnDetachedJobWorker(cwd, jobId) {
  const scriptPath = path.join(ROOT_DIR, "scripts", "gemini-companion.mjs");
  const child = spawn(process.execPath, [scriptPath, "task-worker", "--cwd", cwd, "--job-id", jobId], {
    cwd,
    env: process.env,
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.unref();
  return new Promise((resolve, reject) => {
    child.once("spawn", () => resolve(child.pid));
    child.once("error", reject);
  });
}

/**
 * Records a job and starts its detached worker. The record is written before the worker starts,
 * so the worker always finds it. `extra` lands in the record, such as the pid of a command that
 * follows the job.
 */
async function enqueueDetachedJob(cwd, job, request, extra = {}) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, extra.followerPid || extra.followed ? "Started in a detached worker." : "Queued for background execution.");

  const { followed: _followed, ...recordExtra } = extra;
  const queuedRecord = {
    ...job,
    ...recordExtra,
    status: "queued",
    phase: "queued",
    pid: null,
    logFile,
    request
  };
  writeJobFile(job.workspaceRoot, job.id, queuedRecord);
  upsertJob(job.workspaceRoot, queuedRecord);
  const isQueued = (current) => current.status === "queued";
  try {
    const pid = await spawnDetachedJobWorker(cwd, job.id);
    // A worker that is already running has recorded its pid itself.
    transitionJob(job.workspaceRoot, job.id, isQueued, { pid, pidIdentity: processIdentity(pid) });
  } catch (error) {
    const errorMessage = `Could not start the worker for this Gemini job: ${error instanceof Error ? error.message : String(error)}`;
    transitionJob(job.workspaceRoot, job.id, isQueued, { status: "failed", phase: "failed", completedAt: nowIso(), errorMessage });
    appendLogLine(logFile, errorMessage);
    throw new Error(errorMessage);
  }

  return {
    payload: {
      jobId: job.id,
      status: "queued",
      title: job.title,
      summary: job.summary,
      logFile
    },
    logFile
  };
}

function parseMilliseconds(option, value, defaultMs) {
  if (value == null || String(value).trim() === "") {
    return defaultMs;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${option} must be a number of milliseconds, not "${value}".`);
  }
  return parsed;
}

function resolveWaitBudgetMs(value) {
  return parseMilliseconds("--wait-budget-ms", value ?? process.env[WAIT_BUDGET_ENV], DEFAULT_WAIT_BUDGET_MS);
}

/** Copies the worker's progress lines from the job log to stderr, as a foreground run prints them. */
function createLogTail(logFile) {
  let offset = 0;
  let pending = "";
  return () => {
    if (!logFile) {
      return;
    }
    let chunk = "";
    try {
      const size = fs.statSync(logFile).size;
      if (size <= offset) {
        return;
      }
      const fd = fs.openSync(logFile, "r");
      try {
        const buffer = Buffer.alloc(size - offset);
        fs.readSync(fd, buffer, 0, buffer.length, offset);
        chunk = buffer.toString("utf8");
        offset = size;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return;
    }
    const lines = (pending + chunk).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const match = LOG_LINE_PATTERN.exec(line);
      if (match && match[1].trim()) {
        process.stderr.write(`[gemini] ${match[1].trim()}\n`);
      }
    }
  };
}

function renderStillRunning(payload) {
  const minutes = Math.round(payload.waitBudgetMs / 6000) / 10;
  return [
    `${payload.title} ${payload.jobId} is still running: this command stopped following it after ${minutes} minute(s), and Gemini keeps working in the background.`,
    `- Wait for it and read the result: /gemini:result ${payload.jobId} --wait`,
    `- Stop it: /gemini:cancel ${payload.jobId}`,
    ""
  ].join("\n");
}

/**
 * Starts a review or task in a detached worker and follows it until it finishes or the wait
 * budget runs out. A Bash call that is cut off then loses nothing: the job keeps its result, and
 * `/gemini:status` and `/gemini:result` find it by the id this command prints.
 *
 * A write run stops when this command dies (the worker watches `followerPid`), so pressing Esc
 * still stops edits to the repository. A read-only run keeps going and keeps its result.
 */
async function runDetachedAndFollow(cwd, job, request, options = {}) {
  const waitBudgetMs = options.waitBudgetMs;
  const extra = request.write ? { followerPid: process.pid } : { followed: true };
  const { logFile } = await enqueueDetachedJob(cwd, job, request, extra);
  const tail = options.json ? () => {} : createLogTail(logFile);
  const deadline = Date.now() + waitBudgetMs;
  let lastReconcile = Date.now();

  for (;;) {
    tail();
    const stored = readStoredJob(job.workspaceRoot, job.id);
    if (stored && !isActiveJob(stored)) {
      tail();
      return finishFollowedJob(stored, options);
    }
    if (Date.now() >= deadline) {
      break;
    }
    if (Date.now() - lastReconcile >= 2000) {
      // A worker that died without a word is marked failed here, so the loop ends.
      reconcileStaleJobs(job.workspaceRoot);
      lastReconcile = Date.now();
      if (!listJobs(job.workspaceRoot).some((entry) => entry.id === job.id)) {
        // SessionEnd removes the records of the jobs it stops.
        throw new Error(`Gemini job ${job.id} was stopped and removed before it finished, for example because its Claude session ended.`);
      }
    }
    await sleep(Math.min(FOLLOW_POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())));
  }

  if (request.write) {
    // Hand the job over: the worker must not stop it when this command exits.
    transitionJob(job.workspaceRoot, job.id, isActiveJob, { followerPid: null });
  }
  appendLogLine(logFile, `The command that started this job stopped following it after ${waitBudgetMs} ms; the job continues.`);
  const payload = {
    jobId: job.id,
    status: "running",
    stillRunning: true,
    title: job.title,
    summary: job.summary,
    waitBudgetMs,
    logFile
  };
  outputCommandResult(payload, renderStillRunning(payload), options.json);
}

function finishFollowedJob(stored, options = {}) {
  if (stored.status === "cancelled") {
    throw Object.assign(
      new Error(`Gemini job ${stored.id} was cancelled.${stored.errorMessage && stored.errorMessage !== "Cancelled by user." ? ` ${stored.errorMessage}` : ""}`),
      { failureKind: "cancelled" }
    );
  }
  if (stored.rendered == null && stored.result == null) {
    // The run failed before Gemini answered, for example an unknown model or no conversation to
    // resume: report it as the in-process run did, as an error.
    throw new Error(stored.errorMessage || `Gemini job ${stored.id} ${stored.status} without output.`);
  }
  outputResult(options.json ? stored.result : stored.rendered ?? "", options.json);
  if (stored.status !== "completed") {
    process.exitCode = 1;
  }
}

/**
 * Runs a foreground review or task: in a followed detached worker, or in this process when
 * `inProcess` is set (the stop-time review gate, which has its own timeout and must not leave a
 * job behind).
 */
async function runForegroundJob(cwd, job, request, execute, options = {}) {
  if (options.inProcess) {
    await runForegroundCommand(job, (progress) => execute({ ...request, onProgress: progress }), { json: options.json });
    return;
  }
  await runDetachedAndFollow(cwd, job, request, options);
}

async function handleReviewCommand(argv, config) {
  const parsed = parseCommandInput(argv, {
    valueOptions: ["base", "scope", "model", "effort", "cwd", "wait-budget-ms"],
    booleanOptions: ["json", "background", "wait", "in-process"]
  });
  const { options } = parsed;
  const { spec, rest: positionals } = takeModelShorthand(parsed.positionals);
  if (isHelpRequest(positionals)) {
    printUsage(config.reviewName === "Review" ? "review" : "adversarial-review");
    return;
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const focusText = positionals.join(" ").trim();
  const target = resolveReviewTarget(cwd, {
    base: options.base,
    scope: options.scope
  });

  config.validateRequest?.(
    target,
    focusText,
    buildAdversarialRetryCommand(options, spec ? parsed.positionals[0] : null, positionals)
  );
  const waitBudgetMs = resolveWaitBudgetMs(options["wait-budget-ms"]);
  let modelChoice;
  try {
    modelChoice = resolveModelChoice(cwd, options, spec);
  } catch (error) {
    // A model shortcut asks agy for its models, which fails like a run does when agy is missing or
    // signed out. Argument errors, such as two models, stay plain errors.
    if (!options.json || failureKindOf(error) == null) {
      throw error;
    }
    outputReviewError(error);
    return;
  }
  const { model, effort, notes } = modelChoice;
  const metadata = buildReviewJobMetadata(config.reviewName, target);
  const job = createCompanionJob({
    prefix: "review",
    kind: metadata.kind,
    title: metadata.title,
    workspaceRoot,
    jobClass: "review",
    summary: metadata.summary
  });
  try {
    ensureAgyAvailable(cwd);
    await runForegroundJob(
      cwd,
      job,
      {
        cwd,
        base: options.base ?? null,
        scope: options.scope ?? null,
        model,
        effort,
        notes,
        focusText,
        reviewName: config.reviewName
      },
      executeReviewRun,
      { json: options.json, inProcess: options["in-process"], waitBudgetMs }
    );
  } catch (error) {
    if (!options.json) {
      throw error;
    }
    outputReviewError(error);
  }
}

/**
 * @param {unknown} error
 * @returns {string | null}
 */
function failureKindOf(error) {
  return error instanceof Error && "failureKind" in error && typeof error.failureKind === "string" ? error.failureKind : null;
}

/**
 * With `--json`, a review that could not run still prints JSON with a `failure`, so a script reads
 * one shape for every outcome: agy missing, a cancelled job, or a worker that failed before Gemini
 * answered.
 *
 * @param {unknown} error
 */
function outputReviewError(error) {
  const message = error instanceof Error ? error.message : String(error);
  const kind = failureKindOf(error) ?? "error";
  outputResult({ failure: { kind, message } }, true);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

async function handleReview(argv) {
  return handleReviewCommand(argv, {
    reviewName: "Review",
    validateRequest: validateNativeReviewRequest
  });
}

async function handleTask(argv) {
  const parsed = parseCommandInput(argv, {
    valueOptions: ["model", "effort", "cwd", "prompt-file", "wait-budget-ms"],
    booleanOptions: ["json", "write", "resume-last", "resume", "fresh", "background", "stop-gate"]
  });
  const { options } = parsed;
  const { spec, rest: positionals } = takeModelShorthand(parsed.positionals);
  if (isHelpRequest(positionals)) {
    printUsage("task");
    return;
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const { model, effort, notes } = resolveModelChoice(cwd, options, spec);
  const prompt = await readTaskPrompt(cwd, options, positionals);

  const resumeLast = Boolean(options["resume-last"] || options.resume);
  const fresh = Boolean(options.fresh);
  if (resumeLast && fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }
  const write = Boolean(options.write);
  // The stop hook's own review: it runs in this process, and never counts as the user's rescue.
  const stopGate = Boolean(options["stop-gate"]);
  if (stopGate && (write || resumeLast || options.background)) {
    throw new Error("--stop-gate runs a new read-only review in the foreground; it takes no --write, --resume, or --background.");
  }
  const sandbox = resolveSandbox(workspaceRoot);
  const web = resolveWeb(workspaceRoot);
  const taskMetadata = buildTaskRunMetadata({
    prompt,
    resumeLast,
    stopGate
  });

  if (options.background) {
    ensureAgyAvailable(cwd);
    requireTaskRequest(prompt, resumeLast);

    const job = buildTaskJob(workspaceRoot, taskMetadata, { write });
    const request = buildTaskRequest({
      cwd,
      model,
      effort,
      notes,
      prompt,
      write,
      sandbox,
      web,
      resumeLast,
      jobId: job.id
    });
    const { payload } = await enqueueDetachedJob(cwd, job, request);
    outputCommandResult(payload, renderQueuedTaskLaunch(payload), options.json);
    return;
  }

  const waitBudgetMs = resolveWaitBudgetMs(options["wait-budget-ms"]);
  const job = buildTaskJob(workspaceRoot, taskMetadata, { write, stopGate });
  if (!stopGate) {
    ensureAgyAvailable(cwd);
    requireTaskRequest(prompt, resumeLast);
  }
  await runForegroundJob(
    cwd,
    job,
    buildTaskRequest({ cwd, model, effort, notes, prompt, write, sandbox, web, resumeLast, jobId: job.id }),
    executeTaskRun,
    { json: options.json, inProcess: stopGate, waitBudgetMs }
  );
}

/**
 * Stops this worker's run once nobody wants it any more: when the command that follows a write run
 * died without handing the job over, for example because the user pressed Esc or Claude Code killed
 * the Bash call, so edits do not continue unseen, and when the job was cancelled or removed by a
 * process that could not stop this one.
 */
function watchJob(workspaceRoot, jobId) {
  const timer = setInterval(() => {
    const job = listJobs(workspaceRoot).find((entry) => entry.id === jobId);
    if (job && isActiveJob(job)) {
      const { followerPid } = job;
      if (!followerPid || processAlive(followerPid)) {
        return;
      }
      const message = "Stopped because the command that started this write run was stopped, so Gemini does not keep editing the repository.";
      // Checked again under the lock: a follower that exited because the job just finished, or
      // that has just handed the job over, must not get it cancelled.
      const stopped = transitionJob(workspaceRoot, jobId, (current) => isActiveJob(current) && current.followerPid === followerPid, {
        status: "cancelled",
        phase: "cancelled",
        pid: null,
        geminiPid: null,
        completedAt: nowIso(),
        errorMessage: message,
        summary: message
      });
      if (!stopped) {
        return;
      }
      appendLogLine(job.logFile, message);
    } else if (job && job.status !== "cancelled") {
      return;
    }
    clearInterval(timer);
    // The run stops Gemini on this signal and exits without recording a result. Before Gemini has
    // started, the signal just ends this process.
    process.kill(process.pid, "SIGTERM");
  }, JOB_WATCH_INTERVAL_MS);
  timer.unref();
  return timer;
}

async function handleTaskWorker(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "job-id"]
  });

  if (!options["job-id"]) {
    throw new Error("Missing required --job-id for task-worker.");
  }

  const workspaceRoot = resolveCommandWorkspace(options);
  const storedJob = readStoredJob(workspaceRoot, options["job-id"]);
  if (!storedJob) {
    throw new Error(`No stored job found for ${options["job-id"]}.`);
  }

  const request = storedJob.request;
  if (!request || typeof request !== "object") {
    throw new Error(`Stored job ${options["job-id"]} is missing its request payload.`);
  }
  const watch = watchJob(workspaceRoot, storedJob.id);

  const { logFile, progress } = createTrackedProgress(
    {
      ...storedJob,
      workspaceRoot
    },
    {
      logFile: storedJob.logFile ?? null
    }
  );
  const execute = storedJob.jobClass === "review" ? executeReviewRun : executeTaskRun;
  try {
    await runTrackedJob(
      {
        ...storedJob,
        workspaceRoot,
        logFile
      },
      () =>
        execute({
          ...request,
          onProgress: progress
        }),
      { logFile, queued: true }
    );
  } finally {
    clearInterval(watch);
  }
}

async function handleStatus(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "timeout-ms", "poll-interval-ms"],
    booleanOptions: ["json", "all", "wait"]
  });

  const cwd = resolveCommandCwd(options);
  let reference = positionals[0] ?? "";
  if (!reference && options.wait) {
    // Without an id, wait for the session's only running job; with none running there is
    // nothing to wait for, so show the overview.
    reference = resolveOnlyActiveJob(cwd, "/gemini:status --wait", { env: process.env }).job?.id ?? "";
  }
  if (reference) {
    const snapshot = options.wait
      ? await waitForSingleJobSnapshot(cwd, reference, {
          timeoutMs: options["timeout-ms"],
          pollIntervalMs: options["poll-interval-ms"]
        })
      : buildSingleJobSnapshot(cwd, reference);
    outputCommandResult(snapshot, renderJobStatusReport(snapshot.job), options.json);
    return;
  }

  const report = buildStatusSnapshot(cwd, { all: options.all });
  outputResult(renderStatusPayload(report, options.json), options.json);
}

/**
 * Waits up to the wait budget for the job `result --wait` picked to finish. Returns the job as it
 * stands then, which is still active when the budget ran out.
 */
async function waitForResultJob(cwd, reference, waitBudgetMs) {
  const { workspaceRoot, job } = resolveWaitableResultJob(cwd, reference);
  const deadline = Date.now() + waitBudgetMs;
  let current = job;
  while (isActiveJob(current) && Date.now() < deadline) {
    await sleep(Math.min(RESULT_WAIT_POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())));
    try {
      // Reconciles stale jobs, so a worker that died is reported as failed instead of waited on.
      current = buildSingleJobSnapshot(cwd, job.id).job;
    } catch (error) {
      if (!listJobs(workspaceRoot).some((entry) => entry.id === job.id)) {
        // SessionEnd removes the records of the jobs it stops.
        throw new Error(`Gemini job ${job.id} was stopped and removed before it finished, for example because its Claude session ended.`);
      }
      throw error;
    }
  }
  return current;
}

async function handleResult(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "wait-budget-ms"],
    booleanOptions: ["json", "wait"]
  });

  const cwd = resolveCommandCwd(options);
  let reference = positionals[0] ?? "";
  if (options.wait) {
    const waitBudgetMs = resolveWaitBudgetMs(options["wait-budget-ms"]);
    const waited = await waitForResultJob(cwd, reference, waitBudgetMs);
    if (isActiveJob(waited)) {
      const payload = {
        jobId: waited.id,
        status: waited.status,
        stillRunning: true,
        title: waited.title,
        summary: waited.summary,
        waitBudgetMs,
        logFile: waited.logFile
      };
      outputCommandResult(payload, renderStillRunning(payload), options.json);
      return;
    }
    reference = waited.id;
  }
  const { workspaceRoot, job } = resolveResultJob(cwd, reference);
  const storedJob = readStoredJob(workspaceRoot, job.id);
  const payload = {
    job,
    storedJob
  };

  outputCommandResult(payload, renderStoredJobResult(job, storedJob), options.json);
}

function handleTaskResumeCandidate(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const workspaceRoot = resolveCommandWorkspace(options);
  reconcileStaleJobs(workspaceRoot);
  const sessionId = getCurrentSessionId();
  const jobs = filterJobsForCurrentSession(sortJobsNewestFirst(listJobs(workspaceRoot)));
  const candidate = findLatestResumableTaskJob(jobs);

  const payload = {
    available: Boolean(candidate),
    sessionId,
    candidate:
      candidate == null
        ? null
        : {
            id: candidate.id,
            status: candidate.status,
            title: candidate.title ?? null,
            summary: candidate.summary ?? null,
            threadId: candidate.threadId,
            completedAt: candidate.completedAt ?? null,
            updatedAt: candidate.updatedAt ?? null
          }
  };

  const rendered = candidate
    ? `Resumable task found: ${candidate.id} (${candidate.status}).\n`
    : "No resumable task found for this session.\n";
  outputCommandResult(payload, rendered, options.json);
}

async function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveCancelableJob(cwd, reference, { env: process.env });
  // Recorded first, so that neither a late result nor a worker that has yet to start can win.
  const completedAt = nowIso();
  const cancelled = transitionJob(
    workspaceRoot,
    job.id,
    isActiveJob,
    { status: "cancelled", phase: "cancelled", pid: null, geminiPid: null, completedAt, errorMessage: "Cancelled by user." },
    { cancelledAt: completedAt }
  );
  if (!cancelled) {
    throw new Error(`Job ${job.id} finished before it could be cancelled. Read its result with /gemini:result ${job.id}.`);
  }

  const [{ geminiPid, geminiStop, error }] = stopJobProcesses([cancelled.previous]);
  if (geminiStop.attempted && !geminiStop.error) {
    appendLogLine(
      job.logFile,
      geminiStop.delivered
        ? `Stopped Gemini process group ${geminiPid}${geminiStop.escalated ? " (escalated to SIGKILL)" : ""}.`
        : `Gemini process group ${geminiPid} had already exited.`
    );
  }
  const stopError = error ? (error instanceof Error ? error.message : String(error)) : null;
  if (stopError) {
    appendLogLine(job.logFile, `Could not stop the job's processes: ${stopError}`);
  }
  appendLogLine(job.logFile, "Cancelled by user.");

  const payload = {
    jobId: job.id,
    status: "cancelled",
    title: job.title,
    geminiStopAttempted: Boolean(geminiStop.attempted),
    geminiStopped: Boolean(geminiStop.delivered),
    stopError
  };

  outputCommandResult(payload, renderCancelReport(cancelled.job, stopError), options.json);
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    printUsage();
    return;
  }
  // These commands take no free text, so `--help` anywhere is a help request. It must never reach
  // the handler: `cancel "<id> --help"` would otherwise cancel the job.
  if (["setup", "status", "result", "cancel", "task-resume-candidate"].includes(subcommand)) {
    if (normalizeArgv(argv).some((token) => token === "--help" || token === "-h")) {
      printUsage(subcommand);
      return;
    }
  }

  switch (subcommand) {
    case "setup":
      await handleSetup(argv);
      break;
    case "review":
      await handleReview(argv);
      break;
    case "adversarial-review":
      await handleReviewCommand(argv, {
        reviewName: "Adversarial Review"
      });
      break;
    case "task":
      await handleTask(argv);
      break;
    case "task-worker":
      await handleTaskWorker(argv);
      break;
    case "status":
      await handleStatus(argv);
      break;
    case "result":
      await handleResult(argv);
      break;
    case "task-resume-candidate":
      handleTaskResumeCandidate(argv);
      break;
    case "cancel":
      await handleCancel(argv);
      break;
    default:
      throw new Error(`Unknown subcommand: ${subcommand}`);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
