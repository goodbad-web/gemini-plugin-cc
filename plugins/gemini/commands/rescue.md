---
description: Delegate investigation, an explicit fix request, or follow-up rescue work to the Gemini rescue subagent
argument-hint: "[<model>:<effort>|:<effort>] [--background|--wait] [--resume|--fresh] [--model <agy-model|pro|flash|neon|hydrogen>] [--effort <low|medium|high|xhigh|max>] [what Gemini should investigate, solve, or continue]"
allowed-tools: Bash(node:*), AskUserQuestion, Agent
---

Invoke the `gemini:gemini-rescue` subagent via the `Agent` tool (`subagent_type: "gemini:gemini-rescue"`), forwarding the raw user request as the prompt.
`/gemini:rescue` is write-capable by default: add `--write` to the forwarded request unless the user asked for read-only work, or only for a review, diagnosis, or research.
`gemini:gemini-rescue` is a subagent, not a skill: do not call `Skill(gemini:gemini-rescue)` (no such skill) or `Skill(gemini:rescue)` (that re-enters this command and hangs the session). The command runs inline so the `Agent` tool stays in scope; forked general-purpose subagents do not expose it.
The final user-visible response must be Gemini's output verbatim.

Raw user request:
$ARGUMENTS

Execution mode:

- If the request includes `--background`, run the `gemini:gemini-rescue` subagent in the background.
- If the request includes `--wait`, run the `gemini:gemini-rescue` subagent in the foreground.
- If neither flag is present, default to foreground.
- `--background` and `--wait` are execution flags for Claude Code. Do not forward them to `task`, and do not treat them as part of the natural-language task text.
- `--model` and `--effort` are runtime-selection flags. Preserve them for the forwarded `task` call, but do not treat them as part of the natural-language task text.
- If the first word after any flags is `<model>:<effort>` or `:<effort>`, such as `neon:high` or `:low`, it picks the model the same way. Keep it in the forwarded request, before the task text. It is not part of the task text.
- If the request includes `--resume`, do not ask whether to continue. The user already chose.
- If the request includes `--fresh`, do not ask whether to continue. The user already chose.
- Otherwise, before starting Gemini, check for a resumable rescue session from this Claude session by running:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/gemini-companion.mjs" task-resume-candidate --json
```

- If that helper reports `available: true`, use `AskUserQuestion` exactly once to ask whether to continue the current Gemini session or start a new one.
- The two choices must be:
  - `Continue current Gemini session`
  - `Start a new Gemini session`
- If the user is clearly giving a follow-up instruction such as "continue", "keep going", "resume", "apply the top fix", or "dig deeper", put `Continue current Gemini session (Recommended)` first.
- Otherwise put `Start a new Gemini session (Recommended)` first.
- If the user chooses continue, add `--resume` before routing to the subagent.
- If the user chooses a new session, add `--fresh` before routing to the subagent.
- If the helper reports `available: false`, do not ask. Route normally.

Operating rules:

- The subagent is a thin forwarder only. It should use one foreground `Bash` call (with `timeout: 600000`) to invoke `node "${CLAUDE_PLUGIN_ROOT}/scripts/gemini-companion.mjs" task ...` and return that command's stdout as-is.
- Return the Gemini companion stdout verbatim to the user.
- The Gemini run executes in a detached worker, so a timed-out `Bash` call does not lose it. If the output says the task is still running, present that notice verbatim: it names the job id and the `/gemini:status <job-id> --wait`, `/gemini:result <job-id>`, and `/gemini:cancel <job-id>` commands. Do not start a second Gemini run for the same request.
- If the subagent returns nothing because its `Bash` call was killed, tell the user that `/gemini:status` shows whether the task is still running. A write run stops when its command is killed, so Gemini does not keep editing unseen; a read-only run keeps going and keeps its result.
- Do not paraphrase, summarize, rewrite, or add commentary before or after it.
- Do not ask the subagent to inspect files, monitor progress, poll `/gemini:status`, fetch `/gemini:result`, call `/gemini:cancel`, summarize output, or do follow-up work of its own.
- Leave the model unset unless the user explicitly asks for one: the plugin then uses the default saved with `/gemini:setup --default-model`, or agy's own. The plugin resolves `pro` to Gemini 4 Neon (or the newest Pro model) and `flash` to Gemini 4 Hydrogen (or the newest Flash model) from `agy models`, and `neon`, `hydrogen`, `carbon`, and `argon` to that Gemini 4 model; any other value is passed to agy unchanged.
- Leave `--effort` unset unless the user explicitly asks for a specific reasoning effort.
- Leave `--resume` and `--fresh` in the forwarded request. The subagent handles that routing when it builds the `task` command.
- If the helper reports that Gemini is missing or not signed in, stop and tell the user to run `/gemini:setup`.
- If the user did not supply a request, ask what Gemini should investigate or fix.
