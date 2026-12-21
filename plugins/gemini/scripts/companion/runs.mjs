// The Gemini runs behind reviews and tasks: builds the prompt, runs agy, and renders the answer.
import path from "node:path";

import {
  agySettingsPath,
  DEFAULT_CONTINUE_PROMPT,
  ensureAgyAvailable,
  parseStructuredOutput,
  readOutputSchema,
  runAgyTurn,
  WRITE_TASK_CONSTRAINTS
} from "../lib/agy.mjs";
import { describeIncompleteRun, findAutoRunFiles } from "../lib/agy-guard.mjs";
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
} from "../lib/git.mjs";
import { interpolateTemplate, loadPromptTemplate } from "../lib/prompts.mjs";
import { isActiveJob, listJobs, sortJobsNewestFirst } from "../lib/state.mjs";
import { filterJobsForCurrentSession, reconcileStaleJobs } from "../lib/job-control.mjs";
import { resolveWorkspaceRoot } from "../lib/workspace.mjs";
import { renderReviewResult, renderTaskResult } from "../lib/render.mjs";

import { ROOT_DIR } from "./cli.mjs";

const REVIEW_SCHEMA = path.join(ROOT_DIR, "schemas", "review-output.schema.json");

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

export function validateNativeReviewRequest(target, focusText, retryCommand = `/gemini:adversarial-review ${focusText.trim()}`) {
  if (focusText.trim()) {
    throw new Error(
      `\`/gemini:review\` runs the standard review and does not take custom focus text. Retry with \`${retryCommand}\` for focused review instructions.`
    );
  }
  if (target.mode !== "working-tree" && target.mode !== "branch") {
    throw new Error("This `/gemini:review` target is not supported. Retry with `/gemini:adversarial-review` for custom targeting.");
  }
}

export function findLatestResumableTaskJob(jobs) {
  return (
    jobs.find(
      (job) =>
        job.jobClass === "task" &&
        job.threadId &&
        !isActiveJob(job)
    ) ?? null
  );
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

export async function executeReviewRun(request) {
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

export async function executeTaskRun(request) {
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

export function buildTaskRunMetadata({ prompt, resumeLast = false, stopGate = false }) {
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
