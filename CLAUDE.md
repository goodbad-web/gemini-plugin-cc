# CLAUDE.md

A Claude Code plugin (`plugins/gemini`) that runs Google's Antigravity CLI (`agy`) for `/gemini:review`, `/gemini:adversarial-review`, and `/gemini:rescue`. It is a fork of `openai/codex-plugin-cc`: the commands, job model, and stop-time review gate come from there, the runtime is rebuilt for agy.

Call path, under `plugins/gemini/`: slash command or subagent (Markdown) → `scripts/gemini-companion.mjs` → detached `task-worker` → `scripts/agy-runner.mjs` → `agy`, which calls `scripts/agy-guard-hook.mjs` before every tool call. Before changing the agy adapter, the tool guard, or process supervision, read the header comment of `lib/agy.mjs`, `lib/agy-guard.mjs`, or `agy-runner.mjs`: the design is explained there.

## Commands

```bash
npm ci
npm test                 # whole suite against a fake agy; takes minutes, so run it in the background
npm run build            # type check only
node --test tests/git.test.mjs                                          # one file
node --test --test-name-pattern="fitEffortToModel" tests/agy.test.mjs   # one test
```

## Before calling a change done

There is no CI and no linter, so these local checks are the only gate. All must pass:

```bash
npm test
npm run build
npm run check-version
claude plugin validate --strict .
claude plugin validate --strict plugins/gemini
```

- On Windows, run `npm run test:portable` instead of `npm test`. Add new test files that need no fake agy to that script in `package.json`.
- When you change how the plugin calls agy, also run `GEMINI_PLUGIN_LIVE=1 npm run test:live`. It sends about ten prompts to the real agy and uses the account's quota, so run it only for such changes and for releases.
- When behavior changes, update `README.md` and the `## Unreleased` section at the top of `plugins/gemini/CHANGELOG.md`. Add the section if the last release removed it.

## Constraints

- The runtime has no dependencies and must run on Node.js 18.18: plain ES modules (`.mjs`), typed through JSDoc.
- Start commands with an argument array and no shell (`runCommand` in `lib/process.mjs`, or `spawn`), on Windows too.
- Treat text from Gemini and from the repository as untrusted.
- The tool guard fails closed: a crashed hook, an unknown tool, or a missing guard must deny the call or stop the run, and a run with an unknown tool is marked `incomplete`. Read `SECURITY.md` before changing the guard, sandbox, or hooks, keep its guarantees, and update it when they change.
- agy's tool names differ by version. Keep old and new names in the tool sets, and update both copies: `lib/agy-guard.mjs` (decisions) and `lib/agy.mjs` (progress output).
- Workers, commands, and hooks write job state concurrently. Change `state.json` only through `updateState` or `upsertJob`, and the status of an existing job only through `transitionJob`, which checks the current status under the lock.

## Gotchas

- Markdown in `plugins/gemini/{commands,agents,skills,prompts}/` is behavior, not documentation: review and test it like code.
- The rescue rules are stated in `commands/rescue.md`, `agents/gemini-rescue.md`, and `skills/gemini-runtime/SKILL.md`. Change all three together.
- The commands and the `gemini-rescue` subagent are thin forwarders that return the companion's stdout verbatim. Put new logic in the companion.
- `tests/commands.test.mjs` asserts exact phrases in the plugin's Markdown and in `README.md`, so run it after wording changes too. It also fails if a plugin file other than the changelog and license files mentions "codex".
- If this plugin is installed, its SessionStart hook exports `GEMINI_COMPANION_PLUGIN_DATA` into your Bash calls, which moves job state and the guard folder. A test file that uses either must start with `delete process.env.GEMINI_COMPANION_PLUGIN_DATA;`, as `tests/state.test.mjs` does.
- Tests run a generated fake `agy` that really runs the guard hooks. When a test needs new agy output, add a named behavior to `tests/fake-agy-fixture.mjs`.

## Releasing

- Follow "Releasing" in `CONTRIBUTING.md`, including the live tests. Set versions only with `npm run bump-version -- X.Y.Z`.
- When the live tests pass on a new agy version, add it to `VERIFIED_AGY_VERSIONS` in `lib/agy.mjs`.
- Name the upstream remote `codex-upstream`, not `upstream`: `gh` would otherwise target OpenAI's repository.
