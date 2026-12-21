import fs from "node:fs";

import { describeSandbox } from "./agy.mjs";
import { getConfig, listJobs, readJobFile, resolveJobFile, updateState, writeJobFile } from "./state.mjs";
import { SESSION_ID_ENV } from "./tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

export const DEFAULT_MAX_STATUS_JOBS = 8;
export const DEFAULT_MAX_PROGRESS_LINES = 4;

/** The class of the stop hook's own reviews. They show in the status, but no command picks one unless it is named. */
export const GATE_JOB_CLASS = "gate";

function isUserJob(job) {
  return job.jobClass !== GATE_JOB_CLASS;
}

export function sortJobsNewestFirst(jobs) {
  return [...jobs].sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")));
}

function getCurrentSessionId(options = {}) {
  return options.env?.[SESSION_ID_ENV] ?? process.env[SESSION_ID_ENV] ?? null;
}

function filterJobsForCurrentSession(jobs, options = {}) {
  const sessionId = getCurrentSessionId(options);
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

function getJobTypeLabel(job) {
  if (typeof job.kindLabel === "string" && job.kindLabel) {
    return job.kindLabel;
  }
  if (job.kind === "adversarial-review") {
    return "adversarial-review";
  }
  if (job.jobClass === "review") {
    return "review";
  }
  if (job.jobClass === "task") {
    return "rescue";
  }
  if (job.kind === "review") {
    return "review";
  }
  if (job.kind === "task") {
    return "rescue";
  }
  return "job";
}

function stripLogPrefix(line) {
  return line.replace(/^\[[^\]]+\]\s*/, "").trim();
}

function isProgressBlockTitle(line) {
  return (
    ["Final output", "Assistant message", "Usage", "Review output"].includes(line)
  );
}

export function readJobProgressPreview(logFile, maxLines = DEFAULT_MAX_PROGRESS_LINES) {
  if (!logFile || !fs.existsSync(logFile)) {
    return [];
  }

  const lines = fs
    .readFileSync(logFile, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .filter((line) => line.startsWith("["))
    .map(stripLogPrefix)
    .filter((line) => line && !isProgressBlockTitle(line));

  return lines.slice(-maxLines);
}

function formatElapsedDuration(startValue, endValue = null) {
  const start = Date.parse(startValue ?? "");
  if (!Number.isFinite(start)) {
    return null;
  }

  const end = endValue ? Date.parse(endValue) : Date.now();
  if (!Number.isFinite(end) || end < start) {
    return null;
  }

  const totalSeconds = Math.max(0, Math.round((end - start) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

function looksLikeVerificationCommand(line) {
  return /\b(test|tests|lint|build|typecheck|type-check|check|verify|validate|pytest|jest|vitest|cargo test|npm test|pnpm test|yarn test|go test|mvn test|gradle test|tsc|eslint|ruff)\b/i.test(
    line
  );
}

function inferLegacyJobPhase(job, progressPreview = []) {
  switch (job.status) {
    case "queued":
      return "queued";
    case "cancelled":
      return "cancelled";
    case "failed":
      return "failed";
    case "completed":
      return "done";
    default:
      break;
  }

  for (let index = progressPreview.length - 1; index >= 0; index -= 1) {
    const line = progressPreview[index].toLowerCase();
    if (line.startsWith("starting gemini") || line.startsWith("resuming gemini") || line.startsWith("gemini session ready") || line.startsWith("gemini process started")) {
      return "starting";
    }
    if (line.startsWith("reviewer started") || line.includes("review mode")) {
      return "reviewing";
    }
    if (line.startsWith("searching the web:") || line.startsWith("reading:") || line.startsWith("fetching:") || line.startsWith("running tool:")) {
      return "investigating";
    }
    if (line.startsWith("running command:")) {
      return looksLikeVerificationCommand(line)
        ? "verifying"
        : job.jobClass === "review"
          ? "reviewing"
          : "investigating";
    }
    if (line.startsWith("command completed:") || line.startsWith("command failed:")) {
      return looksLikeVerificationCommand(line) ? "verifying" : "running";
    }
    if (line.startsWith("editing ") || line.startsWith("file edit ")) {
      return "editing";
    }
    if (line.startsWith("turn completed")) {
      return "finalizing";
    }
    if (line.startsWith("gemini error:") || line.startsWith("gemini run failed:")) {
      return "failed";
    }
  }

  return job.jobClass === "review" ? "reviewing" : "running";
}

export function enrichJob(job, options = {}) {
  const maxProgressLines = options.maxProgressLines ?? DEFAULT_MAX_PROGRESS_LINES;
  const enriched = {
    ...job,
    kindLabel: getJobTypeLabel(job),
    progressPreview:
      job.status === "queued" || job.status === "running" || job.status === "failed"
        ? readJobProgressPreview(job.logFile, maxProgressLines)
        : [],
    elapsed: formatElapsedDuration(job.startedAt ?? job.createdAt, job.completedAt ?? null),
    duration:
      job.status === "completed" || job.status === "failed" || job.status === "cancelled"
        ? formatElapsedDuration(job.startedAt ?? job.createdAt, job.completedAt ?? job.updatedAt)
        : null
  };

  return {
    ...enriched,
    phase: enriched.phase ?? inferLegacyJobPhase(enriched, enriched.progressPreview)
  };
}

export const STALE_JOB_MESSAGE =
  "The Gemini job's process exited without finishing, for example after a restart, a crash, or a killed terminal.";

export function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function isStale(job) {
  return (job.status === "queued" || job.status === "running") && Number.isInteger(job.pid) && job.pid > 0 && !processAlive(job.pid);
}

/**
 * Marks queued or running jobs whose process is gone as failed, so a worker that died without
 * cleaning up does not stay "running" forever and block resuming. Returns the ids it changed.
 */
export function reconcileStaleJobs(workspaceRoot) {
  if (!listJobs(workspaceRoot).some(isStale)) {
    return [];
  }
  const completedAt = new Date().toISOString();
  const staleIds = [];
  updateState(workspaceRoot, (state) => {
    for (const job of state.jobs) {
      // Check again under the lock: the job may have finished in the meantime.
      if (isStale(job)) {
        Object.assign(job, { status: "failed", phase: "failed", pid: null, geminiPid: null, completedAt, updatedAt: completedAt, errorMessage: STALE_JOB_MESSAGE });
        staleIds.push(job.id);
      }
    }
  });
  for (const id of staleIds) {
    const stored = readStoredJob(workspaceRoot, id);
    if (stored && (stored.status === "queued" || stored.status === "running")) {
      writeJobFile(workspaceRoot, id, { ...stored, status: "failed", phase: "failed", pid: null, geminiPid: null, completedAt, errorMessage: STALE_JOB_MESSAGE });
    }
  }
  return staleIds;
}

export function readStoredJob(workspaceRoot, jobId) {
  const jobFile = resolveJobFile(workspaceRoot, jobId);
  if (!fs.existsSync(jobFile)) {
    return null;
  }
  return readJobFile(jobFile);
}

function matchJobReference(jobs, reference, predicate = () => true) {
  const filtered = jobs.filter(predicate);
  if (!reference) {
    return filtered[0] ?? null;
  }

  const exact = filtered.find((job) => job.id === reference);
  if (exact) {
    return exact;
  }

  const prefixMatches = filtered.filter((job) => job.id.startsWith(reference));
  if (prefixMatches.length === 1) {
    return prefixMatches[0];
  }
  if (prefixMatches.length > 1) {
    throw new Error(`Job reference "${reference}" is ambiguous. Use a longer job id.`);
  }

  throw new Error(`No job found for "${reference}". Run /gemini:status to list known jobs.`);
}

export function buildStatusSnapshot(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  reconcileStaleJobs(workspaceRoot);
  const config = getConfig(workspaceRoot);
  const jobs = sortJobsNewestFirst(filterJobsForCurrentSession(listJobs(workspaceRoot), options));
  const maxJobs = options.maxJobs ?? DEFAULT_MAX_STATUS_JOBS;
  const maxProgressLines = options.maxProgressLines ?? DEFAULT_MAX_PROGRESS_LINES;

  const running = jobs
    .filter((job) => job.status === "queued" || job.status === "running")
    .map((job) => enrichJob(job, { maxProgressLines }));

  const latestFinishedRaw = jobs.find((job) => isUserJob(job) && job.status !== "queued" && job.status !== "running") ?? null;
  const latestFinished = latestFinishedRaw ? enrichJob(latestFinishedRaw, { maxProgressLines }) : null;

  const recent = (options.all ? jobs : jobs.slice(0, maxJobs))
    .filter((job) => job.status !== "queued" && job.status !== "running" && job.id !== latestFinished?.id)
    .map((job) => enrichJob(job, { maxProgressLines }));

  return {
    workspaceRoot,
    config,
    sandbox: describeSandbox(config),
    running,
    latestFinished,
    recent,
    needsReview: Boolean(config.stopReviewGate)
  };
}

export function buildSingleJobSnapshot(cwd, reference, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  reconcileStaleJobs(workspaceRoot);
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot));
  const selected = matchJobReference(jobs, reference);
  if (!selected) {
    throw new Error(`No job found for "${reference}". Run /gemini:status to inspect known jobs.`);
  }

  return {
    workspaceRoot,
    job: enrichJob(selected, { maxProgressLines: options.maxProgressLines })
  };
}

export function resolveResultJob(cwd, reference) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  reconcileStaleJobs(workspaceRoot);
  const jobs = sortJobsNewestFirst(reference ? listJobs(workspaceRoot) : filterJobsForCurrentSession(listJobs(workspaceRoot)).filter(isUserJob));
  if (reference) {
    // Match the id against every job first, so a job that is still running says so instead of
    // "No job found".
    const job = matchJobReference(jobs, reference);
    if (job.status === "queued" || job.status === "running") {
      throw new Error(`Job ${job.id} is still ${job.status}. Wait for it and read the result with /gemini:result ${job.id} --wait.`);
    }
    return { workspaceRoot, job };
  }

  const selected = matchJobReference(
    jobs,
    reference,
    (job) => job.status === "completed" || job.status === "failed" || job.status === "cancelled"
  );

  if (selected) {
    return { workspaceRoot, job: selected };
  }

  const active = matchJobReference(jobs, reference, (job) => job.status === "queued" || job.status === "running");
  if (active) {
    throw new Error(`Job ${active.id} is still ${active.status}. Wait for it and read the result with /gemini:result ${active.id} --wait.`);
  }

  if (reference) {
    throw new Error(`No finished job found for "${reference}". Run /gemini:status to inspect active jobs.`);
  }

  throw new Error("No finished Gemini jobs found for this repository yet.");
}

function describeJobChoices(jobs) {
  return jobs.map((job) => (job.summary ? `${job.id} (${job.summary})` : job.id)).join(", ");
}

/**
 * Returns the session's only running job, or null when none runs. Several running jobs are an
 * error that lists them, so the user can pick one without running /gemini:status first.
 * @param {string} command the slash command that needs a job id, for the error
 */
export function resolveOnlyActiveJob(cwd, command, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  reconcileStaleJobs(workspaceRoot);
  const activeJobs = sortJobsNewestFirst(filterJobsForCurrentSession(listJobs(workspaceRoot), options)).filter(
    (job) => isUserJob(job) && (job.status === "queued" || job.status === "running")
  );
  if (activeJobs.length > 1) {
    throw new Error(`Multiple Gemini jobs are active: ${describeJobChoices(activeJobs)}. Pass a job id to ${command}.`);
  }
  return { workspaceRoot, job: activeJobs[0] ?? null };
}

/**
 * Picks the job that `result --wait` waits for: the named job whatever its status, else the
 * session's only running job, else the session's latest finished job.
 */
export function resolveWaitableResultJob(cwd, reference) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  reconcileStaleJobs(workspaceRoot);
  if (reference) {
    return { workspaceRoot, job: matchJobReference(sortJobsNewestFirst(listJobs(workspaceRoot)), reference) };
  }

  const active = resolveOnlyActiveJob(cwd, "/gemini:result --wait");
  if (active.job) {
    return active;
  }
  return resolveResultJob(cwd, "");
}

export function resolveCancelableJob(cwd, reference, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  reconcileStaleJobs(workspaceRoot);
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot));
  const activeJobs = jobs.filter((job) => job.status === "queued" || job.status === "running");

  if (reference) {
    const selected = matchJobReference(activeJobs, reference);
    if (!selected) {
      throw new Error(`No active job found for "${reference}".`);
    }
    return { workspaceRoot, job: selected };
  }

  const sessionJobs = filterJobsForCurrentSession(activeJobs, options);
  const userJobs = sessionJobs.filter(isUserJob);
  const sessionScopedActiveJobs = userJobs.length > 0 ? userJobs : sessionJobs;

  if (sessionScopedActiveJobs.length === 1) {
    return { workspaceRoot, job: sessionScopedActiveJobs[0] };
  }
  if (sessionScopedActiveJobs.length > 1) {
    throw new Error(
      `Multiple Gemini jobs are active: ${describeJobChoices(sessionScopedActiveJobs)}. Pass a job id to /gemini:cancel.`
    );
  }

  if (getCurrentSessionId(options)) {
    throw new Error("No active Gemini jobs to cancel for this session.");
  }

  throw new Error("No active Gemini jobs to cancel.");
}
