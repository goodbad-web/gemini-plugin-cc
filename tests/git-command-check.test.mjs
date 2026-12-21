import test from "node:test";
import assert from "node:assert/strict";

import { findGuardedGitCommand, splitShellCommands } from "../plugins/gemini/scripts/lib/git-command-check.mjs";

test("findGuardedGitCommand catches commit and push in common shell forms", () => {
  const blocked = {
    "git commit -m x": "git commit",
    "git push": "git push",
    "npm test && git push origin main": "git push",
    "git -C repo -c user.name=x commit --amend": "git commit",
    "git --no-pager --git-dir=.git push": "git push",
    "/usr/bin/git commit": "git commit",
    'sh -c "git add . && git commit -m wip"': "git commit",
    "FOO=1 git push --force": "git push",
    "echo start; git commit": "git commit",
    "(cd sub && git push)": "git push"
  };
  for (const [command, expected] of Object.entries(blocked)) {
    assert.equal(findGuardedGitCommand(command), expected, command);
  }
  for (const command of ["git status", "git log --grep commit", "git diff HEAD~1", "git show --stat", "echo committed", "npm run push-docs", "", null]) {
    assert.equal(findGuardedGitCommand(command), null, String(command));
  }
});

test("the commit check covers commands that make, move, or publish commits, and git aliases", () => {
  for (const [command, expected] of [
    ["git commit-tree HEAD^{tree} -m x", "git commit-tree"],
    ["git merge feature", "git merge"],
    ["git cherry-pick abc123", "git cherry-pick"],
    ["git revert HEAD", "git revert"],
    ["git rebase -i main", "git rebase"],
    ["git am < fix.patch", "git am"],
    ["git pull origin main", "git pull"],
    ["git update-ref refs/heads/main abc123", "git update-ref"],
    ["git send-pack origin main", "git send-pack"],
    // The shell drops quotes and backslashes.
    ["g\\it commit -m x", "git commit"],
    ["git com''mit -m x", "git commit"],
    ["\"git\" \"push\"", "git push"],
    // Aliases defined on the command line, in git config, or through the environment.
    ["git -c alias.c=commit c -m x", "git config alias.*"],
    ["git config --global alias.ci commit", "git config alias.*"],
    ["GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.c GIT_CONFIG_VALUE_0=commit git c", "git config alias.*"]
  ]) {
    assert.equal(findGuardedGitCommand(command), expected, command);
  }
  for (const command of ["git log --oneline", "git merge-base HEAD main", "git status", "git diff --stat", "echo alias.x", "git stash"]) {
    assert.equal(findGuardedGitCommand(command), null, command);
  }
});

test("the commit check reads words as the shell does", () => {
  for (const [command, expected] of [
    // Quoted values with spaces are one word.
    ['git -c "user.name=A B" commit -m x', "git commit"],
    ['git -C "my dir" push', "git push"],
    ["git -C my\\ dir push", "git push"],
    ["sh -c 'git -C \"my dir\" push'", "git push"],
    ['bash -lc "cd sub && git commit -am \\"wip\\""', "git commit"],
    ["git $'push'", "git push"],
    ["git $'\\x70ush'", "git push"],
    ['git $"push"', "git push"],
    ["git${IFS}push", "git push"],
    ["git \\\n  push origin main", "git push"],
    // Redirections are no words of the command.
    ["git push>/dev/null 2>&1", "git push"],
    ["git >log push", "git push"],
    ["git 2>/dev/null push", "git push"],
    ["bash <<< 'git push'", "git push"],
    ["echo \"$(git push)\"", "git push"],
    ["cat <(git push)", "git push"],
    // Input that closes the quote of a running shell.
    ["' ; git push\n", "git push"],
    // The subcommand comes from the input.
    ["echo push | xargs git", "xargs git"],
    ["echo origin | xargs git push", "git push"],
    ["/usr/lib/git-core/git-push origin", "git push"],
    ["FOO=1 git-commit -m x", "git commit"],
    ["git subtree push --prefix=dist origin gh-pages", "git subtree push"],
    ["git svn dcommit", "git svn dcommit"],
    ["git send-email *.patch", "git send-email"],
    ["export GIT_CONFIG_KEY_0=alias.c; git c", "git config alias.*"]
  ]) {
    assert.equal(findGuardedGitCommand(command), expected, command);
  }
  for (const command of [
    'git -c "user.name=A B" status',
    'git -C "push" log',
    "git ls-files | xargs git add",
    "git stash push -m wip",
    "git subtree split --prefix=dist",
    "git log > commit",
    "cat docs/git-push.md",
    "npm run git-push",
    "find . -name '*.js' | xargs grep -l commit"
  ]) {
    assert.equal(findGuardedGitCommand(command), null, command);
  }
});

test("the commit check ignores the case of the command where the file system does", () => {
  for (const platform of ["darwin", "win32"]) {
    assert.equal(findGuardedGitCommand("GIT push", platform), "git push", platform);
    assert.equal(findGuardedGitCommand("/usr/bin/Git commit -m x", platform), "git commit", platform);
  }
  assert.equal(findGuardedGitCommand("GIT push", "linux"), null);
  assert.equal(findGuardedGitCommand('"C:/Program Files/Git/cmd/git.exe" push', "win32"), "git push");
});

test("splitShellCommands keeps redirections apart from the words", () => {
  assert.deepEqual(splitShellCommands("a 'b c' 2>&1 >out d; e|f &>all"), [
    { words: ["a", "b c", "d"], redirected: ["1", "out"] },
    { words: ["e"], redirected: [] },
    { words: ["f"], redirected: ["all"] }
  ]);
  // Unterminated quotes end with the text.
  assert.deepEqual(splitShellCommands("a 'b"), [{ words: ["a", "b"], redirected: [] }]);
});
