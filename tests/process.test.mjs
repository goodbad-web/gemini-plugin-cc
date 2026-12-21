import test from "node:test";
import assert from "node:assert/strict";

import process from "node:process";

import { isSameProcess, processIdentity, runCommand, terminateProcessTree } from "../plugins/gemini/scripts/lib/process.mjs";

test("terminateProcessTree uses taskkill on Windows", () => {
  let captured = null;
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      captured = { command, args };
      return {
        command,
        args,
        status: 0,
        signal: null,
        stdout: "",
        stderr: "",
        error: null
      };
    },
    killImpl() {
      throw new Error("kill fallback should not run");
    }
  });

  assert.deepEqual(captured, {
    command: "taskkill",
    args: ["/PID", "1234", "/T", "/F"]
  });
  assert.equal(outcome.delivered, true);
  assert.equal(outcome.method, "taskkill");
});

test("terminateProcessTree treats missing Windows processes as already stopped", () => {
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      return {
        command,
        args,
        status: 128,
        signal: null,
        stdout: "ERROR: The process \"1234\" not found.",
        stderr: "",
        error: null
      };
    }
  });

  assert.equal(outcome.attempted, true);
  assert.equal(outcome.method, "taskkill");
  assert.equal(outcome.result.status, 128);
  assert.match(outcome.result.stdout, /not found/i);
});

test("terminateProcessTree signals the process itself when it leads no process group", () => {
  const calls = [];
  const outcome = terminateProcessTree(4321, {
    platform: "darwin",
    killImpl(pid, signal) {
      calls.push([pid, signal]);
      if (pid < 0) {
        const error = new Error("no such process group");
        error.code = "ESRCH";
        throw error;
      }
    }
  });
  assert.deepEqual(calls, [[-4321, "SIGTERM"], [4321, "SIGTERM"]]);
  assert.deepEqual(outcome, { attempted: true, delivered: true, method: "process" });
});

test("terminateProcessTree reports a process that is already gone", () => {
  const outcome = terminateProcessTree(4321, {
    platform: "linux",
    killImpl() {
      const error = new Error("no such process");
      error.code = "ESRCH";
      throw error;
    }
  });
  assert.deepEqual(outcome, { attempted: true, delivered: false, method: "process-group" });
});

test("runCommand never reports a command killed by a signal as a success", { skip: process.platform === "win32" }, () => {
  const result = runCommand(process.execPath, ["-e", "process.kill(process.pid, 'SIGKILL')"]);
  assert.equal(result.signal, "SIGKILL");
  assert.notEqual(result.status, 0);
});

test("runCommand never reports a command that could not start as a success", () => {
  const result = runCommand("/nonexistent/command-that-is-not-there");
  assert.ok(result.error);
  assert.notEqual(result.status, 0);
});

test("terminateProcessTree treats taskkill exit 128 as already stopped whatever its language", () => {
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      return { command, args, status: 128, signal: null, stdout: "", stderr: "FEHLER: Prozess nicht gefunden.", error: null };
    },
    killImpl() {
      throw new Error("kill fallback should not run");
    }
  });
  assert.equal(outcome.attempted, true);
  assert.equal(outcome.delivered, false);
  assert.equal(outcome.method, "taskkill");
});

test("terminateProcessTree refuses pids that name process groups or everything", () => {
  for (const pid of [-1, 0, 1, 1.5, Number.NaN, null, undefined, "4321"]) {
    for (const platform of ["darwin", "win32"]) {
      const outcome = terminateProcessTree(pid, {
        platform,
        killImpl(...args) {
          throw new Error(`kill must not run for ${pid}: ${args}`);
        },
        runCommandImpl() {
          throw new Error(`taskkill must not run for ${pid}`);
        }
      });
      assert.deepEqual(outcome, { attempted: false, delivered: false, method: null }, String(pid));
    }
  }
});

test("processIdentity tells a process from another one with the same pid", { skip: process.platform === "win32" }, () => {
  const identity = processIdentity(process.pid);
  assert.ok(identity);
  assert.equal(processIdentity(process.pid), identity);
  // The time zone of the process that asks makes no difference.
  const previous = process.env.TZ;
  process.env.TZ = "Asia/Tokyo";
  try {
    assert.equal(processIdentity(process.pid), identity);
  } finally {
    if (previous === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = previous;
    }
  }
  assert.equal(isSameProcess(process.pid, identity), true);
  assert.equal(isSameProcess(process.pid, "Thu Jan  1 00:00:00 1970"), false);
});

test("a pid counts as the same process when its identity is unknown", () => {
  assert.equal(isSameProcess(process.pid, null), true);
  const blocked = { platform: "darwin", runCommandImpl: () => ({ status: 1, stdout: "", stderr: "Operation not permitted", error: null }) };
  assert.equal(isSameProcess(4321, "Thu Jan  1 00:00:00 1970", blocked), true);
  assert.equal(processIdentity(4321, { platform: "win32" }), null);
});
