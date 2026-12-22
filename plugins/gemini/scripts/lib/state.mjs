import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { processAlive } from "./process.mjs";
import { resolveSettingsRoot, resolveWorkspaceRoot } from "./workspace.mjs";

const STATE_VERSION = 1;
// Claude Code gives each plugin its own CLAUDE_PLUGIN_DATA in hook processes, but Bash tool
// calls only see what SessionStart hooks wrote to the shared CLAUDE_ENV_FILE. Other plugins
// export CLAUDE_PLUGIN_DATA there too, so this plugin uses its own variable name.
export const PLUGIN_DATA_ENV = "GEMINI_COMPANION_PLUGIN_DATA";
// Without the plugin data folder, state goes into the temp folder. On Linux that is the shared /tmp,
// so the folder is per user, private, and must be owned by the current user: another user who
// created it first could otherwise read job logs or plant a state.json that turns off the sandbox.
const FALLBACK_STATE_ROOT_NAME = "gemini-companion";
let verifiedFallbackRoot = null;
const STATE_FILE_NAME = "state.json";
// Settings that apply to every repository. Per-repository settings live in state.json.
const SHARED_SETTINGS_FILE_NAME = "settings.json";
const JOBS_DIR_NAME = "jobs";
// How many finished jobs are kept. The stop hook's reviews have their own limit: one runs after
// every turn, so they would otherwise push the user's results out.
const MAX_JOBS = 50;
const MAX_GATE_JOBS = 10;
/** The class of the stop hook's own reviews. They show in the status, but no command picks one unless it is named. */
export const GATE_JOB_CLASS = "gate";
// Background workers, foreground commands, and hooks all update state.json. Writes go through a
// temporary file and a rename so a reader never sees a half-written file, and read-modify-write
// updates hold a lock so concurrent updates do not drop each other's changes.
const LOCK_DIR_NAME = "state.lock";
const LOCK_OWNER_FILE = "owner";
const LOCK_BREAKER_DIR_NAME = "state.lock.break";
// A dead owner's lock is broken at once; a live owner's only after LOCK_STALE_MS. Updates take
// milliseconds, so waiting LOCK_TIMEOUT_MS only happens on a machine that is badly overloaded.
const LOCK_TIMEOUT_MS = 60000;
const LOCK_STALE_MS = 60000;
const LOCK_OWNERLESS_MS = 2000;
const LOCK_RETRY_MS = 15;
// How long Windows may refuse access to a file that another process has open or is deleting.
const WINDOWS_BUSY_MS = 2000;
const REMOVE_LOCK_OPTIONS = { recursive: true, force: true, maxRetries: 10, retryDelay: LOCK_RETRY_MS };

/**
 * Returns the private temp folder for state outside a Claude Code session, creating it if needed.
 * Refuses a folder that is a symlink or belongs to another user.
 */
export function resolveFallbackStateRoot(tmpdir = os.tmpdir()) {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  // Windows has no uids, and its temp folder is per user already.
  if (uid === null) {
    return path.join(tmpdir, FALLBACK_STATE_ROOT_NAME);
  }
  const directory = path.join(tmpdir, `${FALLBACK_STATE_ROOT_NAME}-${uid}`);
  if (verifiedFallbackRoot === directory) {
    return directory;
  }
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (error?.code !== "EEXIST") {
      throw error;
    }
  }
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== uid) {
    throw new Error(
      `Refusing to keep Gemini job state in ${directory}: it is ${stat.isSymbolicLink() ? "a symlink" : stat.isDirectory() ? "owned by another user" : "not a folder"}. Remove it, or run the plugin from Claude Code, which gives it a private data folder.`
    );
  }
  if ((stat.mode & 0o077) !== 0) {
    fs.chmodSync(directory, 0o700);
  }
  verifiedFallbackRoot = directory;
  return directory;
}

function nowIso() {
  return new Date().toISOString();
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Runs a file operation. On Windows it fails while another process has the file open or the folder
 * is still being deleted, so it is tried again there for a moment.
 */
function retryWhileBusy(operation) {
  const deadline = Date.now() + WINDOWS_BUSY_MS;
  for (;;) {
    try {
      return operation();
    } catch (error) {
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(error?.code) || Date.now() > deadline) {
        throw error;
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }
}

/** Writes a file so that readers see either the old or the new content, never a partial one. */
export function writeFileAtomic(filePath, content) {
  const temporary = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  try {
    fs.writeFileSync(temporary, content, "utf8");
    retryWhileBusy(() => fs.renameSync(temporary, filePath));
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

function readLockOwner(lockDir) {
  try {
    return Number(fs.readFileSync(path.join(lockDir, LOCK_OWNER_FILE), "utf8"));
  } catch {
    // The owner may not have written its pid yet.
    return Number.NaN;
  }
}

/** True when the lock's owner died, or when it has been held for longer than it ever should. */
function lockIsAbandoned(lockDir) {
  const age = Date.now() - fs.statSync(lockDir).mtimeMs;
  const owner = readLockOwner(lockDir);
  if (Number.isInteger(owner) && owner > 0) {
    return !processAlive(owner) || age > LOCK_STALE_MS;
  }
  return age > LOCK_OWNERLESS_MS;
}

/**
 * Removes an abandoned lock. Only one process at a time may do that, and it checks the lock again:
 * another waiter may have removed the lock and taken it since this one looked.
 * @returns {boolean} whether the lock was removed
 */
function breakAbandonedLock(lockDir) {
  const breakerDir = path.join(path.dirname(lockDir), LOCK_BREAKER_DIR_NAME);
  try {
    fs.mkdirSync(breakerDir);
  } catch (error) {
    // Breaking a lock takes milliseconds, so an old folder is from a process that died doing it.
    if (error?.code === "EEXIST" && Date.now() - fs.statSync(breakerDir).mtimeMs > LOCK_STALE_MS) {
      fs.rmSync(breakerDir, REMOVE_LOCK_OPTIONS);
    }
    return false;
  }
  try {
    if (!lockIsAbandoned(lockDir)) {
      return false;
    }
    fs.rmSync(lockDir, REMOVE_LOCK_OPTIONS);
    return true;
  } finally {
    fs.rmSync(breakerDir, REMOVE_LOCK_OPTIONS);
  }
}

/**
 * Runs `fn` while holding the state lock for this workspace. After LOCK_TIMEOUT_MS the update
 * runs anyway, because a lost update is better than a command that hangs forever.
 */
function withStateLock(cwd, fn) {
  ensureStateDir(cwd);
  const lockDir = path.join(resolveStateDir(cwd), LOCK_DIR_NAME);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let acquired = false;
  while (!acquired) {
    try {
      retryWhileBusy(() => fs.mkdirSync(lockDir));
      acquired = true;
      fs.writeFileSync(path.join(lockDir, LOCK_OWNER_FILE), String(process.pid), "utf8");
    } catch (error) {
      if (acquired) {
        break;
      }
      if (error?.code !== "EEXIST") {
        throw error;
      }
      try {
        if (lockIsAbandoned(lockDir) && breakAbandonedLock(lockDir)) {
          continue;
        }
      } catch {
        // The holder released it in the meantime.
      }
      if (Date.now() > deadline) {
        break;
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }
  try {
    return fn();
  } finally {
    // A lock held for too long may have been broken and may belong to another process by now.
    const owner = acquired ? readLockOwner(lockDir) : Number.NaN;
    if (acquired && !(owner > 0 && owner !== process.pid)) {
      fs.rmSync(lockDir, REMOVE_LOCK_OPTIONS);
    }
  }
}

function defaultState() {
  return {
    version: STATE_VERSION,
    config: {
      stopReviewGate: false
    },
    jobs: []
  };
}

export function resolveStateDir(cwd) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  let canonicalWorkspaceRoot = workspaceRoot;
  try {
    canonicalWorkspaceRoot = fs.realpathSync.native(workspaceRoot);
  } catch {
    canonicalWorkspaceRoot = workspaceRoot;
  }

  const slugSource = path.basename(workspaceRoot) || "workspace";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(canonicalWorkspaceRoot).digest("hex").slice(0, 16);
  const pluginDataDir = process.env[PLUGIN_DATA_ENV];
  const stateRoot = pluginDataDir ? path.join(pluginDataDir, "state") : resolveFallbackStateRoot();
  return path.join(stateRoot, `${slug}-${hash}`);
}

export function resolveStateFile(cwd) {
  return path.join(resolveStateDir(cwd), STATE_FILE_NAME);
}

export function resolveJobsDir(cwd) {
  return path.join(resolveStateDir(cwd), JOBS_DIR_NAME);
}

export function ensureStateDir(cwd) {
  fs.mkdirSync(resolveJobsDir(cwd), { recursive: true });
}

export function loadState(cwd) {
  const stateFile = resolveStateFile(cwd);
  if (!fs.existsSync(stateFile)) {
    return defaultState();
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    return {
      ...defaultState(),
      ...parsed,
      config: {
        ...defaultState().config,
        ...(parsed.config ?? {})
      },
      jobs: Array.isArray(parsed.jobs) ? parsed.jobs : []
    };
  } catch {
    return defaultState();
  }
}

export function isActiveJob(job) {
  return job?.status === "queued" || job?.status === "running";
}

export function sortJobsNewestFirst(jobs) {
  return [...jobs].sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")));
}

/** Drops the oldest finished jobs. Active ones always stay: their worker and `cancel` need the record. */
function pruneJobs(jobs) {
  let userJobs = 0;
  let gateJobs = 0;
  return sortJobsNewestFirst(jobs).filter((job) => {
    if (isActiveJob(job)) {
      return true;
    }
    if (job.jobClass === GATE_JOB_CLASS) {
      gateJobs += 1;
      return gateJobs <= MAX_GATE_JOBS;
    }
    userJobs += 1;
    return userJobs <= MAX_JOBS;
  });
}

function removeFileIfExists(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

export function saveState(cwd, state) {
  const previousJobs = loadState(cwd).jobs;
  ensureStateDir(cwd);
  // The request holds the whole prompt. Only the worker needs it, from the job's own file; here it
  // would be read and written again with every progress update of every job.
  const nextJobs = pruneJobs(state.jobs ?? []).map(({ request: _request, ...job }) => job);
  const nextState = {
    version: STATE_VERSION,
    config: {
      ...defaultState().config,
      ...(state.config ?? {})
    },
    jobs: nextJobs
  };

  const retainedIds = new Set(nextJobs.map((job) => job.id));
  for (const job of previousJobs) {
    if (retainedIds.has(job.id)) {
      continue;
    }
    removeJobFile(resolveJobFile(cwd, job.id));
    removeFileIfExists(job.logFile);
  }

  writeFileAtomic(resolveStateFile(cwd), `${JSON.stringify(nextState, null, 2)}\n`);
  return nextState;
}

export function updateState(cwd, mutate) {
  return withStateLock(cwd, () => {
    const state = loadState(cwd);
    mutate(state);
    return saveState(cwd, state);
  });
}

/** Reads a JSON side file in the workspace's state folder, or {} when it is missing or broken. */
export function readStateFile(cwd, fileName) {
  try {
    return JSON.parse(fs.readFileSync(path.join(resolveStateDir(cwd), fileName), "utf8")) ?? {};
  } catch {
    return {};
  }
}

/** Updates a JSON side file under the state lock and returns what `mutate` returned. */
export function updateStateFile(cwd, fileName, mutate) {
  return withStateLock(cwd, () => {
    const data = readStateFile(cwd, fileName);
    const result = mutate(data);
    writeFileAtomic(path.join(resolveStateDir(cwd), fileName), `${JSON.stringify(data, null, 2)}\n`);
    return result;
  });
}

export function generateJobId(prefix = "job") {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

export function upsertJob(cwd, jobPatch) {
  return updateState(cwd, (state) => {
    const timestamp = nowIso();
    const existingIndex = state.jobs.findIndex((job) => job.id === jobPatch.id);
    if (existingIndex === -1) {
      state.jobs.unshift({
        createdAt: timestamp,
        updatedAt: timestamp,
        ...jobPatch
      });
      return;
    }
    state.jobs[existingIndex] = {
      ...state.jobs[existingIndex],
      ...jobPatch,
      updatedAt: timestamp
    };
  });
}

/**
 * Changes a job's record and its own file under the state lock, if `when` holds for the record as it
 * stands then. Cancel, the worker, SessionEnd, and the check for dead workers can all act on one
 * job at the same time; this way the first one that ends it wins. `filePatch` goes into the job's
 * file only, for example the result.
 * @param {(job: any) => boolean} when
 * @returns {{ previous: any, job: any } | null} null when the job is gone or `when` does not hold
 */
export function transitionJob(cwd, jobId, when, patch, filePatch = {}) {
  let outcome = null;
  updateState(cwd, (state) => {
    const index = state.jobs.findIndex((job) => job.id === jobId);
    const previous = state.jobs[index];
    if (!previous || !when(previous)) {
      return;
    }
    const job = { ...previous, ...patch, updatedAt: nowIso() };
    state.jobs[index] = job;
    let stored = previous;
    try {
      stored = readJobFile(resolveJobFile(cwd, jobId));
    } catch {
      // Without a readable file, the record is all that is known.
    }
    writeJobFile(cwd, jobId, { ...stored, ...patch, updatedAt: job.updatedAt, ...filePatch });
    outcome = { previous, job };
  });
  return outcome;
}

export function listJobs(cwd) {
  return loadState(cwd).jobs;
}

// Settings live with the repository's main working tree; jobs stay with each worktree.
export function setConfig(cwd, key, value) {
  return updateState(resolveSettingsRoot(cwd), (state) => {
    state.config = {
      ...state.config,
      [key]: value
    };
  });
}

export function getConfig(cwd) {
  return loadState(resolveSettingsRoot(cwd)).config;
}

function resolveSharedSettingsFile() {
  return path.join(process.env[PLUGIN_DATA_ENV] || resolveFallbackStateRoot(), SHARED_SETTINGS_FILE_NAME);
}

/**
 * The model and effort that runs use in every repository when the command names none.
 * @returns {{ model: string | null, effort: string | null }}
 */
export function getDefaultModel() {
  let saved = null;
  try {
    saved = JSON.parse(fs.readFileSync(resolveSharedSettingsFile(), "utf8"))?.defaultModel;
  } catch {
    // Nothing saved yet.
  }
  return {
    model: typeof saved?.model === "string" && saved.model ? saved.model : null,
    effort: typeof saved?.effort === "string" && saved.effort ? saved.effort : null
  };
}

export function setDefaultModel({ model, effort }) {
  const file = resolveSharedSettingsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, `${JSON.stringify({ defaultModel: { model, effort } }, null, 2)}\n`);
}

export function writeJobFile(cwd, jobId, payload) {
  ensureStateDir(cwd);
  const jobFile = resolveJobFile(cwd, jobId);
  writeFileAtomic(jobFile, `${JSON.stringify(payload, null, 2)}\n`);
  return jobFile;
}

export function readJobFile(jobFile) {
  return JSON.parse(fs.readFileSync(jobFile, "utf8"));
}

function removeJobFile(jobFile) {
  if (fs.existsSync(jobFile)) {
    fs.unlinkSync(jobFile);
  }
}

export function resolveJobLogFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.log`);
}

export function resolveJobFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.json`);
}
