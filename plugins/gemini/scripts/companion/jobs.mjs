// `status`, `result`, `cancel`, and `task-resume-candidate`: commands about recorded jobs.
import process from "node:process";

import { isActiveJob, listJobs, sortJobsNewestFirst, transitionJob } from "../lib/state.mjs";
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
} from "../lib/job-control.mjs";
import { appendLogLine, nowIso } from "../lib/tracked-jobs.mjs";
import { renderCancelReport, renderJobStatusReport, renderStatusReport, renderStoredJobResult } from "../lib/render.mjs";

import {
  outputCommandResult,
  outputResult,
  parseCommandInput,
  parseMilliseconds,
  resolveCommandCwd,
  resolveCommandWorkspace,
  resolveWaitBudgetMs,
  sleep
} from "./cli.mjs";
import { renderStillRunning } from "./job-runner.mjs";
import { findLatestResumableTaskJob } from "./runs.mjs";

const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
const RESULT_WAIT_POLL_INTERVAL_MS = 1000;

function renderStatusPayload(report, asJson) {
  return asJson ? report : renderStatusReport(report);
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

export async function handleStatus(argv) {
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

export async function handleResult(argv) {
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

export function handleTaskResumeCandidate(argv) {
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

export async function handleCancel(argv) {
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
