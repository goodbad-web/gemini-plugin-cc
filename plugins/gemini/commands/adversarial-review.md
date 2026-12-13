---
description: Run a Gemini review that challenges the implementation approach and design choices
argument-hint: '[<model>:<effort>|:<effort>] [--wait|--background] [--base <ref>] [--scope auto|working-tree|branch] [--model <agy-model|pro|flash|neon|hydrogen>] [--effort <low|medium|high|xhigh|max>] [focus ...]'
disable-model-invocation: true
allowed-tools: Read, Glob, Grep, Bash(node:*), Bash(git:*), AskUserQuestion
---

Run an adversarial Gemini review through the shared plugin runtime.
Gemini runs read-only: the plugin starts agy without `--dangerously-skip-permissions`, so headless agy denies file edits and shell commands for the run.
Position it as a challenge review that questions the chosen implementation, design choices, tradeoffs, and assumptions.
It is not just a stricter pass over implementation defects.

Raw slash-command arguments:
`$ARGUMENTS`

Core constraint:
- This command is review-only.
- Do not fix issues, apply patches, or suggest that you are about to make changes.
- Your only job is to run the review and return Gemini's output verbatim to the user.
- Keep the framing focused on whether the current approach is the right one, what assumptions it depends on, and where the design could fail under real-world conditions.

Execution mode rules:
- If the raw arguments include `--wait`, do not ask. Run in the foreground.
- If the raw arguments include `--background`, do not ask. Run in a Claude background task.
- Otherwise, estimate the review size before asking:
  - For working-tree review, start with `git status --short --untracked-files=all`.
  - For working-tree review, also inspect both `git diff --shortstat --cached` and `git diff --shortstat`.
  - For base-branch review, use `git diff --shortstat <base>...HEAD`.
  - Treat untracked files or directories as reviewable work for auto or working-tree review even when `git diff --shortstat` is empty.
  - Only conclude there is nothing to review when the relevant scope is actually empty.
  - Recommend waiting only when the scoped review is clearly tiny, roughly 1-2 files total and no sign of a broader directory-sized change.
  - In every other case, including unclear size, recommend background.
  - When in doubt, run the review instead of declaring that there is nothing to review.
- Then use `AskUserQuestion` exactly once with two options, putting the recommended option first and suffixing its label with `(Recommended)`:
  - `Wait for results`
  - `Run in background`

Argument handling:
- Preserve the user's arguments exactly.
- Do not strip `--wait` or `--background` yourself.
- Do not weaken the adversarial framing or rewrite the user's focus text.
- The companion script parses `--wait` and `--background`, but Claude Code's `Bash(..., run_in_background: true)` is what actually detaches the run.
- `/gemini:adversarial-review` uses the same review target selection as `/gemini:review`.
- It supports working-tree review, branch review, and `--base <ref>`.
- It does not support `--scope staged` or `--scope unstaged`.
- Unlike `/gemini:review`, it can still take extra focus text after the flags. A leading `<model>:<effort>` or `:<effort>`, such as `neon:high`, picks the model and is not focus text; the script parses it.

Foreground flow:
- Run, passing `timeout: 600000` on the `Bash` call, because reviews often take several minutes and the default Bash timeout is 2 minutes:
```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/gemini-companion.mjs" adversarial-review "$ARGUMENTS"
```
- Return the command stdout verbatim, exactly as-is.
- Do not paraphrase, summarize, or add commentary before or after it.
- Do not fix any issues mentioned in the review output.

Background flow:
- Launch the review with `Bash` in the background:
```typescript
Bash({
  command: `node "${CLAUDE_PLUGIN_ROOT}/scripts/gemini-companion.mjs" adversarial-review "$ARGUMENTS"`,
  description: "Gemini adversarial review",
  run_in_background: true,
  timeout: 600000
})
```
- Do not read the background command's output or wait for completion in this turn.
- After launching the command, tell the user: "Gemini adversarial review started in the background. Check `/gemini:status` for progress."
- When Claude Code later tells you that the background command finished, present its stdout verbatim. That stdout is the review.

Job lifecycle rules (apply to both flows):
- The review runs in a detached worker process, and the command only follows it. A killed or timed-out `Bash` call does not lose the review.
- If the command output says the job is still running (the command stops following after 9 minutes), present that notice verbatim. It names the job id; the user continues with `/gemini:status <job-id> --wait` and reads the review with `/gemini:result <job-id>`.
- If the `Bash` call itself times out or is killed, do not run the review again. Tell the user it is probably still running and that `/gemini:status` shows it.
