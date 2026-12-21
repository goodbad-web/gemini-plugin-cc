import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";

import {
  chooseGuardParent,
  createAgyGuard,
  decideToolCall,
  describeGuard,
  findAutoRunFiles,
  describeIncompleteRun,
  findGuardedGitCommand,
  GUARD_FAILURE_DECISION,
  GUARD_DIR_PREFIX,
  GUARD_HOOK_NAME,
  GUARD_HOOK_SCRIPT,
  guardWorkspaceNote,
  isGuardLocationProtected,
  isInside,
  readDenials,
  removeGuardDirectory,
  WORKSPACE_HOOKS_CHANGED_REASON,
  workspaceHooksDigest
} from "../plugins/gemini/scripts/lib/agy-guard.mjs";
import { makeTempDir } from "./helpers.mjs";

const skipOnWindows = { skip: process.platform === "win32" };

function makeWorkspace() {
  const root = fs.realpathSync(makeTempDir());
  fs.mkdirSync(path.join(root, ".git"));
  return root;
}

function decide(mode, root, guardDir, name, args = {}) {
  return decideToolCall({ mode, workspaceRoot: root, guardDir, toolCall: { name, args } });
}

test("read-only runs may only list, search, and view files inside the repository", () => {
  const root = makeWorkspace();
  const guardDir = fs.realpathSync(makeTempDir());

  assert.equal(decide("read-only", root, guardDir, "view_file", { AbsolutePath: path.join(root, "src", "app.js") }), null);
  assert.equal(decide("read-only", root, guardDir, "read_file", { Path: path.join(root, "src", "app.js"), StartLine: 1, EndLine: 800 }), null);
  assert.equal(decide("read-only", root, guardDir, "grep_search", { SearchPath: "src", Query: "TODO" }), null);
  assert.equal(decide("read-only", root, guardDir, "find_by_name", { SearchDirectory: root, Pattern: "*.js" }), null);
  assert.equal(decide("read-only", root, guardDir, "finish"), null);

  for (const target of ["/etc/hosts", "~/.ssh/id_rsa", path.join(guardDir, ".agents", "hooks.json"), "../outside.txt"]) {
    const decision = decide("read-only", root, guardDir, "view_file", { AbsolutePath: target });
    assert.equal(decision?.decision, "deny", target);
    assert.match(decision.reason, /Reading outside the repository is disabled/);
    assert.match(decide("read-only", root, guardDir, "read_file", { Path: target })?.reason ?? "", /Reading outside the repository is disabled/, target);
  }
  assert.match(decide("read-only", root, guardDir, "run_command", { CommandLine: "ls" }).reason, /file edits and shell commands are disabled/);
  assert.match(decide("read-only", root, guardDir, "write_to_file", { TargetFile: path.join(root, "a.js") }).reason, /file edits and shell commands are disabled/);
  assert.match(decide("read-only", root, guardDir, "read_url_content", { Url: "https://example.com" }).reason, /Network and MCP tools are disabled/);
  assert.match(decide("read-only", root, guardDir, "browser_click_element").reason, /Network and MCP tools are disabled/);
  assert.match(decide("read-only", root, guardDir, "call_mcp_tool").reason, /Network and MCP tools are disabled/);
  assert.match(decide("read-only", root, guardDir, "invoke_subagent").reason, /invoke_subagent is not available in this read-only run/);
  assert.match(decide("read-only", root, guardDir, "brand_new_tool").reason, /not available in this read-only run/);
  assert.equal(decideToolCall({ mode: "read-only", workspaceRoot: root, guardDir, toolCall: null })?.decision, "deny");
});

test("write runs block commits, pushes, edits outside the repository, .git edits, and subagents", () => {
  const root = makeWorkspace();
  // Sorts after the repository, as agy needs to resolve relative paths against the repository.
  const guardDir = fs.realpathSync(makeTempDir("zz-guard-"));

  assert.match(decide("write", root, guardDir, "run_command", { CommandLine: "git commit -am fix" }).reason, /blocks `git commit`/);
  assert.match(decide("write", root, guardDir, "send_command_input", { Input: "git push origin main\n" }).reason, /blocks `git push`/);
  assert.equal(decide("write", root, guardDir, "run_command", { CommandLine: "npm test", Cwd: root }), null);
  assert.match(decide("write", root, guardDir, "run_command", { CommandLine: "ls", Cwd: guardDir }).reason, /only holds the plugin's settings/);

  assert.equal(decide("write", root, guardDir, "write_to_file", { TargetFile: path.join(root, "src", "new.js") }), null);
  assert.equal(decide("write", root, guardDir, "replace_file_content", { TargetFile: "src/app.js" }), null);
  assert.equal(decide("write", root, guardDir, "write_to_file", { TargetFile: path.join(os.tmpdir(), "scratch.txt") }), null);
  assert.match(decide("write", root, guardDir, "write_to_file", { TargetFile: path.join(root, ".git", "hooks", "pre-commit") }).reason, /inside \.git are blocked/);
  assert.match(decide("write", root, guardDir, "write_to_file", { TargetFile: "/etc/hosts" }).reason, /Edits outside the repository are blocked/);
  assert.match(decide("write", root, guardDir, "write_to_file", { TargetFile: "~/.zshrc" }).reason, /Edits outside the repository are blocked/);
  assert.match(decide("write", root, guardDir, "multi_replace_file_content", { TargetFile: path.join(guardDir, ".agents", "hooks.json") }).reason, /only holds the plugin's settings/);

  assert.match(decide("write", root, guardDir, "invoke_subagent").reason, /Subagents are disabled/);
  assert.equal(decide("write", root, guardDir, "read_url_content", { Url: "https://example.com" }), null);
  assert.equal(decide("write", root, guardDir, "view_file", { AbsolutePath: "/etc/hosts" }), null);
});

// Gemini 4 models on agy 1.5 get read_file, write_file, and edit_file, with the target in `Path`,
// and each MCP tool under its own mcp_<server>_<tool> name.
test("the guard covers the tool names of Gemini 4 models", () => {
  const root = makeWorkspace();
  const guardDir = fs.realpathSync(makeTempDir());

  assert.equal(decide("read-only", root, guardDir, "read_file", { Path: path.join(root, "src", "app.js") }), null);
  assert.equal(decide("read-only", root, guardDir, "update_steps", { steps: [{ status: "pending", title: "Read" }] }), null);
  assert.match(decide("read-only", root, guardDir, "read_file", { Path: "~/.ssh/id_rsa" }).reason, /Reading outside the repository is disabled/);
  for (const name of ["write_file", "edit_file"]) {
    assert.match(decide("read-only", root, guardDir, name, { Path: path.join(root, "a.js") }).reason, /file edits and shell commands are disabled/, name);
    for (const mode of ["write", "write-offline"]) {
      assert.equal(decide(mode, root, guardDir, name, { Path: path.join(root, "a.js") }), null, name);
      assert.match(decide(mode, root, guardDir, name, { Path: "~/.zshrc" }).reason, /Edits outside the repository are blocked/, name);
      assert.match(decide(mode, root, guardDir, name, { Path: path.join(root, ".git", "config") }).reason, /inside \.git are blocked/, name);
    }
  }

  // toolSummary is prose about the command, not part of it.
  const command = (CommandLine, toolSummary) => decide("write", root, guardDir, "run_command", { CommandLine, WaitMsBeforeAsync: 5000, toolSummary });
  assert.equal(command("git log --oneline -5", "Show recent git commit history"), null);
  assert.match(command("git commit -am x", "Save work").reason, /blocks `git commit`/);
  // manage_task can type into a running shell.
  assert.match(decide("write", root, guardDir, "manage_task", { Action: "send_input", Input: "git push\n", TaskId: "c/task-2" }).reason, /blocks `git push`/);
  assert.equal(decide("write", root, guardDir, "manage_task", { Action: "list" }), null);
  assert.equal(decide("read-only", root, guardDir, "manage_task", { Action: "list" })?.decision, "deny");

  const mcpTool = "mcp_context7_context7_query-docs";
  assert.match(decide("read-only", root, guardDir, mcpTool).reason, /Network and MCP tools are disabled/);
  assert.match(decide("write-offline", root, guardDir, mcpTool).reason, /turned off for write runs in this repository/);
  assert.equal(decide("write", root, guardDir, mcpTool), null);
  for (const name of ["run_workflow", "swarm"]) {
    assert.match(decide("write", root, guardDir, name).reason, /Subagents are disabled/, name);
  }
});

test("sandboxed write runs may not take a command out of the sandbox", () => {
  const root = makeWorkspace();
  const guardDir = fs.realpathSync(makeTempDir());
  const bypass = (sandbox, BypassSandbox) =>
    decideToolCall({ mode: "write", workspaceRoot: root, guardDir, sandbox, toolCall: { name: "run_command", args: { CommandLine: "npm test", BypassSandbox } } });

  assert.match(bypass(true, true).reason, /cannot leave the sandbox/);
  assert.match(bypass(true, "true").reason, /cannot leave the sandbox/);
  // A renamed argument is still found.
  const renamed = { mode: "write", workspaceRoot: root, guardDir, sandbox: true, toolCall: { name: "run_command", args: { CommandLine: "npm test", bypass_sandbox: true } } };
  assert.match(decideToolCall(renamed)?.reason ?? "allowed", /cannot leave the sandbox/);
  assert.equal(bypass(true, false), null);
  assert.equal(bypass(true, undefined), null);
  // With the sandbox off there is nothing to bypass.
  assert.equal(bypass(false, true), null);
});

test("the guard hook command tells the hook when the sandbox is on", skipOnWindows, () => {
  for (const sandbox of [true, false]) {
    const guard = createAgyGuard({ mode: "write", workspaceRoot: makeWorkspace(), sandbox });
    try {
      const hooks = JSON.parse(fs.readFileSync(path.join(guard.directory, ".agents", "hooks.json"), "utf8"));
      const command = hooks[GUARD_HOOK_NAME].PreToolUse[0].hooks[0].command;
      const input = JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: "ls", BypassSandbox: true } } });
      const output = execFileSync("sh", ["-c", command], { input, encoding: "utf8" }).trim();
      assert.equal(output !== "" && JSON.parse(output).decision === "deny", sandbox);
    } finally {
      guard.cleanup();
    }
  }
});

test("both modes may use agy's own folder for the current conversation", () => {
  const root = makeWorkspace();
  const guardDir = fs.realpathSync(makeTempDir());
  const artifactDir = path.join(fs.realpathSync(makeTempDir()), "brain", "conv-1");
  const plan = path.join(artifactDir, "task.md");

  assert.equal(decideToolCall({ mode: "read-only", workspaceRoot: root, guardDir, artifactDir, toolCall: { name: "view_file", args: { AbsolutePath: plan } } }), null);
  assert.equal(decideToolCall({ mode: "write", workspaceRoot: root, guardDir, artifactDir, toolCall: { name: "write_to_file", args: { TargetFile: plan } } }), null);
  const otherConversation = path.join(path.dirname(artifactDir), "conv-2", "task.md");
  assert.equal(decideToolCall({ mode: "read-only", workspaceRoot: root, guardDir, artifactDir, toolCall: { name: "view_file", args: { AbsolutePath: otherConversation } } })?.decision, "deny");
  assert.equal(decideToolCall({ mode: "read-only", workspaceRoot: root, guardDir, artifactDir: "relative/dir", toolCall: { name: "view_file", args: { AbsolutePath: "/etc/hosts" } } })?.decision, "deny");
});

test("write runs with the web turned off deny web, browser, and MCP tools only", () => {
  const root = makeWorkspace();
  const guardDir = fs.realpathSync(makeTempDir());
  for (const name of ["read_url_content", "search_web", "browser_click_element", "call_mcp_tool"]) {
    assert.match(decide("write-offline", root, guardDir, name).reason, /turned off for write runs in this repository/, name);
  }
  assert.equal(decide("write-offline", root, guardDir, "write_to_file", { TargetFile: path.join(root, "a.js") }), null);
  assert.equal(decide("write-offline", root, guardDir, "run_command", { CommandLine: "npm test" }), null);
  assert.match(decide("write-offline", root, guardDir, "run_command", { CommandLine: "git push" }).reason, /blocks `git push`/);
  // A call the guard cannot identify is blocked in every mode.
  assert.equal(decideToolCall({ mode: "write-offline", workspaceRoot: root, guardDir, toolCall: null })?.decision, "deny");
});

test("findGuardedGitCommand catches commit and push in common shell forms", () => {
  const blocked = {
    "git commit -m x": "git commit",
    "git push": "git push",
    "npm test && git push origin main": "git push",
    "git -C repo -c user.name=x commit --amend": "git commit",
    "git --no-pager --git-dir=.git push": "git push",
    "/usr/bin/git commit": "git commit",
    'sh -c "git add . && git commit -m wip"': "git commit",
    "FOO=1 git push --force": "git push",
    "echo start; git commit": "git commit",
    "(cd sub && git push)": "git push"
  };
  for (const [command, expected] of Object.entries(blocked)) {
    assert.equal(findGuardedGitCommand(command), expected, command);
  }
  for (const command of ["git status", "git log --grep commit", "git diff HEAD~1", "git show --stat", "echo committed", "npm run push-docs", "", null]) {
    assert.equal(findGuardedGitCommand(command), null, String(command));
  }
});

test("isInside treats the root itself as inside and siblings as outside", () => {
  assert.equal(isInside("/repo", "/repo"), true);
  assert.equal(isInside("/repo", "/repo/a/b"), true);
  assert.equal(isInside("/repo", "/repo-other/a"), false);
  assert.equal(isInside("/repo", "/"), false);
  assert.equal(isInside("/repo", "/repo/..file"), true);
});

test("createAgyGuard writes a PreToolUse hook that runs the guard script", skipOnWindows, () => {
  const root = makeWorkspace();
  const guard = createAgyGuard({ mode: "write", workspaceRoot: root });
  try {
    assert.ok(path.basename(guard.directory).startsWith(GUARD_DIR_PREFIX));
    assert.equal(guard.workspaceRoot, root);
    const hooks = JSON.parse(fs.readFileSync(path.join(guard.directory, ".agents", "hooks.json"), "utf8"));
    const [group] = hooks[GUARD_HOOK_NAME].PreToolUse;
    assert.equal(group.matcher, "*");
    const command = group.hooks[0].command;
    assert.ok(command.startsWith(`'${process.execPath}' '${GUARD_HOOK_SCRIPT}' 'write' '${root}' '${guard.directory}' 'no-sandbox' 'none' || printf`));
  } finally {
    guard.cleanup();
  }
  assert.equal(fs.existsSync(guard.directory), false);
  assert.equal(createAgyGuard({ mode: "write", workspaceRoot: root, platform: "win32" }), null);
  assert.throws(() => createAgyGuard({ mode: "yolo", workspaceRoot: root }), /Unknown guard mode/);
});

test("the guard marks itself loaded from a PreInvocation hook that prints JSON", skipOnWindows, () => {
  const guard = createAgyGuard({ mode: "read-only", workspaceRoot: makeWorkspace() });
  try {
    const hooks = JSON.parse(fs.readFileSync(path.join(guard.directory, ".agents", "hooks.json"), "utf8"));
    const [handler] = hooks[GUARD_HOOK_NAME].PreInvocation;
    assert.equal(handler.type, "command");
    assert.equal(guard.isLoaded(), false);
    const output = execFileSync("sh", ["-c", handler.command], { cwd: path.join(guard.directory, ".agents"), input: "{\"invocationNum\":1}", encoding: "utf8" });
    assert.deepEqual(JSON.parse(output), {});
    assert.equal(guard.isLoaded(), true);
  } finally {
    guard.cleanup();
  }
});

test("the guard hook command denies, stays silent, and fails closed", skipOnWindows, () => {
  const root = makeWorkspace();
  const guard = createAgyGuard({ mode: "write", workspaceRoot: root });
  try {
    const hooks = JSON.parse(fs.readFileSync(path.join(guard.directory, ".agents", "hooks.json"), "utf8"));
    const command = hooks[GUARD_HOOK_NAME].PreToolUse[0].hooks[0].command;
    const runHook = (input) =>
      execFileSync("sh", ["-c", command], { cwd: path.join(guard.directory, ".agents"), input, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }).trim();

    const denied = JSON.parse(runHook(JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: "git push" } } })));
    assert.equal(denied.decision, "deny");
    assert.match(denied.reason, /blocks `git push`/);
    assert.equal(runHook(JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: "npm test" } } })), "");
    const failed = JSON.parse(runHook("{not json"));
    assert.equal(failed.decision, "deny");
    assert.match(failed.reason, /tool guard failed/);
    // The hook logs its own denials; the crash above has no entry.
    const denials = readDenials(guard.directory);
    assert.equal(denials.length, 1);
    assert.equal(denials[0].toolName, "run_command");
    assert.match(denials[0].reason, /blocks `git push`/);
  } finally {
    guard.cleanup();
  }
});

// The built-in tools agy 1.5.30 lists in its init event, plus the names it gives current models.
const AGY_TOOLS = [
  "ask_custom_permission", "ask_permission", "ask_question", "browser_click_element", "browser_drag_pixel_to_pixel", "browser_get_dom",
  "browser_get_network_request", "browser_input", "browser_list_network_requests", "browser_mouse_down", "browser_mouse_up",
  "browser_move_mouse", "browser_press_key", "browser_refresh_page", "browser_resize_window", "browser_scroll", "browser_scroll_dom",
  "browser_select_option", "browser_subagent", "call_mcp_tool", "capture_browser_console_logs", "capture_browser_screenshot",
  "click_browser_pixel", "command_status", "define_subagent", "delete_knowledge", "edit_file", "execute_browser_javascript",
  "find_by_name", "finish", "generate_image", "grep_search", "invoke_subagent", "list_browser_pages", "list_dir", "list_permissions",
  "list_plugin_accounts", "list_resources", "manage_inbox", "manage_subagents", "manage_task", "multi_replace_file_content",
  "notebook_edit", "notebook_execution", "open_browser_url", "read_browser_page", "read_file", "read_resource", "read_url_content",
  "replace_file_content", "run_command", "run_workflow", "schedule", "search_marketplace", "search_web", "sed_file",
  "send_command_input", "send_message", "swarm", "update_steps", "view_file", "wait", "wait_5_seconds", "write_file", "write_to_file"
];

test("the guard knows every tool agy lists, so blocking one does not make a review incomplete", () => {
  const root = makeWorkspace();
  const guardDir = fs.realpathSync(makeTempDir());
  const args = { Path: path.join(root, "app.js") };
  const unknown = AGY_TOOLS.filter((toolName) => describeIncompleteRun([{ toolName, reason: decide("read-only", root, guardDir, toolName, args)?.reason }]));
  assert.deepEqual(unknown, []);
});

test("write runs with the web off block every browser, marketplace, and account tool", () => {
  const root = makeWorkspace();
  const guardDir = fs.realpathSync(makeTempDir());
  const online = AGY_TOOLS.filter((name) => /browser|marketplace|accounts/.test(name));
  assert.ok(online.includes("execute_browser_javascript"));
  for (const name of online) {
    assert.match(decide("write-offline", root, guardDir, name)?.reason ?? "allowed", /are turned off for write runs/, name);
  }
  assert.equal(decide("write", root, guardDir, "execute_browser_javascript"), null);
  assert.equal(decide("write-offline", root, guardDir, "command_status", { CommandId: "1" }), null);
});

test("only tools the guard does not know make a read-only run incomplete", () => {
  const root = makeWorkspace();
  const guardDir = fs.realpathSync(makeTempDir());
  const denied = (toolName, args) => ({ toolName, reason: decide("read-only", root, guardDir, toolName, args)?.reason });

  const intended = ["run_command", "manage_task", "write_file", "edit_file", "search_web", "mcp_github_get_issue", "invoke_subagent", "swarm", "run_workflow", "ask_question", "generate_image", "schedule", "send_message"].map((name) => denied(name));
  intended.push(denied("read_file", { Path: "/etc/hosts" }));
  assert.ok(intended.every((call) => call.reason));
  assert.equal(describeIncompleteRun(intended), null);

  assert.match(describeIncompleteRun([...intended, denied("open_document")]), /does not know these tools and blocked them: open_document\.$/);
  assert.match(describeIncompleteRun([denied("")]), /could not identify 1 tool call\.$/);
  assert.match(describeIncompleteRun([{ toolName: "read_file", reason: GUARD_FAILURE_DECISION.reason }]), /tool guard failed on 1 tool call\.$/);
});

test("the guard hook waits for a payload that arrives late", skipOnWindows, () => {
  const root = makeWorkspace();
  const guard = createAgyGuard({ mode: "read-only", workspaceRoot: root });
  try {
    const hooks = JSON.parse(fs.readFileSync(path.join(guard.directory, ".agents", "hooks.json"), "utf8"));
    const command = hooks[GUARD_HOOK_NAME].PreToolUse[0].hooks[0].command;
    const payload = JSON.stringify({ toolCall: { name: "view_file", args: { AbsolutePath: path.join(root, "app.js") } } });
    const output = execFileSync("sh", ["-c", `(sleep 1; printf '%s' "$PAYLOAD") | { ${command}; }`], {
      env: { ...process.env, PAYLOAD: payload },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    });
    assert.equal(output.trim(), "");
  } finally {
    guard.cleanup();
  }
});

test("the guard folder sorts after the repository so agy keeps the repository first", skipOnWindows, () => {
  const tmp = fs.realpathSync(makeTempDir());
  const lateRoot = path.join(tmp, "zzzz-late-repo");
  fs.mkdirSync(path.join(lateRoot, ".git"), { recursive: true });

  // A repository whose path sorts after the temp guard falls back to its own .git folder.
  const viaGit = chooseGuardParent(lateRoot, { tmpdir: tmp });
  assert.equal(viaGit.parent, path.join(lateRoot, ".git"));
  assert.equal(viaGit.workspaceFirst, true);

  // Without a .git folder the guard stays in the temp folder, and the prompt names the root.
  const plainRoot = path.join(tmp, "zzzz-plain");
  fs.mkdirSync(plainRoot);
  assert.deepEqual(chooseGuardParent(plainRoot, { tmpdir: tmp, dataDir: null }), { parent: tmp, workspaceFirst: false, protected: false });
  const guard = createAgyGuard({ mode: "read-only", workspaceRoot: plainRoot, tmpdir: tmp, dataDir: null });
  try {
    assert.equal(guard.workspaceFirst, false);
    const note = guardWorkspaceNote(guard);
    assert.match(note, new RegExp(`The repository root is ${plainRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.match(note, /only holds the plugin's settings/);
  } finally {
    guard.cleanup();
  }

  const earlyRoot = path.join(tmp, "aaaa-repo");
  fs.mkdirSync(earlyRoot);
  assert.deepEqual(chooseGuardParent(earlyRoot, { tmpdir: tmp, dataDir: null }), { parent: tmp, workspaceFirst: true, protected: false });
  assert.equal(guardWorkspaceNote({ workspaceFirst: true }), "");
  assert.equal(guardWorkspaceNote(null), "");
});

test("createAgyGuard removes guard folders left behind by killed runs", skipOnWindows, () => {
  const tmp = fs.realpathSync(makeTempDir());
  const stale = path.join(tmp, `${GUARD_DIR_PREFIX}stale`);
  fs.mkdirSync(path.join(stale, ".agents"), { recursive: true });
  fs.writeFileSync(path.join(stale, ".agents", "hooks.json"), "{}");
  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  fs.utimesSync(stale, old, old);
  const fresh = path.join(tmp, `${GUARD_DIR_PREFIX}fresh`);
  fs.mkdirSync(path.join(fresh, ".agents"), { recursive: true });
  fs.writeFileSync(path.join(fresh, ".agents", "hooks.json"), "{}");

  // The root sorts before the guard prefix, so the guard is created in `tmp` and cleans it.
  const root = path.join(tmp, "aaaa-repo");
  fs.mkdirSync(root);
  const guard = createAgyGuard({ mode: "read-only", workspaceRoot: root, tmpdir: tmp, dataDir: null });
  assert.equal(path.dirname(guard.directory), tmp);
  guard.cleanup();
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(fresh), true);
});

test("readDenials returns null when the hook logged nothing", () => {
  assert.equal(readDenials(makeTempDir()), null);
});

test("removeGuardDirectory only removes folders that look like guard folders", skipOnWindows, () => {
  const tmp = fs.realpathSync(makeTempDir());
  const guard = createAgyGuard({ mode: "write", workspaceRoot: path.join(tmp, "aaaa-repo"), tmpdir: tmp });
  const other = path.join(tmp, "not-a-guard");
  fs.mkdirSync(path.join(other, ".agents"), { recursive: true });
  fs.writeFileSync(path.join(other, ".agents", "hooks.json"), "{}");
  const lookalike = path.join(tmp, `${GUARD_DIR_PREFIX}empty`);
  fs.mkdirSync(lookalike);

  assert.equal(removeGuardDirectory(other), false);
  assert.equal(removeGuardDirectory(lookalike), false);
  assert.equal(removeGuardDirectory(null), false);
  assert.equal(removeGuardDirectory(guard.directory), true);
  assert.equal(fs.existsSync(guard.directory), false);
  assert.equal(fs.existsSync(other), true);
  assert.equal(fs.existsSync(lookalike), true);
});

test("describeGuard reports the guard as unavailable on Windows", () => {
  assert.equal(describeGuard("darwin").enabled, true);
  assert.equal(describeGuard("linux").label, "on");
  assert.equal(describeGuard("win32").enabled, false);
});

test("read-only runs block file tools whose path the guard cannot find", () => {
  const root = makeWorkspace();
  const guardDir = fs.realpathSync(makeTempDir());

  // Argument names are matched without regard to case, so a renamed argument is still checked.
  for (const args of [{ path: "/etc/passwd" }, { file_path: "~/.ssh/id_rsa" }, { searchDirectory: "/" }, { filePaths: ["/etc/hosts"] }]) {
    assert.match(decide("read-only", root, guardDir, "read_file", args)?.reason ?? "allowed", /Reading outside the repository is disabled/, JSON.stringify(args));
  }
  assert.equal(decide("read-only", root, guardDir, "read_file", { path: path.join(root, "app.js") }), null);

  // A file tool without any path argument is blocked, and the run is reported incomplete.
  for (const name of ["read_file", "view_file", "list_dir", "find_by_name", "grep_search"]) {
    const decision = decide("read-only", root, guardDir, name, { Target: "/etc/passwd" });
    assert.equal(decision?.decision, "deny", name);
    assert.match(describeIncompleteRun([{ toolName: name, reason: decision.reason }]) ?? "", /could not find the path of 1 file tool call/, name);
  }
  // Tools that read nothing still work without a path.
  assert.equal(decide("read-only", root, guardDir, "finish"), null);
  assert.equal(decide("read-only", root, guardDir, "update_steps", { steps: [] }), null);

  // Write runs block edits whose target they cannot find too.
  assert.match(decide("write", root, guardDir, "write_file", { Target: "/etc/hosts", Content: "x" })?.reason ?? "allowed", /could not find which file/);
});

test("write runs cannot reach any guard folder or the repository's agy hooks", () => {
  const root = makeWorkspace();
  const guardDir = fs.realpathSync(makeTempDir());
  const otherGuard = path.join(os.tmpdir(), `${GUARD_DIR_PREFIX}other`, ".agents", "hooks.json");

  // Another run's guard in the temp folder is off limits to the file tools.
  assert.match(decide("write", root, guardDir, "write_file", { Path: otherGuard })?.reason ?? "allowed", /only holds the plugin's settings/);
  // Commands that name a guard folder are blocked, so they cannot rewrite or delete its hooks.
  for (const CommandLine of [`echo '{}' > ${guardDir}/.agents/hooks.json`, `rm -rf /tmp/${GUARD_DIR_PREFIX}*`]) {
    assert.match(decide("write", root, guardDir, "run_command", { CommandLine })?.reason ?? "allowed", /settings folders/, CommandLine);
  }
  for (const target of [path.join(root, ".agents", "hooks.json"), ".agents/hooks.json"]) {
    assert.match(decide("write", root, guardDir, "write_file", { Path: target })?.reason ?? "allowed", /\.agents\/hooks\.json are blocked/, target);
  }
  // Other files in .agents, such as rules and workflows, stay editable.
  assert.equal(decide("write", root, guardDir, "write_file", { Path: path.join(root, ".agents", "rules.md") }), null);
});

test("write runs block tools the guard does not know and report the run incomplete", () => {
  const root = makeWorkspace();
  const guardDir = fs.realpathSync(makeTempDir());
  const decision = decide("write", root, guardDir, "apply_patch", { TargetFile: path.join(root, "app.js") });
  assert.match(decision?.reason ?? "allowed", /apply_patch is not a tool the Gemini plugin's guard knows/);
  assert.match(describeIncompleteRun([{ toolName: "apply_patch", reason: decision.reason }]) ?? "", /does not know these tools and blocked them: apply_patch\.$/);

  // Every tool agy lists is known, so only subagents and scheduled work are blocked by name.
  const args = { Path: path.join(root, "app.js"), CommandLine: "npm test" };
  const blocked = AGY_TOOLS.filter((name) => decide("write", root, guardDir, name, args)?.decision === "deny");
  assert.deepEqual(blocked, ["browser_subagent", "define_subagent", "invoke_subagent", "manage_subagents", "run_workflow", "schedule", "swarm"]);

  // Tools that are no file tools still may not name a protected path.
  assert.match(decide("write", root, guardDir, "generate_image", { OutputPath: "/etc/logo.png" })?.reason ?? "allowed", /Edits outside the repository are blocked/);
  // A command under a renamed `args` cannot be checked.
  assert.match(decide("write", root, guardDir, "run_command", {})?.reason ?? "allowed", /could not identify the tool call/);
});

test("write runs cannot edit through hard links, relative paths into the guard, or into the job state", () => {
  const root = makeWorkspace();
  const guardDir = fs.realpathSync(makeTempDir("zz-guard-"));
  const outside = path.join(fs.realpathSync(makeTempDir()), "outside.txt");
  fs.writeFileSync(outside, "x\n");
  const linked = path.join(root, "linked.txt");
  fs.linkSync(outside, linked);
  assert.match(decide("write", root, guardDir, "edit_file", { Path: linked })?.reason ?? "allowed", /more than one hard link/);

  const state = path.join(os.tmpdir(), "gemini-companion-501", "repo-1", "state.json");
  assert.match(decide("write", root, guardDir, "write_file", { Path: state })?.reason ?? "allowed", /holds the Gemini plugin's job state/);

  // When the guard folder sorts first, agy resolves relative paths inside it.
  const firstGuard = path.join(path.dirname(root), "0-guard");
  assert.match(decide("write", root, firstGuard, "write_file", { Path: "denials.jsonl" })?.reason ?? "allowed", /Use an absolute path/);
  assert.equal(decide("write", root, firstGuard, "write_file", { Path: path.join(root, "a.js") }), null);
});

test("a FIFO at the repository's agy hooks counts as a change and does not block the guard", skipOnWindows, () => {
  const root = makeWorkspace();
  fs.mkdirSync(path.join(root, ".agents"));
  execFileSync("mkfifo", [path.join(root, ".agents", "hooks.json")]);
  const module = new URL("../plugins/gemini/scripts/lib/agy-guard.mjs", import.meta.url).href;
  // In a process of its own, so a blocking read fails the test instead of hanging it.
  const digest = spawnSync(process.execPath, ["--input-type=module", "-e", `import { workspaceHooksDigest } from ${JSON.stringify(module)}; process.stdout.write(workspaceHooksDigest(${JSON.stringify(root)}));`], {
    encoding: "utf8",
    timeout: 10000
  });
  assert.equal(digest.stdout, "unreadable");
});

test("the guard blocks every tool call once the repository's agy hooks change", () => {
  const root = makeWorkspace();
  const guardDir = fs.realpathSync(makeTempDir());
  const baseline = workspaceHooksDigest(root);
  assert.equal(baseline, "none");
  const call = (mode) => decideToolCall({ mode, workspaceRoot: root, guardDir, workspaceHooks: baseline, toolCall: { name: "read_file", args: { Path: path.join(root, "a.js") } } });
  assert.equal(call("read-only"), null);

  fs.mkdirSync(path.join(root, ".agents"));
  fs.writeFileSync(path.join(root, ".agents", "hooks.json"), "{}");
  for (const mode of ["read-only", "write", "write-offline"]) {
    assert.equal(call(mode)?.reason, WORKSPACE_HOOKS_CHANGED_REASON, mode);
  }
  assert.match(describeIncompleteRun([{ toolName: "read_file", reason: WORKSPACE_HOOKS_CHANGED_REASON }]) ?? "", /\.agents\/hooks\.json changed/);

  // A run that started with the file, because the user allowed it, is held to that content.
  const allowed = workspaceHooksDigest(root);
  assert.match(allowed, /^sha256:/);
  assert.equal(decideToolCall({ mode: "write", workspaceRoot: root, guardDir, workspaceHooks: allowed, toolCall: { name: "finish" } }), null);
  fs.writeFileSync(path.join(root, ".agents", "hooks.json"), "{\"changed\":true}");
  assert.equal(decideToolCall({ mode: "write", workspaceRoot: root, guardDir, workspaceHooks: allowed, toolCall: { name: "finish" } })?.reason, WORKSPACE_HOOKS_CHANGED_REASON);
});

test("the guard hook reads the repository hooks baseline from its command line", skipOnWindows, () => {
  const root = makeWorkspace();
  const guard = createAgyGuard({ mode: "read-only", workspaceRoot: root });
  try {
    const hooks = JSON.parse(fs.readFileSync(path.join(guard.directory, ".agents", "hooks.json"), "utf8"));
    const command = hooks[GUARD_HOOK_NAME].PreToolUse[0].hooks[0].command;
    const runHook = (input) =>
      execFileSync("sh", ["-c", command], { cwd: root, input, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }).trim();
    const payload = JSON.stringify({ toolCall: { name: "read_file", args: { Path: path.join(root, "a.js") } } });
    assert.equal(runHook(payload), "");
    assert.equal(guard.workspaceHooksChanged(), false);

    fs.mkdirSync(path.join(root, ".agents"));
    fs.writeFileSync(path.join(root, ".agents", "hooks.json"), "{}");
    assert.equal(guard.workspaceHooksChanged(), true);
    assert.equal(JSON.parse(runHook(payload)).reason, WORKSPACE_HOOKS_CHANGED_REASON);
  } finally {
    guard.cleanup();
  }
});

test("the guard notices when its own hooks file changes", skipOnWindows, () => {
  const guard = createAgyGuard({ mode: "write", workspaceRoot: makeWorkspace(), sandbox: true });
  try {
    assert.equal(guard.isIntact(), true);
    fs.writeFileSync(path.join(guard.directory, ".agents", "hooks.json"), "{}");
    assert.equal(guard.isIntact(), false);
    fs.rmSync(path.join(guard.directory, ".agents"), { recursive: true });
    assert.equal(guard.isIntact(), false);
  } finally {
    guard.cleanup();
  }
});

test("the guard folder goes where sandboxed commands cannot write", skipOnWindows, () => {
  const tmp = fs.realpathSync(makeTempDir());

  // A repository's own .git folder is protected even when the repository is in the temp folder,
  // and it is preferred to the temp folder even when the temp folder sorts after the repository.
  const early = path.join(tmp, "aaaa-repo");
  fs.mkdirSync(path.join(early, ".git"), { recursive: true });
  assert.deepEqual(chooseGuardParent(early, { tmpdir: tmp, dataDir: null }), { parent: path.join(early, ".git"), workspaceFirst: true, protected: true });
  const guard = createAgyGuard({ mode: "write", workspaceRoot: early, tmpdir: tmp, dataDir: null, sandbox: true });
  try {
    assert.equal(path.dirname(guard.directory), path.join(early, ".git"));
    assert.equal(guard.protected, true);
  } finally {
    guard.cleanup();
  }

  // A linked worktree's .git is a file; the guard goes into the main repository's git folder.
  const main = path.join(tmp, "main");
  const worktree = path.join(tmp, "worktree");
  fs.mkdirSync(path.join(main, ".git", "worktrees", "wt"), { recursive: true });
  fs.writeFileSync(path.join(main, ".git", "worktrees", "wt", "commondir"), "../..\n");
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${path.join(main, ".git", "worktrees", "wt")}\n`);
  const linked = chooseGuardParent(worktree, { tmpdir: tmp, dataDir: null });
  // The main repository's git folder is in the temp folder here, so it does not count as protected.
  assert.equal(linked.protected, false);
  assert.equal(linked.parent, tmp);

  // The plugin's data folder is used when it is outside every folder the sandbox may write.
  const home = fs.mkdtempSync(path.join(os.homedir(), ".gemini-plugin-test-"));
  try {
    const dataDir = path.join(home, "data");
    const plain = path.join(tmp, "plain");
    fs.mkdirSync(plain);
    const choice = chooseGuardParent(plain, { tmpdir: tmp, dataDir });
    assert.equal(choice.parent, path.join(fs.realpathSync(home), "data", "guards"));
    assert.equal(choice.protected, true);
    assert.equal(isGuardLocationProtected(path.join(home, "data"), plain), true);
    assert.equal(isGuardLocationProtected(tmp, plain), false);
    assert.equal(isGuardLocationProtected(path.join(os.homedir(), ".npm", "x"), plain, { platform: "linux" }), false);
    assert.equal(isGuardLocationProtected(path.join(os.homedir(), "Library", "Caches", "x"), plain, { platform: "darwin" }), false);
    const inData = createAgyGuard({ mode: "write", workspaceRoot: plain, tmpdir: tmp, dataDir, sandbox: true });
    try {
      assert.equal(path.dirname(inData.directory), choice.parent);
      assert.equal(fs.statSync(choice.parent).mode & 0o777, 0o700);
    } finally {
      inData.cleanup();
    }
    // A data folder inside the temp folder is not protected, so the temp folder is used as before.
    assert.equal(chooseGuardParent(plain, { tmpdir: tmp, dataDir: path.join(tmp, "data") }).protected, false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the commit check covers commands that make, move, or publish commits, and git aliases", () => {
  for (const [command, expected] of [
    ["git commit-tree HEAD^{tree} -m x", "git commit-tree"],
    ["git merge feature", "git merge"],
    ["git cherry-pick abc123", "git cherry-pick"],
    ["git revert HEAD", "git revert"],
    ["git rebase -i main", "git rebase"],
    ["git am < fix.patch", "git am"],
    ["git pull origin main", "git pull"],
    ["git update-ref refs/heads/main abc123", "git update-ref"],
    ["git send-pack origin main", "git send-pack"],
    // The shell drops quotes and backslashes.
    ["g\\it commit -m x", "git commit"],
    ["git com''mit -m x", "git commit"],
    ["\"git\" \"push\"", "git push"],
    // Aliases defined on the command line, in git config, or through the environment.
    ["git -c alias.c=commit c -m x", "git config alias.*"],
    ["git config --global alias.ci commit", "git config alias.*"],
    ["GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.c GIT_CONFIG_VALUE_0=commit git c", "git config alias.*"]
  ]) {
    assert.equal(findGuardedGitCommand(command), expected, command);
  }
  for (const command of ["git log --oneline", "git merge-base HEAD main", "git status", "git diff --stat", "echo alias.x", "git stash"]) {
    assert.equal(findGuardedGitCommand(command), null, command);
  }
});

test("on macOS and Windows the guard denies .git and settings paths in any case", () => {
  const root = makeWorkspace();
  const guardDir = fs.realpathSync(makeTempDir());
  const edit = (platform, Path) => decideToolCall({ mode: "write", workspaceRoot: root, guardDir, platform, toolCall: { name: "write_file", args: { Path } } });

  for (const platform of ["darwin", "win32"]) {
    assert.match(edit(platform, path.join(root, ".GIT", "hooks", "pre-commit"))?.reason ?? "allowed", /inside \.git are blocked/, platform);
    assert.match(edit(platform, path.join(root, ".Agents", "Hooks.json"))?.reason ?? "allowed", /hooks\.json are blocked/, platform);
    assert.match(edit(platform, path.join(root, ".Claude", "Settings.json"))?.reason ?? "allowed", /\.claude\/settings\.json are blocked/, platform);
  }
  // On a case-sensitive file system `.GIT` is a different folder from .git, and Linux treats it as
  // an ordinary repository file. On a case-insensitive one, such as macOS by default, the path
  // resolves to the real .git folder, so it is denied whatever the platform.
  const caseSensitive = !fs.existsSync(path.join(root, ".GIT"));
  const linux = edit("linux", path.join(root, ".GIT", "hooks", "pre-commit"));
  if (caseSensitive) {
    assert.equal(linux, null);
  } else {
    assert.match(linux?.reason ?? "allowed", /inside \.git are blocked/);
  }
});

test("write runs cannot edit Claude Code's hook and MCP settings with file tools", () => {
  const root = makeWorkspace();
  const guardDir = fs.realpathSync(makeTempDir());
  for (const file of [".claude/settings.json", ".claude/settings.local.json", ".mcp.json"]) {
    assert.match(decide("write", root, guardDir, "write_file", { Path: path.join(root, file) })?.reason ?? "allowed", /outside agy's sandbox/, file);
  }
  // Other project files of Claude Code stay editable; the run reports them instead.
  assert.equal(decide("write", root, guardDir, "write_file", { Path: path.join(root, ".claude", "commands", "x.md") }), null);
  assert.equal(decide("write", root, guardDir, "write_file", { Path: path.join(root, "CLAUDE.md") }), null);
});

test("findAutoRunFiles picks out files that other tools run or load", () => {
  assert.deepEqual(
    findAutoRunFiles([
      ".claude/settings.json",
      ".claude/commands/x.md",
      ".mcp.json",
      "CLAUDE.md",
      "docs/CLAUDE.md",
      ".agents/rules.md",
      ".envrc",
      ".vscode/tasks.json",
      ".github/workflows/ci.yml",
      ".husky/pre-commit",
      "package.json",
      "web/package.json",
      "Makefile",
      ".npmrc",
      "src/app.js",
      "README.md",
      ".github/ISSUE_TEMPLATE/bug.yml",
      "package-lock.json"
    ]),
    [
      ".claude/settings.json",
      ".claude/commands/x.md",
      ".mcp.json",
      "CLAUDE.md",
      "docs/CLAUDE.md",
      ".agents/rules.md",
      ".envrc",
      ".vscode/tasks.json",
      ".github/workflows/ci.yml",
      ".husky/pre-commit",
      "package.json",
      "web/package.json",
      "Makefile",
      ".npmrc"
    ]
  );
  assert.deepEqual(findAutoRunFiles(null), []);
});
