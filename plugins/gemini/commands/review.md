---
description: Run a Gemini code review against local git state
argument-hint: '[<model>:<effort>|:<effort>] [--wait|--background] [--base <ref>] [--scope auto|working-tree|branch] [--model <agy-model|pro|flash|neon|hydrogen>] [--effort <low|medium|high|xhigh|max>]'
disable-model-invocation: true
allowed-tools: Read, Glob, Grep, Bash(node:*), Bash(git:*), AskUserQuestion
---

Run a Gemini review through the plugin's standard review prompt.
Gemini runs read-only: the plugin starts agy without `--dangerously-skip-permissions`, so headless agy denies file edits and shell commands for the run.

Raw slash-command arguments:
`$ARGUMENTS`

Core constraint:
- This command is review-only.
- Do not fix issues, apply patches, or suggest that you are about to make changes.
- Your only job is to run the review and return Gemini's output verbatim to the user.

Execution mode rules:
- If the raw arguments include `--wait`, do not ask. Run the review in the foreground.
- If the raw arguments include `--background`, do not ask. Run the review in a Claude background task.
- Otherwise, estimate the review size before asking:
  - For working-tree review, start with `git status --short --untracked-files=all`.
  - For working-tree review, also inspect both `git diff --shortstat --cached` and `git diff --shortstat`.
  - For base-branch review, use `git diff --shortstat <base>...HEAD`.
  - Treat untracked files or directories as reviewable work even when `git diff --shortstat` is empty.
  - Only conclude there is nothing to review when the relevant working-tree status is empty or the explicit branch diff is empty.
  - Recommend waiting only when the review is clearly tiny, roughly 1-2 files total and no sign of a broader directory-sized change.
  - In every other case, including unclear size, recommend background.
  - When in doubt, run the review instead of declaring that there is nothing to review.
- Then use `AskUserQuestion` exactly once with two options, putting the recommended option first and suffixing its label with `(Recommended)`:
  - `Wait for results`
  - `Run in background`

Argument handling:
- Preserve the user's arguments exactly.
- Do not strip `--wait` or `--background` yourself.
- Do not add extra review instructions or rewrite the user's intent.
- The companion script parses `--wait` and `--background`, but Claude Code's `Bash(..., run_in_background: true)` is what actually detaches the run.
- `/gemini:review` runs the standard review only. It does not support staged-only review, unstaged-only review, or extra focus text.
- A leading `<model>:<effort>` or `:<effort>`, such as `neon:high`, picks the model and is not focus text; the script parses it.
- If the user needs custom review instructions or more adversarial framing, they should use `/gemini:adversarial-review`.

Foreground flow:
- Run, passing `timeout: 600000` on the `Bash` call, because reviews often take several minutes and the default Bash timeout is 2 minutes:
```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/gemini-companion.mjs" review "$ARGUMENTS"
```
- Return the command stdout verbatim, exactly as-is.
- Do not paraphrase, summarize, or add commentary before or after it.
- Do not fix any issues mentioned in the review output.

Background flow:
- Launch the review with `Bash` in the background:
```typescript
Bash({
  command: `node "${CLAUDE_PLUGIN_ROOT}/scripts/gemini-companion.mjs" review "$ARGUMENTS"`,
  description: "Gemini review",
  run_in_background: true,
  timeout: 600000
})
```
- Do not read the background command's output or wait for completion in this turn.
- After launching the command, tell the user: "Gemini review started in the background. Check `/gemini:status` for progress."
- When Claude Code later tells you that the background command finished, present its stdout verbatim. That stdout is the review.

Job lifecycle rules (apply to both flows):
- The review runs in a detached worker process, and the command only follows it. A killed or timed-out `Bash` call does not lose the review.
- If the command output says the job is still running (the command stops following after 9 minutes), present that notice verbatim. It names the job id; the user continues with `/gemini:status <job-id> --wait` and reads the review with `/gemini:result <job-id>`.
- If the `Bash` call itself times out or is killed, do not run the review again. Tell the user it is probably still running and that `/gemini:status` shows it.
