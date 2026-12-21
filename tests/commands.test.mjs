import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "gemini");

function read(relativePath) {
  return fs.readFileSync(path.join(PLUGIN_ROOT, relativePath), "utf8");
}

function listFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(directory, entry.name);
    return entry.isDirectory() ? listFiles(fullPath) : [fullPath];
  });
}

test("review command runs in the background by default without asking, while staying review-only", () => {
  const source = read("commands/review.md");
  assert.doesNotMatch(source, /AskUserQuestion/);
  assert.match(source, /allowed-tools:\s*Bash\(node:\*\)\n/);
  assert.match(source, /If the raw arguments include `--wait`, run the review in the foreground/);
  assert.match(source, /Otherwise, run the review in a Claude background task\. This is the default/);
  assert.match(source, /Do not ask the user which mode to use/);
  assert.match(source, /\bBash\(/);
  assert.match(source, /Do not fix issues/i);
  assert.match(source, /review-only/i);
  assert.match(source, /Gemini runs read-only/i);
  assert.match(source, /return Gemini's output verbatim to the user/i);
  assert.match(source, /```bash/);
  assert.match(source, /```typescript/);
  assert.match(source, /review '\$ARGUMENTS'/);
  assert.match(source, /\[--scope auto\|working-tree\|branch\] \[--model <agy-model\|pro\|flash\|neon\|helium\|hydrogen>\] \[--effort <low\|medium\|high\|xhigh\|max>\]'/);
  assert.match(source, /run_in_background:\s*true/);
  assert.match(source, /command:\s*`node "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/gemini-companion\.mjs" review '\$ARGUMENTS'`/);
  assert.match(source, /description:\s*"Gemini review"/);
  assert.match(source, /Do not read the background command's output or wait for completion in this turn/);
  assert.doesNotMatch(source, /BashOutput/);
  assert.match(source, /passing `timeout: 600000` on the `Bash` call/);
  assert.match(source, /run_in_background: true,\s*timeout: 600000/);
  assert.match(source, /If the command output says the job is still running/i);
  assert.match(source, /Return the command stdout verbatim, exactly as-is/i);
  assert.match(source, /\/gemini:result <job-id> --wait/);
  assert.match(source, /The companion script parses `--wait` and `--background`/i);
  assert.match(source, /Claude Code's `Bash\(..., run_in_background: true\)` is what actually detaches the run/i);
  assert.match(source, /does not support staged-only review, unstaged-only review, or extra focus text/i);
});

test("adversarial review command runs in the background by default without asking, while staying review-only", () => {
  const source = read("commands/adversarial-review.md");
  assert.doesNotMatch(source, /AskUserQuestion/);
  assert.match(source, /allowed-tools:\s*Bash\(node:\*\)\n/);
  assert.match(source, /If the raw arguments include `--wait`, run in the foreground/);
  assert.match(source, /Otherwise, run in a Claude background task\. This is the default/);
  assert.match(source, /Do not ask the user which mode to use/);
  assert.match(source, /\bBash\(/);
  assert.match(source, /Do not fix issues/i);
  assert.match(source, /review-only/i);
  assert.match(source, /Gemini runs read-only/i);
  assert.match(source, /return Gemini's output verbatim to the user/i);
  assert.match(source, /adversarial-review '\$ARGUMENTS'/);
  assert.match(source, /\[--model <agy-model\|pro\|flash\|neon\|helium\|hydrogen>\] \[--effort <low\|medium\|high\|xhigh\|max>\] \[focus \.\.\.\]/);
  assert.match(source, /run_in_background:\s*true/);
  assert.match(source, /command:\s*`node "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/gemini-companion\.mjs" adversarial-review '\$ARGUMENTS'`/);
  assert.match(source, /description:\s*"Gemini adversarial review"/);
  assert.match(source, /Do not read the background command's output or wait for completion in this turn/);
  assert.doesNotMatch(source, /BashOutput/);
  assert.match(source, /passing `timeout: 600000` on the `Bash` call/);
  assert.match(source, /run_in_background: true,\s*timeout: 600000/);
  assert.match(source, /\/gemini:result <job-id> --wait/);
  assert.match(source, /uses the same review target selection as `\/gemini:review`/i);
  assert.match(source, /supports working-tree review, branch review, and `--base <ref>`/i);
  assert.match(source, /does not support `--scope staged` or `--scope unstaged`/i);
  assert.match(source, /can still take extra focus text after the flags/i);
});

test("no command puts the user's arguments where the shell would expand them", () => {
  for (const file of fs.readdirSync(path.join(PLUGIN_ROOT, "commands"))) {
    // In double quotes, backticks and $(...) in a review focus would run as commands.
    assert.doesNotMatch(read(path.join("commands", file)), /"[^"\n]*\$ARGUMENTS[^"\n]*"/, file);
  }
  for (const name of ["review", "adversarial-review"]) {
    assert.match(read(`commands/${name}.md`), /If they contain a single quote themselves, .* write it as `'\\''`/);
  }
});

test("the plugin exposes the Gemini commands and no transfer command", () => {
  const commandFiles = fs.readdirSync(path.join(PLUGIN_ROOT, "commands")).sort();
  assert.deepEqual(commandFiles, [
    "adversarial-review.md",
    "cancel.md",
    "rescue.md",
    "result.md",
    "review.md",
    "setup.md",
    "status.md"
  ]);
});

test("rescue command absorbs continue semantics and routes through the Gemini subagent", () => {
  const rescue = read("commands/rescue.md");
  const agent = read("agents/gemini-rescue.md");
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const runtimeSkill = read("skills/gemini-runtime/SKILL.md");

  assert.match(rescue, /The final user-visible response must be Gemini's output verbatim/i);
  assert.match(rescue, /allowed-tools:\s*Bash\(node:\*\),\s*Agent/);
  assert.doesNotMatch(rescue, /AskUserQuestion/);
  assert.match(rescue, /subagent_type: "gemini:gemini-rescue"/);
  assert.match(rescue, /do not call `Skill\(gemini:gemini-rescue\)`/i);
  assert.doesNotMatch(rescue, /^context:\s*fork\b/m);
  assert.match(rescue, /--background\|--wait/);
  assert.match(rescue, /--resume\|--fresh/);
  assert.match(rescue, /--model <agy-model\|pro\|flash\|neon\|helium\|hydrogen>/);
  assert.match(rescue, /--effort <low\|medium\|high\|xhigh\|max>/);
  assert.match(rescue, /task-resume-candidate --json/);
  assert.match(rescue, /Do not ask the user whether to continue or start over/);
  assert.match(rescue, /reports `available: true` and the user is clearly giving a follow-up instruction .* add `--resume`/);
  assert.match(rescue, /In every other case, add `--fresh`/);
  assert.match(rescue, /run the `gemini:gemini-rescue` subagent in the background/i);
  assert.match(rescue, /default to foreground/i);
  assert.match(rescue, /Do not forward them to `task`/i);
  assert.match(rescue, /Leave `--effort` unset unless the user explicitly asks/i);
  assert.match(rescue, /If the request includes `--resume`, the user already chose to continue/i);
  assert.match(rescue, /If the request includes `--fresh`, the user already chose a new session/i);
  assert.match(rescue, /thin forwarder only/i);
  assert.match(rescue, /Return the Gemini companion stdout verbatim to the user/i);
  assert.match(rescue, /Leave `--resume` and `--fresh` in the forwarded request/i);

  assert.match(agent, /^name: gemini-rescue$/m);
  assert.match(agent, /thin forwarding wrapper/i);
  assert.match(agent, /Use exactly one `Bash` call/i);
  assert.match(agent, /pass `timeout: 600000` on that `Bash` call/);
  assert.match(agent, /Always run that Bash call in the foreground/i);
  assert.doesNotMatch(agent, /prefer background execution/i);
  assert.match(agent, /Never start a second `task` for the same request/);
  assert.match(runtimeSkill, /Always run that Bash call in the foreground/i);
  assert.match(runtimeSkill, /Pass `timeout: 600000` on the `Bash` call/);
  assert.match(rescue, /one foreground `Bash` call \(with `timeout: 600000`\)/);
  assert.match(agent, /Do not call `review`, `adversarial-review`, `status`, `result`, or `cancel`/i);
  assert.match(agent, /Leave `--effort` unset unless the user explicitly requests/i);
  assert.match(agent, /Leave model unset by default/i);
  assert.match(agent, /^model: inherit$/m);
  assert.match(agent, /Proactively use for a read-only second opinion/);
  assert.match(agent, /Add `--write` only when the forwarded request contains `--write`/);
  assert.match(agent, /<<'GEMINI_TASK_[0-9a-f]{8}'/);
  // A fixed delimiter would let a line of task text end the heredoc and run the rest as shell.
  assert.match(agent, /delimiter unique for every call/);
  assert.match(agent, /no line of the task text equals the delimiter/);
  assert.match(rescue, /add `--write` to the forwarded request unless the user asked for read-only work/i);
  assert.match(agent, /Return the stdout of the `gemini-companion` command exactly as-is/i);
  assert.match(agent, /If the Bash call fails or Gemini cannot be invoked, return nothing/i);
  assert.match(agent, /gemini-prompting/);
  assert.match(agent, /gemini-runtime/);

  assert.match(runtimeSkill, /only job is to invoke `task` once and return that stdout unchanged/i);
  assert.match(runtimeSkill, /Do not call `setup`, `review`, `adversarial-review`, `status`, `result`, or `cancel`/i);
  assert.match(runtimeSkill, /Leave `--effort` unset unless the user explicitly requests/i);
  assert.match(runtimeSkill, /tool guard blocks `git commit`, `git push`/i);
  assert.match(runtimeSkill, /If the Bash call fails or Gemini cannot be invoked, return nothing/i);

  assert.match(readme, /`gemini:gemini-rescue` subagent/i);
  for (const heading of ["setup", "review", "adversarial-review", "rescue", "status", "result", "cancel"]) {
    assert.match(readme, new RegExp(`### \`/gemini:${heading}\``));
  }
  assert.doesNotMatch(readme, /### `\/gemini:transfer`/);
});

test("result and cancel commands are deterministic runtime entrypoints", () => {
  const result = read("commands/result.md");
  const cancel = read("commands/cancel.md");
  const status = read("commands/status.md");
  const resultHandling = read("skills/gemini-result-handling/SKILL.md");

  assert.match(result, /disable-model-invocation:\s*true/);
  assert.match(result, /gemini-companion\.mjs" result '\$ARGUMENTS'/);
  // `--wait` can follow a job for 9 minutes, so the command runs through Bash with a long timeout.
  assert.match(result, /argument-hint: '\[job-id\] \[--wait\]'/);
  assert.match(result, /passing `timeout: 600000` on the `Bash` call/);
  assert.match(cancel, /disable-model-invocation:\s*true/);
  assert.match(cancel, /gemini-companion\.mjs" cancel '\$ARGUMENTS'/);
  assert.match(status, /gemini-companion\.mjs" status '\$ARGUMENTS'/);
  assert.match(resultHandling, /do not turn a failed or incomplete Gemini run into a Claude-side implementation attempt/i);
  assert.match(resultHandling, /if Gemini was never successfully invoked, do not generate a substitute answer at all/i);
});

test("internal docs use task terminology and Gemini prompting guidance", () => {
  const runtimeSkill = read("skills/gemini-runtime/SKILL.md");
  const promptingSkill = read("skills/gemini-prompting/SKILL.md");
  const promptRecipes = read("skills/gemini-prompting/references/gemini-prompt-recipes.md");

  assert.match(runtimeSkill, /gemini-companion\.mjs" task --write <<'GEMINI_TASK_[0-9a-f]{8}'/);
  assert.match(runtimeSkill, /new delimiter for every call/);
  assert.match(runtimeSkill, /Never pass the task text as a command-line argument/);
  assert.match(runtimeSkill, /Use `task` for every rescue request/i);
  assert.match(runtimeSkill, /task --resume-last/i);
  assert.match(promptingSkill, /Use `task` when the task is diagnosis/i);
  assert.match(promptingSkill, /prompting-strategies/);
  assert.match(promptingSkill, /put the specific instruction last/i);
  assert.match(promptRecipes, /starting templates for Gemini task prompts/i);
  assert.match(promptRecipes, /## Diagnosis/);
  assert.match(promptRecipes, /## Narrow Fix/);
});

test("hooks keep session cleanup and stop gating enabled", () => {
  const source = read("hooks/hooks.json");
  assert.match(source, /SessionStart/);
  assert.match(source, /SessionEnd/);
  assert.match(source, /stop-review-gate-hook\.mjs/);
  assert.match(source, /session-lifecycle-hook\.mjs/);
});

test("setup command points to the Gemini app's agy and keeps sign-in in the user's terminal", () => {
  const setup = read("commands/setup.md");
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");

  assert.match(setup, /argument-hint:\s*'\[--default-model <model\|model:effort\|:effort\|default>\] \[--enable-review-gate\|--disable-review-gate\] \[--review-gate-model <model\|default>\] \[--review-gate-effort <effort\|default>\] \[--enable-sandbox\|--disable-sandbox\] \[--enable-web\|--disable-web\]'/);
  assert.match(setup, /allowed-tools:\s*Bash\(node:\*\)$/m);
  assert.doesNotMatch(setup, /npm install/);
  assert.match(setup, /`agy install`/);
  assert.match(setup, /GEMINI_COMPANION_AGY_PATH/);
  assert.match(setup, /types `\/login`/);
  assert.match(setup, /gemini-companion\.mjs" setup --json --skip-check-on-change \$ARGUMENTS/);
  assert.match(setup, /Do not try to complete the login yourself/);
  assert.match(readme, /\/gemini:setup --enable-review-gate/);
  assert.match(readme, /\/gemini:setup --disable-sandbox/);
  assert.match(readme, /`\/login`/);
});

test("prompt templates carry the placeholders the runtime fills in", () => {
  const review = read("prompts/review.md");
  const adversarial = read("prompts/adversarial-review.md");
  const stopGate = read("prompts/stop-review-gate.md");

  for (const template of [review, adversarial]) {
    assert.match(template, /\{\{REVIEW_INPUT\}\}/);
    assert.match(template, /\{\{TARGET_LABEL\}\}/);
    assert.match(template, /\{\{REVIEW_COLLECTION_GUIDANCE\}\}/);
    assert.match(template, /\{\{OUTPUT_SCHEMA\}\}/);
    assert.ok(template.indexOf("<repository_context>") < template.indexOf("<output_contract>"));
  }
  assert.match(adversarial, /\{\{USER_FOCUS\}\}/);
  assert.match(stopGate, /\{\{REPOSITORY_CONTEXT\}\}/);
  assert.match(stopGate, /\{\{CLAUDE_RESPONSE_BLOCK\}\}/);
  assert.match(stopGate, /Run a stop-gate review of the previous Claude turn\./);
});

test("plugin files no longer reference the Codex runtime", () => {
  const offenders = listFiles(PLUGIN_ROOT)
    .filter((file) => !["NOTICE", "CHANGELOG.md", "LICENSE"].includes(path.basename(file)))
    .filter((file) => /codex/i.test(fs.readFileSync(file, "utf8")));
  assert.deepEqual(offenders, []);
});
