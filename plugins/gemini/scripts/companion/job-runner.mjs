// Starts jobs: in a detached worker, which the command follows or leaves in the background, or in this process.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { processIdentity } from "../lib/process.mjs";
import { GATE_JOB_CLASS, generateJobId, isActiveJob, listJobs, transitionJob, upsertJob, writeJobFile } from "../lib/state.mjs";
import { readStoredJob, reconcileStaleJobs } from "../lib/job-control.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  nowIso,
  runTrackedJob
} from "../lib/tracked-jobs.mjs";

import { outputCommandResult, outputResult, ROOT_DIR, sleep } from "./cli.mjs";

const FOLLOW_POLL_INTERVAL_MS = 250;
const LOG_LINE_PATTERN = /^\[\d{4}-\d{2}-\d{2}T[^\]]*Z\] (.*)$/;

function getJobKindLabel(kind, jobClass) {
  if (kind === "adversarial-review") {
    return "adversarial-review";
  }
  if (jobClass === GATE_JOB_CLASS) {
    return "review-gate";
  }
  return jobClass === "review" ? "review" : "rescue";
}

export function createCompanionJob({ prefix, kind, title, workspaceRoot, jobClass, summary, write = false }) {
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

export function createTrackedProgress(job, options = {}) {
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
export async function enqueueDetachedJob(cwd, job, request, extra = {}) {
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

export function renderStillRunning(payload) {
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
export async function runForegroundJob(cwd, job, request, execute, options = {}) {
  if (options.inProcess) {
    await runForegroundCommand(job, (progress) => execute({ ...request, onProgress: progress }), { json: options.json });
    return;
  }
  await runDetachedAndFollow(cwd, job, request, options);
}
