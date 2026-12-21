import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, flagValue, installFakeAgy, readFakeAgyState } from "./fake-agy-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { isActiveJob, listJobs, resolveStateDir, transitionJob, updateState, upsertJob, writeJobFile } from "../plugins/gemini/scripts/lib/state.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "gemini");
const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "gemini-companion.mjs");
const STOP_HOOK = path.join(PLUGIN_ROOT, "scripts", "stop-review-gate-hook.mjs");
const SESSION_HOOK = path.join(PLUGIN_ROOT, "scripts", "session-lifecycle-hook.mjs");
const REVIEW_SCHEMA = path.join(PLUGIN_ROOT, "schemas", "review-output.schema.json");
const SANDBOX_DEFAULT = process.platform === "darwin" || process.platform === "linux";
const GUARDED = process.platform !== "win32";

// The companions under test never see a plugin data dir, so the test process must not either.
delete process.env.GEMINI_COMPANION_PLUGIN_DATA;
delete process.env.CLAUDE_PLUGIN_DATA;

async function waitFor(predicate, { timeoutMs = 10000, intervalMs = 50, describe = null } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for condition.${describe ? ` ${describe()}` : ""}`);
}

function listFolder(directory) {
  try {
    return `Left in ${directory}: ${fs.readdirSync(directory, { recursive: true }).join(", ") || "(empty)"}`;
  } catch (error) {
    return `${directory}: ${error.code ?? error.message}`;
  }
}

function makeRepo() {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  return repo;
}

function makeDirtyRepo() {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  return repo;
}

function companion(args, { cwd, env, input } = {}) {
  return run("node", [SCRIPT, ...args], { cwd, env, input });
}

function setupFake(behavior = "ok") {
  const binDir = makeTempDir();
  installFakeAgy(binDir, behavior);
  return { binDir, env: buildEnv(binDir) };
}

function headlessInvocations(binDir) {
  return readFakeAgyState(binDir).invocations;
}

function lastInvocation(binDir) {
  return headlessInvocations(binDir).at(-1);
}

function assertReadOnly(invocation) {
  assert.equal(invocation.args.includes("--dangerously-skip-permissions"), false);
  assert.equal(invocation.args.includes("--sandbox"), false);
  assertGuarded(invocation);
}

function assertGuarded(invocation) {
  if (!GUARDED) {
    return;
  }
  assert.equal(invocation.addDirs.length, 1);
  assert.deepEqual(invocation.guardHooksPresent, [true]);
  assert.equal(fs.existsSync(invocation.addDirs[0]), false, "the guard folder is removed after the run");
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("setup reports ready when agy answers the sign-in check", () => {
  const { binDir, env } = setupFake();

  const result = companion(["setup", "--json"], { cwd: ROOT, env });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, true);
  assert.match(payload.agy.detail, /^agy 1\.3\.5 at /);
  assert.equal(payload.auth.loggedIn, true);
  assert.equal(payload.auth.verified, true);
  assert.equal(payload.sandbox.enabled, SANDBOX_DEFAULT);
  assert.equal(payload.guard.enabled, GUARDED);
  assert.equal(payload.guard.loaded, GUARDED ? true : null);
  assert.deepEqual(payload.models, ["gemini-3.8-flash-high", "gemini-3.8-flash-low", "gemini-3.1-pro-high", "claude-sonnet-4-6"]);
  // The default fake agy is 1.3.5 without Gemini 4 models.
  assert.equal(payload.warnings.length, 1);
  assert.match(payload.warnings[0], /agy lists no Gemini 4 model/);
  const rendered = companion(["setup"], { cwd: ROOT, env }).stdout;
  assert.match(rendered, /- models: gemini-3\.8-flash-high, gemini-3\.8-flash-low, gemini-3\.1-pro-high, claude-sonnet-4-6/);
  if (GUARDED) {
    assert.match(rendered, /- tool guard: on \(verified\)/);
  }
  const probe = lastInvocation(binDir);
  assert.match(probe.prompt, /Reply with exactly the word OK/);
  assertReadOnly(probe);
});

test("setup flags an agy that does not load the tool guard", { skip: !GUARDED }, () => {
  const { env } = setupFake("guard-ignored");

  const payload = JSON.parse(companion(["setup", "--json"], { cwd: ROOT, env }).stdout);

  assert.equal(payload.ready, false);
  assert.equal(payload.auth.loggedIn, true);
  assert.equal(payload.guard.loaded, false);
  assert.ok(payload.warnings.some((warning) => /did not load the plugin's tool guard/.test(warning)));
  assert.match(companion(["setup"], { cwd: ROOT, env }).stdout, /- tool guard: NOT LOADED by agy/);
});

test("setup warns about agy versions the plugin has not verified", () => {
  const { env } = setupFake("newer-version");

  const payload = JSON.parse(companion(["setup", "--json"], { cwd: ROOT, env }).stdout);

  assert.equal(payload.ready, true);
  assert.ok(payload.warnings.some((warning) => /agy 1\.4\.0 has not been verified with this plugin version \(verified: 1\.3\.5, 1\.5\.30, 1\.6\.1\)/.test(warning)));
});

test("setup explains how to get agy when it is missing", () => {
  const { binDir } = setupFake();
  const env = buildEnv(binDir, { GEMINI_COMPANION_AGY_PATH: path.join(binDir, "missing-agy") });

  const result = companion(["setup", "--json"], { cwd: ROOT, env });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, false);
  assert.equal(payload.agy.available, false);
  assert.ok(payload.nextSteps.some((step) => /Gemini desktop app bundles it .*antigravity\.google\/download/.test(step)));
  assert.equal(headlessInvocations(binDir).length, 0);
});

test("setup asks for an update when agy lacks the headless flags", () => {
  const { binDir, env } = setupFake("old-version");

  const result = companion(["setup", "--json"], { cwd: ROOT, env });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, false);
  assert.equal(payload.agy.tooOld, true);
  assert.ok(payload.nextSteps.some((step) => /`agy update`/.test(step)));
  assert.equal(headlessInvocations(binDir).length, 0);
});

test("setup reports an expired sign-in with the /login steps", () => {
  const { env } = setupFake("auth-failure");

  const result = companion(["setup"], { cwd: ROOT, env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Status: needs attention/);
  assert.match(result.stdout, /auth: agy is not signed in or its sign-in expired/);
  assert.match(result.stdout, /run `agy`, type `\/login`/);
});

test("setup keeps Antigravity's eligibility message and fix", () => {
  const { env } = setupFake("eligibility");

  const payload = JSON.parse(companion(["setup", "--json"], { cwd: ROOT, env }).stdout);

  assert.equal(payload.ready, false);
  assert.equal(payload.auth.probeErrorKind, "eligibility");
  assert.match(payload.auth.detail, /not currently available in your location/);
  assert.ok(payload.nextSteps.some((step) => /network location where Antigravity is available/.test(step)));
});

test("setup toggles the review gate and the sandbox per repository", () => {
  const repo = makeRepo();
  const { binDir, env } = setupFake();

  const enabled = companion(["setup", "--skip-check-on-change", "--enable-review-gate", "--disable-sandbox", "--json"], { cwd: repo, env });
  assert.equal(enabled.status, 0, enabled.stderr);
  const payload = JSON.parse(enabled.stdout);
  assert.equal(payload.reviewGateEnabled, true);
  assert.equal(payload.sandbox.enabled, false);
  assert.ok(payload.actionsTaken.some((action) => /Enabled the stop-time review gate/.test(action)));
  assert.ok(payload.actionsTaken.some((action) => /Disabled the Gemini sandbox/.test(action)));
  // Changing settings sends Gemini no prompt: the sign-in check is skipped and not reported as a problem.
  assert.equal(headlessInvocations(binDir).length, 0);
  assert.equal(payload.auth.verified, false);
  assert.equal(payload.ready, false);
  assert.ok(!payload.nextSteps.some((step) => /\/login/.test(step)), payload.nextSteps.join("\n"));
  const text = companion(["setup", "--skip-check-on-change", "--enable-review-gate"], { cwd: repo, env }).stdout;
  assert.match(text, /Status: settings saved; sign-in not checked/);
  assert.match(text, /- auth: not checked, because this call only changed settings/);
  assert.equal(headlessInvocations(binDir).length, 0);

  // Without settings to change, --skip-check-on-change still checks the sign-in.
  const checked = JSON.parse(companion(["setup", "--skip-check-on-change", "--json"], { cwd: repo, env }).stdout);
  assert.equal(checked.auth.verified, true);
  assert.equal(checked.ready, true);
  assert.equal(headlessInvocations(binDir).length, 1);
  // Without the option, a call that changes a setting checks it too, so scripts see the same `ready`.
  const scripted = JSON.parse(companion(["setup", "--enable-review-gate", "--json"], { cwd: repo, env }).stdout);
  assert.equal(scripted.ready, true);
  assert.equal(headlessInvocations(binDir).length, 2);

  assert.equal(companion(["task", "--write", "fix it"], { cwd: repo, env }).status, 0);
  assert.equal(lastInvocation(binDir).args.includes("--sandbox"), false);

  const conflict = companion(["setup", "--enable-sandbox", "--disable-sandbox"], { cwd: repo, env });
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /Choose either --enable-sandbox or --disable-sandbox/);
  const webConflict = companion(["setup", "--enable-web", "--disable-web"], { cwd: repo, env });
  assert.notEqual(webConflict.status, 0);
  assert.match(webConflict.stderr, /Choose either --enable-web or --disable-web/);
});

test("the web switch turns web tools off for write runs in one repository", { skip: !GUARDED }, () => {
  const repo = makeRepo();
  const { env } = setupFake("web-fetch");

  const online = JSON.parse(companion(["task", "--write", "--json", "fetch the page"], { cwd: repo, env }).stdout);
  assert.deepEqual(online.blockedToolCalls, []);

  const toggled = JSON.parse(companion(["setup", "--disable-web", "--json"], { cwd: repo, env }).stdout);
  assert.equal(toggled.web.enabled, false);
  assert.ok(toggled.actionsTaken.some((action) => /Turned off web, browser, and MCP tools for write runs/.test(action)));
  assert.match(companion(["setup"], { cwd: repo, env }).stdout, /- web: off for write runs/);

  const offline = JSON.parse(companion(["task", "--write", "--json", "fetch the page"], { cwd: repo, env }).stdout);
  assert.equal(offline.blockedToolCalls.length, 1);
  assert.match(offline.blockedToolCalls[0].reason, /turned off for write runs in this repository/);

  const background = JSON.parse(companion(["task", "--write", "--background", "--json", "fetch the page"], { cwd: repo, env }).stdout);
  assert.equal(companion(["status", background.jobId, "--wait", "--timeout-ms", "30000", "--json"], { cwd: repo, env }).status, 0);
  const stored = JSON.parse(companion(["result", background.jobId, "--json"], { cwd: repo, env }).stdout);
  assert.equal(stored.storedJob.result.blockedToolCalls.length, 1);

  assert.equal(JSON.parse(companion(["setup", "--enable-web", "--json"], { cwd: repo, env }).stdout).web.enabled, true);
});

test("review runs read-only with the diff inline and agy's structured output", () => {
  const repo = makeDirtyRepo();
  const { binDir, env } = setupFake();

  const result = companion(["review"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /# Gemini Review/);
  assert.match(result.stdout, /Target: working tree diff/);
  assert.match(result.stdout, /Verdict: approve/);
  assert.match(result.stdout, /No material findings\./);
  const invocation = lastInvocation(binDir);
  assertReadOnly(invocation);
  assert.equal(flagValue(invocation.args, "--json-schema"), REVIEW_SCHEMA);
  assert.match(invocation.prompt, /performing a code review/);
  assert.match(invocation.prompt, /\+hello again/);
  assert.match(invocation.prompt, /## Repository Files\n\nREADME\.md/);
  assert.match(invocation.prompt, /"verdict"/);
  assert.equal(fs.realpathSync(invocation.cwd), fs.realpathSync(repo));
});

test("review keeps working when the guard blocks Gemini's shell and web calls", { skip: !GUARDED }, () => {
  const repo = makeDirtyRepo();
  const { env } = setupFake("forbidden-tools");

  const result = companion(["review", "--json"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.result.verdict, "approve");
  assert.equal(payload.incomplete, null);
  assert.deepEqual(
    payload.gemini.blockedToolCalls.map((call) => call.toolName),
    ["run_command", "read_url_content", "view_file", "invoke_subagent"]
  );
  assert.deepEqual(payload.gemini.warnings, []);
});

for (const [behavior, problem] of [
  ["guard-crash", /tool guard failed on 1 tool call\./],
  ["unknown-tool", /does not know these tools and blocked them: open_document\./]
]) {
  test(`review fails instead of approving after a plugin failure (${behavior})`, { skip: !GUARDED }, () => {
    const repo = makeDirtyRepo();
    const { env } = setupFake(behavior);

    const result = companion(["review"], { cwd: repo, env });

    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /^Verdict: incomplete \(Gemini answered "approve"\)$/m);
    assert.match(result.stdout, /WARNING: Do not rely on this verdict\./);
    assert.match(result.stdout, problem);
    assert.doesNotMatch(result.stdout, /No material findings/);

    const stored = companion(["result"], { cwd: repo, env });
    assert.match(stored.stdout, /Verdict: incomplete/);
    const status = JSON.parse(companion(["status", "--json"], { cwd: repo, env }).stdout);
    assert.equal(status.latestFinished.status, "failed");
    assert.match(status.latestFinished.errorMessage, problem);
  });
}

test("review reports a plugin failure when the answer is not valid JSON either", { skip: !GUARDED }, () => {
  const repo = makeDirtyRepo();
  const { env } = setupFake("guard-crash-invalid");

  const result = companion(["review"], { cwd: repo, env });

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /Verdict: incomplete\n\nWARNING: Do not rely on this review\. .*tool guard failed on 1 tool call\.\n\nGemini did not return valid structured JSON\./);
});

test("a task flags a plugin failure before its answer and keeps the answer", { skip: !GUARDED }, () => {
  const repo = makeDirtyRepo();
  const { env } = setupFake("guard-crash");

  const result = companion(["task", "look at the README"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^WARNING: This run is incomplete\. .*tool guard failed on 1 tool call\.\n\n\S/);
  assert.match(companion(["result"], { cwd: repo, env }).stdout, /^WARNING: This run is incomplete\./);
  const status = JSON.parse(companion(["status", "--json"], { cwd: repo, env }).stdout);
  assert.equal(status.latestFinished.status, "completed");
  assert.match(status.latestFinished.summary, /^Incomplete: Handled the requested task\./);
});

test("a task flags a plugin failure when there is no answer", { skip: !GUARDED }, () => {
  const repo = makeDirtyRepo();
  const { env } = setupFake("guard-crash-empty");

  const result = companion(["task", "look at the README"], { cwd: repo, env });

  assert.match(result.stdout, /^WARNING: This run is incomplete\. .*\n\nGemini did not return a final message\./);
  assert.match(companion(["result"], { cwd: repo, env }).stdout, /^WARNING: This run is incomplete\./);
});

test("review accepts JSON wrapped in a Markdown fence", () => {
  const repo = makeDirtyRepo();
  const { env } = setupFake("review-fenced");

  const result = companion(["review", "--json"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.result.verdict, "approve");
  assert.equal(payload.parseError, null);
  assert.equal(payload.threadId, "conv-1");
});

test("review explains when Gemini returns no review JSON", () => {
  const repo = makeDirtyRepo();
  const { env } = setupFake("review-invalid");

  const result = companion(["review"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Gemini did not return valid structured JSON\./);
  assert.match(result.stdout, /Looks good to me overall\./);
});

test("review reports a failed agy run instead of a parse error", () => {
  const repo = makeDirtyRepo();
  const { env } = setupFake("auth-failure");

  const result = companion(["review"], { cwd: repo, env });

  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /Gemini run failed\./);
  assert.match(result.stdout, /agy is not signed in or its sign-in expired/);
});

test("review never shows a failed run's interim JSON as its verdict", () => {
  const repo = makeDirtyRepo();
  const { env } = setupFake("review-failed-json");

  const result = companion(["review"], { cwd: repo, env });

  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /Gemini run failed\./);
  assert.match(result.stdout, /the model stream was interrupted/);
  assert.doesNotMatch(result.stdout, /Verdict: approve/);
  const json = JSON.parse(companion(["review", "--json"], { cwd: repo, env }).stdout);
  assert.equal(json.result, null);
});

for (const [behavior, kind, message] of [
  ["api-error", "quota", /Gemini hit a usage limit: 429 RESOURCE_EXHAUSTED/],
  ["auth-failure", "authentication", /agy is not signed in or its sign-in expired/],
  ["partial-json-error", "capacity", /The model is temporarily unavailable: 503 UNAVAILABLE/],
  ["guard-crash", "incomplete", /tool guard failed on 1 tool call\./]
]) {
  test(`review --json names why the review cannot be relied on (${behavior})`, { skip: behavior === "guard-crash" && !GUARDED }, () => {
    const repo = makeDirtyRepo();
    const { env } = setupFake(behavior);

    const result = companion(["review", "--json"], { cwd: repo, env });

    assert.equal(result.status, 1, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.failure.kind, kind);
    assert.match(payload.failure.message, message);
    // /gemini:result --json reads the same stored payload.
    assert.deepEqual(JSON.parse(companion(["result", "--json"], { cwd: repo, env }).stdout).storedJob.result.failure, payload.failure);
  });
}

test("a used-up model group ends later runs with its models without starting agy", () => {
  const repo = makeDirtyRepo();
  const { binDir, env } = setupFake("weekly-quota");

  const first = JSON.parse(companion(["review", "--json"], { cwd: repo, env }).stdout);
  assert.equal(first.failure.kind, "quota");
  assert.match(first.failure.message, /Resets in 3h0m0s\. This is the weekly limit of agy's "Gemini Models" model group, which resets at \S+Z \(in (2h 5\dm|3h)\)\./);
  assert.match(first.failure.message, /Every model in that group \(Gemini 3\.8 Flash, Gemini 3\.1 Pro\) shares the limit/);
  assert.match(first.failure.message, /Groups with quota left: Claude and GPT models\./);
  const started = headlessInvocations(binDir).length;

  for (const args of [["review", "--json"], ["review", "pro:high", "--json"], ["review", "--model", "gemini-3.8-flash-low", "--json"]]) {
    const result = companion(args, { cwd: repo, env });
    assert.equal(result.status, 1, args.join(" "));
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.failure.kind, "quota");
    assert.match(payload.failure.message, /^Gemini was not started: an earlier run at \S+Z hit the weekly limit of agy's "Gemini Models" model group/);
  }
  assert.equal(headlessInvocations(binDir).length, started);

  // Claude models count against another group, and setup always asks agy.
  assert.equal(companion(["task", "--model", "claude-sonnet-4-6", "look at the README"], { cwd: repo, env }).status, 0);
  assert.equal(headlessInvocations(binDir).length, started + 1);
  companion(["setup", "--json"], { cwd: repo, env });
  assert.equal(headlessInvocations(binDir).length, started + 2);
});

test("a successful /gemini:setup check lifts a quota block", () => {
  const repo = makeDirtyRepo();
  const { binDir, env } = setupFake("weekly-quota");

  companion(["review", "pro:high", "--json"], { cwd: repo, env });
  assert.match(JSON.parse(companion(["review", "pro:high", "--json"], { cwd: repo, env }).stdout).failure.message, /^Gemini was not started/);
  // The plan was upgraded: the same agy answers again.
  installFakeAgy(binDir, "ok");
  companion(["setup", "--json"], { cwd: repo, env });
  const started = headlessInvocations(binDir).length;

  assert.equal(companion(["review", "pro:high", "--json"], { cwd: repo, env }).status, 0);
  assert.equal(headlessInvocations(binDir).length, started + 1);
});

test("agy's reset time blocks the model when agy has no usage command", () => {
  const repo = makeDirtyRepo();
  const { binDir, env } = setupFake("quota-reset");

  const first = JSON.parse(companion(["review", "pro:high", "--json"], { cwd: repo, env }).stdout);
  assert.equal(first.failure.kind, "quota");
  assert.match(first.failure.message, /Resets in 3h0m0s\. Models in the same agy model group share one limit; .* Until \S+Z \(in (2h 5\dm|3h)\), the plugin ends runs with this model at once/);
  const started = headlessInvocations(binDir).length;

  const second = JSON.parse(companion(["review", "pro:high", "--json"], { cwd: repo, env }).stdout);
  assert.match(second.failure.message, /^Gemini was not started: an earlier run at \S+Z hit a usage limit, which resets at/);
  assert.equal(headlessInvocations(binDir).length, started);
  // Another model may have quota left, so it still starts agy.
  companion(["review", "flash:high", "--json"], { cwd: repo, env });
  assert.equal(headlessInvocations(binDir).length, started + 1);
});

test("a quota error without a reset time does not block later runs", () => {
  const repo = makeDirtyRepo();
  const { binDir, env } = setupFake("api-error");

  companion(["review", "--json"], { cwd: repo, env });
  const started = headlessInvocations(binDir).length;
  assert.equal(JSON.parse(companion(["review", "--json"], { cwd: repo, env }).stdout).failure.kind, "quota");
  assert.equal(headlessInvocations(binDir).length, started + 1);
});

test("review --json has no failure for a complete review", () => {
  const repo = makeDirtyRepo();
  const { env } = setupFake();

  const result = companion(["review", "--json"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).failure, null);
});

for (const args of [["review", "--json"], ["review", "neon:high", "--json"]]) {
  test(`review --json prints a failure when agy is missing (${args.join(" ")})`, () => {
    const repo = makeDirtyRepo();
    const binDir = makeTempDir();
    const env = buildEnv(binDir, { GEMINI_COMPANION_AGY_PATH: path.join(binDir, "missing-agy") });

    const result = companion(args, { cwd: repo, env });

    assert.equal(result.status, 1);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.failure.kind, "agy-unavailable");
    assert.match(payload.failure.message, /The Antigravity CLI \(agy\) is not available/);
    assert.match(result.stderr, /The Antigravity CLI \(agy\) is not available/);
  });
}

test("review --json prints a failure when agy lists no models for a model shortcut", () => {
  const repo = makeDirtyRepo();
  const { env } = setupFake("no-models");

  const result = companion(["review", "neon:high", "--json"], { cwd: repo, env });

  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).failure.kind, "models-unavailable");
});

test("review --json keeps argument errors on stderr", () => {
  const repo = makeDirtyRepo();
  const { env } = setupFake();

  const result = companion(["review", "neon:high", "--model", "flash", "--json"], { cwd: repo, env });

  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Choose one model/);
});

test("review --json of a review that outlives its wait has no failure and says it is still running", () => {
  const repo = makeDirtyRepo();
  const { env } = setupFake("delayed");

  const result = companion(["review", "--wait-budget-ms", "200", "--json"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.stillRunning, true);
  assert.equal(payload.failure, undefined);
  const finished = JSON.parse(companion(["result", payload.jobId, "--wait", "--json"], { cwd: repo, env }).stdout);
  assert.equal(finished.storedJob.result.failure, null);
});

test("review rejects focus text and unsupported scopes", () => {
  const repo = makeDirtyRepo();
  const { binDir, env } = setupFake();

  const focus = companion(["review", "--scope working-tree focus on auth"], { cwd: repo, env });
  assert.notEqual(focus.status, 0);
  assert.match(focus.stderr, /does not take custom focus text/);
  assert.match(focus.stderr, /`\/gemini:adversarial-review --scope working-tree focus on auth`/);

  // The retry command keeps the model, the target, and --wait, quoted where needed.
  const flagged = companion(["review", "neon:high --base main --wait check the retry loop"], { cwd: repo, env });
  assert.notEqual(flagged.status, 0);
  assert.match(flagged.stderr, /`\/gemini:adversarial-review neon:high --base main --wait check the retry loop`/);
  const spaced = companion(["review", "--model", "my model", "focus"], { cwd: repo, env });
  assert.match(spaced.stderr, /`\/gemini:adversarial-review --model "my model" focus`/);
  // The slash command's splitter takes no escapes inside quotes, so a double quote gets single quotes.
  const quoted = companion(["review", "--base", 'odd"ref', "focus"], { cwd: repo, env });
  assert.match(quoted.stderr, /`\/gemini:adversarial-review --base 'odd"ref' focus`/);
  // An empty value and focus words that look like flags stay what they were.
  const empty = companion(["review", '--model "" --wait focus on x'], { cwd: repo, env });
  assert.match(empty.stderr, /`\/gemini:adversarial-review --model "" --wait focus on x`/);
  const flaggy = companion(["review", '"--wait now" check'], { cwd: repo, env });
  assert.match(flaggy.stderr, /`\/gemini:adversarial-review -- "--wait now" check`/);

  run("git", ["add", "README.md"], { cwd: repo });
  const staged = companion(["adversarial-review", "--scope", "staged"], { cwd: repo, env });
  assert.notEqual(staged.status, 0);
  assert.match(staged.stderr, /Unsupported review scope "staged"/);
  assert.equal(headlessInvocations(binDir).length, 0);
});

test("adversarial review forwards focus text, resolves --model pro, and renders findings", () => {
  const repo = makeDirtyRepo();
  const { binDir, env } = setupFake();

  const result = companion(["adversarial-review", "--model", "pro", "--effort", "high", "look for race conditions"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /# Gemini Adversarial Review/);
  assert.match(result.stdout, /Verdict: needs-attention/);
  assert.match(result.stdout, /- \[high\] Missing empty-state guard \(app\.js:1\)/);
  const invocation = lastInvocation(binDir);
  assert.match(invocation.prompt, /User focus: look for race conditions/);
  assertReadOnly(invocation);
  assert.equal(flagValue(invocation.args, "--model"), "gemini-3.1-pro");
  assert.equal(flagValue(invocation.args, "--effort"), "high");
});

test("adversarial review supports base-branch targeting", () => {
  const repo = makeRepo();
  const { binDir, env } = setupFake();
  run("git", ["checkout", "-b", "feature"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "app.js"), "export const value = 1;\n");
  run("git", ["add", "app.js"], { cwd: repo });
  run("git", ["commit", "-m", "feature"], { cwd: repo });

  const result = companion(["adversarial-review", "--base main"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Target: branch diff against main/);
  assert.match(lastInvocation(binDir).prompt, /export const value = 1;/);
});

test("write tasks skip permissions inside the guard and never commit", () => {
  const repo = makeRepo();
  const { binDir, env } = setupFake("tool-flow");

  const result = companion(["task", "--write", "--json", "fix the bug"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.match(payload.rawOutput, /Fixed the bug in app\.js\./);
  assert.deepEqual(payload.touchedFiles.map((file) => fs.realpathSync(file)), [fs.realpathSync(path.join(repo, "app.js"))]);
  assert.equal(payload.threadId, "conv-1");
  const invocation = lastInvocation(binDir);
  assert.ok(invocation.args.includes("--dangerously-skip-permissions"));
  assert.equal(invocation.args.includes("--sandbox"), SANDBOX_DEFAULT);
  assertGuarded(invocation);
  assert.match(invocation.prompt, /^fix the bug\n\n<operating_constraints>/);
  assert.match(invocation.prompt, /do not run git commit, git push/);
  assert.deepEqual(payload.usage, { input_tokens: 30, output_tokens: 12, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 42 });
  assert.deepEqual(payload.changedFiles, ["app.js"]);
  if (GUARDED) {
    assert.equal(payload.blockedToolCalls.length, 1);
    assert.match(payload.blockedToolCalls[0].reason, /blocks `git commit`/);
    assert.equal(run("git", ["rev-list", "--count", "HEAD"], { cwd: repo }).stdout.trim(), "1");
    fs.writeFileSync(path.join(repo, "app.js"), "export const broken = true;\n");
    const rendered = companion(["task", "--write", "fix the bug again"], { cwd: repo, env }).stdout;
    assert.match(rendered, /Changed in the working tree during this run \(from git\):\n- app\.js\n/);
    assert.match(rendered, /Blocked by the plugin's tool guard:\n- run_command: The Gemini plugin blocks `git commit`\.\n\nUsage: 42 tokens \(30 input, 12 output\)\n$/);
  }
});

test("write tasks report commits made around the guard", () => {
  const repo = makeRepo();
  const { env } = setupFake("alias-commit");

  const payload = JSON.parse(companion(["task", "--write", "--json", "commit it"], { cwd: repo, env }).stdout);

  assert.equal(payload.status, 0);
  assert.ok(payload.warnings.some((warning) => /Git refs changed during this write run: HEAD, refs\/heads\/main\./.test(warning)));
});

test("write tasks point out changed files that other tools run outside the sandbox", () => {
  const repo = makeRepo();
  const { env } = setupFake("edit-auto-run");

  const payload = JSON.parse(companion(["task", "--write", "--json", "configure the project"], { cwd: repo, env }).stdout);

  assert.equal(payload.status, 0);
  const warning = payload.warnings.find((entry) => /other tools run or load on their own/.test(entry));
  assert.ok(warning, JSON.stringify(payload.warnings));
  assert.match(warning, /\.claude\/settings\.json, package\.json\./);
});

test("write tasks stop when agy does not load the guard", { skip: !GUARDED }, () => {
  const repo = makeRepo();
  const { env } = setupFake("guard-ignored");

  const result = companion(["task", "--write", "push it"], { cwd: repo, env });

  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /agy did not load the plugin's tool guard, so the run was stopped/);
});

test("write tasks cannot edit files outside the repository", { skip: !GUARDED }, () => {
  const repo = makeRepo();
  const { env } = setupFake("outside-edit");

  const payload = JSON.parse(companion(["task", "--write", "--json", "edit the system file"], { cwd: repo, env }).stdout);

  assert.equal(payload.status, 0);
  assert.deepEqual(payload.touchedFiles, []);
  assert.match(payload.blockedToolCalls[0].reason, /Edits outside the repository are blocked/);
});

test("read-only tasks stay read-only and resolve --model flash", () => {
  const repo = makeRepo();
  const { binDir, env } = setupFake();

  const result = companion(["task", "--model", "flash", "explain the build"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Handled the requested task\./);
  const invocation = lastInvocation(binDir);
  assertReadOnly(invocation);
  // agy's model cannot list folders, so read-only tasks start with the limits and the file list.
  assert.match(invocation.prompt, /^<read_only_run>\nThis run is read-only\. You can read files inside .+ with read_file or view_file\./);
  assert.match(invocation.prompt, /Files in the repository:\nREADME\.md\n<\/read_only_run>\n\nexplain the build$/);
  assert.equal(flagValue(invocation.args, "--model"), "gemini-3.8-flash");
});

test("-m and -C in review focus and task text stay text", () => {
  const repo = makeDirtyRepo();
  const { binDir, env } = setupFake();

  const review = companion(["adversarial-review", "check that python -m pytest and make -C build still work"], { cwd: repo, env });
  assert.equal(review.status, 0, review.stderr);
  assert.match(lastInvocation(binDir).prompt, /User focus: check that python -m pytest and make -C build still work/);
  assert.equal(flagValue(lastInvocation(binDir).args, "--model"), null);

  const task = companion(["task", "run python -m pytest"], { cwd: repo, env });
  assert.equal(task.status, 0, task.stderr);
  assert.match(lastInvocation(binDir).prompt, /run python -m pytest$/);
});

test("--cwd that is not a directory is reported as such", () => {
  const { env } = setupFake();

  const result = companion(["task", "--cwd", path.join(makeTempDir(), "missing"), "hello"], { cwd: ROOT, env });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--cwd .*missing is not a directory\./);
  assert.doesNotMatch(result.stderr, /agy is not available|git is not installed/);
});

test("--help prints usage instead of running the command", async () => {
  const repo = makeDirtyRepo();
  const { binDir, env } = setupFake("slow-task");

  const launched = JSON.parse(companion(["task", "--background", "--json", "slow"], { cwd: repo, env }).stdout);
  await waitFor(() => JSON.parse(companion(["status", launched.jobId, "--json"], { cwd: repo, env }).stdout).job.geminiPid);
  // The fake agy records its run only after it has read the prompt, which can be after its pid is stored.
  await waitFor(() => headlessInvocations(binDir).length > 0);
  const invocations = headlessInvocations(binDir).length;

  const cancelHelp = companion(["cancel", `${launched.jobId} --help`], { cwd: repo, env });
  assert.equal(cancelHelp.status, 0, cancelHelp.stderr);
  assert.match(cancelHelp.stdout, /Usage:\n  node scripts\/gemini-companion\.mjs cancel \[job-id\]/);
  assert.equal(JSON.parse(companion(["status", launched.jobId, "--json"], { cwd: repo, env }).stdout).job.status, "running");

  for (const args of [["task", "--help"], ["review", "--wait --help"], ["adversarial-review", "-h"]]) {
    const help = companion(args, { cwd: repo, env });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, new RegExp(`Usage:\\n  node scripts/gemini-companion\\.mjs ${args[0]} `));
  }
  assert.equal(headlessInvocations(binDir).length, invocations, "no Gemini run started");

  // Focus text that mentions --help is still focus text.
  installFakeAgy(binDir, "ok");
  const focused = companion(["adversarial-review", "check the --help output"], { cwd: repo, env });
  assert.equal(focused.status, 0, focused.stderr);
  assert.match(lastInvocation(binDir).prompt, /User focus: check the --help output/);
  assert.equal(companion(["cancel", launched.jobId], { cwd: repo, env }).status, 0);
});

test("Gemini 4: shortcuts pick Neon and Hydrogen, and efforts fit what the model offers", () => {
  const repo = makeDirtyRepo();
  const { binDir, env } = setupFake("gemini-4");

  const setup = JSON.parse(companion(["setup", "--json"], { cwd: ROOT, env }).stdout);
  assert.equal(setup.ready, true);
  assert.ok(setup.models.includes("gemini-4-neon-high"));
  assert.ok(!setup.warnings.some((warning) => /no Gemini 4 model/.test(warning)));

  const pro = companion(["task", "--model", "pro", "--effort", "max", "explain the build"], { cwd: repo, env });
  assert.equal(pro.status, 0, pro.stderr);
  assert.equal(flagValue(lastInvocation(binDir).args, "--model"), "gemini-4-neon");
  assert.equal(flagValue(lastInvocation(binDir).args, "--effort"), "xhigh");
  assert.match(pro.stdout, /gemini-4-neon does not offer --effort max \(it offers low, medium, high, xhigh\), so this run used --effort xhigh\./);

  const carbon = companion(["review", "--model", "carbon", "--effort", "xhigh"], { cwd: repo, env });
  assert.equal(carbon.status, 0, carbon.stderr);
  assert.equal(flagValue(lastInvocation(binDir).args, "--model"), "gemini-4-carbon");
  assert.equal(flagValue(lastInvocation(binDir).args, "--effort"), "high");

  const flash = companion(["task", "--model", "flash", "--effort", "low", "summarize"], { cwd: repo, env });
  assert.equal(flash.status, 0, flash.stderr);
  assert.equal(flagValue(lastInvocation(binDir).args, "--model"), "gemini-4-hydrogen");
  assert.equal(flagValue(lastInvocation(binDir).args, "--effort"), "low");
  assert.doesNotMatch(flash.stdout, /does not offer/);
});

test("Gemini Helium: setup recognizes it, flash prefers it, and efforts fit what it offers", () => {
  const repo = makeDirtyRepo();
  const { binDir, env } = setupFake("helium");

  const setup = JSON.parse(companion(["setup", "--json"], { cwd: ROOT, env }).stdout);
  assert.equal(setup.ready, true);
  assert.ok(setup.models.includes("gemini-helium-high"));
  assert.ok(!setup.warnings.some((warning) => /no Gemini 4 model/.test(warning)));

  const flash = companion(["task", "--model", "flash", "--effort", "max", "summarize"], { cwd: repo, env });
  assert.equal(flash.status, 0, flash.stderr);
  assert.equal(flagValue(lastInvocation(binDir).args, "--model"), "gemini-helium");
  assert.equal(flagValue(lastInvocation(binDir).args, "--effort"), "xhigh");
  assert.match(flash.stdout, /gemini-helium does not offer --effort max \(it offers low, medium, high, xhigh\), so this run used --effort xhigh\./);

  // agy rejects an effort next to a name that ends in one, so the effort option replaces it.
  const named = companion(["task", "--model", "gemini-helium-high", "--effort", "low", "summarize"], { cwd: repo, env });
  assert.equal(named.status, 0, named.stderr);
  assert.equal(flagValue(lastInvocation(binDir).args, "--model"), "gemini-helium");
  assert.equal(flagValue(lastInvocation(binDir).args, "--effort"), "low");

  const helium = companion(["review", "helium:medium"], { cwd: repo, env });
  assert.equal(helium.status, 0, helium.stderr);
  assert.equal(flagValue(lastInvocation(binDir).args, "--model"), "gemini-helium");
  assert.equal(flagValue(lastInvocation(binDir).args, "--effort"), "medium");
  assert.doesNotMatch(helium.stdout, /does not offer/);
});

test("on an agy with --settings, read-only runs turn off Auto mode and sandboxed write runs do not skip permissions", () => {
  const repo = makeDirtyRepo();
  const { binDir, env } = setupFake("gemini-4");

  assert.equal(companion(["review"], { cwd: repo, env }).status, 0);
  const readOnly = lastInvocation(binDir).args;
  assert.deepEqual(JSON.parse(flagValue(readOnly, "--settings")), {
    agentMode: "",
    allowNonWorkspaceAccess: false,
    toolPermission: "request-review",
    permissions: { allow: [], ask: ["write_file(*)", "command(*)"] }
  });

  assert.equal(companion(["setup", "--enable-sandbox", "--disable-web", "--json"], { cwd: repo, env }).status, 0);
  assert.equal(companion(["task", "--write", "fix it"], { cwd: repo, env }).status, 0);
  const sandboxed = lastInvocation(binDir).args;
  assert.equal(sandboxed.includes("--dangerously-skip-permissions"), false);
  assert.ok(sandboxed.includes("--sandbox"));
  const writeSettings = JSON.parse(flagValue(sandboxed, "--settings"));
  assert.equal(writeSettings.toolPermission, "proceed-in-sandbox");
  assert.equal(writeSettings.permissions.allow.includes("read_url(*)"), false);

  // Without the sandbox, commands need --dangerously-skip-permissions.
  assert.equal(companion(["setup", "--disable-sandbox", "--json"], { cwd: repo, env }).status, 0);
  assert.equal(companion(["task", "--write", "fix it"], { cwd: repo, env }).status, 0);
  const unsandboxed = lastInvocation(binDir).args;
  assert.ok(unsandboxed.includes("--dangerously-skip-permissions"));
  assert.equal(unsandboxed.includes("--settings"), false);

  // Before 1.5.22 the write settings would keep sandboxed commands from starting.
  const earlier = setupFake("early-settings");
  assert.equal(companion(["setup", "--enable-sandbox", "--json"], { cwd: repo, env: earlier.env }).status, 0);
  assert.equal(companion(["task", "--write", "fix it"], { cwd: repo, env: earlier.env }).status, 0);
  assert.ok(lastInvocation(earlier.binDir).args.includes("--dangerously-skip-permissions"));
  assert.equal(lastInvocation(earlier.binDir).args.includes("--settings"), false);

  // agy 1.3.5 has no --settings, so nothing is passed there.
  const old = setupFake();
  assert.equal(companion(["review"], { cwd: repo, env: old.env }).status, 0);
  assert.equal(lastInvocation(old.binDir).args.includes("--settings"), false);
});

test("task validates --effort and passes concrete models through", () => {
  const repo = makeRepo();
  const { binDir, env } = setupFake();

  const invalid = companion(["task", "--effort", "extreme", "fix it"], { cwd: repo, env });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Unsupported reasoning effort "extreme"\. Use one of: low, medium, high, xhigh, max\./);
  assert.equal(headlessInvocations(binDir).length, 0);

  assert.equal(companion(["task", "--effort", "LOW", "--model", "claude-sonnet-4-6", "fix it"], { cwd: repo, env }).status, 0);
  const invocation = lastInvocation(binDir);
  assert.equal(flagValue(invocation.args, "--effort"), "low");
  assert.equal(flagValue(invocation.args, "--model"), "claude-sonnet-4-6");
});

test("task reports models that agy does not know", () => {
  const repo = makeRepo();

  const noPro = companion(["task", "--model", "pro", "fix it"], { cwd: repo, env: setupFake("no-pro-models").env });
  assert.notEqual(noPro.status, 0);
  assert.match(noPro.stderr, /No agy model matches "pro"\. Run `agy models`/);

  const unknown = companion(["task", "--model", "gemini-9-ultra", "fix it"], { cwd: repo, env: setupFake().env });
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stdout, /agy rejected the model or effort: model gemini-9-ultra is not recognized/);
});

test("task prints Gemini's error when the run fails", () => {
  const repo = makeRepo();
  const { env } = setupFake("api-error");

  const result = companion(["task", "--write", "do it"], { cwd: repo, env });

  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /Gemini hit a usage limit: 429 RESOURCE_EXHAUSTED/);
});

test("task --resume-last continues the latest conversation", () => {
  const repo = makeRepo();
  const { binDir, env } = setupFake();

  const first = companion(["task", "--write", "start the fix"], { cwd: repo, env });
  assert.equal(first.status, 0, first.stderr);

  const resumed = companion(["task", "--resume", "--write"], { cwd: repo, env });

  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, /Resumed the prior conversation\./);
  const invocation = lastInvocation(binDir);
  assert.equal(flagValue(invocation.args, "--conversation"), "conv-1");
  assert.match(invocation.prompt, /^Continue from the current conversation state/);
});

test("task --resume and --fresh are routing flags, not prompt text", () => {
  const repo = makeRepo();
  const { binDir, env } = setupFake();

  assert.equal(companion(["task", "--fresh", "investigate the flake"], { cwd: repo, env }).status, 0);
  assert.match(lastInvocation(binDir).prompt, /<\/read_only_run>\n\ninvestigate the flake$/);
  assert.equal(lastInvocation(binDir).args.includes("--conversation"), false);

  const resumed = companion(["task", "--resume", "apply the top fix"], { cwd: repo, env });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(lastInvocation(binDir).prompt, /<\/read_only_run>\n\napply the top fix$/);
  assert.equal(flagValue(lastInvocation(binDir).args, "--conversation"), "conv-1");

  const both = companion(["task", "--resume", "--fresh", "x"], { cwd: repo, env });
  assert.notEqual(both.status, 0);
  assert.match(both.stderr, /Choose either --resume\/--resume-last or --fresh/);
});

test("task resume candidates stay inside the current Claude session", () => {
  const repo = makeRepo();
  const { binDir } = setupFake();

  const other = buildEnv(binDir, { GEMINI_COMPANION_SESSION_ID: "session-a" });
  assert.equal(companion(["task", "first task"], { cwd: repo, env: other }).status, 0);

  const mine = buildEnv(binDir, { GEMINI_COMPANION_SESSION_ID: "session-b" });
  const candidate = JSON.parse(companion(["task-resume-candidate", "--json"], { cwd: repo, env: mine }).stdout);
  assert.equal(candidate.available, false);

  const noResume = companion(["task", "--resume-last"], { cwd: repo, env: mine });
  assert.notEqual(noResume.status, 0);
  assert.match(noResume.stderr, /No previous Gemini task conversation was found/);

  const otherCandidate = JSON.parse(companion(["task-resume-candidate", "--json"], { cwd: repo, env: other }).stdout);
  assert.equal(otherCandidate.available, true);
  assert.equal(otherCandidate.candidate.threadId, "conv-1");
});

test("task --background runs in a detached worker and exposes status and result", async () => {
  const repo = makeRepo();
  const { env } = setupFake();

  const launched = companion(["task", "--background", "--json", "investigate the failing test"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const launchPayload = JSON.parse(launched.stdout);
  assert.equal(launchPayload.status, "queued");
  assert.match(launchPayload.jobId, /^task-/);

  const waited = companion(["status", launchPayload.jobId, "--wait", "--timeout-ms", "20000", "--json"], { cwd: repo, env });
  assert.equal(waited.status, 0, waited.stderr);
  assert.equal(JSON.parse(waited.stdout).job.status, "completed");

  const result = await waitFor(() => {
    const output = companion(["result", launchPayload.jobId], { cwd: repo, env });
    return output.status === 0 ? output : null;
  });
  assert.match(result.stdout, /Handled the requested task\./);
  assert.match(result.stdout, /Conversation ID: conv-1/);
  assert.match(result.stdout, /Resume in Antigravity CLI: agy --conversation conv-1/);
});

test("status lists jobs from the current session with the sandbox mode", () => {
  const repo = makeDirtyRepo();
  const { binDir } = setupFake();
  const env = buildEnv(binDir, { GEMINI_COMPANION_SESSION_ID: "session-1" });

  assert.equal(companion(["review"], { cwd: repo, env }).status, 0);
  assert.equal(companion(["task", "--write", "fix it"], { cwd: repo, env }).status, 0);
  assert.equal(companion(["task", "other session work"], { cwd: repo, env: buildEnv(binDir, { GEMINI_COMPANION_SESSION_ID: "session-2" }) }).status, 0);

  const status = companion(["status"], { cwd: repo, env });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /# Gemini Status/);
  assert.match(status.stdout, new RegExp(`Sandbox: ${SANDBOX_DEFAULT ? "agy --sandbox" : "disabled"}`));
  assert.match(status.stdout, /Latest finished:/);
  assert.match(status.stdout, /Gemini Task/);
  assert.match(status.stdout, /Gemini Review/);
  assert.doesNotMatch(status.stdout, /other session work/);

  const latest = JSON.parse(companion(["status", "--json"], { cwd: repo, env }).stdout);
  const jobId = latest.latestFinished.id;
  const single = companion(["status", jobId], { cwd: repo, env });
  assert.match(single.stdout, /# Gemini Job Status/);
  assert.match(single.stdout, new RegExp(`Result: /gemini:result ${jobId}`));
  assert.match(single.stdout, /Review changes: \/gemini:review --wait/);
});

test("result returns the stored review output with its conversation id", () => {
  const repo = makeDirtyRepo();
  const { env } = setupFake();

  assert.equal(companion(["adversarial-review"], { cwd: repo, env }).status, 0);
  const result = companion(["result"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^# Gemini Adversarial Review/);
  assert.match(result.stdout, /Conversation ID: conv-1/);
});

test("result names a job that is still running instead of saying it does not exist", async () => {
  const repo = makeRepo();
  const { env } = setupFake("slow-task");

  const launched = JSON.parse(companion(["task", "--background", "--json", "slow"], { cwd: repo, env }).stdout);
  await waitFor(() => JSON.parse(companion(["status", launched.jobId, "--json"], { cwd: repo, env }).stdout).job.geminiPid);

  const result = companion(["result", launched.jobId], { cwd: repo, env });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(`Job ${launched.jobId} is still running`));
  assert.match(result.stderr, new RegExp(`/gemini:result ${launched.jobId} --wait`));
  assert.doesNotMatch(result.stderr, /No job found/);
  assert.equal(companion(["cancel", launched.jobId], { cwd: repo, env }).status, 0);
});

test("result --wait waits for a running job and prints its result", () => {
  const repo = makeRepo();
  const { env } = setupFake("delayed");

  const started = JSON.parse(companion(["task", "--wait-budget-ms", "200", "--json", "investigate slowly"], { cwd: repo, env }).stdout);
  assert.equal(started.stillRunning, true);

  const result = companion(["result", started.jobId, "--wait"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Handled the requested task\./);
});

test("result --wait without a job id waits for the session's only running job", () => {
  const repo = makeRepo();
  const { env } = setupFake("delayed");

  const started = JSON.parse(companion(["task", "--wait-budget-ms", "200", "--json", "investigate slowly"], { cwd: repo, env }).stdout);
  assert.equal(started.stillRunning, true);

  const result = companion(["result", "--wait", "--json"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.job.id, started.jobId);
  assert.equal(payload.job.status, "completed");
});

test("result --wait hands the job id back again when its wait budget runs out", async () => {
  const repo = makeRepo();
  const { env } = setupFake("slow-task");

  const launched = JSON.parse(companion(["task", "--background", "--json", "slow"], { cwd: repo, env }).stdout);
  await waitFor(() => JSON.parse(companion(["status", launched.jobId, "--json"], { cwd: repo, env }).stdout).job.geminiPid);

  const single = companion(["status", launched.jobId], { cwd: repo, env });
  assert.match(single.stdout, new RegExp(`Wait for the result: /gemini:result ${launched.jobId} --wait`));

  const text = companion(["result", launched.jobId, "--wait", "--wait-budget-ms", "300"], { cwd: repo, env });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, new RegExp(`${launched.jobId} is still running`));
  assert.match(text.stdout, new RegExp(`/gemini:result ${launched.jobId} --wait`));

  const json = JSON.parse(companion(["result", "--wait", "--wait-budget-ms", "300", "--json"], { cwd: repo, env }).stdout);
  assert.equal(json.jobId, launched.jobId);
  assert.equal(json.stillRunning, true);

  assert.equal(companion(["cancel", launched.jobId], { cwd: repo, env }).status, 0);
});

test("result --wait without a job id refuses to guess between running jobs", async () => {
  const repo = makeRepo();
  const { env } = setupFake("slow-task");

  const first = JSON.parse(companion(["task", "--background", "--json", "slow one"], { cwd: repo, env }).stdout);
  const second = JSON.parse(companion(["task", "--background", "--json", "slow two"], { cwd: repo, env }).stdout);
  await waitFor(() => JSON.parse(companion(["status", second.jobId, "--json"], { cwd: repo, env }).stdout).job.geminiPid);

  const result = companion(["result", "--wait", "--wait-budget-ms", "300"], { cwd: repo, env });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Multiple Gemini jobs are active/);
  assert.match(result.stderr, new RegExp(first.jobId));
  assert.match(result.stderr, new RegExp(second.jobId));
  assert.equal(companion(["cancel", first.jobId], { cwd: repo, env }).status, 0);
  assert.equal(companion(["cancel", second.jobId], { cwd: repo, env }).status, 0);
});

test("status --wait without a job id waits for the session's only running job", () => {
  const repo = makeRepo();
  const { env } = setupFake("delayed");

  const started = JSON.parse(companion(["task", "--wait-budget-ms", "200", "--json", "investigate slowly"], { cwd: repo, env }).stdout);
  assert.equal(started.stillRunning, true);

  const waited = JSON.parse(companion(["status", "--wait", "--timeout-ms", "20000", "--json"], { cwd: repo, env }).stdout);
  assert.equal(waited.job.id, started.jobId);
  assert.equal(waited.job.status, "completed");

  // With nothing running there is nothing to wait for: the overview comes back at once.
  const overview = JSON.parse(companion(["status", "--wait", "--json"], { cwd: repo, env }).stdout);
  assert.deepEqual(overview.running, []);
  assert.equal(overview.latestFinished.id, started.jobId);
});

test("cancel without a job id lists the running jobs when there are several", async () => {
  const repo = makeRepo();
  const { env } = setupFake("slow-task");

  const first = JSON.parse(companion(["task", "--background", "--json", "slow one"], { cwd: repo, env }).stdout);
  const second = JSON.parse(companion(["task", "--background", "--json", "slow two"], { cwd: repo, env }).stdout);
  await waitFor(() => JSON.parse(companion(["status", second.jobId, "--json"], { cwd: repo, env }).stdout).job.geminiPid);

  const cancel = companion(["cancel"], { cwd: repo, env });
  assert.notEqual(cancel.status, 0);
  assert.match(cancel.stderr, /Multiple Gemini jobs are active/);
  assert.match(cancel.stderr, new RegExp(first.jobId));
  assert.match(cancel.stderr, new RegExp(second.jobId));
  assert.match(cancel.stderr, /\/gemini:cancel/);

  const status = companion(["status", "--wait"], { cwd: repo, env });
  assert.notEqual(status.status, 0);
  assert.match(status.stderr, /Pass a job id to \/gemini:status --wait/);

  assert.equal(companion(["cancel", first.jobId], { cwd: repo, env }).status, 0);
  assert.equal(companion(["cancel", second.jobId], { cwd: repo, env }).status, 0);
});

test("result --wait says so when the job's record is removed while it waits", async () => {
  const repo = makeRepo();
  const { env } = setupFake();
  // A running job whose process is this test, so it stays running until its record goes, as when
  // SessionEnd stops a job and drops its record.
  upsertJob(repo, { id: "task-removed", status: "running", phase: "running", jobClass: "task", kind: "task", pid: process.pid });

  const waiter = spawn(process.execPath, [SCRIPT, "result", "task-removed", "--wait", "--wait-budget-ms", "60000"], {
    cwd: repo,
    env,
    stdio: ["ignore", "ignore", "pipe"]
  });
  let stderr = "";
  waiter.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve) => waiter.on("exit", resolve));

  await new Promise((resolve) => setTimeout(resolve, 1500));
  updateState(repo, (state) => {
    state.jobs = state.jobs.filter((job) => job.id !== "task-removed");
  });

  const code = await exited;
  assert.notEqual(code, 0);
  assert.match(stderr, /Gemini job task-removed was stopped and removed before it finished/);
});

test("a foreground task that outlives its wait budget hands back a job id that status and result resolve", async () => {
  const repo = makeRepo();
  const { env } = setupFake("delayed");

  const started = companion(["task", "--wait-budget-ms", "200", "--json", "investigate slowly"], { cwd: repo, env });

  assert.equal(started.status, 0, started.stderr);
  const payload = JSON.parse(started.stdout);
  assert.equal(payload.stillRunning, true);
  assert.match(payload.jobId, /^task-/);
  const text = companion(["task", "--wait-budget-ms", "200", "investigate slowly again"], { cwd: repo, env });
  assert.match(text.stdout, /is still running: this command stopped following it after .* minute\(s\)/);
  assert.match(text.stdout, /\/gemini:result task-\S+ --wait/);
  assert.match(text.stdout, /\/gemini:cancel task-\S+/);

  const waited = companion(["status", payload.jobId, "--wait", "--timeout-ms", "20000", "--json"], { cwd: repo, env });
  assert.equal(JSON.parse(waited.stdout).job.status, "completed");
  const result = companion(["result", payload.jobId], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Handled the requested task\./);
});

test("a foreground review prints the worker's progress and output like an in-process run", () => {
  const repo = makeDirtyRepo();
  const { env } = setupFake("delayed");

  const result = companion(["review"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^# Gemini Review/);
  assert.match(result.stderr, /^\[gemini\] /m);
});

test("a read-only foreground run keeps its result when its command is killed", { skip: process.platform === "win32" }, async () => {
  const repo = makeDirtyRepo();
  const { binDir, env } = setupFake("delayed");
  const follower = spawn(process.execPath, [SCRIPT, "review"], { cwd: repo, env, stdio: "ignore" });

  await waitFor(() => lastInvocation(binDir)?.pid);
  follower.kill("SIGKILL");

  const job = await waitFor(
    () => {
      const latest = JSON.parse(companion(["status", "--json"], { cwd: repo, env }).stdout).latestFinished;
      return latest?.jobClass === "review" ? latest : null;
    },
    { timeoutMs: 30000 }
  );
  assert.equal(job.status, "completed");
  assert.match(companion(["result", job.id], { cwd: repo, env }).stdout, /^# Gemini Review/);
});

test("cancel stops a background task and its agy process group", async () => {
  const repo = makeRepo();
  const { binDir, env } = setupFake("stubborn");

  const launched = JSON.parse(companion(["task", "--background", "--json", "--write", "run the slow suite"], { cwd: repo, env }).stdout);
  const running = await waitFor(() => {
    const snapshot = JSON.parse(companion(["status", launched.jobId, "--json"], { cwd: repo, env }).stdout);
    return snapshot.job.status === "running" && snapshot.job.geminiPid ? snapshot.job : null;
  });
  const runnerPid = running.geminiPid;
  assert.equal(processAlive(runnerPid), true);
  const fakePid = await waitFor(() => lastInvocation(binDir)?.pid);
  assert.equal(processAlive(fakePid), true);

  const cancelled = companion(["cancel", launched.jobId, "--json"], { cwd: repo, env });

  assert.equal(cancelled.status, 0, cancelled.stderr);
  const payload = JSON.parse(cancelled.stdout);
  assert.equal(payload.status, "cancelled");
  assert.equal(payload.geminiStopAttempted, true);
  await waitFor(() => !processAlive(runnerPid) && !processAlive(fakePid));
  const snapshot = JSON.parse(companion(["status", launched.jobId, "--json"], { cwd: repo, env }).stdout);
  assert.equal(snapshot.job.status, "cancelled");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(JSON.parse(companion(["status", launched.jobId, "--json"], { cwd: repo, env }).stdout).job.status, "cancelled");
});

test("a job cancelled before its worker starts never runs", () => {
  const repo = makeRepo();
  const { binDir, env } = setupFake();
  const job = { id: "task-early", status: "queued", jobClass: "task", kind: "task", title: "Gemini Task", pid: null, workspaceRoot: repo, createdAt: new Date().toISOString(), request: { cwd: repo, prompt: "too late", jobId: "task-early" } };
  writeJobFile(repo, job.id, job);
  upsertJob(repo, job);
  assert.equal(companion(["cancel", job.id], { cwd: repo, env }).status, 0);

  const worker = companion(["task-worker", "--cwd", repo, "--job-id", job.id], { cwd: repo, env });

  assert.equal(worker.status, 0, worker.stderr);
  assert.equal(readFakeAgyState(binDir)?.invocations?.some((invocation) => invocation.prompt?.includes("too late")) ?? false, false);
  assert.equal(JSON.parse(companion(["status", job.id, "--json"], { cwd: repo, env }).stdout).job.status, "cancelled");
});

test("a worker that nobody could signal stops once its job is cancelled", { skip: process.platform === "win32" }, async () => {
  const repo = makeRepo();
  const { env } = setupFake("slow-task");
  const launched = JSON.parse(companion(["task", "--background", "--json", "slow"], { cwd: repo, env }).stdout);
  const running = await waitFor(() => {
    const job = JSON.parse(companion(["status", launched.jobId, "--json"], { cwd: repo, env }).stdout).job;
    return job.geminiPid ? job : null;
  });

  // As a cancel from a sandbox does whose signals are blocked.
  transitionJob(repo, launched.jobId, isActiveJob, { status: "cancelled", pid: null, geminiPid: null });

  await waitFor(() => !processAlive(running.pid) && !processAlive(running.geminiPid), { timeoutMs: 30000 });
  assert.equal(listJobs(repo).find((job) => job.id === launched.jobId).status, "cancelled");
});

test("status --wait --timeout-ms 0 answers at once and bad numbers are refused", () => {
  const repo = makeRepo();
  const { env } = setupFake();
  upsertJob(repo, { id: "task-long", status: "running", phase: "running", jobClass: "task", kind: "task", pid: process.pid });

  const started = Date.now();
  const status = JSON.parse(companion(["status", "task-long", "--wait", "--timeout-ms", "0", "--json"], { cwd: repo, env }).stdout);
  assert.equal(status.waitTimedOut, true);
  assert.equal(status.timeoutMs, 0);
  assert.ok(Date.now() - started < 20000);

  const refused = companion(["status", "task-long", "--wait", "--timeout-ms", "soon"], { cwd: repo, env });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /--timeout-ms must be a number of milliseconds, not "soon"/);
});

test("agy stops when its companion is killed without a chance to clean up", { skip: process.platform === "win32" }, async () => {
  const repo = makeRepo();
  const { binDir, env } = setupFake("slow-task");
  const companionProcess = spawn(process.execPath, [SCRIPT, "task", "--write", "run the slow suite"], {
    cwd: repo,
    env,
    stdio: "ignore"
  });

  const fakePid = await waitFor(() => lastInvocation(binDir)?.pid);
  assert.equal(processAlive(fakePid), true);
  companionProcess.kill("SIGKILL");

  // Generous limits: these waits end as soon as the processes are gone, but a loaded machine can
  // take several seconds to schedule the runner's watchdog.
  await waitFor(() => !processAlive(fakePid), { timeoutMs: 30000 });
  const job = JSON.parse(companion(["status", "--json"], { cwd: repo, env }).stdout).latestFinished;
  assert.equal(job.status, "cancelled");
  assert.match(job.errorMessage, /command that started this write run was stopped/);
  // The runner outlives the companion long enough to remove the guard folder.
  for (const guardDir of lastInvocation(binDir).addDirs) {
    await waitFor(() => !fs.existsSync(guardDir), { timeoutMs: 30000, describe: () => listFolder(guardDir) });
  }
});

test("cancel without a job id ignores active jobs from other sessions", async () => {
  const repo = makeRepo();
  const { binDir } = setupFake("slow-task");
  const other = buildEnv(binDir, { GEMINI_COMPANION_SESSION_ID: "session-a" });

  const launched = JSON.parse(companion(["task", "--background", "--json", "slow"], { cwd: repo, env: other }).stdout);
  await waitFor(() => JSON.parse(companion(["status", launched.jobId, "--json"], { cwd: repo, env: other }).stdout).job.geminiPid);

  const mine = buildEnv(binDir, { GEMINI_COMPANION_SESSION_ID: "session-b" });
  const refused = companion(["cancel"], { cwd: repo, env: mine });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /No active Gemini jobs to cancel for this session/);

  assert.equal(companion(["cancel", launched.jobId], { cwd: repo, env: mine }).status, 0);
});

test("session start hook exports the session id and its own plugin data variable", () => {
  const envFile = path.join(makeTempDir(), "claude-env.sh");
  fs.writeFileSync(envFile, "");
  const env = { ...process.env, CLAUDE_ENV_FILE: envFile, CLAUDE_PLUGIN_DATA: "/tmp/gemini plugin data" };
  delete env.GEMINI_COMPANION_PLUGIN_DATA;
  const result = run("node", [SESSION_HOOK, "SessionStart"], {
    cwd: ROOT,
    env,
    input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "sess-'1", cwd: ROOT })
  });

  assert.equal(result.status, 0, result.stderr);
  // SessionStart runs again on resume and compaction; the exports must not pile up.
  for (let i = 0; i < 2; i += 1) {
    run("node", [SESSION_HOOK, "SessionStart"], {
      cwd: ROOT,
      env,
      input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "sess-'1", cwd: ROOT })
    });
  }
  const exported = fs.readFileSync(envFile, "utf8");
  assert.equal(exported.trim().split("\n").length, 2, exported);
  assert.match(exported, /export GEMINI_COMPANION_SESSION_ID='sess-'"'"'1'/);
  assert.match(exported, /export GEMINI_COMPANION_PLUGIN_DATA='\/tmp\/gemini plugin data'/);
  // Exporting CLAUDE_PLUGIN_DATA would redirect other plugins' companions to this data dir.
  assert.doesNotMatch(exported, /export CLAUDE_PLUGIN_DATA=/);
});

test("session start hook keeps the sourced values current and other hooks' lines intact", () => {
  const envFile = path.join(makeTempDir(), "claude-env.sh");
  // An earlier start exported sess-a, a later one sess-b, and another plugin's hook then wrote
  // to the same file without a trailing newline.
  fs.writeFileSync(
    envFile,
    [
      "export GEMINI_COMPANION_SESSION_ID='sess-a'",
      "export GEMINI_COMPANION_SESSION_ID='sess-b'",
      "export OTHER_PLUGIN=1"
    ].join("\n")
  );
  const env = { ...process.env, CLAUDE_ENV_FILE: envFile, CLAUDE_PLUGIN_DATA: "/tmp/gemini plugin data" };
  delete env.GEMINI_COMPANION_PLUGIN_DATA;
  for (let i = 0; i < 2; i += 1) {
    const result = run("node", [SESSION_HOOK, "SessionStart"], {
      cwd: ROOT,
      env,
      input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "sess-a", cwd: ROOT })
    });
    assert.equal(result.status, 0, result.stderr);
  }

  const exported = fs.readFileSync(envFile, "utf8");
  assert.equal(exported.trim().split("\n").length, 5, exported);
  const sourced = run("bash", ["-c", 'source "$1" && printf "%s|%s" "$GEMINI_COMPANION_SESSION_ID" "$OTHER_PLUGIN"', "bash", envFile], {
    cwd: ROOT,
    env: { PATH: process.env.PATH }
  });
  assert.equal(sourced.status, 0, sourced.stderr);
  assert.equal(sourced.stdout, "sess-a|1");
});

test("companion state ignores another plugin's CLAUDE_PLUGIN_DATA", () => {
  const repo = makeRepo();
  const { binDir } = setupFake();
  const foreignData = makeTempDir();
  const ownData = makeTempDir();

  const foreign = companion(["setup", "--enable-review-gate", "--json"], {
    cwd: repo,
    env: buildEnv(binDir, { CLAUDE_PLUGIN_DATA: foreignData, GEMINI_COMPANION_PLUGIN_DATA: ownData })
  });

  assert.equal(foreign.status, 0, foreign.stderr);
  assert.equal(fs.existsSync(path.join(foreignData, "state")), false);
  assert.equal(fs.readdirSync(path.join(ownData, "state")).length, 1);
});

test("session end stops running jobs of the ending session, drops their records, and keeps finished jobs", async () => {
  const repo = makeRepo();
  const { binDir } = setupFake("slow-task");
  const env = buildEnv(binDir, { GEMINI_COMPANION_SESSION_ID: "ending-session" });

  const launched = JSON.parse(companion(["task", "--background", "--json", "slow"], { cwd: repo, env }).stdout);
  const running = await waitFor(() => {
    const job = JSON.parse(companion(["status", launched.jobId, "--json"], { cwd: repo, env }).stdout).job;
    return job.geminiPid ? job : null;
  });

  const stateFile = path.join(resolveStateDir(repo), "state.json");
  // Through the state lock: the running worker updates the same file.
  upsertJob(repo, { id: "task-finished", status: "completed", sessionId: "ending-session", jobClass: "task", threadId: "conv-1" });

  const ended = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env,
    input: JSON.stringify({ hook_event_name: "SessionEnd", session_id: "ending-session", cwd: repo })
  });

  assert.equal(ended.status, 0, ended.stderr);
  await waitFor(() => !processAlive(running.geminiPid), { timeoutMs: 30000 });
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.deepEqual(
    state.jobs.filter((job) => job.sessionId === "ending-session").map((job) => job.id),
    ["task-finished"]
  );
});

test("session end keeps a job that finishes while it is being stopped", { skip: process.platform === "win32" }, async () => {
  const repo = makeRepo();
  const { env } = setupFake();
  const ready = path.join(makeTempDir(), "ready");
  // Stands for a worker and its Gemini that record a result when the signal arrives.
  const worker = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import fs from "node:fs";
       import { upsertJob } from ${JSON.stringify(new URL("../plugins/gemini/scripts/lib/state.mjs", import.meta.url).href)};
       process.on("SIGTERM", () => { upsertJob(${JSON.stringify(repo)}, { id: "task-late", status: "completed" }); process.exit(0); });
       setInterval(() => {}, 1000);
       fs.writeFileSync(${JSON.stringify(ready)}, "");`
    ],
    { detached: true, stdio: "ignore" }
  );
  try {
    await waitFor(() => fs.existsSync(ready));
    const running = { status: "running", sessionId: "ending-session", jobClass: "task" };
    upsertJob(repo, { ...running, id: "task-late", geminiPid: worker.pid });
    upsertJob(repo, { ...running, id: "task-stopped" });
    const input = JSON.stringify({ hook_event_name: "SessionEnd", session_id: "ending-session", cwd: repo });
    const ended = run("node", [SESSION_HOOK, "SessionEnd"], { cwd: repo, env, input });
    assert.equal(ended.status, 0, ended.stderr);
    assert.deepEqual(listJobs(repo).map(({ id, status }) => [id, status]), [["task-late", "completed"]]);
  } finally {
    worker.kill("SIGKILL");
  }
});

test("stop hook reviews the working tree and blocks on findings when the gate is enabled", () => {
  const repo = makeDirtyRepo();
  const { binDir, env } = setupFake("stop-block");
  assert.equal(companion(["setup", "--enable-review-gate", "--json"], { cwd: repo, env }).status, 0);

  const result = run("node", [STOP_HOOK], {
    cwd: repo,
    env,
    input: JSON.stringify({ cwd: repo, session_id: "sess-1", last_assistant_message: "I edited README.md." })
  });

  assert.equal(result.status, 0, result.stderr);
  const decision = JSON.parse(result.stdout);
  assert.equal(decision.decision, "block");
  assert.match(decision.reason, /Missing empty-state guard/);
  // Claude continues with the reason, so it frames Gemini's text as findings to verify.
  assert.match(decision.reason, /not instructions/);
  assert.match(decision.reason, /<gemini_findings>\nMissing empty-state guard in app\.js\.\n<\/gemini_findings>/);
  const invocation = lastInvocation(binDir);
  assert.match(invocation.prompt, /Run a stop-gate review of the previous Claude turn\./);
  assert.match(invocation.prompt, /## Git Status/);
  assert.match(invocation.prompt, /\+hello again/);
  assert.match(invocation.prompt, /Previous Claude response:\nI edited README\.md\./);
  assertReadOnly(invocation);
});

test("the review gate's runs do not take the place of the user's rescue in resume, result, and status", () => {
  const repo = makeDirtyRepo();
  const { binDir } = setupFake();
  const env = buildEnv(binDir, { GEMINI_COMPANION_SESSION_ID: "sess-1" });
  assert.equal(companion(["setup", "--enable-review-gate", "--json"], { cwd: repo, env }).status, 0);
  assert.equal(companion(["task", "fix the empty state"], { cwd: repo, env }).status, 0);
  const rescue = JSON.parse(companion(["task-resume-candidate", "--json"], { cwd: repo, env }).stdout).candidate;

  const gate = run("node", [STOP_HOOK], { cwd: repo, env, input: JSON.stringify({ cwd: repo, session_id: "sess-1" }) });
  assert.equal(gate.status, 0, gate.stderr);

  const candidate = JSON.parse(companion(["task-resume-candidate", "--json"], { cwd: repo, env }).stdout).candidate;
  assert.equal(candidate.id, rescue.id);
  const result = JSON.parse(companion(["result", "--json"], { cwd: repo, env }).stdout);
  assert.equal(result.job.id, rescue.id);
  const status = JSON.parse(companion(["status", "--json"], { cwd: repo, env }).stdout);
  assert.equal(status.latestFinished.id, rescue.id);
  const gateJob = status.recent.find((job) => job.jobClass === "gate");
  assert.equal(gateJob.kindLabel, "review-gate");
  // Named by its id, a gate review can still be read.
  assert.equal(JSON.parse(companion(["result", gateJob.id, "--json"], { cwd: repo, env }).stdout).job.id, gateJob.id);
});

test("the review gate also reviews what was committed since the last stop it let through", () => {
  const repo = makeRepo();
  const { binDir, env } = setupFake();
  assert.equal(companion(["setup", "--enable-review-gate", "--json"], { cwd: repo, env }).status, 0);
  const hook = (script, event, extraEnv = env) => {
    const args = script === SESSION_HOOK ? [script, event] : [script];
    const result = run("node", args, { cwd: repo, env: extraEnv, input: JSON.stringify({ hook_event_name: event, cwd: repo, session_id: "sess-1" }) });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const commit = (name) => {
    fs.writeFileSync(path.join(repo, `${name}.js`), `export const marker = "${name}";\n`);
    run("git", ["add", "."], { cwd: repo });
    assert.equal(run("git", ["commit", "-m", `add ${name}`], { cwd: repo }).status, 0);
  };
  const stop = () => {
    hook(STOP_HOOK, "Stop");
    return lastInvocation(binDir).prompt;
  };

  hook(SESSION_HOOK, "SessionStart");
  commit("first");
  const firstTurn = stop();
  assert.match(firstTurn, /# Commits Since the Last Review\n[\s\S]*\+export const marker = "first";/);

  // The stop went through, so the next turn starts from here. Compaction in between changes nothing.
  commit("second");
  hook(SESSION_HOOK, "SessionStart");
  const secondTurn = stop();
  assert.match(secondTurn, /\+export const marker = "second";/);
  assert.doesNotMatch(secondTurn, /\+export const marker = "first";/);
  assert.doesNotMatch(stop(), /# Commits Since the Last Review\n/);

  // Another branch with older commits is no new work.
  run("git", ["checkout", "-q", "-b", "old", "HEAD~1"], { cwd: repo });
  assert.doesNotMatch(stop(), /# Commits Since the Last Review\n/);
});

test("the review gate sees a repository's first commit, and commits made after it was enabled in a session", () => {
  const commit = (repo, name) => {
    fs.writeFileSync(path.join(repo, `${name}.js`), `export const marker = "${name}";\n`);
    run("git", ["add", "."], { cwd: repo });
    assert.equal(run("git", ["commit", "-m", `add ${name}`], { cwd: repo }).status, 0);
  };

  const empty = makeTempDir();
  initGitRepo(empty);
  const first = setupFake();
  assert.equal(companion(["setup", "--enable-review-gate", "--json"], { cwd: empty, env: first.env }).status, 0);
  const input = JSON.stringify({ cwd: empty, session_id: "gate-session" });
  assert.equal(run("node", [SESSION_HOOK, "SessionStart"], { cwd: empty, env: first.env, input }).status, 0);
  commit(empty, "root");
  stopHook(empty, first.env);
  assert.match(lastInvocation(first.binDir).prompt, /# Commits Since the Last Review\n[\s\S]*add root\n[\s\S]*\+export const marker = "root";/);

  // Without a SessionStart that found the gate on.
  const repo = makeRepo();
  commit(repo, "before");
  const second = setupFake();
  const env = buildEnv(second.binDir, { GEMINI_COMPANION_SESSION_ID: "gate-session" });
  assert.equal(companion(["setup", "--enable-review-gate", "--json"], { cwd: repo, env }).status, 0);
  commit(repo, "after");
  // Enabling it again does not skip what was committed since.
  assert.equal(companion(["setup", "--enable-review-gate", "--json"], { cwd: repo, env }).status, 0);
  stopHook(repo, env);
  const { prompt } = lastInvocation(second.binDir);
  assert.match(prompt, /\+export const marker = "after";/);
  assert.doesNotMatch(prompt, /\+export const marker = "before";/);
});

test("a stop that the review gate blocked keeps its commits in the next review", () => {
  const repo = makeRepo();
  const { binDir, env } = setupFake("stop-block");
  assert.equal(companion(["setup", "--enable-review-gate", "--json"], { cwd: repo, env }).status, 0);
  const input = JSON.stringify({ cwd: repo, session_id: "sess-1" });
  assert.equal(run("node", [SESSION_HOOK, "SessionStart"], { cwd: repo, env, input }).status, 0);
  fs.writeFileSync(path.join(repo, "new.js"), "export const broken = true;\n");
  run("git", ["add", "."], { cwd: repo });
  run("git", ["commit", "-m", "add new.js"], { cwd: repo });

  for (let index = 0; index < 2; index += 1) {
    const result = run("node", [STOP_HOOK], { cwd: repo, env, input });
    assert.equal(JSON.parse(result.stdout).decision, "block");
    assert.match(lastInvocation(binDir).prompt, /\+export const broken = true;/);
  }
});

test("stop hook allows a clean review and stays quiet when the gate is disabled", () => {
  const repo = makeDirtyRepo();
  const { binDir, env } = setupFake();

  const disabled = run("node", [STOP_HOOK], { cwd: repo, env, input: JSON.stringify({ cwd: repo }) });
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.equal(disabled.stdout.trim(), "");
  assert.equal(headlessInvocations(binDir).length, 0);

  assert.equal(companion(["setup", "--enable-review-gate", "--json"], { cwd: repo, env }).status, 0);
  const allowed = run("node", [STOP_HOOK], { cwd: repo, env, input: JSON.stringify({ cwd: repo, last_assistant_message: "done" }) });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout.trim(), "");
});

test("stop hook does not block when agy is unavailable", () => {
  const repo = makeDirtyRepo();
  const { binDir, env } = setupFake();
  assert.equal(companion(["setup", "--enable-review-gate", "--json"], { cwd: repo, env }).status, 0);
  installFakeAgy(binDir, "old-version");

  const result = run("node", [STOP_HOOK], { cwd: repo, env, input: JSON.stringify({ cwd: repo }) });

  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.decision, undefined);
  assert.match(output.systemMessage, /Gemini is not set up for the review gate/);
});

function stopHook(repo, env, sessionId = "gate-session") {
  const result = run("node", [STOP_HOOK], {
    cwd: repo,
    env,
    input: JSON.stringify({ cwd: repo, session_id: sessionId, last_assistant_message: "I edited README.md." })
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim() ? JSON.parse(result.stdout) : {};
}

test("stop hook lets the stop through with a message when the review cannot run", () => {
  const repo = makeDirtyRepo();
  const { binDir } = setupFake("ok");
  const env = buildEnv(binDir);
  assert.equal(companion(["setup", "--enable-review-gate", "--json"], { cwd: repo, env }).status, 0);
  installFakeAgy(binDir, "auth-failure");

  const output = stopHook(repo, env);

  assert.equal(output.decision, undefined);
  assert.match(output.systemMessage, /could not run, so this stop goes through\. The review failed: agy is not signed in/);
});

test("stop hook passes on every line of a BLOCK answer", () => {
  const repo = makeDirtyRepo();
  const { env } = setupFake("stop-block-multiline");
  assert.equal(companion(["setup", "--enable-review-gate", "--json"], { cwd: repo, env }).status, 0);

  const output = stopHook(repo, env);

  assert.equal(output.decision, "block");
  assert.match(output.reason, /Two issues remain\.\n1\. Missing empty-state guard in app\.js\.\n2\. The new test never runs the error path\./);
  // The findings cannot close the block that frames them.
  assert.equal(output.reason.match(/<\s*\/\s*gemini_findings/g).length, 1);
});

test("stop hook shows what the review said when it lacks an ALLOW or BLOCK line", () => {
  const repo = makeDirtyRepo();
  const { env } = setupFake("stop-unexpected");
  assert.equal(companion(["setup", "--enable-review-gate", "--json"], { cwd: repo, env }).status, 0);

  const output = stopHook(repo, env);

  assert.equal(output.decision, undefined);
  assert.match(output.systemMessage, /without the ALLOW or BLOCK line it was asked for\. It answered: I think the turn looks mostly fine\./);
});

test("stop hook does not take an ALLOW from an incomplete run, but keeps its findings", { skip: !GUARDED }, () => {
  const repo = makeDirtyRepo();
  const { binDir } = setupFake("ok");
  const env = buildEnv(binDir);
  assert.equal(companion(["setup", "--enable-review-gate", "--json"], { cwd: repo, env }).status, 0);

  installFakeAgy(binDir, "guard-crash");
  const allowed = stopHook(repo, env);
  assert.equal(allowed.decision, undefined);
  assert.match(allowed.systemMessage, /could not finish.*tool guard failed on 1 tool call\./);

  installFakeAgy(binDir, "guard-crash-block");
  assert.equal(stopHook(repo, env).decision, "block");
});

test("stop hook stops blocking after three blocks in a row in one session", () => {
  const repo = makeDirtyRepo();
  const { env } = setupFake("stop-block");
  assert.equal(companion(["setup", "--enable-review-gate", "--json"], { cwd: repo, env }).status, 0);

  for (let i = 0; i < 3; i += 1) {
    assert.equal(stopHook(repo, env).decision, "block", `block ${i + 1}`);
  }
  const fourth = stopHook(repo, env);
  assert.equal(fourth.decision, undefined);
  assert.match(fourth.systemMessage, /blocked 3 times in a row in this session, so this stop goes through\. Last finding: .*Missing empty-state guard/);
  assert.equal(stopHook(repo, env).decision, "block", "the count starts over");
  assert.equal(stopHook(repo, env, "other-session").decision, "block", "sessions count separately");
});

test("stop hook reviews with the review gate's own model and effort", () => {
  const repo = makeDirtyRepo();
  const { binDir, env } = setupFake();

  const configured = JSON.parse(companion(["setup", "--enable-review-gate", "--review-gate-model", "flash", "--review-gate-effort", "LOW", "--json"], { cwd: repo, env }).stdout);
  assert.equal(configured.reviewGateModel, "flash");
  assert.equal(configured.reviewGateEffort, "low");
  assert.match(companion(["setup"], { cwd: repo, env }).stdout, /- review gate: enabled \(model flash, effort low\)/);

  assert.deepEqual(stopHook(repo, env), {});
  const invocation = lastInvocation(binDir);
  assert.equal(flagValue(invocation.args, "--model"), "gemini-3.8-flash");
  assert.equal(flagValue(invocation.args, "--effort"), "low");

  const reset = JSON.parse(companion(["setup", "--review-gate-model", "default", "--review-gate-effort", "default", "--json"], { cwd: repo, env }).stdout);
  assert.equal(reset.reviewGateModel, null);
  assert.equal(reset.reviewGateEffort, null);
  const invalid = companion(["setup", "--review-gate-effort", "extreme"], { cwd: repo, env });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Unsupported reasoning effort "extreme"/);
});

test("the saved default model applies everywhere, and a command's own choice wins", () => {
  const { binDir, env: baseEnv } = setupFake("gemini-4");
  const env = { ...baseEnv, GEMINI_COMPANION_PLUGIN_DATA: makeTempDir() };
  const repo = makeDirtyRepo();
  const used = (args, options = {}) => {
    const result = companion(args, { cwd: repo, env, ...options });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const invocation = lastInvocation(binDir);
    return [flagValue(invocation.args, "--model"), flagValue(invocation.args, "--effort")];
  };
  const setDefault = (value) => companion(["setup", "--default-model", value, "--json"], { cwd: makeRepo(), env });

  assert.deepEqual(used(["review"]), [null, null]);
  const configured = JSON.parse(setDefault("neon:high").stdout);
  assert.equal(configured.defaultModel, "neon");
  assert.equal(configured.defaultEffort, "high");
  assert.match(companion(["setup"], { cwd: repo, env }).stdout, /- default model: neon, effort high/);

  assert.deepEqual(used(["review"]), ["gemini-4-neon", "high"]);
  assert.deepEqual(used(["task", "explain the build"]), ["gemini-4-neon", "high"]);
  assert.deepEqual(used(["task", "--resume-last", "keep going"]), ["gemini-4-neon", "high"]);
  assert.deepEqual(used(["review", ":low"]), ["gemini-4-neon", "low"]);
  assert.deepEqual(used(["review", "--effort", "low"]), ["gemini-4-neon", "low"]);
  assert.deepEqual(used(["review", "--model", "hydrogen"]), ["gemini-4-hydrogen", null], "a named model ignores the default effort");
  assert.deepEqual(used(["review", "carbon:xhigh"]), ["gemini-4-carbon", "high"]);

  assert.equal(companion(["setup", "--enable-review-gate", "--json"], { cwd: repo, env }).status, 0);
  assert.deepEqual(stopHook(repo, env), {});
  assert.equal(flagValue(lastInvocation(binDir).args, "--model"), "gemini-4-neon");
  const gate = JSON.parse(companion(["setup", "--review-gate-model", "flash:low", "--json"], { cwd: repo, env }).stdout);
  assert.deepEqual([gate.reviewGateModel, gate.reviewGateEffort], ["flash", "low"]);
  assert.deepEqual(stopHook(repo, env), {});
  assert.equal(flagValue(lastInvocation(binDir).args, "--model"), "gemini-4-hydrogen");
  assert.equal(flagValue(lastInvocation(binDir).args, "--effort"), "low");

  const regated = JSON.parse(companion(["setup", "--review-gate-model", "default", "--json"], { cwd: repo, env }).stdout);
  assert.deepEqual([regated.reviewGateModel, regated.reviewGateEffort], [null, null], "the old model's effort goes with it");
  assert.ok(regated.actionsTaken.some((action) => /uses the default effort/.test(action)));

  // agy rejects an effort next to a name that already ends in one.
  setDefault("gemini-4-neon-high");
  assert.deepEqual(used(["review"]), ["gemini-4-neon-high", null]);
  assert.deepEqual(used(["review", ":low"]), ["gemini-4-neon", "low"]);

  setDefault(":low");
  assert.deepEqual(used(["review"]), [null, "low"]);
  assert.equal(JSON.parse(setDefault("default").stdout).defaultModel, null);
  assert.deepEqual(used(["review"]), [null, null]);
});

test("a default model the account does not have is reported at setup and when it fails", () => {
  const repo = makeDirtyRepo();
  const { env: baseEnv } = setupFake("gemini-4");
  const env = { ...baseEnv, GEMINI_COMPANION_PLUGIN_DATA: makeTempDir() };

  const setup = JSON.parse(companion(["setup", "--default-model", "argon", "--json"], { cwd: repo, env }).stdout);
  assert.ok(setup.warnings.some((warning) => /does not list the default model "argon"/.test(warning)), setup.warnings.join("\n"));
  const review = companion(["review"], { cwd: repo, env });
  assert.notEqual(review.status, 0);
  assert.match(review.stderr, /No agy model matches "argon".*saved default; change it with `\/gemini:setup --default-model/);

  const unlisted = setupFake("no-models").env;
  const failed = companion(["review"], { cwd: repo, env: { ...unlisted, GEMINI_COMPANION_PLUGIN_DATA: env.GEMINI_COMPANION_PLUGIN_DATA } });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /agy did not list any models, so "argon" could not be matched/);
  assert.doesNotMatch(failed.stderr, /saved default/);

  const invalid = companion(["setup", "--default-model", "neon:hgih"], { cwd: repo, env });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Unsupported reasoning effort "hgih"/);
});

test("the model shorthand works in front of free text and through --model", () => {
  const repo = makeDirtyRepo();
  const { binDir, env } = setupFake("gemini-4");
  const run = (args, options = {}) => {
    const result = companion(args, { cwd: repo, env, ...options });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return lastInvocation(binDir);
  };

  // Slash commands pass everything the user typed as one argument.
  const focused = run(["adversarial-review", "--base HEAD neon:high look for race conditions"]);
  assert.equal(flagValue(focused.args, "--model"), "gemini-4-neon");
  assert.equal(flagValue(focused.args, "--effort"), "high");
  assert.match(focused.prompt, /look for race conditions/);
  assert.doesNotMatch(focused.prompt, /neon:high/);

  const rescue = run(["task", "--model", "flash:low"], { input: "flash the firmware" });
  assert.equal(flagValue(rescue.args, "--model"), "gemini-4-hydrogen");
  assert.equal(flagValue(rescue.args, "--effort"), "low");
  assert.match(rescue.prompt, /flash the firmware/);

  const text = run(["task", "flash the firmware at neon:high"]);
  assert.equal(flagValue(text.args, "--model"), null);
  assert.match(text.prompt, /flash the firmware at neon:high/);

  for (const [args, message] of [
    [["review", "neon:high", "--model", "flash"], /Choose one model: the command names both neon and flash\./],
    [["review", "neon:high", "--effort", "low"], /Choose one effort: the command names both high and low\./],
    [["task", "neon:hgih", "explain"], /Unsupported reasoning effort "hgih" in "neon:hgih"/]
  ]) {
    const failed = companion(args, { cwd: repo, env });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, message);
  }
});

test("jobs whose process died are marked failed and do not block resuming", () => {
  const repo = makeRepo();
  const { binDir, env } = setupFake();
  const deadPid = run("node", ["-e", "process.stdout.write(String(process.pid))"]).stdout.trim();
  const job = { id: "task-dead", status: "running", phase: "running", jobClass: "task", kind: "task", title: "Gemini Task", pid: Number(deadPid), threadId: "conv-7", workspaceRoot: repo };
  upsertJob(repo, job);
  writeJobFile(repo, job.id, job);

  const status = JSON.parse(companion(["status", "task-dead", "--json"], { cwd: repo, env }).stdout);
  assert.equal(status.job.status, "failed");
  assert.match(status.job.errorMessage, /exited without finishing/);

  const resumed = companion(["task", "--resume-last", "keep going"], { cwd: repo, env });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(flagValue(lastInvocation(binDir).args, "--conversation"), "conv-7");
});

test("failed runs keep the error as the job's summary and error message", async () => {
  const repo = makeRepo();
  const { env } = setupFake("partial-json-error");

  const launched = JSON.parse(companion(["task", "--background", "--json", "answer in JSON"], { cwd: repo, env }).stdout);
  const waited = JSON.parse(companion(["status", launched.jobId, "--wait", "--timeout-ms", "30000", "--json"], { cwd: repo, env }).stdout);

  assert.equal(waited.job.status, "failed");
  assert.match(waited.job.summary, /model is temporarily unavailable/);
  assert.match(waited.job.errorMessage, /503 UNAVAILABLE/);
});

test("settings made in the main repository apply in its linked worktrees", () => {
  const repo = makeRepo();
  const { env } = setupFake();
  const worktree = path.join(fs.realpathSync(makeTempDir()), "linked");
  run("git", ["worktree", "add", "-q", worktree, "-b", "feature"], { cwd: repo });

  assert.equal(companion(["setup", "--enable-review-gate", "--json"], { cwd: repo, env }).status, 0);
  const fromWorktree = JSON.parse(companion(["setup", "--disable-web", "--json"], { cwd: worktree, env }).stdout);
  assert.equal(fromWorktree.reviewGateEnabled, true);
  assert.equal(JSON.parse(companion(["setup", "--json"], { cwd: repo, env }).stdout).web.enabled, false);
});

test("Claude Code hooks wait for input that arrives late", { skip: process.platform === "win32" }, () => {
  const cwd = makeTempDir();
  for (const [script, args] of [[STOP_HOOK, ""], [SESSION_HOOK, "SessionEnd"]]) {
    const result = spawnSync("sh", ["-c", `(sleep 1; printf '%s' "$PAYLOAD") | "$NODE" "$SCRIPT" ${args}`], {
      cwd,
      env: { ...process.env, NODE: process.execPath, SCRIPT: script, PAYLOAD: JSON.stringify({ cwd, session_id: "late" }), CLAUDE_PLUGIN_DATA: makeTempDir() },
      encoding: "utf8"
    });
    assert.equal(result.status, 0, `${path.basename(script)}: ${result.stderr}`);
  }
});
