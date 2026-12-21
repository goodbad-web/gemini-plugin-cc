#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";

import { readStdin } from "./lib/fs.mjs";
import { getHeadCommit } from "./lib/git.mjs";
import { stopJobProcesses } from "./lib/job-control.mjs";
import { readGateSession, updateGateSession } from "./lib/review-gate-state.mjs";
import { getConfig, isActiveJob, loadState, PLUGIN_DATA_ENV, resolveStateFile, updateState } from "./lib/state.mjs";
import { SESSION_ID_ENV } from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

// In hook processes CLAUDE_PLUGIN_DATA belongs to this plugin.
process.env[PLUGIN_DATA_ENV] ||= process.env.CLAUDE_PLUGIN_DATA ?? "";

// Claude Code stops this hook after 5 seconds.
const STOP_GRACE_MS = 1500;

async function readHookInput() {
  const raw = (await readStdin()).trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

function shellEscape(value) {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`;
}

/**
 * Appends an export to CLAUDE_ENV_FILE unless the file's last export of that variable already
 * sets the same value. SessionStart runs again on resume and after compaction, and the file
 * persists, so unconditional appends made it grow with every start until Bash calls failed with
 * E2BIG in long sessions. Bash sources the file, so the last export wins: comparing with it
 * rather than with any earlier line keeps the value current when it changes and changes back.
 * Appending, not rewriting, keeps lines that other plugins' hooks wrote to the same file.
 */
function appendEnvVar(name, value) {
  const envFile = process.env.CLAUDE_ENV_FILE;
  if (!envFile || value == null || value === "") {
    return;
  }
  const line = `export ${name}=${shellEscape(value)}`;
  let existing = "";
  try {
    existing = fs.readFileSync(envFile, "utf8");
  } catch {
    // The file does not exist yet.
  }
  const lastExport = existing
    .split(/\r?\n/)
    .filter((entry) => entry.startsWith(`export ${name}=`))
    .at(-1);
  if (lastExport === line) {
    return;
  }
  const separator = existing && !existing.endsWith("\n") ? "\n" : "";
  fs.appendFileSync(envFile, `${separator}${line}\n`, "utf8");
}

function cleanupSessionJobs(cwd, sessionId) {
  if (!cwd || !sessionId) {
    return;
  }

  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const stateFile = resolveStateFile(workspaceRoot);
  if (!fs.existsSync(stateFile)) {
    return;
  }

  const state = loadState(workspaceRoot);
  // Only jobs that are still active end with the session. Finished jobs stay, so a session that
  // is resumed later (`claude --resume` keeps its session id) can still read their results and
  // continue their Gemini conversation; the state keeps a bounded number of jobs.
  const activeJobs = state.jobs.filter((job) => job.sessionId === sessionId && isActiveJob(job));
  if (activeJobs.length === 0) {
    return;
  }

  // Stop the processes before dropping the records: if this hook is cut off, the records are left
  // and show what became of the jobs. A worker that could not be stopped ends itself once its
  // record is gone.
  stopJobProcesses(activeJobs, { graceMs: STOP_GRACE_MS });

  const activeIds = new Set(activeJobs.map((job) => job.id));
  updateState(workspaceRoot, (next) => {
    next.jobs = next.jobs.filter((job) => !activeIds.has(job.id));
  });
}

/** Gives the review gate a commit to compare with at the end of the session's first turn. */
function recordReviewBaseline(cwd, sessionId) {
  if (!sessionId) {
    return;
  }
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  // SessionStart also runs on resume and compaction, in the middle of the work.
  if (!getConfig(workspaceRoot).stopReviewGate || readGateSession(workspaceRoot, sessionId)) {
    return;
  }
  const head = getHeadCommit(cwd);
  if (head) {
    updateGateSession(workspaceRoot, sessionId, { head, headAt: Date.now() });
  }
}

function handleSessionStart(input) {
  appendEnvVar(SESSION_ID_ENV, input.session_id);
  // Never export CLAUDE_PLUGIN_DATA itself: that would redirect other plugins' Bash calls here.
  appendEnvVar(PLUGIN_DATA_ENV, process.env[PLUGIN_DATA_ENV]);
  recordReviewBaseline(input.cwd || process.cwd(), input.session_id);
}

function handleSessionEnd(input) {
  const cwd = input.cwd || process.cwd();
  cleanupSessionJobs(cwd, input.session_id || process.env[SESSION_ID_ENV]);
}

async function main() {
  const input = await readHookInput();
  const eventName = process.argv[2] ?? input.hook_event_name ?? "";

  if (eventName === "SessionStart") {
    handleSessionStart(input);
    return;
  }

  if (eventName === "SessionEnd") {
    handleSessionEnd(input);
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
