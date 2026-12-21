---
description: Show the stored final output for a finished Gemini job in this repository, or wait for a running one
argument-hint: '[job-id] [--wait]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

Raw slash-command arguments:
`$ARGUMENTS`

Run, passing `timeout: 600000` on the `Bash` call, because `--wait` follows a running job for up to 9 minutes and the default Bash timeout is 2 minutes:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/gemini-companion.mjs" result '$ARGUMENTS'
```

Present the full command output to the user. Do not summarize or condense it. Preserve all details including:
- Job ID and status
- The complete result payload, including verdict, summary, findings, details, artifacts, and next steps
- File paths and line numbers exactly as reported
- Any error messages or parse errors
- Follow-up commands such as `/gemini:result <id> --wait`, `/gemini:status <id>`, and `/gemini:review`

If the output says the job is still running, present that notice verbatim. Do not run the command again in the same turn.
If the `Bash` call itself times out or is killed, tell the user the job is probably still running and that `/gemini:status` shows it.
