---
name: gemini-result-handling
description: Internal guidance for presenting Gemini helper output back to the user
user-invocable: false
---

# Gemini Result Handling

When the helper returns Gemini output:
- Preserve the helper's verdict, summary, findings, and next steps structure.
- For review output, present findings first and keep them ordered by severity.
- Use the file paths and line numbers exactly as the helper reports them.
- Preserve evidence boundaries. If Gemini marked something as an inference, uncertainty, or follow-up question, keep that distinction.
- Preserve output sections when the prompt asked for them, such as observed facts, inferences, open questions, touched files, or next steps.
- If there are no findings, say that explicitly and keep the residual-risk note brief.
- If Gemini made edits, say so explicitly and list the touched files when the helper provides them. Gemini does not commit; the changes stay in the working tree for Claude Code and the user to review.
- For `gemini:gemini-rescue`, do not turn a failed or incomplete Gemini run into a Claude-side implementation attempt. Report the failure and stop.
- For `gemini:gemini-rescue`, if Gemini was never successfully invoked, do not generate a substitute answer at all.
- After presenting review findings, do not make code changes or fix issues in the same turn. Ask the user which issues, if any, they want fixed before you edit a file, even when a fix looks obvious.
- If the helper reports an `incomplete` verdict or starts with an incomplete-run warning, say that first. Do not present the run as an approval or as having no issues.
- If the helper reports malformed output or a failed Gemini run, include the most actionable error lines and stop there instead of guessing.
- If the helper reports that setup or sign-in is required, direct the user to `/gemini:setup`. Signing in to agy happens in the user's own terminal (`agy`, then `/login`); do not improvise alternate auth flows.
