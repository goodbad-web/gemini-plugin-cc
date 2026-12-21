# Gemini plugin for Claude Code

[![CI](https://github.com/azixxxxx/gemini-plugin-cc/actions/workflows/ci.yml/badge.svg)](https://github.com/azixxxxx/gemini-plugin-cc/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/azixxxxx/gemini-plugin-cc?sort=semver)](https://github.com/azixxxxx/gemini-plugin-cc/releases)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Claude Code plugin](https://img.shields.io/badge/Claude%20Code-plugin-d97757.svg)](https://code.claude.com/docs/en/plugins)

**Use Google Gemini inside Claude Code.** This plugin adds `/gemini:review`, `/gemini:adversarial-review`, and `/gemini:rescue` to [Claude Code](https://code.claude.com/docs/en/overview), so Claude can get a second-opinion code review from Gemini, or hand Gemini a bug to investigate or fix, while you keep working. Gemini runs through Google's [Antigravity CLI](https://antigravity.google/download) (`agy`), which works with personal Google accounts.

It is a fork of [**openai/codex-plugin-cc**](https://github.com/openai/codex-plugin-cc), OpenAI's official plugin for using Codex from Claude Code. The commands, the background job model, and the stop-time review gate come from OpenAI's plugin; the runtime underneath is rebuilt for Gemini.

> [!NOTE]
> This is an unofficial community project. It is not affiliated with or endorsed by Google, Anthropic, or OpenAI. Product names are trademarks of their owners.

## Features

| Command | What it does |
| --- | --- |
| `/gemini:review` | Read-only Gemini code review of your uncommitted changes or your branch, with findings ordered by severity |
| `/gemini:adversarial-review` | Steerable review that challenges the design, the assumptions, and the failure modes of a change |
| `/gemini:rescue` | Hands an investigation or a fix to Gemini through the `gemini:gemini-rescue` subagent |
| `/gemini:status`, `/gemini:result`, `/gemini:cancel` | Track, read, and stop background Gemini jobs |
| `/gemini:setup` | Checks agy, the sign-in, the sandbox, and the tool guard, and toggles the optional review gate |

Why use it:

- **A second opinion from another model family**, without leaving Claude Code or copying diffs around.
- **Enforced read-only reviews.** A per-run tool guard limits reviews to reading files in your repository; it is not just an instruction in the prompt.
- **Safe delegation.** Gemini can edit files in your working tree, but the guard blocks git commands that commit, merge, rebase, or push, and file-tool edits outside the repository.
- **Background jobs** with status, results, cancel, and resume, the same workflow as OpenAI's Codex plugin.
- **An optional review gate** that has Gemini review Claude's last turn before Claude Code stops.

## Quick start

1. Install the Antigravity CLI. Google's [Gemini desktop app](https://gemini.google/desktop/) bundles it (on macOS at `/Applications/Gemini.app/Contents/Helpers/agy`), or install it on its own from [antigravity.google/download](https://antigravity.google/download).
2. Sign in once: run `agy` in a terminal, type `/login`, finish the sign-in in the browser, and quit with Ctrl+C twice.
3. In Claude Code, add the marketplace, install the plugin, and check the setup:

```bash
/plugin marketplace add azixxxxx/gemini-plugin-cc
/plugin install gemini@gemini-cc
/reload-plugins
/gemini:setup
```

4. Ask Gemini for a review of your current changes:

```bash
/gemini:review
```

## Requirements

- **The Antigravity CLI `agy`.** The plugin looks for it on your `PATH`, in the Gemini app bundle, and in `~/.local/bin`, where the standalone installer puts it. Set `GEMINI_COMPANION_AGY_PATH` to use another binary. Tested with agy 1.3.5, 1.5.30, and 1.6.1.
- **An agy sign-in** with a Google account that can use Antigravity. Usage counts against the quota of that account.
- **Node.js 18.18 or later.** CI runs the tests on Node.js 18.18, 20, 22, 24, and 26.
- macOS is the tested platform. The test suite also runs on Linux in CI, but real agy runs on Linux are not verified yet. Windows is untested, and the plugin's tool guard is off there.

## Install

The Quick start covers the usual install. To work from a local clone instead, pass its path: `/plugin marketplace add /path/to/gemini-plugin-cc`.

`/gemini:setup` checks Node.js, the agy version and the flags the plugin needs, and whether Gemini answers, by sending one tiny read-only prompt. A call that only changes a setting, such as `/gemini:setup --enable-web`, skips that prompt and shows the sign-in as not checked.

If agy is installed but not signed in, open a terminal, run `agy`, type `/login`, finish the sign-in in the browser, and quit with Ctrl+C twice. Signing in needs an interactive terminal, so do it outside Claude Code. If Antigravity rejects the account or its location, sign in with another account or from a location where Antigravity is available.

After install, you should see:

- the slash commands listed above
- the `gemini:gemini-rescue` subagent in `/agents`

One simple first run is:

```bash
/gemini:review
/gemini:status
/gemini:result
```

## Usage

### `/gemini:review`

Runs a read-only Gemini review of your current work and returns a verdict with findings ordered by severity.

Use it when you want:

- a review of your current uncommitted changes
- a review of your branch compared to a base branch like `main`

Use `--base <ref>` for branch review, and start with `<model>:<effort>`, such as `neon:high`, to [pick a model and effort](#choosing-a-model). The review runs in the background without asking, and Claude shows it when it finishes; `--wait` runs it in the foreground instead. It is not steerable and does not take custom focus text: a review with focus text stops and prints the matching [`/gemini:adversarial-review`](#geminiadversarial-review) command, including your model, target, and `--wait`, ready to run. Use that command when you want to challenge a specific decision or risk area.

Examples:

```bash
/gemini:review
/gemini:review --base main
/gemini:review --wait
/gemini:review flash:high
```

This command is read-only. While it runs you can use [`/gemini:status`](#geministatus) to check on the progress and [`/gemini:cancel`](#geminicancel) to cancel it.

### `/gemini:adversarial-review`

Runs a **steerable** review that questions the chosen implementation and design.

It can be used to pressure-test assumptions, tradeoffs, failure modes, and whether a different approach would have been safer or simpler.

It uses the same review target selection as `/gemini:review`, including `--base <ref>` for branch review. Like `/gemini:review`, it runs in the background unless you pass `--wait`, and it takes a [model choice](#choosing-a-model). Unlike `/gemini:review`, it takes extra focus text after the flags.

Examples:

```bash
/gemini:adversarial-review
/gemini:adversarial-review --base main challenge whether this was the right caching and retry design
/gemini:adversarial-review look for race conditions and question the chosen approach
```

This command is read-only. It does not fix code.

### `/gemini:rescue`

Hands a task to Gemini through the `gemini:gemini-rescue` subagent.

Use it when you want Gemini to:

- investigate a bug
- try a fix
- continue a previous Gemini task
- take a second pass with a different model

Rescue runs are write-capable by default. Gemini edits files in your working tree and does not commit or push; Claude Code and you review the result. The output ends with the files git saw change during the run, so you do not have to rely on Gemini's own account of its edits.

Claude Code can also hand work to the `gemini:gemini-rescue` subagent on its own, for a second opinion when it is stuck. Such delegation runs read-only: Gemini only gets write access when you asked for changes, for example through `/gemini:rescue`.

It supports `--background`, `--wait`, `--resume`, `--fresh`, and a [model choice](#choosing-a-model). If you omit `--resume` and `--fresh`, the plugin decides without asking: it continues this session's latest rescue conversation when your request reads as a follow-up, such as "continue" or "apply the top fix", and starts a new conversation otherwise.

Examples:

```bash
/gemini:rescue investigate why the tests started failing
/gemini:rescue fix the failing test with the smallest safe patch
/gemini:rescue --resume apply the top fix from the last run
/gemini:rescue flash:low investigate the flaky integration test
/gemini:rescue --background investigate the regression
```

You can also just ask for a task to be delegated to Gemini:

```text
Ask Gemini to redesign the database connection to be more resilient.
```

**Notes:**

- Without a [model choice](#choosing-a-model) or a saved default, agy uses its own default model. `--model pro` picks Gemini 4 Neon, then Carbon or Argon, then the newest older Pro model that `agy models` lists for your account; `--model flash` picks Gemini Helium, then Gemini 4 Hydrogen, then the newest older Flash model. `--model neon`, `helium`, `hydrogen`, `carbon`, and `argon` pick that model. Any other name goes to agy unchanged. Your account may not offer every model.
- `--effort` accepts `low`, `medium`, `high`, `xhigh`, and `max`, but each model supports only some of them: Gemini 4 Neon goes up to `xhigh`, Gemini 3.8 Flash accepts `low`, `medium`, and `high`, and the Claude models agy offers accept no `--effort` at all. When `agy models` lists the efforts of the model you picked, the plugin uses the nearest one it offers, at or below the one you asked for, and says so in the output. A model name that already ends in an effort, such as `gemini-3.8-flash-low`, cannot be combined with `--effort`.
- A follow-up rescue request, or `--resume`, continues this session's latest rescue conversation in the repository.

### `/gemini:status`

Shows running and recent Gemini jobs for the current repository. Reviews of the [review gate](#geminisetup) are listed as `review-gate`; `--resume`, `/gemini:result`, and `--wait` without a job id skip them. A job whose process died without finishing, for example after a restart, is marked as failed instead of staying "running".

`--wait` waits for a job to finish, for up to 4 minutes, and then shows it. Without a job id it waits for the only job running in the session; when several run, it lists them so you can pick one.

Examples:

```bash
/gemini:status
/gemini:status task-abc123
/gemini:status --wait
```

### `/gemini:result`

Shows the final stored Gemini output for a finished job, with the agy conversation ID and an `agy --conversation <id>` command. Run that command from the repository root to continue the conversation directly in agy. For a job that is still running it says so; `/gemini:result <id> --wait` waits for the job, for up to 9 minutes, and then shows its result. Without an id, `--wait` waits for the only job running in the session, lists the running jobs when several run, and shows the latest finished job when none runs.

Review and task output ends with the tool calls the plugin's guard blocked, if any, and the run's token usage, for example `Usage: 45,251 tokens (43,680 input, 1,571 output)`. agy counts usage against your account's quota for the model's group: all Gemini models share one weekly limit and one 5-hour limit, and Claude and GPT models share another. Run `agy usage` to see what is left.

When a run hits a limit, the plugin asks `agy usage` which group ran out and when it resets, and says so in the failure message. Until that time, reviews, tasks, and the review gate with a model from that group fail at once with a `quota` failure that says `Gemini was not started`, instead of starting agy. Without `agy usage` (agy before 1.6), the plugin takes the reset time from agy's `Resets in ...` and blocks only the model that failed. A successful run with a model from the group, or `/gemini:setup`, which always asks agy, ends the block early, for example after you upgrade the plan.

If the guard itself failed, for example because it crashed or agy renamed a tool, the verdict reads `incomplete`, the review exits with 1, and its job is marked failed. Do not read such a review as an approval. Tasks print a warning before their answer instead. With `--json`, check the `incomplete` field: it holds the reason, or `null`, while `result.verdict` keeps Gemini's own answer.

Scripts that run `review --json` or `adversarial-review --json` can branch on the `failure` field. It is `null` when the review completed, whatever its verdict. Otherwise it holds `kind` and `message`, and the command exits with 1. `kind` names the cause: `quota` (usage limit or billing), `capacity` (model overloaded), `authentication` (sign-in missing or expired), `timeout`, `model`, `incomplete` (the guard failed, as above), `agy-unavailable` (agy missing or too old), `models-unavailable` (agy listed no models for a shortcut such as `neon`), `cancelled`, `killed` (a signal other than a stop request ended agy), `error` (the run failed before Gemini answered, for example in a repository with its own `.agents/hooks.json`), or another value for rarer errors. When the run could not start, the output is only `{ "failure": { ... } }`. Argument errors, such as two models, still go only to stderr. A review that outlives the command's wait prints `stillRunning: true` and a `jobId` instead, with no `failure`: read it with `result <job-id> --wait --json`, whose `storedJob.result` is the review payload. A review whose answer was not valid JSON has no `failure` either, but `result` is `null` and `parseError` says why.

Examples:

```bash
/gemini:result
/gemini:result task-abc123
/gemini:result task-abc123 --wait
```

### `/gemini:cancel`

Cancels an active Gemini job and stops its agy process group. This includes a job that a foreground command handed back after its wait ran out (see [Long runs](#long-runs)). Without a job id it cancels the session's only running job; when several run, it lists their ids and summaries instead of guessing.

Examples:

```bash
/gemini:cancel
/gemini:cancel task-abc123
```

### `/gemini:setup`

Checks whether agy is installed, recent enough, and signed in, and reports the sandbox, the tool guard, the models your account can use, and the review gate.

`--default-model` saves the [model and effort](#choosing-a-model) for runs that name none, in every repository.

It also manages three per-repository switches:

```bash
/gemini:setup --enable-review-gate
/gemini:setup --disable-review-gate
/gemini:setup --enable-sandbox
/gemini:setup --disable-sandbox
/gemini:setup --enable-web
/gemini:setup --disable-web
```

`--disable-web` turns off web, browser, and MCP tools for write-capable runs in the repository, and network access for sandboxed shell commands on agy 1.5.22 and later; read-only runs never have them.

When the review gate is enabled, the plugin uses a `Stop` hook to run a Gemini review of Claude's last turn against the current working tree and the commits made since the last stop it let through. If that review finds issues, the stop is blocked so Claude can address them first. To keep the gate from trapping a session:

- Claude receives the findings framed as another model's review to verify, not as instructions, because Gemini reads the repository and text in it can try to steer it.
- After three blocks in a row in one session, the next stop goes through with a message that repeats the last finding.
- If the review cannot run, for example because the sign-in expired, the quota is used up, or the review took longer than 13 minutes, the stop goes through with a message that says why.

The gate can use its own model and effort. A cheaper model or a lower effort uses less of the quota:

```bash
/gemini:setup --review-gate-model flash:low
/gemini:setup --review-gate-model default --review-gate-effort default
```

Without its own model, the gate uses your saved default model. These settings apply to the whole repository, including its git worktrees, such as the ones Claude Code creates for desktop sessions.

> [!WARNING]
> The review gate runs a Gemini review at the end of every Claude turn, so it uses quota quickly. Only enable it when you plan to actively monitor the session.

### Choosing a model

Save the model and effort you normally use once. They apply to reviews, rescues, and the review gate in every repository:

```bash
/gemini:setup --default-model neon:high
/gemini:setup --default-model default
```

The second line goes back to agy's own default.

To use something else for one run, put it first:

```bash
/gemini:review hydrogen:low
/gemini:review :xhigh
/gemini:rescue flash:low investigate the flaky integration test
```

- `:xhigh` changes only the effort and keeps the default model.
- The word must come first and contain a colon, so a task such as "flash the firmware" stays text. To name a model without an effort, use `--model neon`.
- The model is a shortcut (`pro`, `flash`, `neon`, `helium`, `hydrogen`, `carbon`, `argon`) or a name that starts with `gemini-` or `claude-`. For any other name, use `--model <name>:<effort>`. `--model` and `--effort` also work separately.
- A run that names a model does not use the saved effort, because models differ in the efforts they accept.

## Typical Flows

### Review Before Shipping

```bash
/gemini:review
```

### Hand A Problem To Gemini

```bash
/gemini:rescue investigate why the build is failing in CI
```

### Start Something Long-Running

```bash
/gemini:adversarial-review
/gemini:rescue --background investigate the flaky test
```

Then check in with:

```bash
/gemini:status
/gemini:result
```

## How Gemini Runs

Every job is one headless agy process: `agy --input-format stream-json --output-format stream-json`. The prompt goes to stdin as a stream-json message, and the plugin parses the event stream for progress, the conversation ID, tool calls, and the final answer. Reviews pass the plugin's review schema with `--json-schema`, so agy returns the review as structured output.

```mermaid
flowchart LR
  CC["Claude Code"] -->|"/gemini:review, /gemini:rescue"| CO["gemini-companion.mjs"]
  CO -->|"prompt as stream-json on stdin"| AGY["agy (Antigravity CLI)"]
  AGY -->|"before every tool call"| G["plugin tool guard"]
  AGY <-->|"model calls"| GM["Gemini"]
  CO --> JS["job store: status, result, cancel"]
```

agy runs in its own process group led by a small runner, [`scripts/agy-runner.mjs`](plugins/gemini/scripts/agy-runner.mjs). `/gemini:cancel` stops the whole group and escalates to `SIGKILL` if agy ignores `SIGTERM`. The runner also stops agy on its own when the job that started it dies, for example when Claude Code kills a Bash task, so a write-capable run never keeps editing unsupervised.

### Tool guard

agy has no per-run permission policy, but it runs `PreToolUse` hooks from a `.agents/hooks.json` in each workspace folder, before its own permission checks. For every run the plugin writes such a file into a folder of its own, passes that folder to agy with `--add-dir`, and removes it when the run ends. The hook calls [`scripts/agy-guard-hook.mjs`](plugins/gemini/scripts/agy-guard-hook.mjs), which denies a tool call with a reason or leaves it to agy. Gemini sees the reason and continues.

- **Read-only runs** may only view files inside the repository. Everything else is denied: file edits, shell commands, web and browser tools, MCP tools, subagents, and reading outside the repository.
- **Write-capable runs** may not run git commands that commit, merge, rebase, or push (`commit`, `commit-tree`, `merge`, `cherry-pick`, `revert`, `rebase`, `am`, `pull`, `update-ref`, `filter-branch`, `push`, `send-pack`, `subtree push`, `svn dcommit`, and similar) or define git aliases, use file tools to edit files outside the repository and the temp folders, inside `.git`, or in Claude Code's hook and MCP settings (`.claude/settings.json`, `.claude/settings.local.json`, `.mcp.json`), take commands out of agy's sandbox when it is on, use tools the guard does not know, or start subagents or scheduled work, which report back only after a headless run has ended.

The guard also covers subagents' tool calls, and it lets agy read and write its own notes for the current conversation under `~/.gemini/antigravity-cli/brain`.

Because agy runs the hooks of every workspace folder, it also runs a `.agents/hooks.json` in the repository itself, outside the guard and outside its sandbox. The plugin therefore does not start Gemini in a repository that has one, unless you set `GEMINI_COMPANION_ALLOW_WORKSPACE_HOOKS=1` for hooks you wrote yourself. Write-capable runs cannot edit that file with the file tools, and the plugin stops a run when the file appears or changes while it runs.

After a write-capable run, the output also names changed files that other tools run or load on their own, outside agy's sandbox, such as `.claude/`, `CLAUDE.md`, `.vscode/`, CI workflows, git hook managers, `package.json`, and `Makefile`, so you can read them before Claude Code, npm, or your editor runs them.

The commit and push check parses the command line as the shell does, including quotes, backslashes, redirections, command substitutions, `xargs git`, and commands wrapped in `sh -c`, but not aliases that already exist, scripts, or commands built at run time, so it is a guardrail, not a security boundary. If the guard script fails, the hook denies the call. After every write-capable run the plugin also compares HEAD and all git refs with their state before the run and warns when commits, checkouts, or remote-tracking refs changed, which catches commits made through an alias or a script.

The guard depends on agy loading it, so the plugin checks that on every run. agy runs the guard's `PreInvocation` hook before each model call, and the hook leaves a marker. If the marker is missing when Gemini's first tool call arrives, agy did not load the guard, and the plugin stops the run with an error. `/gemini:setup` checks the same marker during its sign-in check and reports the guard as `on (verified)` or `NOT LOADED by agy`.

The guard also relies on agy behavior that is not documented, such as hook discovery through `--add-dir`. `/gemini:setup` warns when the installed agy is not one of the versions the plugin was verified with.

The guard folder goes where sandboxed shell commands cannot write: the repository's `.git` folder, the main repository's git folder for a linked worktree, or else the plugin's data folder. Only when none of them is available does it go into the system temp folder. File-tool edits of a guard folder and commands that name one are denied, and the plugin stops a run when its guard's hooks file changes. agy sorts workspace folders by path and treats the first one as the current folder; when the guard folder sorts before the repository, the prompt names the repository root. If the companion is killed, the runner removes the guard folder; a folder left behind anyway, for example after a crash, is removed by a later run after a day. On Windows the guard is off.

### Read-only runs

Reviews, the stop-gate review, and rescue runs without `--write` start agy without `--dangerously-skip-permissions`. Headless agy then refuses file edits and shell commands by itself, but it ends the run without an answer when Gemini tries one, and it allows web tools. The tool guard turns those attempts into denials Gemini can recover from and blocks the web.

agy gives the model no tool to list folders or search file contents; it does that with shell commands. Read-only Gemini can therefore only open files it knows about, so the plugin puts the repository's file list (tracked and untracked files that git does not ignore, up to 32 KB, starting with the folders of changed files when the list does not fit) into every read-only prompt. Without it, Gemini guesses file names: in one test the same read-only task took 384 seconds without the list and 35 seconds with it.

Because read-only Gemini cannot run git, the plugin also puts the diff and the content of untracked files into review prompts. They share a budget of 1 MB. A diff over budget is cut at a file boundary, and the omitted files are listed so Gemini can read them with `read_file` or `view_file`. External diff drivers and `textconv` filters are disabled while the plugin collects the diff.

The plugin also compares the git state before and after a read-only run and warns when files changed while it ran.

### Write-capable runs

Rescue runs with `--write` (the default for `/gemini:rescue`) can edit files and run commands without prompts. The tool guard applies, and the prompt tells Gemini to leave its changes uncommitted. When agy exits, the plugin stops what it left running, such as a development server that Gemini started in the background.

With the sandbox on and agy 1.5.22 or later, the plugin passes session settings that approve commands only inside the sandbox (`"toolPermission": "proceed-in-sandbox"`). With the sandbox off, or on an older agy, it passes `--dangerously-skip-permissions`. On agy 1.5.30 that flag also opens the sandbox to writes in your home folder and lets Gemini run commands outside it, so the plugin avoids it when it can. With the session settings, an `ask` rule in your own agy settings can act as a denial, because headless agy cannot ask.

Web, browser, and MCP tools are available in write-capable runs unless `/gemini:setup --disable-web` turned them off for the repository. In the sandbox the switch also cuts network access for shell commands on agy 1.5.22 and later, so `curl` and `npm install` fail. Otherwise shell commands keep network access.

### Sandbox

On macOS and Linux, write-capable runs use agy's terminal sandbox (`--sandbox`) for the shell commands Gemini runs. With agy 1.5.30 on macOS, sandboxed commands:

- can write to the repository except `.git`, so `git commit` fails even without the guard;
- can write to temp folders and the package caches `~/.npm` and `~/Library/Caches` (`~/.cache` on Linux);
- cannot write anywhere else, including your home folder;
- cannot read most of your home folder, for example `~/.zshrc`, `~/.ssh`, or `~/Documents`, apart from developer tools such as `~/.local/bin` and settings such as `~/.gitconfig`;
- have network access unless the web is turned off for the repository;
- cannot leave the sandbox: the tool guard denies Gemini's requests to run a command outside it.

In a linked git worktree, commands can also read the main checkout's `.git`, so `git status` and `git diff` work. These limits were not tested on Linux. agy 1.3.5 was stricter: sandboxed commands could not write to the repository, so builds and installs failed there.

Gemini's own file tools are not sandboxed; the tool guard limits where they write, and in write-capable runs they can read files anywhere. When shell commands fail with "Operation not permitted", for example because a build writes to a cache such as `~/.cargo`, the run's warnings point to the switch below. Turn the sandbox off for a repository with `/gemini:setup --disable-sandbox`; commands then run with your user's permissions, and the guard's commit and push check is their only limit.

Read-only runs do not pass `--sandbox`, because they cannot run commands.

## Compared With OpenAI's codex-plugin-cc

| | [codex-plugin-cc](https://github.com/openai/codex-plugin-cc) (OpenAI) | gemini-plugin-cc (this fork) |
| --- | --- | --- |
| Model | Codex | Gemini, or another model `agy models` lists for your account |
| Runtime | Codex app-server and broker | one headless `agy` process per job |
| Reviews | Codex's built-in reviewer | the plugin's review prompt with agy's `--json-schema`, same JSON review schema |
| Read-only limits | Codex sandbox policy | plugin tool guard plus agy's headless permission checks |
| Write-capable runs | Codex workspace-write sandbox | the tool guard and agy's terminal sandbox |
| Session transfer | `/codex:transfer` | not available |

- There is no `/gemini:transfer`.
- There is no shared app-server or broker. Each job starts its own agy process.
- `/gemini:setup` verifies the sign-in with one tiny prompt, because a cached sign-in can expire or be rejected for the account's location without any local sign of it.

## FAQ

### How do I use Gemini in Claude Code?

Install the Antigravity CLI and sign in with `agy` and `/login`, then install this plugin in Claude Code with `/plugin marketplace add azixxxxx/gemini-plugin-cc` and `/plugin install gemini@gemini-cc`. Run `/gemini:review` for a review or `/gemini:rescue <task>` to hand Gemini a task. See [Quick start](#quick-start).

### Does it work with a personal Google account?

Yes, as long as Antigravity accepts the account and its location. The plugin is tested with a personal Google account on agy 1.3.5, 1.5.30, and 1.6.1.

### Why does it use the Antigravity CLI and not Gemini CLI?

Version 0.1.0 used Gemini CLI. Since June 2026 Gemini CLI rejects personal Google accounts (sign-in fails with `IneligibleTierError`), so version 0.2.0 moved to the Antigravity CLI.

### How is it different from OpenAI's codex-plugin-cc?

It is a fork of it with the same commands and job workflow, but it calls Gemini through `agy` instead of Codex. See [Compared With OpenAI's codex-plugin-cc](#compared-with-openais-codex-plugin-cc).

### Can Gemini change my files, commit, or push?

Reviews and read-only tasks cannot change anything: the tool guard only lets Gemini view files inside the repository. `/gemini:rescue` runs are write-capable, so Gemini can edit files and run commands in your working tree, but the guard blocks git commands that commit, merge, rebase, or push, and file-tool edits outside the repository and temp folders. agy's sandbox limits where shell commands write; see [Sandbox](#sandbox). The commit and push check is a guardrail, not a security boundary; see [Tool guard](#tool-guard).

### What does the plugin send to Google?

The prompt the plugin builds, which for reviews includes the diff, the content of untracked files within the budget, and the repository's file list, plus the content of any files Gemini opens. agy sends it to Google's models under your account.

### Which models can I use?

Any model `agy models` lists for your account, including Gemini 4 Neon, Gemini Helium, and Gemini 4 Hydrogen when your agy and plan offer them. `--model pro` and `--model flash` are shortcuts that prefer Gemini 4 Neon and Gemini Helium (then Gemini 4 Hydrogen) and fall back to older Pro and Flash models; `neon`, `helium`, `hydrogen`, `carbon`, and `argon` pick that model directly. Other names go to agy unchanged. `--effort` sets the reasoning effort the model supports.


### Do I need a separate account for this plugin?

No. The plugin uses the agy sign-in on this machine. If `agy` works in your terminal, the plugin works too.

### Will it use my agy configuration?

Yes. `~/.gemini/antigravity-cli/settings.json` applies, including permission rules and the default model, and so do your agy plugins, MCP servers, rules, and hooks. Your allow rules cannot widen read-only runs, because the guard's hook runs before agy's permission checks. On an agy that offers `--settings`, read-only runs also pass session settings that turn off agy 1.5's default Auto mode, which would otherwise approve workspace edits and vetted commands without asking.

### Why do I see "Reply with exactly the word OK" conversations in agy?

That is the sign-in check from `/gemini:setup`. Each check is one short conversation in agy's history.

### Can I continue a Gemini job outside Claude Code?

Yes. `/gemini:result` prints the conversation ID and an `agy --conversation <id>` command. Run it from the repository root.

### Can reviews run commands such as `grep` or the tests?

No. Letting headless agy run shell commands would also lift agy's own refusal of file edits; the tool guard would then be the only thing keeping a review read-only, and the guard is only confirmed loaded at the first tool call. Reviews therefore view files only, and the plugin gives Gemini the diff and the repository's file list instead. Use `/gemini:rescue` when Gemini should run tests.

### Is there a `/gemini:transfer` like `/codex:transfer`?

No. OpenAI's transfer command relies on Codex importing Claude Code sessions natively, and agy has no such import: its `/resume` picker imports conversations only from the Antigravity app.

### Does it work on Windows?

Not supported. On Windows the tool guard is off, because its hook is a POSIX shell command, so read-only runs rely on agy's own permission checks and write runs have no commit or push guard. `/gemini:setup` warns about this.

## Long runs

Every review and task runs in a detached worker process; the command you started only follows it and prints its progress and output. Claude Code stops a Bash command after 10 minutes at most, so a command stops following after 9 minutes and prints the job id instead:

```text
Gemini Task task-abc123 is still running: this command stopped following it after 9 minute(s), and Gemini keeps working in the background.
- Wait for it and read the result: /gemini:result task-abc123 --wait
- Stop it: /gemini:cancel task-abc123
```

Set `GEMINI_COMPANION_WAIT_BUDGET_MS`, or pass `--wait-budget-ms` to the companion, to change the 9 minutes.

If the command itself is stopped, for example with Esc, a write run stops too, so Gemini does not keep editing your files unseen. A read-only review or task keeps running, and `/gemini:result` shows its output when it finishes; `/gemini:cancel` stops it. The stop-time review gate runs its review inside the hook and is not affected.

## Troubleshooting

Run `/gemini:setup` first: it checks agy, the sign-in, the tool guard, and the models your account can use. The messages below are the ones the plugin prints.

| Message | What to do |
| --- | --- |
| `The Antigravity CLI (agy) is not available` | Install agy (Gemini desktop app, or [antigravity.google/download](https://antigravity.google/download)). If it is installed but `agy` does not start in your terminal, it is not on your `PATH`: run `agy install`, link it into `~/.local/bin`, or set `GEMINI_COMPANION_AGY_PATH`. |
| `agy is not signed in or its sign-in expired` | Run `agy` in a terminal, type `/login`, and sign in. |
| `Antigravity refused this account` | Antigravity is not available for that account or location. Sign in with another account or from a supported location. |
| `Gemini hit a usage limit: Individual quota reached ... Resets in ...` | The model's group used up its limit; the message names the group and the reset time. Other Gemini models share the limit, so wait for the reset, or pick a model from a group with quota left (`agy usage`) with `--model`. |
| `Gemini was not started: an earlier run ... hit ...` | An earlier run found the limit used up, so the plugin did not start agy. Wait for the reset it names, or run `/gemini:setup` to check again. |
| `agy rejected the model or effort` | The model name is unknown, or the model does not support that `--effort`. `/gemini:setup` lists your models. |
| `agy cannot use this model` | Your account or plan does not offer the model, for example Gemini 4 on a plan without it. The message lists the models agy offers when agy names them; `--model pro` and `--model flash` fall back to them. |
| `agy lists no Gemini 4 model` (from `/gemini:setup`) | Update agy with `agy update`. If Gemini 4 or Helium still does not appear, your account or plan does not offer them. |
| `agy did not load the plugin's tool guard` | The installed agy no longer loads the guard. Update the plugin, and report your agy version if that does not help. |
| `shell command(s) failed with "Operation not permitted"` | agy's sandbox blocked the command. It protects `.git` and most places outside the repository, and on agy 1.3 the repository too. Run `/gemini:setup --disable-sandbox` if Gemini's commands need that access. |
| `Gemini did not return valid structured JSON` | The review model answered in prose. Rerun the review, or pick another model with `--model`. |
| `... is still running: this command stopped following it` | The run took longer than the command waits. Use the `/gemini:result <id> --wait` command the message lists; see [Long runs](#long-runs). |

## Versioning

The plugin follows [semantic versioning](https://semver.org). From 1.0.0 on, the slash commands, their flags, and the companion's `--json` output fields are the public interface; a change that breaks them needs a new major version. The agy versions the plugin was verified with are listed in the release notes and in `VERIFIED_AGY_VERSIONS`.

## Development

```bash
npm ci
npm test
npm run build
```

`npm test` uses a fake `agy` executable that speaks agy's stream-json protocol and runs the guard's hooks, and makes no network calls. `npm run build` type-checks the runtime scripts. See [CONTRIBUTING.md](CONTRIBUTING.md) for the release process and [SECURITY.md](SECURITY.md) for the threat model and how to report a vulnerability.

`npm run test:live` checks the agy behavior the plugin relies on against the real agy: hook discovery, guard denials, the liveness marker, the sandbox, structured output, resume, and error shapes. It sends about nine short prompts that count against your agy quota, so it only runs with `GEMINI_PLUGIN_LIVE=1`. agy counts quota per model group, so `GEMINI_PLUGIN_LIVE_MODEL` can point it at a model from another group:

```bash
GEMINI_PLUGIN_LIVE=1 GEMINI_PLUGIN_LIVE_MODEL=claude-sonnet-4-6 npm run test:live
```

When it passes on a new agy version, add that version to `VERIFIED_AGY_VERSIONS` in [`scripts/lib/agy.mjs`](plugins/gemini/scripts/lib/agy.mjs).

## Credits

- [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) by OpenAI is the original plugin this project is forked from (v1.0.6), licensed under Apache-2.0. [NOTICE](NOTICE) lists what changed.
- Gemini and the Antigravity CLI are Google products. Claude Code is Anthropic's.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Based on the Codex plugin for Claude Code, Copyright 2026 OpenAI.
