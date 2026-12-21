import { spawnSync } from "node:child_process";
import fs from "node:fs";
import process from "node:process";

export function runCommand(command, args = [], options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    maxBuffer: options.maxBuffer,
    timeout: options.timeout,
    // A command that ignores SIGTERM would hold up the caller past the time limit.
    killSignal: options.timeout ? "SIGKILL" : undefined,
    stdio: options.stdio ?? "pipe",
    // Never through a shell, on Windows either: cmd.exe would interpret characters in the arguments,
    // which include repository paths and model names. agy.exe, git.exe, and taskkill.exe start
    // directly.
    shell: options.shell ?? false,
    windowsHide: true
  });

  return {
    command,
    args,
    // null means the command never exited normally (spawn error or signal): never report success.
    status: result.status ?? 1,
    signal: result.signal ?? null,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ?? null
  };
}

export function runCommandChecked(command, args = [], options = {}) {
  const result = runCommand(command, args, options);
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return result;
}

export function binaryAvailable(command, versionArgs = ["--version"], options = {}) {
  const result = runCommand(command, versionArgs, options);
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOENT") {
    return { available: false, detail: "not found" };
  }
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ETIMEDOUT") {
    return { available: false, detail: `\`${[command, ...versionArgs].join(" ")}\` did not answer within ${Math.round(options.timeout / 1000)} seconds` };
  }
  if (result.error) {
    return { available: false, detail: result.error.message };
  }
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`;
    return { available: false, detail };
  }
  return { available: true, detail: result.stdout.trim() || result.stderr.trim() || "ok" };
}

function looksLikeMissingProcessMessage(text) {
  return /not found|no running instance|cannot find|does not exist|no such process/i.test(text);
}

/** Tells agy-runner.mjs which process started it. */
export const LAUNCHER_PID_ENV = "GEMINI_COMPANION_LAUNCHER_PID";

const PROCESS_LOOKUP_TIMEOUT_MS = 2000;

/** Pids come from files: 0 and negative ones name process groups, and -1 every process of the user. */
function isStoppablePid(pid) {
  return Number.isInteger(pid) && pid > 1;
}

export function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/**
 * Returns a text that identifies the process behind a pid by its start time, or null when it
 * cannot be read: on Windows, for a process that is gone, or in a sandbox that blocks `ps`. The
 * system reuses pids, so a recorded pid alone may name someone else's process later.
 * @returns {string | null}
 */
export function processIdentity(pid, options = {}) {
  const platform = options.platform ?? process.platform;
  if (!isStoppablePid(pid) || platform === "win32") {
    return null;
  }
  if (platform === "linux") {
    try {
      // The second field is the command name in parentheses, which may contain spaces.
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const startTicks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      return startTicks ? `${fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:${startTicks}` : null;
    } catch {
      return null;
    }
  }
  const result = (options.runCommandImpl ?? runCommand)("ps", ["-o", "lstart=", "-p", String(pid)], {
    // The same text whatever the time zone and language of the process that asks.
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    timeout: PROCESS_LOOKUP_TIMEOUT_MS
  });
  return (!result.error && result.status === 0 && result.stdout.trim()) || null;
}

const verifiedProcesses = new Set();

/**
 * False when `identity` was recorded for a process that no longer has this pid. Without a recorded
 * identity, or when the current one cannot be read, the pid counts as the same process.
 */
export function isSameProcess(pid, identity, options = {}) {
  if (!identity) {
    return true;
  }
  const key = `${pid} ${identity}`;
  if (verifiedProcesses.has(key)) {
    return true;
  }
  const current = processIdentity(pid, options);
  if (current === identity) {
    // Polling loops ask again and again; a verified process keeps its pid until it ends.
    verifiedProcesses.add(key);
  }
  return current === null || current === identity;
}

export function terminateProcessTree(pid, options = {}) {
  if (!isStoppablePid(pid)) {
    return { attempted: false, delivered: false, method: null };
  }

  const platform = options.platform ?? process.platform;
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  const killImpl = options.killImpl ?? process.kill.bind(process);

  if (platform === "win32") {
    const result = runCommandImpl("taskkill", ["/PID", String(pid), "/T", "/F"], {
      cwd: options.cwd,
      env: options.env
    });

    if (!result.error && result.status === 0) {
      return { attempted: true, delivered: true, method: "taskkill", result };
    }

    const combinedOutput = `${result.stderr}\n${result.stdout}`.trim();
    // Exit 128 is taskkill's "process not found", whatever language its message is in.
    if (!result.error && (result.status === 128 || looksLikeMissingProcessMessage(combinedOutput))) {
      return { attempted: true, delivered: false, method: "taskkill", result };
    }

    if (result.error?.code === "ENOENT") {
      try {
        killImpl(pid);
        return { attempted: true, delivered: true, method: "kill" };
      } catch (error) {
        if (error?.code === "ESRCH") {
          return { attempted: true, delivered: false, method: "kill" };
        }
        throw error;
      }
    }

    if (result.error) {
      throw result.error;
    }

    throw new Error(formatCommandFailure(result));
  }

  try {
    killImpl(-pid, "SIGTERM");
    return { attempted: true, delivered: true, method: "process-group" };
  } catch (error) {
    // ESRCH for the group also means the process does not lead one, for example a foreground
    // companion; signal the process itself before giving up.
    try {
      killImpl(pid, "SIGTERM");
      return { attempted: true, delivered: true, method: "process" };
    } catch (innerError) {
      if (innerError?.code === "ESRCH") {
        return { attempted: true, delivered: false, method: error?.code === "ESRCH" ? "process-group" : "process" };
      }
      throw innerError;
    }
  }
}

export function formatCommandFailure(result) {
  const parts = [`${result.command} ${result.args.join(" ")}`.trim()];
  if (result.signal) {
    parts.push(`signal=${result.signal}`);
  } else {
    parts.push(`exit=${result.status}`);
  }
  const stderr = (result.stderr || "").trim();
  const stdout = (result.stdout || "").trim();
  if (stderr) {
    parts.push(stderr);
  } else if (stdout) {
    parts.push(stdout);
  }
  return parts.join(": ");
}
