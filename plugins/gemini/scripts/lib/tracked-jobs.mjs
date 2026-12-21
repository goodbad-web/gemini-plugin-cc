import fs from "node:fs";
import process from "node:process";

import { processIdentity } from "./process.mjs";
import { isActiveJob, resolveJobLogFile, transitionJob, upsertJob, writeJobFile } from "./state.mjs";

export const SESSION_ID_ENV = "GEMINI_COMPANION_SESSION_ID";

export function nowIso() {
  return new Date().toISOString();
}

function normalizeProgressEvent(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return {
      message: String(value.message ?? "").trim(),
      phase: typeof value.phase === "string" && value.phase.trim() ? value.phase.trim() : null,
      threadId: typeof value.threadId === "string" && value.threadId.trim() ? value.threadId.trim() : null,
      childPid: Number.isInteger(value.childPid) && value.childPid > 0 ? value.childPid : null,
      stderrMessage: value.stderrMessage == null ? null : String(value.stderrMessage).trim(),
      logTitle: typeof value.logTitle === "string" && value.logTitle.trim() ? value.logTitle.trim() : null,
      logBody: value.logBody == null ? null : String(value.logBody).trimEnd()
    };
  }

  return {
    message: String(value ?? "").trim(),
    phase: null,
    threadId: null,
    childPid: null,
    stderrMessage: String(value ?? "").trim(),
    logTitle: null,
    logBody: null
  };
}

export function appendLogLine(logFile, message) {
  const normalized = String(message ?? "").trim();
  if (!logFile || !normalized) {
    return;
  }
  fs.appendFileSync(logFile, `[${nowIso()}] ${normalized}\n`, "utf8");
}

export function appendLogBlock(logFile, title, body) {
  if (!logFile || !body) {
    return;
  }
  fs.appendFileSync(logFile, `\n[${nowIso()}] ${title}\n${String(body).trimEnd()}\n`, "utf8");
}

export function createJobLogFile(workspaceRoot, jobId, title) {
  const logFile = resolveJobLogFile(workspaceRoot, jobId);
  fs.writeFileSync(logFile, "", "utf8");
  if (title) {
    appendLogLine(logFile, `Starting ${title}.`);
  }
  return logFile;
}

export function createJobRecord(base, options = {}) {
  const env = options.env ?? process.env;
  const sessionId = env[options.sessionIdEnv ?? SESSION_ID_ENV];
  return {
    ...base,
    createdAt: nowIso(),
    ...(sessionId ? { sessionId } : {})
  };
}

export function createJobProgressUpdater(workspaceRoot, jobId) {
  let lastPhase = null;
  let lastThreadId = null;
  let lastChildPid = null;

  return (event) => {
    const normalized = normalizeProgressEvent(event);
    /** @type {Record<string, unknown>} */
    const patch = {};
    let changed = false;

    if (normalized.phase && normalized.phase !== lastPhase) {
      lastPhase = normalized.phase;
      patch.phase = normalized.phase;
      changed = true;
    }

    if (normalized.threadId && normalized.threadId !== lastThreadId) {
      lastThreadId = normalized.threadId;
      patch.threadId = normalized.threadId;
      changed = true;
    }

    if (normalized.childPid && normalized.childPid !== lastChildPid) {
      lastChildPid = normalized.childPid;
      patch.geminiPid = normalized.childPid;
      patch.geminiPidIdentity = processIdentity(normalized.childPid);
      changed = true;
    }

    if (changed) {
      transitionJob(workspaceRoot, jobId, isActiveJob, patch);
    }
  };
}

export function createProgressReporter({ stderr = false, logFile = null, onEvent = null } = {}) {
  if (!stderr && !logFile && !onEvent) {
    return null;
  }

  return (eventOrMessage) => {
    const event = normalizeProgressEvent(eventOrMessage);
    const stderrMessage = event.stderrMessage ?? event.message;
    if (stderr && stderrMessage) {
      process.stderr.write(`[gemini] ${stderrMessage}\n`);
    }
    appendLogLine(logFile, event.message);
    appendLogBlock(logFile, event.logTitle, event.logBody);
    onEvent?.(event);
  };
}

/**
 * Runs a job and records its progress and result. With `queued`, the job was recorded by the
 * command that started this worker, and it only runs if nothing ended it in the meantime.
 * @returns {Promise<any>} what the runner returned, or null when the job was ended before it started
 */
export async function runTrackedJob(job, runner, options = {}) {
  const logFile = options.logFile ?? job.logFile ?? null;
  const running = {
    status: "running",
    startedAt: nowIso(),
    phase: "starting",
    pid: process.pid,
    pidIdentity: processIdentity(process.pid),
    logFile
  };
  if (options.queued) {
    if (!transitionJob(job.workspaceRoot, job.id, (current) => current.status === "queued", running)) {
      return null;
    }
  } else {
    writeJobFile(job.workspaceRoot, job.id, { ...job, ...running });
    upsertJob(job.workspaceRoot, { ...job, ...running });
  }

  // A cancelled job stays cancelled, and one whose session ended stays removed. Any other record,
  // even a wrong "failed", gives way to the result of the run itself.
  const finish = (patch, filePatch) =>
    transitionJob(
      job.workspaceRoot,
      job.id,
      (current) => current.status !== "cancelled",
      { ...patch, pid: null, geminiPid: null, completedAt: nowIso() },
      filePatch
    );

  try {
    const execution = await runner();
    const completed = execution.exitStatus === 0;
    const finished = finish(
      {
        status: completed ? "completed" : "failed",
        phase: completed ? "done" : "failed",
        threadId: execution.threadId ?? null,
        sandboxed: execution.sandboxed ?? null,
        summary: execution.summary,
        errorMessage: completed ? null : execution.errorMessage ?? null
      },
      { result: execution.payload, rendered: execution.rendered }
    );
    if (finished) {
      appendLogBlock(logFile, "Final output", execution.rendered);
    }
    return execution;
  } catch (error) {
    finish({ status: "failed", phase: "failed", errorMessage: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}
