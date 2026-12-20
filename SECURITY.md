# Security

## Reporting a vulnerability

Report vulnerabilities privately through [GitHub's vulnerability reporting](https://github.com/azixxxxx/gemini-plugin-cc/security/advisories/new) for this repository. Please do not open a public issue for them. Include the plugin version, the agy version from `/gemini:setup`, your OS, and the steps to reproduce.

Only the latest release receives security fixes.

## What the plugin protects against

The plugin hands work to Gemini through Google's Antigravity CLI (`agy`). Gemini reads your repository, and anything in it, including text written to manipulate an AI agent, can influence what Gemini tries to do. These are the limits the plugin enforces at run time:

| Risk | Protection |
| --- | --- |
| A review or read-only task changes files | The [tool guard](README.md#tool-guard) only lets Gemini view files inside the repository. agy also refuses file edits and shell commands in these runs, because the plugin starts it without `--dangerously-skip-permissions` and, on agy 1.4.10 and later, with session settings that turn off Auto mode. The plugin compares the working tree before and after and warns about changes. |
| A read-only run sends repository content out | The guard denies web, browser, and MCP tools, and reading outside the repository. |
| A write-capable run commits or pushes | The guard denies shell commands that run git subcommands that commit, merge, rebase, or push (`commit`, `commit-tree`, `merge`, `cherry-pick`, `revert`, `rebase`, `am`, `pull`, `update-ref`, `filter-branch`, `push`, `send-pack`) or define git aliases. In agy's sandbox, the default on macOS and Linux, shell commands cannot write to `.git` at all. After the run, the plugin compares HEAD and all git refs with their state before the run and warns about commits, checkouts, and remote-tracking refs that changed. |
| A write-capable run edits files outside the repository | The guard denies edits with Gemini's file tools outside the repository, the temp folders, and agy's notes for the conversation. In agy's sandbox on agy 1.5.22 and later, shell commands can only write to the repository, temp folders, and package caches, and the guard denies requests to run a command outside the sandbox. |
| Work escapes the guard through subagents | The guard denies subagents. |
| Claude Code hands Gemini write access on its own | Delegation that Claude starts without your request runs read-only; write access needs `/gemini:rescue` or an explicit request to change files. |
| agy stops loading the guard after an update | A `PreInvocation` hook marks the guard as loaded before every model call. A run whose first tool call arrives without the mark is stopped. `/gemini:setup` reports whether the guard loaded. |
| The guard script fails | The hook denies the tool call. |
| The repository ships its own agy hooks | agy runs the `.agents/hooks.json` of every workspace folder, the repository included, outside the guard and the sandbox. The plugin does not start Gemini in a repository that has one, unless you set `GEMINI_COMPANION_ALLOW_WORKSPACE_HOOKS=1`. Write runs cannot edit the file with the file tools, and a run stops when the file appears or changes. |
| A run changes the guard | The guard folder lies where sandboxed commands cannot write (the repository's `.git` folder, or the plugin's data folder), the guard denies file-tool edits of guard folders and commands that name one, and a run stops when its guard's hooks file changes. |
| A write-capable run plants code that other tools run later | The guard denies file-tool edits of Claude Code's hook and MCP settings (`.claude/settings.json`, `.claude/settings.local.json`, `.mcp.json`). After the run, the plugin names changed files that Claude Code, git, editors, CI, or package managers run or load on their own, such as `.claude/`, `CLAUDE.md`, `.vscode/`, `.github/workflows/`, `package.json`, and `Makefile`. |
| Gemini's answer steers Claude Code | The stop-time review gate hands Claude its findings framed as another model's review to verify, never as instructions, and tells it not to run commands or change settings because a finding asks. |
| Another user on the machine reads or changes job state | Outside a Claude Code session, state goes into a private folder in the temp folder, named for your user id, that must be owned by you; a symlink or another user's folder is refused. |
| agy renames a file tool's path argument | The read-only guard matches path argument names without regard to case and blocks file tools whose path it cannot find, and reports the run as incomplete. |

## What it does not protect against

- **Network access from write-capable runs.** By default, sandboxed shell commands have network access, so a command such as `curl` can send data out, and web, browser, and MCP tools are available. `/gemini:setup --disable-web` turns off those tools for the repository and, in the sandbox on agy 1.5.22 and later, the network for shell commands.
- **Package caches.** Sandboxed shell commands can write to `~/.npm` and `~/Library/Caches` (`~/.cache` on Linux), so that installs work. A command could change a cached package that another project later uses.
- **The sandbox on agy before 1.5.22.** Those versions run with `--dangerously-skip-permissions`, and their own sandbox rules apply. agy 1.3.5 kept commands out of the repository and the home folder; on later versions the sandbox may allow more. The sandbox was tested with agy 1.3.5 and 1.5.30 on macOS only.
- **Write-capable runs without the sandbox.** With `/gemini:setup --disable-sandbox`, shell commands run with your user's permissions everywhere, and only the commit and push check limits them.
- **Commits made in ways the command check cannot see.** The check parses the command line, including commands wrapped in `sh -c`, quotes, and backslashes, and blocks commands that define a git alias, but not aliases that already exist in your git config, scripts, commands built at run time, or other tools. The post-run ref check reports such commits; it does not prevent them.
- **A repository hook created by a shell command.** A sandboxed command can write `.agents/hooks.json` into the repository. The plugin notices at Gemini's next tool call, or when the run ends, and stops the run, but agy may already have run the new hook once. Check the file before running agy in the repository again; the error message says so.
- **A guard in the temp folder.** Without a `.git` folder (or a linked worktree's git folder) and without the plugin's data folder, the guard falls back to the temp folder, which sandboxed commands can write to. The plugin then still notices a changed guard file, but only at the next tool call.
- **The first tool call after agy stops loading the guard.** The plugin notices a missing guard when Gemini's first tool call arrives and stops the run, but that call may already have started.
- **A planted quota record.** After a run hits agy's usage limit, the plugin records the limit's reset time in a file and ends later runs at once until then. Outside a Claude Code session that file lies in the temp folder, which sandboxed commands can write to, so a write run could plant a record that stops later runs. Such runs fail with a `quota` failure, never pass; a record ends runs for at most eight days, and `/gemini:setup` removes it when agy answers.
- **Your own agy configuration.** Your agy settings, hooks, MCP servers, and plugins apply to every run.
- **What reaches Google.** The prompts include diffs, untracked file contents within a budget (untracked symlinks appear as their target path, never their contents), and the repository's file list, and Gemini can open any file in the repository. agy sends this to Google's models under your account.
- **Changes made through shell commands.** The file-tool rules do not cover shell commands, so a write run can still change `.claude/settings.json`, `package.json`, or other files that run later; the plugin only names them afterwards. Read them before you run the tools that use them.
- **Text that steers Claude through Gemini's answers.** Reviews and rescue output reach Claude as text. The plugin frames the review gate's findings as findings, but cannot stop a model from following text it reads.
- **Windows.** The tool guard is off on Windows. The plugin never starts commands through a shell there, so `GEMINI_COMPANION_AGY_PATH` must name an `.exe`, not a `.cmd` or `.bat` file.
