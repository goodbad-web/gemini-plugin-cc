# Changelog

## Unreleased

- The stop-time review gate's own reviews no longer count as the user's rescues. With the gate on, `/gemini:rescue --resume` continued the gate's review instead of the last rescue, and `/gemini:result` without an id showed it. The gate's jobs are now listed as `review-gate` in `/gemini:status`, and only a job id picks one.
- The review gate renames its own `<gemini_findings>` tag, in any spelling, where Gemini's findings contain it, so text in a finding cannot appear to end the block. Before, only the exact tag was removed.
- A run ends when agy exits, also when agy leaves a process behind that holds its output open, such as an MCP server or a background command. Before, the job stayed "running" until that process ended, with no time limit. The plugin now stops such processes when the run ends, and closes the output of a daemon that left agy's process group.
- Stopping a run (time limit, guard failure, cancel) no longer always takes the full two-second grace period when agy exits at once.
- When a signal such as SIGKILL ends agy, the error names the signal (`killed` in `failure.kind`). Before, every signal showed as "agy exited with code 143".
- agy is also stopped when the companion dies before agy's runner has started.
- A FIFO in place of the repository's `.agents/hooks.json` no longer hangs the tool guard and the companion. A write run could create one with `mkfifo`, after which no time limit or cancel handler of the run worked. It now counts as a changed hooks file and stops the run. FIFOs in place of the guard's own records no longer hang them either.
- Write runs block tools the guard does not know, as read-only runs do, and the output says so. agy's file tools run outside its sandbox, so a new edit tool in an agy update could have changed files anywhere. Write runs also block calls the guard cannot identify, scheduled work, file-tool edits of files with more than one hard link, file-tool edits of the plugin's job state in the temp folder, and relative edit paths when agy would resolve them in the guard's folder.
- The commit and push check reads quoted words, line continuations, `$'...'`, redirections, command substitutions, here-documents, and comments as the shell does. Before, ordinary commands such as `git -C "my dir" push`, `git -C $(pwd) push`, and `git -c "user.name=A B" commit` passed it. Files named `alias.*`, as in `git add alias.ts`, no longer count as git aliases. It also catches `GIT push` on macOS and Windows, `xargs git`, `git-core/git-push`, aliases set through an earlier `export` or `git clone -c`, and `git subtree push`, `svn dcommit`, `p4 submit`, `fast-import`, `http-push`, and `send-email`.
- A run fails when agy used file or command tools without asking the guard. Before, only a missing `PreInvocation` hook was noticed.
- `/gemini:cancel` and the end of a session no longer signal a process that has got the pid of a job that died, for example after a restart. Jobs record when their processes started, and such a job is marked failed instead of staying "running".
- A job cancelled before its worker starts no longer runs, a job that finishes while it is being cancelled keeps its result, and progress of a run that is ending cannot turn a cancelled job back into a running one.
- `/gemini:cancel` records the cancellation even when it may not signal the job's processes, for example from a sandboxed shell, and says so. The job's worker then stops itself.
- A job whose worker cannot be started is marked failed with the reason. Before, it stayed "queued" and could not be cancelled or resumed past.
- At the end of a session with several running jobs, all of them are stopped within the hook's time limit. Before, each job had its own wait, and the hook could be cut off before it reached the last one. A job that finishes while it is being stopped keeps its result.
- Running jobs are never dropped from the job list, and the review gate's jobs have their own limit of 10, so they do not push the user's results out of the 50 that are kept.
- The prompts of jobs are no longer copied into `state.json`, which is read and written with every progress update. They stay in each job's own file.
- Two commands that find the same abandoned state lock no longer both take it, which could lose a job's update. On Windows, an update waits a moment for a state file or lock that another process still has open, instead of failing.
- `/gemini:status --wait --timeout-ms 0` answers at once instead of waiting for the default four minutes, and a value that is not a number is an error.
- A busy server ("503: the model is not available right now", "429 RESOURCE_EXHAUSTED: the model is overloaded") is reported as `capacity`. Before, such messages could show as a missing model or a used-up quota.
- `agy --version`, `--help`, and `models` have time limits, so an agy that hangs is reported instead of blocking the command or the review gate.
- `--model gemini-4-neon-high --effort low` works: the effort option replaces the effort in the model name. agy rejects the two together.
- A prerelease of agy 1.5.22 counts as older than 1.5.22, and an agy whose version the plugin cannot read gets the sandbox rules for current versions. Before, such an agy silently ran write tasks with `--dangerously-skip-permissions`. A `v` before the version, as in `v1.6.1`, is read too.
- Reviews no longer depend on your git settings. With `diff.noprefix`, `diff.mnemonicPrefix`, or `color.ui=always`, a review whose diff outgrew its budget listed every file as left out, and color codes went into the prompt. The plugin also turns off `core.fsmonitor` for its own git calls, so they start no monitor program, and external diff programs and text converters also inside submodules, where git ran them despite the plugin's options.
- In a review whose diff outgrew its budget, "Files Without Inline Diff" no longer lists files with quotes, tabs, or backslashes in their names, submodules, and files with merge conflicts whose diff is shown.
- Without `origin/HEAD`, for example when the remote was added by hand, reviews compare with `origin/main` before a local `main`, which may be behind.
- The commit log and the diff stat in a review's prompt are capped like the other sections, so a branch with very many commits or files cannot outgrow Gemini's input limit.
- Untracked files and Gemini's raw output are shown in a code block that their own backticks cannot close, findings with several lines stay inside their list item, and findings sort by severity whatever its case.
- The review gate also reviews what was committed since the last stop it let through, or since the session started or enabled the gate. Before, it only saw the working tree, so a turn that ended with a commit passed without a review.
- Backticks, `$(...)`, and `$VAR` in the arguments of `/gemini:review`, `/gemini:adversarial-review`, `/gemini:status`, `/gemini:result`, and `/gemini:cancel` reach the plugin as text. The commands put the arguments in double quotes, so the shell expanded them, and a review focus such as "check `make clean`" ran the command.
- `/gemini:rescue` no longer expects its resume check to report a missing agy or sign-in, which it never did, and the prompting skill describes the current model shortcuts and defaults.
- When a run hits agy's usage limit, the failure message names the model group that ran out (all Gemini models share one) and when its limit resets, from `agy usage`, and the groups that still have quota. Until the reset, reviews, tasks, and the review gate with a model from that group fail at once with a `quota` failure instead of starting agy and waiting for the same error. Without `agy usage` (agy before 1.6), the reset time comes from agy's `Resets in ...` and only the failed model is blocked. A successful run with a model from the group or `/gemini:setup` ends the block early. The message no longer suggests another model from `agy models`, which shares the same limit.
- Support Gemini Helium (`gemini-helium-*`): `--model flash` now prefers Gemini Helium before Gemini 4 Hydrogen and older Flash models, `--model helium` (and `helium:<effort>`) selects it directly, and `/gemini:setup` recognizes `gemini-helium-*` models without warning that no Gemini 4 model is listed. Verified against agy 1.6.1's `gemini-helium` model listing, `--effort xhigh`, and tool list.
- A command that was killed by a signal or could not start is no longer reported as having succeeded. `runCommand` reported such a command with exit status 0, so, for example, `git` killed while listing changes counted as a clean result.
- On Windows, cancelling a job whose process had already exited no longer fails when Windows is not in English. taskkill's exit code 128 now counts as "already stopped"; before, only its English message did.
- When a review's diff outgrows its budget, "Files Without Inline Diff" also lists a file whose diff alone outgrew the budget and is shown cut short, and a file whose staged diff was shown but whose unstaged diff was cut or left out. Before, Gemini was not told to read those files.

## 1.4.1

- `review --json` and `adversarial-review --json` have a `failure` field: `null` for a complete review, otherwise `kind` (`quota`, `capacity`, `authentication`, `incomplete`, `agy-unavailable`, `models-unavailable`, `cancelled`, `error`, ...) and `message`, so a script can tell a used-up quota from an outage or a broken run and fall back to another reviewer. A review that could not start, for example because agy is missing, now prints `{ "failure": ... }` on stdout with `--json` instead of only an error on stderr, also when a model shortcut such as `neon:high` could not be matched because agy is missing or lists no models. Argument errors stay on stderr.
- Verified with agy 1.6.1 on macOS: the live contract suite passes, so `/gemini:setup` no longer warns that the version is untested.

## 1.4.0

- Runs refuse to start in a repository that has its own `.agents/hooks.json`. agy runs the commands in that file during every run in the repository, outside the tool guard and outside its sandbox, so reviewing a branch that adds one could run its commands on your machine. Set `GEMINI_COMPANION_ALLOW_WORKSPACE_HOOKS=1` to run with hooks you wrote yourself. Write runs cannot edit the file with the file tools, and a run stops with an error when the file appears or changes while it runs, for example through a shell command.
- The guard folder no longer goes into the temp folder, which sandboxed shell commands can write to. It goes into the repository's `.git` folder, the main repository's git folder for a linked worktree, or the plugin's data folder, and only falls back to the temp folder when none of them is outside the sandbox's reach. File-tool edits of any guard folder, and commands that name one, are blocked. A run stops with an error when its guard's hooks file changes while it runs.
- The commit check also blocks `git commit-tree`, `merge`, `cherry-pick`, `revert`, `rebase`, `am`, `pull`, `update-ref`, `filter-branch`, and `send-pack`, and commands that define a git alias (`-c alias.x=...`, `git config alias.x`, `GIT_CONFIG_KEY_n=alias.x`). Quotes and backslashes inside a word no longer hide `git commit`, as in `g\it com''mit`.
- Write runs cannot edit `.claude/settings.json`, `.claude/settings.local.json`, or `.mcp.json` with the file tools: Claude Code runs the hooks and MCP servers they configure outside agy's sandbox. After a write run, the output names changed files that Claude Code, git, editors, CI, or package managers run or load on their own, such as `.claude/`, `CLAUDE.md`, `.vscode/`, `.github/workflows/`, `package.json`, and `Makefile`.
- On macOS and Windows, where file names ignore case, the guard also denies edits of `.GIT`, `.Agents/Hooks.json`, and other case variants of the paths it protects.
- The stop-time review gate frames Gemini's findings for Claude as another model's review to verify, not as instructions, and tells Claude not to run commands, fetch URLs, or change settings because a finding asks. The findings are cut at 2,000 characters instead of 4,000.
- Outside a Claude Code session, job state goes into `gemini-companion-<uid>` in the temp folder, created private (`0700`), instead of the shared `gemini-companion`. A folder that is a symlink or belongs to another user is refused. On Linux the old folder was in the shared `/tmp`, where another user could read job logs or plant a `state.json` that turned off the sandbox. Jobs and settings saved in the old folder are not carried over.
- The rescue subagent passes the task text in a heredoc with a delimiter it picks for each call, after checking that no line of the text equals it. With the fixed `GEMINI_TASK` delimiter, a line `GEMINI_TASK` in the task text ended the heredoc and the rest ran as shell commands.
- Commands never start through a shell on Windows either; before, arguments such as model names passed through `cmd.exe` there.
- The read-only guard no longer allows a file tool whose path it cannot find. It now matches path argument names without regard to case (`path`, `file_path`), and blocks `read_file`, `view_file`, `list_dir`, `find_by_name`, `grep_search`, and edit tools without a path argument, reporting the run as incomplete. Before, a file tool whose arguments agy had renamed could read outside the repository unchecked.
- The tool guard knows all the built-in tools agy 1.5.30 lists. Before, `/gemini:setup --disable-web` did not block `execute_browser_javascript`, `click_browser_pixel`, and four similar browser, marketplace, and account tools, and a read-only run that called one of eleven tools was reported as incomplete. agy did not offer these tools to the models tried (Gemini 4 and Claude Sonnet 5.5), so no run is known to have been affected.
- `/gemini:review` and `/gemini:adversarial-review` run in the background without asking first. `--wait` runs them in the foreground. Before, Claude estimated the size of the diff and asked which mode to use on every run that named neither flag.
- `/gemini:rescue` no longer asks whether to continue the last Gemini session. It continues it when the request reads as a follow-up, such as "continue" or "apply the top fix", and starts a new one otherwise; `--resume` and `--fresh` still decide it.
- `/gemini:result <id> --wait` waits for a running job, for up to 9 minutes, and then prints its result. Without an id it waits for the session's only running job. The notice of a run that outlived its wait, and the error of `/gemini:result` for a running job, now point to it instead of `/gemini:status <id> --wait` followed by `/gemini:result <id>`.
- `/gemini:status --wait` works without a job id: it waits for the session's only running job, and shows the overview when none runs, so with `--json` its output is the single-job or the overview shape. `/gemini:status` and `/gemini:result` run through a Bash call with a 10-minute timeout instead of an inline command, so their `--wait` is not cut off.
- `/gemini:cancel`, `/gemini:status --wait`, and `/gemini:result --wait` without a job id list the running jobs, with their summaries, when several run. Before, `/gemini:cancel` only said to pass a job id, and `/gemini:status --wait` required one.
- `/gemini:review` with focus text suggests the `/gemini:adversarial-review` command with the model, `--base`, `--scope`, `--model`, `--effort`, and `--wait` you gave. Before, the suggestion kept only the focus text.
- `/gemini:setup` with an option that changes a setting, such as `--enable-web` or `--default-model`, no longer sends Gemini the sign-in check prompt. It reports the sign-in as not checked and still lists the models; `/gemini:setup` without options checks the sign-in as before. The companion skips the check only with the new `--skip-check-on-change`, which the command passes, so its `--json` output (`ready`, `auth`) is unchanged for scripts. With that option, a skipped check shows as `auth.verified: false` and `ready: false`.

## 1.3.0

- `/gemini:setup --default-model neon:high` saves the model and effort for runs that name none, in every repository. Reviews, rescues, and a review gate without its own model use it. `--default-model default` goes back to agy's own default, and `/gemini:setup` shows the saved value and warns when agy does not list the model.
- A leading `<model>:<effort>` picks both for one run, for example `/gemini:review neon:high` or `/gemini:rescue flash:low investigate the flaky test`; `:xhigh` changes only the effort. Only the first word counts, and only with a colon, so ordinary task text is not mistaken for a model. `--model` and `--review-gate-model` accept the same form, and `--model` with `--effort` still works.
- `--review-gate-model` without an effort now drops the gate's saved effort, because the new model may not accept it.

Gemini 4 and agy 1.5:

- `--model pro` picks Gemini 4 Neon, then Carbon or Argon, before older Pro models, and `--model flash` picks Gemini 4 Hydrogen before older Flash models. Gemini 4 slugs carry these code names instead of "pro" and "flash", so the shortcuts skipped them before. `--model neon`, `hydrogen`, `carbon`, and `argon` pick that model, and the shortcuts match display names as well as slugs. They never pick agy's Orchestrator entries, whose names contain the same code names (`gemini-pro-orchestrator-argon`); pass the full name to use one.
- `--effort` is fitted to the efforts `agy models` lists for the chosen model, for example `max` becomes `xhigh` on Neon and `xhigh` becomes `high` on Carbon, and the output says so. Before, agy rejected the run.
- On an agy that offers `--settings` (1.4.10 and later), read-only runs pass session settings that turn off agy 1.5.7's default Auto mode, which approves workspace edits and vetted commands without asking. The tool guard still blocks them first; this is a second barrier.
- New agy error messages are explained: a model the account cannot use (with the models agy lists), insufficient prepaid balance or credits, and Terms of Service refusals. A reply that arrived before a time limit no longer counts as a timeout when agy is slow to exit.
- `/gemini:setup` warns when agy lists no Gemini 4 model for the account.
- The tool guard knows the tool names Gemini 4 models use: `read_file`, `write_file`, `edit_file`, `run_workflow`, `swarm`, and `mcp_<server>_<tool>`. Before, read-only runs could not open any file, write runs could edit files outside the repository and in `.git` with the file tools and start swarms and workflows, and `--disable-web` did not cover MCP tools.
- The tool guard no longer blocks tool calls at random. It read stdin synchronously, which fails with `EAGAIN` when agy has not written the payload yet, and a failed guard denies the call. The session and stop hooks and task prompts on stdin had the same problem.
- A review no longer passes as clean when the plugin itself blocked Gemini by mistake: the tool guard crashed, could not identify a call, or did not know a tool name. The verdict reads `incomplete`, the command exits with 1, and the job is marked failed. Tasks keep their answer but start with a warning, and the stop-time review gate reports an incomplete review instead of accepting its `ALLOW`. Blocks the guard makes on purpose do not count.
- The commit and push check also covers input sent to a running command with `manage_task`, and no longer blocks a harmless command whose description mentions a commit or push.
- Sandboxed write runs on agy 1.5.22 and later no longer pass `--dangerously-skip-permissions`. On agy 1.5.30 that flag let shell commands write to the home folder, and let Gemini run commands outside the sandbox by asking for it. Session settings now approve commands only inside the sandbox, where they can write to the repository (except `.git`), temp folders, `~/.npm`, and `~/Library/Caches` (`~/.cache` on Linux). The tool guard denies requests to leave the sandbox, so the run continues. Builds and `npm install` in the repository work, which agy 1.3.5's sandbox did not allow; tools that write to other folders, such as `~/.cargo`, need `/gemini:setup --disable-sandbox`.
- `/gemini:setup --disable-web` also cuts network access for sandboxed shell commands on agy 1.5.22 and later.
- Verified with agy 1.5.30 on macOS: the live contract suite passes with Gemini 4 Neon, Hydrogen, and Carbon.

## 1.2.0

Fixes and changes taken from open pull requests of OpenAI's codex-plugin-cc, adapted to this plugin.

- Review context no longer follows untracked symlinks. A link to a file outside the repository put that file's contents into the review prompt, past the read-only guard, and a link to `/dev/zero` could crash the companion. The context now shows the link and its target instead (upstream #586).
- Review context stays bounded when a repository has thousands of untracked files, for example an unignored `node_modules`: after the budget runs out, the remaining untracked files are not read and get one line together, and the Git Status and "Files Without Inline Diff" sections are capped (upstream #461).
- Foreground reviews and tasks run in a detached worker that the command follows. After 9 minutes, below the 10-minute cap of Claude Code's Bash tool, the command prints the job id with `/gemini:status`, `/gemini:result`, and `/gemini:cancel` instead of being cut off and losing the result. `--wait-budget-ms` and `GEMINI_COMPANION_WAIT_BUDGET_MS` change the 9 minutes, and the `--json` output of a handed-back job has `stillRunning: true`. A write run still stops when its command is stopped, for example with Esc; a read-only run keeps going and keeps its result (upstream #590, #797).
- The commands and the `gemini:gemini-rescue` subagent pass `timeout: 600000` on their Bash calls; before, Claude Code's default 2-minute timeout applied to foreground reviews and rescues. The subagent always runs its Bash call in the foreground: `/gemini:rescue --background` already backgrounds the whole subagent, and a backgrounded inner call returned a placeholder instead of Gemini's answer (upstream #608, #797).
- `/gemini:result <id>` of a job that is still running says so instead of "No job found" (upstream #504).
- A review whose run failed or was interrupted is shown as failed, with the error. Before, JSON from an interim answer could be rendered as the review's verdict (upstream #465).
- SessionEnd only drops the records of jobs it stops. Finished jobs stay, so a resumed session can still read their results and continue their conversation (upstream #567).
- The review gate passes every line of a BLOCK answer to Claude, not only the first, and when the review answers without an ALLOW or BLOCK line the message shows what it said (upstream #709).
- `-m` and `-C` are no longer short forms of `--model` and `--cwd`. They turned review focus such as "python -m pytest" or "make -C build" into options (upstream #702).
- `--cwd` with a path that is not a directory says so, instead of reporting a missing agy or git (upstream #574).
- `--help` prints the command's usage. Before, `task --help` started a Gemini run with the prompt "--help", and `cancel "<id> --help"` cancelled the job. Focus text that mentions `--help` is still focus text (upstream #681).
- Branch reviews without `--base` compare with `origin/<default branch>` when `origin/HEAD` is set, instead of a local branch of the same name that may be missing or behind (upstream #658).
- Command text no longer names the `BashOutput` tool, and the review-handling rule is worded without capitals (upstream #799).

## 1.1.1

- SessionStart compares each export with the last export of that variable in `CLAUDE_ENV_FILE`, because that is the one Bash uses. Before, a value that changed and then changed back stayed at the middle value. The hook still only appends, so lines that other plugins' hooks wrote to the same file stay.
- [CONTRIBUTING.md](../../CONTRIBUTING.md) names the remote for OpenAI's repository `codex-upstream`. `gh` prefers a remote named `upstream` as the default repository, so in a clone set up the old way `gh` commands targeted openai/codex-plugin-cc.

## 1.1.0

Fixes for bugs inherited from OpenAI's codex-plugin-cc, several of them reported upstream, and safer defaults.

- Jobs whose process died without finishing, for example after a restart, are marked as failed instead of staying "running" forever and blocking `--resume`.
- The review gate no longer traps a session: when the review cannot run (expired sign-in, used-up quota, timeout), the stop goes through with a message, and after three blocks in a row in one session the next stop goes through too. The review now times out after 13 minutes, inside the hook's 15-minute limit, so a slow review ends with a message (upstream #766, #790).
- `/gemini:setup --review-gate-model` and `--review-gate-effort` pick the model and effort for the review gate (upstream #769).
- Settings (review gate, sandbox, web, gate model) apply to the whole repository, including its git worktrees, such as the ones Claude Code creates for desktop sessions (upstream #764).
- Write runs list the files git saw change during the run (upstream #754).
- Apostrophes in ordinary text, such as "the user's bug", no longer swallow the rest of the arguments, including flags after them. Backslashes outside quotes stay, so `\d+` or a Windows path survives.
- `--key=value` keeps values that contain `=` (upstream #807).
- Review context keeps the first column of `git status --short` (upstream #813), and files with non-ASCII names, such as `café.js`, are no longer skipped or shown escaped (upstream #812).
- SessionStart no longer appends duplicate exports to `CLAUDE_ENV_FILE` on every resume and compaction, which made long sessions fail with E2BIG upstream (#783, #810).
- `/gemini:cancel` also signals a process that leads no process group, such as a foreground job (upstream #786).
- A failed job's summary and error are the error message, not the first line of partial output such as `{` (upstream #757).
- The `gemini:gemini-rescue` subagent passes the task text on stdin through a heredoc instead of the command line, so quotes need no escaping and long prompts are not killed by endpoint security tools (upstream #777). It inherits the session's model instead of pinning Sonnet, which some organizations restrict (upstream #804).
- Delegation that Claude starts on its own initiative runs read-only; write access needs `/gemini:rescue` or an explicit request to change files (upstream #798).

## 1.0.0

First stable release. From this version on, the slash commands, their flags, and the companion's `--json` output fields follow semantic versioning.

- Verified with agy 1.3.5: the live contract suite passes, and live reviews and write tasks ran end to end.
- [SECURITY.md](../../SECURITY.md) describes what the plugin protects against and what it does not, and vulnerabilities can be reported privately on GitHub.
- [CONTRIBUTING.md](../../CONTRIBUTING.md) covers development, the live agy tests, and the release process. The repository has issue and pull request templates.
- The README has Troubleshooting and Versioning sections, and the project page lists the safety model's limits and answers more questions.

## 0.5.0

- `/gemini:setup --disable-web` turns off web, browser, and MCP tools for write-capable runs in a repository, and `--enable-web` turns them back on. Shell commands keep network access, because agy's sandbox does not cut it. Read-only runs never had these tools.
- `/gemini:setup` warns on Windows, where the tool guard is off.
- The README explains two decisions for 1.0: reviews do not run shell commands, because that would need `--dangerously-skip-permissions` and leave the guard as the only barrier; and there is no `/gemini:transfer`, because agy cannot import Claude Code sessions.

## 0.4.0

- Review and task output ends with the tool calls the plugin's guard blocked, grouped by tool and reason, and the run's token usage. The JSON output carries `blockedToolCalls` and `usage`.
- Sandboxed write runs warn when shell commands fail with "Operation not permitted" and point to `/gemini:setup --disable-sandbox`.
- `/gemini:setup` lists the models your account can use.
- In repositories whose file list is over 32 KB, the list in read-only prompts starts with the folders of changed files.
- State locks record their owner, so a lock left by a crashed process is broken at once instead of after a timeout, and live owners get up to a minute on an overloaded machine.
- agy-runner also removes the guard folder when agy exits on its own right after the companion died.

## 0.3.0

- The plugin checks on every run that agy loaded its tool guard: a `PreInvocation` hook leaves a marker before each model call, and a run whose first tool call arrives without it is stopped. `/gemini:setup` reports the guard as `on (verified)` or `NOT LOADED by agy`, and is not ready in the second case.
- After a write-capable run, the plugin compares HEAD and every git ref with their state before the run and warns about commits, checkouts, or remote-tracking refs that changed, including commits made through git aliases or scripts.
- `/gemini:setup` warns when the installed agy is not a version verified with this plugin (verified: 1.3.5).
- Usage-limit errors suggest another model: agy counts quota per model, so a different `--model` often still answers.
- `npm run test:live` runs eight contract tests against the real agy, opt-in with `GEMINI_PLUGIN_LIVE=1`.
- Fixed lost job records and reset settings when a background job, a command, and a hook updated the plugin state at the same time: state writes are now atomic (temporary file and rename) and read-modify-write updates hold a lock. In a test with eight concurrent writers, the old code kept 5 of 40 jobs. The bug came from the upstream Codex plugin.
- SessionEnd stops a session's jobs before it drops their records, so a dying worker cannot write its record back.
- The guard's `PreInvocation` hook reads its payload before it exits, so a fast exit cannot hand agy an EPIPE.
- When the companion is killed, agy-runner removes the guard folder only after agy has exited, so a hook agy is still running cannot leave the folder behind, and EPIPE on the dead companion's pipes no longer stops the runner before it has stopped agy.

## 0.2.1

- CI runs on every push and pull request: the tests and the type check on Ubuntu with Node.js 18.18, 20, 22, 24, and 26 and on macOS with Node.js 24, plus `claude plugin validate --strict` for the marketplace and the plugin.
- The plugin also finds `agy` in `~/.local/bin`, where the standalone installer from antigravity.google puts it, and `/gemini:setup` points to that installer when `agy` is missing.
- A project page on GitHub Pages, an `llms.txt`, and a rewritten README with a quick start, a comparison with OpenAI's codex-plugin-cc, and a longer FAQ.
- The plugin manifest and `package.json` list the homepage, repository, license, and keywords.

## 0.2.0

- Gemini now runs through Google's Antigravity CLI (`agy`), which ships with the Gemini desktop app, instead of Gemini CLI, which stopped accepting personal Google accounts in June 2026.
- A per-run tool guard (an agy `PreToolUse` hook passed with `--add-dir`) limits read-only runs to reading files inside the repository, including no web or MCP tools, and blocks `git commit`, `git push`, edits outside the repository and temp folders, and subagents in write runs. Blocked calls return a reason, so Gemini keeps working.
- Write runs pass `--dangerously-skip-permissions`, plus `--sandbox` on macOS and Linux unless `/gemini:setup --disable-sandbox` turned it off. agy's sandbox keeps shell commands out of the repository and the home folder.
- Reviews request structured output with agy's `--json-schema`.
- `--effort low|medium|high|xhigh|max` is back. `--model pro` and `--model flash` resolve to the first matching model in `agy models`.
- `/gemini:result` prints `agy --conversation <id>` to continue a job in agy.
- `/gemini:setup` reports agy, the sign-in, the sandbox, and the tool guard; sign-in happens in agy with `/login`.

## 0.1.0

- Initial Gemini fork of the Codex plugin for Claude Code (based on openai/codex-plugin-cc v1.0.6).
- `/gemini:review`, `/gemini:adversarial-review`, `/gemini:rescue`, `/gemini:status`, `/gemini:result`, `/gemini:cancel`, and `/gemini:setup` run through the local Gemini CLI in headless mode.
- Read-only runs load an admin policy that outranks saved Gemini approvals; write runs use YOLO approval with a guard against `git commit` and `git push`.
- On macOS every run uses Gemini's seatbelt sandbox by default; `/gemini:setup --disable-sandbox` turns it off per repository.
