import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDir } from "./helpers.mjs";
import { spawn, spawnSync } from "node:child_process";

import {
  isActiveJob,
  loadState,
  readJobFile,
  resolveJobFile,
  resolveJobLogFile,
  resolveStateDir,
  resolveStateFile,
  saveState,
  transitionJob,
  upsertJob,
  writeFileAtomic,
  writeJobFile
} from "../plugins/gemini/scripts/lib/state.mjs";

// A URL, because import() takes no Windows path.
const STATE_MODULE = new URL("../plugins/gemini/scripts/lib/state.mjs", import.meta.url).href;

// A Claude Code session with this plugin installed exports its data dir into every Bash call.
delete process.env.GEMINI_COMPANION_PLUGIN_DATA;

test("resolveStateDir uses a temp-backed per-workspace directory", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);

  assert.equal(stateDir.startsWith(os.tmpdir()), true);
  assert.match(path.basename(stateDir), /.+-[a-f0-9]{16}$/);
  assert.match(stateDir, new RegExp(`^${os.tmpdir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});

test("resolveStateDir uses GEMINI_COMPANION_PLUGIN_DATA when it is provided", () => {
  const workspace = makeTempDir();
  const pluginDataDir = makeTempDir();
  const previousPluginDataDir = process.env.GEMINI_COMPANION_PLUGIN_DATA;
  const previousClaudePluginDataDir = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = makeTempDir();
  process.env.GEMINI_COMPANION_PLUGIN_DATA = pluginDataDir;

  try {
    const stateDir = resolveStateDir(workspace);

    assert.equal(stateDir.startsWith(path.join(pluginDataDir, "state")), true);
    assert.match(path.basename(stateDir), /.+-[a-f0-9]{16}$/);
    assert.match(
      stateDir,
      new RegExp(`^${path.join(pluginDataDir, "state").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`)
    );
  } finally {
    if (previousPluginDataDir == null) {
      delete process.env.GEMINI_COMPANION_PLUGIN_DATA;
    } else {
      process.env.GEMINI_COMPANION_PLUGIN_DATA = previousPluginDataDir;
    }
    if (previousClaudePluginDataDir == null) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previousClaudePluginDataDir;
    }
  }
});

test("saveState prunes dropped job artifacts when indexed jobs exceed the cap", () => {
  const workspace = makeTempDir();
  const stateFile = resolveStateFile(workspace);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });

  const jobs = Array.from({ length: 51 }, (_, index) => {
    const jobId = `job-${index}`;
    const updatedAt = new Date(Date.UTC(2026, 0, 1, 0, index, 0)).toISOString();
    const logFile = resolveJobLogFile(workspace, jobId);
    const jobFile = resolveJobFile(workspace, jobId);
    fs.writeFileSync(logFile, `log ${jobId}\n`, "utf8");
    fs.writeFileSync(jobFile, JSON.stringify({ id: jobId, status: "completed" }, null, 2), "utf8");
    return {
      id: jobId,
      status: "completed",
      logFile,
      updatedAt,
      createdAt: updatedAt
    };
  });

  fs.writeFileSync(
    stateFile,
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  saveState(workspace, {
    version: 1,
    config: { stopReviewGate: false },
    jobs
  });

  const prunedJobFile = resolveJobFile(workspace, "job-0");
  const prunedLogFile = resolveJobLogFile(workspace, "job-0");
  const retainedJobFile = resolveJobFile(workspace, "job-50");
  const retainedLogFile = resolveJobLogFile(workspace, "job-50");
  const jobsDir = path.dirname(prunedJobFile);

  assert.equal(fs.existsSync(retainedJobFile), true);
  assert.equal(fs.existsSync(retainedLogFile), true);

  const savedState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(savedState.jobs.length, 50);
  assert.deepEqual(
    savedState.jobs.map((job) => job.id),
    Array.from({ length: 50 }, (_, index) => `job-${50 - index}`)
  );
  assert.deepEqual(
    fs.readdirSync(jobsDir).sort(),
    Array.from({ length: 50 }, (_, index) => `job-${index + 1}`)
      .flatMap((jobId) => [`${jobId}.json`, `${jobId}.log`])
      .sort()
  );
});

test("concurrent state updates from several processes do not drop each other's jobs", async () => {
  const workspace = makeTempDir();
  const writers = 8;
  const jobsPerWriter = 5;
  const script = `
    const { upsertJob } = await import(${JSON.stringify(STATE_MODULE)});
    for (let index = 0; index < ${jobsPerWriter}; index += 1) {
      upsertJob(process.argv[1], { id: "job-" + process.argv[2] + "-" + index, status: "running" });
    }
  `;
  const env = { ...process.env };
  delete env.GEMINI_COMPANION_PLUGIN_DATA;
  await Promise.all(
    Array.from({ length: writers }, (_, writer) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script, workspace, String(writer)], { env, stdio: "ignore" });
        child.once("error", reject);
        child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`writer exited with ${code}`))));
      })
    )
  );

  const ids = loadState(workspace).jobs.map((job) => job.id);
  assert.equal(new Set(ids).size, writers * jobsPerWriter);
  assert.equal(fs.existsSync(path.join(resolveStateDir(workspace), "state.lock")), false);
});

test("waiters that find the same abandoned lock do not break each other's", async () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  const writers = 8;
  const rounds = 5;
  // Every round leaves the lock behind as a writer that was killed would.
  const script = `
    import fs from "node:fs";
    import path from "node:path";
    const { upsertJob } = await import(${JSON.stringify(STATE_MODULE)});
    const [workspace, stateDir, deadPid, writer] = process.argv.slice(1);
    for (let index = 0; index < ${rounds}; index += 1) {
      upsertJob(workspace, { id: "job-" + writer + "-" + index, status: "running" });
      try {
        fs.mkdirSync(path.join(stateDir, "state.lock"));
        fs.writeFileSync(path.join(stateDir, "state.lock", "owner"), deadPid);
      } catch {}
    }
  `;
  const env = { ...process.env };
  delete env.GEMINI_COMPANION_PLUGIN_DATA;
  await Promise.all(
    Array.from({ length: writers }, (_, writer) =>
      new Promise((resolve, reject) => {
        const args = ["--input-type=module", "-e", script, workspace, stateDir, String(deadPid), String(writer)];
        const child = spawn(process.execPath, args, { env, stdio: "ignore" });
        child.once("error", reject);
        child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`writer exited with ${code}`))));
      })
    )
  );

  assert.equal(new Set(loadState(workspace).jobs.map((job) => job.id)).size, writers * rounds);
  assert.equal(fs.existsSync(path.join(stateDir, "state.lock.break")), false);
});

/** Makes calls of `fs[name]` on paths that match fail with EPERM: the first `times` ones. */
function failWithEperm(t, name, pattern, times) {
  const original = fs[name];
  const calls = { failed: 0 };
  t.mock.method(fs, name, (...args) => {
    if (calls.failed < times && args.some((arg) => typeof arg === "string" && pattern.test(arg))) {
      calls.failed += 1;
      throw Object.assign(new Error(`EPERM: operation not permitted, ${name}`), { code: "EPERM" });
    }
    return original.apply(fs, args);
  });
  return calls;
}

function setPlatform(t, value) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...original, value });
  t.after(() => Object.defineProperty(process, "platform", original));
}

test("on Windows, an update waits for files that another process still has open", (t) => {
  const workspace = makeTempDir();
  resolveStateDir(workspace);
  setPlatform(t, "win32");
  const mkdir = failWithEperm(t, "mkdirSync", /state\.lock$/, 3);
  const rename = failWithEperm(t, "renameSync", /state\.json$/, 3);

  upsertJob(workspace, { id: "job-1", status: "running" });

  assert.deepEqual([mkdir.failed, rename.failed], [3, 3]);
  assert.deepEqual(loadState(workspace).jobs.map((job) => job.id), ["job-1"]);
  assert.equal(fs.existsSync(path.join(resolveStateDir(workspace), "state.lock")), false);
});

test("a lasting permission error is reported", (t) => {
  for (const [platform, failures] of [["linux", 1], ["win32", Infinity]]) {
    const workspace = makeTempDir();
    setPlatform(t, platform);
    failWithEperm(t, "mkdirSync", /state\.lock$/, failures);
    assert.throws(() => upsertJob(workspace, { id: "job-1", status: "running" }), /EPERM/);
    t.mock.restoreAll();
  }
});

test("a lock is left alone while another process is breaking it", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const lockDir = path.join(stateDir, "state.lock");
  const breakerDir = path.join(stateDir, "state.lock.break");
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, "owner"), String(spawnSync(process.execPath, ["-e", ""]).pid));
  fs.mkdirSync(breakerDir);
  // Stands in for the other process, which finishes after a while.
  const other = spawn(process.execPath, ["-e", `setTimeout(() => require("node:fs").rmdirSync(${JSON.stringify(breakerDir)}), 700)`], { stdio: "ignore" });

  const started = Date.now();
  upsertJob(workspace, { id: "job-1", status: "running" });

  assert.ok(Date.now() - started >= 300, `took ${Date.now() - started} ms`);
  assert.deepEqual(loadState(workspace).jobs.map((job) => job.id), ["job-1"]);
  other.kill();
});

test("active jobs are never pruned, and the review gate's jobs do not push the user's out", () => {
  const workspace = makeTempDir();
  const at = (minute) => new Date(Date.UTC(2026, 0, 1, 0, minute, 0)).toISOString();
  const jobs = [
    { id: "task-running", status: "running", jobClass: "task", updatedAt: at(0) },
    { id: "task-queued", status: "queued", jobClass: "task", updatedAt: at(0) },
    ...Array.from({ length: 5 }, (_, index) => ({ id: `task-${index}`, status: "completed", jobClass: "task", updatedAt: at(1) })),
    ...Array.from({ length: 60 }, (_, index) => ({ id: `gate-${index}`, status: "completed", jobClass: "gate", updatedAt: at(2 + index) }))
  ];

  const kept = saveState(workspace, { jobs }).jobs.map((job) => job.id);

  assert.deepEqual(kept.filter((id) => id.startsWith("task-")).sort(), ["task-0", "task-1", "task-2", "task-3", "task-4", "task-queued", "task-running"]);
  assert.deepEqual(kept.filter((id) => id.startsWith("gate-")), Array.from({ length: 10 }, (_, index) => `gate-${59 - index}`));
});

test("a job's request stays in its own file", () => {
  const workspace = makeTempDir();
  const job = { id: "task-1", status: "queued", request: { prompt: "a long prompt" } };
  writeJobFile(workspace, job.id, job);
  upsertJob(workspace, job);

  assert.doesNotMatch(fs.readFileSync(resolveStateFile(workspace), "utf8"), /a long prompt/);
  assert.equal(readJobFile(resolveJobFile(workspace, job.id)).request.prompt, "a long prompt");
});

test("transitionJob changes the record and the job's file together, and only when the condition holds", () => {
  const workspace = makeTempDir();
  const job = { id: "task-1", status: "running", pid: 4321, request: { prompt: "x" } };
  writeJobFile(workspace, job.id, job);
  upsertJob(workspace, job);

  const cancelled = transitionJob(workspace, job.id, isActiveJob, { status: "cancelled", pid: null }, { cancelledAt: "now" });
  assert.equal(cancelled.previous.pid, 4321);
  assert.equal(cancelled.job.status, "cancelled");
  // The late result of the run loses.
  assert.equal(transitionJob(workspace, job.id, isActiveJob, { status: "completed" }, { result: "late" }), null);

  const [record] = loadState(workspace).jobs;
  assert.equal(record.status, "cancelled");
  assert.equal(record.cancelledAt, undefined);
  const stored = readJobFile(resolveJobFile(workspace, job.id));
  assert.equal(stored.status, "cancelled");
  assert.equal(stored.cancelledAt, "now");
  assert.equal(stored.result, undefined);
  assert.deepEqual(stored.request, { prompt: "x" });

  // A removed job stays removed.
  assert.equal(transitionJob(workspace, "task-gone", () => true, { status: "failed" }), null);
  assert.equal(fs.existsSync(resolveJobFile(workspace, "task-gone")), false);
});

test("writeFileAtomic replaces the file and leaves no temporary files", () => {
  const directory = makeTempDir();
  const target = path.join(directory, "state.json");
  fs.writeFileSync(target, "old\n");

  writeFileAtomic(target, "new\n");

  assert.equal(fs.readFileSync(target, "utf8"), "new\n");
  assert.deepEqual(fs.readdirSync(directory), ["state.json"]);
});

test("a state lock left by a dead process is broken at once", () => {
  const workspace = makeTempDir();
  const lockDir = path.join(resolveStateDir(workspace), "state.lock");
  fs.mkdirSync(lockDir, { recursive: true });
  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  fs.writeFileSync(path.join(lockDir, "owner"), String(deadPid));

  const started = Date.now();
  upsertJob(workspace, { id: "job-after-crash", status: "running" });

  assert.ok(Date.now() - started < 2000, `waited ${Date.now() - started} ms`);
  assert.deepEqual(loadState(workspace).jobs.map((job) => job.id), ["job-after-crash"]);
  assert.equal(fs.existsSync(lockDir), false);
});

const STATE_URL = new URL("../plugins/gemini/scripts/lib/state.mjs", import.meta.url).href;

function fallbackRootIn(tmpdir) {
  const script = `import { resolveFallbackStateRoot } from ${JSON.stringify(STATE_URL)}; console.log(resolveFallbackStateRoot(${JSON.stringify(tmpdir)}));`;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
}

test("the temp state folder is private to the user", { skip: process.platform === "win32" }, () => {
  const tmp = fs.realpathSync(makeTempDir());
  const result = fallbackRootIn(tmp);
  assert.equal(result.status, 0, result.stderr);
  const root = result.stdout.trim();
  assert.equal(root, path.join(tmp, `gemini-companion-${process.getuid()}`));
  assert.equal(fs.statSync(root).mode & 0o777, 0o700);

  // A folder that others can read is tightened.
  fs.chmodSync(root, 0o755);
  assert.equal(fallbackRootIn(tmp).status, 0);
  assert.equal(fs.statSync(root).mode & 0o777, 0o700);
});

test("the temp state folder is refused when it is a symlink", { skip: process.platform === "win32" }, () => {
  const tmp = fs.realpathSync(makeTempDir());
  const elsewhere = makeTempDir();
  fs.symlinkSync(elsewhere, path.join(tmp, `gemini-companion-${process.getuid()}`));
  const result = fallbackRootIn(tmp);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Refusing to keep Gemini job state in .*: it is a symlink/);
});
