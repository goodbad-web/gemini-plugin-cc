---
description: Show active and recent Gemini jobs for this repository, including review-gate status
argument-hint: '[job-id] [--wait] [--timeout-ms <ms>] [--all]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

Raw slash-command arguments:
`$ARGUMENTS`

Run, passing `timeout: 600000` on the `Bash` call, because `--wait` waits for a job for up to 4 minutes and the default Bash timeout is 2 minutes:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/gemini-companion.mjs" status '$ARGUMENTS'
```

Decide how to present it by what the output is, not by the flags: `--wait` without a job ID shows the overview when no job is running.

If the output is the overview (`# Gemini Status`):
- Render the command output as a single Markdown table for the current and past runs in this session.
- Keep it compact. Do not include progress blocks or extra prose outside the table.
- Preserve the actionable fields from the command output, including job ID, kind, status, phase, elapsed or duration, summary, and follow-up commands.

If the output is JSON (the user passed `--json`), a single job (`# Gemini Job Status`), or an error:
- Present the full command output to the user.
- Do not summarize or condense it.

If the `Bash` call itself times out or is killed, for example with a `--timeout-ms` longer than 10 minutes, tell the user the job is probably still running and that `/gemini:status` shows it.
