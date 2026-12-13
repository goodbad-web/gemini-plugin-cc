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
| A write-capable run commits or pushes | The guard denies shell commands that run `git commit` or `git push`. In agy's sandbox, the default on macOS and Linux, shell commands cannot write to `.git` at all. After the run, the plugin compares HEAD and all git refs with their state before the run and warns about commits, checkouts, and remote-tracking refs that changed. |
| A write-capable run edits files outside the repository | The guard denies edits with Gemini's file tools outside the repository, the temp folders, and agy's notes for the conversation. In agy's sandbox on agy 1.5.22 and later, shell commands can only write to the repository, temp folders, and package caches, and the guard denies requests to run a command outside the sandbox. |
| Work escapes the guard through subagents | The guard denies subagents. |
| Claude Code hands Gemini write access on its own | Delegation that Claude starts without your request runs read-only; write access needs `/gemini:rescue` or an explicit request to change files. |
| agy stops loading the guard after an update | A `PreInvocation` hook marks the guard as loaded before every model call. A run whose first tool call arrives without the mark is stopped. `/gemini:setup` reports whether the guard loaded. |
| The guard script fails | The hook denies the tool call. |
| The repository ships its own agy hooks | agy runs the `.agents/hooks.json` of every workspace folder, the repository included, outside the guard and the sandbox. The plugin does not start Gemini in a repository that has one, unless you set `GEMINI_COMPANION_ALLOW_WORKSPACE_HOOKS=1`. Write runs cannot edit the file with the file tools, and a run stops when the file appears or changes. |
| A run changes the guard | The guard folder lies where sandboxed commands cannot write (the repository's `.git` folder, or the plugin's data folder), the guard denies file-tool edits of guard folders and commands that name one, and a run stops when its guard's hooks file changes. |
| agy renames a file tool's path argument | The read-only guard matches path argument names without regard to case and blocks file tools whose path it cannot find, and reports the run as incomplete. |

## What it does not protect against

- **Network access from write-capable runs.** By default, sandboxed shell commands have network access, so a command such as `curl` can send data out, and web, browser, and MCP tools are available. `/gemini:setup --disable-web` turns off those tools for the repository and, in the sandbox on agy 1.5.22 and later, the network for shell commands.
- **Package caches.** Sandboxed shell commands can write to `~/.npm` and `~/Library/Caches` (`~/.cache` on Linux), so that installs work. A command could change a cached package that another project later uses.
- **The sandbox on agy before 1.5.22.** Those versions run with `--dangerously-skip-permissions`, and their own sandbox rules apply. agy 1.3.5 kept commands out of the repository and the home folder; on later versions the sandbox may allow more. The sandbox was tested with agy 1.3.5 and 1.5.30 on macOS only.
- **Write-capable runs without the sandbox.** With `/gemini:setup --disable-sandbox`, shell commands run with your user's permissions everywhere, and only the commit and push check limits them.
- **Commits made in ways the command check cannot see.** The check parses the command line, including commands wrapped in `sh -c`, but not git aliases, scripts, or other tools. The post-run ref check reports such commits; it does not prevent them.
- **A repository hook created by a shell command.** A sandboxed command can write `.agents/hooks.json` into the repository. The plugin notices at Gemini's next tool call, or when the run ends, and stops the run, but agy may already have run the new hook once. Check the file before running agy in the repository again; the error message says so.
- **A guard in the temp folder.** Without a `.git` folder (or a linked worktree's git folder) and without the plugin's data folder, the guard falls back to the temp folder, which sandboxed commands can write to. The plugin then still notices a changed guard file, but only at the next tool call.
- **The first tool call after agy stops loading the guard.** The plugin notices a missing guard when Gemini's first tool call arrives and stops the run, but that call may already have started.
- **Your own agy configuration.** Your agy settings, hooks, MCP servers, and plugins apply to every run.
- **What reaches Google.** The prompts include diffs, untracked file contents within a budget (untracked symlinks appear as their target path, never their contents), and the repository's file list, and Gemini can open any file in the repository. agy sends this to Google's models under your account.
- **Windows.** The tool guard is off on Windows.
