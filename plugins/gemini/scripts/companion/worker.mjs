// `task-worker`: the detached process that runs one recorded job.
import process from "node:process";

import { processAlive } from "../lib/process.mjs";
import { isActiveJob, listJobs, transitionJob } from "../lib/state.mjs";
import { readStoredJob } from "../lib/job-control.mjs";
import { appendLogLine, nowIso, runTrackedJob } from "../lib/tracked-jobs.mjs";

import { parseCommandInput, resolveCommandWorkspace } from "./cli.mjs";
import { createTrackedProgress } from "./job-runner.mjs";
import { executeReviewRun, executeTaskRun } from "./runs.mjs";

const JOB_WATCH_INTERVAL_MS = 1000;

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

export async function handleTaskWorker(argv) {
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
