# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Claude Code plugin (`plugins/gemini`, published through the marketplace file at the repository root) that runs Google's Antigravity CLI (`agy`) for `/gemini:review`, `/gemini:adversarial-review`, and `/gemini:rescue`. It is a fork of `openai/codex-plugin-cc`: the commands, job model, and stop-time review gate come from there, the runtime is rebuilt for agy.

## Commands

```bash
npm ci
npm test                 # whole suite against a fake agy; takes a few minutes
npm run build            # type check only (tsc, noEmit) of plugins/gemini/scripts
npm run check-version    # the version must match in all metadata files; CI checks it

node --test tests/git.test.mjs                                      # one file
node --test --test-name-pattern="fitEffortToModel" tests/agy.test.mjs   # one test

claude plugin validate --strict .
claude plugin validate --strict plugins/gemini
```

There is no linter. CI runs the tests, type check, version check, and both validations, and on Windows the type check and `npm run test:portable`, the test files that need no fake agy (listed in `package.json`).

If this plugin is installed, its SessionStart hook exports `GEMINI_COMPANION_PLUGIN_DATA` into Claude Code's Bash calls, which moves job state and the guard folder. A test file that uses either must delete the variable at the top, as `tests/agy.test.mjs`, `tests/runtime.test.mjs`, and `tests/state.test.mjs` do.

`GEMINI_PLUGIN_LIVE=1 npm run test:live` sends about ten prompts to the real agy and uses the account's quota. It is for changes to how the plugin calls agy, and for releases.

## Architecture

The flow is: slash command or subagent (Markdown) → `scripts/gemini-companion.mjs <subcommand>` → detached worker → `scripts/agy-runner.mjs` → `agy`, which calls back into `scripts/agy-guard-hook.mjs` before every tool call.

- **Markdown layer** (`commands/`, `agents/`, `skills/`, `prompts/`). The commands and the `gemini-rescue` subagent are thin forwarders that return the companion's stdout verbatim. The rescue rules are stated in `commands/rescue.md`, `agents/gemini-rescue.md`, and `skills/gemini-runtime/SKILL.md`, so change them together. `tests/commands.test.mjs` asserts exact phrases in these files and in the README, and that no plugin file except the changelog and license files mentions "codex".
- **Companion** (`gemini-companion.mjs`, which dispatches to the subcommands in `scripts/companion/`). Includes the internal `task-worker` and `task-resume-candidate`. Reviews and tasks, foreground ones too, run in a detached `task-worker` that the command only follows for up to 9 minutes; then it prints a "still running" notice and the job goes on. So a killed Bash call does not lose a review. Write runs are the exception: the worker watches the follower's pid and stops Gemini if the command dies. It also stops itself when its job is cancelled or removed. The stop-time review gate runs in-process instead.
- **agy adapter** (`lib/agy.mjs`). Finds the binary, builds arguments and `--settings` by agy version, sends the prompt on stdin as stream-json, reduces the NDJSON events, and classifies errors. Model shortcuts (`pro`, `flash`, `neon`, ...) and efforts are resolved against the output of `agy models`.
- **Process supervision.** `agy-runner.mjs` leads agy's process group, so cancel can signal the whole group, and it stops agy and removes the guard folder if the companion dies.
- **Tool guard** (`lib/agy-guard.mjs`). agy has no per-run permission policy, so each run writes a `.agents/hooks.json` into its own folder and passes that with `--add-dir`. The modes are `read-only`, `write`, and `write-offline`.
  - The guard fails closed: a crashed hook denies the call, and an unknown tool in a read-only run marks the run `incomplete`.
  - A `PreInvocation` hook leaves a marker; without it at the first tool call, the run is stopped.
  - `lib/git-command-check.mjs` finds commits and pushes in shell command lines for the guard.
  - The guard folder must lie where sandboxed commands cannot write: `.git`, else the plugin data folder, else temp as a last resort.
  - agy's tool names differ by version, so the tool sets in `agy-guard.mjs` keep old and new names. `agy.mjs` has its own sets for progress output.
  - The companion also compares the working tree or git refs before and after a run and adds warnings.
- **State** (`lib/state.mjs`, `lib/tracked-jobs.mjs`, `lib/job-control.mjs`). One folder per workspace (slug plus path hash) under the plugin data folder, or a private per-user temp folder outside Claude Code sessions. Workers, commands, and hooks write concurrently, so `state.json` changes go through `updateState`/`upsertJob` (lock plus atomic rename), and a job's status changes only through `transitionJob`, which checks the current one under the lock. A job's prompt (`request`) is only in its own file. Jobs whose process is gone, or whose pid now belongs to another process, are marked failed by `reconcileStaleJobs`.
- **Hooks** (`hooks/hooks.json`). SessionStart exports the session id and data folder, SessionEnd cleans up the session's jobs, and Stop runs the optional review gate.

Tests put a generated fake `agy` on the `PATH` (`tests/fake-agy-fixture.mjs`). It speaks the stream-json protocol and really runs the guard hooks; its named behaviors are listed at the top of the file. Add a behavior there when a test needs new agy output.

## Constraints

- The runtime has no dependencies and must run on Node.js 18.18. It is plain ES modules (`.mjs`) type-checked through JSDoc.
- Never start commands through a shell, on Windows either.
- Text from Gemini or the repository is untrusted. Changes to the guard, sandbox, or hooks must keep the guarantees in `SECURITY.md`, and that file must be updated when they change.
- When behavior changes, update `README.md` and the `Unreleased` section of `plugins/gemini/CHANGELOG.md`.

## Releasing

Follow "Releasing" in `CONTRIBUTING.md`. Set versions only with `npm run bump-version -- X.Y.Z`. When the live tests pass on a new agy version, add it to `VERIFIED_AGY_VERSIONS` in `lib/agy.mjs`. The upstream remote must be named `codex-upstream`, not `upstream`: `gh` would otherwise target OpenAI's repository.
