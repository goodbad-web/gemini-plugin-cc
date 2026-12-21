import { spawn, spawnSync } from "node:child_process";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDir } from "./helpers.mjs";
import { enqueueDetachedJob } from "../plugins/gemini/scripts/companion/job-runner.mjs";
import { readStoredJob, reconcileStaleJobs, stopJobProcesses } from "../plugins/gemini/scripts/lib/job-control.mjs";
import { processIdentity } from "../plugins/gemini/scripts/lib/process.mjs";
import { listJobs, upsertJob, writeJobFile } from "../plugins/gemini/scripts/lib/state.mjs";

// A Claude Code session with this plugin installed exports its data dir into every Bash call.
delete process.env.GEMINI_COMPANION_PLUGIN_DATA;

const OTHER_IDENTITY = "Thu Jan  1 00:00:00 1970";

function addJob(workspace, job) {
  writeJobFile(workspace, job.id, job);
  upsertJob(workspace, job);
}

/** Starts a process that leads its own group and ignores SIGTERM. */
async function startStubbornGroup() {
  const child = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000);"],
    { detached: true, stdio: ["ignore", "pipe", "ignore"] }
  );
  await new Promise((resolve) => child.stdout.once("data", resolve));
  return { pid: child.pid, exited: new Promise((resolve) => child.once("exit", (_code, signal) => resolve(signal))) };
}

test("jobs whose pid now belongs to another process are marked failed", { skip: process.platform === "win32" }, () => {
  const workspace = makeTempDir();
  // This process stands in for the one that got the pid.
  addJob(workspace, { id: "task-reused", status: "running", pid: process.pid, pidIdentity: OTHER_IDENTITY });
  addJob(workspace, { id: "task-live", status: "running", pid: process.pid, pidIdentity: processIdentity(process.pid) });
  addJob(workspace, { id: "task-old-version", status: "running", pid: process.pid });

  assert.deepEqual(reconcileStaleJobs(workspace), ["task-reused"]);
  assert.equal(readStoredJob(workspace, "task-reused").status, "failed");
  assert.equal(readStoredJob(workspace, "task-live").status, "running");
});

test("a queued job whose worker was never started does not stay queued", () => {
  const workspace = makeTempDir();
  addJob(workspace, { id: "task-lost", status: "queued", pid: null, createdAt: new Date(Date.now() - 5 * 60 * 1000).toISOString() });
  addJob(workspace, { id: "task-new", status: "queued", pid: null, createdAt: new Date().toISOString() });

  assert.deepEqual(reconcileStaleJobs(workspace), ["task-lost"]);
  assert.equal(listJobs(workspace).find((job) => job.id === "task-new").status, "queued");
});

test("a job whose worker cannot be started is marked failed with the reason", async () => {
  const workspace = makeTempDir();
  const job = { id: "task-unstartable", title: "Gemini Task", jobClass: "task", workspaceRoot: workspace };
  const { execPath } = process;
  process.execPath = "/nonexistent/node";
  try {
    await assert.rejects(enqueueDetachedJob(workspace, job, { prompt: "x" }), /Could not start the worker for this Gemini job: .*ENOENT/);
  } finally {
    process.execPath = execPath;
  }
  const [record] = listJobs(workspace);
  assert.equal(record.status, "failed");
  assert.match(record.errorMessage, /ENOENT/);
});

test("stopJobProcesses leaves a pid alone that belongs to another process", { skip: process.platform === "win32" }, () => {
  const signals = [];
  const [outcome] = stopJobProcesses(
    [{ pid: process.pid, pidIdentity: OTHER_IDENTITY, geminiPid: process.pid, geminiPidIdentity: OTHER_IDENTITY }],
    { killImpl: (...args) => signals.push(args) }
  );
  assert.deepEqual(signals, []);
  assert.equal(outcome.geminiStop.attempted, false);
  assert.equal(outcome.error, null);
});

test("stopJobProcesses reports processes it may not signal instead of throwing", () => {
  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  const [outcome] = stopJobProcesses([{ pid: deadPid, geminiPid: deadPid }], {
    platform: "linux",
    killImpl() {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    }
  });
  assert.match(outcome.error.message, /EPERM/);
  assert.equal(outcome.geminiStop.delivered, false);
});

test("stopping several jobs takes one grace period, not one each", { skip: process.platform === "win32" }, async () => {
  const groups = await Promise.all([startStubbornGroup(), startStubbornGroup(), startStubbornGroup(), startStubbornGroup()]);
  const started = Date.now();
  const outcomes = stopJobProcesses(groups.map(({ pid }) => ({ geminiPid: pid, geminiPidIdentity: processIdentity(pid) })), { graceMs: 1000 });
  const elapsed = Date.now() - started;

  assert.deepEqual(outcomes.map((outcome) => outcome.geminiStop.escalated), [true, true, true, true]);
  assert.deepEqual(await Promise.all(groups.map(({ exited }) => exited)), ["SIGKILL", "SIGKILL", "SIGKILL", "SIGKILL"]);
  assert.ok(elapsed < 3000, `took ${elapsed} ms`);
});
